import { writeFileSync, existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { irHash, canonicalize } from '../ir/index.js';

/** 观测/判定类条目：进日志但不参与 IR 变换回放（§9 / §11.3 审计视图） */
export const NON_IR_OPS = new Set(['vlm.verdict', 'gate.warning', 'gate.decision']);

/** 追加式日志，不存"当前状态"；每 1000 条做一次 IR 全量快照 (spec §9) */
export class EventLog {
  constructor(opts = {}) {
    this.file = opts.file || null;
    this.snapshotEvery = opts.snapshotEvery || 1000;
    this.branch = opts.branch || 'main';
    this.parentSeq = opts.parentSeq ?? null;
    this.entries = [];
    this.snapshots = [];
    this.clock = opts.clock || (() => new Date('2026-12-23T00:00:00Z').toISOString());
    if (this.file) {
      mkdirSync(dirname(this.file), { recursive: true });
      if (existsSync(this.file)) this.entries = readFileSync(this.file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
    }
  }

  append(entry) {
    const e = {
      seq: this.entries.length + 1,
      ts: this.clock(),
      actor: 'agent',
      branch: this.branch,
      parentSeq: this.parentSeq,
      ...entry,
    };
    this.entries.push(e);
    if (this.file) appendFileSync(this.file, canonicalize(e) + '\n');
    return e;
  }
  /** 事务提交：一次性批量写入，才视为已提交 */
  commit(records, ir) {
    const written = records.map(r => this.append(r));
    if (this.entries.length % this.snapshotEvery === 0) this.snapshot(ir);
    return written;
  }
  snapshot(ir) {
    const s = { seq: this.entries.length, irHash: irHash(ir), ir };
    this.snapshots.push(s);
    if (this.file) writeFileSync(this.file + `.snap.${s.seq}.json`, canonicalize(s));
    return s;
  }
  fork(branchName, atSeq = this.entries.length) {
    const f = new EventLog({ file: null, branch: branchName, parentSeq: atSeq });
    f.entries = this.entries.slice(0, atSeq).map(e => ({ ...e }));
    f.snapshots = this.snapshots.filter(s => s.seq <= atSeq);
    return f;
  }
  /** 回放：从最近快照起按 tx 顺序重放 op（P0 用 applyOperation 注入） */
  replay(ir0, applyOperation, toSeq = this.entries.length) {
    const snap = [...this.snapshots].reverse().find(s => s.seq <= toSeq);
    let ir = snap ? structuredClone(snap.ir) : structuredClone(ir0);
    let from = snap ? snap.seq : 0;
    const txSeen = new Set();
    for (const e of this.entries.slice(from, toSeq)) {
      if (e.result !== 'pass' || NON_IR_OPS.has(e.op)) continue; // 判定/观测记录不参与 IR 回放
      const key = `${e.tx}:${e.seq}`;
      if (txSeen.has(key)) continue;
      txSeen.add(key);
      ir = applyOperation(ir, { op: e.op, target: e.target, params: e.params });
    }
    return ir;
  }
  historyOf(target) { return this.entries.filter(e => e.target === target); }
  get length() { return this.entries.length; }
  toJSON() { return { branch: this.branch, parentSeq: this.parentSeq, entries: this.entries, snapshots: this.snapshots.map(s => ({ seq: s.seq, irHash: s.irHash })) }; }
}
