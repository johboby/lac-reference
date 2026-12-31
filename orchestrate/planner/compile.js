/**
 * 计划 DAG 的编译期校验（§P2 / 不变量 3）。
 * 独立模块，供规则式规划器出口与可插拔 provider 共用，避免循环依赖。
 * 任何提议都必须过这一层才能进入 DAG；违规一律编译期拒绝，不靠运行时兜底。
 */
import { PROBES, EXPECT_ALIASES } from '../../core/probes/index.js';

export const SUPPORTED_OPS = new Set(['set', 'transform', 'adjust', 'insert', 'remove', 'rename']);
export const RISKS = new Set(['low', 'medium', 'high']);
export const JUDGEMENTS = ['between', 'gte', 'lte', 'eq'];
/** 计划不得携带这些字段：否则外部提议可绕过确定性交付（伪造缓存键、夹带像素/IR） */
export const FORBIDDEN_PLAN_FIELDS = ['cacheKey', 'cache_key', 'ir', 'render', 'pixels', 'engineVersion'];

function finiteParams(v, at = 'params', errs = []) {
  if (typeof v === 'number' && !Number.isFinite(v)) errs.push(`${at} 含非有限数`);
  else if (Array.isArray(v)) v.forEach((x, i) => finiteParams(x, `${at}[${i}]`, errs));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) finiteParams(x, `${at}.${k}`, errs);
  else if (typeof v === 'function' || typeof v === 'symbol' || typeof v === 'bigint') errs.push(`${at} 含不可序列化值`);
  return errs;
}

/** 编译期校验：把「提议」变成「可执行计划」的唯一入口 */
export function compilePlan(plan, ctx = {}) {
  const violations = [];
  const bad = (code, detail, op = null) => violations.push({ code, detail, op: op?.id || null });
  if (!plan || typeof plan !== 'object' || Array.isArray(plan) || !Array.isArray(plan.ops)) {
    bad('malformed-plan', '计划须为含 ops 数组的对象');
    return { pass: false, violations, ops: [], checkedExpects: 0 };
  }
  for (const f of FORBIDDEN_PLAN_FIELDS) if (f in plan) bad('forbidden-field', `计划不得携带 ${f}（不得绕过确定性交付）`);
  const graph = ctx.graph;
  const ids = new Set();
  let checkedExpects = 0, checkedTargets = 0;
  for (const op of plan.ops) {
    if (!op || typeof op !== 'object' || !op.id || typeof op.op !== 'string') { bad('malformed-op', '操作须含 id / op'); continue; }
    if (ids.has(op.id)) bad('duplicate-op-id', `重复 id ${op.id}`, op);
    ids.add(op.id);
    if (!SUPPORTED_OPS.has(op.op)) bad('unknown-op', `不支持的操作 ${op.op}`, op);
    if (op.risk !== undefined && !RISKS.has(op.risk)) bad('invalid-risk', `风险等级 ${op.risk} 不在矩阵内`, op);
    for (const e of finiteParams(op.params || {})) bad('invalid-param', e, op);
    if (op.op === 'insert') {
      const node = op.params?.node;
      if (!node || !node.id || !node.path) bad('invalid-insert', 'insert 须提供 params.node{id,path}', op);
      else for (const e of finiteParams(node)) bad('invalid-param', e, op);
    } else if (typeof op.target !== 'string' || !op.target) bad('missing-target', 'target 须为语义路径字符串', op);
    else if (graph) {
      try {
        const r = graph.resolve(op.target);
        if (!r.node) bad('ambiguous-target', `${op.target} 解析为 ${r.nodes?.length || 0} 个节点`, op);
        else checkedTargets++;
      } catch (e) { bad('unknown-target', e.message, op); }
    }
    if (graph && op.target && !graph.checkLock(op).allowed) bad('lock-violation', `${op.op} @ ${op.target} 违反锁`, op);
    for (const ex of op.expect || []) {
      checkedExpects++;
      const pid = EXPECT_ALIASES[ex?.probe]?.[0] || ex?.probe;
      if (!pid || typeof pid !== 'string' || !PROBES[pid]) bad('nondeterministic-expect', `未知/非确定性探针 ${ex?.probe}`, op);
      else if (PROBES[pid].cost === 'vlm') bad('nondeterministic-expect', `${pid} 为感知探针，须走注入路由`, op);
      if (!JUDGEMENTS.some(k => ex[k] !== undefined)) bad('unjudgeable-expect', 'expect 须给出 between/gte/lte/eq 可判定阈值', op);
      if (ex.between !== undefined && (!Array.isArray(ex.between) || ex.between.length !== 2
        || !ex.between.every(x => typeof x === 'number' && Number.isFinite(x)) || ex.between[0] > ex.between[1]))
        bad('invalid-expect', 'between 须为升序二元组有限数', op);
    }
  }
  // DAG：依赖必须指向存在的节点且无环
  const nodes = plan.nodes || [];
  const byId = new Map(nodes.map(n => [n?.id, n]));
  for (const n of nodes) for (const d of n?.deps || []) if (!byId.has(d)) bad('dangling-dep', `${n.id} 依赖不存在的 ${d}`);
  const visiting = new Set(), visited = new Set();
  const cycle = (id) => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const d of byId.get(id)?.deps || []) if (cycle(d)) return true;
    visiting.delete(id); visited.add(id);
    return false;
  };
  for (const n of nodes) if (n?.id && cycle(n.id)) { bad('cyclic-dag', '计划 DAG 存在环'); break; }
  return { pass: violations.length === 0, violations, ops: plan.ops, checkedExpects, checkedTargets,
    checkedOps: ids.size, checkedNodes: nodes.length };
}
