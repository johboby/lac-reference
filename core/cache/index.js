import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { atomicWrite } from '../atomic.js';
import { sha256Hex } from '../ir/index.js';

/** §12.4 / P4：cache_key → 字节；命中直接复用，保证同输入同输出且省掉重复渲染 */
export class ExportCache {
  constructor(dir) { this.dir = dir; mkdirSync(dir, { recursive: true }); this.stats = { hits: 0, misses: 0, writes: 0 }; }
  path(key, ext = 'bin') { return `${this.dir}/${key.slice(0, 2)}/${key}.${ext}`; }
  get(key, ext = 'bin') {
    const p = this.path(key, ext);
    if (existsSync(p)) { this.stats.hits++; return { hit: true, bytes: readFileSync(p), path: p }; }
    this.stats.misses++;
    return { hit: false, bytes: null, path: p };
  }
  put(key, bytes, ext = 'bin') {
    const p = this.path(key, ext);
    atomicWrite(p, bytes);
    this.stats.writes++;
    return { path: p, hash: sha256Hex(bytes) };
  }
  getOrProduce(key, produce, ext = 'bin') {
    const hit = this.get(key, ext);
    // 命中与 produce 路径返回结构一致：必须带 hash，否则 validate() 会写出 undefined 哈希
    if (hit.hit) return { ...hit, hash: sha256Hex(hit.bytes), fromCache: true };
    const bytes = produce();
    const put = this.put(key, bytes, ext);
    return { hit: false, bytes, ...put, fromCache: false };
  }
}
