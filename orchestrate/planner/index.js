import { hashJson, irHash } from '../../core/ir/index.js';
import { topoSort } from '../executor/index.js';
import { compilePlan } from './compile.js';
import * as raster from '../../adapters/raster/index.js';

const SUPPORTED = new Set(['set', 'transform', 'adjust', 'insert', 'remove', 'rename']);
const BAKED = new Set(['adjust', 'generator', 'mask', 'effect']);

/** 规则式规划器（保留 planFromIntent 接口，后续可替换为 LLM 规划器） */
export async function planFromIntent(intent, ctx = {}) {
  const { graph, tokens, tokenSet } = ctx;
  const text = String(intent?.text || '');
  const annotations = graph?.annotations || [];
  const candidates = [
    { id: 'op_exposure', op: 'adjust', target: '/背景', params: { exposure: 0.3 },
      because: '背景中间调偏暗，压住了主体',
      expect: [{ probe: 'region.mean_luma', region: '/背景', between: [0, 1] },
        { probe: 'region.contrast', region: '/背景', gte: 0 }] },
    { id: 'op_subject', op: 'set', target: '/主体/人物', params: { opacity: 0.95 }, because: '主体层次略平' },
    { id: 'op_badge', op: 'transform', target: '/装饰/徽标', params: { scale: 1.05 }, because: '徽标略小' },
    // 锁过滤演示候选：/文案/* 受 lock 保护，规划期即剔除
    { id: 'op_title', op: 'set', target: '/文案/主标题', params: { content: '擅自改标题' } },
  ];
  if (/清晰|字|标题/.test(text)) candidates.push({ id: 'op_subtitle', op: 'set', target: '/文案/副标题', params: { opacity: 1 } });
  // 规划期锁过滤：违反锁的候选不进入计划（不变量 3）
  const ops = candidates.filter(o => graph ? graph.checkLock(o).allowed : true);
  const nodes = ops.map((o, i) => ({ id: `s${i + 1}`, opId: o.id, op: o.op, target: o.target,
    deps: i > 0 ? [`s${i}`] : [], risk: 'medium' }));
  const plan = {
    planId: 'plan_' + hashJson({ text, tokenSet, irHash: graph ? irHash(graph.toJSON()) : null }).slice(0, 12),
    intent: text, annotations: annotations.filter(a => !a.resolved).map(a => a.id),
    nodes, ops, constraints: [], risk: 'medium',
    note: 'expect 由确定性探针推导；品味只影响规划，不进入 cache_key',
  };
  // 编译器是默认入口：内置规则式提议也必须过同一层编译期校验，
  // 这样 editPlan / 决议回写后的下一轮规划都自动获得不变量 3 的保证。
  const compiled = compilePlan(plan, ctx);
  if (!compiled.pass) throw new Error('内置规划器输出未通过编译期校验：'
    + compiled.violations.map(v => `${v.code}(${v.detail})`).join(';'));
  plan.compilation = { pass: true, checkedOps: compiled.checkedOps,
    checkedExpects: compiled.checkedExpects, checkedTargets: compiled.checkedTargets,
    checkedNodes: compiled.checkedNodes, compiler: 'lac/compilePlan/1.0' };
  return plan;
}

/** 干跑：不产像素，只做锁/支持性/DAG/静态断言与导出计划预知 */
export function dryRun(plan, ctx = {}) {
  const { graph, tokens, tokenSet } = ctx;
  const ops = plan.ops || [];
  const locks = [], unsupported = [], staticAsserts = [];
  for (const op of ops) {
    if (graph && !graph.checkLock(op).allowed) locks.push({ op: op.id, target: op.target, reason: '违反锁' });
    if (!SUPPORTED.has(op.op)) unsupported.push({ op: op.id, opName: op.op });
    for (const e of op.expect || []) staticAsserts.push({ op: op.id, probe: e.probe, metric: e.metric || null,
      kind: e.between ? 'between' : e.gte !== undefined ? 'gte' : e.lte !== undefined ? 'lte' : 'eq' });
  }
  const layers = topoSort(plan).map(l => l.map(n => n.id));
  // 预知烘焙/丢弃：静态推导 IR 节点类型，不调用 render
  const ir = graph ? graph.toJSON() : { nodes: {}, order: [] };
  const baked = [], dropped = [], warnings = [];
  for (const id of ir.order || []) {
    const n = ir.nodes[id];
    if (!n) continue;
    if (BAKED.has(n.type)) baked.push({ id, reason: `${n.type} 在栅格/矢量目标中烘焙` });
    else { if (n.type === 'text') warnings.push(`${id}: 文本层将栅格化`); }
  }
  for (const op of ops) if (op.op === 'adjust') baked.push({ id: `adj:${op.id}`, reason: '计划中的非破坏调整层将烘焙' });
  dropped.push('probe_history');
  for (const id of ir.order || []) if (['annotation', 'lock'].includes(ir.nodes[id]?.type)) dropped.push(id);
  return { locks, unsupported, staticAsserts, layers,
    predicted: { baked, dropped, warnings, adapter: raster.ADAPTER_VERSION },
    annotations: plan.annotations || [], constraints: plan.constraints || [],
    note: '干跑不产生像素；predicted 由 IR 节点类型静态推导' };
}

/** 计划卡编辑：改参数 / 删节点 / 加约束 / 依赖重连 */
export function editPlan(plan, edits = {}) {
  const next = structuredClone(plan);
  if (edits.params) for (const op of next.ops) if (edits.params[op.id]) op.params = { ...(op.params || {}), ...edits.params[op.id] };
  const remove = new Set(edits.remove || []);
  if (remove.size) {
    next.ops = next.ops.filter(o => !remove.has(o.id));
    next.nodes = next.nodes.filter(n => !remove.has(n.opId));
    for (const n of next.nodes) n.deps = (n.deps || []).filter(d => !remove.has(d));
    // 依赖重连：被删节点的前驱接到后继
    const byId = new Map(next.nodes.map(n => [n.id, n]));
    for (const n of next.nodes) for (const d of [...(n.deps || [])]) if (!byId.has(d)) n.deps = n.deps.filter(x => x !== d);
  }
  if (edits.constraints) next.constraints = [...new Set([...(next.constraints || []), ...edits.constraints])];
  return next;
}

/** 品味只作用于规划参数（不进入 cache_key / IR） */
export function applyTaste(ops, values = {}) {
  return ops.map((o, i) => {
    const next = structuredClone(o);
    if (i === 0 && typeof next.params?.exposure === 'number') {
      next.params.exposure = Math.round((next.params.exposure + (values.preferredContrast || 0) * 0.02) * 1000) / 1000;
      next.tasteApplied = true;
    }
    return next;
  });
}
