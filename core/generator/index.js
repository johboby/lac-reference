import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { atomicWrite } from '../atomic.js';
import { hashJson, sha256Hex } from '../ir/index.js';
import { parseColor } from '../render/color.js';

/**
 * A9 收口：generator 节点与「同输入同输出」的冲突以「模型指纹 + 内容寻址」解决。
 * 引擎注册表把「引擎实现 / 版本 / 算法 / 权重哈希」固化为 modelHash；
 * 生成结果按 modelHash 进 CAS，回放与复现无需重跑模型。
 */
export const GENERATOR_ENGINES = {
  'proc-noise': {
    version: '1.0.0',
    algorithm: 'lcg-1664525 / step2 / threshold0.55 / alpha=0.6*f',
    weightsHash: null,           // 真实模型接入时填权重文件哈希
    codeHash: sha256Hex(Buffer.from('lcg-1664525:step2:threshold0.55:alpha0.6f', 'utf8')),
    kind: 'deterministic-procedural',
  },
};

/**
 * 注册外部生成引擎（真实模型）：必须给出可复现的 weightsHash 或 codeHash。
 * 可选 `render(node, w, h)` 是真实模型的像素接入点：返回 { rgba, width, height }。
 * 不提供时回退内置程序化 lcg 引擎（确定性 stub），便于无模型环境复现链路。
 * 注意：render 是函数，不进 engineFingerprints / ENGINE_VERSION；模型身份由权重哈希承载。
 */
export function registerEngine(name, spec) {
  if (!name || !spec?.version) throw new Error('registerEngine 需要 name 与 version');
  if (!spec.weightsHash && !spec.codeHash) throw new Error('生成引擎必须提供 weightsHash 或 codeHash');
  if (spec.render !== undefined && typeof spec.render !== 'function') throw new Error('render 须为函数');
  GENERATOR_ENGINES[name] = { kind: 'external-model', weightsHash: null, codeHash: null, ...spec };
  return GENERATOR_ENGINES[name];
}

/** 注销引擎（测试隔离 / 模型热切换）；不存在时返回 false */
export function unregisterEngine(name) {
  if (!(name in GENERATOR_ENGINES)) return false;
  delete GENERATOR_ENGINES[name];
  return true;
}

export const engineFingerprints = () => Object.fromEntries(Object.entries(GENERATOR_ENGINES)
  .map(([k, v]) => [k, { version: v.version, algorithm: v.algorithm || null, codeHash: v.codeHash, weightsHash: v.weightsHash }]));

/** 单个 generator 节点的模型指纹：引擎实现 + 版本 + seed + 参数 + 渲染区域 */
export function generatorModelHash(node) {
  const e = GENERATOR_ENGINES[node.engine || 'proc-noise'];
  if (!e) throw new Error(`unknown generator engine: ${node.engine}`);
  return sha256Hex(Buffer.from(hashJson({
    engine: node.engine || 'proc-noise',
    engineVersion: e.version, algorithm: e.algorithm || null,
    codeHash: e.codeHash, weightsHash: e.weightsHash,
    seed: node.seed ?? 1, params: node.params || {}, box: node.box || null,
    prompt: node.prompt || '',
  }), 'utf8'));
}

/** IR 中所有生成节点的 CAS 清单（不参与渲染，只作为交付契约） */
export function collectGenerators(ir) {
  return (ir.order || []).map(id => ir.nodes[id]).filter(n => n && n.type === 'generator').map(n => {
    const modelHash = generatorModelHash(n);
    return { id: n.id, path: n.path, engine: n.engine || 'proc-noise', version: GENERATOR_ENGINES[n.engine || 'proc-noise'].version,
      seed: n.seed ?? 1, modelHash, casPath: `assets/${modelHash.slice(0, 2)}/${modelHash}.rgba`,
      weightsHash: GENERATOR_ENGINES[n.engine || 'proc-noise'].weightsHash };
  });
}

/** 供渲染器使用：确定性 PRNG（与注册表 algorithm 字段一致） */
export function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

/** 生成结果的确定性像素块（不含图层合成，便于 CAS 复用） */
export function generatorPixels(node, w, h) {
  const e = GENERATOR_ENGINES[node.engine || 'proc-noise'];
  if (!e) throw new Error(`unknown generator engine: ${node.engine}`);
  if (typeof e.render === 'function') {
    const out = e.render(node, w, h);
    if (!out || !out.rgba || out.width !== w || out.height !== h)
      throw new Error(`引擎 ${node.engine || 'proc-noise'} 的 render 须返回 {rgba,width,height}`);
    return out; // 真实模型接入点；一致性由 modelHash / CAS 保证
  }
  const rand = lcg(node.seed ?? 1);
  const box = node.box || [0, 0, w, h];
  const c = parseColor(node.params?.color || '#888888');
  const out = new Uint8ClampedArray(w * h * 4);
  for (let y = Math.max(0, box[1] | 0); y < Math.min(h, box[3] | 0); y += 2)
    for (let x = Math.max(0, box[0] | 0); x < Math.min(w, box[2] | 0); x += 2) {
      const f = rand();
      if (f > 0.55) {
        const d = (y * w + x) * 4;
        // 与 render.put(..., alpha=0.6) 在空白层上的结果一致：RGB 取原色，alpha = 0.6*f
        out[d] = c[0]; out[d + 1] = c[1]; out[d + 2] = c[2]; out[d + 3] = Math.round(255 * 0.6 * f);
      }
    }
  return { rgba: out, width: w, height: h };
}

/** 内容寻址存储：modelHash → 生成结果字节；命中即可跳过模型重跑 */
export class GeneratorCAS {
  constructor(dir) { this.dir = dir; mkdirSync(dir, { recursive: true }); this.stats = { hits: 0, misses: 0, writes: 0 }; }
  path(hash) { return `${this.dir}/${hash.slice(0, 2)}/${hash}.rgba`; }
  get(hash) {
    const p = this.path(hash);
    if (existsSync(p)) { this.stats.hits++; return { hit: true, bytes: readFileSync(p), path: p }; }
    this.stats.misses++; return { hit: false, bytes: null, path: p };
  }
  put(hash, bytes) {
    const p = this.path(hash);
    atomicWrite(p, bytes); this.stats.writes++;
    return { path: p, hash: sha256Hex(bytes) };
  }
  /** 用当前 IR 生成并固化；已存在则校验字节一致（保证模型指纹没有撒谎） */
  sync(ir) {
    const W = ir.canvas.width, H = ir.canvas.height, out = [];
    for (const g of collectGenerators(ir)) {
      const node = ir.nodes[g.id];
      const px = generatorPixels(node, W, H);
      const bytes = Buffer.from(px.rgba.buffer, px.rgba.byteOffset, px.rgba.byteLength);
      const hit = this.get(g.modelHash);
      const put = hit.hit ? { hash: sha256Hex(hit.bytes) } : this.put(g.modelHash, bytes);
      const consistent = hit.hit ? sha256Hex(hit.bytes) === sha256Hex(bytes) : true;
      out.push({ ...g, hit: hit.hit, consistent, pixelBytes: bytes.length, contentHash: put.hash });
    }
    return { generators: out, pass: out.every(g => g.consistent), stats: { ...this.stats } };
  }
  verify(ir) {
    const W = ir.canvas.width, H = ir.canvas.height;
    return collectGenerators(ir).map(g => {
      const hit = this.get(g.modelHash);
      const px = generatorPixels(ir.nodes[g.id], W, H);
      const bytes = Buffer.from(px.rgba.buffer, px.rgba.byteOffset, px.rgba.byteLength);
      return { ...g, hit: hit.hit, consistent: hit.hit && sha256Hex(hit.bytes) === sha256Hex(bytes) };
    });
  }
}
