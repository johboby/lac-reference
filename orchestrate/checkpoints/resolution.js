import { irHash } from '../../core/ir/index.js';
import { planFromIntent, dryRun } from '../planner/index.js';

const KINDS = new Set(['plan', 'variant', 'annotation', 'token', 'approval']);

export function validateResolution(res) {
  const errors = [];
  if (!res || res.kind !== 'lac/interaction-resolution') errors.push('kind 必须为 lac/interaction-resolution');
  if (res?.version !== '1.0') errors.push('version 必须为 1.0');
  if (!res?.irHash || !res?.tokenSet) errors.push('irHash / tokenSet 必填');
  if (!Array.isArray(res?.interactions)) errors.push('interactions 必须为数组');
  else for (const it of res.interactions) {
    if (!KINDS.has(it.kind)) errors.push(`未知交互类型 ${it.kind}`);
    if (!it.id || !it.payload || typeof it.payload !== 'object') errors.push(`${it.id}: payload 缺失`);
  }
  return { pass: errors.length === 0, errors, count: res?.interactions?.length ?? 0 };
}

/**
 * 决议 JSON → 六类落地（计划卡/变体/批注/锁/令牌 patch/审批）→ 下一轮规划。
 * 注释与锁只进顶层集合，不污染渲染像素（不变量 6）。
 */
export async function applyResolution(res, ctx = {}) {
  const check = validateResolution(res);
  if (!check.pass) return { ok: false, applied: [], rejected: check.errors.map(e => ({ reason: e })), report: check };
  if (ctx.graph && irHash(ctx.graph.toJSON()) !== res.irHash)
    return { ok: false, applied: [], rejected: [{ reason: 'irHash 与当前 IR 不一致，决议已过期' }], report: check };
  const graph = ctx.graph.clone();
  const applied = [], rejected = [], tokenPatches = [], approvals = [], constraints = [...(res.constraints || [])];
  let plan = ctx.plan ? structuredClone(ctx.plan) : null, tokens = ctx.tokens;
  let variants = ctx.variants, queue = ctx.queue;

  for (const it of res.interactions) {
    try {
      switch (it.kind) {
        case 'plan': {
          if (plan) {
            const patch = it.payload.params || {};
            for (const op of plan.ops || []) if (patch[op.id]) op.params = { ...(op.params || {}), ...patch[op.id] };
            if (it.payload.params && plan.nodes?.length) {
              const node = plan.nodes[0];
              if (patch[node.opId]) node.params = patch[node.opId];
            }
            plan.constraints = [...new Set([...(plan.constraints || []), ...(it.payload.constraints || constraints)])];
          }
          applied.push({ id: it.id, kind: 'plan', action: '计划卡参数/约束回写' });
          break;
        }
        case 'variant':
          applied.push({ id: it.id, kind: 'variant', action: it.payload.kind === 'merge' ? '合并变体' : '变体决议记录',
            selected: it.payload.selected || [] });
          break;
        case 'annotation': {
          if (it.payload.node) graph.addAnnotation(it.payload.node);
          if (it.payload.lock) graph.addLock(it.payload.lock);
          applied.push({ id: it.id, kind: 'annotation', action: it.payload.lock ? '锁定范围落地' : '批注落地' });
          break;
        }
        case 'token': {
          const { ref, value } = it.payload;
          if (!ref) throw new Error('token 决议缺 ref');
          tokenPatches.push({ ref, value, tokenSetHashBefore: tokens.tokenSetHash(res.tokenSet) });
          tokens = tokens.patch(ref, value);
          applied.push({ id: it.id, kind: 'token', action: '令牌 patch → 重编译（cache_key 失效）' });
          break;
        }
        case 'approval': {
          const batch = {};
          for (const id of it.payload.batch || []) batch[id] = { decision: it.payload.decision || 'approve' };
          const resolved = queue ? queue.batch(batch) : 0;
          if (it.payload.action === 'require-dynamic-font-subset') constraints.push('require-dynamic-font-subset');
          approvals.push({ id: it.id, decision: it.payload.decision, resolved });
          applied.push({ id: it.id, kind: 'approval', action: '异步审批队列批量处理' });
          break;
        }
        default: throw new Error(`未处理交互 ${it.kind}`);
      }
    } catch (e) { rejected.push({ id: it.id, reason: e.message }); }
  }

  const nextCtx = { ...ctx, graph, tokens, plan, queue, taste: ctx.taste };
  const nextPlan = await planFromIntent({ text: '决议回写后的下一轮规划：未解决批注进入规划' }, nextCtx);
  nextPlan.annotations = graph.annotations.filter(a => !a.resolved).map(a => a.id);
  nextPlan.constraints = [...new Set([...(nextPlan.constraints || []), ...constraints])];
  const dr = dryRun(nextPlan, nextCtx);
  const report = { kind: 'lac/resolution-report', version: '1.0', irHash: irHash(graph.toJSON()),
    tokenSet: res.tokenSet, applied, rejected, tokenPatches, approvals, constraints,
    nextPlan: { planId: nextPlan.planId, annotations: nextPlan.annotations, constraints: nextPlan.constraints },
    dryRun: { layers: dr.layers.length, locks: dr.locks.length, staticAsserts: dr.staticAsserts.length },
    note: '批注/锁不进入渲染；令牌 patch 使 cache_key 失效并触发重编译' };
  return { ok: rejected.length === 0, applied, rejected, graph, tokens, plan, queue, variants,
    tokenPatches, approvals, constraints, nextPlan, dryRun: dr, report };
}
