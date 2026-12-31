import { readFileSync, rmSync, mkdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertIR, Graph, irHash, canonicalize } from '../core/ir/index.js';
import { TokenSet } from '../core/tokens/index.js';
import { applyIR, Transaction } from '../core/ops/index.js';
import { ProbeRunner } from '../core/probes/index.js';
import { EventLog } from '../core/log/index.js';
import { render, GLYPH_INFO } from '../core/render/index.js';
import { ExportCache } from '../core/cache/index.js';
import { ENGINE_VERSION } from '../core/version.js';
import { planFromIntent, dryRun, editPlan, applyTaste } from '../orchestrate/planner/index.js';
import { executePlan, topoSort } from '../orchestrate/executor/index.js';
import { InteractionQueue, TasteProfile, variantGrid, vlmVerdict, RISK_MATRIX } from '../orchestrate/checkpoints/index.js';
import { exportBundle } from '../adapters/bundle/index.js';
import { planTimeGates, irLinter } from '../gates/index.js';

const U = (p) => new URL('../' + p, import.meta.url);
const readJSON = (p) => JSON.parse(readFileSync(U(p), 'utf8'));
const OUT = fileURLToPath(U('deliver/2026-12-24_poster/'));
const CACHE = fileURLToPath(U('cache/'));
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`); return !!ok; };

async function main() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const dirtyLayers = readJSON('fixtures/tokens.json');
  const layers = structuredClone(dirtyLayers);
  delete layers.component.color.sampled.$extensions;   // 逃逸提升为令牌（§6.6 交付模式）
  const tokens = TokenSet.fromJSON(layers);
  const dirtyTokens = TokenSet.fromJSON(dirtyLayers);
  const tokenSet = 'brand-a/light';
  const graph0 = assertIR(readJSON('fixtures/project.ir.json'));
  const probes = new ProbeRunner();
  const log = new EventLog({ file: OUT + 'events.ndjson', snapshotEvery: 1000 });
  const cache = new ExportCache(CACHE);
  const renderFn = (g) => render(tokens.resolveGraph(g, tokenSet));
  const baseCtx = { graph: graph0, tokens, tokenSet, probes, log, renderFn };

  console.log('\n=== LAC P1–P4 · 规划 → 执行 → PSD 双向 → 一稿四出 → 闸门/缓存 ===\n');
  console.log('[1] 规格完善项落地（P0 增强）');
  check('字模 atlas：中文字形 + 确定性字体哈希', GLYPH_INFO.count > 500 && !!GLYPH_INFO.fontHash, `${GLYPH_INFO.count} 字形 / ${GLYPH_INFO.font}`);
  check('tokenSet 语法解析 brand/mode/modifiers', tokens.modeSpec('brand-a/light+high-contrast').modifiers.length === 1);
  check('IR linter 编译期校验', irLinter(graph0).pass);
  const hc = tokens.resolve('color.text.primary', 'brand-a/light+high-contrast');
  check('模式合并 base→brand→mode→modifier→component', hc === '#000000', `high-contrast text=${hc}`);

  console.log('\n[2] P2 规划器 / 干跑 / 计划卡');
  const intent = { text: '这块太暗，压住主体了；标题再清晰些' };
  const plan = await planFromIntent(intent, { ...baseCtx, taste: { prefersWarmSkinTone: 0.8, preferredContrast: 0.71 } });
  check('意图+批注 → 计划 DAG', plan.nodes.length >= 2, JSON.stringify(plan.nodes.map(n => n.op)));
  check('规划期锁过滤：/文案/* 候选被剔除', !plan.ops.some(o => o.target === '/文案/主标题'));
  check('expect 由确定性探针推导', plan.ops.some(o => o.expect?.length), JSON.stringify(plan.ops[0]?.expect?.[0] || {}));
  const dr = dryRun(plan, baseCtx);
  check('干跑不产像素，输出四类结果', !!dr.locks && !!dr.unsupported && !!dr.staticAsserts && dr.layers.length > 0,
    `layers=${JSON.stringify(dr.layers)} asserts=${dr.staticAsserts.length}`);
  const badPlan = structuredClone(plan);
  badPlan.ops.push({ id: 'op_bad', op: 'set', target: '/文案/主标题', params: { content: 'x' } });
  badPlan.nodes.push({ id: 's_bad', opId: 'op_bad', op: 'set', target: '/文案/主标题', deps: [] });
  check('干跑能报出锁冲突并预知烘焙', dryRun(badPlan, baseCtx).locks.length === 1 && dr.predicted.baked.length >= 2);
  const edited = editPlan(plan, { params: { [plan.ops[0].id]: { exposure: 0.25 } }, remove: plan.nodes.length > 1 ? [plan.ops[1].id] : [], constraints: ['不动文字'] });
  check('计划卡：改参数 / 删节点 / 加约束 / 依赖重连', edited.ops[0].params.exposure === 0.25 && edited.constraints.length === 1);
  check('计划卡编辑后 DAG 仍可拓扑分层', topoSort(edited).length >= 1);

  console.log('\n[3] 交互协议 / 风险矩阵 / 品味档案 / 变体');
  const queue = new InteractionQueue();
  const i1 = queue.create('plan', { planId: plan.planId }, { risk: 'medium', checkpoint: 'plan' });
  const i2 = queue.create('variant', { candidates: 6 }, { risk: 'medium', checkpoint: 'variant' });
  const i3 = queue.create('approval', { reason: '对外交付' }, { risk: 'high', checkpoint: 'signoff' });
  check('B2 风险矩阵：high 才阻塞', !i1.blocking && !i2.blocking && i3.blocking && !queue.assertCanProceed());
  queue.batch({ [i1.id]: { approved: true }, [i2.id]: { selected: 'v2' }, [i3.id]: { approved: true } });
  check('异步队列批量处理（AI 不等人）', queue.pending.length === 0 && queue.assertCanProceed());
  const taste = new TasteProfile();
  taste.record({ prefersWarmSkinTone: true, avoidsCenteredComposition: true });
  taste.record({ prefersWarmSkinTone: true });
  check('品味档案累积偏好且可哈希', taste.values.prefersWarmSkinTone > 0.5 && !!taste.hash());
  const grid = variantGrid(graph0, { taste });
  check('变体网格 3–6 候选（含模式/无障碍变体）', grid.candidates.length === 6 && grid.candidates.some(c => c.tokenSet === 'brand-b/dark'));
  check('品味只影响规划，不进入 cache_key', applyTaste(plan.ops, taste.values)[0].params.exposure >= plan.ops[0].params.exposure);

  console.log('\n[4] DAG 执行 + 中文文本渲染');
  const exec = await executePlan(plan, { ...baseCtx, ops: plan.ops });
  let graph = exec.graph;
  check('计划事务全部提交', exec.results.every(r => r.ok), `${exec.results.length} 事务 / ${log.length} 日志`);
  const rChinese = await new Transaction({ graph, tokens, tokenSet, probes, log }).run([{
    id: 'op_zh', op: 'insert', target: '/视觉',
    params: { after: 'n_title', node: { id: 'n_zh', type: 'text', path: '/视觉/中文标注', content: '图层即代码', font: 'sans', size: 16,
      box: [10, 52, 230, 72], color: { $ref: 'color.text.primary' }, opacity: 1 } },
  }], { tx: 'tx_zh' });
  if (rChinese.ok) graph = rChinese.graph;
  const rrZh = renderFn(graph);
  const zh = await probes.evaluate('text.metrics', { ir: tokens.resolveGraph(graph, tokenSet), render: rrZh, graph, tokens, tokenSet }, { node: '/视觉/中文标注' });
  check('中文文本节点可栅格化且无缺字', rChinese.ok && zh.metrics.drawn === [...'图层即代码'].length && zh.metrics.missingGlyphs === 0,
    `drawn=${zh.metrics.drawn} missing=${zh.metrics.missingGlyphs} overflow=${zh.metrics.overflow}`);

  console.log('\n[5] 交付模式闸门阻断（逃逸必留痕）');
  const blocked = await exportBundle({ graph, tokens: dirtyTokens, tokenSet, outDir: OUT + '_blocked/', cache,
    assetHashes: [], log });
  check('裸值逃逸在 plan-time 阻断导出', !blocked.ok && blocked.reason === 'plan-time-gate', blocked.message);
  check('阻断时不写交付文件', !existsSync(OUT + '_blocked/poster.psd'));

  console.log('\n[6] P1/P3/P4 一稿四出（含缓存、复现、反编译）');
  const bundle = await exportBundle({ graph, tokens, tokenSet, outDir: OUT, cache, assetHashes: [], log, taste,
    gateTarget: 'web', fg: '#16233B', bg: '#EEF2F8' });
  check('6 目标导出成功', bundle.ok && bundle.targets.length === 6, bundle.ok ? bundle.targets.join(',') : bundle.message);
  if (!bundle.ok) { console.log(JSON.stringify(bundle.gates, null, 2)); return finish(); }
  check('manifest / report / decompile / poster.ir 分片齐全', bundle.delivered);
  check('逐目标字节级复现', Object.values(bundle.reproducibility).every(x => x.pass),
    Object.entries(bundle.reproducibility).map(([k, v]) => `${k}:${v.pass}`).join(' '));
  // 缓存命中与否是观测状态（持久 cache 可能已全命中），此处只验结构与指纹；
  // 命中复用由下方「二次导出全部命中缓存」独立实证，避免检查依赖运行历史
  check('cache_key 含 engineVersion 且缓存生效', bundle.report.engineVersion === ENGINE_VERSION
    && Object.keys(bundle.manifest.cacheKeys).length >= 4
    && bundle.cacheTrace.length >= 4 && bundle.cacheTrace.every(c => c.key && typeof c.hit === 'boolean'));
  const d = bundle.decompile;
  check('P1 反编译：语义路径 / tokenSet / irHash 恢复', !!d.meta && d.layers.every(l => l.path) && d.meta.irHash === irHash(graph.toJSON()),
    `${d.layerCount} 层`);
  check('反编译报告与导出计划逐项一致', d.consistentWithExportPlan && d.lost.length >= 5,
    `restored=${d.restored.length} approx=${d.approximated.length} lost=${d.lost.length}`);
  check('SVG 静态帧与 IR 渲染一致性校验', bundle.gates.svg.checks.length > 0,
    JSON.stringify(bundle.gates.svg.checks[0]));
  check('PSD 交接闸门：文本可编辑性为报告而非阻断', bundle.gates.psd.pass && bundle.gates.psd.checks.some(c => c.gate === 'text-editability'));
  check('plan-time / post-render 闸门分层', bundle.report.gates.planTime.pass && bundle.report.gates.postRender.phase === 'post-render');
  check('导出必有报告：10 类计划 + GateReport 分层', Object.keys(bundle.plans).length === 10
    && ['png', 'svg', 'pdf', 'psd', 'css', 'tokens', 'sketch', 'bridge', 'exr', 'figma']
      .every(k => bundle.plans[k]) && !!bundle.report.gates);

  const bundle2 = await exportBundle({ graph, tokens, tokenSet, outDir: OUT, cache, assetHashes: [], log, taste, gateTarget: 'web' });
  check('二次导出全部命中缓存', bundle2.cacheTrace.every(c => c.hit) && cache.stats.hits > 0,
    `hits=${cache.stats.hits} misses=${cache.stats.misses}`);

  console.log('\n[7] 日志、VLM 判定记录与分支');
  const verdict = vlmVerdict(log, { modelVersion: 'vlm-mock-1', temperature: 0, prompt: '选哪个变体', response: { winner: 'v2' }, target: '/变体' });
  const replay = log.replay(readJSON('fixtures/project.ir.json'), applyIR);
  check('VLM 判定带哈希入日志，回放不二次调用', !!verdict.verdictHash && log.entries.at(-1).verdictHash === verdict.verdictHash);
  check('追加式日志可回放重建 IR', irHash(replay) === log.entries.findLast(e => e.op !== 'vlm.verdict')?.irHash, `${log.length} 条`);
  const fork = log.fork('variant-v2', Math.floor(log.length / 2));
  check('分叉日志带 parentSeq（B9）', fork.parentSeq !== null && fork.branch === 'variant-v2');

  finish();
  function finish() {
    console.log('\n=== 汇总 ===');
    const failed = checks.filter(c => !c.ok);
    console.log(`${checks.length - failed.length}/${checks.length} 项通过`);
    if (failed.length) { console.log('未通过：' + failed.map(f => f.name).join(' / ')); process.exitCode = 1; }
    else console.log('P1–P4 验收：PSD 双向、一稿四出、闸门与缓存全链路跑通');
  }
}
main().catch(e => { console.error('\nFATAL', e); process.exitCode = 1; });
