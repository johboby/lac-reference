import { Graph, normalizePath, irHash } from '../ir/index.js';
import { render } from '../render/index.js';

/** 操作是纯函数：applyIR(ir, op) -> 新 IR，不修改输入 (spec §3 原则 2) */
export function applyIR(ir, op) {
  const next = structuredClone(ir);
  const find = (expr) => {
    const p = normalizePath(expr);
    return Object.values(next.nodes).find(n => normalizePath(n.path) === p || n.id === expr || n.id === p.slice(1));
  };
  const n = op.op === 'insert' ? null : find(op.target);
  if (op.op !== 'insert' && !n) throw new Error(`target not found: ${op.target}`);
  switch (op.op) {
    case 'set':
      Object.assign(n, structuredClone(op.params));
      break;
    case 'transform':
      n.transform = { ...(n.transform || {}), ...structuredClone(op.params) };
      break;
    case 'adjust': {
      // 目标非 adjust 节点时，在其上方创建非破坏调整层（保持纯函数语义）
      let adj = n.type === 'adjust' ? n : Object.values(next.nodes).find(x => x.type === 'adjust' && x.target === n.path);
      if (adj) adj.params = { ...(adj.params || {}), ...structuredClone(op.params) };
      else {
        const id = `n_adj_${Object.keys(next.nodes).length}`;
        adj = { id, type: 'adjust', path: `${n.path}/调整`, kind: 'exposure', target: n.path, params: structuredClone(op.params), opacity: 1 };
        next.nodes[id] = adj;
        const i = next.order.indexOf(n.id);
        next.order.splice(i + 1, 0, id);
      }
      break;
    }
    case 'insert': {
      const node = structuredClone(op.params.node);
      if (Object.values(next.nodes).some(x => normalizePath(x.path) === normalizePath(node.path))) throw new Error(`duplicate path: ${node.path}`);
      next.nodes[node.id] = node;
      const i = op.params.after ? next.order.indexOf(op.params.after) : -1;
      if (i >= 0) next.order.splice(i + 1, 0, node.id); else next.order.push(node.id);
      break;
    }
    case 'remove': {
      delete next.nodes[n.id];
      next.order = next.order.filter(x => x !== n.id);
      break;
    }
    case 'rename': {
      n.path = normalizePath(op.params.path);
      break;
    }
    default: throw new Error(`unsupported op: ${op.op}`);
  }
  return next;
}

/** 候选 IR 的渲染 + expect 求值 */
export function evaluate(graph, ctx) {
  const resolved = ctx.tokens.resolveGraph(graph, ctx.tokenSet);
  const rr = render(resolved);
  const pctx = { ir: resolved, render: rr, graph, tokens: ctx.tokens, tokenSet: ctx.tokenSet };
  return { pctx, render: rr };
}

/** 数值参数微调：按断言误差方向做有界自纠 (spec §7.4, 最多 3 次) */
function tweak(op, exps, results) {
  const candidate = structuredClone(op);
  const keys = Object.keys(candidate.params || {}).filter(k => typeof candidate.params[k] === 'number');
  if (!keys.length) return null;
  const i = results.findIndex(r => !r.pass);
  if (i < 0) return null;
  const exp = exps?.[i] || {};
  const v = results[i].metrics.value;
  let target = v;
  if (exp.between) target = (exp.between[0] + exp.between[1]) / 2;
  else if (exp.gte !== undefined && v < exp.gte) target = exp.gte * 1.02;
  else if (exp.lte !== undefined && v > exp.lte) target = exp.lte * 0.98;
  const err = target - v;
  if (Math.abs(err) < 1e-6) return null;
  const step = Math.sign(err) * Math.min(0.5, Math.max(0.05, Math.abs(err) * 1.5));
  const k = keys[0];
  candidate.params[k] = Math.round((candidate.params[k] + step) * 1000) / 1000;
  candidate.because = `${op.because || ''} [自纠 ${k}→${candidate.params[k]}]`.trim();
  return candidate;
}

export class Transaction {
  /** ctx: { graph, tokens, tokenSet, probes, log, applyIR? } */
  constructor(ctx) { this.ctx = ctx; }

  /** 事务边界即撤销边界；写入事件日志后才算提交 (spec §7.3) */
  async run(ops, meta = {}) {
    const { graph, tokens, tokenSet, probes, log } = this.ctx;
    const apply = this.ctx.applyIR || applyIR;
    const tx = meta.tx || `tx_${String(log.length + 1).padStart(3, '0')}`;
    const actor = meta.actor || 'agent';
    const beforeHash = irHash(graph.toJSON());

    // ① 规划期锁过滤：违反锁的 op 直接拒绝，IR 不动 (不变量 3)
    for (const op of ops) {
      const lk = graph.checkLock(op);
      if (!lk.allowed) return { ok: false, reason: 'lock-violation', lock: lk.lock, op, graph, logWritten: 0, message: `规划期拒绝：锁 ${lk.lock.id} 保护 ${op.target}` };
    }
    for (const op of ops) {
      if (op.risk === 'high' || op.requiresApproval) return { ok: false, reason: 'approval-required', op, graph, logWritten: 0, message: `高风险操作需显式批准：${op.id}` };
    }

    let candidate = graph.clone();
    const records = [];
    for (const op of ops) {
      let current = op, passed = false, results = [], attempts = 0;
      for (let attempt = 0; attempt <= 3; attempt++) {
        attempts = attempt;
        let trialIR;
        try { trialIR = apply(candidate.clone().toJSON(), current); } catch (e) {
          return { ok: false, reason: 'apply-error', op: current, graph, logWritten: 0, message: e.message };
        }
        const trialGraph = new Graph(trialIR);
        const { pctx } = evaluate(trialGraph, { tokens, tokenSet });
        results = [];
        for (const exp of current.expect || []) {
          try { results.push(await probes.expectation(exp, pctx)); }
          catch (e) {
            // 探针无法求值（如 region 指向已被 remove/rename 的路径）→ 计为失败，走自纠/人类决策，不抛出
            results.push({ pass: false, metrics: {}, detail: `probe-error: ${e.message}` });
          }
        }
        if (results.every(r => r.pass)) { candidate = trialGraph; passed = true; break; }
        if (attempt === 3) break;
        const t = tweak(current, op.expect, results);
        if (!t) break;
        current = t;
      }
      if (!passed) {
        // 自纠失败 → 升级为人类决策点；事务全回滚，IR 不变
        return { ok: false, reason: 'human-decision', op: current, graph, attempts, results, logWritten: 0,
          message: `expect 未通过且自纠 ${attempts} 次失败，升级为人类决策点` };
      }
      records.push({
        op: current.op, target: current.target, params: current.params,
        actor, tx, result: 'pass', because: current.because || '',
        metrics: Object.fromEntries(results.flatMap(r => Object.entries(r.metrics)).filter(([k, v]) => typeof v === 'number')),
        expectDetail: results.map(r => r.detail),
        irHash: irHash(candidate.toJSON()),
      });
    }

    // ② 原子提交：批量写日志后才返回新 IR；deferLog 交给调度器按层稳定排序后提交
    const written = this.ctx.deferLog ? records : log.commit(records, candidate.toJSON());
    return {
      ok: true, tx, graph: candidate, records: written, deferred: !!this.ctx.deferLog,
      beforeHash, afterHash: irHash(candidate.toJSON()),
      message: `事务 ${tx} ${this.ctx.deferLog ? '试算' : '提交'}：${ops.length} 个操作，${written.length} 条日志`,
    };
  }
}
