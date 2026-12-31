import { assertIR, Graph, hashJson, irHash, sha256Hex } from '../../core/ir/index.js';
import { render } from '../../core/render/index.js';
import { encodePNG } from '../../core/render/png.js';

/** 确定性批处理：并发执行，但结果严格按输入顺序返回 */
export async function batchRun(items, fn, opts = {}) {
  const concurrency = Math.max(1, opts.concurrency || 1);
  const out = new Array(items.length);
  let cursor = 0, failed = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const i = cursor++;
      try { out[i] = { index: i, input: items[i], result: await fn(items[i], i), ok: true }; }
      catch (e) { out[i] = { index: i, input: items[i], error: e.message, ok: false }; failed++; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return { succeeded: items.length - failed, failed, items: out, concurrency };
}

/** 品牌套件：同一 IR × 多主题，产物哈希可区分（令牌驱动，不改 IR） */
export async function brandKit(graph, tokens, tokenSets, opts = {}) {
  const items = [];
  for (const tokenSet of tokenSets) {
    const rr = render(tokens.resolveGraph(graph, tokenSet));
    const bytes = encodePNG(rr.width, rr.height, rr.rgba);
    items.push({ tokenSet, irHash: irHash(graph.toJSON()), tokenSetHash: tokens.tokenSetHash(tokenSet),
      pngHash: sha256Hex(bytes), bytes: bytes.length });
  }
  return { items, count: items.length, note: '主题切换只改语义令牌，IR 字节不变' };
}

export function templateSlots(template) {
  const slots = new Set();
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      if (typeof v.$slot === 'string') slots.add(v.$slot);
      else Object.values(v).forEach(walk);
    }
  };
  walk(template);
  return [...slots].sort();
}
export function instantiate(template, slots = {}, seed = null) {
  const needed = templateSlots(template);
  const merged = { ...(template.$slotDefaults || {}), ...slots };
  const missing = needed.filter(s => !(s in merged));
  if (missing.length) throw new Error(`missing slot: ${missing.join(', ')}`);
  const replace = (v) => {
    if (Array.isArray(v)) return v.map(replace);
    if (v && typeof v === 'object') {
      if (typeof v.$slot === 'string') return structuredClone(merged[v.$slot]);
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, replace(x)]));
    }
    return v;
  };
  const ir = replace(structuredClone(template));
  delete ir.$slotDefaults; // 模板元数据不进入 IR
  if (seed) ir.id = `${ir.id || 'template'}-${seed}`;
  return ir;
}

export class TemplateLibrary {
  constructor(templates) { this.templates = structuredClone(templates); }
  static fromJSON(o) { return new TemplateLibrary(o); }
  list() { return Object.keys(this.templates).map(id => ({ id, slots: templateSlots(this.templates[id]),
    nodes: Object.keys(this.templates[id].nodes || {}).length })); }
  has(id) { return !!this.templates[id]; }
  make(id, slots, seed = null) {
    if (!this.has(id)) throw new Error(`unknown template: ${id}`);
    return assertIR(instantiate(this.templates[id], slots, seed));
  }
  hash() { return hashJson(this.templates); }
}
