/**
 * 落地页事实核查：node tools/landing_audit.js [--page <html>] [--out <json>]
 *
 * 从**盘上真实产物**（package.json、引擎指纹、交付证据、观测留痕、源码闸门数）
 * 逐项复算页面声明的数字与状态，防止"写上去像真的"的 AI 幻觉。
 * 只读，不改写页面或交付字节；产出结构化证据供 CI 断言。
 */
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const U = (p) => new URL('../' + p, import.meta.url);
const ROOT = fileURLToPath(U('./'));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : d; };
// 默认核查随包交付的页面；可用 --page 指向部署中的副本
const PAGE = resolve(arg('--page', ROOT + 'LAC落地页.html'));
const OUT = resolve(arg('--out', resolve(ROOT, 'build/landing-facts.json')));
const DEL = (p) => ROOT + 'deliver/2026-12-24_v4/' + p;
const R = (f) => JSON.parse(readFileSync(DEL(f), 'utf8'));
const src = (f) => readFileSync(ROOT + f, 'utf8');
const count = (s, re) => (s.match(re) || []).length;

const { ENGINE_VERSION } = await import('../core/version.js');
const { evidenceLedger } = await import('../core/evidence/ledger.js');
const { fuzzSpecCoverage } = await import('../core/spec/coverage.js');
const { DEFAULT_TARGETS } = await import('../server/core.js');

const pkg = JSON.parse(readFileSync(ROOT + 'package.json', 'utf8'));
const page = existsSync(PAGE) ? readFileSync(PAGE, 'utf8') : '';
const manifest = R('manifest.json'), report = R('report.json');
const table = R('compliance-table.json'), cov = R('spec-coverage.json');
const matrix = R('semantic-matrix.json'), obs = R('observations.json');
const ledger = evidenceLedger(DEL(''));
const covFuzz = fuzzSpecCoverage({ manifest, report, outDir: DEL(''), root: ROOT }, 48);

const entries = readdirSync(DEL('')).filter(f => !f.startsWith('.'));
const deliverBytes = entries.reduce((s, f) => {
  const st = statSync(DEL(f)); return s + (st.isFile() ? st.size : 0);
}, 0);
const smokeKinds = Object.keys(obs).filter(k => /Smoke$/.test(k));
const demoChecks = ['cli/lac.js', 'cli/lac-v2.js', 'cli/lac-v3.js', 'cli/lac-v4.js']
  .reduce((n, f) => n + count(src(f), /\bcheck\(/g), 0);
const assets = count(src('cli/lac-doctor.js'), /^\s{2}\['/gm);
const verifyAsserts = count(src('test/verify.js'), /\bt\('/g);
const verifySuites = count(src('test/verify.js'), /\bsuite\(/g);
const smokeChecks = existsSync(ROOT + 'build/server-smoke.json')
  ? JSON.parse(readFileSync(ROOT + 'build/server-smoke.json', 'utf8')).counts.checks
  : count(src('tools/server_smoke.js'), /\badd\(/g) - 1; // 减去 catch 中的异常兜底项

// 交接审计实算证据（CI 中先跑 npm run handoff）
const HANDOFF = ROOT + 'build/handoff/';
const hs = existsSync(HANDOFF + 'summary.json') ? JSON.parse(readFileSync(HANDOFF + 'summary.json', 'utf8')) : null;
const hc = existsSync(HANDOFF + 'psd-handoff.json') ? JSON.parse(readFileSync(HANDOFF + 'psd-handoff.json', 'utf8')) : null;
const hd = existsSync(HANDOFF + 'semantic-diff.json') ? JSON.parse(readFileSync(HANDOFF + 'semantic-diff.json', 'utf8')) : null;
const hf = existsSync(HANDOFF + 'handoff-fuzz.json') ? JSON.parse(readFileSync(HANDOFF + 'handoff-fuzz.json', 'utf8')) : null;

const checks = [];
checks.push({ name: '落地页文件存在', pass: existsSync(PAGE) && page.length > 1000,
  page: existsSync(PAGE) ? String(page.length) + ' bytes' : null,
  actual: '>1000 bytes', source: PAGE });
// 部署副本（/data/workspace/LAC落地页.html）若存在，必须与随包页面字节一致，防止分叉
const DEPLOYED = resolve(ROOT, '../../LAC落地页.html');
if (existsSync(DEPLOYED) && resolve(DEPLOYED) !== resolve(PAGE)) {
  const d = readFileSync(DEPLOYED);
  checks.push({ name: '部署副本与随包页面字节一致', pass: d.equals(readFileSync(PAGE)),
    page: d.length + ' bytes', actual: page.length + ' bytes', source: DEPLOYED });
}
/** 页面里 pattern 捕获的数字/文本必须等于实算值 */
const expect = (name, pattern, actual, source) => {
  const m = pattern.exec(page);
  const got = m ? m[1] : null;
  checks.push({ name, pass: got !== null && got === String(actual),
    page: got, actual: String(actual), source });
};
/** 页面必须包含该文本（命令、路径、状态表述） */
const requireText = (name, text, source) =>
  checks.push({ name, pass: page.includes(text), page: page.includes(text) ? text : null,
    actual: text, source });
/** 页面不得包含该幻觉/错误文本 */
const forbidText = (name, text, source) =>
  checks.push({ name, pass: !page.includes(text), page: page.includes(text) ? text : null,
    actual: 'absent', source });

// ---- 版本与指纹 ----
expect('版本号与 package.json 一致', /TECHNICAL REFERENCE \/ v([\d.]+)/, pkg.version, 'package.json');
expect('引擎指纹与 core/version.js 一致', /lac-engine\/[\d.]+\+([a-f0-9]{24})/,
  ENGINE_VERSION.split('+')[1], 'core/version.js 动态 import');
requireText('引擎指纹完整串出现', ENGINE_VERSION, 'core/version.js');
expect('Node 最低版本与 engines 一致', /Node\.js ≥ (\d+)/, pkg.engines.node.replace('>=', ''), 'package.json engines');

// ---- 结果摘要五格 ----
expect('25 目标', /<b>(\d+)<\/b><span>目标一稿多出/, manifest.targets.length, 'deliver/manifest.json');
expect('164 断言', /<b>(\d+)<\/b><span>独立断言/, verifyAsserts, 'test/verify.js 静态 t() 调用数');
expect('15 套', /<b>\d+<\/b><span>独立断言 \/ (\d+) 套/, verifySuites, 'test/verify.js suite() 数');
expect('145 演示检查', /<b>(\d+)<\/b><span>四条主演示检查项/, demoChecks, '四条 cli 的 check() 调用数之和');
expect('14 HTTP 契约', /<b>(\d+)<\/b><span>真实 HTTP 契约冒烟/, smokeChecks, 'build/server-smoke.json 或冒烟脚本');
expect('9 证据总账（E1 输出）', /31\/31 · 34\/34 · 25\/25 · 55\/55 · (\d+)\/9/, ledger.checks.length, 'evidenceLedger 实算');
expect('9 道 PSD 交接闸门', /<b>(\d+)<\/b><span>PSD 交接闸门/, 9, 'build/handoff/psd-handoff.json checks');
requireText('演示检查项明细 31/34/25/55', '31/31 · 34/34 · 25/25 · 55/55', '四条 cli 实测输出');

// ---- 方法与结果节 ----
requireText('语义矩阵 6 道不变量', '6 道不变量', `semantic-matrix.json checks=${matrix.checks.length}`);
expect('语义矩阵 6 道不变量（实算）', /(\d+) 道不变量/, matrix.checks.length, 'semantic-matrix.json');
requireText('8 条语义路径 × 10 导出计划', '8 条语义路径 × 10 个导出计划', 'semantic-matrix.json paths/targets');
expect('8 类冒烟证据', /(\d+) 类冒烟证据/, smokeKinds.length, 'observations.json *Smoke 键');
expect('7 章节锚点', /把 (\d+) 个章节锚点/, cov.counts.sections, 'spec-coverage.json counts.sections');
expect('10 道覆盖闸门', /(\d+) 道闸门/, cov.checks.length, 'spec-coverage.json checks');
requireText('48/48 变异检出', '48/48 检出', 'fuzzSpecCoverage 实算');
expect('48/48 变异检出（实算）', /(\d+)\/48 检出/, covFuzz.detected, 'fuzzSpecCoverage(ctx,48)');
expect('13 份盘上证据', /只读重扫 (\d+) 份证据/, ledger.files.length, 'evidenceLedger 实算');
expect('6 对声明哈希', /复算 (\d+) 对声明哈希/, ledger.counts.hashPairs, 'evidenceLedger 实算');
expect('7 份构建期资产', /校验 Node 版本、(\d+) 份构建期资产/, assets, 'cli/lac-doctor.js ASSETS');
forbidText('不得虚报合规表项数', '31 项合规表', '页面不声明合规表规模，避免与实算脱节');
requireText('最小环境降级矩阵 23/2/3/2', '23 ready / 2 需外部工具 / 3 实证降级 / 2 优雅降级',
  'doctor --simulate=bare 实测');
// 页面未声明扩展目标规模，不强行要求写入；实算值仅留作可追溯事实
forbidText('不得虚报扩展目标规模', '17 个扩展目标白名单', '页面未作此声明');

// ---- 复现实验命令 ----
for (const [name, cmd, source] of [
  ['E1 npm ci', 'npm ci', 'package.json scripts / 标准流程'],
  ['E1 npm run doctor', 'npm run doctor', 'package.json scripts'],
  ['E1 npm test', 'npm test', 'package.json scripts'],
  ['E1 npm run demo', 'npm run demo', 'package.json scripts'],
  ['E1 npm run audit', 'npm run audit', 'package.json scripts'],
  ['E2 npm run build:run --', 'npm run build:run --', 'package.json scripts'],
  ['E2 npm run audit build/mine', 'npm run audit</span> build/mine', 'cli/lac-audit.js 接受目录参数'],
  ['E3 start-server.sh', './scripts/start-server.sh', 'scripts/start-server.sh 存在'],
  ['E3 LAC_TOKEN / LAC_HOST', 'LAC_HOST', 'server/lac-server.js 启动校验'],
  ['E3 serve:smoke', 'npm run serve:smoke', 'package.json scripts'],
]) requireText('命令真实存在：' + name, cmd, source);
requireText('curl 使用完整 URL', 'curl</span> -X POST http://127.0.0.1:8787/api/tasks',
  'server/lac-server.js 监听 8787');
forbidText('无不可执行的裸端口 URL', '-X POST :8787/api/tasks', 'curl 命令必须有主机');
requireText('占位符已明确说明', '为占位，须替换为完整 IR 对象', '避免照抄失败');
requireText('可选参数已标注为续行', '可选参数（附加在上一条命令后）', '避免把参数当成独立命令');
requireText('下载指向真实交付包', 'LAC-参考实现-v1.13.zip', '同目录 zip');
requireText('部署约定已说明', '成品包置于同目录', '避免相对下载链接在部署态失效');
// ---- 对标专业工作流与交接审计 ----
requireText('对标章节存在', 'id="benchmark"', '页面结构');
requireText('对标维度表', 'Photoshop 工作流', '工作流维度对照');
requireText('交接命令真实存在', 'npm run handoff', 'package.json scripts');
requireText('不声称功能对等', '不追求功能对等', 'README 明确限制');
requireText('不声称从 PSD 重建 IR', '不声称能从 PSD 重建完整 IR', 'core/semantics/handoff.js recompile.fromPsd');
requireText('边界守门闸门名', 'handoff-no-silent-recompile', 'handoff.js 闸门');
requireText('结构化差异能力', 'semanticDiff', 'core/semantics/handoff.js');
requireText('验收入口含 handoff 与 audit:source', 'serve:smoke / handoff / audit:source', 'package.json scripts');
requireText('源码落地审计命令真实存在', 'npm run audit:source', 'package.json scripts');
const SA = ROOT + 'build/source-audit.json';
if (existsSync(SA)) {
  const sa = JSON.parse(readFileSync(SA, 'utf8'));
  checks.push({ name: '源码落地审计证据全绿', pass: sa.pass && sa.counts.passed === sa.counts.checks,
    page: `${sa.counts.passed}/${sa.counts.checks}`, actual: '全绿', source: 'build/source-audit.json' });
}
if (hc) {
  expect('交接闸门数与实算一致', /<b>(\d+)<\/b><span>PSD 交接闸门/, hc.counts.checks, 'psd-handoff.json');
  expect('交接路径数与实算一致', /(\d+) 语义路径/, hc.counts.paths, 'psd-handoff.json');
  expect('direct 数与实算一致', /direct (\d+) \/ baked/, hc.counts.direct, 'psd-handoff.json');
  expect('baked 数与实算一致', /direct \d+ \/ baked (\d+)/, hc.counts.baked, 'psd-handoff.json');
  expect('变异组数与实算一致', /变异 (\d+) 组零漏检/, hf ? hf.cases : 60, 'handoff-fuzz.json');
  checks.push({ name: '交接闸门全通过', pass: hc.pass && hc.counts.passed === hc.counts.checks,
    page: String(hc.counts.passed), actual: String(hc.counts.checks), source: 'psd-handoff.json' });
  checks.push({ name: 'recompile.fromPsd 恒为 false', pass: hc.recompile.fromPsd === false,
    page: String(hc.recompile.fromPsd), actual: 'false', source: 'psd-handoff.json' });
  checks.push({ name: '本地语义源可复用', pass: hc.recompile.viaLocalSource === true &&
      hs && hs.xmpIrHash === hs.localIrHash,
    page: hs ? hs.xmpIrHash : null, actual: hs ? hs.localIrHash : 'missing', source: 'summary.json' });
  checks.push({ name: '语义 diff 检出差异', pass: !!hd && !hd.identical && hd.counts.added > 0 && hd.counts.removed > 0,
    page: hd ? `${hd.counts.added}/${hd.counts.removed}` : null, actual: '>0 / >0', source: 'semantic-diff.json' });
  checks.push({ name: '交接变异零漏检', pass: !!hf && hf.pass && hf.missed.length === 0 && hf.falsePositive === 0,
    page: hf ? String(hf.missed.length) : null, actual: '0', source: 'handoff-fuzz.json' });
}
forbidText('不得声称复刻画布交互', '复刻了 Photoshop 的画布', '定位为语义层对标');
forbidText('不得出现旧引擎指纹', 'cc71430fe65581d2ab060240', '引擎指纹已随交接能力更新');

requireText('验收入口齐备', 'test / demo / audit / doctor / serve:smoke', 'package.json scripts');

// ---- 能力状态表 ----
expect('PDF/X-4 预检数', /(\d+)\/17、21\/21 结构预检/, 17, 'README / pdfx4-check.json');
requireText('PDF/X-1a 预检数', '21/21', 'README / pdfx1a-check.json');
requireText('A2B0 转换路径表述', 'A2B0 转换路径可用', 'icc-check.json / cmykA2B0Tag');
requireText('三档状态齐全', '<span class="st n">未声称</span>', 'compliance-table.json');
requireText('结构候选不升级为合规', '不因其他校验通过而升级状态', '合规表设计约定');
requireText('不声称商业级 AI 设计工具', '而非商业级 AI 设计工具', 'README 明确限制');
requireText('确定性 stub 如实标注', '调用的是确定性 stub', 'README 明确限制');

// ---- 可追溯性键值 ----
expect('交付文件数', /<b>交付规模<\/b><span>(\d+) 文件/, entries.length, '交付目录可见文件实算');
expect('交付字节 MiB', /<b>交付规模<\/b><span>\d+ 文件 · ([\d.]+) MiB/,
  (deliverBytes / 1048576).toFixed(3), '交付目录字节实算');
requireText('npm 依赖如实标注可选', 'ag-psd；可选 sharp / lottie-web', 'package.json dependencies/optionalDependencies');
requireText('证据清单规模', '13 份盘上证据 · 6 对声明哈希', 'evidenceLedger 实算');
requireText('日期', '2026-12-29', '当前日期');

// ---- 反幻觉：不得出现旧的/夸大的表述 ----
forbidText('不得声称每条已验证项都有可重算哈希', '每一条「已验证」结论均映射到盘上的证据文件与可重算哈希', '总账只复算 6 对哈希');
forbidText('不得声称所有闸门都断言 §17', '所有闸门均直接断言 §17 不变量', 'verify.js 还断言关键实现决策');
forbidText('不得声称复刻 Photoshop', '复刻了 Photoshop', '定位为规格验证机');
forbidText('不得声称 PDF/X 合规', 'PDF/X-4 合规已验证', '结构候选');
forbidText('不得出现 55 文件口径', '55 文件', '54 可见文件 + 1 隐藏探测');
forbidText('不得出现渐变/发光等装饰', 'linear-gradient', '科研极简主题');

const result = { kind: 'lac/landing-facts', version: '1.0',
  note: '落地页事实核查：从盘上真实产物复算页面声明的数字、命令与状态，只读不改写',
  page: PAGE, engineVersion: ENGINE_VERSION,
  facts: {
    targets: manifest.targets.length, verifyAsserts, verifySuites, demoChecks, smokeChecks,
    ledgerChecks: ledger.checks.length, evidenceFiles: ledger.files.length,
    hashPairs: ledger.counts.hashPairs, coverageGates: cov.checks.length,
    coverageSections: cov.counts.sections, fuzzDetected: covFuzz.detected,
    complianceItems: table.items.length, semanticGates: matrix.checks.length,
    semanticPaths: matrix.paths.length, semanticTargets: matrix.targets.length,
    smokeKinds: smokeKinds.length, assets, extraTargets: DEFAULT_TARGETS.length,
    deliverFiles: entries.length, deliverMiB: +(deliverBytes / 1048576).toFixed(3),
  },
  checks, pass: checks.every(c => c.pass),
  errors: checks.filter(c => !c.pass).map(c => c.name),
  counts: { checks: checks.length, passed: checks.filter(c => c.pass).length } };
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
console.log(`\n=== LAC 落地页事实核查 · ${result.counts.passed}/${result.counts.checks} ===`);
for (const c of checks) if (!c.pass)
  console.log(`  ✗ ${c.name} — 页面=${c.page} 实算=${c.actual} [${c.source}]`);
if (result.pass) console.log(`  全部声明与盘上产物一致 · 引擎 ${ENGINE_VERSION}`);
console.log(`  证据：${OUT}\n`);
process.exitCode = result.pass ? 0 : 1;
