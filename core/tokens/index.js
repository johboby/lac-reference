import { canonicalize, hashJson, parseTokenSet } from '../ir/index.js';
import { parseColor, toHex } from '../render/color.js';

/** 受控 $type 枚举（DTCG Format Module 2025.10） */
export const DTCG_TYPES = new Set(['color', 'dimension', 'fontFamily', 'fontWeight', 'duration',
  'number', 'shadow', 'gradient', 'typography', 'transition', 'cubicBezier', 'strokeStyle', 'border']);
const VENDOR = 'com.lac';

/** 遍历 DTCG 树，产出 path → token（token/group 互斥：$value 视为 token，其余对象视为 group） */
function flatten(tree, prefix = '', out = {}) {
  if (!tree || typeof tree !== 'object' || Array.isArray(tree)) return out;
  if ('$value' in tree) {
    out[prefix] = { ...tree, path: prefix };
    return out;
  }
  for (const [k, v] of Object.entries(tree)) {
    if (k.startsWith('$')) continue;
    flatten(v, prefix ? prefix + '.' + k : k, out);
  }
  return out;
}
function deepMerge(dst, src) {
  for (const [k, v] of Object.entries(src || {})) {
    if (k.startsWith('$')) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && !('$value' in v)) {
      dst[k] = deepMerge({ ...(dst[k] || {}) }, v);
    } else dst[k] = structuredClone(v);
  }
  return dst;
}

export class TokenSet {
  /** layers: { base, <brand>, <mode>, <modifier>, component }，均为 DTCG 树 */
  constructor(layers = {}) { this.layers = structuredClone(layers); this.cache = new Map(); }
  static fromJSON(o) { return new TokenSet(o); }

  modeSpec(tokenSet) {
    const spec = parseTokenSet(tokenSet);
    return { ...spec, layers: ['base', spec.brand, spec.mode, ...spec.modifiers, 'component'] };
  }

  /** 模式合并：base → brand → mode → modifiers → component（后者覆盖同名令牌） */
  flat(tokenSet) {
    const spec = this.modeSpec(tokenSet);
    const merged = {};
    for (const key of spec.layers) if (this.layers[key]) deepMerge(merged, this.layers[key]);
    return flatten(merged);
  }
  tokenSetHash(tokenSet) {
    const spec = this.modeSpec(tokenSet);
    return hashJson({ tokenSet, layers: spec.layers.map(k => [k, this.layers[k] || null]) });
  }

  /** 引用解析：整串引用 / 链式引用 / 复合值内插；环检测 + 结果缓存 */
  resolve(ref, tokenSet, seen = []) {
    const key = `${ref}|${canonicalize(this.modeSpec(tokenSet))}|${this.tokenSetHash(tokenSet)}`;
    if (seen.length === 0 && this.cache.has(key)) return this.cache.get(key);
    if (seen.includes(ref)) throw new Error(`CycleError: ${[...seen, ref].join(' → ')}`);
    const flat = this.flat(tokenSet);
    const t = flat[ref];
    if (!t) throw new Error(`unknown token: ${ref}`);
    const interp = (v, chain) => {
      if (typeof v === 'string') {
        const full = /^\{([^}]+)\}$/.exec(v.trim());
        if (full) return this.resolve(full[1], tokenSet, chain);
        return v.replace(/\{([^}]+)\}/g, (_, r) => String(this.resolve(r, tokenSet, chain)));
      }
      if (Array.isArray(v)) return v.map(x => interp(x, chain));
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, interp(x, chain)]));
      return v;
    };
    const value = interp(t.$value, [...seen, ref]);
    if (seen.length === 0) this.cache.set(key, value);
    return value;
  }

  /** 只替换 IR 中的 {$ref}，返回普通 IR（不改输入、不进入渲染管线外的语义） */
  resolveGraph(graph, tokenSet) {
    const ir = structuredClone(typeof graph.toJSON === 'function' ? graph.toJSON() : graph);
    const walk = (v) => {
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object') {
        if ('$ref' in v && typeof v.$ref === 'string') return this.resolve(v.$ref, tokenSet);
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
      }
      return v;
    };
    ir.nodes = Object.fromEntries(Object.entries(ir.nodes || {}).map(([id, n]) => [id, walk(n)]));
    if (ir.canvas?.background && typeof ir.canvas.background === 'object') ir.canvas = walk(ir.canvas);
    return ir;
  }

  /** 逃逸追踪：裸值经 $extensions.lac / com.lac 标记；探索记录，交付阻断 */
  linter(tokenSet, mode = 'deliver') {
    const escapes = [];
    for (const [path, t] of Object.entries(this.flat(tokenSet))) {
      const ext = t.$extensions?.[VENDOR] || t.$extensions?.lac;
      if (ext?.source || ext?.escaped) escapes.push({ path, source: ext.source || 'unknown', ref: ext.ref || null });
    }
    const blocking = mode === 'deliver' && escapes.length > 0;
    return { pass: !blocking, blocking, mode, escapes,
      message: escapes.length ? `${escapes.length} 处裸值逃逸未提升为令牌：${escapes.map(e => e.path).join(', ')}` : '无逃逸' };
  }
  namingLinter(tokenSet) {
    const bad = Object.keys(this.flat(tokenSet)).filter(p => !/^[a-z0-9]+(\.[a-z0-9-]+)+$/.test(p));
    return { pass: bad.length === 0, bad, note: 'DTCG 命名：小写点分路径' };
  }
  toCss(tokenSet) {
    const rows = Object.values(this.flat(tokenSet)).map(t => {
      const v = this.resolve(t.path, tokenSet);
      return `  --${t.path.replace(/\./g, '-')}: ${typeof v === 'object' ? canonicalize(v) : v};`;
    });
    return `:root {\n${rows.join('\n')}\n}\n`;
  }

  /** 严格 DTCG 2025.10 导出：受控枚举、token/group 互斥、com.lac 扩展、结构化值 */
  strictDTCGReport(tokenSet, opts = {}) {
    const colorMode = opts.colorMode || 'hex';
    const flat = this.flat(tokenSet), tree = {}, colorFunctions = [];
    for (const [path, tok] of Object.entries(flat)) {
      const parts = path.split('.');
      let cur = tree;
      for (const p of parts.slice(0, -1)) { cur[p] = cur[p] || {}; cur = cur[p]; }
      const value = this.resolve(path, tokenSet);
      let $value = value;
      if (tok.$type === 'color') {
        if (colorMode === 'hex') $value = toHex(value);
        else if (/^oklch|^color\(/.test(String(value))) { colorFunctions.push(path); $value = toHex(value); }
      }
      if (tok.$type === 'shadow' && value && typeof value === 'object') {
        // 松散写法归一为结构化 shadow
        $value = Object.fromEntries(Object.entries(value).map(([k, v]) =>
          [k, /^(offset|blur|spread)/i.test(k) ? { value: parseFloat(v) || 0, unit: String(v).replace(/[\d.-]/g, '') || 'px' } : v]));
      }
      const node = { $type: tok.$type || 'color', $value };
      const ext = tok.$extensions?.[VENDOR] || tok.$extensions?.lac;
      if (ext) node.$extensions = { [VENDOR]: structuredClone(ext) };
      if (tok.$description) node.$description = tok.$description;
      cur[parts.at(-1)] = node;
    }
    return { tree, colorFunctions };
  }
  dtcgCompliance() {
    const errors = [];
    for (const [layer, tree] of Object.entries(this.layers)) {
      const flat = flatten(tree);
      for (const [path, t] of Object.entries(flat)) {
        if (t.$type && !DTCG_TYPES.has(t.$type)) errors.push(`${layer}:${path} 未受控 $type=${t.$type}`);
      }
    }
    return { spec: 'W3C DTCG Format Module 2025.10', vendor: VENDOR, pass: errors.length === 0,
      errors, warnings: ['$type 使用受控枚举；token/group 互斥由 $value 判定',
        'CSS Color 4 在 Swift/Compose/Flutter 无 transform 覆盖，默认编译期降级为 hex'] };
  }
  /** 令牌 patch（决议回写）：返回新 TokenSet，cache 全失效 */
  patch(ref, value) {
    const next = new TokenSet(structuredClone(this.layers));
    let cur = next.layers.component = next.layers.component || {};
    const parts = ref.split('.');
    for (const p of parts.slice(0, -1)) { cur[p] = cur[p] || {}; cur = cur[p]; }
    cur[parts.at(-1)] = { ...(cur[parts.at(-1)] || {}), $type: cur[parts.at(-1)]?.$type || 'color', $value: value };
    return next;
  }
}

export default TokenSet;
