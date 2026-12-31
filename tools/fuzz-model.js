/**
 * 模型权重级联失效属性测试（§P2 增强 / A9）：
 * 固定 IR 与 tokenSet，只变生成引擎的 weightsHash（并注入确定性 render stub 模拟真实模型输出），
 * 验证 modelHash → assetHashes → cache_key → ExportCache → GeneratorCAS → 像素 全链路正确失效，
 * 且同权重再次导出可字节级复现。
 *
 * 诚实边界：注入的 render 是确定性 stub，用于证明「接入点 + 级联契约」，
 * 不是真实生成模型；未提供 render 时回退内置程序化 lcg 引擎。
 */
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { assertIR, irHash, sha256Hex } from '../core/ir/index.js';
import { TokenSet } from '../core/tokens/index.js';
import { render as renderIR } from '../core/render/index.js';
import { encodePNG } from '../core/render/png.js';
import { ExportCache } from '../core/cache/index.js';
import { ENGINE_VERSION } from '../core/version.js';
import { GENERATOR_ENGINES, registerEngine, unregisterEngine, collectGenerators, generatorPixels, GeneratorCAS } from '../core/generator/index.js';
import * as raster from '../adapters/raster/index.js';

const U = (p) => new URL('../' + p, import.meta.url);
const readJSON = (p) => JSON.parse(readFileSync(U(p), 'utf8'));
const lcg = (seed) => { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); };
const hex = (v, n = 64) => sha256Hex(Buffer.from(String(v))).slice(0, n);

/** 由权重哈希派生的确定性模型输出 stub：权重一变，像素必变 */
function renderFor(weightsHash) {
  const bias = parseInt(weightsHash.slice(0, 2), 16);
  const seed = parseInt(weightsHash.slice(0, 8), 16) >>> 0;
  return (node, W, H) => {
    const rand = lcg(seed), out = new Uint8ClampedArray(W * H * 4);
    const box = node.box || [0, 0, W, H];
    for (let y = Math.max(0, box[1] | 0); y < Math.min(H, box[3] | 0); y += 2)
      for (let x = Math.max(0, box[0] | 0); x < Math.min(W, box[2] | 0); x += 2) {
        const f = rand(), d = (y * W + x) * 4;
        if (f > 0.5) { out[d] = (bias + x) & 255; out[d + 1] = (bias * 3 + y) & 255;
          out[d + 2] = (bias ^ 0x5a) & 255; out[d + 3] = Math.round(255 * 0.6 * f); }
      }
    return { rgba: out, width: W, height: H };
  };
}

export function fuzzModelWeights(cases = 12, seed = 20261228) {
  const tmp = mkdtempSync(tmpdir() + '/lac-fuzz-model-');
  const saved = { ...GENERATOR_ENGINES['proc-noise'] }; // 测试后完整恢复，绝不污染全局注册表
  const rand = lcg(seed);
  let violations = 0, keyChanges = 0, pixelChanges = 0, casChanges = 0, cacheMisses = 0, reproduced = 0;
  const failures = [];
  try {
    const L = readJSON('fixtures/tokens.json'); delete L.component.color.sampled.$extensions;
    const tokens = TokenSet.fromJSON(L), graph = assertIR(readJSON('fixtures/project.ir.json')), tokenSet = 'brand-a/light';
    const resolved = tokens.resolveGraph(graph, tokenSet);
    const ih = irHash(graph.toJSON()), tsh = tokens.tokenSetHash(tokenSet);
    const cache = new ExportCache(tmp + 'cache/');
    const cas = new GeneratorCAS(tmp + 'cas/');

    const snapshot = () => {
      const gs = collectGenerators(resolved);
      const assetHashes = gs.map(g => g.modelHash);
      const key = raster.cacheKey({ irHash: ih, tokenSetHash: tsh, assetHashes, engineVersion: ENGINE_VERSION });
      const rr = renderIR(resolved);
      const png = encodePNG(rr.width, rr.height, rr.rgba);
      const px = generatorPixels(resolved.nodes[gs[0].id], rr.width, rr.height);
      return { modelHash: gs[0].modelHash, assetHashes, key, png: Buffer.from(png),
        casPath: cas.path(gs[0].modelHash), pxBytes: Buffer.from(px.rgba.buffer, px.rgba.byteOffset, px.rgba.byteLength) };
    };
    const useWeights = (w) => registerEngine('proc-noise', { version: '1.0.0', algorithm: 'injected-stub/' + w.slice(0, 8),
      codeHash: null, weightsHash: w, render: renderFor(w) });

    // 基线：内置程序化引擎
    let prev = snapshot();
    cache.put(prev.key, prev.png, 'png');
    cas.sync(resolved);
    for (let c = 0; c < cases; c++) {
      const w = hex('weights-' + c + '-' + Math.floor(rand() * 1e9));
      useWeights(w);
      const cur = snapshot();
      const bad = (m) => { violations++; failures.push(`case${c}: ${m}`); };
      if (cur.modelHash === prev.modelHash) bad('modelHash 未随权重变化'); else keyChanges++;
      if (cur.key === prev.key) bad('cache_key 未随 assetHashes 失效');
      if (cache.get(cur.key, 'png').hit) bad('新键竟命中旧缓存（级联失效失败）'); else cacheMisses++;
      if (!cache.get(prev.key, 'png').hit) bad('旧键内容丢失');
      if (cur.casPath === prev.casPath) bad('CAS 路径未随 modelHash 变化'); else casChanges++;
      if (cur.png.equals(prev.png)) bad('模型输出变了但导出 PNG 未变'); else pixelChanges++;
      // CAS 固化后内容与本次模型输出一致（模型指纹没有撒谎）
      cas.sync(resolved);
      if (!existsSync(cur.casPath) || !Buffer.from(readFileSync(cur.casPath)).equals(cur.pxBytes))
        bad('CAS 内容与模型输出不一致');
      cache.put(cur.key, cur.png, 'png');
      // 同权重再算一次：字节级复现
      const again = snapshot();
      if (again.key !== cur.key || !again.png.equals(cur.png)) bad('同权重无法字节级复现'); else reproduced++;
      prev = cur;
    }
  } finally {
    // 完整恢复内置引擎（含 render 缺省），并清理临时目录
    registerEngine('proc-noise', { ...saved, version: saved.version, weightsHash: saved.weightsHash,
      codeHash: saved.codeHash });
    if (saved.render === undefined) delete GENERATOR_ENGINES['proc-noise'].render;
    GENERATOR_ENGINES['proc-noise'].kind = saved.kind;
    rmSync(tmp, { recursive: true, force: true });
  }
  return { cases, seed, violations, keyChanges, pixelChanges, casChanges, cacheMisses, reproduced,
    failures: failures.slice(0, 10), restored: GENERATOR_ENGINES['proc-noise'].weightsHash === null,
    note: '固定 IR，只变权重与注入的 stub 输出 → modelHash/cache_key/CAS/像素级联失效；同权重字节级复现' };
}
