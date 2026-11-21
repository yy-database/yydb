// YYDB 业务准入 runner：默认安装态（本地 tarball → 全新消费者），
// 也支持 --source 指向工作区构建产物；按 manifest 校验 lane 声明与冻结观测。
//
// 用法：
//   node harness/cases/run-business-admission.mjs                 # 安装态全量
//   node harness/cases/run-business-admission.mjs --json          # 只输出报告
//   node harness/cases/run-business-admission.mjs --source        # 工作区 dist
//   node harness/cases/run-business-admission.mjs --case YYDB-DDL-02
//   node harness/cases/run-business-admission.mjs --negative vos-duplicate-accepted
//
// 非“通过”lane 会让进程退出码为 1；这正是红测的预期形态，报告仍会完整落盘。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PASS, summarizeCase } from './lib/harness-kit.mjs';
import { REPO_ROOT, loadEnvironment } from './lib/environment.mjs';
import { ORACLE_VERSION } from './lib/oracle.mjs';
import { runVosCase } from './cases/vos.mjs';
import { runDdlCase } from './cases/ddl.mjs';
import { runRemoteCase } from './cases/remote.mjs';

const CASES = [
    { id: 'YYDB-VOS-01', run: runVosCase },
    { id: 'YYDB-DDL-02', run: runDdlCase },
    { id: 'YYDB-REMOTE-03', run: runRemoteCase },
];

const NEGATIVES = {
    'vos-duplicate-accepted': {
        case: 'YYDB-VOS-01',
        options: { duplicateExpectation: 'accepted' },
        expectLane: 'vos.duplicate-business-key',
        reason: '把重复业务键当作可接受，lane 必须以行为错误失败',
    },
    'ddl-skip-rename-commit': {
        case: 'YYDB-DDL-02',
        options: { skipRenameCommit: true },
        expectLane: 'ddl.publish-rename-field',
        reason: '跳过 rename commit 却断言已发布，lane 必须失败',
    },
    'remote-auth-accept-wrong-token': {
        case: 'YYDB-REMOTE-03',
        options: { authExpectation: 'accept' },
        expectLane: 'remote.auth-reject',
        reason: '把无效 token 当作可接受，lane 必须以行为错误失败',
    },
    'remote-missing-vos-lane': {
        case: 'YYDB-REMOTE-03',
        options: { dropLane: 'remote.vos-transaction' },
        expectLane: null,
        reason: '丢掉 remote.vos-transaction 后，manifest 必须报 lane 缺失',
    },
};

function parseArgs(argv) {
    const args = { json: false, mode: 'install', caseFilter: null, negative: null };
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        if (arg === '--json') args.json = true;
        else if (arg === '--source') args.mode = 'source';
        else if (arg === '--install') args.mode = 'install';
        else if (arg === '--case') args.caseFilter = argv[++index] ?? null;
        else if (arg === '--negative') args.negative = argv[++index] ?? null;
        else if (arg === '--help' || arg === '-h') args.help = true;
        else throw new Error(`unknown argument: ${arg}`);
    }
    return args;
}

function loadManifest() {
    const path = join(REPO_ROOT, 'harness', 'cases', 'manifest.json');
    return JSON.parse(readFileSync(path, 'utf8'));
}

function manifestProblems({ manifest, reportedCases, mode, negative, allCases }) {
    const problems = [];
    if (manifest.schemaVersion !== 1) problems.push(`manifest.schemaVersion=${manifest.schemaVersion}，期望 1`);
    if (manifest.oracle?.version !== ORACLE_VERSION) {
        problems.push(`manifest.oracle.version=${manifest.oracle?.version}，期望 ${ORACLE_VERSION}`);
    }

    if (allCases) {
        const declaredIds = manifest.cases.map((entry) => entry.id);
        const reportedIds = reportedCases.map((entry) => entry.id);
        if (JSON.stringify(declaredIds) !== JSON.stringify(reportedIds)) {
            problems.push(`manifest case 集与运行不一致：declared=${declaredIds.join(',')} reported=${reportedIds.join(',')}`);
        }
    }

    for (const declared of manifest.cases) {
        const reported = reportedCases.find((entry) => entry.id === declared.id);
        if (!reported) continue;
        const declaredLanes = declared.lanes.map((lane) => lane.id);
        const reportedLanes = reported.checks.map((check) => check.id);
        const missing = declaredLanes.filter((lane) => !reportedLanes.includes(lane));
        const extra = reportedLanes.filter((lane) => !declaredLanes.includes(lane));
        if (missing.length > 0) problems.push(`${declared.id} 缺少声明 lane: ${missing.join(',')}`);
        if (extra.length > 0 && allCases) problems.push(`${declared.id} 出现未声明 lane: ${extra.join(',')}`);

        // 冻结观测只对比安装态（主 lane）；--source 是调试入口，不参与漂移判定。
        if (allCases && !negative && mode === 'install') {
            if (declared.observed?.verdict !== reported.verdict) {
                problems.push(`${declared.id} verdict 漂移：manifest=${declared.observed?.verdict} 本次=${reported.verdict}`);
            }
            if (declared.observed?.firstDivergence !== (reported.firstDivergence ?? null)) {
                problems.push(`${declared.id} firstDivergence 漂移：manifest=${declared.observed?.firstDivergence} 本次=${reported.firstDivergence ?? null}`);
            }
            for (const declaredLane of declared.lanes) {
                const reportedLane = reported.checks.find((check) => check.id === declaredLane.id);
                if (!reportedLane) continue;
                if (declaredLane.observed?.verdict !== reportedLane.verdict) {
                    problems.push(`${declared.id}/${declaredLane.id} verdict 漂移：manifest=${declaredLane.observed?.verdict} 本次=${reportedLane.verdict}`);
                }
            }
        }
    }
    return problems;
}

function summarize(reportedCases) {
    const lanes = reportedCases.flatMap((entry) => entry.checks);
    const byVerdict = {};
    for (const lane of lanes) byVerdict[lane.verdict] = (byVerdict[lane.verdict] ?? 0) + 1;
    return {
        cases: reportedCases.length,
        lanes: lanes.length,
        passing: lanes.filter((lane) => lane.verdict === PASS).length,
        byVerdict,
    };
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (args.help) {
        console.log('node harness/cases/run-business-admission.mjs [--install|--source] [--json] [--case ID] [--negative NAME]');
        return 0;
    }

    const negative = args.negative ? NEGATIVES[args.negative] : null;
    if (args.negative && !negative) throw new Error(`unknown negative: ${args.negative}`);

    const selected = CASES.filter((entry) => {
        if (negative && entry.id !== negative.case) return false;
        if (args.caseFilter && !entry.id.includes(args.caseFilter)) return false;
        return true;
    });
    if (selected.length === 0) throw new Error('no case selected');

    const environment = await loadEnvironment({ mode: args.mode });
    const reportedCases = [];
    const runtimeProblems = [];

    try {
        for (const entry of selected) {
            const options = negative && negative.case === entry.id ? negative.options : {};
            let reported;
            try {
                reported = await entry.run({
                    product: environment.product,
                    paths: environment.paths,
                    repoRoot: REPO_ROOT,
                    workRoot: environment.workRoot,
                    mode: args.mode,
                    options,
                });
            } catch (error) {
                reported = {
                    id: entry.id,
                    checks: [{
                        id: `${entry.id}.fatal`,
                        expected: '用例完整执行',
                        actual: `未完成：${error?.stack?.split('\n').slice(0, 3).join(' | ') ?? String(error)}`,
                        verdict: '环境未出证',
                        owner: 'runner：用例编排/环境',
                    }],
                    verdict: '环境未出证',
                    firstDivergence: `${entry.id}.fatal`,
                };
                runtimeProblems.push(`${entry.id} 用例未能完成：${error?.message ?? error}`);
            }
            reportedCases.push(reported);
        }
    } finally {
        environment.cleanup();
    }

    const allCases = !args.caseFilter && !negative;
    const manifest = loadManifest();
    const problems = [
        ...runtimeProblems,
        ...manifestProblems({ manifest, reportedCases, mode: args.mode, negative, allCases }),
    ];

    // 负例判定：必须出现指定 lane 的非通过，或（丢 lane 负例）manifest 报缺失。
    let negativeResult = null;
    if (negative) {
        const lane = negative.expectLane
            ? reportedCases[0]?.checks.find((check) => check.id === negative.expectLane)
            : null;
        const laneFailed = negative.expectLane ? Boolean(lane && lane.verdict !== PASS) : false;
        const laneDroppedDetected = negative.expectLane === null
            && problems.some((problem) => problem.includes('缺少声明 lane'));
        negativeResult = {
            name: args.negative,
            reason: negative.reason,
            expectedLane: negative.expectLane,
            detected: laneFailed || laneDroppedDetected,
            detail: laneFailed
                ? `${negative.expectLane} verdict=${lane.verdict} actual=${String(lane.actual).slice(0, 160)}`
                : laneDroppedDetected
                    ? 'manifest 已报告声明 lane 缺失'
                    : `未检测到预期失败：${JSON.stringify(lane ?? reportedCases[0]?.checks.map((check) => check.id))}`,
        };
        if (!negativeResult.detected) problems.push(`负例未被区分：${negativeResult.detail}`);
    }

    const report = {
        generatedAt: new Date().toISOString(),
        oracle: { version: ORACLE_VERSION, model: '人工行/索引预期 + 冻结 schema 文档 + 独立 FNV-1a 指纹 + 重开结果' },
        identity: environment.identity,
        run: {
            mode: args.mode,
            caseFilter: args.caseFilter,
            negative: args.negative,
            allCases,
        },
        cases: reportedCases,
        summary: summarize(reportedCases),
        negative: negativeResult,
        problems,
    };

    const reportsDir = join(REPO_ROOT, 'harness', 'cases', 'reports');
    mkdirSync(reportsDir, { recursive: true });
    writeFileSync(join(reportsDir, 'latest.json'), `${JSON.stringify(report, null, 2)}\n`);

    if (args.json) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        for (const entry of reportedCases) {
            console.log(`\n[${entry.id}] ${entry.verdict}${entry.firstDivergence ? ` · 首次分叉 ${entry.firstDivergence}` : ''}`);
            for (const check of entry.checks) {
                console.log(`  ${check.verdict === PASS ? 'PASS' : check.verdict.padEnd(4)} ${check.id}`);
                if (check.verdict !== PASS) console.log(`       期望: ${check.expected}\n       实见: ${check.actual}`);
            }
        }
        console.log(`\nsummary: ${report.summary.passing}/${report.summary.lanes} lanes 通过`);
        if (negativeResult) console.log(`negative: ${negativeResult.detected ? '已区分' : '未区分'} · ${negativeResult.detail}`);
        if (problems.length > 0) {
            console.log('\nproblems:');
            for (const problem of problems) console.log(`  - ${problem}`);
        }
    }

    const poisoned = problems.length > 0 || reportedCases.some((entry) => entry.verdict !== PASS);
    return poisoned ? 1 : 0;
}

main()
    .then((code) => process.exit(code))
    .catch((error) => {
        console.error(error?.stack ?? String(error));
        process.exit(2);
    });
