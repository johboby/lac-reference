import { canonicalize, irHash, sha256Hex, hashJson } from '../ir/index.js';
import { render } from '../render/index.js';
import { encodePNG } from '../render/png.js';

const lerp = (a, b, t) => a + (b - a) * t;
const clampFrame = (f, frames) => Math.max(0, Math.min(frames - 1, Math.round(f)));

/** 关键帧 → 每帧参数（线性插值，与 Lottie 缓动手柄语义一致） */
export function frameParams(ir, frame) {
  const out = {};
  for (const k of ir.timeline?.keyframes || []) {
    (out[k.target] = out[k.target] || []).push(k);
  }
  const result = {};
  for (const [target, ks] of Object.entries(out)) {
    ks.sort((a, b) => a.frame - b.frame);
    const f = clampFrame(frame, ir.timeline?.frames || 1);
    let a = ks[0], b = ks[ks.length - 1];
    for (let i = 0; i < ks.length - 1; i++) if (ks[i].frame <= f && f <= ks[i + 1].frame) { a = ks[i]; b = ks[i + 1]; break; }
    if (f > ks[ks.length - 1].frame) { a = b = ks[ks.length - 1]; }
    const t = b.frame === a.frame ? 0 : (f - a.frame) / (b.frame - a.frame);
    const params = {};
    for (const key of new Set([...Object.keys(a.params || {}), ...Object.keys(b.params || {})])) {
      const av = Number(a.params?.[key] ?? 0), bv = Number(b.params?.[key] ?? 0);
      params[key] = Number(lerp(av, bv, t).toFixed(4));
    }
    result[target] = params;
  }
  return result;
}

/** frameIR 是纯函数：只产出新 IR，不修改输入 */
export function frameIR(ir, frame) {
  const next = structuredClone(ir);
  const params = frameParams(next, frame);
  for (const n of Object.values(next.nodes || {})) {
    const p = params[n.path] || params[n.id];
    if (!p) continue;
    const dx = p.x || 0, dy = p.y || 0, s = p.scale || 1;
    if (n.box) {
      const [x0, y0, x1, y1] = n.box;
      const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
      n.box = [cx + (x0 - cx) * s + dx, cy + (y0 - cy) * s + dy,
        cx + (x1 - cx) * s + dx, cy + (y1 - cy) * s + dy].map(v => Math.round(v * 1000) / 1000);
    }
    n.transform = { ...(n.transform || {}), x: (n.transform?.x || 0) + dx, y: (n.transform?.y || 0) + dy, scale: s };
  }
  return next;
}

/** 序列帧：每帧独立渲染，产出 PNG 字节与内容哈希 */
export function renderSequence(resolvedIr) {
  const frames = resolvedIr.timeline?.frames || 1;
  const out = [];
  for (let f = 0; f < frames; f++) {
    const ir = frameIR(resolvedIr, f);
    const rr = render(ir);
    const bytes = encodePNG(rr.width, rr.height, rr.rgba);
    out.push({ frame: f, bytes, irHash: irHash(ir), hash: sha256Hex(bytes),
      cacheKey: sequenceKey(canonicalize({ ir: irHash(resolvedIr) }), f) });
  }
  return out;
}
export function sequenceKey(cacheKey, frameIndex) {
  return sha256Hex(Buffer.from(canonicalize({ cacheKey, frameIndex }), 'utf8'));
}
