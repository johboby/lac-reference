/**
 * 可插拔规划器（§P2 增强）：LLM / 规则式都只是「提议者」，不是「编译器」。
 *
 * 核心不变量：外部规划器的输出必须过 compilePlan 的编译期校验才能进入 DAG；
 * 违反锁、引用不存在的语义路径、使用非确定性探针、DAG 有环或参数含 NaN 的计划一律拒绝，
 * 并留痕后回退到规则式规划器。规划器指纹只写进计划卡与审计留痕，
 * 不进入 cache_key / IR（与「品味只影响规划」同一口径）。
 */
import { hashJson } from '../../core/ir/index.js';
import { planFromIntent } from './index.js';
import { compilePlan } from './compile.js';
export { compilePlan, SUPPORTED_OPS, RISKS, JUDGEMENTS, FORBIDDEN_PLAN_FIELDS } from './compile.js';

export const PLANNER_CONTRACT = 'lac/planner-provider/1.0';

/** provider 契约：须声明模型/代码指纹，且只能 propose，不能直接改 IR 或写日志 */
export function validateProvider(p) {
  const errs = [];
  if (!p || typeof p.propose !== 'function') errs.push('provider.propose 必须是函数');
  if (typeof p.name !== 'string' || !p.name) errs.push('provider.name 必填');
  if (typeof p.modelVersion !== 'string' || !p.modelVersion) errs.push('provider.modelVersion 必填');
  if (!p.weightsHash && !p.codeHash) errs.push('provider 必须提供 weightsHash 或 codeHash（模型/代码变更须可追踪）');
  if (p.weightsHash && !/^[0-9a-f]{64}$/.test(p.weightsHash)) errs.push('weightsHash 必须是 sha256 hex');
  if (p.codeHash && !/^[0-9a-f]{64}$/.test(p.codeHash)) errs.push('codeHash 必须是 sha256 hex');
  return { pass: errs.length === 0, errors: errs };
}
export function plannerFingerprint(p) {
  return hashJson({ contract: PLANNER_CONTRACT, name: p.name, modelVersion: p.modelVersion,
    weightsHash: p.weightsHash || null, codeHash: p.codeHash || null });
}

/** 内置规则式 provider（默认实现，接口与 LLM provider 完全一致） */
export class RulePlannerProvider {
  constructor() {
    this.name = 'rule-planner';
    this.modelVersion = 'rule/1.0.0';
    this.codeHash = hashJson({ contract: PLANNER_CONTRACT, name: this.name, version: this.modelVersion,
      source: 'orchestrate/planner/index.js:planFromIntent' });
  }
  async propose(intent, ctx) { return planFromIntent(intent, ctx); }
}

/**
 * 用 provider 规划：propose → compilePlan（编译期闸门）→ 拒绝则留痕并回退规则式。
 * ctx.plannerFallback === false 时拒绝不回退，抛编译期错误（适合 CI 严格档）。
 */
export async function planWithProvider(intent, ctx = {}) {
  const provider = ctx.plannerProvider || new RulePlannerProvider();
  const pv = validateProvider(provider);
  const fingerprint = plannerFingerprint(provider);
  const audit = { contract: PLANNER_CONTRACT, provider: provider.name, modelVersion: provider.modelVersion,
    fingerprint, invoked: 0, accepted: false, fallback: null, violations: [], error: null };
  if (!pv.pass) {
    audit.error = 'provider-contract: ' + pv.errors.join('; ');
    if (ctx.plannerFallback === false) throw new Error(audit.error);
    const fb = await new RulePlannerProvider().propose(intent, ctx);
    return { ...fb, planner: { ...audit, fallback: 'rule-planner' } };
  }
  let proposed;
  audit.invoked = 1;
  try { proposed = await provider.propose(intent, ctx); }
  catch (e) { audit.error = `provider-invoke: ${e.message}`; proposed = null; }
  const compiled = compilePlan(proposed, ctx);
  if (compiled.pass) {
    audit.accepted = true;
    return { ...proposed, planner: { ...audit }, compilation: { pass: true, checkedOps: compiled.checkedOps,
      checkedExpects: compiled.checkedExpects, checkedTargets: compiled.checkedTargets, checkedNodes: compiled.checkedNodes } };
  }
  audit.violations = compiled.violations;
  if (ctx.plannerFallback === false) throw new Error('规划器输出未通过编译期校验：' + compiled.violations.map(v => v.code).join(','));
  const fb = await new RulePlannerProvider().propose(intent, ctx);
  const fbCompiled = compilePlan(fb, ctx);
  audit.fallback = 'rule-planner';
  return { ...fb, planner: { ...audit }, compilation: { pass: fbCompiled.pass,
    checkedOps: fbCompiled.checkedOps, checkedExpects: fbCompiled.checkedExpects,
    checkedTargets: fbCompiled.checkedTargets, checkedNodes: fbCompiled.checkedNodes,
    note: '外部提议被编译期拒绝，已回退内置规则式规划器；违规明细见 planner.violations' } };
}
