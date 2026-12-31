import { existsSync, readFileSync } from 'node:fs';
import { atomicWrite } from '../../core/atomic.js';
import { canonicalize, irHash, sha256Hex, hashJson } from '../../core/ir/index.js';
import { ENGINE_VERSION, dependencyLock, runtimeProbe } from '../../core/version.js';
import { encodePNG } from '../../core/render/png.js';
import { render as renderIR } from '../../core/render/index.js';
import { planTimeGates, postRenderGates, irLinter } from '../../gates/index.js';
import { renderSequence, sequenceKey } from '../../core/timeline/index.js';
import * as raster from '../raster/index.js';
import * as webp from '../raster/webp.js';
import * as svg from '../svg/index.js';
import * as pdf from '../pdf/index.js';
import * as psd from '../psd/index.js';
import * as css from '../css/index.js';
import * as tokensAdapter from '../tokens/index.js';
import * as pptx from '../pptx/index.js';
import * as lottie from '../lottie/index.js';
import * as sketch from '../sketch/index.js';
import * as exr from '../exr/index.js';
import * as figma from '../figma/index.js';
import * as bridge from '../bridge/index.js';
import * as ui from '../ui/index.js';
import * as print from '../print/index.js';
import { externalValidation } from '../../core/validation/external.js';
import { ProbeRunner } from '../../core/probes/index.js';
import { collectGenerators, GeneratorCAS } from '../../core/generator/index.js';
import { renderX4, pdfx4Linter, X4_VERSION, cacheKey as x4CacheKey } from '../pdf/x4.js';
import { renderX1a, pdfx1aLinter, X1A_VERSION, x1aCacheKey } from '../pdf/x1a.js';
import { cjkBitmap } from '../pdf/index.js';
import { dynamicFontSubset, collectTextChars, fontToolsAvailable, normalizeCharset } from '../pdf/subset.js';
import { FONT_SUBSET } from '../../core/render/font-subset.js';
import { AuditTrail } from '../../orchestrate/checkpoints/audit.js';
import { semanticConservationMatrix, declareTimelineStance, annotateBakes } from '../../core/semantics/matrix.js';
import { runPdfxValidation, platformComplianceTable } from '../print/validator.js';
import { uiSmoke } from '../../tools/ui-smoke.js';
import { browserSmoke } from '../../tools/browser-smoke.js';
import { lottieSmoke } from '../../tools/lottie-smoke.js';
import { ripSmoke } from '../../tools/rip-smoke.js';
import { officeSmoke } from '../../tools/office-smoke.js';
import { bridgeSmoke } from '../../tools/bridge-smoke.js';
import { iccSmoke } from '../../tools/icc-smoke.js';
import { exrSmoke } from '../../tools/exr-smoke.js';
import { figmaSmoke } from '../../tools/figma-smoke.js';

/** 原子写：多进程并发导出到同一 outDir 时，读者不会读到半截文件（rename 覆盖是原子的） */
const write = (dir, name, bytes) => {
  const p = dir + name;
  return atomicWrite(p, bytes);
};
const toBuf = (v) => typeof v === 'string' ? Buffer.from(v, 'utf8') : Buffer.from(v);

/** §12.5 导出包 + §12.4 确定性 + P3 一稿四出 + P4 缓存 */
export async function exportBundle(ctx) {
  const { graph, tokens, tokenSet, outDir, cache, assetHashes = [], log = null, taste = null } = ctx;
  const ir = graph.toJSON();
  const resolved = tokens.resolveGraph(graph, tokenSet);
  const rr = renderIR(resolved);
  const ih = irHash(ir), tsh = tokens.tokenSetHash(tokenSet);
  // A9：生成节点的模型指纹作为内容寻址资产哈希进入 cache_key——引擎实现/权重/seed 变了必须失效
  const generators = collectGenerators(resolved);
  const generatorHashes = generators.map(g => g.modelHash);
  const common = { irHash: ih, tokenSetHash: tsh, assetHashes: [...assetHashes, ...generatorHashes] };

  // ① 导出计划先于渲染
  const plans = {
    png: raster.plan(resolved, rr), svg: svg.plan(resolved), pdf: pdf.plan(resolved),
    psd: psd.plan(resolved), css: css.plan(), tokens: tokensAdapter.plan(resolved),
    sketch: sketch.plan(resolved), bridge: bridge.plan(resolved),
    exr: exr.plan(resolved), figma: figma.plan(resolved),
  };
  // 语义守恒立场：无 animation 能力的目标显式声明 timeline 不由其承载
  const capabilityOf = (k) => ({ png: raster.capabilities, svg: svg.capabilities, pdf: pdf.capabilities,
    psd: psd.capabilities, css: css.capabilities, tokens: tokensAdapter.capabilities,
    sketch: sketch.capabilities, bridge: bridge.capabilities, exr: exr.capabilities,
    figma: figma.capabilities })[k] || null;
  declareTimelineStance(plans, capabilityOf);
  // 导出必有报告（不变量 8）：烘焙的生成节点必须说清用的是哪个模型指纹
  annotateBakes(plans, generators);
  // ② plan-time 闸门（编译期错误，阻断导出）+ PSD 后端能力守卫
  const psdGuard = psd.capabilityGuard(resolved);
  const planGates = await planTimeGates({ tokens, tokenSet, graph, pctx: { ir: resolved, render: rr, graph, tokens, tokenSet },
    fg: ctx.fg, bg: ctx.bg });
  planGates.checks.push({ gate: 'psd-backend-capability', pass: psdGuard.pass, errors: psdGuard.errors,
    degraded: psdGuard.degraded.length, blocking: true });
  planGates.violations.push(...planGates.checks.filter(c => !c.pass));
  planGates.pass = planGates.violations.length === 0;
  if (!planGates.pass && !ctx.allowViolations) {
    return { ok: false, reason: 'plan-time-gate', gates: planGates, plans,
      message: '计划期闸门阻断导出：' + planGates.violations.map(v => v.gate).join(',') };
  }

  const assetResolver = ctx.assetResolver || (() => null);
  const keys = {
    png: raster.cacheKey({ ...common, engineVersion: ENGINE_VERSION }),
    svg: svg.cacheKey(common), pdf: pdf.cacheKey(common), psd: psd.cacheKey(common),
    sketch: sketch.cacheKey(common), bridge: bridge.cacheKey(common),
    exr: exr.cacheKey(common), figma: figma.cacheKey(common),
    semantics: hashJson({ irHash: ih, tokenSetHash: tsh, adapterVersion: 'semantics/1.0', engineVersion: ENGINE_VERSION }),
  };
  // 字体子集证据前置：供 post-render 闸门（§13）与 pdfx4 / pdfx1a 目标共用，只切一次
  const wantFontSubset = ['pdfx4', 'pdfx1a'].some(k => (ctx.extraTargets || []).includes(k));
  let fontEvidence = null;
  if (wantFontSubset) {
    const chars = collectTextChars(resolved);
    const ftAvailable = fontToolsAvailable();
    const subset = ctx.dynamicFontSubset === false ? { ok: false, mode: 'pool-fallback', reason: 'disabled' }
      : dynamicFontSubset(chars, { cacheDir: ctx.fontSubsetDir, available: ftAvailable });
    const charset = normalizeCharset(chars), charsetSize = [...charset].length;
    const mode = subset.ok ? 'dynamic' : 'pool';
    const covered = subset.ok ? subset.meta.charsCovered : FONT_SUBSET.charsCovered;
    fontEvidence = { subset, ftAvailable, charset, charsetSize,
      charsetHash: subset.ok ? subset.charsetHash : 'pool',
      fontSubsetHash: subset.ok ? subset.hash : FONT_SUBSET.hash,
      mode, covered, coverageRatio: charsetSize ? Math.min(covered / charsetSize, 1) : 1,
      fallbackReason: subset.ok ? null : (subset.reason || 'unknown') };
    const subsetKeyArgs = { ...common, charsetHash: fontEvidence.charsetHash,
      fontSubsetHash: fontEvidence.fontSubsetHash, engineVersion: ENGINE_VERSION };
    keys.pdfx4 = x4CacheKey(subsetKeyArgs);
    keys.pdfx1a = x1aCacheKey(subsetKeyArgs);
  }
  const results = {}, cacheTrace = [];
  const produce = (name, ext, fn) => {
    const r = cache.getOrProduce(keys[name], fn, ext);
    cacheTrace.push({ target: name, key: keys[name].slice(0, 12), hit: r.hit, fromCache: r.fromCache });
    return r;
  };

  // ③ 各目标渲染（命中缓存不重复计算）
  results.png = produce('png', 'png', () => encodePNG(rr.width, rr.height, rr.rgba));
  const svgOut = svg.render(plans.svg, resolved, rr, assetResolver);
  results.svg = produce('svg', 'svg', () => svgOut.bytes);
  const pdfOut = await pdf.render(plans.pdf, resolved, rr);
  results.pdf = produce('pdf', 'pdf', () => pdfOut.bytes);
  const psdOut = psd.renderPsd(plans.psd, resolved, rr, ih);
  results.psd = produce('psd', 'psd', () => psdOut.bytes);
  const tOut = tokensAdapter.render(plans.tokens, tokens, tokenSet, { colorMode: ctx.colorMode || 'hex' });
  const cOut = css.render(plans.css, tokens, tokenSet);

  // ④ 复现性：同输入再算一次，逐目标比较字节/归一化哈希
  const reproducibility = {};
  const r2 = await raster.render(plans.png, renderIR(tokens.resolveGraph(graph, tokenSet)));
  reproducibility.png = { pass: sha256Hex(toBuf(results.png.bytes)) === r2.hash };
  const svg2 = svg.render(plans.svg, resolved, rr, assetResolver);
  reproducibility.svg = { pass: sha256Hex(toBuf(results.svg.bytes)) === svg2.hash };
  const pdf2 = await pdf.render(plans.pdf, resolved, rr);
  reproducibility.pdf = { pass: sha256Hex(pdf.normalizedBytes(toBuf(results.pdf.bytes))) === sha256Hex(pdf.normalizedBytes(pdf2.bytes)),
    note: 'trailer /ID 归一化后比较' };
  const psd2 = psd.renderPsd(plans.psd, resolved, rr, ih);
  reproducibility.psd = { pass: sha256Hex(toBuf(results.psd.bytes)) === sha256Hex(psd2.bytes) };

  // ⑤ 反编译（P1 双向）
  const decompile = psd.decompile(toBuf(results.psd.bytes));
  const svgGate = await svg.validate({ ...svgOut, bytes: toBuf(results.svg.bytes) }, rr);
  const pdfGate = pdf.validate({ ...pdfOut, bytes: toBuf(results.pdf.bytes) });
  const psdGate = psd.validate({ ...psdOut, bytes: toBuf(results.psd.bytes) }, decompile);
  const cssGate = css.validate(cOut, tokens.namingLinter(tokenSet));
  const tokensGate = tokensAdapter.validate(tOut, tokens.linter(tokenSet, 'deliver'));
  const rasterGate = raster.validate({ ...results.png, bytes: toBuf(results.png.bytes) });
  const postGates = await postRenderGates(ctx.gateTarget || 'web',
    { pctx: { ir: resolved, render: rr, graph, tokens, tokenSet }, exportBytes: toBuf(results.png.bytes).length,
      fps: ir.timeline?.fps, minFontSize: ctx.minFontSize, fontSubsetEvidence: fontEvidence,
      requiredConstraints: ctx.requiredConstraints || [] });
  // §13：警告升级为阻断（决议要求禁止降级）时按编译期错误阻断，不再只写报告
  if (postGates.blockingViolations.length && !ctx.allowViolations) {
    return { ok: false, reason: 'post-render-gate', gates: { planTime: planGates, postRender: postGates }, plans,
      message: '渲染后闸门阻断导出：' + postGates.blockingViolations.map(v => v.gate).join(',') };
  }
  // §11.3 异步原则：警告入审批队列后 AI 继续，只有 high 风险阻塞。
  // 审计线索用独立内存 EventLog（不写 events.ndjson），把「何时被谁处理」回写到 observations.json。
  const audit = ctx.auditTrail || new AuditTrail({ queue: ctx.interactionQueue });
  const gateInteractions = audit.observeWarnings(postGates.warnings);

  // ⑥ 交付包
  write(outDir, 'poster_flat.png', results.png.bytes);
  write(outDir, 'poster.svg', results.svg.bytes);
  write(outDir, 'poster.pdf', results.pdf.bytes);
  write(outDir, 'poster.psd', results.psd.bytes);
  write(outDir, 'tokens.json', canonicalize(tOut.dtcg) + '\n');
  write(outDir, 'tokens.css', cOut.files['tokens.css']);
  write(outDir, 'tailwind.config.js', cOut.files['tailwind.config.js']);
  write(outDir, 'colors.xml', cOut.files['colors.xml']);
  write(outDir, 'LACColors.swift', cOut.files['LACColors.swift']);
  write(outDir, 'decompile.json', canonicalize(decompile) + '\n');
  const irDir = outDir + 'poster.ir/';
  const { nodes, order, locks, annotations, ...head } = ir;
  write(outDir, 'poster.ir/graph.json', canonicalize(head) + '\n');
  write(outDir, 'poster.ir/order.json', canonicalize(order) + '\n');
  write(outDir, 'poster.ir/locks.json', canonicalize(locks) + '\n');
  write(outDir, 'poster.ir/annotations.json', canonicalize(annotations) + '\n');
  for (const [id, n] of Object.entries(nodes)) write(outDir, `poster.ir/${id}.json`, canonicalize(n) + '\n');
  if (log) write(outDir, 'events.ndjson', log.entries.map(e => canonicalize(e)).join('\n') + '\n');

  // ⑦ 可选 WebP（§12.2 PNG/WebP/AVIF）与 timeline 序列帧（B4）
  const optional = { webp: null, avif: null, sequence: null };
  if (ctx.includeWebp) {
    const bytes = await webp.encodeWebP(rr);
    if (bytes) {
      const key = webp.cacheKey({ ...common, format: 'webp' });
      const r = cache.getOrProduce(key, () => bytes, 'webp');
      cacheTrace.push({ target: 'webp', key: key.slice(0, 12), hit: r.hit, fromCache: r.fromCache });
      write(outDir, 'poster.webp', bytes);
      optional.webp = { bytes: bytes.length, hash: sha256Hex(bytes), cacheKey: key,
        gate: webp.validate({ bytes, hash: sha256Hex(bytes) }) };
    }
  }
  if (ir.timeline) {
    const frames = renderSequence(resolved);
    const list = [];
    for (const f of frames) {
      const name = `frames/${String(f.frame).padStart(4, '0')}.png`;
      write(outDir, name, f.bytes);
      list.push({ frame: f.frame, file: name, hash: sha256Hex(f.bytes), irHash: f.irHash,
        cacheKey: sequenceKey(keys.png, f.frame) });
    }
    write(outDir, 'sequence.json', canonicalize({ fps: ir.timeline.fps, frames: list.length, loop: !!ir.timeline.loop, hash: hashJson(list) }) + '\n');
    optional.sequence = { fps: ir.timeline.fps, count: list.length, frames: list };
  }

  // ⑧ 扩展目标（P3/P4 广度）：PPTX 主题 / Lottie / 决策面 / TIFF / AVIF / ICO / 印刷校验
  const extras = new Set(ctx.extraTargets || []);
  const extra = {}, observationsExtra = {};
  if (extras.has('pptx')) {
    const o = pptx.render(pptx.plan(resolved), tokens, tokenSet, resolved);
    write(outDir, 'theme.pptx', o.bytes);
    extra.pptx = { hash: o.hash, colors: o.themeColors, gate: pptx.validate(o) };
  }
  if (extras.has('lottie')) {
    const o = lottie.render(lottie.plan(resolved), resolved, tokens, tokenSet);
    write(outDir, 'poster.json', o.bytes);
    extra.lottie = { hash: o.hash, frames: o.doc.op, fps: o.doc.fr, gate: lottie.validate(o) };
  }
  if (extras.has('ui')) {
    const o = ui.render(ctx.uiPlan || ui.plan(), { ir: resolved, graph, tokens, tokenSet, rr,
      plan: ctx.uiDagPlan || null, variants: ctx.uiVariants || null, queue: ctx.uiQueue || null,
      taste: ctx.uiTaste || null, log, dryRunReport: ctx.uiDryRun || null,
      audit: audit.toJSON(), renderVariant: ctx.renderVariant || null });
    write(outDir, 'decision-center.html', o.bytes);
    const smoke = uiSmoke(o.html);
    // 客户端脚本真实执行（最小 DOM mock），不再只靠字符串包含检查
    write(outDir, 'ui-smoke.json', canonicalize({ kind: 'lac/ui-smoke', version: '1.0',
      hash: o.hash, ...smoke }) + '\n');
    const uiGate = ui.validate(o);
    extra.ui = { hash: o.hash, surfaces: uiGate.checks[0].surfaces, gate: uiGate, smoke: { pass: smoke.pass,
      checks: smoke.checks.length, htmlBytes: smoke.htmlBytes, note: smoke.note },
      interactions: o.payload.queue.length };
  }
  if (extras.has('tiff')) {
    const bytes = await lottie.encodeTiff(rr);
    if (bytes) { write(outDir, 'poster.tiff', bytes); extra.tiff = { bytes: bytes.length, hash: sha256Hex(bytes) }; }
  }
  if (extras.has('avif')) {
    const bytes = await lottie.encodeAvif(rr);
    if (bytes) { write(outDir, 'poster.avif', bytes); extra.avif = { bytes: bytes.length, hash: sha256Hex(bytes) }; }
  }
  if (extras.has('ico')) {
    const bytes = lottie.ico(toBuf(results.png.bytes), rr.width, rr.height);
    write(outDir, 'poster.ico', bytes);
    extra.ico = { bytes: bytes.length, hash: sha256Hex(bytes) };
  }
  if (extras.has('print')) {
    const lint = print.printLinter(resolved);
    const gs = print.verifyWithGhostscript(toBuf(results.pdf.bytes), { pdfx: true });
    const independent = print.independentPdfxValidator(toBuf(results.pdf.bytes));
    const pdfxValidation = runPdfxValidation(toBuf(results.pdf.bytes), { profile: 'PDF/X-1a' });
    write(outDir, 'print-check.json', print.reportJson({ linter: lint, ghostscript: gs,
      independent, pdfxValidation, pdfCompliance: pdfOut.compliance }));
    extra.print = { linter: { pass: lint.pass, maxInk: lint.maxInk, checks: lint.checks.length },
      ghostscript: { parseOk: gs.parseOk, gsVersion: gs.gsVersion, pdfx: gs.pdfx, complianceClaim: gs.complianceClaim },
      independent, pdfxValidation: { status: pdfxValidation.status, reason: pdfxValidation.reason || null },
      pdfxStatus: 'not-claimed' };
  }
  if (extras.has('pdfx4')) {
    // ISO 15930-7 结构候选：自生成 ICC + OutputIntent + 实时透明度；合规不声称，需独立校验器
    // 字体证据在前置块已生成（只切一次），此处复用；字体哈希/工具链已进入 keys.pdfx4
    const x4 = renderX4(plans.pdf, resolved, rr, { cjkBitmap, subset: fontEvidence.subset });
    const lint = pdfx4Linter(x4);
    // 体积实证基线也走缓存：同一 IR 的全量池 PDF 只算一次，命中后直接取长度
    const poolKey = x4CacheKey({ ...common, charsetHash: 'pool', fontSubsetHash: FONT_SUBSET.hash,
      engineVersion: ENGINE_VERSION });
    const poolHit = cache.get(poolKey, 'pdf');
    let poolBytes;
    if (poolHit.hit) poolBytes = poolHit.bytes;
    else { poolBytes = renderX4(plans.pdf, resolved, rr, { cjkBitmap }).bytes; cache.put(poolKey, poolBytes, 'pdf'); }
    cacheTrace.push({ target: 'pdfx4-pool-baseline', key: poolKey.slice(0, 12), hit: poolHit.hit, fromCache: poolHit.hit });
    const poolBaseline = poolBytes.length;
    const charset = x4.fontSubset.charset || fontEvidence.charset;
    const coverage = { charsetSize: [...charset].length, charsCovered: x4.toUnicodeChars,
      ratio: charset ? Number(Math.min(x4.toUnicodeChars / [...charset].length, 1).toFixed(4)) : null };
    const sizeComparison = { poolPdfBytes: poolBaseline, optimizedPdfBytes: x4.bytes.length,
      savedBytes: poolBaseline - x4.bytes.length,
      ratio: Number((x4.bytes.length / poolBaseline).toFixed(4)) };
    // 走 ExportCache：命中即复用字节，并把 X-4 纳入 §12.4 的 cacheKeys / 复现性字典
    results.pdfx4 = produce('pdfx4', 'pdf', () => x4.bytes);
    reproducibility.pdfx4 = { pass: sha256Hex(toBuf(results.pdfx4.bytes)) === x4.hash,
      note: '字体子集哈希 + 工具链指纹进入 cache_key 后，缓存字节与本次渲染一致' };
    write(outDir, 'poster-x4.pdf', results.pdfx4.bytes);
    const fontGate = postGates.checks.find(c => c.gate === 'font-subset');
    const degradationGate = postGates.checks.find(c => c.gate === 'font-subset-degradation');
    write(outDir, 'pdfx4-check.json', canonicalize({
      kind: 'lac/pdfx4-check', version: '1.2', adapter: X4_VERSION,
      hash: x4.hash, bytes: x4.bytes.length, cacheKey: keys.pdfx4,
      icc: { hash: x4.icc.hash, spec: x4.icc.spec, note: x4.icc.note },
      extGStates: x4.extGStates, fontSubset: x4.fontSubset, fontSubsetMode: x4.fontSubsetMode,
      toUnicodeChars: x4.toUnicodeChars, charsetCoverage: coverage, sizeComparison,
      linter: lint, compliance: x4.compliance,
      gates: { fontSubset: fontGate, degradation: degradationGate || null },
      independentValidator: 'not-verified',
    }) + '\n');
    extra.pdfx4 = { hash: x4.hash, bytes: x4.bytes.length, pass: lint.pass,
      structural: `${lint.passed}/${lint.total}`, knownViolations: lint.knownViolations,
      iccHash: x4.icc.hash, extGStates: x4.extGStates,
      fontSubsetHash: x4.fontSubset.hash, fontSubsetMode: x4.fontSubsetMode,
      embeddedGlyphs: x4.fontSubset.glyphCount, charsetCoverage: coverage, sizeComparison,
      fontGatePass: fontGate?.pass ?? null, degradationWarning: degradationGate ? !degradationGate.pass : false,
      toUnicodeChars: x4.toUnicodeChars, status: 'structural-only' };
  }
  if (extras.has('pdfx1a')) {
    // ISO 15930-4 结构候选：全画面 DeviceCMYK 位图（alpha 烘焙）+ 无透明 + CMYK ICC OutputIntent
    const x1a = renderX1a(plans.pdf, resolved, rr, { subset: fontEvidence.subset });
    const lint = pdfx1aLinter(x1a);
    results.pdfx1a = produce('pdfx1a', 'pdf', () => x1a.bytes);
    reproducibility.pdfx1a = { pass: sha256Hex(toBuf(results.pdfx1a.bytes)) === x1a.hash,
      note: 'CMYK 全画面烘焙 + 字体子集哈希进入 cache_key，缓存字节与本次渲染一致' };
    write(outDir, 'poster-x1a.pdf', results.pdfx1a.bytes);
    write(outDir, 'pdfx1a-check.json', canonicalize({
      kind: 'lac/pdfx1a-check', version: '1.0', adapter: X1A_VERSION,
      hash: x1a.hash, bytes: x1a.bytes.length, cacheKey: keys.pdfx1a,
      icc: { hash: x1a.icc.hash, spec: x1a.icc.spec, note: x1a.icc.note },
      cmyk: x1a.cmyk, fontSubset: x1a.fontSubset, fontSubsetMode: x1a.fontSubsetMode,
      toUnicodeChars: x1a.toUnicodeChars, linter: lint, compliance: x1a.compliance,
      independentValidator: 'not-verified',
    }) + '\n');
    extra.pdfx1a = { hash: x1a.hash, bytes: x1a.bytes.length, pass: lint.pass,
      structural: `${lint.passed}/${lint.total}`, knownViolations: lint.knownViolations,
      iccHash: x1a.icc.hash, iccClass: 'prtr/CMYK', colorSpace: 'DeviceCMYK',
      maxInk: x1a.cmyk.maxInk, fontSubsetHash: x1a.fontSubset.hash,
      fontSubsetMode: x1a.fontSubsetMode, toUnicodeChars: x1a.toUnicodeChars,
      status: 'structural-only' };
  }
  if (extras.has('sketch')) {
    // .sketch：与 PPTX 共用 core/zip.js 的确定性 store ZIP；preview 用已产出的 PNG 字节
    const sk = sketch.render(plans.sketch, resolved, { previewPng: toBuf(results.png.bytes) });
    const val = sketch.validate(sk);
    results.sketch = produce('sketch', 'sketch', () => sk.bytes);
    reproducibility.sketch = { pass: sha256Hex(toBuf(results.sketch.bytes)) === sk.hash,
      note: '确定性 UUID（语义路径派生）+ 确定性 ZIP → 同 IR 字节级复现' };
    write(outDir, 'poster.sketch', results.sketch.bytes);
    write(outDir, 'sketch-check.json', canonicalize({
      kind: 'lac/sketch-check', version: '1.0', adapter: sketch.ADAPTER_VERSION,
      hash: sk.hash, bytes: sk.bytes.length, cacheKey: keys.sketch,
      pageId: sk.pageId, docId: sk.docId, layerCount: sk.layerCount, parts: sk.parts,
      linter: val, compliance: sk.compliance,
    }) + '\n');
    extra.sketch = { hash: sk.hash, bytes: sk.bytes.length, pass: val.pass,
      structural: `${val.checks.filter(c => c.pass).length}/${val.checks.length}`,
      layerCount: sk.layerCount, parts: sk.parts.length, status: 'structural-only' };
  }
  if (extras.has('bridge')) {
    // AE ExtendScript + Premiere xmeml：图层与 timeline 关键帧数值与 IR 同源，显式线性插值
    const br = bridge.render(plans.bridge, resolved);
    const val = bridge.validate(br);
    results.bridge = produce('bridge', 'xml', () => br.xmeml.bytes);
    reproducibility.bridge = { pass: sha256Hex(toBuf(results.bridge.bytes)) === br.xmeml.hash,
      note: 'jsx / xmeml 文本确定性；缓存以 xmeml 字节为准' };
    write(outDir, 'poster-ae.jsx', br.jsx.bytes);
    write(outDir, 'poster-premiere.xml', results.bridge.bytes);
    write(outDir, 'bridge-check.json', canonicalize({
      kind: 'lac/bridge-check', version: '1.0', adapter: bridge.ADAPTER_VERSION,
      hash: br.hash, cacheKey: keys.bridge,
      jsx: { hash: br.jsx.hash, bytes: br.jsx.bytes.length, layerVars: br.jsx.layerVars, keyframes: br.jsx.keyframes },
      xmeml: { hash: br.xmeml.hash, bytes: br.xmeml.bytes.length, keyframes: br.xmeml.keyframes },
      linter: val, compliance: br.compliance,
    }) + '\n');
    extra.bridge = { hash: br.hash, bytes: br.jsx.bytes.length + br.xmeml.bytes.length,
      pass: val.pass, structural: `${val.checks.filter(c => c.pass).length}/${val.checks.length}`,
      jsxHash: br.jsx.hash, xmemlHash: br.xmeml.hash, keyframes: br.jsx.keyframes,
      status: 'structural-only' };
  }
  if (extras.has('exr')) {
    // OpenEXR 1.7 单分区 scanline（NO_COMPRESSION / FLOAT RGBA）：只承载最终合成画面
    const eo = exr.render(plans.exr, resolved, rr);
    const val = exr.validate(eo);
    results.exr = produce('exr', 'exr', () => eo.bytes);
    reproducibility.exr = { pass: sha256Hex(toBuf(results.exr.bytes)) === eo.hash,
      note: 'magic/version 固定 + offset table 由画布尺寸派生 → 同 IR 同字节' };
    write(outDir, 'poster.exr', results.exr.bytes);
    write(outDir, 'exr-check.json', canonicalize({
      kind: 'lac/exr-check', version: '1.0', adapter: exr.ADAPTER_VERSION,
      hash: eo.hash, bytes: eo.bytes.length, cacheKey: keys.exr,
      width: eo.width, height: eo.height, channels: eo.channels,
      compression: eo.compression, pixelType: eo.pixelType,
      linter: val, compliance: eo.compliance,
    }) + '\n');
    extra.exr = { hash: eo.hash, bytes: eo.bytes.length, pass: val.pass,
      structural: `${val.checks.filter(c => c.pass).length}/${val.checks.length}`,
      channels: eo.channels.length, compression: eo.compression, status: 'decoded-verified' };
  }
  if (extras.has('figma')) {
    // Figma 插件桥：确定性脚本 + 节点树（不是 .fig 私有格式，未在真实 Figma 导入）
    const fo = figma.render(plans.figma, resolved, tokens, tokenSet);
    const val = figma.validate(fo);
    results.figma = produce('figma', 'json', () => fo.treeBytes);
    reproducibility.figma = { pass: sha256Hex(toBuf(results.figma.bytes)) === sha256Hex(fo.treeBytes)
      && figma.render(plans.figma, resolved, tokens, tokenSet).hash === fo.hash,
      note: '脚本与节点树均由 IR 确定性派生；缓存以节点树字节为准' };
    write(outDir, 'poster.figma.json', fo.treeBytes);
    write(outDir, 'poster-figma.js', fo.scriptBytes);
    write(outDir, 'figma-check.json', canonicalize({
      kind: 'lac/figma-check', version: '1.0', adapter: figma.ADAPTER_VERSION,
      hash: fo.hash, cacheKey: keys.figma,
      tree: { hash: sha256Hex(fo.treeBytes), bytes: fo.treeBytes.length, nodes: fo.tree.nodes.length,
        swatches: fo.tree.swatches.length, timeline: fo.tree.timeline },
      script: { hash: sha256Hex(fo.scriptBytes), bytes: fo.scriptBytes.length },
      linter: val, compliance: fo.compliance,
    }) + '\n');
    extra.figma = { hash: fo.hash, bytes: fo.treeBytes.length + fo.scriptBytes.length,
      pass: val.pass, structural: `${val.checks.filter(c => c.pass).length}/${val.checks.length}`,
      nodes: fo.tree.nodes.length, swatches: fo.tree.swatches.length,
      treeHash: sha256Hex(fo.treeBytes), scriptHash: sha256Hex(fo.scriptBytes),
      status: 'structural-only' };
  }
  if (extras.has('semantics')) {
    // §17 语义守恒矩阵：每条语义路径 × 每个导出目标的 direct/baked/dropped 展开，
    // 六道不变量闸门拦住静默降级、双桶重复、模型指纹缺失与 timeline 立场沉默。
    const mx = semanticConservationMatrix(resolved, plans, { capabilityOf, generators });
    results.semantics = produce('semantics', 'json', () => mx.bytes);
    reproducibility.semantics = { pass: sha256Hex(toBuf(results.semantics.bytes)) === mx.hash
      && semanticConservationMatrix(resolved, plans, { capabilityOf, generators }).hash === mx.hash,
      note: '矩阵由 plans + IR 纯函数派生，同输入字节级复现' };
    write(outDir, 'semantic-matrix.json', results.semantics.bytes);
    write(outDir, 'semantics-check.json', canonicalize({
      kind: 'lac/semantics-check', version: '1.0', adapter: 'semantics/1.0',
      hash: mx.hash, bytes: mx.bytes.length, cacheKey: keys.semantics,
      paths: mx.counts.paths, targets: mx.counts.targets, counts: mx.counts,
      degraded: mx.checks.find(c => c.gate === 'semantic-faithful-or-explicitly-degraded')?.degraded || [],
      stance: mx.stance, linter: mx,
    }) + '\n');
    extra.semantics = { hash: mx.hash, bytes: mx.bytes.length, pass: mx.pass,
      structural: `${mx.checks.filter(c => c.pass).length}/${mx.checks.length}`,
      paths: mx.counts.paths, targets: mx.counts.targets,
      degraded: (mx.checks.find(c => c.gate === 'semantic-faithful-or-explicitly-degraded')?.degraded || []).length,
      status: 'structural-verified' };
  }
  if (extras.has('generator-cas')) {
    const cas = new GeneratorCAS(outDir + 'generator-cas/');
    const sync = cas.sync(resolved);
    const verify = cas.verify(resolved);
    // 主报告只留确定性字段；命中/计数等观测性字段分离，保证多进程并发写同内容
    const strip = ({ hit, ...rest }) => rest;
    const record = { kind: 'lac/generator-cas', version: '1.0',
      sync: { generators: sync.generators.map(strip), pass: sync.pass },
      verify: verify.map(strip),
      note: '生成结果按 modelHash 内容寻址；回放与复现无需重跑模型（命中统计见 report.extra）' };
    write(outDir, 'generator-cas.json', canonicalize(record) + '\n');
    // stats（命中次数）随并发/缓存状态变化，归入观测留痕，不进 report / manifest
    observationsExtra['generator-cas'] = { stats: sync.stats };
    extra['generator-cas'] = { pass: sync.pass && verify.every(v => v.consistent), count: generators.length,
      modelHashes: generatorHashes, hash: hashJson(record) };
  }
  if (extras.has('validate')) {
    // 真实外部工具链独立校验：python-pptx 打开 PPTX、PyMuPDF 打开 PDF、skimage 重算 SSIM
    const alt = new Uint8ClampedArray(rr.rgba);
    for (let i = 0; i < alt.length; i += 4) if (i / 4 % 7 === 0) alt[i] = 255;
    write(outDir, 'validation/alt.png', encodePNG(rr.width, rr.height, alt));
    const ss = await new ProbeRunner().evaluate('render.diff', { render: { rgba: rr.rgba, width: rr.width, height: rr.height } },
      { reference: alt });
    const ev = externalValidation({
      pptx: existsSync(outDir + 'theme.pptx') ? outDir + 'theme.pptx' : null,
      pdf: outDir + 'poster.pdf', refPng: outDir + 'poster_flat.png', altPng: outDir + 'validation/alt.png',
      lacSsim: ss.metrics.ssim, tokensPath: outDir + 'tokens.json',
      pdfx4Path: existsSync(outDir + 'poster-x4.pdf') ? outDir + 'poster-x4.pdf' : null,
    });
    write(outDir, 'external-validation.json', canonicalize(ev) + '\n');
    extra.validate = { status: ev.status, pass: ev.pass ?? null, checks: ev.checks.length,
      agreement: ev.agreement, pdfx: ev.pdfx,
      styleDictionary: { status: ev.styleDictionary?.status, pass: ev.styleDictionary?.pass ?? null }, availability: {
        python: ev.availability.python, modules: ev.availability.modules, binaries: ev.availability.binaries } };
  }
  if (extras.has('compliance')) {
    // 用真实产出字节跑独立校验（若 CI 注入了校验器），再摊开平台合规表
    const bytes = existsSync(outDir + 'poster-x4.pdf') ? readFileSync(outDir + 'poster-x4.pdf')
      : toBuf(results.pdf.bytes);
    const pdfxValidation = runPdfxValidation(bytes, { profile: 'PDF/X-4' });
    const table = platformComplianceTable({ pdfxValidation });
    write(outDir, 'compliance-table.json', canonicalize(table) + '\n');
    extra.compliance = { hash: table.hash, items: table.items.length, counts: table.counts,
      pdfxStatus: pdfxValidation.status, validators: table.validators };
  }
  const extraNames = ['pptx', 'lottie', 'ui', 'tiff', 'avif', 'ico', 'print', 'validate', 'generator-cas',
    'pdfx4', 'pdfx1a', 'sketch', 'bridge', 'exr', 'figma', 'semantics', 'compliance'].filter(k => extra[k]);
  const targets = ['psd', 'pdf', 'svg', 'png', 'css', 'tokens', ...(optional.webp ? ['webp'] : []),
    ...(optional.sequence ? ['sequence'] : []), ...extraNames];
  const manifest = {
    targets, tokenSet, irHash: ih, tokenSetHash: tsh, engineVersion: ENGINE_VERSION,
    dependencyLock: dependencyLock(), assetHashes: common.assetHashes,
    generators, generatorHashes,
    baked: plans.psd.baked.map(b => b.id), warnings: plans.psd.warnings.concat(plans.svg.warnings, plans.pdf.warnings),
    reproducible: Object.values(reproducibility).every(x => x.pass),
    hash: 'sha256:' + sha256Hex(toBuf(results.png.bytes)), cacheKeys: keys,
    capabilities: Object.fromEntries([['psd', psd.capabilities], ['pdf', pdf.capabilities], ['svg', svg.capabilities], ['png', raster.capabilities], ...(optional.webp ? [['webp', webp.capabilities]] : [])]),
    optional: { webp: optional.webp ? { hash: optional.webp.hash, cacheKey: optional.webp.cacheKey } : null,
      sequence: optional.sequence ? { fps: optional.sequence.fps, count: optional.sequence.count } : null },
    extra: Object.fromEntries(extraNames.map(k => [k, extra[k].hash || extra[k].bytes || true])),
  };
  const report = {
    generatedBy: 'lac/bundle/0.1.0', engineVersion: ENGINE_VERSION,
    plans, gates: { planTime: planGates, postRender: postGates, svgGate, pdfGate, psdGate, cssGate, tokensGate,
      psdCapabilityGuard: psdGuard, rasterGate,
      irLinter: irLinter(graph) },
    decompile: { restored: decompile.restored, approximated: decompile.approximated, lost: decompile.lost,
      consistentWithExportPlan: decompile.consistentWithExportPlan, layerCount: decompile.layerCount },
    reproducibility, generators,
    hashes: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, sha256Hex(toBuf(v.bytes))])),
    taste: taste?.values || null,
    optional: { webp: optional.webp ? { bytes: optional.webp.bytes, hash: optional.webp.hash, gate: optional.webp.gate } : null,
      sequence: optional.sequence ? { fps: optional.sequence.fps, count: optional.sequence.count } : null },
    extra,
  };
  write(outDir, 'manifest.json', canonicalize(manifest) + '\n');
  write(outDir, 'report.json', canonicalize(report) + '\n');
  // 可选真实播放器/浏览器/RIP/办公软件冒烟（仅演示 / CI 开启）：结果属观测证据，不进主交付报告
  let browserResult = null, lottieResult = null, ripResult = null, officeResult = null,
    bridgeResult = null, iccResult = null, exrResult = null, figmaResult = null;
  if (ctx.browserSmoke && extra.ui) {
    browserResult = browserSmoke(outDir + 'decision-center.html');
    extra.ui.browser = { pass: browserResult.pass, checks: browserResult.checks.length,
      skipped: !!browserResult.skipped, engine: browserResult.engine || null };
    observationsExtra.ui = { browserSmoke: browserResult };
  }
  if (ctx.lottieSmoke && extra.lottie) {
    lottieResult = lottieSmoke(outDir + 'poster.json');
    extra.lottie.player = { pass: lottieResult.pass, checks: lottieResult.checks.length,
      skipped: !!lottieResult.skipped, engine: lottieResult.engine || null };
    observationsExtra.lottie = { playerSmoke: lottieResult };
  }
  if (ctx.ripSmoke) {
    ripResult = ripSmoke(outDir + 'poster.pdf', outDir + 'poster_flat.png');
    // 挂在已有子树内：extra 顶层键数须与已写盘的 manifest.extra 完全一致
    if (extra.print) extra.print.rip = { pass: ripResult.pass, checks: ripResult.checks.length,
      skipped: !!ripResult.skipped, engine: ripResult.engine || null, metrics: ripResult.metrics || null };
    observationsExtra.rip = { ripSmoke: ripResult };
  }
  if (ctx.officeSmoke && extra.pptx) {
    officeResult = officeSmoke(outDir + 'theme.pptx');
    extra.pptx.office = { pass: officeResult.pass, checks: officeResult.checks.length,
      skipped: !!officeResult.skipped, engine: officeResult.engine || null, metrics: officeResult.metrics || null };
    observationsExtra.office = { officeSmoke: officeResult };
  }
  if (ctx.bridgeSmoke && extra.sketch && extra.bridge) {
    bridgeResult = bridgeSmoke(outDir);
    extra.bridge.smoke = { pass: bridgeResult.pass, checks: bridgeResult.checks.length,
      skipped: !!bridgeResult.skipped, engine: bridgeResult.engine || null, metrics: bridgeResult.metrics || null };
    observationsExtra.bridge = { bridgeSmoke: bridgeResult };
  }
  if (ctx.iccSmoke && extra.pdfx1a) {
    // 从交付的 X-1a PDF 里提取 OutputIntent ICC 做 lcms / gs 实证；
    // 结果挂在已有 pdfx1a 子树内，extra 顶层键数仍与已写盘 manifest.extra 一致
    iccResult = iccSmoke(outDir + 'poster-x1a.pdf');
    write(outDir, 'icc-check.json', canonicalize(iccResult) + '\n');
    extra.pdfx1a.icc = { pass: iccResult.pass, checks: iccResult.checks.length,
      skipped: !!iccResult.skipped, engine: iccResult.engine || null,
      a2b0: iccResult.metrics?.a2b0 || null, note: iccResult.note || null };
    observationsExtra.icc = { iccSmoke: iccResult };
  }
  if (ctx.exrSmoke && extra.exr) {
    exrResult = exrSmoke(outDir);
    write(outDir, 'exr-smoke.json', canonicalize(exrResult) + '\n');
    extra.exr.smoke = { pass: exrResult.pass, checks: exrResult.checks.length,
      skipped: !!exrResult.skipped, engine: exrResult.engine || null,
      metrics: exrResult.metrics || null };
    observationsExtra.exr = { exrSmoke: exrResult };
  }
  if (ctx.figmaSmoke && extra.figma) {
    figmaResult = figmaSmoke(outDir);
    write(outDir, 'figma-smoke.json', canonicalize(figmaResult) + '\n');
    extra.figma.smoke = { pass: figmaResult.pass, checks: figmaResult.checks.length,
      skipped: !!figmaResult.skipped, engine: figmaResult.engine || null,
      metrics: figmaResult.metrics || null };
    observationsExtra.figma = { figmaSmoke: figmaResult };
  }
  // 观测性数据与确定性交付文件分离：缓存命中/工具可用性不污染 report.json（§12.4 / §17.2）
  const observations = { kind: 'lac/export-observations', version: '1.0',
    note: '非确定性观测留痕（缓存命中、统计、工具可用性），不参与字节级复现比对',
    cacheTrace, cacheStats: cache.stats, gateInteractions: gateInteractions
      ? { created: gateInteractions.created.length, skipped: gateInteractions.skipped.length } : null,
    audit: audit.toJSON(), runtimeProbe: runtimeProbe(),
    browserSmoke: browserResult ? { pass: browserResult.pass, checks: browserResult.checks.length,
      skipped: !!browserResult.skipped, errors: browserResult.errors } : null,
    lottieSmoke: lottieResult ? { pass: lottieResult.pass, checks: lottieResult.checks.length,
      skipped: !!lottieResult.skipped, errors: lottieResult.errors, expected: lottieResult.expected || null,
      mobile: lottieResult.mobile || null, canvas: lottieResult.canvas || null } : null,
    ripSmoke: ripResult ? { pass: ripResult.pass, checks: ripResult.checks.length,
      skipped: !!ripResult.skipped, errors: ripResult.errors, metrics: ripResult.metrics || null } : null,
    officeSmoke: officeResult ? { pass: officeResult.pass, checks: officeResult.checks.length,
      skipped: !!officeResult.skipped, errors: officeResult.errors, metrics: officeResult.metrics || null } : null,
    bridgeSmoke: bridgeResult ? { pass: bridgeResult.pass, checks: bridgeResult.checks.length,
      skipped: !!bridgeResult.skipped, errors: bridgeResult.errors, metrics: bridgeResult.metrics || null } : null,
    iccSmoke: iccResult ? { pass: iccResult.pass, checks: iccResult.checks.length,
      skipped: !!iccResult.skipped, errors: iccResult.errors, metrics: iccResult.metrics || null } : null,
    exrSmoke: exrResult ? { pass: exrResult.pass, checks: exrResult.checks.length,
      skipped: !!exrResult.skipped, errors: exrResult.errors, metrics: exrResult.metrics || null } : null,
    figmaSmoke: figmaResult ? { pass: figmaResult.pass, checks: figmaResult.checks.length,
      skipped: !!figmaResult.skipped, errors: figmaResult.errors, metrics: figmaResult.metrics || null } : null,
    extra: observationsExtra };
  write(outDir, 'observations.json', canonicalize(observations) + '\n');

  const delivered = ['manifest.json', 'poster_flat.png', 'poster.svg', 'poster.pdf', 'poster.psd',
    'tokens.json', 'tokens.css', 'report.json', 'decompile.json', 'poster.ir/graph.json',
    ...(optional.webp ? ['poster.webp'] : []), ...(optional.sequence ? ['sequence.json', 'frames/0000.png'] : []),
    ...(extra.pdfx4 ? ['poster-x4.pdf'] : []),
    ...(extra.pdfx1a ? ['poster-x1a.pdf'] : []),
    ...(iccResult ? ['icc-check.json'] : []),
    ...(exrResult ? ['exr-smoke.json'] : []),
    ...(figmaResult ? ['figma-smoke.json'] : []),
    ...(extra.sketch ? ['poster.sketch'] : []),
    ...(extra.exr ? ['poster.exr', 'exr-check.json'] : []),
    ...(extra.figma ? ['poster.figma.json', 'poster-figma.js', 'figma-check.json'] : []),
    ...(extra.semantics ? ['semantic-matrix.json', 'semantics-check.json'] : []),
    ...(extra.bridge ? ['poster-ae.jsx', 'poster-premiere.xml', 'bridge-check.json'] : []),
    ...(extra.ui ? ['ui-smoke.json'] : []),
    ...Object.entries({ pptx: 'theme.pptx', lottie: 'poster.json', ui: 'decision-center.html',
      tiff: 'poster.tiff', avif: 'poster.avif', ico: 'poster.ico', print: 'print-check.json',
      validate: 'external-validation.json', 'generator-cas': 'generator-cas.json', pdfx4: 'pdfx4-check.json',
      pdfx1a: 'pdfx1a-check.json', sketch: 'sketch-check.json', bridge: 'bridge-check.json',
      exr: 'exr-check.json', figma: 'figma-check.json', semantics: 'semantics-check.json',
      compliance: 'compliance-table.json' })
      .filter(([k]) => extra[k]).map(([, f]) => f)];
  return { ok: true, outDir, targets, manifest, report, decompile, plans, results, reproducibility, optional, extra,
    gates: { planTime: planGates, postRender: postGates, svg: svgGate, pdf: pdfGate, psd: psdGate },
    gateInteractions, audit, interactionQueue: audit.queue,
    observations, cacheTrace, delivered: delivered.every(f => existsSync(outDir + f)), files: delivered };
}
