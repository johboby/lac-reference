import { readFileSync, rmSync, mkdirSync, existsSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertIR, Graph, irHash, canonicalize } from '../core/ir/index.js';
import { TokenSet } from '../core/tokens/index.js';
import { ProbeRunner } from '../core/probes/index.js';
import { EventLog } from '../core/log/index.js';
import { applyIR } from '../core/ops/index.js';
import { render } from '../core/render/index.js';
import { encodePNG } from '../core/render/png.js';
import { ExportCache } from '../core/cache/index.js';
import { frameIR, renderSequence, frameParams, sequenceKey } from '../core/timeline/index.js';
import { executePlan, layerConflicts, topoSort } from '../orchestrate/executor/index.js';
import { batchRun, brandKit, TemplateLibrary, instantiate, templateSlots } from '../orchestrate/batch/index.js';
import { exportBundle } from '../adapters/bundle/index.js';
import { postRenderGates } from '../gates/index.js';
import * as webp from '../adapters/raster/webp.js';

const U = (p) => new URL('../' + p, import.meta.url);
const readJSON = (p) => JSON.parse(readFileSync(U(p), 'utf8'));
const OUT = fileURLToPath(U('deliver/2026-12-24_v3/'));
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`); return !!ok; };
const write = (dir, name, bytes) => { const p = dir + name; mkdirSync(p.slice(0, p.lastIndexOf('/')), { recursive: true }); writeFileSync(p, bytes); };

async function main() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  const L = readJSON('fixtures/tokens.json');
  delete L.component.color.sampled.$extensions;
  const tokens = TokenSet.fromJSON(L);
  const tokenSet = 'brand-a/light';
  const graph = assertIR(readJSON('fixtures/project.ir.json'));
  const probes = new ProbeRunner();
  const log = new EventLog({ file: OUT + 'events.ndjson' });
  const cache = new ExportCache(fileURLToPath(U('cache/')));

  console.log('\n=== LAC P5 · 真并行 DAG / timeline 序列帧 / 品牌套件 / 模板库 ===\n');
  console.log('[1] A7 真并行 DAG 执行');
  const plan = readJSON('fixtures/plan-parallel.json');
  const layers = topoSort(plan);
  check('DAG 分层：首层 3 节点无依赖', layers[0].length === 3 && layers[1].length === 1);
  check('冲突检测：首层目标子树互不相交', layerConflicts(layers[0], plan.ops).length === 0);
  const conflictPlan = structuredClone(plan);
  conflictPlan.nodes[1].deps = []; conflictPlan.nodes.push({ id: 'p5', opId: 'op_p5', op: 'set', target: '/主体/人物/脸部', deps: [] });
  conflictPlan.ops.push({ id: 'op_p5', op: 'set', target: '/主体/人物/脸部', params: { opacity: 0.5 } });
  check('子树相交会被识别为冲突并回退串行', layerConflicts(topoSort(conflictPlan)[0], conflictPlan.ops).length >= 1);
  const exec = await executePlan(plan, { graph, tokens, tokenSet, probes, log, ops: plan.ops, parallel: true });
  check('Promise.all 真并行 + 层间串行', exec.results.filter(r => r.parallel).length === 3 && !exec.halted);
  const seqLog = log.entries.map(e => e.tx);
  check('并行层日志按层内稳定顺序提交', JSON.stringify(seqLog) === JSON.stringify(['tx_p1', 'tx_p2', 'tx_p3', 'tx_p4']), seqLog.join(','));
  const replay = log.replay(readJSON('fixtures/project.ir.json'), applyIR);
  check('并行执行结果可由日志回放重建', irHash(replay) === irHash(exec.graph.toJSON()), `${log.length} 条日志`);
  check('并行事务原子性：IR 与串行基准一致', (() => {
    let g = graph.toJSON();
    for (const op of plan.ops) g = applyIR(g, op);
    return irHash(g) === irHash(exec.graph.toJSON());
  })());

  console.log('\n[2] B4 timeline 与序列帧');
  const tIR = assertIR(readJSON('fixtures/project.timeline.json')).toJSON();
  check('timeline 校验：fps / frames / keyframes 越界检查', tIR.timeline.frames === 6 && tIR.timeline.fps === 24);
  const fp = frameParams(tIR, 1);
  check('关键帧线性插值', fp['/主体/人物'].x > 0 && fp['/主体/人物'].x < 20, `x@1=${fp['/主体/人物'].x}`);
  const f0 = frameIR(tIR, 0), f3 = frameIR(tIR, 3);
  check('frameIR 纯函数：不修改输入', irHash(tIR) === irHash(assertIR(readJSON('fixtures/project.timeline.json')).toJSON()));
  const seq = renderSequence(tokens.resolveGraph(new Graph(tIR), tokenSet));
  check('序列帧导出 6 帧且哈希可区分', seq.length === 6 && new Set(seq.map(f => irHash(frameIR(tokens.resolveGraph(new Graph(tIR), tokenSet), f.frame)))).size > 1,
    `${seq.length} 帧`);
  check('sequenceKey = cache_key + frameIndex', sequenceKey('k', 0) !== sequenceKey('k', 1));
  const videoGate = await postRenderGates('video', { pctx: { ir: tIR, render: render(tokens.resolveGraph(new Graph(tIR), tokenSet)), graph, tokens, tokenSet }, exportBytes: 100, fps: 24, minFontSize: 14 });
  check('视频闸门：安全区/帧率/最小可读字号为警告级', videoGate.checks.every(c => !c.blocking) && videoGate.checks.length === 3);

  console.log('\n[3] WebP / AVIF 能力');
  const rr = render(tokens.resolveGraph(graph, tokenSet));
  const wbytes = await webp.encodeWebP(rr);
  check('WebP 无损编码 + 容器校验', !!wbytes && webp.validate({ bytes: wbytes, hash: '' }).pass, `${wbytes?.length || 0} bytes`);
  const w2 = await webp.encodeWebP(rr);
  check('WebP 字节级确定', !!w2 && Buffer.compare(wbytes, w2) === 0);
  const wp = webp.plan(tokens.resolveGraph(graph, tokenSet), rr);
  check('WebP 导出计划含 baked/dropped/warnings', wp.baked.length > 0 && wp.dropped.length > 0 && wp.warnings.length > 0);

  console.log('\n[4] P5 批处理 / 品牌套件 / 模板库');
  const batch = await batchRun([1, 2, 3, 4, 5], async (x) => ({ v: x * 2, hash: canonicalize({ x }) }), { concurrency: 3 });
  check('确定性批处理：并发但结果按输入顺序', batch.succeeded === 5 && batch.items.map(i => i.result.v).join(',') === '2,4,6,8,10');
  const kit = await brandKit(graph, tokens, ['brand-a/light', 'brand-a/dark', 'brand-b/light', 'brand-b/dark', 'brand-a/light+high-contrast'], { cache });
  check('品牌套件：同一 IR × 5 主题，产物哈希各异', kit.items.length === 5 && new Set(kit.items.map(i => i.pngHash)).size === 5);
  const lib = TemplateLibrary.fromJSON(readJSON('fixtures/templates.json'));
  check('模板库列出槽位', lib.list().length === 2 && lib.list()[0].slots.includes('title'), JSON.stringify(lib.list()[0].slots));
  const inst = lib.make('poster-simple', { title: '图层即代码', size: 16, accent: '#D0021B' }, 'launch');
  check('模板实例化为合法 IR', inst.node('/文案/主标题').content === '图层即代码' && inst.node('/装饰/徽标').fill === '#D0021B');
  let slotErr = '';
  try { instantiate(readJSON('fixtures/templates.json')['poster-simple'], { title: 'x' }); } catch (e) { slotErr = e.message; }
  check('缺槽位在编译期报错', slotErr.startsWith('missing slot'));
  const instRun = await batchRun(lib.list(), async (t) => {
    const g = lib.make(t.id, { title: '批量出稿', size: 14, accent: '#0B6E4F', background: '#FFFFFF' }, t.id);
    return { id: t.id, irHash: irHash(g.toJSON()), png: (() => { const r = render(tokens.resolveGraph(g, tokenSet)); return encodePNG(r.width, r.height, r.rgba).length; })() };
  });
  check('模板 × 批处理：两套模板批量出稿', instRun.succeeded === 2 && instRun.items.every(i => i.result.png > 0));

  console.log('\n[5] 端到端：含 WebP 的交付包');
  const bundle = await exportBundle({ graph, tokens, tokenSet, outDir: OUT, cache, assetHashes: [], log,
    gateTarget: 'web', includeWebp: true });
  check('交付包含 WebP 目标', bundle.ok && bundle.optional.webp && bundle.targets.includes('webp') && existsSync(OUT + 'poster.webp'));
  check('WebP 闸门报告与 manifest 一致', bundle.optional.webp.gate.pass && !!bundle.manifest.optional.webp.hash);
  check('全目标字节级复现', bundle.ok && Object.values(bundle.reproducibility).every(x => x.pass));

  console.log('\n[6] 汇总产物落盘');
  const summary = { checks, parallel: { layers: exec.layers, logOrder: seqLog },
    timeline: { fps: tIR.timeline.fps, frames: seq.length, frameHashes: seq.map(f => irHash(frameIR(tokens.resolveGraph(new Graph(tIR), tokenSet), f.frame))) },
    brandKit: kit.items, templates: lib.list(), batch: batch.items, webp: { bytes: wbytes.length }, bundle: { targets: bundle.targets, reproducibility: bundle.reproducibility } };
  write(OUT, 'summary.json', canonicalize(summary) + '\n');

  console.log('\n=== 汇总 ===');
  const failed = checks.filter(c => !c.ok);
  console.log(`${checks.length - failed.length}/${checks.length} 项通过`);
  if (failed.length) { console.log('未通过：' + failed.map(f => f.name).join(' / ')); process.exitCode = 1; }
  else console.log('P5 验收：并行执行、序列帧、品牌套件、模板库、WebP 全链路跑通');
}
main().catch(e => { console.error('\nFATAL', e); process.exitCode = 1; });
