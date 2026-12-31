import { hashJson } from '../../core/ir/index.js';

export const RISK_MATRIX = Object.freeze({
  low: { blocking: false, checkpoint: 'none' },
  medium: { blocking: false, checkpoint: 'review' },
  high: { blocking: true, checkpoint: 'signoff' },
});
const FIXED_TS = '2026-12-24T00:00:00Z';

/** §11.3 异步审批队列：仅 high 风险阻塞，AI 不等人 */
export class InteractionQueue {
  constructor() { this.items = []; }
  create(kind, payload = {}, meta = {}) {
    const risk = meta.risk || 'low';
    const it = { id: `it_${String(this.items.length + 1).padStart(3, '0')}`, kind, payload,
      risk, checkpoint: meta.checkpoint || RISK_MATRIX[risk].checkpoint,
      blocking: RISK_MATRIX[risk].blocking, createdAt: FIXED_TS, resolvedAt: null, decision: null,
      observedSeq: null, resolvedSeq: null, decidedBy: null };
    this.items.push(it);
    return it;
  }
  /** 返回本次新解决的数量（不是累计已解决数），供决议报告准确记账 */
  batch(decisions = {}) {
    let resolvedNow = 0;
    for (const it of this.items) {
      const d = decisions[it.id];
      if (d && !it.resolvedAt) { it.resolvedAt = FIXED_TS; it.decision = d; resolvedNow++; }
    }
    return resolvedNow;
  }
  get pending() { return this.items.filter(i => !i.resolvedAt); }
  assertCanProceed() { return this.pending.every(i => !i.blocking); }
  /** 警告级闸门 → 非阻塞 approval 交互；幂等去重，不写进交付文件 */
  enqueueGateWarnings(warnings = []) {
    const created = [], skipped = [];
    for (const w of warnings) {
      const key = `gate:${w.gate}`;
      if (this.items.some(i => i.payload?.source === 'post-render-gate' && i.payload?.gate === w.gate)) { skipped.push(key); continue; }
      const it = this.create('approval', { source: 'post-render-gate', gate: w.gate, reason: w.reason || w.note || '',
        severity: w.severity || 'warning' }, { risk: 'low', checkpoint: 'gate-warning' });
      created.push(it);
    }
    return { created, skipped };
  }
  toJSON() { return this.items.map(i => ({ ...i })); }
}

/** 品味档案：累积偏好，只影响规划，不进入 IR / cache_key */
export class TasteProfile {
  constructor(values = {}) { this.values = { ...values }; this.count = 0; }
  record(obs = {}) {
    for (const [k, v] of Object.entries(obs)) {
      const x = typeof v === 'boolean' ? (v ? 1 : 0) : Number(v) || 0;
      this.values[k] = Number((((this.values[k] || 0) * this.count + x) / (this.count + 1)).toFixed(6));
    }
    this.count++;
    return this.values;
  }
  hash() { return hashJson({ values: this.values, count: this.count }); }
}

/** 变体网格：模式 × 参数 × 无障碍，缩略图由 UI 层真实渲染 */
export function variantGrid(graph, opts = {}) {
  const taste = opts.taste?.values || {};
  const sets = ['brand-a/light', 'brand-b/dark', 'brand-a/dark', 'brand-b/light', 'brand-a/light+high-contrast', 'brand-a/print'];
  return { candidates: sets.map((tokenSet, i) => ({
    id: `v${i + 1}`, label: `变体 ${i + 1} · ${tokenSet}`, tokenSet,
    params: { exposure: [0, 0.25, -0.1, 0.35, 0.15, 0][i] + (taste.prefersWarmSkinTone || 0) * 0.02 },
    source: 'log-fork+mode-matrix', tasteApplied: !!(taste.prefersWarmSkinTone),
  })), note: '3–6 候选；品味只影响参数，不改变 IR 语义' };
}

/** VLM 判定记录：判定哈希入日志，回放时跳过 IR 变换 */
export function vlmVerdict(log, spec = {}) {
  const { modelVersion = 'unknown', temperature = 0, prompt = '', response = {}, target = 'canvas' } = spec;
  const verdictHash = hashJson({ modelVersion, temperature, prompt, response });
  const e = log.append({ op: 'vlm.verdict', target, result: 'pass', metrics: {}, irHash: null,
    params: { modelVersion, temperature, promptHash: hashJson(prompt), prompt },
    response, verdictHash, actor: 'vlm', tx: 'tx_vlm' });
  return { ...e, verdictHash };
}
