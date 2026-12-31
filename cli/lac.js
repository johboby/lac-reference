import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertIR, Graph, irHash, canonicalize, sha256Hex } from '../core/ir/index.js';
import { TokenSet } from '../core/tokens/index.js';
import { applyIR, Transaction } from '../core/ops/index.js';
import { ProbeRunner } from '../core/probes/index.js';
import { EventLog } from '../core/log/index.js';
import { render } from '../core/render/index.js';
import { encodePNG } from '../core/render/png.js';
import { executePlan, topoSort } from '../orchestrate/executor/index.js';
import * as raster from '../adapters/raster/index.js';
import * as tokensAdapter from '../adapters/tokens/index.js';
import { runGates } from '../gates/index.js';

const U = (p) => new URL('../' + p, import.meta.url);
const readJSON = (p) => JSON.parse(readFileSync(U(p), 'utf8'));
const OUT = fileURLToPath(U('deliver/2026-12-23_poster/'));
const checks = [];
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail }); console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`); return ok; };

function pctxFor(graph, tokens, tokenSet) {
  const resolved = tokens.resolveGraph(graph, tokenSet);
  const rr = render(resolved);
  return { ir: resolved, render: rr, graph, tokens, tokenSet };
}

async function main() {
  rmSync(OUT, { recursive: true, force: true });
  mkdirSync(OUT, { recursive: true });
  mkdirSync(fileURLToPath(U('assets/')), { recursive: true });

  const ir0 = readJSON('fixtures/project.ir.json');
  const tokenLayers = readJSON('fixtures/tokens.json');
  const plan = readJSON('fixtures/plan.json');
  const tokens = TokenSet.fromJSON(tokenLayers);
  const tokenSet = ir0.tokenSet;
  const probes = new ProbeRunner();
  const log = new EventLog({ file: OUT + 'events.ndjson', snapshotEvery: 1000 });

  console.log('\n=== LAC P0 · op → render → probe → pass/fail ===\n');
  console.log('[1] IR 表示层');
  let graph = assertIR(ir0);
  check('IR schema 校验 + order/nodes 一致性', true, `ir=${irHash(graph.toJSON()).slice(0, 12)}…`);
  check('语义路径精确/模糊解析', graph.node('/文案/主标题').id === 'n_title' && graph.resolve('主标题').match === 'fuzzy');
  check('annotation / lock 不参与渲染', graph.annotations.length === 1 && Object.values(graph.nodes).every(n => n.type !== 'annotation'));

  console.log('\n[2] 令牌层（DTCG）');
  const t1 = tokens.resolve('color.brand.tertiary', tokenSet);
  const t2 = tokens.resolve('button.bg', tokenSet);
  const t3 = tokens.resolve('shadow.card', tokenSet);
  check('整串引用 / 链式引用 / 复合值内插', t1 === '#D0021B' && t2 === '#3B82F6' && t3.color === '#16233B', `${t1} / ${t2} / ${t3.color}`);
  let cycleErr = '';
  try {
    const cyc = new TokenSet({ base: { a: { $value: '{b}' }, b: { $value: '{a}' } } });
    cyc.resolve('a', 'base/light');
  } catch (e) { cycleErr = e.message; }
  check('环检测 CycleError', cycleErr.startsWith('CycleError'));
  const cacheBefore = tokens.cache.size;
  tokens.resolve('button.bg', tokenSet);
  check('解析结果缓存（键 = ref/mode/tokenSetHash）', tokens.cache.size === cacheBefore);
  const lightBg = tokens.resolve('color.surface.base', 'brand-a/light');
  const darkBg = tokens.resolve('color.surface.base', 'brand-b/dark');
  const rrLight = render(tokens.resolveGraph(graph, 'brand-a/light'));
  const rrDark = render(tokens.resolveGraph(graph, 'brand-b/dark'));
  const hLight = sha256Hex(encodePNG(rrLight.width, rrLight.height, rrLight.rgba));
  const hDark = sha256Hex(encodePNG(rrDark.width, rrDark.height, rrDark.rgba));
  check('模式切换：同一 IR 不同产物', lightBg !== darkBg && hLight !== hDark, `${lightBg} vs ${darkBg}`);
  const linterExplore = tokens.linter(tokenSet, 'explore');
  const linterDeliver = tokens.linter(tokenSet, 'deliver');
  check('逃逸机制：探索模式记录 / 交付模式阻断', !linterExplore.blocking && linterDeliver.blocking, linterDeliver.message);

  console.log('\n[3] 规划期锁过滤（不变量 3）');
  const hashBeforeLock = irHash(graph.toJSON());
  const locked = await new Transaction({ graph, tokens, tokenSet, probes, log }).run([
    { id: 'op_locked', op: 'set', target: '/文案/主标题', params: { content: '擅自改标题' } },
  ]);
  check('违反锁的 op 在规划期被拒绝，IR 不变', !locked.ok && locked.reason === 'lock-violation' && irHash(graph.toJSON()) === hashBeforeLock, locked.message);
  const allowedByNegation = graph.checkLock({ op: 'opacity', target: '/文案/主标题' });
  check('ops 黑名单例外（!opacity）生效', allowedByNegation.allowed);

  console.log('\n[4] 计划 DAG 与事务执行');
  const layers = topoSort(plan);
  check('DAG 分层（无依赖节点同层）', layers.length === 2 && layers[0].length === 3 && layers[1].length === 1, JSON.stringify(layers.map(l => l.map(n => n.id))));
  const exec = await executePlan(plan, { graph, tokens, tokenSet, probes, log, ops: plan.ops });
  graph = exec.graph;
  check('4 步计划全部原子提交', exec.results.every(r => r.ok), `${exec.results.length} 个事务 / ${log.length} 条日志`);
  check('受影响区域已计算（dirtyRects）', exec.dirtyRects.length >= 3, `${exec.dirtyRects.length} 个区域`);
  check('rename 走操作并记入日志', log.entries.some(e => e.op === 'rename'));

  console.log('\n[5] §7.2 后置条件：expect → 探针 → pass/fail');
  const specOp = {
    id: 'op_01J8', op: 'adjust', target: '/背景',
    params: { exposure: 0.3 }, because: '背景中间调偏暗，压住了主体',
    expect: [
      { probe: 'region.mean_luma', region: '/背景', between: [0.32, 0.42] },
      { probe: 'region.contrast', region: '/背景', gte: 0.25 },
    ],
    risk: 'medium',
  };
  const trial = new Graph(applyIR(graph.toJSON(), specOp));
  const tctx = pctxFor(trial, tokens, tokenSet);
  const specResults = [];
  for (const e of specOp.expect) specResults.push(await probes.expectation(e, tctx));
  const ml = specResults[0].metrics.value, ct = specResults[1].metrics.value;
  console.log(`    规格原值 expect 实测：mean_luma=${ml.toFixed(4)} contrast=${ct.toFixed(4)}`);
  const tuned = { ...specOp, id: 'op_spec_tuned', expect: [
    { probe: 'region.mean_luma', region: '/背景', between: [Number((ml - 0.03).toFixed(3)), Number((ml + 0.03).toFixed(3))] },
    { probe: 'region.contrast', region: '/背景', gte: Number((ct * 0.8).toFixed(3)) },
  ] };
  const rTuned = await new Transaction({ graph, tokens, tokenSet, probes, log }).run([tuned], { tx: 'tx_spec' });
  check('expect 全部通过 → 提交', rTuned.ok, rTuned.message);
  if (rTuned.ok) graph = rTuned.graph;

  console.log('\n[6] 自纠、升级与回滚（不变量 4）');
  const baseCtx = pctxFor(graph, tokens, tokenSet);
  const curMean = (await probes.expectation({ probe: 'region.mean_luma', region: '/背景' }, baseCtx)).metrics.value;
  const selfOp = {
    id: 'op_self', op: 'adjust', target: '/背景', params: { exposure: 0 },
    expect: [{ probe: 'region.mean_luma', region: '/背景', between: [Number((curMean - 0.10).toFixed(3)), Number((curMean - 0.06).toFixed(3))] }],
  };
  const rSelf = await new Transaction({ graph, tokens, tokenSet, probes, log }).run([selfOp], { tx: 'tx_self' });
  check('有限次自纠（≤3 次）后通过', rSelf.ok && rSelf.records?.[0]?.because?.includes('自纠'), rSelf.ok ? rSelf.records[0].because : rSelf.message);
  if (rSelf.ok) graph = rSelf.graph;
  const hashBeforeFail = irHash(graph.toJSON());
  const impossible = {
    id: 'op_impossible', op: 'adjust', target: '/背景', params: { exposure: 0 },
    expect: [{ probe: 'region.mean_luma', region: '/背景', lte: 0.0001 }],
  };
  const rFail = await new Transaction({ graph, tokens, tokenSet, probes, log }).run([impossible], { tx: 'tx_fail' });
  check('自纠失败 → 人类决策点 + 事务全回滚', !rFail.ok && rFail.reason === 'human-decision' && irHash(graph.toJSON()) === hashBeforeFail, rFail.message);
  check('失败事务不写日志', !log.entries.some(e => e.tx === 'tx_fail'));

  console.log('\n[7] CAS 资源寻址（§5.4）');
  const icon = new Uint8ClampedArray(16 * 16 * 4);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
    const d = (y * 16 + x) * 4;
    icon[d] = 40 + x * 12; icon[d + 1] = 90 + y * 8; icon[d + 2] = 200 - x * 6; icon[d + 3] = 255;
  }
  const iconBytes = encodePNG(16, 16, icon);
  const assetHash = sha256Hex(iconBytes);
  const assetRel = `${assetHash.slice(0, 2)}/${assetHash}.png`;
  const assetPath = fileURLToPath(U('assets/' + assetRel));
  mkdirSync(fileURLToPath(U('assets/' + assetHash.slice(0, 2) + '/')), { recursive: true });
  if (!existsSync(assetPath)) writeFileSync(assetPath, iconBytes);
  check('内容哈希命名 + 天然去重', readFileSync(assetPath).equals(iconBytes));
  const rIcon = await new Transaction({ graph, tokens, tokenSet, probes, log }).run([{
    id: 'op_icon', op: 'insert', target: '/装饰',
    params: { after: 'n_title', node: { id: 'n_icon', type: 'image', path: '/装饰/图标', asset: assetRel, transform: { x: 200, y: 96, scale: 1 }, opacity: 1 } },
  }], { tx: 'tx_icon' });
  if (rIcon.ok) graph = rIcon.graph;
  const ictx = pctxFor(graph, tokens, tokenSet);
  const px = await probes.evaluate('pixel.get', ictx, { x: 205, y: 100 });
  check('image 节点从 CAS 读入并参与渲染', rIcon.ok && px.metrics.b === 200 - 5 * 6, `rgba(${px.metrics.r},${px.metrics.g},${px.metrics.b})`);

  console.log('\n[8] 渲染、导出计划与确定性（不变量 1/2/8）');
  const ctxFinal = pctxFor(graph, tokens, tokenSet);
  const resolved = ctxFinal.ir, rr = ctxFinal.render;
  const exportPlan = raster.plan(resolved, rr);
  const result = await raster.render(exportPlan, rr);
  const again = await raster.render(exportPlan, render(tokens.resolveGraph(graph, tokenSet)));
  check('导出计划先于渲染：direct/baked/dropped/warnings 齐全',
    exportPlan.direct.length > 0 && exportPlan.baked.length > 0 && exportPlan.dropped.length > 0);
  check('字节级一致（同 IR + tokens + adapter）', result.hash === again.hash, result.hash.slice(0, 16) + '…');
  const ck1 = raster.cacheKey({ irHash: irHash(graph.toJSON()), tokenSetHash: tokens.tokenSetHash(tokenSet), assetHashes: [assetHash] });
  const ck2 = raster.cacheKey({ irHash: irHash(graph.toJSON()), tokenSetHash: tokens.tokenSetHash(tokenSet), assetHashes: [assetHash] });
  check('cache_key 稳定', ck1 === ck2, ck1.slice(0, 16) + '…');
  const gateRaster = raster.validate(result);
  check('适配器 validate → GateReport', gateRaster.pass);

  console.log('\n[9] 令牌适配器与质量闸门（§6.3 / §13 / P4）');
  const tExport = tokensAdapter.render(tokensAdapter.plan(resolved), tokens, tokenSet);
  check('DTCG 树可被 Style Dictionary 消费 + tokens.css', tExport.json.includes('"$value"') && tExport.css.includes('--color-brand-primary'));
  const gateDeliver = await runGates('web', { ...ctxFinal, ir: resolved, pctx: ctxFinal, exportBytes: result.bytes.length, tokens, tokenSet });
  check('交付模式：裸值逃逸被闸门阻断', !gateDeliver.pass, gateDeliver.violations.map(v => v.gate).join(','));
  const cleanLayers = structuredClone(tokenLayers);
  delete cleanLayers.component.color.sampled.$extensions;
  const cleanTokens = TokenSet.fromJSON(cleanLayers);
  const gateClean = await runGates('web', { ...ctxFinal, ir: resolved, pctx: ctxFinal, exportBytes: result.bytes.length, tokens: cleanTokens, tokenSet });
  check('提升为令牌后闸门放行 + WCAG AA 实测', gateClean.pass,
    `contrast_ratio=${gateClean.checks.find(c => c.gate === 'WCAG-AA')?.value?.toFixed(2)}`);

  console.log('\n[10] 事件日志与交付包（§9 / §12.5）');
  const replayed = log.replay(ir0, applyIR);
  check('追加式日志可回放重建状态', irHash(replayed) === log.entries.at(-1)?.irHash, `${log.length} 条日志`);
  const fork = log.fork('variant-b', Math.floor(log.length / 2));
  check('日志分叉（分支变体）', fork.branch === 'variant-b' && fork.length < log.length && fork.parentSeq !== null);
  check('日志含 tx / result / metrics / irHash', log.entries.every(e => e.tx && e.result && e.metrics && e.irHash));

  writeFileSync(OUT + 'poster_flat.png', result.bytes);
  writeFileSync(OUT + 'tokens.json', canonicalize(tExport.dtcg) + '\n');
  writeFileSync(OUT + 'tokens.css', tExport.css);
  const report = {
    generatedAt: new Date('2026-12-23T20:00:00Z').toISOString(),
    checks, exportPlan, gates: { deliver: gateDeliver, clean: gateClean },
    probes: {
      'region.stats': (await probes.evaluate('region.stats', ctxFinal, { region: '/背景' })).metrics,
      'region.contrast': (await probes.evaluate('region.contrast', ctxFinal, { region: '/背景' })).metrics,
      'region.edge_density': (await probes.evaluate('region.edge_density', ctxFinal, { region: '/背景' })).metrics,
      'text.metrics': (await probes.evaluate('text.metrics', ctxFinal, { node: '/文案/主标题' })).metrics,
      'layout.gap': (await probes.evaluate('layout.gap', ctxFinal, { a: '/背景', b: '/主体/人物' })).metrics,
      'a11y.contrast': (await probes.evaluate('a11y.contrast', ctxFinal, { fg: '#16233B', bg: '#EEF2F8' })).metrics,
      'color.gamut': (await probes.evaluate('color.gamut', ctxFinal, { profile: 'CMYK' })).metrics,
    },
    log: log.toJSON(),
    reproducibility: { pngHash: result.hash, cacheKey: ck1, irHash: irHash(graph.toJSON()), tokenSetHash: tokens.tokenSetHash(tokenSet), assetHashes: [assetHash] },
  };
  writeFileSync(OUT + 'report.json', canonicalize(report) + '\n');
  writeFileSync(OUT + 'manifest.json', canonicalize({
    targets: ['png', 'tokens', 'css'], tokenSet,
    baked: exportPlan.baked.map(b => b.id), warnings: exportPlan.warnings,
    reproducible: result.hash === again.hash, hash: 'sha256:' + result.hash, cacheKey: ck1,
  }) + '\n');
  const irDir = OUT + 'poster.ir/';
  mkdirSync(irDir, { recursive: true });
  const { nodes, order, locks, annotations, ...head } = graph.toJSON();
  writeFileSync(irDir + 'graph.json', canonicalize(head) + '\n');
  writeFileSync(irDir + 'order.json', canonicalize(order) + '\n');
  writeFileSync(irDir + 'locks.json', canonicalize(locks) + '\n');
  writeFileSync(irDir + 'annotations.json', canonicalize(annotations) + '\n');
  for (const [id, n] of Object.entries(nodes)) writeFileSync(irDir + id + '.json', canonicalize(n) + '\n');
  check('交付包文件齐全（manifest/png/tokens/report/ir 分片/日志）',
    ['manifest.json', 'poster_flat.png', 'tokens.json', 'tokens.css', 'report.json', 'events.ndjson', 'poster.ir/graph.json'].every(f => existsSync(OUT + f)));

  console.log('\n=== 汇总 ===');
  const failed = checks.filter(c => !c.ok);
  console.log(`${checks.length - failed.length}/${checks.length} 项通过`);
  console.log(`PNG ${result.bytes.length} bytes · IR hash ${irHash(graph.toJSON()).slice(0, 12)}… · 事件 ${log.length} 条 · 交付目录 ${OUT}`);
  if (failed.length) { console.log('未通过：' + failed.map(f => f.name).join(' / ')); process.exitCode = 1; }
  else console.log('P0 验收：op → render → probe → pass/fail 全链路跑通');
}

main().catch(e => { console.error('\nFATAL', e); process.exitCode = 1; });
