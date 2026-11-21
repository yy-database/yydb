// 冻结 oracle：手写的 schema 文档、行预期与索引点查预期。
//
// 这里的所有值都在用例设计时人工列出，或由冻结文本在本文件内重新计算；
// 不调用被测 engine 生成任何预期，也不复用产品 emitSource 的输出。

import { fnv1a64Hex } from './harness-kit.mjs';

export const ORACLE_VERSION = 'yydb-admission-oracle/1.0.0';

/** VOS-01 的冻结 schema 文档（人工书写，逐字节与发布态对比）。 */
export const VOS_SCHEMA_DOCUMENT = [
    'table Account {',
    '    @@account_id: utf8,',
    '    amount: i64,',
    '    label: utf8,',
    '}',
    '',
    'table Ledger {',
    '    @@ledger_id: i64,',
    '    account_id: utf8,',
    '    @order_code: utf8,',
    '    amount: i64,',
    '}',
    '',
].join('\n');

export const VOS_SCHEMA_FINGERPRINT = fnv1a64Hex(VOS_SCHEMA_DOCUMENT);

/** VOS-01 种子；固定值，不含随机。 */
export const VOS_SEED_ACCOUNTS = [
    { account_id: 'ACC-A', amount: 1000, label: 'alpha' },
    { account_id: 'ACC-B', amount: 500, label: 'beta' },
];

export const VOS_SEED_LEDGER = [
    { ledger_id: 1, account_id: 'ACC-A', order_code: 'ORD-A', amount: 100 },
    { ledger_id: 2, account_id: 'ACC-B', order_code: 'ORD-B', amount: 50 },
];

export const VOS_BIG = 9007199254740993n;

/** 事务写两张表之后（未崩溃前）的独立预期。 */
export const VOS_AFTER_TXN_ACCOUNTS = [
    { account_id: 'ACC-A', amount: 900, label: 'alpha' },
    { account_id: 'ACC-B', amount: 500, label: 'beta' },
];

export const VOS_AFTER_TXN_LEDGER = [
    ...VOS_SEED_LEDGER,
    { ledger_id: 3, account_id: 'ACC-A', order_code: 'ORD-C', amount: 25 },
];

/** 大整数写入后、崩溃前的独立预期。 */
export const VOS_PRE_CRASH_ACCOUNTS = VOS_AFTER_TXN_ACCOUNTS;

export const VOS_PRE_CRASH_LEDGER = [
    ...VOS_AFTER_TXN_LEDGER,
    { ledger_id: 9007199254740993n, account_id: 'ACC-A', order_code: 'ORD-BIG', amount: 9007199254740993n },
];

/** 子进程确认提交后被 SIGKILL，重开必须看到的最终状态。 */
export const VOS_FINAL_ACCOUNTS = [
    { account_id: 'ACC-A', amount: 800, label: 'alpha' },
    { account_id: 'ACC-B', amount: 500, label: 'beta' },
];

export const VOS_FINAL_LEDGER = [
    ...VOS_PRE_CRASH_LEDGER,
    { ledger_id: 4, account_id: 'ACC-A', order_code: 'ORD-COM', amount: 40 },
];

/** 唯一索引/全量结果用独立预期逐条核对。 */
export const VOS_INDEX_ORD_COM = [
    { ledger_id: 4, account_id: 'ACC-A', order_code: 'ORD-COM', amount: 40 },
];

export const VOS_INDEX_ORD_BIG = [
    { ledger_id: 9007199254740993n, account_id: 'ACC-A', order_code: 'ORD-BIG', amount: 9007199254740993n },
];

/** 多参数 prepared 的独立预期：50..200 命中 L1/L2，按主键升序。 */
export const VOS_RANGE_50_TO_200 = [VOS_SEED_LEDGER[0], VOS_SEED_LEDGER[1]];

/** DDL-02 的冻结 schema（人工书写）。 */
export const DDL_BASE_DOCUMENT = [
    'table Item {',
    '    @@item_id: i64,',
    '    label: utf8,',
    '    @sku: utf8,',
    '    qty: i64,',
    '}',
    '',
].join('\n');

export const DDL_RENAMED_FIELD_DOCUMENT = [
    'table Item {',
    '    @@item_id: i64,',
    '    display_name: utf8,',
    '    @sku: utf8,',
    '    qty: i64,',
    '}',
    '',
].join('\n');

export const DDL_RENAMED_UNIQUE_DOCUMENT = [
    'table Item {',
    '    @@item_id: i64,',
    '    label: utf8,',
    '    @code: utf8,',
    '    qty: i64,',
    '}',
    '',
].join('\n');

export const DDL_ADDED_OPTIONAL_DOCUMENT = [
    'table Item {',
    '    @@item_id: i64,',
    '    label: utf8,',
    '    @sku: utf8,',
    '    qty: i64,',
    '    note: utf8?,',
    '}',
    '',
].join('\n');

export const DDL_ILLEGAL_TYPE_DOCUMENT = [
    'table Item {',
    '    @@item_id: i64,',
    '    label: utf8,',
    '    @sku: utf8,',
    '    qty: utf8,',
    '}',
    '',
].join('\n');

export const DDL_SEED_ROWS = [
    { item_id: 1, label: 'a', sku: 'S-1', qty: 3 },
    { item_id: 2, label: 'b', sku: 'S-2', qty: 4 },
];

/**
 * rename label→display_name 发布后，存量行按新字段名重写：字段身份不变
 * （同一主键、同一值），旧名 `label` 不再保留。
 */
export const DDL_RENAMED_IDENTITY_ROWS = [
    { item_id: 1, display_name: 'a', sku: 'S-1', qty: 3 },
    { item_id: 2, display_name: 'b', sku: 'S-2', qty: 4 },
];

/** rename label→display_name 之后：存量 2 行按新键读取，新行同样使用新键。 */
export const DDL_ROWS_AFTER_FIELD_RENAME = [
    ...DDL_RENAMED_IDENTITY_ROWS,
    { item_id: 3, display_name: 'c', sku: 'S-3', qty: 5 },
];
