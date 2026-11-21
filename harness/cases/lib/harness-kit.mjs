// 业务准入用例的公共工具：分类、独立预期的规范化、schema 指纹与产物身份。
//
// 本文件只做“把两侧值压成同一可比形态”“按冻结文本算指纹”和“记录产物哈希”，
// 不实现任何被测产品语义。真值来自用例里手写的行/索引预期与冻结 schema 文档。

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PASS = '通过';

/** 分类只允许这六个值，见验收计划 §9.2。 */
export const VERDICTS = Object.freeze({
    capability: '能力缺失',
    behavior: '行为错误',
    recovery: '恢复错误',
    performance: '性能不达标',
    unproven: '环境未出证',
    pass: PASS,
});

const VERDICT_RANK = {
    [VERDICTS.recovery]: 5,
    [VERDICTS.behavior]: 4,
    [VERDICTS.performance]: 3,
    [VERDICTS.capability]: 2,
    [VERDICTS.unproven]: 1,
    [PASS]: 0,
};

/** 一个用例内所有 lane 中最严重的分类，以及第一条未通过 lane。 */
export function summarizeCase(checks) {
    let verdict = PASS;
    let firstDivergence = null;
    for (const check of checks) {
        if (check.verdict === PASS) continue;
        if (firstDivergence === null) firstDivergence = `${check.id}: ${check.actual}`;
        if (VERDICT_RANK[check.verdict] > VERDICT_RANK[verdict]) verdict = check.verdict;
    }
    return { verdict, firstDivergence };
}

/**
 * 统一单元格形态：整数按十进制字符串保存，不做 53 位截断。
 * 产品把安全范围的 i64 返回为 number、超出时返回 bigint，两者压成同一形态。
 */
export function canonValue(value) {
    if (value === null || value === undefined) return 'null';
    if (typeof value === 'bigint') return `int:${value}`;
    if (typeof value === 'number') return Number.isInteger(value) ? `int:${value}` : `real:${value}`;
    if (typeof value === 'boolean') return `bool:${value}`;
    if (typeof value === 'string') return `text:${value}`;
    if (value instanceof Uint8Array) return `bytes:${Buffer.from(value).toString('hex')}`;
    if (Array.isArray(value)) return `[${value.map(canonValue).join(',')}]`;
    if (typeof value === 'object') {
        const keys = Object.keys(value).sort();
        return `{${keys.map((key) => `${key}:${canonValue(value[key])}`).join(',')}}`;
    }
    return `text:${String(value)}`;
}

/** 行数组规范化：按规范化后的整行排序，避免行序影响判定。 */
export function canonRows(rows) {
    return rows.map((row) => canonValue(row)).sort();
}

/** 首个差异的可读描述；完全一致返回 null。 */
export function diffRows(actual, expected) {
    if (actual.length !== expected.length) return `row count ${actual.length} vs ${expected.length}`;
    for (let index = 0; index < actual.length; index += 1) {
        if (actual[index] !== expected[index]) return `row ${index}: ${actual[index]} vs ${expected[index]}`;
    }
    return null;
}

/** FNV-1a 64-bit 十六进制；与产品 `schemaFingerprint` / `sourceFingerprint` 同一算法。 */
export function fnv1a64Hex(text) {
    let hash = 0xcbf29ce484222325n;
    for (const byte of Buffer.from(text, 'utf8')) {
        hash ^= BigInt(byte);
        hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
    }
    return hash.toString(16).padStart(16, '0');
}

/** 去掉临时安装目录，保证冻结观测跨运行可比。 */
export function scrubTempPaths(text) {
    return String(text)
        .replace(/[A-Za-z]:\\[^\r\n"']*?yydb-admission-[^\r\n"']*/g, '<tmp>/consumer')
        .replace(/\/[^\s"']*?yydb-admission-[^\s"']*/g, '<tmp>/consumer');
}

/** 调试用进度输出；仅 YYDB_ADMISSION_TRACE=1 时写到 stderr。 */
export function trace(message) {
    if (process.env.YYDB_ADMISSION_TRACE) process.stderr.write(`[admission] ${message}\n`);
}

export function digestOfFile(path) {
    return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** 一个实际产物文件的身份；缺失时返回 null，不伪造哈希。 */
export function fileIdentity(path) {
    if (typeof path !== 'string' || !existsSync(path)) return null;
    const bytes = readFileSync(path);
    return { path, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length };
}

export function toEntryUrl(path) {
    return pathToFileURL(path).href;
}

/** 从消费者或工作区包解析依赖；调用方负责给出存在的 package.json。 */
export function requireFrom(packageJsonPath) {
    return createRequire(packageJsonPath);
}

export function platformKey(platform = process.platform, arch = process.arch) {
    const key = `${platform}-${arch}`;
    return ['win32-x64', 'linux-x64', 'darwin-x64', 'darwin-arm64'].includes(key) ? key : null;
}

/** 临时工作区：每个 lane 独立目录，便于崩溃/重开互不污染。 */
export function createWorkspace(root, label) {
    return join(root, label);
}
