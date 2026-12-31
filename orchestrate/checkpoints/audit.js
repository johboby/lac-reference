/**
 * 决策面审计闭环（§11.3 / README「下一步·决策面闭环」）：
 * 把 observations.json 里的观测留痕接进事件日志与异步审批队列的审计视图，
 * 让「警告在何时被谁处理」可回溯到 seq。
 *
 * 关键约束：审计日志是**独立的内存 EventLog**，不写入交付包的 events.ndjson，
 * 也不参与 IR 回放；时间线只输出到 observations.json 与决策面 HTML。
 * 否则会把非确定的处理时序污染进「字节级复现」的确定性交付文件。
 */
import { EventLog, NON_IR_OPS } from '../../core/log/index.js';
import { hashJson } from '../../core/ir/index.js';
import { InteractionQueue } from './index.js';

export const AUDIT_OPS = Object.freeze({ WARNING: 'gate.warning', DECISION: 'gate.decision' });
export const AUDIT_ACTORS = new Set(['system', 'agent', 'human', 'ci']);
const FIXED_TS = '2026-12-24T00:00:00Z';

export class AuditTrail {
  constructor(opts = {}) {
    this.clock = opts.clock || (() => FIXED_TS);
    this.log = opts.log || new EventLog({ clock: this.clock });
    this.queue = opts.queue || new InteractionQueue();
    this.actor = 'system';
  }

  /** 警告级闸门 → 入队（幂等）+ 写观测日志条目，并把 seq 回写到交互项 */
  observeWarnings(warnings = []) {
    const r = this.queue.enqueueGateWarnings(warnings);
    for (const it of r.created) {
      const e = this.log.append({ op: AUDIT_OPS.WARNING, actor: this.actor, result: 'warning',
        target: it.id, gate: it.payload.gate, reason: it.payload.reason,
        metrics: { severity: it.payload.severity || 'warning' }, irHash: null, tx: `tx_${it.id}` });
      it.observedSeq = e.seq;
    }
    return { ...r, observed: r.created.length, skippedCount: r.skipped.length };
  }

  /** 处理一条审批：写 decision 条目（引用 warning 的 seq），回填 resolvedSeq / decidedBy */
  resolve(itemId, decision, actor = 'human') {
    const it = this.queue.items.find(x => x.id === itemId);
    if (!it) return { ok: false, reason: 'unknown-item' };
    if (it.resolvedAt) return { ok: false, reason: 'already-resolved' };
    if (!AUDIT_ACTORS.has(actor)) return { ok: false, reason: 'invalid-actor' };
    const e = this.log.append({ op: AUDIT_OPS.DECISION, actor, result: 'pass',
      target: itemId, gate: it.payload?.gate || null, decision,
      observedSeq: it.observedSeq, metrics: {}, irHash: null, tx: `tx_${itemId}` });
    it.resolvedAt = this.clock();
    it.decision = decision;
    it.resolvedSeq = e.seq;
    it.decidedBy = actor;
    return { ok: true, entry: e, item: it };
  }

  /** 批量处理；decisions 为 { itemId: decision } 或 [{itemId, decision, actor}] */
  batch(decisions = {}, actor = 'human') {
    const list = Array.isArray(decisions) ? decisions
      : Object.entries(decisions).map(([itemId, decision]) => ({ itemId, decision, actor }));
    const resolved = [], rejected = [];
    for (const d of list) {
      const r = this.resolve(d.itemId, d.decision, d.actor || actor);
      (r.ok ? resolved : rejected).push({ itemId: d.itemId, ...(r.ok ? { seq: r.entry.seq } : { reason: r.reason }) });
    }
    return { resolved, rejected, count: resolved.length };
  }

  /** 审计视图：按 seq 排序，decision 通过 observedSeq 指回 warning */
  timeline() {
    return this.log.entries.filter(e => NON_IR_OPS.has(e.op)).map(e => ({
      seq: e.seq, ts: e.ts, actor: e.actor, op: e.op, gate: e.gate ?? null,
      itemId: e.target, reason: e.reason ?? null, decision: e.decision ?? null,
      observedSeq: e.observedSeq ?? null,
    }));
  }

  /** 自校验：每条 decision 可回溯到同 gate 的 warning，seq 严格递增，actor 合法 */
  verify() {
    const tl = this.timeline(), errs = [];
    const warnings = new Map();
    for (let i = 0; i < tl.length; i++) {
      const e = tl[i];
      if (i && e.seq <= tl[i - 1].seq) errs.push(`seq 非递增 @${e.seq}`);
      if (!AUDIT_ACTORS.has(e.actor)) errs.push(`非法 actor ${e.actor} @${e.seq}`);
      if (e.op === AUDIT_OPS.WARNING) warnings.set(e.seq, e);
      if (e.op === AUDIT_OPS.DECISION) {
        const w = warnings.get(e.observedSeq);
        if (!w) errs.push(`decision @${e.seq} 无法回溯到 warning`);
        else if (w.itemId !== e.itemId || w.gate !== e.gate) errs.push(`decision @${e.seq} 与 warning 不匹配`);
      }
    }
    return { pass: errs.length === 0, errors: errs, warnings: warnings.size,
      decisions: tl.filter(e => e.op === AUDIT_OPS.DECISION).length,
      pending: this.queue.pending.length };
  }

  toJSON() {
    const timeline = this.timeline();
    return { kind: 'lac/audit-trail', version: '1.0', note: '独立内存事件日志；不写入 events.ndjson，不参与 IR 回放与字节级复现比对',
      branch: this.log.branch, timeline, verify: this.verify(),
      queue: this.queue.toJSON().filter(i => i.observedSeq !== null),
      hash: hashJson(timeline) };
  }
}
