import { Graph, normalizePath, irHash } from '../../core/ir/index.js';
import { applyIR, Transaction } from '../../core/ops/index.js';
import { render } from '../../core/render/index.js';

/** Kahn 分层：同层节点保持 plan.nodes 的稳定顺序 */
export function topoSort(plan) {
  const nodes = plan.nodes || [], layers = [], done = new Set();
  let rest = nodes.slice();
  while (rest.length) {
    const layer = rest.filter(n => (n.deps || []).every(d => done.has(d)));
    if (!layer.length) throw new Error('topoSort: cycle in plan DAG');
    layers.push(layer);
    for (const n of layer) done.add(n.id);
    rest = rest.filter(n => !done.has(n.id));
  }
  return layers;
}

/** 目标子树相交检测：语义路径相同或互为祖先即冲突（A7 回退串行的依据） */
export function layerConflicts(nodes, ops) {
  const byId = new Map((ops || []).map(o => [o.id, o]));
  const targets = nodes.map(n => ({ id: n.id, op: byId.get(n.opId) || null }))
    .filter(x => x.op && x.op.target).map(x => ({ ...x, path: normalizePath(x.op.target) }));
  const out = [];
  for (let i = 0; i < targets.length; i++) for (let j = i + 1; j < targets.length; j++) {
    const a = targets[i].path, b = targets[j].path;
    if (a === b || b.startsWith(a + '/') || a.startsWith(b + '/'))
      out.push({ a: targets[i].id, b: targets[j].id, pathA: a, pathB: b, reason: '目标子树相交' });
  }
  return out;
}

function dirtyRect(graph, op) {
  try {
    const n = graph.node(op.target);
    return n.box || [0, 0, graph.canvas.width, graph.canvas.height];
  } catch { return [0, 0, graph.canvas.width, graph.canvas.height]; }
}

/**
 * DAG 分层执行：事务边界 = 一个 DAG 节点。
 * parallel=true 时同层用 Promise.all 真并行试算（deferLog），日志按层内稳定顺序批量提交；
 * 目标子树相交自动回退串行。
 */
export async function executePlan(plan, ctx) {
  const { tokens, tokenSet, probes, log } = ctx;
  let graph = ctx.graph;
  const layers = topoSort(plan);
  const results = [], dirtyRects = [];
  const byId = new Map((ctx.ops || plan.ops || []).map(o => [o.id, o]));
  let halted = false;
  for (let li = 0; li < layers.length; li++) {
    const layer = layers[li];
    const layerOps = layer.map(n => byId.get(n.opId)).filter(Boolean);
    const conflicts = layerConflicts(layer, ctx.ops || plan.ops || []);
    const canParallel = !!ctx.parallel && layer.length > 1 && conflicts.length === 0;
    if (canParallel) {
      // ① 真并行试算：每个事务基于同一层起点，deferLog 不写日志
      const trials = await Promise.all(layer.map(async (node, i) => {
        const tx = new Transaction({ graph, tokens, tokenSet, probes, log, deferLog: true });
        const r = await tx.run([layerOps[i]], { tx: 'tx_' + node.id, actor: 'agent' });
        return { node, op: layerOps[i], r, parallel: true };
      }));
      const failed = trials.find(t => !t.r.ok);
      if (failed) {
        results.push(...trials.map(t => ({ ...t.r, parallel: true, node: t.node.id })));
        halted = true; break;
      }
      // ② 层内稳定顺序：依次落地 IR 并批量提交日志（原子提交边界 = 一层）
      const records = [];
      for (const t of trials) {
        graph = new Graph(applyIR(graph.toJSON(), t.op));
        dirtyRects.push(dirtyRect(graph, t.op));
        records.push(...(t.r.records || []));
        results.push({ ...t.r, parallel: true, node: t.node.id });
      }
      log.commit(records, graph.toJSON());
    } else {
      for (let i = 0; i < layer.length; i++) {
        const node = layer[i], op = layerOps[i];
        if (!op) { halted = true; break; }
        const tx = new Transaction({ graph, tokens, tokenSet, probes, log });
        const r = await tx.run([op], { tx: 'tx_' + node.id, actor: 'agent' });
        results.push({ ...r, parallel: false, node: node.id });
        if (!r.ok) { halted = true; break; }
        graph = r.graph;
        dirtyRects.push(dirtyRect(graph, op));
      }
    }
    if (halted) break;
  }
  return { graph, results, layers: layers.map(l => l.map(n => n.id)), dirtyRects, halted,
    irHash: irHash(graph.toJSON()) };
}
