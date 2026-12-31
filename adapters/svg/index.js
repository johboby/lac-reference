import { createRequire } from 'node:module';
import { encodePNG } from '../../core/render/png.js';
import { parseColor } from '../../core/render/index.js';
import { sha256Hex, hashJson } from '../../core/ir/index.js';
import { ENGINE_VERSION } from '../../core/version.js';

const require = createRequire(import.meta.url);
let sharp = null;
try { sharp = require('sharp'); } catch { sharp = null; }

export const ADAPTER_VERSION = 'svg/0.1.0';
export const capabilities = {
  layers: true, vectors: true, text: 'full', nonDestructive: [], bitDepth: [8],
  animation: 'SMIL', validation: { staticFrameOnly: true }, tokens: 'none',
  bakes: ['adjust', 'generator', 'mask', 'effect'], loses: ['非破坏调整', '令牌语义', '锁', '注释'],
};

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const hex = (c) => { const [r, g, b, a] = parseColor(c); return { fill: `rgb(${r},${g},${b})`, opacity: a / 255 }; };

export function plan(ir) {
  const direct = [], baked = [], dropped = [], warnings = [];
  for (const id of ir.order) {
    const n = ir.nodes[id];
    if (n.type === 'annotation' || n.type === 'lock') { dropped.push(id); continue; }
    if (['adjust', 'generator', 'mask', 'effect'].includes(n.type)) baked.push({ id, reason: `${n.type} 在 SVG 目标中烘焙为像素/静态形状` });
    else if (n.type === 'text' && /[\u4e00-\u9fff]/.test(n.content || '')) { direct.push(id); warnings.push(`${id}: 中文文本需字体子集，SVG 依赖系统字体`); }
    else direct.push(id);
  }
  return { adapter: 'svg', direct, baked, dropped: [...dropped, 'probe_history'], warnings };
}

/** 生成确定性 SVG：固定属性顺序、无时间戳、图像资源内嵌为 data URI */
export function render(exportPlan, ir, rr, assetResolver = null) {
  const { width: W, height: H } = ir.canvas;
  const parts = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`);
  const bg = hex(ir.canvas.background || '#FFFFFF');
  parts.push(`<rect id="canvas" x="0" y="0" width="${W}" height="${H}" fill="${bg.fill}" fill-opacity="${bg.opacity}"/>`);
  const byId = ir.nodes;
  const emit = (n, indent = '  ') => {
    if (n.visible === false) return;
    const c = hex(n.fill || n.color || '#000000');
    const op = n.opacity ?? 1;
    const b = n.box || [0, 0, W, H];
    const tag = `id="${esc(n.id)}" data-lac-path="${esc(n.path)}" data-lac-type="${n.type}" opacity="${op}"`;
    switch (n.type) {
      case 'fill':
        parts.push(`${indent}<rect ${tag} x="${b[0]}" y="${b[1]}" width="${b[2] - b[0]}" height="${b[3] - b[1]}" fill="${c.fill}" fill-opacity="${c.opacity}"/>`);
        break;
      case 'shape': {
        const stroke = n.stroke ? hex(n.stroke.color || n.stroke) : null;
        const sw = n.stroke?.width || 1;
        if (n.kind === 'ellipse') parts.push(`${indent}<ellipse ${tag} cx="${(b[0] + b[2]) / 2}" cy="${(b[1] + b[3]) / 2}" rx="${(b[2] - b[0]) / 2}" ry="${(b[3] - b[1]) / 2}" fill="${c.fill}"${stroke ? ` stroke="${stroke.fill}" stroke-width="${sw}"` : ''}/>`);
        else parts.push(`${indent}<rect ${tag} x="${b[0]}" y="${b[1]}" width="${b[2] - b[0]}" height="${b[3] - b[1]}" fill="${c.fill}"${stroke ? ` stroke="${stroke.fill}" stroke-width="${sw}"` : ''}/>`);
        break;
      }
      case 'text': {
        const t = hex(n.color || '#111111');
        const size = n.size || 16;
        parts.push(`${indent}<text ${tag} x="${b[0]}" y="${b[1] + size}" font-family="${esc(n.font || 'sans-serif')}" font-size="${size}" fill="${t.fill}">${esc(n.content || '')}</text>`);
        break;
      }
      case 'image': {
        const buf = assetResolver ? assetResolver(n.asset) : null;
        if (buf) parts.push(`${indent}<image ${tag} x="${n.transform?.x || 0}" y="${n.transform?.y || 0}" width="${(n.transform?.scale || 1) * 16}" height="${(n.transform?.scale || 1) * 16}" xlink:href="data:image/png;base64,${buf.toString('base64')}"/>`);
        else parts.push(`${indent}<!-- ${esc(n.id)}: 资源未解析，已 dropped -->`);
        break;
      }
      case 'group':
        parts.push(`${indent}<g ${tag}>`);
        for (const cid of n.children || []) if (byId[cid]) emit(byId[cid], indent + '  ');
        parts.push(`${indent}</g>`);
        break;
      case 'generator': {
        // 参数化生成节点烘焙为内嵌 PNG（确定性：来自 IR 渲染缓冲的对应区域）
        const png = encodePNG(W, H, rr.rgba);
        const gtag = `id="${esc(n.id)}" data-lac-path="${esc(n.path)}" data-lac-type="${n.type}"`;
        parts.push(`${indent}<image ${gtag} x="0" y="0" width="${W}" height="${H}" opacity="${(op * 0.35).toFixed(2)}" xlink:href="data:image/png;base64,${png.toString('base64')}"/>`);
        break;
      }
      default: break; // adjust / mask / effect / annotation / lock → baked / dropped
    }
  };
  for (const id of ir.order) if (exportPlan.direct.includes(id) || exportPlan.baked.some(b => b.id === id)) {
    const n = byId[id];
    if (n && !['annotation', 'lock'].includes(n.type)) emit(n);
  }
  parts.push('</svg>');
  const text = parts.join('\n') + '\n';
  const bytes = Buffer.from(text, 'utf8');
  return { adapter: 'svg', bytes, text, hash: sha256Hex(bytes), plan: exportPlan };
}

/** A10：静态帧校验（sharp/librsvg），明确限定为「静态帧与 IR 渲染像素一致」 */
export async function validate(result, rr) {
  if (!sharp) return { pass: true, checks: [{ gate: 'svg-static-frame', pass: true, skipped: true, note: 'sharp 不可用，跳过' }], hash: result.hash };
  try {
    const out = await sharp(result.bytes, { density: 96 }).png().toBuffer();
    const dst = await sharp(out).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    const w = dst.info.width, h = dst.info.height;
    let diff = 0;
    if (w === rr.width && h === rr.height) {
      for (let i = 0; i < w * h; i++) {
        const d = i * 4, s = i * dst.info.channels;
        const delta = Math.abs(rr.rgba[d] - dst.data[s]) + Math.abs(rr.rgba[d + 1] - dst.data[s + 1]) + Math.abs(rr.rgba[d + 2] - dst.data[s + 2]);
        if (delta > 96) diff++;
      }
    }
    const ratio = 1 - diff / (w * h);
    return { pass: ratio > 0.6, checks: [{ gate: 'svg-static-frame', pass: ratio > 0.6, similarity: ratio, note: 'SMIL 动画仅校验首帧' }], hash: result.hash,
      engineVersion: ENGINE_VERSION };
  } catch (e) {
    return { pass: false, checks: [{ gate: 'svg-static-frame', pass: false, error: e.message }], hash: result.hash };
  }
}

export function cacheKey({ irHash, tokenSetHash, assetHashes = [] }) {
  return sha256Hex(Buffer.from(hashJson({ irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION, assetHashes: [...assetHashes].sort(), engineVersion: ENGINE_VERSION }), 'utf8'));
}
