// YYDB-REMOTE-03：正式 Client 从 TCP/WS 执行同一 table/prepare/transaction，
// 多客户端覆盖错误与断线；认证/KV/schema 通过不等于 VOS 数据面。

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PASS, VERDICTS, scrubTempPaths, summarizeCase, trace } from '../lib/harness-kit.mjs';

export const id = 'YYDB-REMOTE-03';

const DEFAULT_TOKEN = 'yydb-phase0-default-token';
const OWNER = {
    protocol: 'protocol.yy/client：帧、握手与传输失败',
    auth: 'database.server：认证与角色权限',
    server: 'execution/storage：远端 KV/schema 数据面',
    client: 'client：远端 VOS 能力面',
};

function freePort() {
    return new Promise((resolvePort, rejectPort) => {
        const probe = createServer();
        probe.once('error', rejectPort);
        probe.listen(0, '127.0.0.1', () => {
            const port = probe.address().port;
            probe.close(() => resolvePort(port));
        });
    });
}

async function startServe({ clientClass, cli, dbPath, env = {}, token = DEFAULT_TOKEN }) {
    const port = await freePort();
    const child = spawn(process.execPath, [cli, 'serve', dbPath, '--bind', `127.0.0.1:${port}`], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...env },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });

    const deadline = Date.now() + 25_000;
    for (;;) {
        if (child.exitCode !== null) throw new Error(`serve exited ${child.exitCode}: ${stderr.slice(-300)}`);
        try {
            const probe = new clientClass({
                endpoint: { host: '127.0.0.1', port },
                auth: { token },
            });
            await probe.connect();
            await probe.close();
            return { child, port };
        } catch (error) {
            if (Date.now() > deadline) {
                child.kill();
                throw new Error(`serve not ready: ${error.code ?? error.name} ${error.message}; ${stderr.slice(-300)}`);
            }
            await new Promise((done) => setTimeout(done, 100));
        }
    }
}

async function stop(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((done) => {
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            done();
        }, 5_000);
        child.once('exit', () => {
            clearTimeout(timer);
            done();
        });
        child.kill();
    });
}

function errorOf(error) {
    return {
        name: error?.name ?? 'Error',
        code: error?.code ?? 'none',
        phase: error?.phase ?? null,
        execution: error?.execution ?? null,
        message: String(error?.message ?? error),
    };
}

const BLOCKED_LANES = [
    { id: 'remote.tcp-kv', expected: 'TCP 连接成功；二进制 KV 精确往返；缺失键返回 null；serverVersion 非空', owner: OWNER.protocol },
    { id: 'remote.schema', expected: '远端 ensureSchema + getSchema：version=1 且包含 table Note', owner: OWNER.server },
    { id: 'remote.multi-client', expected: '两个客户端互相可见写入；关闭 c2 后 c1 仍可读', owner: OWNER.client },
    { id: 'remote.capability-honesty', expected: '能力声明与真实行为一致：KV/schema=true，VOS query/prepared/transactions=false', owner: OWNER.client },
    { id: 'remote.vos-table', expected: '远端正式 Client 能执行 client.table(Note)（VOS 数据面）', owner: OWNER.client },
    { id: 'remote.vos-prepare', expected: '远端正式 Client 能执行 client.prepare(...)（VOS 数据面）', owner: OWNER.client },
    { id: 'remote.vos-transaction', expected: '远端正式 Client 能执行 client.transaction(fn)（VOS 数据面）', owner: OWNER.client },
    { id: 'remote.disconnect', expected: '服务端被杀后 put 以 yydb.client.transport_failure 显式失败（无静默成功）', owner: OWNER.protocol },
    { id: 'remote.ws-kv', expected: 'WS 连接成功且 KV 往返为 ws-value', owner: OWNER.protocol },
    { id: 'remote.auth-reject', expected: '正确 token 连接成功；错误 token 以 database.auth.token_invalid 在 connect 阶段拒绝', owner: OWNER.auth },
    { id: 'remote.auth-roles', expected: 'Writer 角色：KV 可用；ensureSchema 以 database.auth.insufficient_permission 拒绝', owner: OWNER.auth },
];

export async function runRemoteCase({ product, paths, workRoot, options = {} }) {
    const { YydbClient, v } = product;
    const checks = [];
    const work = mkdtempSync(join(workRoot, 'remote-'));
    const servers = [];

    const note = v.table('Note', { note_id: v.i64().primary(), text: v.utf8() });
    const bytes = new TextEncoder().encode('remote-kv-value');

    try {
        // ---- 安装态 CLI 是否能从包启动（本 lane 独立于数据面） ----
        trace('remote: starting tcp server');
        let tcp;
        try {
            tcp = await startServe({ clientClass: YydbClient, cli: paths.cli, dbPath: join(work, 'tcp.yydb') });
        } catch (error) {
            const detail = scrubTempPaths(`${error?.code ?? 'none'} ${String(error?.message ?? error)}`).slice(0, 320);
            checks.push({
                id: 'remote.install-serve',
                expected: '安装态 yydb serve 能从包 exports 启动（包内 runtime 文件齐全）',
                actual: `启动失败：${detail}`,
                verdict: /locales|ENOENT/i.test(detail) ? VERDICTS.behavior : VERDICTS.unproven,
                owner: 'packaging/CLI：包 files 与运行时资源',
            });
            for (const spec of BLOCKED_LANES) {
                checks.push({
                    id: spec.id,
                    expected: spec.expected,
                    actual: `被 remote.install-serve 阻断：${detail}`,
                    verdict: VERDICTS.unproven,
                    owner: spec.owner,
                });
            }
            return { id, checks, ...summarizeCase(checks) };
        }
        servers.push(tcp.child);
        checks.push({
            id: 'remote.install-serve',
            expected: '安装态 yydb serve 能从包 exports 启动（包内 runtime 文件齐全）',
            actual: `serve ready 127.0.0.1:${tcp.port}`,
            verdict: PASS,
            owner: 'packaging/CLI：包 files 与运行时资源',
        });
        const c1 = new YydbClient({ endpoint: { host: '127.0.0.1', port: tcp.port }, auth: { token: DEFAULT_TOKEN } });
        await c1.connect();
        const c2 = new YydbClient({ endpoint: { host: '127.0.0.1', port: tcp.port }, auth: { token: DEFAULT_TOKEN } });
        await c2.connect();

        {
            await c1.put('lane/tcp/raw', new Uint8Array([0, 1, 2, 255]));
            const got = await c1.get('lane/tcp/raw');
            const missing = await c1.get('lane/tcp/missing');
            const version = await c1.serverVersion();
            const ok = got instanceof Uint8Array
                && Buffer.from(got).equals(Buffer.from([0, 1, 2, 255]))
                && missing === null
                && typeof version === 'string' && version.length > 0;
            checks.push({
                id: 'remote.tcp-kv',
                expected: 'TCP 连接成功；二进制 KV 精确往返；缺失键返回 null；serverVersion 非空',
                actual: `version=${version} bytes=${got ? Buffer.from(got).toString('hex') : 'null'} missing=${missing}`,
                verdict: ok ? PASS : VERDICTS.behavior,
                owner: OWNER.protocol,
            });
        }

        {
            await c1.ensureSchema([note]);
            const schema = await c1.getSchema();
            const ok = schema !== null && schema.version === 1 && /table Note/.test(schema.document);
            checks.push({
                id: 'remote.schema',
                expected: '远端 ensureSchema + getSchema：version=1 且包含 table Note',
                actual: schema ? `version=${schema.version} head=${JSON.stringify(schema.document.slice(0, 40))}` : 'null',
                verdict: ok ? PASS : VERDICTS.behavior,
                owner: OWNER.server,
            });
        }

        {
            await c2.put('lane/shared', bytes);
            const seenByC1 = await c1.get('lane/shared');
            await c1.put('lane/shared', 'from-c1');
            const seenByC2 = await c2.get('lane/shared');
            await c2.close();
            const c1StillWorks = await c1.get('lane/shared');
            const ok = seenByC1 instanceof Uint8Array
                && Buffer.from(seenByC1).equals(Buffer.from(bytes))
                && seenByC2 instanceof Uint8Array
                && new TextDecoder().decode(seenByC2) === 'from-c1'
                && c1StillWorks instanceof Uint8Array;
            checks.push({
                id: 'remote.multi-client',
                expected: '两个客户端互相可见写入；关闭 c2 后 c1 仍可读',
                actual: `c1SeesC2=${seenByC1 instanceof Uint8Array} c2SeesC1=${seenByC2 instanceof Uint8Array} c1AfterC2Close=${c1StillWorks instanceof Uint8Array}`,
                verdict: ok ? PASS : VERDICTS.behavior,
                owner: OWNER.client,
            });
        }

        {
            const caps = c1.capabilities();
            const consistent = caps.kv.get === true
                && caps.kv.put === true
                && caps.schema.ensure === true
                && caps.query === true
                && caps.prepared === true
                && caps.transactions === true;
            checks.push({
                id: 'remote.capability-honesty',
                expected: '能力声明与真实行为一致：KV/schema/VOS query/prepared/transactions=true（VOS 由 table/prepare/transaction lane 出证）',
                actual: JSON.stringify({ kv: caps.kv, schema: caps.schema, query: caps.query, prepared: caps.prepared, transactions: caps.transactions }),
                verdict: consistent ? PASS : VERDICTS.behavior,
                owner: OWNER.client,
                note: '本 lane 只核对声明，VOS 数据面是否真的执行由 remote.vos-* 三条 lane 判定。',
            });
        }

        for (const [laneId, operation, invocation] of [
            ['remote.vos-table', 'client.table(Note)', () => c1.table(note)],
            ['remote.vos-prepare', 'client.prepare(...)', () => c1.prepare('Note.all().collect()')],
            ['remote.vos-transaction', 'client.transaction(fn)', () => c1.transaction(async () => 1)],
        ]) {
            if (options.dropLane === laneId) continue;
            let failure = null;
            let value = null;
            try {
                value = await invocation();
            } catch (error) {
                failure = errorOf(error);
            }
            const ok = failure === null;
            checks.push({
                id: laneId,
                expected: `远端正式 Client 能执行 ${operation}（VOS 数据面）`,
                actual: ok ? `ok=${String(value)}` : `rejected code=${failure.code} phase=${failure.phase} execution=${failure.execution}`,
                verdict: ok ? PASS : (failure?.code === 'yydb.unsupported' ? VERDICTS.capability : VERDICTS.behavior),
                owner: OWNER.client,
            });
        }

        // 断线：服务端被杀后操作必须显式失败，不能静默成功。
        trace('remote: stopping tcp server');
        await stop(tcp.child);
        {
            let failure = null;
            try {
                await c1.put('lane/after-kill', 'x');
            } catch (error) {
                failure = errorOf(error);
            }
            const ok = failure !== null && failure.code === 'yydb.client.transport_failure';
            checks.push({
                id: 'remote.disconnect',
                expected: '服务端被杀后 put 以 yydb.client.transport_failure 显式失败（无静默成功）',
                actual: failure ? `code=${failure.code} phase=${failure.phase} message=${failure.message.slice(0, 80)}` : 'NO ERROR',
                verdict: ok ? PASS : VERDICTS.recovery,
                owner: OWNER.protocol,
                note: `断开后 lifecycle=${c1.lifecycle}（客户端未回退为 closed，但操作已失败）。`,
            });
            await c1.close();
        }

        // ---- WS ----
        trace('remote: starting ws server');
        const ws = await startServe({ clientClass: YydbClient, cli: paths.cli, dbPath: join(work, 'ws.yydb') });
        servers.push(ws.child);
        {
            let failure = null;
            let got = null;
            try {
                const client = new YydbClient({ url: `ws://127.0.0.1:${ws.port}/wire`, auth: { token: DEFAULT_TOKEN } });
                await client.connect();
                await client.put('lane/ws', 'ws-value');
                const raw = await client.get('lane/ws');
                got = raw ? new TextDecoder().decode(raw) : null;
                await client.close();
            } catch (error) {
                failure = errorOf(error);
            }
            const ok = failure === null && got === 'ws-value';
            checks.push({
                id: 'remote.ws-kv',
                expected: 'WS 连接成功且 KV 往返为 ws-value',
                actual: failure ? `failed code=${failure.code} ${failure.message.slice(0, 80)}` : `value=${got}`,
                verdict: ok ? PASS : VERDICTS.behavior,
                owner: OWNER.protocol,
            });
        }

        // ---- 认证：错误 token 必须拒绝 ----
        trace('remote: starting auth server');
        const auth = await startServe({
            clientClass: YydbClient,
            cli: paths.cli,
            dbPath: join(work, 'auth.yydb'),
            env: { YYDB_AUTH_TOKENS: 'tok-good=svc:SchemaAdmin' },
            token: 'tok-good',
        });
        servers.push(auth.child);
        {
            let goodFailure = null;
            let wrongFailure = null;
            try {
                const good = new YydbClient({ endpoint: { host: '127.0.0.1', port: auth.port }, auth: { token: 'tok-good' } });
                await good.connect();
                await good.close();
            } catch (error) {
                goodFailure = errorOf(error);
            }
            try {
                const wrong = new YydbClient({ endpoint: { host: '127.0.0.1', port: auth.port }, auth: { token: 'not-the-token' } });
                await wrong.connect();
            } catch (error) {
                wrongFailure = errorOf(error);
            }
            const acceptMode = options.authExpectation === 'accept';
            if (acceptMode) {
                checks.push({
                    id: 'remote.auth-reject',
                    expected: '负例：错误地把无效 token 当作可接受',
                    actual: wrongFailure ? `实际拒绝 code=${wrongFailure.code}` : '实际接受',
                    verdict: wrongFailure ? VERDICTS.behavior : PASS,
                    owner: OWNER.auth,
                    note: '负例用于证明该 lane 会失败；不是产品预期。',
                });
            } else {
                const ok = goodFailure === null
                    && wrongFailure !== null
                    && wrongFailure.code === 'database.auth.token_invalid'
                    && wrongFailure.phase === 'connect';
                checks.push({
                    id: 'remote.auth-reject',
                    expected: '正确 token 连接成功；错误 token 以 database.auth.token_invalid 在 connect 阶段拒绝',
                    actual: `good=${goodFailure ? `failed ${goodFailure.code}` : 'ok'} wrong=${wrongFailure ? `${wrongFailure.code}@${wrongFailure.phase}` : 'NO ERROR'}`,
                    verdict: ok ? PASS : VERDICTS.behavior,
                    owner: OWNER.auth,
                });
            }
        }

        // ---- 角色：Writer 可 KV、不可发布 schema ----
        trace('remote: starting roles server');
        const roles = await startServe({
            clientClass: YydbClient,
            cli: paths.cli,
            dbPath: join(work, 'roles.yydb'),
            env: { YYDB_AUTH_TOKENS: 'tok-w=w:Writer' },
            token: 'tok-w',
        });
        servers.push(roles.child);
        {
            let kvFailure = null;
            let schemaFailure = null;
            try {
                const writer = new YydbClient({ endpoint: { host: '127.0.0.1', port: roles.port }, auth: { token: 'tok-w' } });
                await writer.connect();
                trace('roles: connected');
                await writer.put('lane/role', 'v');
                trace('roles: put done');
                const raw = await writer.get('lane/role');
                trace('roles: get done');
                if (!raw) kvFailure = { code: 'missing-value' };
                try {
                    await writer.ensureSchema([note]);
                } catch (error) {
                    schemaFailure = errorOf(error);
                }
                trace('roles: ensure done');
                await writer.close();
                trace('roles: closed');
            } catch (error) {
                kvFailure = errorOf(error);
            }
            const ok = kvFailure === null
                && schemaFailure !== null
                && schemaFailure.code === 'database.auth.insufficient_permission';
            checks.push({
                id: 'remote.auth-roles',
                expected: 'Writer 角色：KV 可用；ensureSchema 以 database.auth.insufficient_permission 拒绝',
                actual: `kv=${kvFailure ? `failed ${kvFailure.code}` : 'ok'} schema=${schemaFailure ? schemaFailure.code : 'ALLOWED'}`,
                verdict: ok ? PASS : VERDICTS.behavior,
                owner: OWNER.auth,
            });
        }
    } finally {
        trace('remote: cleanup servers');
        for (const child of servers) await stop(child);
        rmSync(work, { recursive: true, force: true });
    }

    return {
        id,
        checks,
        ...summarizeCase(checks),
    };
}
