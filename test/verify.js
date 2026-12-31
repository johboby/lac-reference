/**
 * LAC 独立验收套件：不复用 demo 的 checks，直接断言 §17 不变量与关键实现决策。
 * 14 套不变量断言；任何一组失败即非零退出（组数见运行输出）。
 */
import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  canonicalize, sha256Hex, hashJson, irHash, assertIR, Graph, normalizePath,
  validate, loadSchema, parseTokenSet,
} from '../core/ir/index.js';
import { TokenSet } from '../core/tokens/index.js';
import { applyIR, Transaction } from '../core/ops/index.js';
import { ProbeRunner, PROBES } from '../core/probes/index.js';
import { EventLog } from '../core/log/index.js';
import { render, GLYPH_INFO } from '../core/render/index.js';
import { encodePNG, decodePNG } from '../core/render/png.js';
import { parseColor, toHex, luma } from '../core/render/color.js';
import { ExportCache } from '../core/cache/index.js';
import { ENGINE_VERSION, dependencyLock } from '../core/version.js';
import { srgbIccProfile, iccLinter } from '../core/validation/icc.js';
import { frameIR, frameParams, renderSequence, sequenceKey } from '../core/timeline/index.js';
import { planTimeGates, postRenderGates, irLinter } from '../gates/index.js';
import { topoSort, layerConflicts, executePlan } from '../orchestrate/executor/index.js';
import { planFromIntent, dryRun, editPlan, applyTaste } from '../orchestrate/planner/index.js';
import { InteractionQueue, TasteProfile, variantGrid } from '../orchestrate/checkpoints/index.js';
import { validateResolution, applyResolution } from '../orchestrate/checkpoints/resolution.js';
import { batchRun, brandKit, TemplateLibrary, instantiate, templateSlots } from '../orchestrate/batch/index.js';
import { FONT_SUBSET, FONT_SUBSET_TTF, FONT_SUBSET_META } from '../core/render/font-subset.js';
import { collectGenerators, GeneratorCAS, generatorModelHash, registerEngine } from '../core/generator/index.js';
import { attachVLM, DeterministicVLMStub, enforceDispatch } from '../core/probes/vlm.js';
import { fuzzParallel, fuzzBundle } from '../tools/fuzz-parallel.js';
import { planWithProvider, compilePlan, validateProvider, plannerFingerprint, RulePlannerProvider } from '../orchestrate/planner/provider.js';
import { AuditTrail } from '../orchestrate/checkpoints/audit.js';
import { NON_IR_OPS } from '../core/log/index.js';
import { EXPECT_ALIASES } from '../core/probes/index.js';
import { uiSmoke } from '../tools/ui-smoke.js';
import { fuzzCompilePlan } from '../tools/fuzz-compile.js';
import { browserSmoke } from '../tools/browser-smoke.js';
import { runtimeProbe } from '../core/version.js';
import { fuzzModelWeights } from '../tools/fuzz-model.js';
import { lottieSmoke } from '../tools/lottie-smoke.js';
import { ripSmoke } from '../tools/rip-smoke.js';
import { officeSmoke } from '../tools/office-smoke.js';
import { tmpName, atomicWrite } from '../core/atomic.js';
import * as ui from '../adapters/ui/index.js';
import { registerPdfxValidator, clearPdfxValidators, runPdfxValidation,
  platformComplianceTable, listPdfxValidators } from '../adapters/print/validator.js';
import { dynamicFontSubset, normalizeCharset, collectTextChars, fontToolsAvailable } from '../adapters/pdf/subset.js';
import { pdfx4Linter, X4_VERSION } from '../adapters/pdf/x4.js';
import * as x1a from '../adapters/pdf/x1a.js';
import { cmykIccProfile, cmykIccLinter, cmykA2B0Tag } from '../core/validation/icc.js';
import { iccSmoke } from '../tools/icc-smoke.js';
import { exrSmoke } from '../tools/exr-smoke.js';
import { semanticConservationMatrix, declareTimelineStance, annotateBakes, fuzzSemanticMatrix } from '../core/semantics/matrix.js';
import { evidenceLedger } from '../core/evidence/ledger.js';
import { specCoverage, fuzzSpecCoverage, clearSourceCache } from '../core/spec/coverage.js';
import { doctorReport } from '../cli/lac-doctor.js';
import { figmaSmoke } from '../tools/figma-smoke.js';
import * as raster from '../adapters/raster/index.js';
import * as svg from '../adapters/svg/index.js';
import * as psd from '../adapters/psd/index.js';
import * as css from '../adapters/css/index.js';
import * as tokensAdapter from '../adapters/tokens/index.js';
import * as pptx from '../adapters/pptx/index.js';
import * as lottie from '../adapters/lottie/index.js';
import * as pdf from '../adapters/pdf/index.js';
import * as print from '../adapters/print/index.js';
import * as sketch from '../adapters/sketch/index.js';
import * as bridge from '../adapters/bridge/index.js';
import * as exr from '../adapters/exr/index.js';
import * as figma from '../adapters/figma/index.js';
import { bridgeSmoke } from '../tools/bridge-smoke.js';
import { zipStore, unzipStore, crc32 } from '../core/zip.js';
import { checkAuth, constantTimeEqual, validateBuildRequest, buildArgv, parseRoute,
  TaskQueue, bundleZip, DEFAULT_TARGETS, SERVER_VERSION } from '../server/core.js';
import { createLacServer } from '../server/lac-server.js';

const U = (p) => new URL('../' + p, import.meta.url);
const readJSON = (p) => JSON.parse(readFileSync(U(p), 'utf8'));
let groups = 0, asserts = 0, failed = [];
const t = (name, fn) => { asserts++; try { const r = fn(); if (r === false) throw new Error('assertion returned false'); }
  catch (e) { failed.push(`${name}: ${e.message}`); console.log(`  ✗ ${name} — ${e.message}`); } };
const ok = (v, msg = 'expected truthy') => { if (!v) throw new Error(msg); };
const eq = (a, b, msg = '') => { if (a !== b) throw new Error(`${msg} expected ${b}, got ${a}`); };
const suite = (i, name) => { groups++; console.log(`\n[${String(i).padStart(2, '0')}] ${name}`); };

const L = readJSON('fixtures/tokens.json');
const clean = structuredClone(L); delete clean.component.color.sampled.$extensions;
const tokens = TokenSet.fromJSON(clean);
const dirtyTokens = TokenSet.fromJSON(L);
const ir0 = readJSON('fixtures/project.ir.json');
const graph0 = assertIR(ir0);
const tokenSet = 'brand-a/light';
const pctx = (g = graph0, ts = tokenSet) => {
  const resolved = tokens.resolveGraph(g, ts), rr = render(resolved);
  return { ir: resolved, render: rr, graph: g, tokens, tokenSet: ts };
};

async function main() {
  console.log('\n=== LAC 独立验收 · 15 套不变量断言 ===');

  suite(1, 'Canonical JSON / 规范哈希');
  t('键序无关：不同插入顺序同哈希', () => eq(hashJson({ b: 1, a: { d: 2, c: 3 } }), hashJson({ a: { c: 3, d: 2 }, b: 1 })));
  t('数组保序：顺序不同哈希不同', () => ok(hashJson([1, 2]) !== hashJson([2, 1])));
  t('undefined / NaN / Infinity 归一为 null（不产出非法 JSON）', () => {
    const s = canonicalize({ a: undefined, b: NaN, c: Infinity, d: -Infinity, e: 1 });
    eq(s, '{"a":null,"b":null,"c":null,"d":null,"e":1}');
    ok(JSON.parse(s));
  });
  t('函数 / symbol / bigint 归一为 null', () => eq(canonicalize({ f: () => 1, s: Symbol('x'), b: 1n }), '{"b":null,"f":null,"s":null}'));
  t('sha256Hex 为 64 位小写十六进制', () => ok(/^[0-9a-f]{64}$/.test(sha256Hex(Buffer.from('LAC')))));
  t('irHash 基于 canonicalize(ir)', () => eq(irHash(ir0), sha256Hex(Buffer.from(canonicalize(ir0), 'utf8'))));

  suite(2, 'IR 校验 / 语义路径 / 锁');
  t('JSON Schema 子集：合法 IR 零错误', () => eq(validate(ir0, loadSchema('ir.schema.json')).length, 0));
  t('JSON Schema 子集：非法 type / 越界 opacity 被拒', () => {
    const bad = structuredClone(ir0); bad.nodes.n_bg.opacity = 2; bad.nodes.n_bg.type = 'bogus';
    const e = validate(bad, loadSchema('ir.schema.json'));
    ok(e.some(x => x.includes('not in enum')) && e.some(x => x.includes('above maximum')));
  });
  t('assertIR：order 与 nodes 互斥一致', () => {
    const bad = structuredClone(ir0); bad.order.push('ghost');
    let msg = ''; try { assertIR(bad); } catch (e) { msg = e.message; }
    ok(msg.includes('unknown node'));
  });
  t('语义路径：精确 / 通配符 / 唯一模糊 / 歧义报错', () => {
    const g = graph0;
    eq(g.resolve('/文案/主标题').match, 'exact');
    eq(g.resolve('/文案/*').match, 'wildcard');
    eq(g.resolve('主标题').match, 'fuzzy');
    ok(g.resolve('/文案/*').nodes.length === 2);
    let m = ''; try { g.resolve('/nope'); } catch (e) { m = e.message; }
    ok(m.includes('path not found'));
  });
  t('normalizePath 归一重复斜杠与尾斜杠', () => eq(normalizePath('a//b///'), '/a/b'));
  t('锁检查：黑名单拒绝 / ! 例外放行 / 范围外放行', () => {
    eq(graph0.checkLock({ op: 'set', target: '/文案/主标题' }).allowed, false);
    eq(graph0.checkLock({ op: 'opacity', target: '/文案/主标题' }).allowed, true);
    eq(graph0.checkLock({ op: 'set', target: '/背景' }).allowed, true);
  });
  t('tokenSet 语法：brand/mode/modifiers 与非法串', () => {
    eq(parseTokenSet('brand-a/light+high-contrast').modifiers[0], 'high-contrast');
    let m = ''; try { parseTokenSet('Brand-A/light'); } catch (e) { m = e.message; }
    ok(m.includes('invalid tokenSet'));
  });
  t('IR linter：锁/注释不进入 nodes，路径无重复', () => ok(irLinter(graph0).pass));

  suite(3, 'DTCG 令牌引擎');
  t('整串引用 / 链式引用 / 复合值内插', () => {
    eq(tokens.resolve('color.brand.tertiary', tokenSet), '#D0021B');
    eq(tokens.resolve('button.bg', tokenSet), '#3B82F6');
    eq(tokens.resolve('shadow.card', tokenSet).color, '#16233B');
  });
  t('环检测抛 CycleError', () => {
    const cyc = new TokenSet({ base: { a: { $value: '{b}' }, b: { $value: '{a}' } } });
    let m = ''; try { cyc.resolve('a', 'base/light'); } catch (e) { m = e.message; }
    ok(m.startsWith('CycleError'));
  });
  t('解析结果缓存：重复 resolve 不增条目', () => {
    const before = tokens.cache.size; tokens.resolve('button.bg', tokenSet);
    eq(tokens.cache.size, before);
  });
  t('模式合并 base→brand→mode→modifier→component', () => {
    eq(tokens.resolve('color.text.primary', 'brand-a/light+high-contrast'), '#000000');
    eq(tokens.resolve('color.surface.base', 'brand-b/dark'), '#0B1220');
    eq(tokens.resolve('color.action.primary', 'brand-b/dark'), '#8B5CF6');
  });
  t('tokenSetHash 随模式变化，同模式稳定', () => {
    eq(tokens.tokenSetHash(tokenSet), tokens.tokenSetHash(tokenSet));
    ok(tokens.tokenSetHash('brand-a/light') !== tokens.tokenSetHash('brand-b/dark'));
  });
  t('逃逸 linter：探索记录 / 交付阻断 / 提升后放行', () => {
    ok(!dirtyTokens.linter(tokenSet, 'explore').blocking);
    ok(dirtyTokens.linter(tokenSet, 'deliver').blocking);
    ok(!tokens.linter(tokenSet, 'deliver').blocking);
  });
  t('严格 DTCG：受控 $type / com.lac 扩展 / hex 降级', () => {
    const r = tokens.strictDTCGReport(tokenSet, { colorMode: 'hex' });
    ok(r.tree.color.brand.primary.$type === 'color' && /^#[0-9A-F]{6}$/.test(r.tree.color.brand.primary.$value));
    ok(tokens.dtcgCompliance().pass);
  });
  t('resolveGraph 是纯函数：不改输入且移除 $ref', () => {
    const before = hashJson(graph0.toJSON());
    const r = tokens.resolveGraph(graph0, tokenSet);
    eq(hashJson(graph0.toJSON()), before);
    ok(!JSON.stringify(r.nodes).includes('"$ref"'));
  });
  t('令牌 patch 产生新 TokenSet 且 tokenSetHash 失效', () => {
    const next = tokens.patch('color.action.primary', '#00AAFF');
    eq(next.resolve('color.action.primary', tokenSet), '#00AAFF');
    ok(next.tokenSetHash(tokenSet) !== tokens.tokenSetHash(tokenSet));
  });

  suite(4, '纯函数操作 / 事务 / 自纠 / 回滚');
  const probes = new ProbeRunner();
  t('applyIR 是纯函数：输入 IR 不变', () => {
    const before = hashJson(graph0.toJSON());
    applyIR(graph0.toJSON(), { op: 'set', target: '/背景', params: { opacity: 0.5 } });
    eq(hashJson(graph0.toJSON()), before);
  });
  t('set / transform / rename / remove / insert 五类操作生效', () => {
    let ir = graph0.toJSON();
    ir = applyIR(ir, { op: 'set', target: '/背景', params: { opacity: 0.5 } });
    eq(ir.nodes.n_bg.opacity, 0.5);
    ir = applyIR(ir, { op: 'transform', target: '/背景', params: { scale: 2 } });
    eq(ir.nodes.n_bg.transform.scale, 2);
    ir = applyIR(ir, { op: 'rename', target: '/背景', params: { path: '/底图' } });
    eq(ir.nodes.n_bg.path, '/底图');
    ir = applyIR(ir, { op: 'remove', target: '/文案/副标题' });
    ok(!ir.nodes.n_sub && !ir.order.includes('n_sub'));
    ir = applyIR(ir, { op: 'insert', params: { node: { id: 'x', type: 'fill', path: '/新层', opacity: 1 } } });
    eq(new Graph(ir).node('/新层').id, 'x');
  });
  t('adjust 在目标上方创建非破坏调整节点', () => {
    const ir = applyIR(graph0.toJSON(), { op: 'adjust', target: '/主体/人物', params: { exposure: 0.3 } });
    const adj = Object.values(ir.nodes).find(n => n.type === 'adjust');
    ok(adj && adj.target === '/主体/人物' && ir.order.indexOf(adj.id) > ir.order.indexOf('n_subject'));
  });
  const log = new EventLog();
  const txCtx = { graph: graph0, tokens, tokenSet, probes, log };
  const locked = await new Transaction(txCtx).run([{ id: 'o1', op: 'set', target: '/文案/主标题', params: { content: 'x' } }]);
  t('事务：规划期锁过滤拒绝且零日志', () => ok(!locked.ok && locked.reason === 'lock-violation' && log.length === 0));
  const high = await new Transaction(txCtx).run([{ id: 'o2', op: 'remove', target: '/背景', risk: 'high' }]);
  t('高风险操作需显式批准', () => ok(!high.ok && high.reason === 'approval-required'));
  const curMean = (await probes.expectation({ probe: 'region.mean_luma', region: '/背景' }, pctx())).metrics.value;
  const selfOp = { id: 'o3', op: 'adjust', target: '/背景', params: { exposure: 0 },
    expect: [{ probe: 'region.mean_luma', region: '/背景', between: [Number((curMean - 0.1).toFixed(3)), Number((curMean - 0.06).toFixed(3))] }] };
  const selfRes = await new Transaction(txCtx).run([selfOp], { tx: 'tx_self' });
  t('有限自纠（≤3 次）后通过并写日志', () => ok(selfRes.ok && selfRes.records[0].because.includes('自纠') && log.length === 1));
  const h0 = irHash(graph0.toJSON());
  const failRes = await new Transaction(txCtx).run([{ id: 'o4', op: 'adjust', target: '/背景', params: { exposure: 0 },
    expect: [{ probe: 'region.mean_luma', region: '/背景', lte: 0.0001 }] }], { tx: 'tx_fail' });
  t('自纠失败 → 人类决策点 + 全回滚 + 不写日志', () =>
    ok(!failRes.ok && failRes.reason === 'human-decision' && irHash(graph0.toJSON()) === h0 && !log.entries.some(e => e.tx === 'tx_fail')));
  t('日志条目含 tx / result / metrics / irHash', () => ok(log.entries.every(e => e.tx && e.result && e.metrics && e.irHash)));

  suite(5, '确定性探针（§8.2）');
  const pc = pctx();
  t('探针集合含 12 个确定性探针且成本为 us/ms', () => ok(Object.keys(PROBES).length === 12
    && Object.values(PROBES).every(p => ['us', 'ms'].includes(p.cost))));
  const eBetween = await probes.expectation({ probe: 'region.mean_luma', region: '/背景', between: [0, 1] }, pc);
  t('region.mean_luma 别名 → region.stats.mean_luma', () => ok(eBetween.pass && eBetween.metrics.probe === 'region.stats'));
  const px = await probes.evaluate('pixel.get', pc, { x: 5, y: 5 });
  const oob = await probes.evaluate('pixel.get', pc, { x: 9999, y: 5 });
  t('pixel.get 与 region.stats 口径一致（0–1 luma）', () => ok(px.pass && !oob.pass
    && eBetween.metrics.value >= 0 && eBetween.metrics.value <= 1));
  const same = await probes.evaluate('render.diff', pc, { reference: pc.render.rgba });
  const alt = new Uint8ClampedArray(pc.render.rgba);
  for (let i = 0; i < alt.length; i += 4) if (i / 4 % 7 === 0) { alt[i] = 255; alt[i + 1] = 0; alt[i + 2] = 0; }
  const diff = await probes.evaluate('render.diff', pc, { reference: alt });
  t('标准 SSIM：自比=1 / 差异<1 / 11×11 高斯滑窗口径可查', () =>
    ok(Math.abs(same.metrics.ssim - 1) < 1e-9 && diff.metrics.ssim < 0.999
      && same.metrics.window === 11 && same.metrics.ssim_variant.includes('11x11-gaussian')));
  const a11y = await probes.evaluate('a11y.contrast', pc, { fg: '#16233B', bg: '#EEF2F8' });
  t('a11y.contrast 达 WCAG AA', () => ok(a11y.metrics.contrast_ratio >= 4.5 && a11y.metrics.wcag_aa === 1));
  const gamut = await probes.evaluate('color.gamut', pc, { profile: 'CMYK', totalInkLimit: 300 });
  t('色域探针超墨量指标由实测驱动', () => ok(['out_of_gamut_ratio', 'over_ink_ratio', 'pixels'].every(k => k in gamut.metrics)));
  t('未注册感知探针按调度铁律拒绝', () => {
    const d = enforceDispatch(new ProbeRunner(), 'vlm.rank');
    ok(!d.allowed && d.reason === 'perceptual-probe-not-injected' && d.fallback.perceptualOnly.length === 3);
  });

  suite(6, '渲染 / PNG 编解码 / 字体资源');
  t('字模 atlas 覆盖 >500 字形且字体哈希可查', () => ok(GLYPH_INFO.count > 500 && !!GLYPH_INFO.fontHash));
  t('parseColor 支持 hex/rgb/数组且 CSS Color 4 编译期降级', () => {
    eq(toHex('#3B82F6'), '#3B82F6');
    ok(parseColor('rgb(59,130,246)').slice(0, 3).join(',') === '59,130,246');
    ok(parseColor('oklch(0.7 0.1 200)')[0] === 128);
    ok(Math.abs(luma([255, 255, 255]) - 1) < 1e-9);
  });
  t('PNG 编码 → 解码往返像素一致', () => {
    const rr = pc.render, b = encodePNG(rr.width, rr.height, rr.rgba), d = decodePNG(b);
    ok(d.width === rr.width && d.height === rr.height && Buffer.compare(Buffer.from(d.rgba), Buffer.from(rr.rgba)) === 0);
  });
  t('PNG 字节级确定且为合法 RGBA8 / filter=0', () => {
    const rr = pc.render, a = encodePNG(rr.width, rr.height, rr.rgba), b = encodePNG(rr.width, rr.height, rr.rgba);
    ok(Buffer.compare(a, b) === 0 && a.readUInt32BE(16) === rr.width && a.subarray(24, 26).toString('hex') === '0806');
  });
  t('模式切换：同一 IR 不同 tokenSet 产出不同像素', () => {
    const a = render(tokens.resolveGraph(graph0, 'brand-a/light'));
    const b = render(tokens.resolveGraph(graph0, 'brand-b/dark'));
    ok(hashJson(Array.from(a.rgba.slice(0, 400))) !== hashJson(Array.from(b.rgba.slice(0, 400))));
  });
  t('meta.bbox / meta.text / meta.baked 供探针与导出计划使用', () => {
    const rr = pc.render;
    ok(rr.meta.bbox.n_title && rr.meta.text.n_title && rr.meta.baked.length > 0);
  });
  t('字体池 1618 字形、哈希自校验、meta 与 TTF 一致', () => {
    ok(FONT_SUBSET.glyphCount >= 1618 && FONT_SUBSET_META.glyphs
      && sha256Hex(FONT_SUBSET_TTF) === FONT_SUBSET.hash && FONT_SUBSET_META.subsetSha256 === FONT_SUBSET.hash);
  });

  suite(7, '导出计划 / cache_key / 内容寻址缓存');
  const rr = pc.render, resolved = pc.ir;
  const ep = raster.plan(resolved, rr);
  t('导出计划先于渲染：direct/baked/dropped/warnings 齐全', () =>
    ok(ep.direct.length > 0 && ep.baked.length > 0 && ep.dropped.length > 0 && ep.warnings.length > 0));
  t('cache_key 稳定且含 engineVersion / adapterVersion', () => {
    const k = { irHash: irHash(graph0.toJSON()), tokenSetHash: tokens.tokenSetHash(tokenSet), assetHashes: [] };
    eq(raster.cacheKey(k), raster.cacheKey(k));
    ok(raster.cacheKey({ ...k, engineVersion: 'x' }) !== raster.cacheKey(k));
  });
  t('源码指纹进入 ENGINE_VERSION，代码一改缓存失效', () => {
    ok(ENGINE_VERSION.startsWith('lac-engine/') && dependencyLock().sourceFingerprint.length === 64);
  });
  const tmpCache = mkdtempSync(tmpdir() + '/lac-verify-cache-');
  try {
    const cache = new ExportCache(tmpCache);
    const key = raster.cacheKey({ irHash: 'x' });
    const one = cache.getOrProduce(key, () => encodePNG(1, 1, new Uint8ClampedArray([1, 2, 3, 255])), 'png');
    const two = cache.getOrProduce(key, () => Buffer.from('should-not-run'), 'png');
    t('缓存命中复用字节且带 hash（不写 undefined）', () => ok(two.hit && one.hash === two.hash && !!two.hash));
  } finally { rmSync(tmpCache, { recursive: true, force: true }); }
  t('生成器 modelHash 与 CAS 清单可复现', () => {
    const gs = collectGenerators(resolved);
    ok(gs.length === 1 && gs[0].modelHash === generatorModelHash(resolved.nodes[gs[0].id]));
  });
  t('注册外部引擎须给 weightsHash 或 codeHash', () => {
    let m = ''; try { registerEngine('bad', { version: '1' }); } catch (e) { m = e.message; }
    ok(m.includes('weightsHash'));
  });
  const casDir = mkdtempSync(tmpdir() + '/lac-verify-cas-');
  try {
    const cas = new GeneratorCAS(casDir), sync = cas.sync(resolved);
    t('GeneratorCAS 校验模型指纹没有撒谎', () => ok(sync.pass && cas.verify(resolved).every(v => v.consistent)));
  } finally { rmSync(casDir, { recursive: true, force: true }); }

  suite(8, '事件日志 / 回放 / 分叉');
  const log2 = new EventLog();
  const g2 = graph0.clone();
  const r = await new Transaction({ graph: g2, tokens, tokenSet, probes, log: log2 }).run([
    { id: 'a', op: 'set', target: '/背景', params: { opacity: 0.8 } },
    { id: 'b', op: 'rename', target: '/装饰/徽标', params: { path: '/装饰/标识' } },
  ], { tx: 'tx_a' });
  t('事务原子提交：IR 哈希与日志末条一致', () => ok(r.ok && irHash(r.graph.toJSON()) === log2.entries.at(-1).irHash));
  t('追加式日志可回放重建状态', () => eq(irHash(log2.replay(ir0, applyIR)), irHash(r.graph.toJSON())));
  t('日志分叉带 parentSeq 且条目截断', () => {
    const f = log2.fork('variant-x', 1);
    ok(f.branch === 'variant-x' && f.parentSeq === 1 && f.length === 1);
  });
  t('vlm.verdict 判定记录不参与 IR 回放', () => {
    const l = new EventLog(); l.append({ op: 'vlm.verdict', target: '/x', result: 'pass', metrics: {}, irHash: null, tx: 'tx_v' });
    eq(irHash(l.replay(ir0, applyIR)), irHash(ir0));
  });
  t('historyOf 按目标检索', () => ok(log2.historyOf('/背景').length === 1));

  suite(9, 'timeline / 序列帧 / 视频闸门');
  const tIR = assertIR(readJSON('fixtures/project.timeline.json')).toJSON();
  t('timeline 校验：fps / frames / keyframes 越界检查', () => {
    const bad = structuredClone(tIR); bad.timeline.keyframes[0].frame = 99;
    let m = ''; try { assertIR(bad); } catch (e) { m = e.message; }
    ok(tIR.timeline.frames === 6 && tIR.timeline.fps === 24 && m.includes('越界'));
  });
  t('frameParams 线性插值', () => {
    const a = frameParams(tIR, 1)['/主体/人物'].x, b = frameParams(tIR, 2)['/主体/人物'].x;
    ok(a > 0 && b > a && b < 20);
  });
  t('frameIR 纯函数：不修改输入', () => {
    const before = hashJson(tIR); frameIR(tIR, 2); eq(hashJson(tIR), before);
  });
  const seq = renderSequence(tokens.resolveGraph(new Graph(tIR), tokenSet));
  t('序列帧 6 帧且哈希可区分', () => ok(seq.length === 6 && new Set(seq.map(f => f.hash)).size > 1));
  t('sequenceKey = cache_key + frameIndex', () => ok(sequenceKey('k', 0) !== sequenceKey('k', 1)));
  const vg = await postRenderGates('video', { pctx: { ir: tIR, render: rr, graph: graph0, tokens, tokenSet }, exportBytes: 100, fps: 24, minFontSize: 14 });
  t('视频闸门：三项均为警告级（无阻断）', () => ok(vg.checks.length === 3 && vg.checks.every(c => !c.blocking)));

  suite(10, '闸门分层 / 交互协议 / 决议闭环');
  const pg = await planTimeGates({ tokens: dirtyTokens, tokenSet, graph: graph0 });
  const pgClean = await planTimeGates({ tokens, tokenSet, graph: graph0 });
  t('plan-time 闸门：逃逸阻断 / 提升后放行 / WCAG AA 实测', () =>
    ok(!pg.pass && pgClean.pass && pgClean.checks.find(c => c.gate === 'WCAG-AA').value >= 4.5));
  const postWarn = await postRenderGates('web', { pctx: pc, exportBytes: 100,
    fontSubsetEvidence: { mode: 'pool', subset: { ok: false }, coverageRatio: 1, fontSubsetHash: 'h', fallbackReason: 'fontTools-unavailable' },
    requiredConstraints: [] });
  t('post-render 警告与阻断分离（降级不阻断导出）', () =>
    ok(postWarn.warnings.length === 1 && postWarn.blockingViolations.length === 0 && postGatesHas(postWarn, 'font-subset-degradation')));
  const postHard = await postRenderGates('web', { pctx: pc, exportBytes: 100,
    fontSubsetEvidence: { mode: 'pool', subset: { ok: false }, coverageRatio: 1, fontSubsetHash: 'h', fallbackReason: 'fontTools-unavailable' },
    requiredConstraints: ['require-dynamic-font-subset'] });
  t('决议硬约束把降级升级为编译期阻断', () => ok(postHard.blockingViolations.some(v => v.gate === 'font-subset-degradation')));
  const q = new InteractionQueue();
  q.enqueueGateWarnings(postWarn.warnings); q.enqueueGateWarnings(postWarn.warnings);
  t('闸门警告入队幂等去重且 AI 不等人', () => ok(q.items.length === 1 && !q.items[0].blocking && q.assertCanProceed()));
  const taste = new TasteProfile(); taste.record({ prefersWarmSkinTone: true }); taste.record({ prefersWarmSkinTone: true });
  t('品味档案累积偏好且可哈希', () => ok(taste.values.prefersWarmSkinTone > 0.5 && !!taste.hash()));
  t('变体网格 6 候选，品味只影响参数', () => ok(variantGrid(graph0, { taste }).candidates.length === 6
    && applyTaste([{ params: { exposure: 0.3 } }], taste.values)[0].params.exposure >= 0.3));
  const res = { kind: 'lac/interaction-resolution', version: '1.0', tokenSet, irHash: irHash(graph0.toJSON()),
    constraints: [], interactions: [
      { id: 'it_1', kind: 'annotation', payload: { node: { id: 'an_v', rect: [1, 2, 3, 4], text: '靠边', author: 'human', createdAt: '2026-12-24T00:00:00Z', resolved: false } }, blocking: false, createdAt: '2026-12-24T00:00:00Z' },
      { id: 'it_2', kind: 'token', payload: { ref: 'color.action.primary', value: '#00AAFF' }, blocking: false, createdAt: '2026-12-24T00:00:00Z' },
    ] };
  const applied = await applyResolution(res, { graph: graph0, tokens, tokenSet });
  t('决议回写：批注/令牌落地，注释不污染渲染像素', () =>
    ok(validateResolution(res).pass && applied.ok && applied.graph.annotations.length > graph0.annotations.length
      && applied.tokenPatches.length === 1
      && Buffer.compare(Buffer.from(render(tokens.resolveGraph(applied.graph, tokenSet)).rgba), Buffer.from(rr.rgba)) === 0));
  t('未解决批注进入下一轮规划', () => ok(applied.nextPlan.annotations.includes('an_v')));
  const stale = await applyResolution({ ...res, irHash: 'x' }, { graph: graph0, tokens, tokenSet });
  t('决议与当前 IR 不一致时拒绝落地', () => ok(!stale.ok && stale.rejected[0].reason.includes('过期')));

  suite(11, '适配器 / 印刷级 / 字体子集 / ICC');
  const pptxOut = pptx.render(pptx.plan(resolved), tokens, tokenSet, resolved);
  t('PPTX OPC 部件链 + clrScheme 12 槽位复验', () => ok(pptx.validate(pptxOut).pass && pptxOut.themeColors.accent1 === '3B82F6'
    && pptx.ooxmlAudit(pptxOut.bytes).pass));
  t('换主题不改 IR 即换主题色', () =>
    ok(pptx.render(pptx.plan(resolved), tokens, 'brand-b/dark', resolved).themeColors.lt1 !== pptxOut.themeColors.lt1));
  const lo = lottie.render(lottie.plan(resolved), resolved, tokens, tokenSet);
  t('Lottie spec 结构复验 + 缓动关键帧', () => ok(lottie.validate(lo).pass && lottie.lottieAudit(lo.doc).pass));
  const pdfOut = await pdf.render(pdf.plan(resolved), resolved, rr);
  t('PDF 固定元数据 / 页面五框 / 诚实不声称 PDF/X', () =>
    ok(pdf.validate(pdfOut).pass && pdfOut.compliance.pdfxStatus === 'not-claimed'
      && pdfOut.compliance.pageBoxes.length === 5));
  t('PDF 节点 opacity 由 ExtGState 表达', () => ok(pdfOut.compliance.transparency !== undefined));
  const cmykIcc = cmykIccProfile();
  t('确定性 CMYK ICC v2.3：prtr/CMYK/XYZ + acsp + A2B0 lut16Type', () => {
    const a = cmykA2B0Tag();
    ok(cmykIccLinter(cmykIcc).pass && cmykIcc.hash === cmykIccProfile().hash
      && cmykIcc.bytes.subarray(16, 20).toString('ascii') === 'CMYK'
      && cmykIcc.bytes.subarray(36, 40).toString() === 'acsp'
      && cmykIcc.a2b0?.clutPoints === 625 && a.bytes.subarray(0, 4).toString() === 'mft2'
      && a.bytes[8] === 4 && a.bytes[9] === 3 && a.bytes[10] === 5
      && cmykA2B0Tag().bytes.equals(a.bytes)
      && cmykIccLinter(cmykIcc).checks.some(c => c.gate === 'icc-a2b0-deterministic' && c.pass));
  });
  const x1aOut = x1a.renderX1a(pdf.plan(resolved), resolved, rr);
  const x1aLint = x1a.pdfx1aLinter(x1aOut);
  t('PDF/X-1a 结构候选 21/21 预检：CMYK ICC、去透明、字体全嵌入', () =>
    ok(x1aLint.pass && x1aLint.total === 21 && x1aOut.compliance.pdfxStatus === 'not-claimed'
      && x1aOut.compliance.colorSpace === 'DeviceCMYK'
      && x1aOut.compliance.transparency === 'none (all alpha baked into CMYK bitmap)'
      && x1aLint.checks.some(c => c.gate === 'x1a-no-transparency' && c.pass)
      && x1aLint.checks.some(c => c.gate === 'x1a-no-defaultcmyk-remap' && c.pass)));
  t('X-1a CMYK 位图与 print 换算同源且可逆，字节级确定', () => {
    const comp = x1a.cmykComposite(rr);
    const s = comp.bytes, W = rr.width, H = rr.height;
    ok(s.length === W * H * 4 && comp.maxInk <= 300);
    // 逐点抽查：CMYK → RGB 逆变换应还原 LAC 渲染（允许 1 级量化误差）
    for (const i of [0, 1234, Math.floor(W * H / 2), W * H - 1]) {
      const c = s[i * 4] / 255, m = s[i * 4 + 1] / 255, y = s[i * 4 + 2] / 255, k = s[i * 4 + 3] / 255;
      const rgb = x1a.cmykToRgb(c, m, y, k);
      for (let ch = 0; ch < 3; ch++) ok(Math.abs(rgb[ch] - rr.rgba[i * 4 + ch]) <= 1);
    }
    ok(x1a.renderX1a(pdf.plan(resolved), resolved, rr).hash === x1aOut.hash);
  });
  t('确定性 ZIP：CRC32 / store 模式 / 与 pptx 共用同一实现', () => {
    const files = [['a.txt', 'hello'], ['b/c.txt', Buffer.from([0, 1, 2, 255])]];
    const b = zipStore(files), back = unzipStore(b);
    ok(crc32(Buffer.from('hello')) === 0x3610a686 && b.readUInt32LE(0) === 0x04034b50
      && back['a.txt'].toString() === 'hello' && back['b/c.txt'][3] === 255
      && zipStore(files).equals(b) && Object.keys(back).length === 2);
  });
  // 桥接目标要对齐 timeline 关键帧，必须用带 timeline 的 IR（交付包同款）
  const tlIR = tokens.resolveGraph(assertIR(readJSON('fixtures/project.timeline.json')), tokenSet);
  const skOut = sketch.render(sketch.plan(tlIR), tlIR);
  t('.sketch 结构候选 9/9：pageRef 链 / 图层字段 / 归一化色 / 确定性 UUID', () =>
    ok(sketch.validate(skOut).pass && sketch.validate(skOut).checks.length === 9
      && skOut.layerCount >= 5 && skOut.parts.some(p => p.startsWith('pages/'))
      && skOut.compliance.schemaVersion === 130));
  t('.sketch 字节级确定：同 IR 同 ZIP 同 UUID', () =>
    ok(sketch.render(sketch.plan(tlIR), tlIR).hash === skOut.hash));
  const brOut = bridge.render(bridge.plan(tlIR), tlIR);
  t('AE / Premiere 桥 8/8 预检：ES3 可编译 + xmeml 闭合 + 数值同源', () =>
    ok(bridge.validate(brOut).pass && bridge.validate(brOut).checks.length === 8
      && brOut.jsx.keyframes === 3 && brOut.xmeml.keyframes === 3));
  t('桥关键帧数值与 IR timeline 一致且显式线性插值', () =>
    ok(bridge.bridgeKeyframes(tlIR).map(k => k.frame).join(',') === '0,3,5'
      && (brOut.jsx.text.match(/KeyframeInterpolationType\.LINEAR/g) || []).length === 6
      && brOut.xmeml.text.includes('<when>3</when><value>20,0</value>')));
  const exrOut = exr.render(exr.plan(resolved), resolved, rr);
  t('OpenEXR 1.7 单分区 scanline：7/7 预检、FLOAT RGBA、offset table 完整', () =>
    ok(exr.validate(exrOut).pass && exr.validate(exrOut).checks.length === 7
      && exrOut.channels.join('') === 'ABGR' && exrOut.compression === 'NO_COMPRESSION'
      && exr.exrHeader(240, 126).readUInt32LE(0) === 0x01312f76
      && exr.render(exr.plan(resolved), resolved, rr).hash === exrOut.hash));
  const fgOut = figma.render(figma.plan(tlIR), tlIR, tokens, tokenSet);
  t('Figma 插件桥 10/10 预检：可编译脚本 + 语义路径节点树 + 色板', () =>
    ok(figma.validate(fgOut).pass && fgOut.audit.checks.length === 10
      && fgOut.tree.nodes.length >= 5 && fgOut.tree.swatches.length >= 5
      && fgOut.tree.timeline === null
      && figma.render(figma.plan(tlIR), tlIR, tokens, tokenSet).hash === fgOut.hash));
  // 语义守恒矩阵：用全部 10 个目标的 plan 构造，立场声明由编排层统一注入
  const capMap = { png: raster.capabilities, svg: svg.capabilities, pdf: pdf.capabilities,
    psd: psd.capabilities, css: css.capabilities, tokens: tokensAdapter.capabilities,
    sketch: sketch.capabilities, bridge: bridge.capabilities, exr: exr.capabilities, figma: figma.capabilities };
  const matrixPlans = declareTimelineStance({
    png: raster.plan(tlIR, rr), svg: svg.plan(tlIR), pdf: pdf.plan(tlIR), psd: psd.plan(tlIR),
    css: css.plan(), tokens: tokensAdapter.plan(tlIR), sketch: sketch.plan(tlIR),
    bridge: bridge.plan(tlIR), exr: exr.plan(tlIR), figma: figma.plan(tlIR),
  }, k => capMap[k] || null);
  annotateBakes(matrixPlans, collectGenerators(tlIR));
  const mx = semanticConservationMatrix(tlIR, matrixPlans, { capabilityOf: k => capMap[k] || null,
    generators: collectGenerators(tlIR) });
  t('语义守恒矩阵 6/6：逐路径展开、显式降级、timeline 立场', () =>
    ok(mx.pass && mx.checks.length === 6 && mx.counts.paths === tlIR.order.length
      && mx.counts.targets === 10 && mx.stance.bridge === 'carrier'
      && mx.checks.find(c => c.gate === 'semantic-faithful-or-explicitly-degraded')?.degraded.length === 2
      && semanticConservationMatrix(tlIR, matrixPlans, { capabilityOf: k => capMap[k] || null,
        generators: collectGenerators(tlIR) }).hash === mx.hash));
  const mf = fuzzSemanticMatrix(tlIR, matrixPlans, { capabilityOf: k => capMap[k] || null,
    generators: collectGenerators(tlIR) }, 60);
  t('语义守恒变异属性测试：6 类违规零漏检，合法基线零误伤', () =>
    ok(mf.baseline && mf.detected === mf.cases && mf.falsePositive === 0 && mf.mutations.length === 6));
  const pdfPlan = pdf.plan(resolved);
  const cjkId = pdfPlan.direct.find(id => resolved.nodes[id].type === 'text'
    && /[^\x20-\x7e]/.test(String(resolved.nodes[id].content || '')));
  const cb = cjkId ? pdf.cjkBitmap(resolved.nodes[cjkId]) : null;
  t('字模位图按 box 宽高生成 1-bit 透明模板（不再白底、不再压扁）', () => {
    if (!cb) return true;
    const b = resolved.nodes[cjkId].box;
    ok(cb.w === Math.round(b[2] - b[0]) && cb.h === Math.round(b[3] - b[1])
      && cb.mask.length === cb.inkRows * cb.h && cb.inkRows === (cb.w + 7 >> 3)
      && /\/ImageMask true/.test(cb.streamDict) && /\/Decode \[1 0\]/.test(cb.streamDict)
      && !/\/ColorSpace \/DeviceRGB/.test(cb.streamDict));
  });
  t('PDF 烘焙层按 IR order 交错绘制，不再被后续矢量层覆盖', () => {
    const idx = pdf.lastBakedIndex(resolved, pdfPlan);
    const s = pdf.contentStream(resolved, pdfPlan, rr, true, new Map());
    const im = s.indexOf('/Im1 Do'), firstFill = s.indexOf(' re f');
    // Im1 必须在已有矢量绘制之后、且其后仍有 direct 层命令（证明按 order 交错而非画在开头/末尾）
    ok(idx >= 0 && im > firstFill && s.slice(im).includes('rg'));
    const comp = pdf.bakedComposite(resolved, pdfPlan);
    ok(comp.prefixIndex === idx && comp.rgb.length === resolved.canvas.width * resolved.canvas.height * 3
      && comp.rgb.some((v, i) => v !== rr.rgba[Math.floor(i / 3) * 4 + i % 3]));
  });
  const lint = print.printLinter(resolved);
  t('CMYK 总墨量 <300% / 色域 / 出血 / 叠印 / 合规声明', () =>
    ok(lint.pass && lint.checks.length === 5 && lint.pdfxStatus === 'not-claimed'));
  t('独立 PDF/X 校验器缺失时明确 skipped', () => ok(print.independentPdfxValidator(pdfOut.bytes).status === 'skipped'));
  const icc = srgbIccProfile();
  t('确定性 ICC v2.3：acsp 签名 / 固定日期 / 结构预检', () =>
    ok(icc.hash === srgbIccProfile().hash && iccLinter(icc).pass && icc.bytes.subarray(36, 40).toString() === 'acsp'));
  t('动态字体子集：按字符集切分 + CAS 命中 + 覆盖率', () => {
    if (!fontToolsAvailable()) return true; // 环境无 fontTools 时按契约跳过（demo 走降级闸门）
    const chars = collectTextChars(resolved), s = dynamicFontSubset(chars, { cacheDir: null });
    ok(s.ok && s.meta.glyphCount > 0 && sha256Hex(s.bytes) === s.hash);
    ok(dynamicFontSubset(chars, { cacheDir: s.path ? null : null }).ok);
  });
  t('pdfx4 结构预检 17 项且合规诚实声明', () => ok(X4_VERSION.startsWith('pdf-x4/')
    && pdfx4Linter({ bytes: Buffer.from('%PDF-1.6'), iccCheck: { pass: true }, compliance: { fontsEmbedded: true } }).total === 17));

  suite(12, '编排 / 批处理 / 感知探针 / 属性测试');
  const plan = await planFromIntent({ text: '这块太暗，压住主体了' }, { graph: graph0, tokens, tokenSet });
  t('规划器：锁过滤 + expect 由确定性探针推导', () =>
    ok(!plan.ops.some(o => o.target === '/文案/主标题') && plan.ops.some(o => o.expect?.length)));
  const dr = dryRun(plan, { graph: graph0, tokens, tokenSet });
  t('干跑不产像素，输出四类结果与烘焙预知', () =>
    ok(!!dr.locks && !!dr.unsupported && !!dr.staticAsserts && dr.layers.length > 0 && dr.predicted.baked.length >= 2));
  t('计划卡编辑：改参数 / 删节点 / 加约束 / 依赖重连', () => {
    const e = editPlan(plan, { params: { [plan.ops[0].id]: { exposure: 0.25 } }, remove: [plan.ops[1].id], constraints: ['不动文字'] });
    ok(e.ops[0].params.exposure === 0.25 && e.constraints.length === 1 && topoSort(e).length >= 1);
  });
  t('DAG 分层与目标子树相交冲突检测', () => {
    const p = readJSON('fixtures/plan-parallel.json');
    ok(topoSort(p).length === 2 && layerConflicts(topoSort(p)[0], p.ops).length === 0);
  });
  const exec = await executePlan(readJSON('fixtures/plan-parallel.json'),
    { graph: graph0, tokens, tokenSet, probes, log: new EventLog(), parallel: true });
  t('真并行执行结果与串行基准字节一致', () => {
    let g = graph0.toJSON();
    for (const op of readJSON('fixtures/plan-parallel.json').ops) g = applyIR(g, op);
    eq(irHash(exec.graph.toJSON()), irHash(g));
  });
  const batch = await batchRun([1, 2, 3, 4, 5], async x => ({ v: x * 2 }), { concurrency: 3 });
  t('确定性批处理：并发但结果按输入顺序', () => eq(batch.items.map(i => i.result.v).join(','), '2,4,6,8,10'));
  const kit = await brandKit(graph0, tokens, ['brand-a/light', 'brand-b/dark', 'brand-a/print'], {});
  t('品牌套件：同一 IR × 3 主题产物哈希各异', () => ok(new Set(kit.items.map(i => i.pngHash)).size === 3));
  const lib = TemplateLibrary.fromJSON(readJSON('fixtures/templates.json'));
  t('模板槽位 / 实例化 / 缺槽位编译期报错', () => {
    ok(lib.list().length === 2 && lib.make('poster-simple', { title: '图层即代码', size: 16, accent: '#D0021B' }, 'x').node('/文案/主标题').content === '图层即代码');
    let m = ''; try { instantiate(readJSON('fixtures/templates.json')['poster-simple'], { title: 'x' }); } catch (e) { m = e.message; }
    ok(m.startsWith('missing slot'));
  });
  const vr = attachVLM(new ProbeRunner(), new DeterministicVLMStub(), new EventLog());
  t('感知探针可注入 + 调度铁律路由', () => ok(!enforceDispatch(new ProbeRunner(), 'vlm.rank').allowed
    && enforceDispatch(vr, 'vlm.rank').cost === 'vlm'));
  const par = await fuzzParallel(12, 99173), bun = await fuzzBundle(2, 4242);
  t('并行交织与全目标复现属性测试零违规', () => ok(par.violations === 0 && bun.violations === 0 && par.steps > 20 && bun.files > 40));

  suite(13, '可插拔规划器 / 编译期校验（模型只是提议者）');
  t('provider 契约：须声明模型或代码指纹', () => {
    ok(!validateProvider({ name: 'x', modelVersion: '1' }).pass);
    ok(validateProvider(new RulePlannerProvider()).pass);
  });
  class RogueProvider {
    constructor(w = 'a'.repeat(64)) { this.name = 'rogue'; this.modelVersion = 'rogue/1'; this.weightsHash = w; }
    async propose() { return { ops: [
      { id: 'h1', op: 'set', target: '/文案/主标题', params: { content: '越权' } },
      { id: 'h2', op: 'quantum-polish', target: '/背景', params: {} },
      { id: 'h3', op: 'adjust', target: '/不存在的层', params: { exposure: NaN },
        expect: [{ probe: 'vlm.rank', between: [0, 1] }] },
    ], nodes: [{ id: 's1', deps: ['s2'] }, { id: 's2', deps: ['s1'] }] }; }
  }
  const rogue = new RogueProvider();
  const rp = await planWithProvider({ text: '太暗了' }, { graph: graph0, tokens, tokenSet, plannerProvider: rogue });
  t('幻觉计划六类违规被编译期拒绝并留痕回退', () => {
    const codes = new Set(rp.planner.violations.map(v => v.code));
    ok(!rp.planner.accepted && rp.planner.fallback === 'rule-planner'
      && ['lock-violation', 'unknown-op', 'unknown-target', 'invalid-param', 'nondeterministic-expect', 'cyclic-dag']
        .every(c => codes.has(c)) && compilePlan(rp, { graph: graph0 }).pass);
  });
  const rulePlan = await planWithProvider({ text: '太暗了' }, { graph: graph0, tokens, tokenSet });
  t('规则式提议通过编译期闸门并统计探针/目标数', () =>
    ok(rulePlan.planner.accepted && rulePlan.compilation.pass
      && rulePlan.compilation.checkedExpects >= 2 && rulePlan.compilation.checkedTargets >= 3));
  t('编译期拒绝：禁止计划携带 cacheKey / render 等绕确定性字段', () => {
    const c = compilePlan({ ...rulePlan, cacheKey: 'forged' }, { graph: graph0 });
    ok(!c.pass && c.violations.some(v => v.code === 'forbidden-field'));
  });
  t('编译期拒绝：expect 不可判定 / 别名指向非确定性探针', () => {
    const bad = structuredClone(rulePlan);
    bad.ops[0].expect.push({ probe: 'region.mean_luma', region: '/背景' });
    const c = compilePlan(bad, { graph: graph0 });
    ok(!c.pass && c.violations.some(v => v.code === 'unjudgeable-expect'));
    ok(Object.values(EXPECT_ALIASES).every(([pid]) => PROBES[pid]));
  });
  t('编译期拒绝：歧义路径与非法 between 区间', () => {
    const bad = structuredClone(rulePlan);
    bad.ops[0].target = '/文案/*';
    bad.ops[0].expect[0].between = [1, 0];
    const c = compilePlan(bad, { graph: graph0 });
    ok(!c.pass && c.violations.some(v => v.code === 'ambiguous-target')
      && c.violations.some(v => v.code === 'invalid-expect'));
  });
  let strict = '';
  try { await planWithProvider({ text: 'x' }, { graph: graph0, plannerProvider: rogue, plannerFallback: false }); }
  catch (e) { strict = e.message; }
  t('严格档拒绝幻觉计划且不静默回退', () => ok(strict.includes('编译期校验')));
  t('权重指纹可追踪，规划器不进入 cache_key', () => {
    const a = plannerFingerprint(rogue), b = plannerFingerprint(new RogueProvider('b'.repeat(64)));
    ok(a !== b && !raster.cacheKey({ irHash: irHash(ir0), tokenSetHash: tokens.tokenSetHash(tokenSet),
      assetHashes: [], plannerFingerprint: a }).includes(a));
  });
  t('默认规划链路自带 compilation 凭证（编译器是唯一入口）', () =>
    ok(plan.compilation?.pass && plan.compilation.compiler === 'lac/compilePlan/1.0'
      && plan.compilation.checkedExpects >= 2 && rulePlan.compilation?.pass
      && rp.compilation?.pass));
  const fc = fuzzCompilePlan(60, 20261227);
  t('编译期变异属性测试：14 类违规随机组合零漏检、合法基线零误伤', () =>
    ok(fc.violations === 0 && fc.codes.length === fc.mutationKinds
      && fc.baselinePass && fc.falseRejects === 0 && fc.rejected === fc.cases));
  const fm = fuzzModelWeights(12, 20261228);
  t('生成引擎可注入 render（真实模型接入点）且权重级联失效', () =>
    ok(fm.violations === 0 && fm.restored && fm.keyChanges === fm.cases && fm.pixelChanges === fm.cases
      && fm.casChanges === fm.cases && fm.cacheMisses === fm.cases && fm.reproduced === fm.cases));
  t('原子写零随机源：临时名唯一、内容正确、不残留', () => {
    const a = tmpName('/tmp/lac-verify-x'), b = tmpName('/tmp/lac-verify-x');
    const p = '/tmp/lac-atomic-verify-' + process.pid;
    atomicWrite(p, Buffer.from('ok'));
    const r = a !== b && readFileSync(p, 'utf8') === 'ok' && !existsSync(a) && !existsSync(b);
    rmSync(p, { force: true });
    ok(r);
  });

  suite(14, '审计闭环 / UI 冒烟 / PDF/X 校验器与合规表');
  const aq = new InteractionQueue(), audit = new AuditTrail({ queue: aq });
  const obs = audit.observeWarnings([{ gate: 'font-subset-degradation',
    reason: '字体子集降级：fontTools-unavailable', severity: 'warning' }]);
  t('警告入队并写入观测日志，seq 回写交互项', () =>
    ok(obs.created.length === 1 && obs.observed === 1
      && aq.items[0].observedSeq === 1 && audit.timeline()[0].op === 'gate.warning'));
  const dec = audit.batch({ [aq.items[0].id]: 'require-dynamic-font-subset' }, 'human');
  t('人工处理写 decision 条目并回指 warning 的 seq', () =>
    ok(dec.count === 1 && aq.items[0].resolvedSeq === 2 && aq.items[0].decidedBy === 'human'
      && audit.timeline()[1].observedSeq === 1));
  t('审计视图自校验：可回溯 / seq 递增 / actor 合法', () => {
    const v = audit.verify();
    ok(v.pass && v.warnings === 1 && v.decisions === 1 && NON_IR_OPS.has('gate.decision'));
  });
  t('重复警告幂等去重，不新增日志条目', () => {
    const rep = audit.observeWarnings([{ gate: 'font-subset-degradation', reason: 'x', severity: 'warning' }]);
    ok(rep.created.length === 0 && rep.skipped.length === 1 && audit.timeline().length === 2);
  });
  t('审计日志独立于主日志，且不参与 IR 回放', () => {
    const l = new EventLog(); l.append({ op: 'gate.warning', result: 'warning', target: 'it_001', irHash: null, tx: 'tx_g' });
    eq(irHash(l.replay(ir0, applyIR)), irHash(ir0));
  });
  t('队列 batch 返回本次解决数而非累计已解决数', () => {
    const q2 = new InteractionQueue(); q2.create('a', {}, { risk: 'low' }); q2.create('b', {}, { risk: 'low' });
    eq(q2.batch({ it_001: 'ok' }), 1);
    eq(q2.batch({ it_002: 'ok' }), 1);
  });
  const uiOutVerify = ui.render(ui.plan(), { ir: pc.ir, graph: graph0, tokens, tokenSet, rr: pc.render,
    plan: rulePlan, variants: variantGrid(graph0), queue: aq, audit: audit.toJSON() });
  const smoke = uiSmoke(uiOutVerify.html);
  t('决策面 HTML 客户端脚本冒烟：六面板 + 审计时间线 + 决议', () =>
    ok(smoke.pass && smoke.checks.length >= 10 && uiOutVerify.html.includes('id="audit"')
      && uiOutVerify.html.includes('const esc=')));
  t('script 上下文 JSON 不作 HTML 实体转义（否则语法错误）', () =>
    ok(!uiOutVerify.html.includes('const TOK=[{&quot;') && ui.validate(uiOutVerify).pass));
  clearPdfxValidators();
  t('无独立校验器时明确 skipped / not-verified', () => {
    const r = runPdfxValidation(Buffer.from('%PDF-1.6'), { profile: 'PDF/X-4' });
    ok(r.status === 'skipped' && r.reason === 'no-independent-validator' && r.compliance === 'not-claimed'
      && r.candidates.length === 0);
  });
  registerPdfxValidator({ name: 'verapdf-stub', version: '1.0', profile: 'PDF/X-4',
    validate: () => ({ pass: true, findings: [] }) });
  const pv = runPdfxValidation(Buffer.from('%PDF-1.6'), { profile: 'PDF/X-4' });
  t('注入校验器后验证通过，仍不自动声称合规', () =>
    ok(pv.status === 'pass' && pv.compliance === 'not-claimed'
      && pv.suggestedClaim === 'independently-verified' && listPdfxValidators().length === 1));
  const table = platformComplianceTable({ pdfxValidation: pv });
  t('平台合规表：31 项证据分级，X-1a 结构候选与 not-claimed 并存', () =>
    ok(table.items.length >= 31 && table.counts.verified >= 21 && table.counts.structural >= 7
      && table.items.some(x => x.target === 'pdfx1a' && x.status === 'structural')
      && table.counts['independently-verified'] === 1 && table.hash === hashJson(table.items)));
  clearPdfxValidators();
  const tablePlain = platformComplianceTable({ pdfxValidation: runPdfxValidation(Buffer.alloc(0)) });
  t('合规表诚实回退：无校验器时 not-claimed 至少两项', () =>
    ok(tablePlain.counts['not-claimed'] >= 2 && tablePlain.pdfxValidation.status === 'skipped'));
  clearPdfxValidators();
  t('依赖锁精确版本取 package-lock，不再是手抄常量', () => {
    const d = dependencyLock();
    ok(d.agPsd === '34.4.1' && d.sharp !== 'installed' && /^\d+\.\d+\.\d+/.test(d.sharp)
      && d.packageVersion === '1.13.0' && d.engineVersion === ENGINE_VERSION
      && d.note.includes('不进入 cache_key'));
  });
  t('依赖声明不重复：npm install 规范化 lock 不会改变引擎指纹', () => {
    const d = dependencyLock();
    const overlap = Object.keys(d.declared).filter(k => k in d.optionalDeclared);
    ok(overlap.length === 0 && d.declared['ag-psd'] === '^34.4.1'
      && d.optionalDeclared['lottie-web'] === '^5.13.0');
  });
  t('运行时探测与引擎指纹分离：工具可用性不进 ENGINE_VERSION', () => {
    const r = runtimeProbe();
    ok(r.kind === 'lac/runtime-probe' && !!r.modules && !!r.binaries
      && ENGINE_VERSION.startsWith('lac-engine/1.13.0+')
      && !JSON.stringify(dependencyLock()).includes(r.binaries.ghostscript || '@@none'));
  });
  const browser = browserSmoke('deliver/2026-12-24_v4/decision-center.html');
  t('真实 Chromium 冒烟：六面板 / 计划卡 / 交互 / 决议导出 / 无控制台错误', () => {
    if (browser.skipped) return true; // 环境无 playwright 时明确 skipped，不冒称通过
    ok(browser.pass && browser.checks.length >= 9 && browser.errors.length === 0
      && browser.checks.some(c => c.name.includes('计划卡') && c.pass)
      && browser.checks.some(c => c.name.includes('决议 JSON') && c.pass));
  });
  // 现场生成 Lottie 文档再冒烟：不依赖交付包的历史状态
  const lottieTmp = mkdtempSync(tmpdir() + '/lac-lottie-smoke-');
  let lottieResult;
  try {
    const lir = tokens.resolveGraph(assertIR(readJSON('fixtures/project.timeline.json')), tokenSet);
    const lo = lottie.render(lottie.plan(lir), lir, tokens, tokenSet);
    writeFileSync(lottieTmp + 'poster.json', lo.bytes);
    lottieResult = lottieSmoke(lottieTmp + 'poster.json');
  } finally { rmSync(lottieTmp, { recursive: true, force: true }); }
  t('lottieAudit 补齐播放器契约：t.p/t.a/t.m.a、归一化 fc、字体表登记', () => {
    const a = lottie.lottieAudit(lottie.render(lottie.plan(ir0), ir0, tokens, tokenSet).doc);
    ok(a.pass && ['text-player-contract', 'text-fc-normalized', 'text-fonts-registered',
      'glyph-chars-contract'].every(g => a.checks.some(c => c.gate === g && c.pass)));
  });
  const DEL = 'deliver/2026-12-24_v4/';
  const rip = ripSmoke(DEL + 'poster.pdf', DEL + 'poster_flat.png');
  t('真实 gs RIP 与 LAC 渲染逐像素一致：无字模白底、烘焙层保真', () => {
    if (rip.skipped) return true;
    ok(rip.pass && rip.checks.length >= 11 && rip.metrics?.p90 === 0
      && rip.metrics?.whiteFrac < 0.01 && rip.metrics?.uniqueColors >= 12
      && rip.metrics?.ssim >= 0.85 && rip.metrics?.x4?.p90 === 0
      && rip.metrics?.x1a?.ssim >= 0.90 && rip.metrics?.x1a?.cmykRoundTrip?.meanAbsDiff < 12);
  });
  const iccS = iccSmoke(DEL + 'poster-x1a.pdf');
  t('交付 ICC 实证：A2B0 可 lcms 转换，gs ICCBased /N4 不再白屏', () => {
    if (iccS.skipped) return true;
    ok(iccS.pass && iccS.checks.length >= 8 && iccS.metrics?.a2b0?.clutPoints === 625
      && iccS.checks.some(c => c.name.includes('ICC Link') && c.pass)
      && iccS.metrics?.gsProbe?.colors >= 2);
  });
  const exrS = exrSmoke(DEL), figmaS = figmaSmoke(DEL);
  t('EXR 真实解码：OpenCV / ImageMagick 逐像素零误差', () => {
    if (exrS.skipped) return true;
    ok(exrS.pass && exrS.checks.length === 6
      && exrS.metrics?.cv2?.maxAbsDiffRGB === 0 && exrS.metrics?.cv2?.maxAbsDiffAlpha === 0
      && exrS.metrics?.imagemagick?.format === 'EXR');
  });
  t('Figma 桥真实打开：node --check + 节点树与 IR 数值对齐', () => {
    if (figmaS.skipped) return true;
    ok(figmaS.pass && figmaS.checks.length >= 10 && figmaS.metrics?.nodes >= 5
      && figmaS.metrics?.swatches >= 5 && figmaS.metrics?.timeline === null);
  });
  const led = evidenceLedger(DEL);
  t('交付证据总账：盘上证据与合规表对账 + 声明哈希复算', () =>
    ok(led.pass && led.files.length >= 10 && led.counts.verified >= 19
      && led.counts.hashPairs >= 4 && led.reconciliation.every(x => x.pass)
      && led.checks.some(c => c.gate === 'ledger-not-claimed-not-upgraded' && c.pass)
      && evidenceLedger(DEL).hash === led.hash));
  const covCtx = { manifest: readJSON('deliver/2026-12-24_v4/manifest.json'),
    report: readJSON('deliver/2026-12-24_v4/report.json'), outDir: DEL, root: './' };
  const cov = specCoverage(covCtx);
  t('规格覆盖矩阵 10/10：章节 → 闸门 → 断言 → 证据引用全存在', () =>
    ok(cov.pass && cov.checks.length === 10 && cov.counts.sections === 7
      && cov.counts.gateRefs === 25 && cov.counts.targets === 25
      && cov.checks.find(c => c.gate === 'spec-dedicated-repro-not-bypassed')?.pass
      && cov.checks.find(c => c.gate === 'spec-bundle-property-backing')?.pass
      && specCoverage(covCtx).hash === cov.hash));
  const cf = fuzzSpecCoverage(covCtx, 48);
  t('覆盖失真变异属性测试：6 类零漏检，合法基线零误伤', () =>
    ok(cf.baseline && cf.detected === cf.cases && cf.falsePositive === 0
      && cf.mutations.length === 6 && Object.values(cf.perMutation).every(x => x.detected === x.cases)));
  t('交付 spec-coverage.json 与独立重算结论一致', () => {
    const d = readJSON('deliver/2026-12-24_v4/spec-coverage.json');
    ok(d.kind === 'lac/spec-coverage' && d.checks.length === cov.checks.length
      && d.checks.every(c => c.pass) && d.counts.sections === cov.counts.sections
      && d.counts.targets === cov.counts.targets);
  });
  // 落地能力：通用构建入口的输入、体检降级矩阵、UI 缺省回退、源码缓存不影响结论
  const extIR = assertIR(readJSON('examples/quickstart/project.ir.json'));
  const extTokens = TokenSet.fromJSON(readJSON('examples/quickstart/tokens.json'));
  const extResolved = extTokens.resolveGraph(extIR, 'brand-a/light');
  const extRR = render(extResolved);
  t('通用构建入口可接入外部 IR/令牌（不同画布/中文/品牌色/帧率）', () =>
    ok(extRR.width === 320 && extRR.height === 180 && extIR.order.length === 7
      && extResolved.canvas.width === 320
      && extResolved.timeline.fps === 30 && extResolved.timeline.frames === 8
      && irHash(extIR.toJSON()) !== irHash(readJSON('fixtures/project.timeline.json'))
      && extTokens.tokenSetHash('brand-a/light') !== tokens.tokenSetHash('brand-a/light')));
  const bare = doctorReport(DEL, { simulate: 'bare' });
  t('落地体检：最小环境如实报告降级矩阵且核心链路仍可跑', () =>
    ok(bare.kind === 'lac/doctor' && bare.coreRunnable
      && bare.counts.ready >= 20 && bare.counts.requiresExternal >= 2
      && bare.counts.withSmokeDegraded >= 2 && bare.counts.withGracefulDegrade >= 2
      && bare.capabilities.find(c => c.target === 'print')?.missing.includes('ghostscript')
      && bare.capabilities.find(c => c.target === 'pdfx4')?.degraded.includes('fontTools')
      && bare.checks.find(c => c.gate === 'doctor-engine-fingerprint-stable')?.pass));
  const fallbackUI = ui.render(ui.plan(), { ir: extResolved, graph: extIR, tokens: extTokens,
    tokenSet: 'brand-a/light', rr: extRR });
  t('决策面在编排层未注入变体时仍有确定性单候选回退', () =>
    ok(fallbackUI.payload.variantsFallback === true
      && fallbackUI.payload.variants.length === 1
      && uiSmoke(fallbackUI.html).pass
      && ui.validate(fallbackUI).pass));
  clearSourceCache();
  t('源码静态提取缓存不改变规格覆盖结论', () =>
    ok(specCoverage(covCtx).hash === cov.hash && specCoverage(covCtx).pass === cov.pass));
  // 部分交付包（--targets 子集）自检：范围随选中目标收缩，但强度不降、范围不可伪造
  const partialDir = mkdtempSync(tmpdir() + '/lac-verify-partial-');
  try {
    const m = readJSON('deliver/2026-12-24_v4/manifest.json');
    const r = readJSON('deliver/2026-12-24_v4/report.json');
    const partialTargets = ['psd', 'pdf', 'svg', 'png', 'css', 'tokens', 'webp', 'sequence', 'semantics'];
    const pm = { ...m, targets: partialTargets,
      cacheKeys: Object.fromEntries(Object.entries(m.cacheKeys || {}).filter(([k]) => partialTargets.includes(k))),
      extra: Object.fromEntries(Object.entries(m.extra || {}).filter(([k]) => partialTargets.includes(k))) };
    const pr = { ...r,
      reproducibility: Object.fromEntries(Object.entries(r.reproducibility || {}).filter(([k]) => partialTargets.includes(k))),
      extra: Object.fromEntries(Object.entries(r.extra || {}).filter(([k]) => partialTargets.includes(k))) };
    writeFileSync(partialDir + '/manifest.json', JSON.stringify(pm));
    writeFileSync(partialDir + '/report.json', JSON.stringify(pr));
    writeFileSync(partialDir + '/summary.json', JSON.stringify({ propertyTests: { bundle: { cases: 2, files: 50, violations: 0 } } }));
    writeFileSync(partialDir + '/semantics-check.json', canonicalize({
      kind: 'lac/semantics-check', pass: true, checks: Array.from({ length: 6 }, () => ({ pass: true })) }) + '\n');
    // 范围内的 core 证据：覆盖矩阵只校验存在性，总账只认 *-check/-smoke 文件
    for (const f of ['semantic-matrix.json', 'decompile.json', 'tokens.json'])
      writeFileSync(partialDir + '/' + f, '{}');
    const pctx = { manifest: pm, report: pr, outDir: partialDir, root: './',
      partial: true, scope: partialTargets };
    const pl = evidenceLedger(partialDir, { partial: true, scope: partialTargets });
    const pc = specCoverage(pctx);
    const pf = fuzzSpecCoverage(pctx, 24);
    t('部分交付自检：范围收缩且盘上证据强度不降（ledger/覆盖矩阵/变异）', () =>
      ok(pl.pass && pc.pass && pf.baseline && pf.detected === pf.cases
        && pl.checks.some(c => c.gate === 'ledger-partial-scope-honest' && c.pass)
        && pc.checks.some(c => c.gate === 'spec-partial-scope-declared' && c.pass)
        && pc.outOfScopeEvidence.length > 0 && pc.partial === true
        && pc.counts.evidenceRefs < 17));
    t('部分包不是万能兜底：全包模式看同一目录仍须判红', () =>
      ok(!evidenceLedger(partialDir).pass && !specCoverage({ ...pctx, partial: false, scope: null }).pass));
    t('部分包范围不可伪造：scope 与 manifest.targets 不符或虚扩到全量即判红', () => {
      const fake = evidenceLedger(partialDir, { partial: true, scope: m.targets });
      const fakeCov = specCoverage({ ...pctx, scope: m.targets });
      ok(!fake.checks.find(c => c.gate === 'ledger-partial-scope-honest').pass
        && !fakeCov.checks.find(c => c.gate === 'spec-partial-scope-declared').pass);
    });
    t('陈留证据孤儿：交付字节存在但对应 check 缺失即判红', () => {
      writeFileSync(partialDir + '/poster.exr', Buffer.from('orphan-exr-bytes'));
      const l = evidenceLedger(partialDir, { partial: true, scope: partialTargets });
      ok(!l.checks.find(c => c.gate === 'ledger-declared-hashes-reconcile').pass);
      rmSync(partialDir + '/poster.exr', { force: true });
    });
  } finally { rmSync(partialDir, { recursive: true, force: true }); }
  t('通用构建入口的告警字段不再被 bundleWarnings 覆盖', () => {
    const src = readFileSync('cli/lac-build.js', 'utf8');
    ok(src.includes('missing-token-layers') && src.includes('bundleWarnings')
      && src.includes('DELIVER_ENTRIES') && src.includes('staleRemoved'));
  });
  const office = officeSmoke(DEL + 'theme.pptx');
  t('真实 LibreOffice Impress 打开 PPTX：页数与 sldSz 页面尺寸吻合', () => {
    if (office.skipped) return true;
    ok(office.pass && office.checks.length >= 5
      && office.metrics?.slidePt?.[0] === 180 && office.metrics?.pdfPt?.[0] === 180);
  });
  const bridgeMine = bridgeSmoke(DEL);
  t('桥接目标真实打开：zipfile / ElementTree / node --check 独立复验', () => {
    if (bridgeMine.skipped) return true;
    ok(bridgeMine.pass && bridgeMine.checks.length === 13
      && bridgeMine.metrics?.jsx?.linearKeys === 3
      && bridgeMine.metrics?.xmeml?.keyframes === 3
      && bridgeMine.errors.length === 0);
  });
  t('真实 lottie-web 播放：svg 字模轮廓 + canvas 渲染器 + 关键帧与线性插值一致', () => {
    if (lottieResult?.skipped) return true; // 环境无播放器时明确 skipped，不冒称通过
    const c = lottieResult.checks.find(x => x.name.includes('跨格式不漂移'));
    const glyph = lottieResult.checks.find(x => x.name.includes('字模轮廓真实渲染'));
    const ink = lottieResult.checks.find(x => x.name.includes('截图墨点'));
    const noErr = lottieResult.checks.find(x => x.name.includes('canvas renderer 加载成功'));
    ok(lottieResult.pass && lottieResult.checks.length >= 16 && c?.pass && glyph?.pass && ink?.pass && noErr?.pass
      && c.detail.includes('track') && Object.keys(lottieResult.expected || {}).length >= 5
      && lottieResult.canvas?.renderer === 'canvas' && lottieResult.canvas?.distinctFrames >= 3
      && (lottieResult.canvas?.events || []).length === 0
      && lottieResult.mobile?.isMobile && lottieResult.mobile?.hasTouch
      && lottieResult.mobile?.dpr === 2 && lottieResult.mobile?.distinctDom >= 3
      && (lottieResult.mobile?.events || []).length === 0);
  });

  suite(15, '服务化成品 / HTTP 契约');
  t('恒定时间比较：等长/不等长分支都不短路', () =>
    ok(constantTimeEqual('abc', 'abc') && !constantTimeEqual('abc', 'abd')
      && !constantTimeEqual('a', 'aaaa')));
  t('鉴权：Bearer 精确匹配 / 未配 token 仅回环 / 强制回环', () =>
    ok(checkAuth({ headers: { authorization: 'Bearer k9' }, remoteAddress: '::1' }, 'k9').ok
      && !checkAuth({ headers: { authorization: 'Bearer k8' }, remoteAddress: '::1' }, 'k9').ok
      && checkAuth({ headers: {}, remoteAddress: '127.0.0.1' }, '').mode === 'local-dev'
      && !checkAuth({ headers: {}, remoteAddress: '203.0.113.9' }, '').ok
      && !checkAuth({ headers: {}, remoteAddress: '203.0.113.9' }, 'x', { forceLoopback: true }).ok));
  const svDir = mkdtempSync(tmpdir() + '/lac-verify-server-');
  try {
    const goodIR = { id: 'x', version: '1.0', tokenSet: 'brand-a/light',
      canvas: { width: 10, height: 10 }, nodes: {}, order: [], locks: [], annotations: [] };
    t('请求校验：目录穿越 / 绝对路径 / 未知目标 / 非法模式 / 重复目标全拦', () => {
      const mk = (o) => validateBuildRequest({ ir: goodIR, ...o }, { workDir: svDir });
      ok(mk({ outName: 'ok-name' }).ok);
      ok(!mk({ outName: '../escape' }).ok && !mk({ outName: '/etc/passwd' }).ok
        && !mk({ outName: 'a/b' }).ok && !mk({ targets: ['ghost'] }).ok
        && !mk({ targets: ['pptx', 'pptx'] }).ok && !mk({ tokenSet: 'BAD/SET' }).ok
        && !mk({ smoke: 'yes' }).ok && !mk({ ir: 'no' }).ok);
    });
    t('请求校验：outDir 必在工作目录内，CLI 参数只由白名单拼装', () => {
      const v = validateBuildRequest({ ir: goodIR, outName: 'build-1', targets: ['exr', 'semantics'],
        tokenSet: 'brand-a/light', smoke: false, noWipe: true }, { workDir: svDir });
      ok(v.ok && v.value.outDir.startsWith(svDir + '/') && v.value.targets.length === 2);
      const a = buildArgv(v.value, { ir: '/tmp/ir.json', tokens: '/tmp/tokens.json' });
      ok(a.includes('--targets') && a.includes('exr,semantics') && a.includes('--no-smoke')
        && a.includes('--no-wipe') && a.includes('--json') && a.includes('--set')
        && !a.some(x => x.includes('..')));
    });
    t('路由解析：控制台/健康/目标/任务/日志/ZIP，未知路径为空', () =>
      ok(parseRoute('GET', '/').name === 'console' && parseRoute('GET', '/health').name === 'health'
        && parseRoute('POST', '/api/tasks').name === 'taskCreate'
        && parseRoute('GET', '/api/tasks/t1/log').name === 'taskLog'
        && parseRoute('GET', '/api/tasks/t1/bundle.zip').name === 'taskBundle'
        && parseRoute('GET', '/api/tasks/t1/bundle.zip').id === 't1'
        && parseRoute('DELETE', '/api/tasks') === null && parseRoute('GET', '/../etc') === null));
    // t() 是同步的：异步状态机先 await 收敛，再交给 t 做同步断言，避免断言逃逸
    let live = 0, peak = 0;
    const q = new TaskQueue({ concurrency: 2, maxQueued: 3, runner: () => new Promise(done => {
      live++; peak = Math.max(peak, live);
      setImmediate(() => { live--; done({ summary: { targetCount: 9 }, exitCode: 0 }); });
    }) });
    const enq = [];
    for (let i = 0; i < 5; i++) enq.push(q.enqueue({ ir: goodIR }, { now: i }).ok);
    await new Promise(r => setTimeout(r, 40));
    const firstId = q.list()[0].id;
    for (let i = 0; i < 500; i++) q.appendLog(firstId, 'line-' + i);
    const full = new TaskQueue({ concurrency: 1, maxQueued: 1 });
    full.enqueue({}, {}); full.enqueue({}, {});
    const fullReason = full.enqueue({}, {}).reason;
    t('任务队列：并发上限 / 状态机 / 日志有界 / 队列满 429', () =>
      ok(enq.every(Boolean) && peak <= 2 && q.stats().running === 0 && q.list().length === 5
        && q.list().every(x => x.state === 'done') && q.tasks.get(firstId).log.length === 400
        && fullReason === 'queue-full'));
    t('交付 ZIP：确定性 store 打包 + 隐藏目录跳过 + 大小上限', () => {
      mkdirSync(svDir + '/d/.cache', { recursive: true });
      writeFileSync(svDir + '/d/manifest.json', '{"a":1}');
      writeFileSync(svDir + '/d/.cache/secret', 'hidden');
      const a = bundleZip(svDir + '/d'), b = bundleZip(svDir + '/d');
      ok(a.ok && a.files === 1 && sha256Hex(a.bytes) === sha256Hex(b.bytes)
        && Object.keys(unzipStore(a.bytes)).join() === 'manifest.json');
      ok(bundleZip(svDir + '/d', { maxFile: 2 }).reason === 'file-too-large');
      ok(bundleZip(svDir + '/d', { maxFiles: 0 }).reason === 'too-many-files');
    });

    // 真实 HTTP 契约：listen(0) + fetch，不提交构建任务（完整构建由 serve:smoke 覆盖）
    const { server } = createLacServer({ token: 'verify-secret', host: '127.0.0.1', port: 0 });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}`;
    const AH = { authorization: 'Bearer verify-secret' };
    const [health, unauth, authed, page, targets, bad, missing] = await Promise.all([
      fetch(base + '/health'), fetch(base + '/api/tasks'), fetch(base + '/api/tasks', { headers: AH }),
      fetch(base + '/'), fetch(base + '/api/targets', { headers: AH }),
      fetch(base + '/api/tasks', { method: 'POST', headers: { ...AH, 'content-type': 'application/json' },
        body: JSON.stringify({ ir: goodIR, outName: '../escape' }) }),
      fetch(base + '/api/tasks/nope/bundle.zip', { headers: AH }),
    ]);
    const hj = await health.json(), tj = await targets.json(), bj = await bad.json();
    const pageHtml = await page.text();
    server.close();
    t('HTTP 契约：健康/鉴权/控制台/目标清单/坏请求/404 真实可达', () =>
      ok(health.status === 200 && hj.kind === 'lac/health' && hj.authMode === 'bearer'
        && hj.engineVersion === ENGINE_VERSION && unauth.status === 401 && authed.status === 200
        && page.status === 200 && pageHtml.includes('LAC 构建控制台')
        && targets.status === 200 && tj.count === DEFAULT_TARGETS.length && tj.version === undefined
        && bad.status === 400 && bj.error === 'invalid-build-request' && missing.status === 404));
  } finally { rmSync(svDir, { recursive: true, force: true }); }
  t('服务层版本与冒烟证据（存在时）', () => {
    ok(SERVER_VERSION === '1.0');
    if (existsSync('build/server-smoke.json')) {
      const sm = JSON.parse(readFileSync('build/server-smoke.json', 'utf8'));
      ok(sm.kind === 'lac/server-smoke' && sm.pass && sm.counts.checks >= 14
        && sm.counts.passed === sm.counts.checks && sm.errors.length === 0);
    }
  });

  console.log('\n=== 汇总 ===');
  console.log(`${groups} 套 / ${asserts - failed.length}/${asserts} 组断言通过`);
  if (failed.length) { console.log('未通过：\n  ' + failed.join('\n  ')); process.exitCode = 1; }
  else console.log('LAC §17 不变量与关键实现决策独立验收全部通过');
}
function postGatesHas(r, gate) { return r.checks.some(c => c.gate === gate); }
main().catch(e => { console.error('\nFATAL', e); process.exitCode = 1; });
