// 崩溃点用子进程：父进程读到 PREPARED / ACK 后直接 SIGKILL。
//
// 只使用正式包导出（路径由父进程传入），不绕过产品 API 直接写存储。

import { pathToFileURL } from 'node:url';

const [mode, dbPath, productEntry] = process.argv.slice(2);
if (!mode || !dbPath || !productEntry) {
    console.error('usage: child-writer.mjs <precommit|commit> <dbPath> <productEntry>');
    process.exit(2);
}

const { Yydb } = await import(pathToFileURL(productEntry).href);
const db = new Yydb({ storage: { filename: dbPath } });
await db.open();

// 让进程在“事务未结束”时保持存活，等待父进程杀进程。
const keepAlive = setInterval(() => {}, 1000);

if (mode === 'precommit') {
    void db.transaction(async (tx) => {
        await tx.execute('Account::update({ account_id: $account, amount: $amount })', {
            account: 'ACC-A',
            amount: 50,
        });
        await tx.execute('Ledger::insert({ ledger_id: $ledger, account_id: $account, order_code: $code, amount: $amount })', {
            ledger: 5,
            account: 'ACC-A',
            code: 'ORD-PRE',
            amount: 7,
        });
        process.stdout.write('PREPARED\n');
        await new Promise(() => {});
    });
} else if (mode === 'commit') {
    await db.transaction(async (tx) => {
        await tx.execute('Account::update({ account_id: $account, amount: $amount })', {
            account: 'ACC-A',
            amount: 800,
        });
        await tx.execute('Ledger::insert({ ledger_id: $ledger, account_id: $account, order_code: $code, amount: $amount })', {
            ledger: 4,
            account: 'ACC-A',
            code: 'ORD-COM',
            amount: 40,
        });
    });
    process.stdout.write('ACK\n');
} else {
    console.error(`unknown mode: ${mode}`);
    process.exit(2);
}

void keepAlive;
