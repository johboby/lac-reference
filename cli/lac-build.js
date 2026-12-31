/**
 * 通用构建入口：npm run build:run -- --ir <file> --tokens <file> --out <dir>
 *
 * 把演示里写死的 fixtures 换成调用方自己的语义图与设计令牌，
 * 走与 demo 完全相同的 exportBundle 编排（闸门 / 缓存 / 复现 / 证据）。
 * 这是"能落地"和"只能跑样例"的分界线。
 *
 * 选项：
 *   --ir <file>        语义图 JSON（必填，schema/ir.schema.json）
 *   --tokens <file>    DTCG 令牌层 JSON（必填，默认 fixtures/tokens.json）
 *   --set <tokenSet>   模式，如 brand-a/light（默认取 IR.tokenSet）
 *   --out <dir>        交付目录（必填，会被清空重建）
 *   --targets <a,b>    只出指定扩展目标（默认全部 17 个 extra 目标）
 *   --no-smoke         关闭全部真实工具链冒烟（最小环境/CI 快速路径）
 *   --no-wipe          不清空目录（复用已有缓存目录时）
 *   --json             只输出结构化构建摘要
 *
 * 退出码：0 成功 / 1 输入或闸门阻断 / 2 运行期异常；错误均为可读信息，不抛裸栈。
 */
import { readFileSync, existsSync, mkdirSync, rmSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { resolve, isAbsolute, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { assertIR, canonicalize, irHash } from '../core/ir/index.js';
import { TokenSet } from '../core/tokens/index.js';
import { EventLog } from '../core/log/index.js';
import { ExportCache } from '../core/cache/index.js';
import { exportBundle } from '../adapters/bundle/index.js';
import { ENGINE_VERSION } from '../core/version.js';
import { evidenceLedger } from '../core/evidence/ledger.js';
import { specCoverage, fuzzSpecCoverage } from '../core/spec/coverage.js';
import { fuzzBundle } from '../tools/fuzz-parallel.js';

const U = (p) => new URL('../' + p, import.meta.url);
const ROOT = fileURLToPath(U('./'));
const ALL_EXTRA = ['pptx', 'lottie', 'ui', 'tiff', 'avif', 'ico', 'print', 'validate', 'generator-cas',
  'pdfx4', 'pdfx1a', 'sketch', 'bridge', 'exr', 'figma', 'semantics', 'compliance'];

// 交付目录中由 exportBundle / 构建自检写出的文件与子目录。
// --no-wipe 只复用缓存与追加式日志，不能把上一次构建的证据文件留在本次交付里，
// 否则「部分包自检」会把陈留证据错当成本次实证。
const DELIVER_ENTRIES = ['LACColors.swift', 'bridge-check.json', 'colors.xml', 'compliance-table.json',
  'coverage-check.json', 'decision-center.html', 'decompile.json', 'evidence-ledger.json',
  'exr-check.json', 'exr-smoke.json', 'external-validation.json', 'figma-check.json', 'figma-smoke.json',
  'frames', 'generator-cas', 'generator-cas.json', 'icc-check.json', 'manifest.json', 'observations.json',
  'pdfx1a-check.json', 'pdfx4-check.json', 'poster-ae.jsx', 'poster-figma.js', 'poster-premiere.xml',
  'poster-x1a.pdf', 'poster-x4.pdf', 'poster.avif', 'poster.exr', 'poster.figma.json', 'poster.ico',
  'poster.ir', 'poster.json', 'poster.pdf', 'poster.psd', 'poster.sketch', 'poster.svg', 'poster.tiff',
  'poster.webp', 'poster_flat.png', 'print-check.json', 'report.json', 'semantic-matrix.json',
  'semantics-check.json', 'sequence.json', 'sketch-check.json', 'spec-coverage.json', 'summary.json',
  'tailwind.config.js', 'theme.pptx', 'tokens.css', 'tokens.json', 'ui-smoke.json', 'validation',
  'build-summary.json'];

function parseArgs(argv) {
  const o = { tokens: ROOT + 'fixtures/tokens.json', ir: null, out: null, set: null,
    targets: null, smoke: true, wipe: true, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--no-smoke') o.smoke = false;
    else if (a === '--no-wipe') o.wipe = false;
    else if (['--ir', '--tokens', '--out', '--set', '--targets'].includes(a)) {
      const v = argv[++i];
      if (!v) throw new Error(`参数 ${a} 缺少值`);
      o[a.slice(2)] = v;
    } else if (a.startsWith('--')) throw new Error(`未知参数：${a}`);
    else throw new Error(`多余的位置参数：${a}`);
  }
  if (!o.ir) throw new Error('缺少 --ir <语义图 JSON>');
  if (!o.out) throw new Error('缺少 --out <交付目录>');
  for (const k of ['ir', 'tokens', 'out']) o[k] = isAbsolute(o[k]) ? o[k] : resolve(process.cwd(), o[k]);
  if (!existsSync(o.ir)) throw new Error(`IR 文件不存在：${o.ir}`);
  if (!existsSync(o.tokens)) throw new Error(`令牌文件不存在：${o.tokens}`);
  return o;
}

/**
 * --out 会被 rmSync(recursive) 清空，必须挡住危险路径。
 * 约束：不得是根 / 家目录 / 项目根或其祖先、不得落在源码目录或 node_modules、
 * 不得吞掉输入文件；清空既有非空目录时，该目录必须像一份 LAC 交付目录（含 manifest.json）。
 */
function assertSafeOut(out, { wipe, inputs = [] }) {
  const p = resolve(out), root = resolve(ROOT), home = resolve(homedir());
  const parts = p.split(sep).filter(Boolean);
  if (!parts.length || p === sep) throw new Error('--out 不能是文件系统根');
  if (root.startsWith(p + sep) || p === root) throw new Error('--out 不能是项目根或其祖先');
  if (home.startsWith(p + sep) || p === home) throw new Error('--out 不能是家目录或其祖先');
  if (parts.some(x => x === 'node_modules')) throw new Error('--out 不能落在 node_modules 内');
  for (const f of inputs) {
    const q = resolve(f);
    if (q === p || q.startsWith(p + sep)) throw new Error(`--out 会删除输入文件：${f}`);
  }
  if (p.startsWith(root + sep)) {
    const first = p.slice(root.length + 1).split(sep)[0];
    const SOURCE_DIRS = new Set(['core', 'adapters', 'orchestrate', 'gates', 'cli', 'tools',
      'scripts', 'test', 'examples', 'fixtures', 'schema', 'assets', 'server']);
    if (SOURCE_DIRS.has(first) && first !== 'server')
      throw new Error(`--out 不能落在源码目录 ${first}/ 内`);
    if (first === 'server' && !p.startsWith(root + sep + 'server' + sep + '.work'))
      throw new Error('--out 落在 server/ 时仅允许 server/.work/ 下');
  }
  if (existsSync(p)) {
    if (!statSync(p).isDirectory()) throw new Error(`--out 已存在且不是目录：${p}`);
    const entries = readdirSync(p);
    if (wipe && entries.length && !entries.includes('manifest.json'))
      throw new Error(`--out 非空且不是 LAC 交付目录（缺 manifest.json），拒绝清空：${p}`);
  }
  return p;
}

const readJSON = (p, label) => {
  try { return JSON.parse(readFileSync(p, 'utf8')); }
  catch (e) { throw new Error(`${label} 不是合法 JSON：${p} — ${e.message}`); }
};

async function build(args) {
  const t0 = performance.now();
  const irDoc = readJSON(args.ir, 'IR');
  const tokDoc = readJSON(args.tokens, '令牌文件');
  // 与 demo 一致：sampled 令牌的 $extensions 是 Style Dictionary 实测注解，不属于 DTCG 合并层
  const stripped = [];
  for (const [layer, tree] of Object.entries(tokDoc)) {
    const sampled = tree?.color?.sampled || tree?.component?.color?.sampled;
    if (sampled?.$extensions) { delete sampled.$extensions; stripped.push(`${layer}.color.sampled`); }
  }
  const tokens = TokenSet.fromJSON(tokDoc);
  let graph;
  try { graph = assertIR(irDoc); }
  catch (e) { throw new Error(`IR 校验失败：\n${e.message}`); }
  const tokenSet = args.set || graph.ir.tokenSet || 'brand-a/light';
  // 令牌集语法在编译期校验，避免渲染期才炸
  try { tokens.tokenSetHash(tokenSet); }
  catch (e) { throw new Error(`--set ${tokenSet} 非法：${e.message}`); }
  // 缺失的合并层不能静默跳过：调用方以为选了 dark/brand-b，实际只吃到 base+component
  const spec = tokens.modeSpec(tokenSet);
  const missingLayers = spec.layers.filter(k => !tokDoc[k]);
  const criticalMissing = missingLayers.filter(k => k === spec.brand || k === spec.mode
    || (spec.modifiers || []).includes(k));

  const extras = args.targets ? args.targets.split(',').map(s => s.trim()).filter(Boolean) : ALL_EXTRA.slice();
  const bad = extras.filter(x => !ALL_EXTRA.includes(x));
  if (bad.length) throw new Error(`未知目标：${bad.join(', ')}；可用：${ALL_EXTRA.join(',')}`);

  const safeOut = assertSafeOut(args.out, { wipe: args.wipe, inputs: [args.ir, args.tokens] });
  const out = (safeOut.endsWith('/') ? safeOut : safeOut + '/');
  if (args.wipe) rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // 无论是否 wipe，都清掉交付文件清单：--no-wipe 的语义是"复用 .cache/ 与 events.ndjson"
  let staleRemoved = [];
  for (const name of DELIVER_ENTRIES) if (existsSync(out + name)) {
    rmSync(out + name, { recursive: true, force: true }); staleRemoved.push(name);
  }
  const cache = new ExportCache(out + '.cache/');
  const log = new EventLog({ file: out + 'events.ndjson' });

  const partial = extras.length !== ALL_EXTRA.length;
  const bundle = await exportBundle({ graph, tokens, tokenSet, outDir: out, cache, log,
    gateTarget: 'web', includeWebp: true,
    browserSmoke: args.smoke, lottieSmoke: args.smoke, ripSmoke: args.smoke,
    officeSmoke: args.smoke, bridgeSmoke: args.smoke, iccSmoke: args.smoke,
    exrSmoke: args.smoke, figmaSmoke: args.smoke,
    extraTargets: extras,
  });
  if (!bundle.ok) throw new Error(`导出被闸门阻断：${bundle.message || bundle.reason}`);

  // 交付自检：与 demo 的 npm run audit 同一套判定，从盘上证据重建总账。
  // 合规表含"规格覆盖矩阵"structural 行，因此通用构建也必须产出对应证据，
  // 否则会出现"报告里写了、盘上找不到"的假合规。
  const bundleProperty = await fuzzBundle(2, 4242);
  writeFileSync(out + 'summary.json', canonicalize({ kind: 'lac/build-summary',
    propertyTests: { bundle: { cases: bundleProperty.cases, files: bundleProperty.files,
      violations: bundleProperty.violations } } }) + '\n');
  const covCtx = { manifest: JSON.parse(readFileSync(out + 'manifest.json', 'utf8')),
    report: JSON.parse(readFileSync(out + 'report.json', 'utf8')),
    outDir: out, root: ROOT, bundleProperty,
    partial, scope: bundle.targets };
  const cov = specCoverage(covCtx);
  const covFuzz = fuzzSpecCoverage(covCtx, 24);
  writeFileSync(out + 'spec-coverage.json', cov.bytes);
  writeFileSync(out + 'coverage-check.json', canonicalize({ kind: 'lac/coverage-check', version: '1.0',
    hash: cov.hash, pass: cov.pass, counts: cov.counts, checks: cov.checks,
    propertyTest: covFuzz, note: '通用构建入口的规格覆盖自检；与 npm run audit 结论互为旁证' }) + '\n');
  const ledger = evidenceLedger(out, { partial, scope: bundle.targets });
  writeFileSync(out + 'evidence-ledger.json', ledger.bytes);

  const bytes = {};
  for (const f of ['poster_flat.png', 'poster.pdf', 'poster.psd', 'poster.svg', 'poster.exr',
    'poster.json', 'decision-center.html', 'theme.pptx', 'poster.sketch']) {
    if (existsSync(out + f)) bytes[f] = statSync(out + f).size;
  }
  const summary = { kind: 'lac/build-summary', version: '1.0', partial,
    warnings: missingLayers.length ? [{ code: 'missing-token-layers', tokenSet,
      missingLayers, criticalMissing,
      note: '选定模式的部分合并层在令牌文件中不存在；渲染按 base → 现存层 合并，不会凭空造色' }] : [],
    note: '通用构建入口产出；走与 demo 相同的 exportBundle 编排，输入由调用方提供',
    inputs: { ir: args.ir, tokens: args.tokens, tokenSet, irHash: irHash(graph.toJSON()),
      canvas: graph.canvas, nodes: graph.order.length, extensionsStripped: stripped },
    engineVersion: ENGINE_VERSION, targets: bundle.targets, targetCount: bundle.targets.length,
    extras, smokeEnabled: args.smoke, bytes,
    reproducibility: bundle.reproducibility,
    bundleWarnings: (bundle.warnings || []).length,
    ledger: { pass: ledger.pass, checks: ledger.checks.length, files: ledger.files.length,
      hashPairs: ledger.counts.hashPairs, partial },
    delivery: { wiped: args.wipe, staleRemoved },
    specCoverage: { pass: cov.pass, checks: cov.checks.length, sections: cov.counts.sections,
      targets: cov.counts.targets, fuzz: covFuzz.detected, fuzzCases: covFuzz.cases,
      baseline: covFuzz.baseline },
    elapsedMs: Math.round(performance.now() - t0) };
  writeFileSync(out + 'build-summary.json', canonicalize(summary) + '\n');
  return summary;
}

const args = (() => { try { return parseArgs(process.argv.slice(2)); } catch (e) {
  console.error('参数错误：' + e.message); process.exit(1);
} })();

try {
  const s = await build(args);
  if (args.json) console.log(JSON.stringify(s, null, 2));
  else {
    console.log(`\n=== LAC 构建完成 ===`);
    console.log(`  输入：${s.inputs.ir} · ${s.inputs.tokenSet} · ${s.inputs.nodes} 节点`
      + ` · ${s.inputs.canvas.width}×${s.inputs.canvas.height}`);
    console.log(`  产出：${s.targetCount} 目标 → ${args.out} （${s.elapsedMs} ms）`);
    console.log(`  复现：${Object.values(s.reproducibility).filter(x => x.pass).length}/${Object.keys(s.reproducibility).length} 目标字节级复现`);
    console.log(`  自检：证据总账 ${s.ledger.checks} 项 ${s.ledger.pass ? '全部通过' : '存在失败'}`
      + ` · ${s.ledger.files} 份证据 · ${s.ledger.hashPairs} 对哈希复算`
      + (s.partial ? '（部分包，范围随 --targets 收缩）' : ''));
    console.log(`  规格覆盖：${s.specCoverage.checks} 闸门 ${s.specCoverage.pass ? '全通过' : '存在失败'}`
      + ` · 变异 ${s.specCoverage.fuzz}/${s.specCoverage.fuzzCases} 检出`);
    if (s.warnings.length) for (const w of s.warnings)
      console.log(`  ⚠ ${w.code}：${w.tokenSet} 缺少 [${w.missingLayers.join(', ')}] 合并层，按现有层合并`);
    console.log(`  引擎：${s.engineVersion}\n`);
  }
  if (!s.ledger.pass || !s.specCoverage.pass || !s.specCoverage.baseline
      || s.specCoverage.fuzz !== s.specCoverage.fuzzCases) process.exitCode = 1;
} catch (e) {
  console.error('构建失败：' + (e.message || String(e)));
  process.exitCode = 2;
}
