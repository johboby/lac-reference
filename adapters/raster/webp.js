import { createRequire } from 'node:module';
import { sha256Hex, hashJson } from '../../core/ir/index.js';
import { ENGINE_VERSION } from '../../core/version.js';

const require = createRequire(import.meta.url);
let sharp = null;
try { sharp = require('sharp'); } catch { sharp = null; }

export const ADAPTER_VERSION = 'webp/0.1.0';
export const capabilities = {
  layers: false, vectors: false, text: 'none', nonDestructive: [], bitDepth: [8, 16],
  animation: 'partial', tokens: 'none', bakes: ['generator', 'mask', 'effect', 'adjust'],
  loses: ['text 可编辑性', '图层结构', '矢量路径', '令牌语义'],
};
export function plan(ir, renderResult) {
  const baked = [], direct = [], dropped = [], warnings = [];
  for (const id of ir.order) {
    const n = ir.nodes[id];
    if (['annotation', 'lock'].includes(n.type)) { dropped.push(id); continue; }
    if (['generator', 'effect', 'mask', 'adjust'].includes(n.type)) baked.push({ id, reason: `${n.type} 在栅格目标中烘焙` });
    else { direct.push(id); if (n.type === 'text') warnings.push(`${id}: 文本层将栅格化`); }
  }
  return { adapter: 'webp', direct, baked, dropped: [...dropped, 'probe_history'], warnings };
}

/** 固定参数（lossless / effort 固定）保证字节级一致；sharp 不可用时返回 null */
export async function encodeWebP(rr) {
  if (!sharp) return null;
  const input = Buffer.from(rr.rgba.buffer, rr.rgba.byteOffset, rr.rgba.byteLength);
  return await sharp(input, { raw: { width: rr.width, height: rr.height, channels: 4 } })
    .webp({ lossless: true, effort: 6, smartSubsample: false }).toBuffer();
}
export async function encodeAVIF(rr) {
  if (!sharp) return null;
  const input = Buffer.from(rr.rgba.buffer, rr.rgba.byteOffset, rr.rgba.byteLength);
  try {
    return await sharp(input, { raw: { width: rr.width, height: rr.height, channels: 4 } })
      .avif({ lossless: true, effort: 9 }).toBuffer();
  } catch { return null; }
}
export function cacheKey({ irHash, tokenSetHash, assetHashes = [], format = 'webp' }) {
  return sha256Hex(Buffer.from(hashJson({ irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION, format, assetHashes: [...assetHashes].sort(), engineVersion: ENGINE_VERSION }), 'utf8'));
}
export function validate(result) {
  const ok = result.bytes?.length > 0 && result.bytes.subarray(8, 12).toString() === 'WEBP';
  return { pass: ok, checks: [{ gate: 'webp-container', pass: ok, bytes: result.bytes?.length || 0 }], hash: result.hash };
}
