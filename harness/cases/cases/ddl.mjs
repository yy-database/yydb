// YYDB-DDL-02：有数据时 rename/add 合法字段并重建索引、存量行按新字段读取且
// identity（主键与值）保持、旧 prepared 失效、非法迁移前后不变、迁移已写未发布、
// 发布后重开，以及真实浏览器 OPFS lane。

import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PASS, VERDICTS, canonRows, diffRows, summarizeCase } from '../lib/harness-kit.mjs';
import {
    DDL_ADDED_OPTIONAL_DOCUMENT,
    DDL_BASE_DOCUMENT,
    DDL_RENAMED_FIELD_DOCUMENT,
    DDL_RENAMED_IDENTITY_ROWS,
    DDL_RENAMED_UNIQUE_DOCUMENT,
    DDL_ROWS_AFTER_FIELD_RENAME,
    DDL_SEED_ROWS,
} from '../lib/oracle.mjs';
import { runBrowserDdlLane } from '../lib/browser-ddl.mjs';

export const id = 'YYDB-DDL-02';

const OWNER = {
    publish: 'execution/catalog：schema 版本发布与文档投影',
    identity: 'execution/query：rename 后存量行按新字段读取、字段身份与旧 prepared 失效',
    index: 'execution/storage：唯一索引重建',
    migrate: 'execution/storage：迁移合法性校验',
    browser: 'yydb-wasm/OPFS + light-db 浏览器路径',
};

function rowsResult(actualRows, expectedRows) {
    const actual = canonRows(actualRows);
    const expected = canonRows(expectedRows);
    const diff = diffRows(actual, expected);
    return {
        verdict: diff ? VERDICTS.behavior : PASS,
        expected: `rows=${expected.length} ${expected.join(' | ')}`,
        actual: diff ? `rows=${actual.length} 首个差异: ${diff}` : `rows=${actual.length} 与独立预期逐行一致`,
    };
}

function errorCode(error) {
    return error && typeof error === 'object' ? (error.code ?? error.name ?? 'none') : 'none';
}

function makeTables(v) {
    return {
        Item: v.table('Item', {
            item_id: v.i64().primary(),
            label: v.utf8(),
            sku: v.utf8().unique(),
            qty: v.i64(),
        }),
        ItemRenamed: v.table('Item', {
            item_id: v.i64().primary(),
            display_name: v.utf8(),
            sku: v.utf8().unique(),
            qty: v.i64(),
        }),
        ItemUniqueRenamed: v.table('Item', {
            item_id: v.i64().primary(),
            label: v.utf8(),
            code: v.utf8().unique(),
            qty: v.i64(),
        }),
        ItemWithNote: v.table('Item', {
            item_id: v.i64().primary(),
            label: v.utf8(),
            sku: v.utf8().unique(),
            qty: v.i64(),
            note: v.optional(v.utf8()),
        }),
        ItemQtyText: v.table('Item', {
            item_id: v.i64().primary(),
            label: v.utf8(),
            sku: v.utf8().unique(),
            qty: v.utf8(),
        }),
    };
}

async function openSeeded(Yydb, tables, filename) {
    const db = new Yydb({ storage: { filename } });
    await db.open();
    await db.ensureSchema([tables.Item]);
    for (const row of DDL_SEED_ROWS) await db.table(tables.Item).insert(row);
    return db;
}

export async function runDdlCase({ product, paths, workRoot, repoRoot, options = {} }) {
    const { Yydb, v } = product;
    const tables = makeTables(v);
    const checks = [];
    const work = mkdtempSync(join(workRoot, 'ddl-'));

    // ---- 1. 非唯一字段 rename：未发布、发布、identity、旧 prepared、重开 ----
    const db1 = await openSeeded(Yydb, tables, join(work, 'field-rename.yydb'));
    const beforeDoc = await db1.getSchema();
    const beforeRows = await db1.table(tables.Item).collect();
    const stmt = await db1.prepare('Item.all().collect()');

    {
        const ddl = await db1.beginDdlSession();
        ddl.renameField('Item', 'label', 'display_name');
        await ddl.close();
        const afterUnpublished = await db1.getSchema();
        const rowsUnpublished = await db1.table(tables.Item).collect();
        const ok = afterUnpublished.version === beforeDoc.version
            && afterUnpublished.document === DDL_BASE_DOCUMENT
            && !diffRows(canonRows(rowsUnpublished), canonRows(DDL_SEED_ROWS));
        checks.push({
            id: 'ddl.unpublished-rename',
            expected: 'DdlSession 排队 rename 后不 commit：version/document/rows 均不变',
            actual: ok ? `version=${afterUnpublished.version} 未变，rows=${rowsUnpublished.length} 未变`
                : `version=${afterUnpublished.version} docChanged=${afterUnpublished.document !== DDL_BASE_DOCUMENT} rowsDiff=${diffRows(canonRows(rowsUnpublished), canonRows(DDL_SEED_ROWS)) ?? 'ok'}`,
            verdict: ok ? PASS : VERDICTS.recovery,
            owner: OWNER.publish,
        });
    }

    let published = false;
    if (!options.skipRenameCommit) {
        const ddl = await db1.beginDdlSession();
        ddl.renameField('Item', 'label', 'display_name');
        await ddl.commit(tables.ItemRenamed);
        published = true;
    }
    const afterPublish = await db1.getSchema();
    const identityRows = await db1.table(tables.ItemRenamed).collect();
    const publishOk = published
        && afterPublish.version === 2
        && afterPublish.document === DDL_RENAMED_FIELD_DOCUMENT;
    checks.push({
        id: 'ddl.publish-rename-field',
        expected: 'commit rename label→display_name：version=2 且文档等于冻结文本',
        actual: published
            ? `version=${afterPublish.version} documentMatch=${afterPublish.document === DDL_RENAMED_FIELD_DOCUMENT}`
            : '负例：跳过 commit，却断言改名已发布',
        verdict: publishOk ? PASS : VERDICTS.behavior,
        owner: OWNER.publish,
    });

    const identityOk = !diffRows(canonRows(identityRows), canonRows(DDL_RENAMED_IDENTITY_ROWS));
    checks.push({
        id: 'ddl.rename-identity',
        expected: '发布 rename 后存量 2 行按新字段 display_name 可读；主键与值身份不变，旧名 label 不再保留',
        ...rowsResult(identityRows, DDL_RENAMED_IDENTITY_ROWS),
        verdict: identityOk ? PASS : VERDICTS.behavior,
        owner: OWNER.identity,
        note: options.skipRenameCommit ? '负例上下文：未发布时仍按原名读取。' : undefined,
    });

    let oldPrepared = { closed: stmt.isClosed, code: 'none' };
    try {
        await stmt.execute();
    } catch (error) {
        oldPrepared = { closed: stmt.isClosed, code: errorCode(error) };
    }
    checks.push({
        id: 'ddl.old-prepared-invalidated',
        expected: '发布后旧 prepared isClosed=true，execute 抛 yydb.statement.closed',
        actual: `closed=${oldPrepared.closed} code=${oldPrepared.code}`,
        verdict: oldPrepared.closed && oldPrepared.code === 'yydb.statement.closed' ? PASS : VERDICTS.behavior,
        owner: OWNER.identity,
    });

    let mixedRows = [];
    let insertError = null;
    try {
        await db1.table(tables.ItemRenamed).insert({ item_id: 3, display_name: 'c', sku: 'S-3', qty: 5 });
        mixedRows = await db1.table(tables.ItemRenamed).collect();
    } catch (error) {
        insertError = errorCode(error);
    }
    checks.push({
        id: 'ddl.rename-new-write',
        expected: '新行使用 display_name；全量 3 行均按新字段读取（存量 2 行已重写为新键）',
        actual: insertError ? `insert failed ${insertError}` : (diffRows(canonRows(mixedRows), canonRows(DDL_ROWS_AFTER_FIELD_RENAME)) ?? `rows=${mixedRows.length} 与独立预期一致`),
        verdict: !insertError && !diffRows(canonRows(mixedRows), canonRows(DDL_ROWS_AFTER_FIELD_RENAME)) ? PASS : VERDICTS.behavior,
        owner: OWNER.identity,
    });

    await db1.close();
    const reopened = new Yydb({ storage: { filename: join(work, 'field-rename.yydb') } });
    await reopened.open();
    const reopenSchema = await reopened.getSchema();
    const reopenRows = await reopened.table(tables.ItemRenamed).collect();
    const reopenOk = reopenSchema.version === 2
        && reopenSchema.document === DDL_RENAMED_FIELD_DOCUMENT
        && !diffRows(canonRows(reopenRows), canonRows(DDL_ROWS_AFTER_FIELD_RENAME));
    checks.push({
        id: 'ddl.reopen-after-publish',
        expected: '发布后重开：version=2、文档不变、3 行均按新字段读取且主键/值不变',
        actual: reopenOk ? 'version/document/rows 与发布态一致'
            : `version=${reopenSchema.version} documentMatch=${reopenSchema.document === DDL_RENAMED_FIELD_DOCUMENT} rowsDiff=${diffRows(canonRows(reopenRows), canonRows(DDL_ROWS_AFTER_FIELD_RENAME)) ?? 'ok'}`,
        verdict: reopenOk ? PASS : VERDICTS.recovery,
        owner: OWNER.identity,
    });
    await reopened.close();

    // ---- 2. 唯一索引字段 rename 后重建 ----
    const db2 = await openSeeded(Yydb, tables, join(work, 'unique-rename.yydb'));
    {
        const ddl = await db2.beginDdlSession();
        ddl.renameField('Item', 'sku', 'code');
        await ddl.commit(tables.ItemUniqueRenamed);
        const schema2 = await db2.getSchema();
        checks.push({
            id: 'ddl.publish-rename-unique',
            expected: 'rename sku→code 后 version=2 且文档含 @code',
            actual: `version=${schema2.version} documentMatch=${schema2.document === DDL_RENAMED_UNIQUE_DOCUMENT}`,
            verdict: schema2.version === 2 && schema2.document === DDL_RENAMED_UNIQUE_DOCUMENT ? PASS : VERDICTS.behavior,
            owner: OWNER.publish,
        });

        const rowsBeforeDup = await db2.table(tables.ItemUniqueRenamed).collect();
        let dupError = null;
        let dupAccepted = false;
        try {
            await db2.table(tables.ItemUniqueRenamed).insert({ item_id: 3, label: 'c', code: 'S-1', qty: 9 });
            dupAccepted = true;
        } catch (error) {
            dupError = errorCode(error);
        }
        const rowsAfterDup = await db2.table(tables.ItemUniqueRenamed).collect();
        const rowsUnchanged = !diffRows(canonRows(rowsAfterDup), canonRows(rowsBeforeDup));
        checks.push({
            id: 'ddl.unique-index-rebuild',
            expected: 'rename 后唯一约束仍生效：插入重复 code=S-1 以 yydb.unique.violation 拒绝，行数不变',
            actual: dupAccepted ? `NO ERROR，行数 ${rowsBeforeDup.length}→${rowsAfterDup.length}` : `rejected code=${dupError}，行数不变=${rowsUnchanged}`,
            verdict: !dupAccepted && dupError === 'yydb.unique.violation' && rowsUnchanged ? PASS : VERDICTS.behavior,
            owner: OWNER.index,
        });
    }
    await db2.close();

    // ---- 3. 有数据时 add 合法（nullable）字段 ----
    const db3 = await openSeeded(Yydb, tables, join(work, 'add-field.yydb'));
    {
        const ddl = await db3.beginDdlSession();
        let addError = null;
        try {
            await ddl.commit(tables.ItemWithNote);
        } catch (error) {
            addError = {
                code: errorCode(error),
                message: String(error?.message ?? error),
            };
        }
        const schema3 = await db3.getSchema();
        const rows3 = await db3.table(tables.ItemWithNote).collect().catch(() => null);
        const addOk = !addError && schema3.version === 2 && schema3.document === DDL_ADDED_OPTIONAL_DOCUMENT
            && rows3 !== null && rows3.length === DDL_SEED_ROWS.length;
        const capabilityGap = addError !== null
            && /execution slice|composite type|not in the execution/i.test(addError.message);
        checks.push({
            id: 'ddl.add-field-over-data',
            expected: '有数据时新增 nullable 字段 note：发布成功，旧行仍可读（2 行）',
            actual: addError
                ? `rejected code=${addError.code} message=${addError.message.slice(0, 160)}`
                : `version=${schema3.version} rows=${rows3?.length ?? 'read failed'}`,
            verdict: addOk ? PASS : (capabilityGap ? VERDICTS.capability : VERDICTS.behavior),
            owner: capabilityGap ? 'execution：VOS Option 复合类型未进入执行切片' : OWNER.migrate,
        });
    }
    await db3.close();

    // ---- 4. 非法迁移：类型变更必须整体拒绝 ----
    const db4 = await openSeeded(Yydb, tables, join(work, 'illegal.yydb'));
    {
        const before = await db4.getSchema();
        const beforeRows4 = await db4.table(tables.Item).collect();
        const ddl = await db4.beginDdlSession();
        let migrateError = null;
        try {
            await ddl.commit(tables.ItemQtyText);
        } catch (error) {
            migrateError = errorCode(error);
        }
        const after = await db4.getSchema();
        const afterRows4 = await db4.table(tables.Item).collect().catch(() => null);
        const unchanged = after.version === before.version
            && after.document === DDL_BASE_DOCUMENT
            && afterRows4 !== null
            && !diffRows(canonRows(afterRows4), canonRows(DDL_SEED_ROWS));
        checks.push({
            id: 'ddl.illegal-type-change',
            expected: 'qty i64→utf8 无 rename：拒绝迁移，version/document/rows 全不变',
            actual: `${migrateError ? `rejected code=${migrateError}` : 'ACCEPTED'}；version=${before.version}→${after.version} docChanged=${after.document !== DDL_BASE_DOCUMENT} rowsChanged=${afterRows4 === null || diffRows(canonRows(afterRows4), canonRows(DDL_SEED_ROWS)) !== null}`,
            verdict: migrateError && unchanged ? PASS : VERDICTS.behavior,
            owner: OWNER.migrate,
        });
    }
    await db4.close();

    // ---- 5. 真实浏览器 WASM/OPFS lane：reload 与失败后资源分开判定 ----
    const browser = await runBrowserDdlLane({ repoRoot });
    const emitBrowserLane = (laneId, subIds, expected) => {
        if (!browser.supported) {
            checks.push({
                id: laneId,
                expected,
                actual: `环境未出证：${browser.reason}`,
                verdict: VERDICTS.unproven,
                owner: OWNER.browser,
            });
            return;
        }
        const group = browser.checks.filter((check) => subIds.includes(check.id) || check.id === 'browser.fatal');
        const failed = group.filter((check) => !check.ok);
        checks.push({
            id: laneId,
            expected,
            actual: failed.length === 0
                ? `browser=${browser.browser} 子项 ${subIds.length}/${subIds.length} 通过`
                : `${failed.length}/${group.length} 子项失败：${failed.map((check) => `${check.id}:${check.actual}`).join('; ')}`,
            verdict: failed.length === 0 ? PASS : VERDICTS.behavior,
            owner: OWNER.browser,
        });
    };
    emitBrowserLane(
        'ddl.wasm-opfs-reload',
        ['browser.reload-schema', 'browser.reload-identity'],
        '真实 Chromium + OPFS：rename 后关闭并以新句柄重开，schema 显示新字段、存量行按新字段可读且主键/值不变',
    );
    emitBrowserLane(
        'ddl.wasm-opfs-failure',
        ['browser.illegal-rejected', 'browser.usable-after-failure', 'browser.reload-durable'],
        '真实 Chromium + OPFS：非法迁移拒绝且 schema 不变；失败后仍可写入，再次重开数据持久',
    );

    rmSync(work, { recursive: true, force: true });
    return {
        id,
        checks,
        ...summarizeCase(checks),
    };
}
