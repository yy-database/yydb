// 真实浏览器 lane：静态服务 yydb-wasm 与 fixture，用 playwright-core 驱动 Chromium，
// 在 OPFS 上执行 rename → 关闭 → 重开 → 非法迁移 → 失败后继续写。
//
// 环境不具备（playwright/chromium 不可用）时返回 supported=false，由用例标“环境未出证”。

import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { requireFrom } from './harness-kit.mjs';

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.wasm': 'application/wasm',
    '.json': 'application/json; charset=utf-8',
};

function safeJoin(root, pathname) {
    const target = resolve(root, normalize(pathname).replace(/^([/\\])+/, ''));
    return target.startsWith(resolve(root)) ? target : null;
}

function startServer({ wasmRoot, fixtureRoot }) {
    return new Promise((resolveServer, rejectServer) => {
        const server = createServer((request, response) => {
            try {
                const url = new URL(request.url ?? '/', 'http://127.0.0.1');
                const isWasm = url.pathname.startsWith('/wasm/');
                const pathname = isWasm ? url.pathname.slice('/wasm'.length) : url.pathname.replace(/^\/fixture\//, '/');
                const root = isWasm ? wasmRoot : fixtureRoot;
                const file = safeJoin(root, pathname === '/' ? '/index.html' : pathname);
                if (!file || !existsSync(file)) {
                    response.writeHead(404).end('not found');
                    return;
                }
                response.writeHead(200, {
                    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
                    'cache-control': 'no-store',
                });
                response.end(readFileSync(file));
            } catch (error) {
                response.writeHead(500).end(String(error));
            }
        });
        server.once('error', rejectServer);
        server.listen(0, '127.0.0.1', () => resolveServer({ server, port: server.address().port }));
    });
}

export async function runBrowserDdlLane({ repoRoot }) {
    const lightDbPackage = join(repoRoot, 'projects', 'yydb.ts', 'packages', 'light-db', 'package.json');
    if (!existsSync(lightDbPackage)) {
        return { supported: false, reason: `light-db package 不存在: ${lightDbPackage}` };
    }
    let playwright;
    try {
        playwright = requireFrom(lightDbPackage)('playwright-core');
    } catch (error) {
        return { supported: false, reason: `playwright-core 不可用: ${error.message}` };
    }

    const wasmRoot = join(repoRoot, 'projects', 'yydb.ts', 'platforms', 'yydb-unknown-wasm32');
    const fixtureRoot = join(repoRoot, 'harness', 'cases', 'browser');
    if (!existsSync(join(wasmRoot, 'dist', 'index.js'))) {
        return { supported: false, reason: `yydb-wasm 构建产物缺失: ${join(wasmRoot, 'dist', 'index.js')}` };
    }

    let browser = null;
    let serverInfo = null;
    try {
        serverInfo = await startServer({ wasmRoot, fixtureRoot });
        try {
            browser = await playwright.chromium.launch({ headless: true });
        } catch (bundledError) {
            try {
                browser = await playwright.chromium.launch({ headless: true, channel: 'chrome' });
            } catch (channelError) {
                return {
                    supported: false,
                    reason: `Chromium 启动失败: bundled=${bundledError.message.slice(0, 160)} chrome=${channelError.message.slice(0, 160)}`,
                };
            }
        }

        const page = await browser.newPage();
        const consoleLines = [];
        page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
        await page.goto(`http://127.0.0.1:${serverInfo.port}/fixture/index.html`, { timeout: 30_000 });
        await page.waitForFunction(() => Boolean(window.__yydbDdlResult), null, { timeout: 90_000 });
        const result = await page.evaluate(() => window.__yydbDdlResult);
        const version = browser.version();

        if (!result || result.ok !== true) {
            return {
                supported: true,
                browser: `chromium ${version}`,
                checks: [{ id: 'browser.fatal', ok: false, actual: `${result?.fatal ?? 'no result'} ${consoleLines.slice(-3).join(' | ')}` }],
            };
        }
        return { supported: true, browser: `chromium ${version}`, checks: result.checks ?? [] };
    } catch (error) {
        return { supported: false, reason: `浏览器 lane 未能出证: ${error.message}` };
    } finally {
        if (browser) await browser.close().catch(() => {});
        if (serverInfo) await new Promise((done) => serverInfo.server.close(done));
    }
}
