// 真实浏览器 DDL/OPFS lane 的 worker：
// 用 yydb-wasm 的持久句柄打开 OPFS，发布 schema、写入、rename、关闭，
// 再以全新句柄重开验证 schema/identity；随后做一次非法迁移与“失败后仍可用”。

import { initWasm, openPersistentSessionWithHandles } from '/wasm/dist/index.js';

const DB = 'yydb-admission-ddl.yydb';

const BASE_DOC = `table Account {
    @@account_id: utf8,
    amount: i64,
    label: utf8,
}
`;

const RENAMED_DOC = `table Account {
    @@account_id: utf8,
    amount: i64,
    display_name: utf8,
}
`;

const ILLEGAL_DOC = `table Account {
    @@account_id: utf8,
    amount: utf8,
    display_name: utf8,
}
`;

const RENAME_MAP = JSON.stringify([{ type: 'Account', fromField: 'label', toField: 'display_name' }]);

function parse(raw) {
    return JSON.parse(raw);
}

function syncHandle(name) {
    return navigator.storage.getDirectory()
        .then((directory) => directory.getFileHandle(name, { create: true }))
        .then((handle) => handle.createSyncAccessHandle());
}

async function handlesFor() {
    const main = await syncHandle(DB);
    const wal = await syncHandle(`${DB}-wal`);
    const shm = await syncHandle(`${DB}-shm`);
    return {
        handles: { main, wal, shm },
        close() {
            for (const handle of [main, wal, shm]) handle.close();
        },
    };
}

async function reset() {
    const directory = await navigator.storage.getDirectory();
    for (const name of [DB, `${DB}-wal`, `${DB}-shm`]) {
        try {
            await directory.removeEntry(name);
        } catch {
            // Missing entry is the desired state.
        }
    }
}

async function run() {
    const checks = [];
    const push = (id, ok, actual) => checks.push({ id, ok, actual });
    await initWasm();
    await reset();

    // 1. 首个会话：发布 schema、写入一行、rename、关闭。
    {
        const opened = await handlesFor();
        const session = openPersistentSessionWithHandles(DB, opened.handles);
        const ensured = parse(session.ensureSchema(BASE_DOC));
        const inserted = parse(session.executeVosWrite('Account::insert({ account_id: "A-1", amount: 1, label: "one" })'));
        const renamed = parse(session.migrateSchema(RENAMED_DOC, RENAME_MAP));
        if (!ensured.ok || !inserted.ok || !renamed.ok) {
            throw new Error(`session1 failed: ensure=${JSON.stringify(ensured.error)} insert=${JSON.stringify(inserted.error)} rename=${JSON.stringify(renamed.error)}`);
        }
        session.close();
        opened.close();
    }

    // 2. 全新句柄重开：schema 已是新字段，存量行按新字段读取（主键/值身份不变，旧名不保留）。
    {
        const opened = await handlesFor();
        const session = openPersistentSessionWithHandles(DB, opened.handles);
        const schema = parse(session.getSchema());
        const document = schema?.schema?.document ?? '';
        push('browser.reload-schema', schema.ok === true
            && schema.schema.version === 2
            && document.includes('display_name: utf8')
            && !document.includes('label: utf8'), `version=${schema?.schema?.version} hasDisplayName=${document.includes('display_name')}`);
        const rows = parse(session.queryVos('Account.all().collect()'));
        push('browser.reload-identity', rows.ok === true
            && rows.rows.length === 1
            && rows.rows[0].display_name === 'one'
            && rows.rows[0].label === undefined, JSON.stringify(rows.rows ?? rows.error));

        // 3. 非法迁移（amount i64→utf8）必须拒绝且 schema 不变。
        const illegal = parse(session.migrateSchema(ILLEGAL_DOC, 'null'));
        const schemaAfter = parse(session.getSchema());
        push('browser.illegal-rejected', illegal.ok === false && schemaAfter.schema.version === 2,
            `ok=${illegal.ok} version=${schemaAfter?.schema?.version}`);

        // 4. 失败后资源仍可用：新字段写入成功，行数增加。
        const inserted = parse(session.executeVosWrite('Account::insert({ account_id: "A-2", amount: 2, display_name: "two" })'));
        const rowsAfter = parse(session.queryVos('Account.all().collect()'));
        push('browser.usable-after-failure', inserted.ok === true && rowsAfter.ok === true && rowsAfter.rows.length === 2,
            `insert=${inserted.ok} rows=${rowsAfter.rows?.length}`);
        session.close();
        opened.close();
    }

    // 5. 再次重开：两个会话的写入都还在（持久化 + 句柄释放）。
    {
        const opened = await handlesFor();
        const session = openPersistentSessionWithHandles(DB, opened.handles);
        const rows = parse(session.queryVos('Account.all().collect()'));
        push('browser.reload-durable', rows.ok === true && rows.rows.length === 2, JSON.stringify(rows.rows ?? rows.error));
        session.close();
        opened.close();
    }

    return { ok: true, checks };
}

self.onmessage = () => {
    run()
        .then((result) => self.postMessage(result))
        .catch((error) => self.postMessage({ ok: false, fatal: error instanceof Error ? error.message : String(error) }));
};
