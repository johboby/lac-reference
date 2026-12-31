import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { canonicalize, sha256Hex } from '../ir/index.js';

/**
 * 交付证据总账：把散落在交付目录里的 *-check.json / *-smoke.json 重新聚合、复核，
 * 与合规表的证据分级逐条对账。目的是防止「报告里写 verified、盘上却找不到证据」，
 * 以及「结构候选悄悄被当成已验证」。
 *
 * 纯读取 + 重算：不写文件、不调用外部工具、不改变任何交付字节。
 */
export const LEDGER_VERSION = '1.0';

const evidenceFiles = (dir) => readdirSync(dir).filter(f =>
  /\.json$/.test(f) && (/-check\.json$/.test(f) || /-smoke\.json$/.test(f) || f === 'ui-smoke.json'));

const passOf = (o) => typeof o.pass === 'boolean' ? o.pass
  : typeof o.linter?.pass === 'boolean' ? o.linter.pass : null;
const checksOf = (o) => Array.isArray(o.checks) ? o.checks.length
  : Array.isArray(o.linter?.checks) ? o.linter.checks.length : 0;

/** 复算可直接对应到交付字节的哈希声明（不做无法对应的组合哈希） */
function hashReconciliation(dir) {
  const pairs = [
    ['poster.exr', 'exr-check.json', o => o.hash],
    ['poster.sketch', 'sketch-check.json', o => o.hash],
    ['poster.figma.json', 'figma-check.json', o => o.tree?.hash],
    ['poster-figma.js', 'figma-check.json', o => o.script?.hash],
    ['poster-premiere.xml', 'bridge-check.json', o => o.xmeml?.hash],
    ['poster-ae.jsx', 'bridge-check.json', o => o.jsx?.hash],
  ];
  const out = [];
  for (const [file, checkFile, pick] of pairs) {
    if (!existsSync(dir + file) || !existsSync(dir + checkFile)) continue;
    const actual = sha256Hex(readFileSync(dir + file));
    const declared = pick(JSON.parse(readFileSync(dir + checkFile, 'utf8')));
    out.push({ file, checkFile, actual, declared, pass: declared === actual });
  }
  return out;
}

// 证据文本必须可指认：测量/比对词、具体工具名、或明确的数值/哈希指标。
// 只写"已验证""通过"这类空话不算证据来源。
const EVIDENCE_WORDS = /实测|冒烟|比对|解码|复验|RIP|解析|buildTransform|linter|实证|校验|预检|往返|同源|级联失效|哈希|ag-psd|ooxmlAudit|python-pptx|scikit-image|SSIM|setValueAtTime|xmeml|OpenCV|ImageMagick|maxΔ|GeneratorCAS|frameIR|ghostscript|Pillow|PyMuPDF/i;

export function evidenceLedger(dir, opts = {}) {
  // 部分交付包（--targets 子集）：自检范围随实际选中的目标收缩，但**判定强度不降**——
  // 盘上有的证据仍要全部真实、全部通过、哈希全对、合规不得悄悄升级。
  // 显式声明 partial/scope，防止它变成"任何失败都能靠放宽阈值蒙混"的万能兜底。
  const partial = !!opts.partial, scope = opts.scope || null;
  const d = dir.endsWith('/') ? dir : dir + '/';
  const files = [], checks = [];
  for (const name of evidenceFiles(d).sort()) {
    const bytes = readFileSync(d + name);
    let o = {};
    try { o = JSON.parse(bytes.toString('utf8')); } catch { /* 由闸门报告 */ }
    files.push({ name, bytes: bytes.length, hash: sha256Hex(bytes),
      kind: o.kind || null, pass: passOf(o), checks: checksOf(o),
      skipped: !!o.skipped, errors: Array.isArray(o.errors) ? o.errors.length : 0 });
  }
  checks.push({ gate: 'ledger-evidence-files', pass: files.length >= (partial ? 1 : 8)
    && files.every(f => f.kind || f.name === 'print-check.json'),
    count: files.length, missingKind: files.filter(f => !f.kind).map(f => f.name) });
  checks.push({ gate: 'ledger-evidence-all-pass', pass: files.every(f => f.pass === true && f.errors === 0),
    failed: files.filter(f => f.pass !== true).map(f => f.name) });
  checks.push({ gate: 'ledger-evidence-has-checks', pass: files.every(f => f.checks > 0),
    empty: files.filter(f => f.checks === 0).map(f => f.name) });

  let table = { items: [], counts: {} };
  try { table = JSON.parse(readFileSync(d + 'compliance-table.json', 'utf8')); } catch { /* 由闸门报告 */ }
  const items = table.items || [];
  const verified = items.filter(x => x.status === 'verified');
  const structural = items.filter(x => x.status === 'structural');
  const notClaimed = items.filter(x => x.status === 'not-claimed');
  const byTarget = (t) => files.filter(f => new RegExp(`(^|-)${t}(-|\\.)|(^|-)${t}-check|(^|-)${t}-smoke`).test(f.name));

  checks.push({ gate: 'ledger-table-loaded', pass: partial
    ? (items.length === 0 || (!!table.kind && items.length >= 20))
    : (items.length >= 20 && !!table.kind),
    items: items.length, counts: table.counts });
  checks.push({ gate: 'ledger-verified-has-evidence', pass: verified.length >= (partial ? 0 : 15)
    && verified.every(x => EVIDENCE_WORDS.test(x.evidence || '')
      && byTarget(x.target).every(f => f.pass === true)),
    verified: verified.length,
    unsupported: verified.filter(x => !EVIDENCE_WORDS.test(x.evidence || '')).map(x => x.capability) });
  const structCheck = structural.map(x => ({ capability: x.capability,
    evidence: byTarget(x.target).filter(f => f.kind?.endsWith('-check')).map(f => ({ name: f.name, pass: f.pass })) }));
  checks.push({ gate: 'ledger-structural-has-passing-linter', pass: structural.length >= (partial ? 0 : 4)
    && structCheck.every(x => x.evidence.length > 0 && x.evidence.every(e => e.pass === true)),
    structural: structural.length, missing: structCheck.filter(x => x.evidence.length === 0) });
  checks.push({ gate: 'ledger-not-claimed-not-upgraded', pass: notClaimed.length >= (partial ? 0 : 2)
    && notClaimed.every(x => !verified.includes(x))
    && !items.some(x => x.status === 'independently-verified'),
    notClaimed: notClaimed.length });

  const recon = hashReconciliation(d);
  // 部分包可能一个"声明哈希 ↔ 交付字节"对都没有（例如只出 semantics），
  // 不能因此判红；但也不能有"交付字节存在、对应 check 文件缺失"的孤儿。
  const HASH_PAIRS = [['poster.exr', 'exr-check.json'], ['poster.sketch', 'sketch-check.json'],
    ['poster.figma.json', 'figma-check.json'], ['poster-figma.js', 'figma-check.json'],
    ['poster-premiere.xml', 'bridge-check.json'], ['poster-ae.jsx', 'bridge-check.json']];
  const orphans = HASH_PAIRS.filter(([f, c]) => existsSync(d + f) && !existsSync(d + c))
    .map(([f, c]) => `${f} 缺 ${c}`);
  checks.push({ gate: 'ledger-declared-hashes-reconcile',
    pass: recon.length >= (partial ? 0 : 4) && recon.every(x => x.pass) && orphans.length === 0,
    pairs: recon.length, orphans,
    mismatches: recon.filter(x => !x.pass).map(x => x.file) });

  // 主交付文件不得含观测性区块的键；与 fuzzBundle 的契约一致，这里是"交付后再复核一遍"
  const RESERVED = ['cacheTrace', 'cacheStats', 'runtimeProbe', 'observations'];
  const hasReserved = (v) => {
    if (Array.isArray(v)) return v.some(hasReserved);
    if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => RESERVED.includes(k) || hasReserved(x));
    return false;
  };
  const mainClean = ['manifest.json', 'report.json'].every(f => {
    if (!existsSync(d + f)) return false;
    try { return !hasReserved(JSON.parse(readFileSync(d + f, 'utf8'))); } catch { return false; }
  });
  checks.push({ gate: 'ledger-main-delivery-clean', pass: mainClean });
  // partial 必须真是"部分包"：scope 与 manifest.targets 一致且明显小于全量 25 目标。
  // 全量交付包不允许用 partial 模式放宽阈值。
  if (partial) {
    let mTargets = [];
    try { mTargets = JSON.parse(readFileSync(d + 'manifest.json', 'utf8')).targets || []; } catch { /* 由闸门判红 */ }
    const same = Array.isArray(scope) && scope.length === mTargets.length
      && mTargets.every(t => scope.includes(t));
    checks.push({ gate: 'ledger-partial-scope-honest', pass: same && scope.length > 0 && scope.length < 20,
      scope: scope?.length || 0, manifestTargets: mTargets.length });
  }

  const body = { kind: 'lac/evidence-ledger', version: LEDGER_VERSION,
    note: '交付证据总账：从盘上证据文件重算，与合规表逐条对账；只读，不改写交付字节',
    partial, scope: partial ? scope : null,
    files, counts: { files: files.length, verified: verified.length, structural: structural.length,
      notClaimed: notClaimed.length, hashPairs: recon.length },
    reconciliation: recon, checks };
  const bytes = Buffer.from(canonicalize(body) + '\n', 'utf8');
  return { ...body, bytes, hash: sha256Hex(bytes), pass: checks.every(c => c.pass) };
}
