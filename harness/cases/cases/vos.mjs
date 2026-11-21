// YYDB-VOS-01：原生 VOS 建账户/流水 schema、prepared 多参数、事务写两张表、
// 重复业务键与回滚、确认提交后杀进程重开。
//
// 所有预期来自 lib/oracle.mjs 的人工冻结值；runner 只负责驱动正式包并核对。

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PASS, VERDICTS, canonRows, diffRows, fnv1a64Hex, summarizeCase } from '../lib/harness-kit.mjs';
import {
    VOS_BIG,
    VOS_FINAL_ACCOUNTS,
    VOS_FINAL_LEDGER,
    VOS_INDEX_ORD_BIG,
    VOS_INDEX_ORD_COM,
    VOS_PRE_CRASH_ACCOUNTS,
    VOS_PRE_CRASH_LEDGER,
    VOS_RANGE_50_TO_200,
    VOS_SCHEMA_DOCUMENT,
    VOS_SCHEMA_FINGERPRINT,
    VOS_SEED_ACCOUNTS,
    VOS_SEED_LEDGER,
    VOS_AFTER_TXN_ACCOUNTS,
    VOS_AFTER_TXN_LEDGER,
} from '../lib/oracle.mjs';

export const id = 'YYDB-VOS-01';

const OWNER = {
    schema: 'execution/catalog：schema 文档、版本与 fingerprint 投影',
    binding: 'binding：prepared 参数与 i64 编解码',
    execution: 'execution/storage：事务原子性、唯一约束与回滚',
    recovery: 'execution/storage：提交后重开与 WAL 恢复',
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

function errorResult(error) {
    if (!error || typeof error !== 'object') return { name: 'Error', code: 'none', message: String(error) };
    return {
        name: error.name ?? 'Error',
        code: error.code ?? error.name ?? 'none',
        message: String(error.message ?? error),
    };
}

function waitForLine(child, needle, timeoutMs) {
    return new Promise((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => {
            cleanup();
            reject(new Error(`timeout waiting for ${needle}; stdout=${stdout.slice(-200)} stderr=${stderr.slice(-400)}`));
        }, timeoutMs);
        const onData = (chunk) => {
            stdout += String(chunk);
            if (stdout.includes(needle)) {
                cleanup();
                resolve(stdout);
            }
        };
        const onErr = (chunk) => { stderr += String(chunk); };
        const onExit = (code) => {
            cleanup();
            reject(new Error(`child exited ${code} before ${needle}; stderr=${stderr.slice(-400)}`));
        };
        function cleanup() {
            clearTimeout(timer);
            child.stdout?.off('data', onData);
            child.stderr?.off('data', onErr);
            child.off('exit', onExit);
        }
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onErr);
        child.once('exit', onExit);
    });
}

function waitExit(child) {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(child.exitCode ?? 0);
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve(0);
        }, 5_000);
        child.once('exit', (code) => {
            clearTimeout(timer);
            resolve(code ?? 0);
        });
    });
}

async function crashRun(productEntry, mode, dbPath) {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../lib/child-writer.mjs', import.meta.url)), mode, dbPath, productEntry], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
    });
    await waitForLine(child, mode === 'precommit' ? 'PREPARED' : 'ACK', 30_000);
    child.kill();
    await waitExit(child);
}

export async function runVosCase({ product, paths, workRoot, options = {} }) {
    const { Yydb, v } = product;
    const checks = [];
    const work = mkdtempSync(join(workRoot, 'vos-'));
    const dbPath = join(work, 'business.yydb');

    const Account = v.table('Account', {
        account_id: v.utf8().primary(),
        amount: v.i64(),
        label: v.utf8(),
    });
    const Ledger = v.table('Ledger', {
        ledger_id: v.i64().primary(),
        account_id: v.utf8(),
        order_code: v.utf8().unique(),
        amount: v.i64(),
    });

    const db = new Yydb({ storage: { filename: dbPath } });
    await db.open();
    await db.ensureSchema([Account, Ledger]);

    // 1. 冻结 schema 文档 + 独立 fingerprint。
    const schema = await db.getSchema();
    checks.push({
        id: 'vos.schema-document',
        expected: `version=1 且 document 逐字节等于冻结文本（fingerprint=${VOS_SCHEMA_FINGERPRINT}）`,
        actual: `version=${schema.version} document=${JSON.stringify(schema.document)}`,
        verdict: schema.version === 1 && schema.document === VOS_SCHEMA_DOCUMENT ? PASS : VERDICTS.behavior,
        owner: OWNER.schema,
    });
    checks.push({
        id: 'vos.schema-fingerprint',
        expected: `fingerprint=${VOS_SCHEMA_FINGERPRINT} revision=1`,
        actual: `fingerprint=${fnv1a64Hex(schema.document)} revision=${schema.version}`,
        verdict: fnv1a64Hex(schema.document) === VOS_SCHEMA_FINGERPRINT ? PASS : VERDICTS.behavior,
        owner: OWNER.schema,
        note: 'fingerprint 由冻结文本在用例内独立按 FNV-1a 64 重算，不读取 engine 输出作为预期。',
    });

    const stmt = await db.prepare('Ledger.all().filter(row => row.amount >= $min && row.amount <= $max).sort_by(row => row.ledger_id).collect()');
    const info = stmt.info;
    const infoOk = info.schemaFingerprint === VOS_SCHEMA_FINGERPRINT
        && info.schemaRevision === 1
        && JSON.stringify(info.parameters.map((param) => param.name)) === JSON.stringify(['min', 'max']);
    checks.push({
        id: 'vos.prepared-info',
        expected: `schemaFingerprint=${VOS_SCHEMA_FINGERPRINT} schemaRevision=1 parameters=[min,max]`,
        actual: `schemaFingerprint=${info.schemaFingerprint} schemaRevision=${info.schemaRevision} parameters=${JSON.stringify(info.parameters)}`,
        verdict: infoOk ? PASS : VERDICTS.behavior,
        owner: OWNER.binding,
    });

    for (const row of VOS_SEED_ACCOUNTS) await db.table(Account).insert(row);
    for (const row of VOS_SEED_LEDGER) await db.table(Ledger).insert(row);

    // 2. prepared 多参数精确值。
    const rangeRows = await stmt.execute({ min: 50, max: 200 });
    checks.push({
        id: 'vos.prepared-multi-param',
        expected: 'min=50,max=200 命中 L1/L2，按主键升序',
        ...rowsResult(rangeRows, VOS_RANGE_50_TO_200),
        owner: OWNER.binding,
    });
    const emptyRows = await stmt.execute({ min: 10_000, max: 20_000 });
    checks.push({
        id: 'vos.prepared-empty-range',
        expected: 'min=10000,max=20000 返回空集',
        ...rowsResult(emptyRows, []),
        owner: OWNER.binding,
    });

    // 3. 事务写两张表（跨表更新 + 插入）。
    await db.transaction(async (tx) => {
        await tx.execute('Account::update({ account_id: $account, amount: $amount })', {
            account: 'ACC-A',
            amount: 900,
        });
        await tx.execute('Ledger::insert({ ledger_id: $ledger, account_id: $account, order_code: $code, amount: $amount })', {
            ledger: 3,
            account: 'ACC-A',
            code: 'ORD-C',
            amount: 25,
        });
    });
    const txnAccounts = await db.table(Account).collect();
    const txnLedger = await db.table(Ledger).collect();
    const txnAccountsDiff = diffRows(canonRows(txnAccounts), canonRows(VOS_AFTER_TXN_ACCOUNTS));
    const txnLedgerDiff = diffRows(canonRows(txnLedger), canonRows(VOS_AFTER_TXN_LEDGER));
    checks.push({
        id: 'vos.txn-two-tables',
        expected: '提交后 Account ACC-A=900、ACC-B=500，Ledger 3 行（追加 ORD-C=25）',
        actual: txnAccountsDiff
            ? `accounts 分叉: ${txnAccountsDiff}`
            : txnLedgerDiff
                ? `ledger 分叉: ${txnLedgerDiff}`
                : `accounts=${txnAccounts.length} ledger=${txnLedger.length} 与独立预期一致`,
        verdict: txnAccountsDiff || txnLedgerDiff ? VERDICTS.behavior : PASS,
        owner: OWNER.execution,
    });

    // 4. 重复业务键（唯一索引）必须拒绝且整体回滚。
    let duplicateError = null;
    try {
        await db.transaction(async (tx) => {
            await tx.execute('Account::update({ account_id: $account, amount: $amount })', {
                account: 'ACC-B',
                amount: 1,
            });
            await tx.execute('Ledger::insert({ ledger_id: $ledger, account_id: $account, order_code: $code, amount: $amount })', {
                ledger: 5,
                account: 'ACC-B',
                code: 'ORD-C',
                amount: 5,
            });
        });
    } catch (error) {
        duplicateError = errorResult(error);
    }
    const dupAccounts = await db.table(Account).collect();
    const dupLedger = await db.table(Ledger).collect();
    const dupRollbackOk = !diffRows(canonRows(dupAccounts), canonRows(VOS_AFTER_TXN_ACCOUNTS))
        && !diffRows(canonRows(dupLedger), canonRows(VOS_AFTER_TXN_LEDGER));
    if (options.duplicateExpectation === 'accepted') {
        checks.push({
            id: 'vos.duplicate-business-key',
            expected: '负例：错误地把重复 ORD-C 当作可接受',
            actual: duplicateError ? `实际拒绝 code=${duplicateError.code}` : '实际接受',
            verdict: duplicateError ? VERDICTS.behavior : PASS,
            owner: OWNER.execution,
            note: '负例用于证明该 lane 会失败；不是产品预期。',
        });
    } else {
        checks.push({
            id: 'vos.duplicate-business-key',
            expected: '重复 ORD-C 以 yydb.unique.violation 拒绝；ACC-B 与 Ledger 均保持事务前状态',
            actual: `${duplicateError ? `rejected code=${duplicateError.code}` : 'NO ERROR'}；回滚=${dupRollbackOk ? '一致' : `分叉 accounts=${diffRows(canonRows(dupAccounts), canonRows(VOS_AFTER_TXN_ACCOUNTS)) ?? 'ok'} ledger=${diffRows(canonRows(dupLedger), canonRows(VOS_AFTER_TXN_LEDGER)) ?? 'ok'}`}`,
            verdict: duplicateError?.code === 'yydb.unique.violation' && dupRollbackOk ? PASS : VERDICTS.behavior,
            owner: OWNER.execution,
        });
    }

    // 5. 失败回滚（用户异常）。
    let rollbackError = null;
    try {
        await db.transaction(async (tx) => {
            await tx.execute('Account::update({ account_id: $account, amount: $amount })', {
                account: 'ACC-B',
                amount: 1,
            });
            await tx.execute('Ledger::insert({ ledger_id: $ledger, account_id: $account, order_code: $code, amount: $amount })', {
                ledger: 6,
                account: 'ACC-B',
                code: 'ORD-D',
                amount: 5,
            });
            throw new RangeError('business aborted');
        });
    } catch (error) {
        rollbackError = errorResult(error);
    }
    const rollbackAccounts = await db.table(Account).collect();
    const rollbackLedger = await db.table(Ledger).collect();
    const rollbackOk = rollbackError?.name === 'RangeError'
        && !diffRows(canonRows(rollbackAccounts), canonRows(VOS_AFTER_TXN_ACCOUNTS))
        && !diffRows(canonRows(rollbackLedger), canonRows(VOS_AFTER_TXN_LEDGER));
    checks.push({
        id: 'vos.rollback-user-error',
        expected: 'RangeError 原样抛给调用方；ACC-B 与 Ledger 不变；连接仍可用',
        actual: `${rollbackError ? `${rollbackError.name}:${rollbackError.code}` : 'NO ERROR'}；accounts=${diffRows(canonRows(rollbackAccounts), canonRows(VOS_AFTER_TXN_ACCOUNTS)) ?? '一致'} ledger=${diffRows(canonRows(rollbackLedger), canonRows(VOS_AFTER_TXN_LEDGER)) ?? '一致'}`,
        verdict: rollbackOk ? PASS : VERDICTS.recovery,
        owner: OWNER.execution,
    });

    // 6. 主键同键重写：上游 VOS insert 是键控覆盖，不产生第二行。
    {
        const upsertPath = join(work, 'upsert.yydb');
        const upsertDb = new Yydb({ storage: { filename: upsertPath } });
        await upsertDb.open();
        await upsertDb.ensureSchema([Account]);
        await upsertDb.table(Account).insert({ account_id: 'ACC-A', amount: 1000, label: 'alpha' });
        await upsertDb.table(Account).insert({ account_id: 'ACC-A', amount: 777, label: 'rewritten' });
        const upsertRows = await upsertDb.table(Account).collect();
        const upsertOk = !diffRows(canonRows(upsertRows), canonRows([{ account_id: 'ACC-A', amount: 777, label: 'rewritten' }]));
        checks.push({
            id: 'vos.primary-key-single-row',
            expected: '同主键 insert 为键控覆盖：只保留 1 行且值为最新（contract: database.execution/tests/engine/unique_index.rs 同名用例）',
            actual: upsertOk ? `rows=${upsertRows.length} 值为最新` : `rows=${canonRows(upsertRows).join(' | ')}`,
            verdict: upsertOk ? PASS : VERDICTS.behavior,
            owner: OWNER.execution,
        });
        await upsertDb.close();
    }

    // 7. i64 精确值：2^53+1 写入、prepared 参数绑定与唯一索引点查。
    await db.table(Ledger).insert({ ledger_id: VOS_BIG, account_id: 'ACC-A', order_code: 'ORD-BIG', amount: VOS_BIG });
    const bigRows = await stmt.execute({ min: VOS_BIG, max: VOS_BIG });
    checks.push({
        id: 'vos.exact-i64',
        expected: `2^53+1 精确往返：ledger_id/amount=${VOS_BIG}`,
        ...rowsResult(bigRows, VOS_INDEX_ORD_BIG),
        owner: OWNER.binding,
    });
    const byCode = await db.prepare('Ledger.all().filter(row => row.order_code == $code).collect()');
    const indexRows = await byCode.execute({ code: 'ORD-BIG' });
    checks.push({
        id: 'vos.unique-index-point-query',
        expected: 'ORD-BIG 唯一索引点查只返回预期行',
        ...rowsResult(indexRows, VOS_INDEX_ORD_BIG),
        owner: OWNER.execution,
        note: '只能核对结果等价；产品未暴露 access path，无法断言是否走索引。',
    });

    await db.close();

    // 8. 事务未提交时杀进程：重开不得出现 ORD-PRE，金额保持 900。
    await crashRun(paths.productEntry, 'precommit', dbPath);
    const afterPre = new Yydb({ storage: { filename: dbPath } });
    await afterPre.open();
    const preAccounts = await afterPre.table(Account).collect();
    const preLedger = await afterPre.table(Ledger).collect();
    const preOk = !diffRows(canonRows(preAccounts), canonRows(VOS_PRE_CRASH_ACCOUNTS))
        && !diffRows(canonRows(preLedger), canonRows(VOS_PRE_CRASH_LEDGER));
    checks.push({
        id: 'vos.crash-before-commit',
        expected: '未提交事务随进程死亡消失：ACC-A=900 且无 ORD-PRE',
        actual: preOk ? 'accounts/ledger 与崩溃前预期一致'
            : `accounts=${diffRows(canonRows(preAccounts), canonRows(VOS_PRE_CRASH_ACCOUNTS)) ?? 'ok'} ledger=${diffRows(canonRows(preLedger), canonRows(VOS_PRE_CRASH_LEDGER)) ?? 'ok'}`,
        verdict: preOk ? PASS : VERDICTS.recovery,
        owner: OWNER.recovery,
    });
    await afterPre.close();

    // 9. 确认提交后杀进程：重开必须看到最终状态。
    await crashRun(paths.productEntry, 'commit', dbPath);
    const reopened = new Yydb({ storage: { filename: dbPath } });
    await reopened.open();
    const finalAccounts = await reopened.table(Account).collect();
    const finalLedger = await reopened.table(Ledger).collect();
    const finalOk = !diffRows(canonRows(finalAccounts), canonRows(VOS_FINAL_ACCOUNTS))
        && !diffRows(canonRows(finalLedger), canonRows(VOS_FINAL_LEDGER));
    checks.push({
        id: 'vos.crash-after-committed',
        expected: '确认提交后 SIGKILL：ACC-A=800，Ledger 含 ORD-COM=40',
        actual: finalOk ? `accounts=${finalAccounts.length} ledger=${finalLedger.length} 与独立预期一致`
            : `accounts=${diffRows(canonRows(finalAccounts), canonRows(VOS_FINAL_ACCOUNTS)) ?? 'ok'} ledger=${diffRows(canonRows(finalLedger), canonRows(VOS_FINAL_LEDGER)) ?? 'ok'}`,
        verdict: finalOk ? PASS : VERDICTS.recovery,
        owner: OWNER.recovery,
    });

    const reopenByCode = await reopened.prepare('Ledger.all().filter(row => row.order_code == $code).collect()');
    const comRows = await reopenByCode.execute({ code: 'ORD-COM' });
    checks.push({
        id: 'vos.reopen-index-oracle',
        expected: '重开后 ORD-COM 唯一索引点查只返回预期行',
        ...rowsResult(comRows, VOS_INDEX_ORD_COM),
        owner: OWNER.recovery,
    });

    const reopenSchema = await reopened.getSchema();
    const reopenInfo = reopenByCode.info;
    checks.push({
        id: 'vos.reopen-schema-fingerprint',
        expected: `重开后 version=1 fingerprint=${VOS_SCHEMA_FINGERPRINT}`,
        actual: `version=${reopenSchema.version} fingerprint=${reopenInfo.schemaFingerprint} documentMatch=${reopenSchema.document === VOS_SCHEMA_DOCUMENT}`,
        verdict: reopenSchema.version === 1 && reopenInfo.schemaFingerprint === VOS_SCHEMA_FINGERPRINT ? PASS : VERDICTS.recovery,
        owner: OWNER.recovery,
    });

    await reopened.close();
    rmSync(work, { recursive: true, force: true });

    return {
        id,
        checks,
        ...summarizeCase(checks),
    };
}
