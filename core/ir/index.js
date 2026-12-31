import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/* ---------- Canonical JSON (RFC 8785-like, sorted keys) ---------- */
export function canonicalize(value) {
  // JSON.stringify(undefined)/NaN/Infinity 会返回 undefined，拼接后变成 "undefined" 之类的非法 JSON。
  // 交付文件必须始终是可解析的 JSON，此类值统一归一为 null（键序仍稳定）。
  if (value === undefined || (typeof value === 'number' && !Number.isFinite(value))
    || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonicalize(value[k])).join(',') + '}';
}
export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}
export function hashJson(value) {
  return sha256Hex(Buffer.from(canonicalize(value), 'utf8'));
}
export function irHash(ir) { return hashJson(ir); }

/* ---------- Minimal JSON Schema validator (draft 2020-12 subset) ---------- */
export function loadSchema(name) {
  return JSON.parse(readFileSync(new URL(`../../schema/${name}`, import.meta.url), 'utf8'));
}
export function validate(instance, schema, root = schema, at = '$') {
  const errs = [];
  const fail = (m) => errs.push(`${at}: ${m}`);
  if (schema.$ref) {
    const p = schema.$ref.split('/').filter(x => x !== '#');
    let s = root;
    for (const k of p) s = s[k];
    if (!s) fail(`unresolved $ref ${schema.$ref}`);
    else errs.push(...validate(instance, s, root, at));
    return errs;
  }
  if (schema.const !== undefined && canonicalize(instance) !== canonicalize(schema.const)) fail(`must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some(e => canonicalize(e) === canonicalize(instance))) fail(`not in enum ${JSON.stringify(schema.enum)}`);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const actual = Array.isArray(instance) ? 'array' : instance === null ? 'null' : typeof instance;
    const ok = types.some(t => t === actual || (t === 'integer' && typeof instance === 'number' && Number.isInteger(instance)) || (t === 'number' && actual === 'integer'));
    if (!ok) fail(`expected ${types.join('|')}, got ${actual}`);
  }
  if (typeof instance === 'number') {
    if (schema.minimum !== undefined && instance < schema.minimum) fail(`below minimum ${schema.minimum}`);
    if (schema.maximum !== undefined && instance > schema.maximum) fail(`above maximum ${schema.maximum}`);
  }
  if (typeof instance === 'string' && schema.pattern && !new RegExp(schema.pattern).test(instance)) fail(`does not match ${schema.pattern}`);
  if (Array.isArray(instance)) {
    if (schema.minItems !== undefined && instance.length < schema.minItems) fail(`fewer than ${schema.minItems} items`);
    if (schema.maxItems !== undefined && instance.length > schema.maxItems) fail(`more than ${schema.maxItems} items`);
    if (schema.uniqueItems && new Set(instance.map(canonicalize)).size !== instance.length) fail('items not unique');
    if (schema.items) instance.forEach((v, i) => errs.push(...validate(v, schema.items, root, `${at}[${i}]`)));
  }
  if (instance && typeof instance === 'object' && !Array.isArray(instance)) {
    for (const k of schema.required || []) if (!(k in instance)) fail(`missing required "${k}"`);
    for (const [k, sub] of Object.entries(schema.properties || {})) if (k in instance) errs.push(...validate(instance[k], sub, root, `${at}.${k}`));
    if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const k of Object.keys(instance)) if (!(k in (schema.properties || {})) && !k.startsWith('$')) errs.push(...validate(instance[k], schema.additionalProperties, root, `${at}.${k}`));
    }
  }
  // anyOf：至少一条分支通过即可
  if (schema.anyOf && schema.anyOf.length && !schema.anyOf.some(s => validate(instance, s, root, at).length === 0)) fail('no anyOf branch matched');
  for (const s of schema.allOf || []) errs.push(...validate(instance, s, root, at));
  if (schema.if) {
    const branch = validate(instance, schema.if, root, at).length === 0 ? schema.then : schema.else;
    if (branch) errs.push(...validate(instance, branch, root, at));
  }
  return errs;
}

/* ---------- Semantic path ---------- */
function globToRe(g) {
  return new RegExp('^' + g.split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
}
export function normalizePath(p) {
  if (!p.startsWith('/')) p = '/' + p;
  return p.replace(/\/+/g, '/').replace(/\/$/, '') || '/';
}

export class Graph {
  constructor(ir) {
    this.ir = structuredClone(ir);
    this.reindex();
  }
  reindex() {
    this.byPath = new Map();
    for (const n of Object.values(this.ir.nodes)) this.byPath.set(normalizePath(n.path), n);
  }
  get nodes() { return this.ir.nodes; }
  get order() { return this.ir.order; }
  get locks() { return this.ir.locks; }
  get annotations() { return this.ir.annotations; }
  get canvas() { return this.ir.canvas; }

  /** 精确匹配 → 通配符 → 唯一模糊匹配 → 报错 (spec §5.3) */
  resolve(expr) {
    const p = normalizePath(expr);
    const exact = this.byPath.get(p);
    if (exact) return { node: exact, match: 'exact' };
    if (p.includes('*')) {
      const re = globToRe(p);
      const hits = [...this.byPath.entries()].filter(([k]) => re.test(k)).map(([, v]) => v);
      if (hits.length === 0) throw new Error(`path not found (wildcard): ${p}`);
      return { nodes: hits, match: 'wildcard' };
    }
    const leaf = p.split('/').filter(Boolean).pop();
    const fuzzy = [...this.byPath.entries()].filter(([k]) => k.endsWith('/' + leaf) || k === leaf).map(([, v]) => v);
    if (fuzzy.length === 1) return { node: fuzzy[0], match: 'fuzzy' };
    if (fuzzy.length > 1) throw new Error(`ambiguous path: ${p} (${fuzzy.length} candidates)`);
    throw new Error(`path not found: ${p}`);
  }
  node(expr) {
    const r = this.resolve(expr);
    if (!r.node) throw new Error(`path resolves to multiple nodes: ${expr}`);
    return r.node;
  }
  id(expr) { return this.node(expr).id; }

  /** 锁检查：规划期即拒绝 (spec §5.5 / 不变量 3) */
  checkLock(op) {
    let targetPath;
    try { targetPath = this.resolve(op.target).node?.path ?? op.target; } catch { targetPath = op.target; }
    const tp = normalizePath(targetPath);
    for (const lk of this.locks) {
      const scoped = lk.scope.some(s => s === '*' || s === '/*' || globToRe(normalizePath(s)).test(tp));
      if (!scoped) continue;
      const rules = lk.ops || ['*'];
      // B7：先匹配 ! 例外（放行）→ 再匹配 * / 显式 op（拒绝）→ 默认放行
      const allowed = rules.some(r => r.startsWith('!') && r.slice(1) === op.op);
      if (allowed) continue;
      const denied = rules.includes('*') || rules.includes(op.op);
      if (denied) return { allowed: false, lock: lk };
    }
    return { allowed: true };
  }

  addNode(node, after) {
    if (this.byPath.has(normalizePath(node.path))) throw new Error(`duplicate path: ${node.path}`);
    this.ir.nodes[node.id] = node;
    const i = after ? this.ir.order.indexOf(after) : -1;
    if (i >= 0) this.ir.order.splice(i + 1, 0, node.id); else this.ir.order.push(node.id);
    this.reindex();
    return this;
  }
  removeNode(id) {
    delete this.ir.nodes[id];
    this.ir.order = this.ir.order.filter(x => x !== id);
    this.reindex();
    return this;
  }
  renamePath(expr, newPath) {
    const n = this.node(expr);
    n.path = normalizePath(newPath);
    this.reindex();
    return n;
  }
  /** §5.6：批注是下一轮规划的输入，不进入渲染管线 */
  addAnnotation(an) {
    if ((this.ir.annotations || []).some(a => a.id === an.id)) throw new Error(`duplicate annotation: ${an.id}`);
    if (!this.ir.annotations) this.ir.annotations = [];
    this.ir.annotations.push(structuredClone(an));
    return this;
  }
  /** §5.5：锁是硬约束，不参与渲染；规划器必须过滤违反锁的操作 */
  addLock(lk) {
    if ((this.ir.locks || []).some(l => l.id === lk.id)) throw new Error(`duplicate lock: ${lk.id}`);
    if (!this.ir.locks) this.ir.locks = [];
    this.ir.locks.push(structuredClone(lk));
    return this;
  }
  resolveAnnotation(id, resolution) {
    const a = (this.ir.annotations || []).find(x => x.id === id);
    if (!a) throw new Error(`unknown annotation ${id}`);
    a.resolved = true; if (resolution) a.resolution = resolution;
    return a;
  }
  clone() { return new Graph(this.ir); }
  toJSON() { return structuredClone(this.ir); }
}

/* ---------- tokenSet 语法 (B10) ---------- */
export const KNOWN_BRANDS = new Set(['brand-a', 'brand-b']);
export const KNOWN_MODES = new Set(['light', 'dark', 'print', 'high-contrast']);
export const KNOWN_MODIFIERS = new Set(['high-contrast']);
/** "<brand>/<mode>[+<modifier>...]" → ModeSpec；非法串在 assertIR 阶段报错 */
export function parseTokenSet(s) {
  if (typeof s !== 'string' || !/^[a-z0-9-]+\/[a-z0-9-]+(\+[a-z0-9-]+)*$/.test(s))
    throw new Error(`invalid tokenSet: ${s} (expected <brand>/<mode>[+modifier...])`);
  const [left, ...mods] = s.split('+');
  const [brand, mode] = left.split('/');
  if (KNOWN_BRANDS.has(brand) === false && brand !== 'base') throw new Error(`unknown brand in tokenSet: ${brand}`);
  if (!KNOWN_MODES.has(mode)) throw new Error(`unknown mode in tokenSet: ${mode}`);
  for (const m of mods) if (!KNOWN_MODIFIERS.has(m)) throw new Error(`unknown modifier in tokenSet: ${m}`);
  return { brand, mode, modifiers: mods, raw: s };
}

export function assertIR(ir) {
  const errs = validate(ir, loadSchema('ir.schema.json'));
  const declared = new Set(ir.order || []);
  for (const id of Object.keys(ir.nodes || {})) if (!declared.has(id)) errs.push(`nodes.${id}: missing from order[]`);
  for (const id of declared) if (!ir.nodes?.[id]) errs.push(`order: unknown node ${id}`);
  // B8：order 只列顶层节点；group.children 决定组内顺序，二者互斥
  const childIds = new Set();
  for (const n of Object.values(ir.nodes || {})) for (const c of n.children || []) {
    if (childIds.has(c)) errs.push(`children: ${c} 出现在多个 group 中`);
    childIds.add(c);
    if (declared.has(c)) errs.push(`children: ${c} 同时出现在 order 与 group.children`);
    if (!ir.nodes[c]) errs.push(`children: 未知节点 ${c}`);
  }
  // B10：tokenSet 语法在编译期校验，不留到渲染期
  try { parseTokenSet(ir.tokenSet); } catch (e) { errs.push(e.message); }
  // B4：timeline 可选，结构先行定义
  const tl = ir.timeline;
  if (tl) {
    if (!Number.isInteger(tl.fps) || tl.fps <= 0) errs.push('timeline.fps 必须为正整数');
    if (!Number.isInteger(tl.frames) || tl.frames < 1) errs.push('timeline.frames 必须为正整数');
    for (const k of tl.keyframes || []) if (!Number.isInteger(k.frame) || k.frame < 0 || k.frame >= (tl.frames || 0)) errs.push(`timeline.keyframes: frame ${k.frame} 越界`);
  }
  if (errs.length) throw new Error('IR schema violation:\n  ' + errs.join('\n  '));
  return new Graph(ir);
}
