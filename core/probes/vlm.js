import { hashJson } from '../ir/index.js';
import { vlmVerdict } from '../../orchestrate/checkpoints/index.js';

/**
 * §8.3 感知探针的可插拔接口 + §8.3 调度铁律的可执行路由。
 * 默认引擎不注册 vlm.*（ProbeRunner 对未注册感知探针抛错，确保确定性优先）；
 * 注入 provider 后才启用。真实模型未接入，DeterministicVLMStub 只用于验证调度与回放复用。
 */
export const VLM_PROBES = ['vlm.describe', 'vlm.rank', 'vlm.check'];

/** Provider 契约：模型版本必须固化，否则判定哈希不可复现 */
export function validateProvider(p) {
  const errs = [];
  if (!p || !p.modelVersion) errs.push('modelVersion 必填');
  if (typeof p.temperature !== 'number') errs.push('temperature 必填');
  for (const k of VLM_PROBES.map(id => id.slice(4))) if (typeof p[k] !== 'function') errs.push(`缺少 ${k}`);
  return { pass: errs.length === 0, errors: errs };
}

/** 确定性 stub：答案由内容哈希驱动，仅用于证明「调度 + 判定哈希 + 回放复用」链路 */
export class DeterministicVLMStub {
  constructor(modelVersion = 'stub/1.0.0', temperature = 0) {
    this.modelVersion = modelVersion; this.temperature = temperature; this.calls = 0;
  }
  _answer(prompt) {
    this.calls++;
    const h = hashJson(prompt);
    return { pass: true, text: `确定性占位回答 ${h.slice(0, 8)}`, score: (parseInt(h.slice(0, 2), 16) % 100) / 100 };
  }
  describe(node) { return this._answer({ kind: 'describe', node }); }
  rank(candidates) { return this._answer({ kind: 'rank', candidates }); }
  check(annotation, render) { return this._answer({ kind: 'check', annotation, renderHash: hashJson(render?.meta || {}) }); }
}

/**
 * 把 provider 包装为 ProbeRunner 可用的探针集合。
 * - 同一 (modelVersion, temperature, promptHash) 的判定命中事件日志则复用，不二次调用；
 * - 每次真实调用写入一条带哈希的 vlm.verdict 记录（回放时跳过 IR 变换）。
 */
export function vlmProbes(provider, log, opts = {}) {
  const v = validateProvider(provider);
  if (!v.pass) throw new Error(`VLM provider 不合规: ${v.errors.join(', ')}`);
  if (!log) throw new Error('vlmProbes 需要 EventLog 以记录判定哈希');
  const verdicts = opts.verdicts || ((...a) => vlmVerdict(log, ...a));
  const promptOf = {
    'vlm.describe': (args) => ({ kind: 'describe', node: args.node ?? args.target ?? null }),
    'vlm.rank': (args) => ({ kind: 'rank', candidates: args.candidates ?? [] }),
    'vlm.check': (args) => ({ kind: 'check', annotation: args.annotation ?? null, renderHash: args.renderHash ?? null }),
  };
  const call = {
    'vlm.describe': (args) => provider.describe(args.node ?? args.target),
    'vlm.rank': (args) => provider.rank(args.candidates ?? []),
    'vlm.check': (args) => provider.check(args.annotation, args.render),
  };
  const out = {};
  for (const id of VLM_PROBES) out[id] = {
    id, cost: 'vlm',
    evaluate: async (ctx, args = {}) => {
      const prompt = promptOf[id](args);
      const promptHash = hashJson(prompt);
      const cached = log.entries.find(e => e.op === 'vlm.verdict'
        && e.params?.modelVersion === provider.modelVersion
        && e.params?.temperature === provider.temperature
        && e.params?.promptHash === promptHash);
      if (cached) return { pass: true, metrics: { reused: 1, score: 0, verdictHash: cached.verdictHash },
        detail: '命中判定哈希，复用既有 verdict（不二次调用模型）' };
      const response = await call[id](args);
      const rec = verdicts({ modelVersion: provider.modelVersion, temperature: provider.temperature,
        prompt, response, target: args.target || args.node || 'canvas' });
      return { pass: true, metrics: { reused: 0, score: Number(response?.score ?? 0), verdictHash: rec.verdictHash },
        detail: response?.text || 'vlm verdict recorded' };
    },
  };
  return out;
}

/** 注入到 ProbeRunner；保留全部确定性探针，顺序上确定性探针优先解析 */
export function attachVLM(runner, provider, log, opts = {}) {
  const probes = vlmProbes(provider, log, opts);
  runner.probes = { ...runner.probes, ...probes };
  return runner;
}

/**
 * §8.3 调度铁律：能用像素量的绝不用视觉模型。
 * 给出「哪些探针属于确定性优先」的机器可读清单，供编排器自检。
 */
export const DETERMINISTIC_FIRST = Object.freeze({
  geometry: ['element.bbox', 'layout.gap', 'layout.center_offset', 'text.metrics'],
  pixel: ['pixel.get', 'region.stats', 'region.contrast', 'region.edge_density', 'render.diff'],
  color: ['a11y.contrast', 'color.gamut'],
  perceptualOnly: VLM_PROBES,
});
export function enforceDispatch(runner, probeId) {
  if (VLM_PROBES.includes(probeId) && !runner.probes[probeId])
    return { allowed: false, reason: 'perceptual-probe-not-injected', fallback: DETERMINISTIC_FIRST };
  return { allowed: true, cost: runner.probes[probeId]?.cost || null };
}
