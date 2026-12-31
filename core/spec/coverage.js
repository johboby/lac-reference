import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { canonicalize, sha256Hex } from '../ir/index.js';

/**
 * 规格覆盖矩阵：把 §17 的章节锚点 → 实现闸门 → 验收断言 → 盘上证据文件串成一条可复核的链。
 *
 * 与 evidenceLedger（证据文件 ↔ 合规表）不同，这里回答的是：
 * 「README 声称覆盖的每条规格章节，究竟由哪些真实存在的 gate / 断言 / 文件支撑？」
 * 所有引用都做**存在性校验**：gate 名从源码静态提取、断言名从 verify.js 静态提取、
 * 证据文件从交付目录列出；映射里写一个不存在的名字就会红。
 *
 * 诚实边界：章节锚点沿用 README 已建立的映射，不复述规格条文原文；
 * `proxy` 只描述「本实现里的可验证代理」，不冒充规格要求本身。
 */
export const COVERAGE_VERSION = '1.0';

const sha = (s) => sha256Hex(Buffer.from(s));

// 变异属性测试会在同一进程里跑几十次 specCoverage，而源码集合在这些调用之间不变。
// 每次重新遍历几百个源文件会让通用构建自检慢到不可落地；按 root 做进程内 memo。
const sourceCache = new Map();
export function clearSourceCache() { sourceCache.clear(); }
function cachedSources(root) {
  if (!sourceCache.has(root)) sourceCache.set(root, {
    gates: sourceGateNames(root), assertions: sourceAssertions(root) });
  return sourceCache.get(root);
}

/** 从源码静态提取 gate 名（含 checks.push({ gate: '...' }) 与 { gate: '...' } 两种写法） */
export function sourceGateNames(root) {
  const found = new Set();
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const p = dir + '/' + name;
      if (statSync(p).isDirectory()) {
        if (!['node_modules', 'deliver', 'cache', 'assets'].includes(name)) walk(p);
      } else if (name.endsWith('.js')) {
        const s = readFileSync(p, 'utf8');
        for (const m of s.matchAll(/gate:\s*'([^']+)'/g)) found.add(m[1]);
      }
    }
  };
  for (const d of ['core', 'adapters', 'gates', 'orchestrate']) {
    const p = root + d; if (existsSync(p) && statSync(p).isDirectory()) walk(p);
  }
  return found;
}

/** 从 test/verify.js 静态提取断言名与分组名 */
export function sourceAssertions(root) {
  const p = root + 'test/verify.js';
  if (!existsSync(p)) return { names: new Set(), suites: [] };
  const s = readFileSync(p, 'utf8');
  const names = new Set([...s.matchAll(/\bt\('([^']+)'/g)].map(m => m[1]));
  const suites = [...s.matchAll(/suite\((\d+),\s*'([^']+)'\)/g)].map(m => ({ index: Number(m[1]), name: m[2] }));
  return { names, suites };
}

/** README 已建立的章节锚点 → 本实现的可验证代理（不复述规格条文） */
const SECTIONS = [
  { anchor: '§17.1', proxy: '语义路径 / IR 结构与锁不进入渲染',
    gates: ['ir-linter', 'semantic-path-wellformed-unique', 'semantic-exact-disposition', 'layer-naming'],
    suites: [2, 11], assertions: ['IR linter：锁/注释不进入 nodes，路径无重复'],
    evidence: ['semantics-check.json', 'semantic-matrix.json'], evidenceOwner: ['semantics', 'semantics'] },
  { anchor: '§17.2', proxy: '多目标导出计划、适配器能力与确定性字节',
    gates: ['deterministic-no-timestamp', 'deterministic-dos-time', 'metadata-fixed',
      'exr-bytes-deterministic', 'bridge-bytes-deterministic', 'figma-bytes-deterministic'],
    suites: [7, 11], assertions: ['确定性 CMYK ICC v2.3：prtr/CMYK/XYZ + acsp + A2B0 lut16Type'],
    evidence: ['exr-check.json', 'figma-check.json', 'bridge-check.json', 'report.json'], evidenceOwner: ['exr', 'figma', 'bridge', 'core'] },
  { anchor: '§17.3', proxy: '锁与批注只作顶层集合，不污染渲染与身份',
    gates: ['ir-linter', 'semantic-token-target-separation'],
    suites: [2, 4], assertions: ['IR linter：锁/注释不进入 nodes，路径无重复'],
    evidence: ['semantic-matrix.json', 'decompile.json'], evidenceOwner: ['semantics', 'core'] },
  { anchor: '§17.4', proxy: 'expect 声明 → 探针测量 → 判定哈希可回放',
    gates: ['normalized-hash', 'svg-static-frame'],
    suites: [5, 12], assertions: ['标准 SSIM：自比=1 / 差异<1 / 11×11 高斯滑窗口径可查'],
    evidence: ['external-validation.json', 'ui-smoke.json'], evidenceOwner: ['validate', 'ui'] },
  { anchor: '§17.5', proxy: '纯函数操作 / 事务 / 自纠 / 回滚',
    gates: ['ir-linter'], suites: [4, 9],
    assertions: ['applyIR 是纯函数：输入 IR 不变'],
    evidence: ['decompile.json', 'report.json'], evidenceOwner: ['core', 'core'] },
  { anchor: '§17.7', proxy: '令牌引用 / 环检测 / 模式 / 逃逸 / DTCG',
    gates: ['dtcg-compliance', 'dtcg-format-2025.10', 'escape-linter', 'token-naming', 'normalized-hash'],
    suites: [3], assertions: ['严格 DTCG：受控 $type / com.lac 扩展 / hex 降级'],
    evidence: ['tokens.json', 'external-validation.json'], evidenceOwner: ['core', 'validate'] },
  { anchor: '§17.8', proxy: '交付包可复现、报告与证据分级摊开',
    gates: ['ledger-evidence-files', 'ledger-evidence-all-pass', 'ledger-declared-hashes-reconcile',
      'ledger-not-claimed-not-upgraded', 'ledger-main-delivery-clean'],
    suites: [14], assertions: ['交付证据总账：盘上证据与合规表对账 + 声明哈希复算'],
    evidence: ['compliance-table.json', 'manifest.json', 'report.json'], evidenceOwner: ['compliance', 'core', 'core'] },
];

/** 把断言名解析成 verify.js 里真实存在的名字（按包含关系匹配，避免硬编码全称漂移） */
function resolveAssertions(wanted, actual) {
  return wanted.map(w => {
    const hit = [...actual].find(n => n.includes(w) || w.includes(n));
    return { wanted: w, resolved: hit || null };
  });
}

function evidenceNames(outDir) {
  const d = outDir.endsWith('/') ? outDir : outDir + '/';
  if (!existsSync(d)) return new Set();
  return new Set(readdirSync(d).filter(f => /\.(json|pdf|png|psd|svg|exr|sketch|jsx|xml|js|html)$/.test(f)));
}

/**
 * @param {{manifest:object, report:object, outDir:string, root:string}} ctx
 * 返回 { kind, sections, targetCoverage, checks, bytes, hash, pass }
 */
export function specCoverage(ctx) {
  const { manifest, report, outDir, root } = ctx;
  // 部分交付包（--targets 子集）：章节证据引用按"归属目标是否在选中范围"收缩，
  // 但 outOfScope 如实列出、不冒称已验证；gate/断言引用的存在性检查一律不放松。
  const partial = !!ctx.partial, scope = ctx.scope || null;
  const inScope = (owner) => !partial || owner === 'core' || (scope || []).includes(owner);
  const r = root.endsWith('/') ? root : root + '/';
  const cached = cachedSources(r);
  const gates = cached.gates, asr = cached.assertions, files = evidenceNames(outDir);
  const checks = [];

  const sections = SECTIONS.map(s => ({
    ...s,
    gateRefs: s.gates.map(g => ({ name: g, exists: gates.has(g) })),
    assertionRefs: resolveAssertions(s.assertions, asr.names),
    evidenceRefs: s.evidence.map((f, i) => ({ name: f, owner: s.evidenceOwner[i],
      inScope: inScope(s.evidenceOwner[i]), exists: files.has(f) })),
    suitesFound: asr.suites.filter(x => s.suites.includes(x.index)),
  }));
  checks.push({ gate: 'spec-section-anchors', pass: sections.length >= 7
    && new Set(sections.map(s => s.anchor)).size === sections.length
    && sections.every(s => s.proxy && s.gates.length && s.evidence.length && s.suites.length),
    sections: sections.length });
  const missingGates = sections.flatMap(s => s.gateRefs.filter(x => !x.exists).map(x => `${s.anchor}/${x.name}`));
  checks.push({ gate: 'spec-gate-refs-exist', pass: missingGates.length === 0 && gates.size >= 100,
    missingGates, sourceGates: gates.size,
    note: 'gate 名从 core/adapters/gates/orchestrate 源码静态提取，映射引用必须真实存在' });
  const missingAssertions = sections.flatMap(s => s.assertionRefs.filter(x => !x.resolved)
    .map(x => `${s.anchor}/${x.wanted}`));
  checks.push({ gate: 'spec-assertion-refs-exist', pass: missingAssertions.length === 0 && asr.names.size >= 100,
    missingAssertions, sourceAssertions: asr.names.size, suites: asr.suites.length });
  const missingFiles = sections.flatMap(s => s.evidenceRefs.filter(x => !x.exists && x.inScope)
    .map(x => `${s.anchor}/${x.name}`));
  const outOfScope = sections.flatMap(s => s.evidenceRefs.filter(x => !x.inScope)
    .map(x => `${s.anchor}/${x.name}`));
  checks.push({ gate: 'spec-evidence-refs-exist', pass: missingFiles.length === 0,
    missingFiles, outOfScope, deliverFiles: files.size });
  checks.push({ gate: 'spec-suite-refs-exist', pass: sections.every(s =>
    s.suitesFound.length === new Set(s.suites).size), suites: asr.suites.length });

  // 目标级复现覆盖：25 个 target 逐一指认复现证据。这里刻意不要求"人人都有 cacheKey"——
  // 实际有五类证据：cacheKey / reproducibility / 声明哈希 / 闸门报告 / 全文件字节级属性测试。
  const targets = manifest.targets || [];
  const cacheKeys = manifest.cacheKeys || {}, repro = report.reproducibility || {}, extra = manifest.extra || {};
  const reExtra = report.extra || {};
  const summary = ctx.summary || (() => {
    try { return JSON.parse(readFileSync((outDir.endsWith('/') ? outDir : outDir + '/') + 'summary.json', 'utf8')); }
    catch { return null; }
  })();
  // 允许编排层把刚跑完的 fuzzBundle 结果直接注入（此时 summary.json 尚未落盘）；
  // 独立复核通道则从盘上 summary.json 读取，两条通道结论必须一致。
  const rawBundleProperty = ctx.bundleProperty || summary?.propertyTests?.bundle || null;
  // 只保留三个可比字段：注入通道给的是 fuzzBundle 全对象，复核通道读的是 summary 里的精简版，
  // 规范化后两条通道必须产出字节一致的覆盖矩阵。
  const bundleProperty = rawBundleProperty ? { cases: rawBundleProperty.cases,
    files: rawBundleProperty.files, violations: rawBundleProperty.violations } : null;
  const hasSummary = files.has('summary.json') || !!ctx.bundleProperty;
  const gateReportEvidence = { print: 'print-check.json', validate: 'external-validation.json' };
  // 只有这 4 个"基础文件目标"没有专属 cacheKey/哈希，其复现由全文件属性测试背书。
  // 显式白名单很重要：否则 bundle-property 会变成通用兜底，任何目标被抽掉专属证据也能过关。
  const BUNDLE_ONLY = new Set(['css', 'tokens', 'webp', 'sequence']);
  const isHash = (v) => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
  const targetCoverage = targets.map(t => {
    const kinds = [];
    if (cacheKeys[t]) kinds.push('cacheKey');
    if (repro[t]) kinds.push('reproducibility');
    if (isHash(extra[t]) || isHash(reExtra[t]?.hash)) kinds.push('declared-hash');
    if (extra[t] === true && gateReportEvidence[t] && files.has(gateReportEvidence[t]))
      kinds.push('gate-report');
    const dedicated = kinds.length;
    if (BUNDLE_ONLY.has(t) && bundleProperty && bundleProperty.violations === 0
      && bundleProperty.files >= 40 && hasSummary) kinds.push('bundle-property');
    return { target: t, kinds, dedicated, bundleOnly: BUNDLE_ONLY.has(t), covered: kinds.length > 0,
      reproPass: repro[t] ? !!repro[t].pass : null,
      evidence: kinds.includes('gate-report') ? gateReportEvidence[t]
        : kinds.includes('bundle-property') ? 'summary.json(propertyTests.bundle)' : null };
  });
  const uncovered = targetCoverage.filter(x => !x.covered).map(x => x.target);
  const noDedicated = targetCoverage.filter(x => !x.bundleOnly && x.dedicated === 0).map(x => x.target);
  // 白名单里某些目标可能合法缺席（IR 无 timeline 时不出 sequence），
  // 不能要求 4 个全在；只要求「出现的白名单目标确实没有专属证据」且至少一个出现。
  const presentBundleOnly = targetCoverage.filter(x => x.bundleOnly);
  checks.push({ gate: 'spec-dedicated-repro-not-bypassed', pass: noDedicated.length === 0
    && presentBundleOnly.length >= 1 && presentBundleOnly.length <= BUNDLE_ONLY.size
    && presentBundleOnly.every(x => x.dedicated === 0 && x.kinds.includes('bundle-property')),
    noDedicated, bundleOnly: [...BUNDLE_ONLY], presentBundleOnly: presentBundleOnly.map(x => x.target),
    note: '通用属性测试不能当万能兜底；非白名单目标必须有专属复现证据，白名单也不得虚扩到未出现目标' });
  const failedRepro = targetCoverage.filter(x => x.reproPass === false).map(x => x.target);
  const byKind = Object.fromEntries(['cacheKey', 'reproducibility', 'declared-hash', 'gate-report', 'bundle-property']
    .map(k => [k, targetCoverage.filter(x => x.kinds.includes(k)).length]));
  checks.push({ gate: 'spec-target-repro-covered', pass: targets.length >= (partial ? 8 : 20) && uncovered.length === 0,
    targets: targets.length, uncovered, byKind,
    note: '五类复现证据显式分类，不把"没有 cacheKey"伪装成缺口也不假装人人都有' });
  checks.push({ gate: 'spec-bundle-property-backing', pass: !targetCoverage.some(x => x.kinds.includes('bundle-property'))
    || (!!bundleProperty && bundleProperty.files >= 40 && bundleProperty.violations === 0 && hasSummary),
    bundleProperty, note: '基础文件目标的复现由 fuzzBundle 全文件零违规属性测试背书' });
  checks.push({ gate: 'spec-reproducibility-pass', pass: failedRepro.length === 0
    && targetCoverage.filter(x => x.reproPass === true).length >= (partial ? 4 : 10), failed: failedRepro });
  checks.push({ gate: 'spec-extra-hash-consistent', pass: Object.keys(extra).length === Object.keys(reExtra).length,
    extraKeys: Object.keys(extra).length });

  // partial 必须真是"部分包"：scope 与 manifest.targets 一致且明显小于全量 25 目标
  if (partial) {
    const same = Array.isArray(scope) && scope.length === targets.length
      && targets.every(t => scope.includes(t));
    checks.push({ gate: 'spec-partial-scope-declared', pass: same && scope.length > 0 && scope.length < 20,
      scope: scope?.length || 0, manifestTargets: targets.length,
      note: '部分包必须显式声明范围；全量交付包不得借 partial 放宽阈值' });
  }
  const body = { kind: 'lac/spec-coverage', version: COVERAGE_VERSION,
    partial, scope: partial ? scope : null, outOfScopeEvidence: outOfScope,
    note: '规格章节锚点 → 源码闸门 → 验收断言 → 盘上证据的可复核链路；所有引用均做存在性校验，不复述规格条文原文',
    source: { root: r, gates: gates.size, assertions: asr.names.size, suites: asr.suites.map(x => x.index) },
    sections, targetCoverage, checks,
    counts: { sections: sections.length, gateRefs: sections.reduce((s, x) => s + x.gates.length, 0),
      assertionRefs: sections.reduce((s, x) => s + x.assertionRefs.length, 0),
      evidenceRefs: sections.reduce((s, x) => s + x.evidenceRefs.filter(e => e.inScope).length, 0), targets: targets.length } };
  const bytes = Buffer.from(canonicalize(body) + '\n', 'utf8');
  return { ...body, bytes, hash: sha256Hex(bytes), pass: checks.every(c => c.pass) };
}

/** 变异属性测试：注入 6 类覆盖失真，验证闸门零漏检、合法基线零误伤 */
export function fuzzSpecCoverage(ctx, cases = 48, seed = 9137) {
  let s = seed >>> 0;
  const rand = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const base = specCoverage(ctx);
  const mutations = ['ghost-gate', 'ghost-evidence', 'ghost-assertion', 'drop-target-repro',
    'empty-section', 'broken-repro'];
  const rebuild = (kind) => {
    const c = { ...ctx,
      manifest: structuredClone(ctx.manifest), report: structuredClone(ctx.report) };
    const secs = structuredClone(SECTIONS);
    if (kind === 'ghost-gate') secs[Math.floor(rand() * secs.length)].gates.push('gate-that-does-not-exist');
    if (kind === 'ghost-evidence') {
      // 部分包只校验 inScope 证据；注入 out-of-scope 的假证据是"变异没生效"，不是闸门漏检
      const inScopeSecs = secs.filter(x => x.evidenceOwner.some(o =>
        o === 'core' || !ctx.partial || (ctx.scope || []).includes(o)));
      const sec = inScopeSecs[Math.floor(rand() * inScopeSecs.length)];
      const owner = sec.evidenceOwner.find(o => o === 'core' || !ctx.partial || (ctx.scope || []).includes(o));
      sec.evidence.push('ghost-evidence.json'); sec.evidenceOwner.push(owner);
    }
    if (kind === 'ghost-assertion') secs[Math.floor(rand() * secs.length)].assertions.push('不存在的断言名XYZ');
    if (kind === 'empty-section') { const i = Math.floor(rand() * secs.length); secs[i].gates = []; secs[i].evidence = []; }
    if (kind === 'drop-target-repro') {
      // 只挑确实有专属证据的目标，避免"变异没生效"被误算成漏检
      const withDedicated = c.manifest.targets.filter(t => c.manifest.cacheKeys[t]
        || c.report.reproducibility[t] || /^[0-9a-f]{64}$/.test(String(c.manifest.extra[t]))
        || /^[0-9a-f]{64}$/.test(String(c.report.extra[t]?.hash)));
      const t = withDedicated[Math.floor(rand() * withDedicated.length)];
      // 抽掉全部四类专属证据，才是真实的"覆盖失真"；只删一重而其余仍在，本就不该报警
      delete c.manifest.cacheKeys[t]; delete c.report.reproducibility[t];
      delete c.manifest.extra[t]; delete c.report.extra[t];
    }
    if (kind === 'broken-repro') {
      const keys = Object.keys(c.report.reproducibility || {});
      if (keys.length) c.report.reproducibility[keys[Math.floor(rand() * keys.length)]].pass = false;
    }
    // 用本地 SECTIONS 副本替换（不污染模块常量）
    const saved = SECTIONS.splice(0, SECTIONS.length, ...secs);
    let out;
    try { out = specCoverage(c); } finally { SECTIONS.splice(0, SECTIONS.length, ...saved); }
    return out;
  };
  let detected = 0, falsePositive = 0;
  const perMutation = Object.fromEntries(mutations.map(k => [k, { cases: 0, detected: 0 }]));
  for (let i = 0; i < cases; i++) {
    const kind = mutations[i % mutations.length];
    const m = rebuild(kind);
    perMutation[kind].cases++;
    if (!m.pass) { detected++; perMutation[kind].detected++; }
    if (specCoverage(ctx).pass === false) falsePositive++;
  }
  return { cases, seed, detected, falsePositive, mutations, perMutation,
    baseline: base.pass, gateCount: base.checks.length,
    note: '6 类覆盖失真随机注入，闸门须零漏检；合法基线须零误伤' };
}
