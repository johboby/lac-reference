import { encodePNG } from '../../core/render/png.js';
import { sha256Hex, hashJson } from '../../core/ir/index.js';
import { ENGINE_VERSION } from '../../core/version.js';

export const ADAPTER_VERSION = 'png/0.1.0';

export const capabilities = {
  layers: false, vectors: false, text: 'none', nonDestructive: [], bitDepth: [8, 16],
  animation: false, tokens: 'none', bakes: ['generator', 'mask', 'effect', 'adjust'],
  loses: ['text 可编辑性', '图层结构', '矢量路径', '令牌语义'],
};

/** 计划先于渲染，人可在导出前看到"会丢什么" (spec §12.3) */
export function plan(ir, renderResult) {
  const direct = [], baked = [], dropped = [], warnings = [];
  for (const id of ir.order) {
    const n = ir.nodes[id];
    if (n.type === 'annotation' || n.type === 'lock') { dropped.push(id); continue; }
    if (['generator', 'effect', 'mask', 'adjust'].includes(n.type)) baked.push({ id, reason: `${n.type} 节点在栅格目标中烘焙` });
    else { direct.push(id); if (n.type === 'text') warnings.push(`${id}: 文本层将栅格化`); }
  }
  for (const b of renderResult.meta.baked) if (!baked.some(x => x.id === b.id)) baked.push(b);
  return { adapter: 'png', direct, baked, dropped: [...dropped, 'probe_history'], warnings };
}

/** A8：cache_key = hash(ir_hash + token_set_hash + adapter_version + asset_hashes + engine_version + 字体/ICC) */
export function cacheKey({ irHash, tokenSetHash, assetHashes = [], engineVersion = ENGINE_VERSION, fontHashes = [], iccProfileHash = 'sRGB' }) {
  return sha256Hex(Buffer.from(hashJson({
    irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION,
    assetHashes: [...assetHashes].sort(), engineVersion,
    fontHashes: [...fontHashes].sort(), iccProfileHash,
  }), 'utf8'));
}

export async function render(exportPlan, rr) {
  const bytes = encodePNG(rr.width, rr.height, rr.rgba);
  return { adapter: 'png', bytes, hash: sha256Hex(bytes), width: rr.width, height: rr.height, plan: exportPlan };
}

export function validate(result) {
  const budget = 4 * 1024 * 1024;
  return { pass: result.bytes.length <= budget, checks: [{ gate: 'volume-budget', pass: result.bytes.length <= budget, value: result.bytes.length, limit: budget }],
    hash: sha256Hex(Buffer.isBuffer(result.bytes) ? result.bytes : Buffer.from(result.bytes)),
    note: '由实际字节计算，缓存命中与首次渲染一致' };
}
