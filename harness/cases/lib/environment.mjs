// 运行环境装载：产物身份、安装态消费者（默认）或工作区直连（--source）。
//
// 默认走安装态：把正式包、客户端、wasm 回退与平台 addon 打成本地 tarball，
// 装进一个全新消费者，再从包 exports 进入。`--source` 仅用于调试，仍指向构建产物 dist。

import { execFileSync, execSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_ARTIFACTS } from '../../../scripts/native-artifacts.mjs';
import { digestOfFile, fileIdentity, platformKey, toEntryUrl } from './harness-kit.mjs';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const TS_ROOT = join(REPO_ROOT, 'projects', 'yydb.ts');
const RS_ROOT = join(REPO_ROOT, 'projects', 'yydb.rs');

function git(args) {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
}

function rustPin(name) {
    const cargo = readFileSync(join(RS_ROOT, 'Cargo.toml'), 'utf8');
    const line = cargo.split(/\r?\n/).find((entry) => entry.startsWith(`${name} = `));
    if (!line) return null;
    const url = /git\s*=\s*"([^"]+)"/.exec(line)?.[1] ?? null;
    const rev = /rev\s*=\s*"([^"]+)"/.exec(line)?.[1] ?? null;
    return { name, url, rev };
}

function toolVersion(command, args) {
    try {
        return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\r?\n/)[0];
    } catch {
        return null;
    }
}

function displayPath(path, app) {
    if (!path) return path;
    const normalized = path.replace(/\\/g, '/');
    const marker = '/install/app/';
    const index = app ? normalized.indexOf(marker) : -1;
    return index >= 0 ? normalized.slice(index + marker.length) : normalized;
}

export function collectIdentity({ mode, productPaths, installArtifacts }) {
    const pkg = JSON.parse(readFileSync(join(TS_ROOT, 'packages', 'yydb', 'package.json'), 'utf8'));
    const shown = (identity) => (identity ? { ...identity, path: displayPath(identity.path, installArtifacts?.app) } : null);
    return {
        repository: REPO_ROOT,
        gitHead: git(['rev-parse', 'HEAD']),
        gitBranch: git(['rev-parse', '--abbrev-ref', 'HEAD']),
        gitStatusShort: git(['status', '--short']),
        product: '@yydb/yydb',
        productVersion: pkg.version,
        node: process.version,
        rustc: toolVersion('rustc', ['--version']),
        cargo: toolVersion('cargo', ['--version']),
        platform: `${process.platform}-${process.arch}`,
        entryMode: mode,
        pins: {
            boost: rustPin('database'),
            yydb: rustPin('yydb'),
            vos: rustPin('vos'),
        },
        artifacts: {
            productEntry: shown(fileIdentity(productPaths.productEntry)),
            clientNode: shown(fileIdentity(productPaths.clientNode)),
            wasm: shown(fileIdentity(productPaths.wasmBin)),
            addon: shown(fileIdentity(productPaths.addon)),
        },
        installArtifacts: installArtifacts
            ? { app: 'install/app', tarballs: installArtifacts.tarballs }
            : null,
    };
}

function packInto(packageDir, destination) {
    execSync(`pnpm pack --pack-destination "${destination}"`, { cwd: packageDir, stdio: 'pipe' });
}

/**
 * 从消费者按包 exports 解析入口。`exports` 只声明 import 条件，
 * 不能用 CJS `require.resolve`，所以用 ESM 解析并取 file URL。
 */
function resolveInConsumer(app, specifier) {
    const script = `process.stdout.write(import.meta.resolve(${JSON.stringify(specifier)}))`;
    const url = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: app,
        encoding: 'utf8',
    }).trim();
    return fileURLToPath(url);
}

function installConsumer(root) {
    const work = join(root, 'install');
    const app = join(work, 'app');
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, 'package.json'), JSON.stringify({
        name: 'yydb-admission-consumer',
        private: true,
        type: 'module',
    }, null, 2));

    const key = platformKey();
    const artifact = NATIVE_ARTIFACTS.find((entry) => entry.pkg === `yydb-${key}`);
    if (!artifact) throw new Error(`unsupported platform for addon lane: ${process.platform}-${process.arch}`);

    const packs = [
        join(TS_ROOT, 'packages', 'yydb'),
        join(TS_ROOT, 'packages', 'yydb-client'),
        join(TS_ROOT, 'platforms', 'yydb-unknown-wasm32'),
        join(TS_ROOT, 'platforms', artifact.pkg),
    ];
    for (const dir of packs) {
        if (!existsSync(join(dir, 'dist', 'index.js')) && !existsSync(join(dir, 'lib', artifact.fileName))) {
            throw new Error(`package is not built: ${dir}`);
        }
        packInto(dir, work);
    }
    const tarballs = readdirSync(work).filter((name) => name.endsWith('.tgz')).map((name) => join(work, name));
    if (tarballs.length !== packs.length) {
        throw new Error(`expected ${packs.length} tarballs, found ${tarballs.length}`);
    }
    execSync(`npm install --no-audit --no-fund --loglevel=error ${tarballs.map((file) => `"${file}"`).join(' ')}`, {
        cwd: app,
        stdio: 'pipe',
    });

    return {
        app,
        productEntry: resolveInConsumer(app, '@yydb/yydb'),
        clientNode: resolveInConsumer(app, '@yydb/yydb-client/node'),
        wasmBin: resolveInConsumer(app, '@yydb/yydb-unknown-wasm32/wasm'),
        cli: resolveInConsumer(app, '@yydb/yydb/cli'),
        addon: join(app, 'node_modules', '@yydb', artifact.pkg, 'lib', artifact.fileName),
        tarballs: tarballs.map((file) => ({ name: file.replace(/\\/g, '/').split('/').pop(), sha256: digestOfFile(file) })),
    };
}

function sourcePaths() {
    const key = platformKey();
    const artifact = NATIVE_ARTIFACTS.find((entry) => entry.pkg === `yydb-${key}`);
    if (!artifact) throw new Error(`unsupported platform: ${process.platform}-${process.arch}`);
    const platforms = join(TS_ROOT, 'platforms');
    return {
        productEntry: join(TS_ROOT, 'packages', 'yydb', 'dist', 'index.js'),
        clientNode: join(TS_ROOT, 'packages', 'yydb-client', 'dist', 'node.js'),
        wasmBin: join(platforms, 'yydb-unknown-wasm32', 'lib', 'yydb_wasm_bg.wasm'),
        cli: join(TS_ROOT, 'packages', 'yydb', 'dist', 'cli.js'),
        addon: join(platforms, artifact.pkg, 'lib', artifact.fileName),
    };
}

/**
 * 装载被测产品。返回动态导入的包导出、远端 wire 初始化器与产物路径。
 * `initWire` 必须在首个远端连接前调用，否则帧头长度未初始化。
 */
export async function loadEnvironment({ mode = 'install', root = null } = {}) {
    const workRoot = root ?? mkdtempSync(join(tmpdir(), 'yydb-admission-'));
    const install = mode === 'install' ? installConsumer(workRoot) : null;
    const paths = install
        ? {
            productEntry: install.productEntry,
            clientNode: install.clientNode,
            wasmBin: install.wasmBin,
            cli: install.cli,
            addon: install.addon,
        }
        : sourcePaths();

    for (const [name, path] of Object.entries(paths)) {
        if (!existsSync(path)) throw new Error(`missing ${name} artifact: ${path}`);
    }

    const product = await import(toEntryUrl(paths.productEntry));
    const { initWire } = await import(toEntryUrl(paths.clientNode));
    await initWire({ module: readFileSync(paths.wasmBin) });

    const identity = collectIdentity({
        mode,
        productPaths: paths,
        installArtifacts: install ? { app: install.app, tarballs: install.tarballs } : null,
    });

    return {
        mode,
        workRoot,
        paths,
        product,
        identity,
        // Windows 上安装目录可能仍被 npm/浏览器短暂占用；清理失败不应毁掉报告。
        cleanup: () => {
            try {
                rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
            } catch {
                // best-effort
            }
        },
    };
}
