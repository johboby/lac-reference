import { readFileSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { evidenceLedger } from '../core/evidence/ledger.js';
import { specCoverage, fuzzSpecCoverage } from '../core/spec/coverage.js';
import { fileURLToPath } from 'node:url';
import { assertIR, Graph, irHash, canonicalize } from '../core/ir/index.js';
import { TokenSet } from '../core/tokens/index.js';
import { ProbeRunner } from '../core/probes/index.js';
import { EventLog } from '../core/log/index.js';
import { applyIR, Transaction } from '../core/ops/index.js';
import { render } from '../core/render/index.js';
import { ExportCache } from '../core/cache/index.js';
import { planFromIntent, dryRun } from '../orchestrate/planner/index.js';
import { InteractionQueue, TasteProfile, variantGrid } from '../orchestrate/checkpoints/index.js';
import { executePlan } from '../orchestrate/executor/index.js';
import { exportBundle } from '../adapters/bundle/index.js';
import * as pdf from '../adapters/pdf/index.js';
import * as pptx from '../adapters/pptx/index.js';
import * as lottie from '../adapters/lottie/index.js';
import * as ui from '../adapters/ui/index.js';
import * as print from '../adapters/print/index.js';
import { applyResolution, validateResolution } from '../orchestrate/checkpoints/resolution.js';
import { attachVLM, DeterministicVLMStub, enforceDispatch } from '../core/probes/vlm.js';
import { fuzzParallel, fuzzBundle } from '../tools/fuzz-parallel.js';
import { AuditTrail } from '../orchestrate/checkpoints/audit.js';
import { planWithProvider, compilePlan, plannerFingerprint } from '../orchestrate/planner/provider.js';
import { uiSmoke } from '../tools/ui-smoke.js';
import { fuzzCompilePlan } from '../tools/fuzz-compile.js';
import { fuzzModelWeights } from '../tools/fuzz-model.js';
import { tmpName, atomicWrite } from '../core/atomic.js';
import { registerPdfxValidator, clearPdfxValidators, runPdfxValidation, platformComplianceTable,
  listPdfxValidators } from '../adapters/print/validator.js';

const U = (p) => new URL('../' + p, import.meta.url);
const readJSON = (p) => JSON.parse(readFileSync(U(p), 'utf8'));
const OUT = fileURLToPath(U('deliver/2026-12-24_v4/'));
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`); return !!ok; };

async function main() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const L = readJSON('fixtures/tokens.json');
  delete L.component.color.sampled.$extensions;
  const tokens = TokenSet.fromJSON(L);
  const tokenSet = 'brand-a/light';
  let graph = assertIR(readJSON('fixtures/project.timeline.json'));
  const probes = new ProbeRunner();
  const log = new EventLog({ file: OUT + 'events.ndjson' });
  const cache = new ExportCache(fileURLToPath(U('cache/')));

  // 注入中文文本节点，验证 PDF 字模嵌入与 UI 令牌检视器
  const rZh = await new Transaction({ graph, tokens, tokenSet, probes, log }).run([{
    id: 'op_zh', op: 'insert', target: '/视觉',
    params: { after: 'n_title', node: { id: 'n_zh', type: 'text', path: '/视觉/中文标注',
      content: '图层即代码', font: 'sans', size: 16, box: [10, 52, 230, 72],
      color: { $ref: 'color.text.primary' }, opacity: 1 } },
  }], { tx: 'tx_zh' });
  if (rZh.ok) graph = rZh.graph;
  const ir = tokens.resolveGraph(graph, tokenSet);
  const rr = render(ir);

  console.log('\n=== LAC v4 · 决策面 / 适配器广度 / 印刷级 / 探针精度 ===\n');
  console.log('[1] §11.1 六个决策面（真实数据驱动）');
  const plan = await planFromIntent({ text: '这块太暗，压住主体了' },
    { graph, tokens, tokenSet, renderFn: (g) => render(tokens.resolveGraph(g, tokenSet)) });
  const dr = dryRun(plan, { graph, tokens, tokenSet });
  const queue = new InteractionQueue();
  queue.create('plan', { planId: plan.planId }, { risk: 'medium', checkpoint: 'plan' });
  queue.create('variant', {}, { risk: 'medium', checkpoint: 'variant' });
  queue.create('approval', {}, { risk: 'high', checkpoint: 'signoff' });
  const taste = new TasteProfile({ prefersWarmSkinTone: 0.8 });
  const variants = variantGrid(graph, { taste });
  const uiPlan = ui.plan();
  // 审计闭环：闸门警告 → 观测 seq → 人工驳回 → decision seq 回指 warning
  const audit = new AuditTrail({ queue });
  const observed = audit.observeWarnings([{ gate: 'font-subset-degradation',
    reason: '字体子集降级：fontTools-unavailable', severity: 'warning' }]);
  const decided = audit.batch({ [observed.created[0].id]: 'require-dynamic-font-subset' }, 'human');
  const uiOut = ui.render(uiPlan, { ir, graph, tokens, tokenSet, rr, plan, variants, queue, taste, log, dryRunReport: dr,
    audit: audit.toJSON(),
    renderVariant: (resolved, v) => {
      const r = render(resolved);
      const out = new Uint8ClampedArray(r.rgba);
      if (v.params?.exposure) for (let i = 0; i < out.length; i += 4) for (let k = 0; k < 3; k++) out[i + k] = Math.min(255, out[i + k] * (1 + v.params.exposure * 0.4));
      return { width: r.width, height: r.height, rgba: out };
    } });
  const uiGate = ui.validate(uiOut);
  check('六面板 + 交互协议 + 决议导出', uiGate.pass && uiGate.checks[0].surfaces === 6);
  check('确定性：无时间戳/随机源', uiGate.checks[1].pass, `${uiOut.bytes.length} bytes`);
  check('真实数据注入：令牌/节点/锁/批注/日志/干跑',
    uiOut.payload.tokens.length >= 10 && uiOut.payload.nodes.length >= 6 && uiOut.payload.locks.length === 1
    && uiOut.payload.queue.length >= 3 && !!uiOut.payload.dryRun && !!uiOut.payload.audit);
  check('变体缩略图为真实渲染', uiOut.payload.variants.length === 6 && uiOut.payload.variants.every(v => v.thumb?.startsWith('data:image/png;base64,')));
  check('可交互决议：计划卡/变体/批注/锁定/令牌/审批脚本齐全',
    ['id="plan"', 'id="variants"', 'id="annot"', 'id="locks"', 'id="tokens"', 'id="queue"',
      "add('plan'", "add('variant'", "add('annotation'", "add('token'", "add('approval'", 'lac/interaction-resolution']
      .every(s => uiOut.html.includes(s)));

  console.log('\n[2] §12.2 适配器广度');
  const pptxOut = pptx.render(pptx.plan(ir), tokens, tokenSet, ir);
  const pptxDark = pptx.render(pptx.plan(ir), tokens, 'brand-b/dark', ir);
  check('PPTX 主题注入 theme1.xml', pptx.validate(pptxOut).pass && pptxOut.themeColors.accent1 === '3B82F6');
  check('换主题不改 IR 即换主题色', pptxOut.themeColors.lt1 !== pptxDark.themeColors.lt1);
  check('PPTX zip 字节级确定（固定 DOS 时间 / store）',
    pptx.render(pptx.plan(ir), tokens, tokenSet, ir).hash === pptxOut.hash, `${pptxOut.bytes.length} bytes`);
  const lo = lottie.render(lottie.plan(ir), ir, tokens, tokenSet);
  check('Lottie 动画（timeline 驱动）', lottie.validate(lo).pass && lo.doc.fr === 24 && lo.doc.op === 6,
    `${lo.doc.layers.length} 层 / ${lo.doc.op} 帧`);
  check('Lottie 关键帧写入 ks.p', lo.doc.layers.some(l => l.ks.p.a === 1 && l.ks.p.k.length > 1));
  const tiff = await lottie.encodeTiff(rr), avif = await lottie.encodeAvif(rr);
  const icoBytes = lottie.ico(Buffer.from(rr.rgba.buffer, rr.rgba.byteOffset, rr.rgba.byteLength), rr.width, rr.height);
  check('TIFF / AVIF / ICO 产出', !!tiff && tiff.subarray(0, 2).toString('hex') === '4949' && (!avif || avif.length > 0)
    && icoBytes.readUInt16LE(2) === 1, `tiff=${tiff?.length} avif=${avif?.length || 0} ico=${icoBytes.length}`);

  console.log('\n[3] 印刷级链路（§13 / §14 ghostscript）');
  const lint = print.printLinter(ir);
  check('CMYK 总墨量 <300% + 色域 + 出血 + 叠印', lint.pass && lint.checks.length === 5,
    `maxInk=${lint.maxInk.toFixed(1)}% swatches=${lint.swatches.length}`);
  const gs = print.verifyWithGhostscript((await pdf.render(pdf.plan(ir), ir, rr)).bytes, { pdfx: true });
  check('ghostscript 解析校验通过', gs.parseOk && gs.errors.length === 0, `gs ${gs.gsVersion}`);
  check('ghostscript -dPDFX 转换产出', !!gs.pdfx && gs.pdfx.produced > 0, `${gs.pdfx?.produced || 0} bytes`);
  const cjkPdf = await pdf.render(pdf.plan(ir), ir, rr);
  check('中文 PDF 以字模位图嵌入（不再 ? 近似）', cjkPdf.cjkGlyphImages > 0 && cjkPdf.bytes.includes(Buffer.from('/Cjk1')));
  check('中文 PDF 仍字节级确定', (await pdf.render(pdf.plan(ir), ir, rr)).hash === cjkPdf.hash);

  console.log('\n[4] 探针精度（§8.2）');
  const pctx = { ir, render: rr, graph, tokens, tokenSet };
  const sSame = await probes.evaluate('render.diff', pctx, { reference: rr.rgba });
  const altered = new Uint8ClampedArray(rr.rgba);
  for (let i = 0; i < altered.length; i += 4) if (i / 4 % 7 === 0) { altered[i] = 255; altered[i + 1] = 0; altered[i + 2] = 0; }
  const sDiff = await probes.evaluate('render.diff', pctx, { reference: altered });
  check('标准 SSIM（11×11 高斯滑窗 σ=1.5）：自比=1、差异<1、口径可查',
    Math.abs(sSame.metrics.ssim - 1) < 1e-9 && sDiff.metrics.ssim < 0.999
    && sSame.metrics.window === 11 && sSame.metrics.ssim_variant === '11x11-gaussian-sliding-sigma1.5-reflect-crop',
    `same=${sSame.metrics.ssim.toFixed(6)} diff=${sDiff.metrics.ssim.toFixed(6)} pixels=${sSame.metrics.ssim_pixels}`);
  const gamut = await probes.evaluate('color.gamut', pctx, { profile: 'CMYK', totalInkLimit: 300 });
  check('色域探针新增超墨量指标', 'over_ink_ratio' in gamut.metrics && 'pixels' in gamut.metrics,
    `out=${gamut.metrics.out_of_gamut_ratio.toFixed(4)} overInk=${gamut.metrics.over_ink_ratio.toFixed(4)}`);

  console.log('\n[5] 端到端：扩展交付包');
  const bundle = await exportBundle({ graph, tokens, tokenSet, outDir: OUT, cache, log,
    gateTarget: 'web', includeWebp: true, browserSmoke: true, lottieSmoke: true,
    ripSmoke: true, officeSmoke: true, bridgeSmoke: true, iccSmoke: true,
    exrSmoke: true, figmaSmoke: true,
    extraTargets: ['pptx', 'lottie', 'ui', 'tiff', 'avif', 'ico', 'print', 'validate', 'generator-cas',
      'pdfx4', 'pdfx1a', 'sketch', 'bridge', 'exr', 'figma', 'semantics', 'compliance'],
    auditTrail: audit,
    uiPlan, uiDagPlan: plan, uiVariants: variants, uiQueue: queue, uiTaste: taste, uiDryRun: dr,
    renderVariant: (resolved, v) => render(resolved) });
  check('25 目标一稿多出', bundle.ok && bundle.targets.length === 25, bundle.ok ? bundle.targets.join(',') : bundle.message);
  if (!bundle.ok) return finish();
  check('扩展产物落盘齐全', bundle.delivered && ['theme.pptx', 'poster.json', 'decision-center.html',
    'print-check.json', 'poster.ico', 'poster-x1a.pdf', 'pdfx1a-check.json',
    'poster.sketch', 'sketch-check.json', 'poster-ae.jsx', 'poster-premiere.xml',
    'bridge-check.json', 'icc-check.json', 'poster.exr', 'exr-check.json',
    'poster.figma.json', 'poster-figma.js', 'figma-check.json',
    'semantic-matrix.json', 'semantics-check.json'].every(f => existsSync(OUT + f)));
  check('manifest.extra / report.extra 一致', Object.keys(bundle.manifest.extra).length === Object.keys(bundle.extra).length);
  check('决策面 / PPTX / Lottie / gs 闸门全通过',
    bundle.extra.ui.gate.pass && bundle.extra.pptx.gate.pass && bundle.extra.lottie.gate.pass && bundle.extra.print.ghostscript.parseOk
    && bundle.extra.ui.smoke.pass && existsSync(OUT + 'ui-smoke.json')
    && bundle.extra.ui.browser?.pass && bundle.observations.browserSmoke?.pass
    && bundle.extra.lottie.player?.pass && bundle.observations.lottieSmoke?.pass
    && bundle.extra.lottie.player.checks >= 16 && bundle.observations.lottieSmoke?.mobile?.hasTouch,
    `客户端脚本冒烟 ${bundle.extra.ui.smoke.checks} 项 · 真实 Chromium ${bundle.extra.ui.browser?.checks ?? 0} 项 · lottie-web ${bundle.extra.lottie.player?.checks ?? 0} 项`);
  check('全目标字节级复现', Object.values(bundle.reproducibility).every(x => x.pass));
  const sk = bundle.extra.sketch, brg = bundle.extra.bridge, bsm = bundle.observations.bridgeSmoke;
  check('.sketch 结构候选：确定性 ZIP / 9 项预检 / 语义路径图层',
    !!sk && sk.pass && sk.structural === '9/9' && sk.layerCount >= 5
    && bundle.reproducibility.sketch?.pass && existsSync(OUT + 'sketch-check.json'),
    sk ? `${sk.structural} · ${sk.layerCount} 图层 · ${sk.parts} 部件` : 'missing');
  check('AE / Premiere 桥：8 项预检 + 关键帧数值同源 + 线性插值',
    !!brg && brg.pass && brg.structural === '8/8' && brg.keyframes === 3
    && bundle.reproducibility.bridge?.pass,
    brg ? `${brg.structural} · ${brg.keyframes} 关键帧` : 'missing');
  check('桥接目标真实打开：zipfile / ElementTree / node --check 独立复验',
    !!bsm && bsm.pass && bsm.checks === 13 && bsm.errors.length === 0
    && bsm.metrics?.jsx?.linearKeys === 3 && bsm.metrics?.xmeml?.clipitems >= 5
    && bundle.observations.extra.bridge?.bridgeSmoke?.kind === 'lac/bridge-smoke',
    bsm ? `${bsm.checks} 项 · sketch/xmeml/jsx 全部数值对齐` : 'missing');
  const ex = bundle.extra.exr, fi = bundle.extra.figma;
  check('OpenEXR 1.7 结构候选 + 真实解码逐像素一致',
    !!ex && ex.pass && ex.structural === '7/7' && ex.channels === 4
    && ex.status === 'decoded-verified' && bundle.reproducibility.exr?.pass
    && bundle.observations.exrSmoke?.pass && bundle.observations.exrSmoke.checks === 6
    && bundle.observations.extra.exr?.exrSmoke?.kind === 'lac/exr-smoke'
    && bundle.observations.exrSmoke.metrics?.cv2?.maxAbsDiffRGB === 0
    && existsSync(OUT + 'exr-check.json'),
    ex ? `${ex.structural} · FLOAT RGBA · 真实解码 maxΔ=0` : 'missing');
  check('Figma 插件桥：10/10 预检 + 语义路径节点树 + 色板',
    !!fi && fi.pass && fi.structural === '10/10' && fi.nodes >= 5 && fi.swatches >= 5
    && bundle.reproducibility.figma?.pass && bundle.observations.figmaSmoke?.pass
    && bundle.observations.figmaSmoke.checks >= 10
    && bundle.observations.extra.figma?.figmaSmoke?.kind === 'lac/figma-smoke',
    fi ? `${fi.structural} · ${fi.nodes} 节点 · ${fi.swatches} 色板` : 'missing');
  const sm = bundle.extra.semantics;
  check('语义守恒矩阵：25 目标逐路径展开 + 6 道守恒不变量',
    !!sm && sm.pass && sm.structural === '6/6' && sm.paths >= 7 && sm.targets >= 10
    && sm.degraded === 2 && bundle.reproducibility.semantics?.pass
    && existsSync(OUT + 'semantic-matrix.json'),
    sm ? `${sm.structural} · ${sm.paths} 路径 × ${sm.targets} 目标 · ${sm.degraded} 条显式降级` : 'missing');
  const ev = bundle.extra.validate;
  check('外部工具链独立校验（python-pptx / PyMuPDF / skimage）',
    !!ev && ev.status === 'completed' && ev.pass === true && ev.checks === 13
    && ev.agreement?.pass === true && ev.pdfx?.status === 'not-verified',
    ev ? `Δ=${ev.agreement?.absDelta?.toExponential(1)} · pdfx=${ev.pdfx?.status}` : 'missing');
  const gc = bundle.extra['generator-cas'];
  check('A9 模型指纹 + CAS 固化进 cache_key / baked / manifest',
    !!gc && gc.pass && gc.count > 0 && bundle.manifest.generators.length === gc.count
    && bundle.manifest.assetHashes.includes(gc.modelHashes[0])
    && bundle.report.plans.psd.baked.some(b => b.modelHash === gc.modelHashes[0]),
    gc ? `${gc.count} 个生成节点 · ${bundle.manifest.assetHashes.length} 个资产哈希` : 'missing');

  const x4 = bundle.extra.pdfx4;
  check('PDF/X-4 结构候选：动态字体子集 + ICC OutputIntent + 实时透明度，合规诚实不声称',
    !!x4 && x4.status === 'structural-only' && x4.pass === true
    && x4.structural === '17/17' && x4.knownViolations.length === 0
    && x4.fontSubsetMode === 'dynamic' && x4.embeddedGlyphs > 0 && x4.embeddedGlyphs < 100
    && x4.charsetCoverage.ratio === 1 && x4.sizeComparison.ratio < 0.15
    && !!x4.fontSubsetHash
    && existsSync(OUT + 'poster-x4.pdf') && existsSync(OUT + 'pdfx4-check.json'),
    x4 ? `${x4.structural} 结构项 · ${x4.embeddedGlyphs} 字形 · PDF 体积 ${(x4.sizeComparison.ratio * 100).toFixed(1)}% · icc=${x4.iccHash.slice(0, 10)}` : 'missing');

  console.log('\n[6] 闭环：决议回写 / 感知探针接口 / 交织属性测试');
  const resolution = {
    kind: 'lac/interaction-resolution', version: '1.0', tokenSet, irHash: irHash(graph.toJSON()), constraints: [],
    interactions: [
      { id: 'it_001', kind: 'plan', payload: { params: { [plan.nodes[0]?.id || 's1']: { exposure: 0.31 } } }, blocking: false, createdAt: '2026-12-24T00:00:00Z' },
      { id: 'it_002', kind: 'variant', payload: { kind: 'merge', selected: ['v2', 'v5'] }, blocking: false, createdAt: '2026-12-24T00:00:00Z' },
      { id: 'it_003', kind: 'annotation', payload: { node: { id: 'an_ui_1', rect: [10, 10, 60, 40], text: '标题太靠边', author: 'human', createdAt: '2026-12-24T00:00:00Z', resolved: false } }, blocking: false, createdAt: '2026-12-24T00:00:00Z' },
      { id: 'it_004', kind: 'annotation', payload: { lock: { id: 'lk_ui_1', scope: ['/主体/*'], reason: '勿动主体', grantedBy: 'human', ops: ['*'] } }, blocking: false, createdAt: '2026-12-24T00:00:00Z' },
      { id: 'it_005', kind: 'token', payload: { ref: 'color.action.primary', value: '#00AAFF' }, blocking: false, createdAt: '2026-12-24T00:00:00Z' },
      { id: 'it_006', kind: 'approval', payload: { decision: 'approve', batch: queue.toJSON().slice(0, 1).map(q => q.id) }, blocking: true, createdAt: '2026-12-24T00:00:00Z' },
    ],
  };
  const res = await applyResolution(resolution, { graph, plan, queue, taste, tokens, tokenSet, variants,
    renderFn: (g) => render(tokens.resolveGraph(g, tokenSet)) });
  check('决议回写：格式校验 + 计划卡/变体/批注/锁/令牌/审批六类落地',
    validateResolution(resolution).pass && res.ok && res.applied.length === 6 && res.rejected.length === 0
    && res.graph.annotations.length > graph.annotations.length && res.graph.locks.length > graph.locks.length
    && res.tokenPatches.length === 1 && res.approvals[0].resolved === 1);
  check('批注进入下一轮规划，且注释/锁不污染渲染',
    res.nextPlan.annotations.includes('an_ui_1') && res.dryRun.layers.length >= 1
    && Buffer.compare(Buffer.from(render(tokens.resolveGraph(res.graph, tokenSet)).rgba.buffer),
      Buffer.from(rr.rgba.buffer)) === 0);
  const bare = new ProbeRunner();
  const stub = new DeterministicVLMStub(), vlog = new EventLog();
  const vr = attachVLM(new ProbeRunner(), stub, vlog);
  const v1 = await vr.evaluate('vlm.rank', {}, { candidates: ['v1', 'v2'] });
  const v2 = await vr.evaluate('vlm.rank', {}, { candidates: ['v1', 'v2'] });
  check('感知探针可插拔 + 判定哈希回放复用（真实模型未接入）',
    enforceDispatch(bare, 'vlm.rank').allowed === false && enforceDispatch(vr, 'vlm.rank').cost === 'vlm'
    && v1.metrics.reused === 0 && v2.metrics.reused === 1 && stub.calls === 1 && vlog.length === 1
    && v1.metrics.verdictHash === v2.metrics.verdictHash);
  const par = await fuzzParallel(12, 99173);
  const bun = await fuzzBundle(2, 4242);
  check('并行 DAG 交织与全目标复现属性测试',
    par.violations === 0 && bun.violations === 0 && par.steps > 20 && bun.files > 40,
    `${par.cases} 种子/${par.steps} 步并行 · ${bun.cases} 组/${bun.files} 文件全目标复现`);

  console.log('\n[7] 可插拔模型 / 编译期校验 / 审计闭环 / 合规表');
  class HallucinatingPlanner {
    constructor(weightsHash = 'a'.repeat(64)) { this.name = 'llm-planner'; this.modelVersion = 'llm/0.1-demo'; this.weightsHash = weightsHash; }
    async propose() { return { ops: [
      { id: 'h1', op: 'set', target: '/文案/主标题', params: { content: '擅自改标题' } },
      { id: 'h2', op: 'quantum-polish', target: '/背景', params: {} },
      { id: 'h3', op: 'adjust', target: '/不存在的层', params: { exposure: NaN },
        expect: [{ probe: 'vlm.rank', between: [0, 1] }] },
    ], nodes: [{ id: 's1', deps: ['s2'] }, { id: 's2', deps: ['s1'] }] }; }
  }
  const hp = new HallucinatingPlanner();
  const hpPlan = await planWithProvider({ text: '太暗了' }, { graph, tokens, tokenSet, plannerProvider: hp });
  const codes = new Set(hpPlan.planner.violations.map(v => v.code));
  check('LLM 幻觉计划被编译期拒绝并留痕回退规则式',
    !hpPlan.planner.accepted && hpPlan.planner.fallback === 'rule-planner'
    && ['lock-violation', 'unknown-op', 'unknown-target', 'invalid-param', 'nondeterministic-expect', 'cyclic-dag']
      .every(c => codes.has(c)) && compilePlan(hpPlan, { graph }).pass,
    `${codes.size} 类违规`);
  let strictErr = '';
  try { await planWithProvider({ text: '太暗了' }, { graph, tokens, tokenSet, plannerProvider: hp, plannerFallback: false }); }
  catch (e) { strictErr = e.message; }
  check('CI 严格档不回退：编译期错误直接上抛', strictErr.includes('编译期校验'));
  const fpA = plannerFingerprint(hp), fpB = plannerFingerprint(new HallucinatingPlanner('b'.repeat(64)));
  check('模型权重指纹可追踪，且规划器不污染 cache_key',
    fpA !== fpB && !JSON.stringify(bundle.manifest.cacheKeys).includes(fpA));
  check('编译期校验接进默认规划链路：每份计划自带 compilation 凭证',
    !!plan.compilation?.pass && plan.compilation.compiler === 'lac/compilePlan/1.0'
    && plan.compilation.checkedExpects >= 2 && !!hpPlan.compilation.pass,
    `${plan.compilation.checkedOps} 操作 / ${plan.compilation.checkedExpects} 断言`);
  const fc = fuzzCompilePlan(60, 20261227);
  check('编译期变异属性测试：14 类违规随机组合零漏检，合法基线零误伤',
    fc.violations === 0 && fc.codes.length === fc.mutationKinds && fc.baselinePass && fc.falseRejects === 0,
    `${fc.cases} 组 · ${fc.codes.length}/${fc.mutationKinds} 类违规`);
  const fm = fuzzModelWeights(12, 20261228);
  check('模型权重变更 → modelHash/cache_key/CAS/像素级联失效，同权重字节级复现',
    fm.violations === 0 && fm.restored && fm.keyChanges === fm.cases && fm.pixelChanges === fm.cases
    && fm.casChanges === fm.cases && fm.cacheMisses === fm.cases && fm.reproduced === fm.cases,
    `${fm.cases} 组 · 权重→缓存键→CAS→像素全链路`);
  check('真实 lottie-web 播放：形状/中文文本渲染 + 关键帧位移不漂移',
    bundle.extra.lottie.player?.pass && bundle.observations.lottieSmoke?.pass
    && bundle.extra.lottie.player.checks >= 8
    && Object.keys(bundle.observations.lottieSmoke.expected || {}).length >= 5,
    `${bundle.extra.lottie.player?.checks} 项 · 期望轨迹 ${JSON.stringify(bundle.observations.lottieSmoke?.expected)}`);
  const rip = bundle.extra.print?.rip;
  check('真实 gs RIP：90% 像素与 LAC 渲染一致，无字模白底、烘焙层不丢失',
    rip?.pass && bundle.observations.ripSmoke?.pass && rip.checks >= 11
    && rip.metrics?.p90 === 0 && rip.metrics?.whiteFrac < 0.01
    && rip.metrics?.uniqueColors >= 12 && rip.metrics?.x4?.p90 === 0
    && rip.metrics?.x1a?.ssim >= 0.90 && rip.metrics?.x1a?.cmykRoundTrip?.meanAbsDiff < 12,
    `p90=${rip?.metrics?.p90} SSIM=${rip?.metrics?.ssim} · X4 p90=${rip?.metrics?.x4?.p90} · X1a SSIM=${rip?.metrics?.x1a?.ssim}`);
  check('PDF/X-1a 结构候选：21/21 预检、CMYK ICC、去透明、字体全嵌入',
    bundle.extra.pdfx1a?.pass && bundle.extra.pdfx1a.structural === '21/21'
    && bundle.extra.pdfx1a.iccClass === 'prtr/CMYK'
    && bundle.extra.pdfx1a.colorSpace === 'DeviceCMYK'
    && bundle.extra.pdfx1a.maxInk <= 300 && bundle.extra.pdfx1a.toUnicodeChars > 0
    && readFileSync(OUT + 'poster-x1a.pdf', 'latin1').startsWith('%PDF-1.4'),
    `${bundle.extra.pdfx1a?.structural} · ICC ${bundle.extra.pdfx1a?.iccClass} · 最大墨量 ${bundle.extra.pdfx1a?.maxInk}%`);
  const iccs = bundle.extra.pdfx1a?.icc;
  check('交付 CMYK ICC 真实色彩管理：A2B0 / lcms 转换 / gs ICCBased 不再白屏',
    !!iccs && iccs.pass && iccs.checks >= 8 && iccs.a2b0?.signature === 'mft2'
    && iccs.a2b0?.clutPoints === 625 && bundle.observations.iccSmoke?.pass
    && bundle.observations.extra.icc?.iccSmoke?.kind === 'lac/icc-smoke'
    && existsSync(OUT + 'icc-check.json'),
    iccs ? `${iccs.checks} 项 · A2B0 ${iccs.a2b0?.clutPoints} 节点 · 数值仍近似` : 'missing');
  const office = bundle.extra.pptx?.office;
  check('真实 LibreOffice Impress 打开 PPTX：页数/页面尺寸与 sldSz 一致',
    office?.pass && bundle.observations.officeSmoke?.pass && office.checks >= 5
    && office.metrics?.pdfPt?.[0] === 180,
    `${office?.metrics?.libreoffice} · PDF ${office?.metrics?.pdfPt} pt`);
  check('原子写零随机源：临时名进程内唯一且不残留', (() => {
    const a = tmpName('/tmp/lac-x'), b = tmpName('/tmp/lac-x');
    const p = OUT + '.atomic-probe';
    atomicWrite(p, Buffer.from('ok'));
    return a !== b && readFileSync(p, 'utf8') === 'ok' && !existsSync(a) && !existsSync(b);
  })());
  const trail = audit.toJSON();
  const warnSeq = trail.timeline[0]?.seq;
  const repeat = audit.observeWarnings([{ gate: 'font-subset-degradation',
    reason: '字体子集降级：fontTools-unavailable', severity: 'warning' }]);
  check('观测留痕 → 审批队列 → seq 可回溯（警告在何时被谁处理）',
    trail.verify.pass && trail.timeline.length >= 2 && decided.count === 1
    && trail.timeline.some(e => e.op === 'gate.decision' && e.observedSeq === warnSeq && e.actor === 'human')
    && queue.items.find(i => i.observedSeq === warnSeq)?.resolvedSeq > warnSeq
    && repeat.created.length === 0 && repeat.skipped.length === 1
    && audit.timeline().length === trail.timeline.length,
    `#${warnSeq} → 幂等去重 ${repeat.skipped.length} 条`);
  check('审计日志独立于 events.ndjson，且不参与 IR 回放',
    !readFileSync(OUT + 'events.ndjson', 'utf8').includes('gate.decision')
    && irHash(log.replay(readJSON('fixtures/project.timeline.json'), applyIR)) === irHash(graph.toJSON()));
  const smoke = uiSmoke(uiOut.html);
  check('决策面 HTML 客户端脚本冒烟（六面板 + 审计时间线 + 决议）', smoke.pass,
    `${smoke.checks.length} 项 / ${smoke.htmlBytes} bytes`);
  clearPdfxValidators();
  registerPdfxValidator({ name: 'verapdf-stub', version: '1.0-demo', profile: 'PDF/X-4',
    validate: () => ({ pass: true, findings: [] }) });
  const pdfxVerdict = runPdfxValidation(readFileSync(OUT + 'poster-x4.pdf'), { profile: 'PDF/X-4' });
  const tbl = platformComplianceTable({ pdfxValidation: pdfxVerdict });
  check('PDF/X 独立校验器可插拔，验证通过也不自动声称合规',
    pdfxVerdict.status === 'pass' && pdfxVerdict.compliance === 'not-claimed' && listPdfxValidators().length === 1
    && tbl.counts['independently-verified'] === 1 && pdfxVerdict.suggestedClaim === 'independently-verified');
  clearPdfxValidators();
  check('平台合规表：证据分级与 not-claimed 全部摊开',
    bundle.extra.compliance.pdfxStatus === 'skipped' && bundle.extra.compliance.items >= 31
    && bundle.extra.compliance.counts['not-claimed'] >= 2 && existsSync(OUT + 'compliance-table.json'),
    `${bundle.extra.compliance.items} 项`);

  // 规格覆盖矩阵：README 的 §17 章节锚点 → 源码闸门 → 验收断言 → 盘上证据，
  // 所有引用做存在性校验；刚跑完的 fuzzBundle 结果作为基础文件复现的背书直接注入。
  const ROOT = fileURLToPath(U('./'));
  const cov = specCoverage({ manifest: bundle.manifest, report: bundle.report,
    outDir: OUT, root: ROOT, bundleProperty: bun });
  const covFuzz = fuzzSpecCoverage({ manifest: bundle.manifest, report: bundle.report,
    outDir: OUT, root: ROOT, bundleProperty: bun }, 48);
  writeFileSync(OUT + 'spec-coverage.json', cov.bytes);
  writeFileSync(OUT + 'coverage-check.json', canonicalize({
    kind: 'lac/coverage-check', version: '1.0', hash: cov.hash, pass: cov.pass,
    counts: cov.counts, checks: cov.checks, sections: cov.sections.map(x => ({ anchor: x.anchor,
      proxy: x.proxy, gates: x.gates.length, assertions: x.assertionRefs.length,
      evidence: x.evidence.length, suites: x.suitesFound.length })),
    targetCoverage: cov.targetCoverage,
    propertyTest: covFuzz,
    note: '规格覆盖矩阵与 6 类变异属性测试；引用不存在即红，非导出格式而是验收层产物',
  }) + '\n');
  check('规格覆盖矩阵：§17 章节 → 闸门 → 断言 → 盘上证据全链可复核',
    cov.pass && cov.checks.filter(c => c.pass).length === cov.checks.length
    && cov.sections.length >= 7 && cov.targetCoverage.length === 25
    && cov.checks.find(c => c.gate === 'spec-dedicated-repro-not-bypassed')?.pass
    && covFuzz.baseline && covFuzz.detected === covFuzz.cases && covFuzz.falsePositive === 0,
    `${cov.checks.length}/${cov.checks.length} 闸门 · ${cov.counts.sections} 章节 · ${cov.counts.gateRefs} gate 引用 · 变异 ${covFuzz.detected}/${covFuzz.cases}`);
  const ledger = evidenceLedger(OUT);
  writeFileSync(OUT + 'evidence-ledger.json', ledger.bytes);
  check('交付证据总账：盘上证据与合规表逐条对账 + 哈希复算',
    ledger.pass && ledger.files.length >= 8 && ledger.counts.hashPairs >= 4
    && ledger.checks.filter(c => c.pass).length === ledger.checks.length
    && existsSync(OUT + 'evidence-ledger.json'),
    `${ledger.checks.filter(c => c.pass).length}/${ledger.checks.length} 项 · ${ledger.files.length} 份证据 · ${ledger.counts.hashPairs} 对哈希`);

  const summary = { checks, ui: { bytes: uiOut.bytes.length, surfaces: 6, interactions: queue.toJSON().length },
    pptx: pptxOut.themeColors, lottie: { layers: lo.doc.layers.length, frames: lo.doc.op },
    print: { maxInk: lint.maxInk, gs: bundle.extra.print.ghostscript },
    probes: { ssimSame: sSame.metrics.ssim, ssimDiff: sDiff.metrics.ssim,
      variant: sSame.metrics.ssim_variant, pixels: sSame.metrics.ssim_pixels },
    externalValidation: bundle.extra.validate,
    generators: bundle.extra['generator-cas'], resolutionReport: res.report,
    vlm: { injected: true, modelVersion: stub.modelVersion, calls: stub.calls, verdictEntries: vlog.length,
      note: 'DeterministicVLMStub，仅验证调度与回放，非真实视觉模型' },
    propertyTests: { parallel: { cases: par.cases, steps: par.steps, violations: par.violations },
      bundle: { cases: bun.cases, files: bun.files, violations: bun.violations } },
    planner: { contract: hpPlan.planner.contract, accepted: hpPlan.planner.accepted,
      violations: hpPlan.planner.violations.map(v => v.code), fingerprint: fpA, fallback: hpPlan.planner.fallback },
    audit: { verify: trail.verify, timeline: trail.timeline, note: '独立内存事件日志，不写 events.ndjson' },
    uiSmoke: { pass: smoke.pass, checks: smoke.checks.length, browser: bundle.extra.ui.browser },
    compileFuzz: { cases: fc.cases, codes: fc.codes, violations: fc.violations, mutationKinds: fc.mutationKinds },
    modelFuzz: fm, lottiePlayer: bundle.extra.lottie.player,
    compliance: bundle.extra.compliance,
    specCoverage: { pass: cov.pass, hash: cov.hash, checks: cov.checks.length,
      sections: cov.sections.length, targets: cov.targetCoverage.length, fuzz: covFuzz.detected },
    evidenceLedger: { pass: ledger.pass, hash: ledger.hash, files: ledger.files.length },
    bundle: { targets: bundle.targets, reproducibility: bundle.reproducibility } };
  writeFileSync(OUT + 'summary.json', canonicalize(summary) + '\n');
  finish();

  function finish() {
    console.log('\n=== 汇总 ===');
    const failed = checks.filter(c => !c.ok);
    console.log(`${checks.length - failed.length}/${checks.length} 项通过`);
    if (failed.length) { console.log('未通过：' + failed.map(f => f.name).join(' / ')); process.exitCode = 1; }
    else console.log('v4 验收：决策面、适配器广度、印刷级链路、探针精度全链路跑通');
  }
}
main().catch(e => { console.error('\nFATAL', e); process.exitCode = 1; });
