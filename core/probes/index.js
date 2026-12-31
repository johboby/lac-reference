import { luma, parseColor } from '../render/index.js';
import { normalizePath } from '../ir/index.js';

/* 单位约定：luma / contrast / edge_density 均为 0–1；坐标为画布像素；between 为闭区间 */
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function rectOf(ctx, spec) {
  if (Array.isArray(spec)) return spec.map(Math.round);
  const { width: w, height: h } = ctx.render;
  const node = ctx.graph.node(spec);
  const bb = ctx.render.meta.bbox[node.id];
  return bb || (node.box ? node.box.map(Math.round) : [0, 0, w, h]);
}
function pixels(ctx, rect) {
  const { width: w, height: h, rgba } = ctx.render;
  const [x0, y0, x1, y1] = [clamp(rect[0] | 0, 0, w), clamp(rect[1] | 0, 0, h), clamp(rect[2] | 0, 0, w), clamp(rect[3] | 0, 0, h)];
  const out = [];
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const d = (y * w + x) * 4;
    out.push([rgba[d], rgba[d + 1], rgba[d + 2], rgba[d + 3], x, y]);
  }
  return out;
}
const lumaOf = (p) => luma([p[0], p[1], p[2]]);

/** 确定性探针集合 (spec §8.2)；cost: us | ms，VLM 探针不在 P0 启用 */
export const PROBES = {
  'pixel.get': {
    id: 'pixel.get', cost: 'us',
    evaluate: (ctx, args) => {
      const { width: w, rgba } = ctx.render;
      const x = Math.round(args.x), y = Math.round(args.y);
      if (x < 0 || y < 0 || x >= w || y >= ctx.render.height) return { pass: false, metrics: {}, detail: 'out of bounds' };
      const d = (y * w + x) * 4;
      return { pass: true, metrics: { r: rgba[d], g: rgba[d + 1], b: rgba[d + 2], a: rgba[d + 3] } };
    },
  },
  'region.stats': {
    id: 'region.stats', cost: 'ms',
    evaluate: (ctx, args) => {
      const px = pixels(ctx, rectOf(ctx, args.rect || args.region));
      if (!px.length) return { pass: false, metrics: {}, detail: 'empty region' };
      const ls = px.map(lumaOf).sort((a, b) => a - b);
      const hist = new Array(16).fill(0);
      for (const v of ls) hist[clamp(Math.floor(v * 16), 0, 15)]++;
      const q = (p) => ls[clamp(Math.floor(p * (ls.length - 1)), 0, ls.length - 1)];
      const m = {
        mean_luma: ls.reduce((a, b) => a + b, 0) / ls.length,
        median_luma: q(0.5), p50: q(0.5), p95: q(0.95),
        mean_r: px.reduce((a, p) => a + p[0], 0) / px.length,
        mean_g: px.reduce((a, p) => a + p[1], 0) / px.length,
        mean_b: px.reduce((a, p) => a + p[2], 0) / px.length,
        mean_alpha: px.reduce((a, p) => a + p[3], 0) / px.length,
        pixels: px.length,
      };
      hist.forEach((v, i) => { m[`hist_${i}`] = v / px.length; });
      return { pass: true, metrics: m };
    },
  },
  'region.contrast': {
    id: 'region.contrast', cost: 'ms',
    evaluate: (ctx, args) => {
      const px = pixels(ctx, rectOf(ctx, args.rect || args.region));
      if (!px.length) return { pass: false, metrics: {}, detail: 'empty region' };
      const ls = px.map(lumaOf);
      const mean = ls.reduce((a, b) => a + b, 0) / ls.length;
      const rms = Math.sqrt(ls.reduce((a, b) => a + (b - mean) ** 2, 0) / ls.length);
      return { pass: true, metrics: { contrast: rms, rms_contrast: rms, mean_luma: mean } };
    },
  },
  'region.edge_density': {
    id: 'region.edge_density', cost: 'ms',
    evaluate: (ctx, args) => {
      const [x0, y0, x1, y1] = rectOf(ctx, args.rect || args.region);
      const { width: w, rgba } = ctx.render;
      let edges = 0, total = 0;
      for (let y = y0 + 1; y < y1 - 1; y++) for (let x = x0 + 1; x < x1 - 1; x++) {
        const at = (xx, yy) => luma([...rgba.slice((yy * w + xx) * 4, (yy * w + xx) * 4 + 3)]);
        const gx = at(x + 1, y) - at(x - 1, y), gy = at(x, y + 1) - at(x, y - 1);
        if (Math.hypot(gx, gy) > 0.08) edges++;
        total++;
      }
      return { pass: true, metrics: { edge_density: total ? edges / total : 0 } };
    },
  },
  'element.bbox': {
    id: 'element.bbox', cost: 'us',
    evaluate: (ctx, args) => {
      const n = ctx.graph.node(args.node || args.target);
      const bb = ctx.render.meta.bbox[n.id] || n.box || [0, 0, 0, 0];
      return { pass: true, metrics: { x0: bb[0], y0: bb[1], x1: bb[2], y1: bb[3], width: bb[2] - bb[0], height: bb[3] - bb[1] } };
    },
  },
  'element.mask_area': {
    id: 'element.mask_area', cost: 'ms',
    evaluate: (ctx, args) => {
      const n = ctx.graph.node(args.node || args.target);
      const rect = rectOf(ctx, n.path);
      const px = pixels(ctx, rect);
      const covered = px.filter(p => p[3] > 0).length;
      return { pass: true, metrics: { mask_area: px.length ? covered / px.length : 0, covered, total: px.length } };
    },
  },
  'text.metrics': {
    id: 'text.metrics', cost: 'us',
    evaluate: (ctx, args) => {
      const n = ctx.graph.node(args.node || args.target);
      const m = ctx.render.meta.text[n.id];
      if (!m) return { pass: false, metrics: {}, detail: 'not a rendered text node' };
      return { pass: true, metrics: { lines: m.lines, overflow: m.overflow, charWidth: m.charWidth,
        lineHeight: m.lineHeight, baseline: m.baseline, drawn: m.drawn, missingGlyphs: m.missingGlyphs, scale: m.scale } };
    },
  },
  'layout.gap': {
    id: 'layout.gap', cost: 'us',
    evaluate: (ctx, args) => {
      const a = rectOf(ctx, args.a), b = rectOf(ctx, args.b);
      const dx = Math.max(0, Math.max(a[0] - b[2], b[0] - a[2]));
      const dy = Math.max(0, Math.max(a[1] - b[3], b[1] - a[3]));
      return { pass: true, metrics: { gap: Math.hypot(dx, dy), gap_x: dx, gap_y: dy } };
    },
  },
  'layout.center_offset': {
    id: 'layout.center_offset', cost: 'us',
    evaluate: (ctx, args) => {
      const a = rectOf(ctx, args.a), b = rectOf(ctx, args.b);
      return { pass: true, metrics: { center_offset: Math.hypot((a[0] + a[2] - b[0] - b[2]) / 2, (a[1] + a[3] - b[1] - b[3]) / 2) } };
    },
  },
  'render.diff': {
    id: 'render.diff', cost: 'ms',
    evaluate: (ctx, args) => {
      // a / b 为已渲染 RGBA 缓冲或同形 render 结果；P0 用当前画布与参考缓冲比较
      const cur = ctx.render.rgba;
      const ref = args.b?.rgba || args.reference || null;
      if (!ref) return { pass: false, metrics: {}, detail: 'render.diff needs a reference buffer' };
      let diff = 0, x0 = ctx.render.width, y0 = ctx.render.height, x1 = -1, y1 = -1;
      const { width: w, height: h } = ctx.render;
      const A = new Float64Array(w * h), B = new Float64Array(w * h);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        const i = y * w + x, d = i * 4;
        A[i] = luma([cur[d], cur[d + 1], cur[d + 2]]);
        B[i] = luma([ref[d], ref[d + 1], ref[d + 2]]);
        if (Math.abs(A[i] - B[i]) > 0.01) { diff++; x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      }
      // Wang et al. 2004 (IEEE TIP) 标准 SSIM：11×11 圆对称高斯窗 σ=1.5、
      // 归一化权重、逐像素滑动、加权方差无 N−1 修正。C1/C2 按 L=1 代入（与 L=255 等价）。
      const C1 = (0.01 * 1) ** 2, C2 = (0.03 * 1) ** 2, N = 11, SIGMA = 1.5, R = (N - 1) / 2;
      const kernel = [], taps = [];
      let ksum = 0;
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        const g = Math.exp(-(dx * dx + dy * dy) / (2 * SIGMA * SIGMA));
        kernel.push(g); taps.push([dx, dy]); ksum += g;
      }
      for (let i = 0; i < kernel.length; i++) kernel[i] /= ksum;
      // 边界按 scipy 'reflect'（grid-mirror）延拓，使核权重和恒为 1；与 skimage gaussian_filter(mode='reflect') 一致
      const mir = (v, max) => {
        let p = v;
        while (p < 0 || p >= max) { if (p < 0) p = -p; if (p >= max) p = 2 * max - 2 - p; }
        return p;
      };
      // 与主流量实一致：忽略滤波半径的边缘条带后再取均值（skimage crop(pad)）
      const y0s = Math.min(R, Math.floor((h - 1) / 2)), x0s = Math.min(R, Math.floor((w - 1) / 2));
      const y1s = Math.max(y0s, h - 1 - R), x1s = Math.max(x0s, w - 1 - R);
      let sum = 0, count = 0;
      for (let y = y0s; y <= y1s; y++) for (let x = x0s; x <= x1s; x++) {
        let ma = 0, mb = 0;
        for (let k = 0; k < taps.length; k++) {
          const i = mir(y + taps[k][1], h) * w + mir(x + taps[k][0], w);
          ma += kernel[k] * A[i]; mb += kernel[k] * B[i];
        }
        let va = 0, vb = 0, cov = 0;
        for (let k = 0; k < taps.length; k++) {
          const i = mir(y + taps[k][1], h) * w + mir(x + taps[k][0], w);
          const a = A[i] - ma, b = B[i] - mb;
          va += kernel[k] * a * a; vb += kernel[k] * b * b; cov += kernel[k] * a * b;
        }
        sum += ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
        count++;
      }
      const m = { changed_ratio: diff / (w * h), ssim: count ? sum / count : 1,
        ssim_variant: '11x11-gaussian-sliding-sigma1.5-reflect-crop', ssim_pixels: count,
        window: N, sigma: SIGMA, boundary: 'reflect', crop: R,
        constants: { C1, C2, L: 1 }, x0, y0, x1, y1 };
      return { pass: true, metrics: m };
    },
  },
  'a11y.contrast': {
    id: 'a11y.contrast', cost: 'us',
    evaluate: (ctx, args) => {
      const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
      const L = (c) => { const [r, g, b] = parseColor(c); return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); };
      const l1 = L(args.fg), l2 = L(args.bg);
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      return { pass: true, metrics: { contrast_ratio: ratio, wcag_aa: ratio >= 4.5 ? 1 : 0, wcag_aa_large: ratio >= 3 ? 1 : 0 } };
    },
  },
  'color.gamut': {
    id: 'color.gamut', cost: 'ms',
    evaluate: (ctx, args) => {
      const px = pixels(ctx, args.rect || args.region ? rectOf(ctx, args.rect || args.region) : [0, 0, ctx.render.width, ctx.render.height]);
      const profile = args.profile || ctx.ir.canvas.colorProfile || 'sRGB';
      // sRGB→CMYK 近似：高饱和低亮度组合视为 CMYK 色域外；并统计超墨量像素
      const isPrint = profile.toLowerCase().startsWith('cmyk');
      let out = 0, overInk = 0;
      for (const p of px) {
        const [r, g, b] = [p[0], p[1], p[2]].map(v => v / 255);
        const k = 1 - Math.max(r, g, b), d = 1 - k || 1;
        const cmy = [1 - r - k, 1 - g - k, 1 - b - k].map(v => Math.max(0, Math.min(1, v / d)));
        const ink = (cmy[0] + cmy[1] + cmy[2] + k) * 100;
        const sat = (Math.max(p[0], p[1], p[2]) - Math.min(p[0], p[1], p[2])) / 255;
        if (isPrint && sat > 0.85 && Math.min(p[0], p[1], p[2]) < 40) out++;
        if (ink > (args.totalInkLimit || 300)) overInk++;
      }
      return { pass: true, metrics: { out_of_gamut_ratio: px.length ? out / px.length : 0,
        over_ink_ratio: px.length ? overInk / px.length : 0, pixels: px.length, profile } };
    },
  },
};

/* expect.probe 名 → (探针 id, 主 metric)：补齐 §7.2 与 §8.2 的命名差 */
export const EXPECT_ALIASES = Object.freeze({
  'region.mean_luma': ['region.stats', 'mean_luma'],
  'region.contrast': ['region.contrast', 'contrast'],
  'region.edge_density': ['region.edge_density', 'edge_density'],
  'a11y.contrast': ['a11y.contrast', 'contrast_ratio'],
  'text.overflow': ['text.metrics', 'overflow'],
  'layout.gap': ['layout.gap', 'gap'],
  'layout.center_offset': ['layout.center_offset', 'center_offset'],
  'color.gamut': ['color.gamut', 'out_of_gamut_ratio'],
});

export class ProbeRunner {
  constructor(probes = PROBES) { this.probes = probes; }
  async evaluate(id, ctx, args = {}) {
    const p = this.probes[id];
    if (!p) {
      if (id.startsWith('vlm.')) throw new Error(`感知探针 ${id} 在 P0 未启用（调度铁律：确定性探针优先）`);
      throw new Error(`unknown probe: ${id}`);
    }
    return await p.evaluate(ctx, args);
  }
  /** 求值一条 expect，返回 {pass, metrics, detail} */
  async expectation(exp, ctx) {
    const [pid, metric] = EXPECT_ALIASES[exp.probe] || [exp.probe, null];
    const args = { ...exp, rect: exp.rect || exp.region };
    const r = await this.evaluate(pid, ctx, args);
    const key = metric || exp.metric || 'value';
    const v = r.metrics[key] ?? r.metrics[Object.keys(r.metrics)[0]];
    if (typeof v !== 'number') return { pass: false, metrics: r.metrics, detail: `metric ${key} unavailable` };
    let pass = true; const checks = [];
    if (exp.between) { pass = pass && v >= exp.between[0] && v <= exp.between[1]; checks.push(`between[${exp.between}]`); }
    if (exp.gte !== undefined) { pass = pass && v >= exp.gte; checks.push(`>=${exp.gte}`); }
    if (exp.lte !== undefined) { pass = pass && v <= exp.lte; checks.push(`<=${exp.lte}`); }
    if (exp.eq !== undefined) { pass = pass && v === exp.eq; checks.push(`==${exp.eq}`); }
    return { pass, metrics: { ...r.metrics, value: v, probe: pid }, detail: `${exp.probe}=${v.toFixed(4)} ${checks.join(' ')} → ${pass ? 'pass' : 'fail'}` };
  }
}
