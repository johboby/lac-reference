import { readFileSync, existsSync } from 'node:fs';
import { parseColor, luma, toHex } from './color.js';
import { decodePNG } from './png.js';
import { generatorPixels } from '../generator/index.js';
import { normalizePath } from '../ir/index.js';

export { parseColor, luma, toHex };

const ATLAS = JSON.parse(readFileSync(new URL('./glyphs.json', import.meta.url), 'utf8'));
export const GLYPH_INFO = {
  count: Object.keys(ATLAS.glyphs).length, font: ATLAS.font, fontHash: ATLAS.fontHash,
  cell: ATLAS.cell, note: '构建期确定性位图 atlas（tools/build-glyphs.py）',
};
const isWide = (ch) => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe69\uff00-\uff60]/.test(ch);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/** 唯一的像素合成入口：alpha over，8-bit RGBA */
function put(buf, W, H, x, y, c, alpha) {
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const a = clamp(alpha, 0, 1), d = (y * W + x) * 4;
  buf[d] = c[0] * a + buf[d] * (1 - a);
  buf[d + 1] = c[1] * a + buf[d + 1] * (1 - a);
  buf[d + 2] = c[2] * a + buf[d + 2] * (1 - a);
  buf[d + 3] = 255 * a + buf[d + 3] * (1 - a);
}
function assetBytes(rel) {
  if (!rel) return null;
  try {
    const p = new URL('../../assets/' + rel, import.meta.url);
    return existsSync(p) ? decodePNG(readFileSync(p)) : null;
  } catch { return null; }
}

/**
 * 确定性渲染：IR（令牌已解析）→ { width, height, rgba, meta }
 * meta.bbox / meta.text / meta.baked 是探针与导出计划的唯一事实来源。
 */
export function render(ir) {
  const W = ir.canvas.width | 0, H = ir.canvas.height | 0;
  const rgba = new Uint8ClampedArray(W * H * 4);
  const bg = parseColor(ir.canvas.background || '#FFFFFF');
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) put(rgba, W, H, x, y, bg, bg[3] / 255);
  const meta = { bbox: {}, text: {}, baked: [], nodes: ir.order.slice() };
  const byPath = new Map();
  for (const n of Object.values(ir.nodes)) byPath.set(normalizePath(n.path), n);
  const bboxOf = (n) => meta.bbox[n.id] || n.box || [0, 0, W, H];

  const draw = (n) => {
    if (!n || n.visible === false || ['annotation', 'lock'].includes(n.type)) return;
    const op = n.opacity ?? 1, b = n.box || [0, 0, W, H];
    const col = parseColor(n.color || n.fill || n.stroke || '#000000');
    let box = [Math.round(b[0]), Math.round(b[1]), Math.round(b[2]), Math.round(b[3])];
    switch (n.type) {
      case 'fill':
      case 'shape': {
        if (n.kind === 'ellipse') {
          const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2, rx = (b[2] - b[0]) / 2, ry = (b[3] - b[1]) / 2;
          for (let y = Math.max(0, Math.floor(b[1])); y < Math.min(H, Math.ceil(b[3])); y++)
            for (let x = Math.max(0, Math.floor(b[0])); x < Math.min(W, Math.ceil(b[2])); x++)
              if (((x - cx) / (rx || 1)) ** 2 + ((y - cy) / (ry || 1)) ** 2 <= 1) put(rgba, W, H, x, y, col, op * col[3] / 255);
        } else {
          for (let y = Math.max(0, box[1]); y < Math.min(H, box[3]); y++)
            for (let x = Math.max(0, box[0]); x < Math.min(W, box[2]); x++) put(rgba, W, H, x, y, col, op * col[3] / 255);
        }
        break;
      }
      case 'text': {
        const cell = ATLAS.cell, scale = Math.max(1, Math.round((n.size || 16) / cell));
        const narrow = Math.round(cell * 0.62) * scale, full = cell * scale, lineH = full + 2 * scale;
        const c = parseColor(n.color || '#111111');
        const lines = String(n.content ?? '').split('\n');
        let drawn = 0, missing = 0, overflow = 0;
        lines.forEach((line, li) => {
          let x = b[0];
          for (const ch of [...line]) {
            const adv = isWide(ch) ? full : narrow;
            const oy = b[1] + li * lineH;
            if (x - b[0] + adv > b[2] - b[0] || oy - b[1] + full > b[3] - b[1]) { overflow++; break; }
            const g = ATLAS.glyphs[ch];
            if (g) {
              for (let gy = 0; gy < cell; gy++) for (let gx = 0; gx < cell; gx++) {
                if (g[gy][gx] !== '1') continue;
                for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++)
                  put(rgba, W, H, x + gx * scale + sx, oy + gy * scale + sy, c, op * c[3] / 255);
              }
            } else {
              missing++;
              for (let t = 0; t < adv; t++) { put(rgba, W, H, x + t, oy, c, op); put(rgba, W, H, x + t, oy + full - 1, c, op); }
              for (let t = 0; t < full; t++) { put(rgba, W, H, x, oy + t, c, op); put(rgba, W, H, x + adv - 1, oy + t, c, op); }
            }
            drawn++; x += adv;
          }
        });
        meta.text[n.id] = { lines: lines.length, overflow, charWidth: narrow, lineHeight: lineH,
          baseline: b[1] + (n.size || 16), drawn, missingGlyphs: missing, scale };
        break;
      }
      case 'image': {
        const img = assetBytes(n.asset);
        if (img) {
          const s = n.transform?.scale || 1, x0 = n.transform?.x || 0, y0 = n.transform?.y || 0;
          for (let y = 0; y < img.height * s; y++) for (let x = 0; x < img.width * s; x++) {
            const sx = Math.floor(x / s), sy = Math.floor(y / s), d = (sy * img.width + sx) * 4;
            put(rgba, W, H, Math.round(x0) + x, Math.round(y0) + y,
              [img.rgba[d], img.rgba[d + 1], img.rgba[d + 2]], op * img.rgba[d + 3] / 255);
          }
          box = [Math.round(x0), Math.round(y0), Math.round(x0 + img.width * s), Math.round(y0 + img.height * s)];
        }
        break;
      }
      case 'generator': {
        const px = generatorPixels(n, W, H);
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const d = (y * W + x) * 4;
          if (px.rgba[d + 3]) put(rgba, W, H, x, y, [px.rgba[d], px.rgba[d + 1], px.rgba[d + 2]], op * px.rgba[d + 3] / 255);
        }
        meta.baked.push({ id: n.id, reason: '参数化生成节点栅格化烘焙' });
        break;
      }
      case 'adjust': {
        // 非破坏调整在 IR 层是节点，在像素层对其 target 包围盒做有界曝光烘焙
        const t = byPath.get(normalizePath(n.target || '')) || null;
        const r = t ? bboxOf(t) : (n.box || [0, 0, W, H]);
        const e = Number(n.params?.exposure ?? 0), k = clamp(1 + 0.6 * e, 0.05, 2);
        for (let y = Math.max(0, r[1] | 0); y < Math.min(H, r[3] | 0); y++)
          for (let x = Math.max(0, r[0] | 0); x < Math.min(W, r[2] | 0); x++) {
            const d = (y * W + x) * 4;
            for (let c = 0; c < 3; c++) rgba[d + c] = clamp(rgba[d + c] * k, 0, 255);
          }
        meta.baked.push({ id: n.id, reason: '非破坏调整烘焙' });
        break;
      }
      case 'effect': {
        const k = clamp(1 + 0.15 * Number(n.params?.strength ?? 0), 0.5, 1.5);
        for (let y = Math.max(0, box[1]); y < Math.min(H, box[3]); y++)
          for (let x = Math.max(0, box[0]); x < Math.min(W, box[2]); x++) {
            const d = (y * W + x) * 4;
            for (let c = 0; c < 3; c++) rgba[d + c] = clamp(128 + (rgba[d + c] - 128) * k, 0, 255);
          }
        meta.baked.push({ id: n.id, reason: '效果层烘焙' });
        break;
      }
      case 'mask':
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
          if (!(x >= box[0] && x < box[2] && y >= box[1] && y < box[3])) rgba[(y * W + x) * 4 + 3] = 0;
        meta.baked.push({ id: n.id, reason: '程序化蒙版烘焙' });
        break;
      case 'group': {
        const kids = (n.children || []).map(id => ir.nodes[id]).filter(Boolean);
        for (const k of kids) draw(k);
        box = kids.length ? kids.reduce((acc, k) => {
          const kb = meta.bbox[k.id] || k.box || [0, 0, W, H];
          return [Math.min(acc[0], kb[0]), Math.min(acc[1], kb[1]), Math.max(acc[2], kb[2]), Math.max(acc[3], kb[3])];
        }, [W, H, 0, 0]) : box;
        break;
      }
      default: break;
    }
    meta.bbox[n.id] = box;
  };

  for (const id of ir.order) draw(ir.nodes[id]);
  return { width: W, height: H, rgba, meta };
}
