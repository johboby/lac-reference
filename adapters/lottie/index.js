import { createRequire } from 'node:module';
import { hashJson, sha256Hex } from '../../core/ir/index.js';
import { parseColor } from '../../core/render/index.js';
import { ENGINE_VERSION } from '../../core/version.js';
import { glyphChar } from './glyphs.js';

const require = createRequire(import.meta.url);
let sharp = null; try { sharp = require('sharp'); } catch { sharp = null; }

export const ADAPTER_VERSION = 'lottie/0.1.0';
export const capabilities = {
  layers: true, vectors: true, text: 'full', nonDestructive: [], bitDepth: [8],
  animation: true, tokens: 'none', bakes: ['adjust', 'generator', 'mask', 'effect'],
  loses: ['非破坏调整', '令牌语义', '程序化蒙版', '锁', '注释'],
};
export function plan(ir) {
  const direct = [], baked = [], dropped = [];
  for (const id of ir.order) {
    const n = ir.nodes[id];
    if (['annotation', 'lock'].includes(n.type)) { dropped.push(id); continue; }
    if (['adjust', 'generator', 'mask', 'effect'].includes(n.type)) baked.push({ id, reason: `${n.type} 在 Lottie 目标中烘焙或省略` });
    else direct.push(id);
  }
  return { adapter: 'lottie', direct, baked, dropped: [...dropped, 'probe_history'], warnings: ir.timeline ? [] : ['无 timeline，导出静态首帧'] };
}

/** timeline 关键帧 → Lottie 位置/缩放关键帧；无 timeline 时 ip/op 均为 0 */
export function render(exportPlan, ir, tokens, tokenSet) {
  const tl = ir.timeline;
  const fr = tl?.fps || 24, op = tl?.frames || 1;
  const layers = [];
  let ind = 1;
  for (const id of [...exportPlan.direct].reverse()) {
    const n = ir.nodes[id];
    if (!n || n.visible === false) continue;
    const b = n.box || [0, 0, ir.canvas.width, ir.canvas.height];
    const c = parseColor(n.color || n.fill || '#000000');
    const keyframes = (tl?.keyframes || []).filter(k => k.target === n.path || k.target === n.id);
    const pos = { a: 0, k: [b[0], b[1], 0] }, scale = { a: 0, k: [100, 100, 100] };
    if (keyframes.length) {
      // 线性缓动手柄：与 LAC timeline 的 frameParams 线性 lerp 语义一致（跨格式动画不得漂移）
      const ease = { i: { x: [1], y: [1] }, o: { x: [0], y: [0] } };
      const kf = keyframes.map((k, i) => ({
        t: k.frame, s: [k.params?.x ?? 0, k.params?.y ?? 0, 0], ...ease,
        ...(i < keyframes.length - 1 ? { e: [keyframes[i + 1].params?.x ?? 0, keyframes[i + 1].params?.y ?? 0, 0] } : {}),
      }));
      pos.a = 1; pos.k = kf;
      scale.a = 1; scale.k = keyframes.map((k, i) => ({ t: k.frame, s: [(k.params?.scale ?? 1) * 100, (k.params?.scale ?? 1) * 100, 100],
        ...ease,
        ...(i < keyframes.length - 1 ? { e: [(keyframes[i + 1].params?.scale ?? 1) * 100, (keyframes[i + 1].params?.scale ?? 1) * 100, 100] } : {}) }));
    }
    const ty = n.type === 'text' ? 5 : n.type === 'shape' ? 4 : 1;
    layers.push({ ddd: 0, ind: ind++, ty, nm: n.path || n.id, sr: 1,
      ks: { o: { a: 0, k: (n.opacity ?? 1) * 100 }, r: { a: 0, k: 0 }, p: pos, a: { a: 0, k: [0, 0, 0] }, s: scale },
      ao: 0, ip: 0, op, st: 0, bm: 0,
      // 文本层须满足 bodymovin / lottie-web 的播放器契约：
      // t.p（路径选项对象）、t.a（动画器数组）、t.m.a（对齐属性）缺一会让真实播放器在 completeData 阶段崩溃；
      // fc / 所有颜色均为 0–1 归一化（此前误写 0–255，会把文字染成白色）。
      ...(ty === 5 ? { t: {
        d: { k: [{ s: { t: String(n.content || ''), f: n.font || 'sans', s: n.size || 16,
          fc: c.slice(0, 3).map(v => Number((v / 255).toFixed(6))), j: 0, tr: 0,
          lh: Number(((n.size || 16) * 1.2).toFixed(3)), ls: 0, of: '' }, t: 0 }] },
        p: {}, m: { g: 1, a: { a: 0, k: [0, 0] } }, a: [],
      } } : {}),
      ...(ty === 4 ? { shapes: [
        { ty: 'rc', d: 1, s: { a: 0, k: [b[2] - b[0], b[3] - b[1]] }, p: { a: 0, k: [0, 0] }, r: { a: 0, k: 0 }, nm: 'Rectangle' },
        { ty: 'fl', c: { a: 0, k: [c[0] / 255, c[1] / 255, c[2] / 255, 1] }, o: { a: 0, k: 100 }, r: 1, nm: 'Fill' },
        { ty: 'tr', p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] },
          r: { a: 0, k: 0 }, o: { a: 0, k: 100 }, sk: { a: 0, k: 0 }, sa: { a: 0, k: 0 } },
      ] } : {}),
      ...(ty === 1 ? { sw: ir.canvas.width, sh: ir.canvas.height, sc: '#' + c.slice(0, 3).map(v => v.toString(16).padStart(2, '0')).join('') } : {}),
    });
  }
  // lottie-web 的 TextProperty.completeTextData 会按 t.d.k[].s.f 到 fonts.list 查字体；
  // 找不到时返回 undefined 并抛 renderFrameError（真实播放器白屏）。字体表须随文本层一起产出。
  const fontNames = [...new Set(layers.filter(l => l.ty === 5).map(l => l.t.d.k[0]?.s?.f || 'sans'))];
  const fonts = { list: fontNames.map(fName => ({ fName, fFamily: 'sans-serif', fStyle: 'Regular', ascent: 75 })) };
  /**
   * chars 数组是 lottie-web 的字形渲染契约：存在 chars 即 usesGlyphs=true，
   * svg/canvas 两个 renderer 都改走 getCharData → data.shapes[0].it 的轮廓，
   * 不再用浏览器字体 <text> / fillText。缺 chars 时 canvas 读 null.length 崩溃；
   * it 为 [] 时读 undefined.it 崩溃；it 只含空 fl 时文字真的不显示。
   * 因此用与 core/render 同源的 1618 字形 atlas 生成确定性点阵轮廓（unit=100，
   * 由 SVGTextLottieElement.buildShapeData 按 finalSize/100 缩放成实际字号字形）。
   * 诚实边界：bodymovin chars 是全局字体级，填充色只能统一取首个文本层颜色；
   * canvas renderer 的 glyph 矩阵缩放与 svg 不同，字形轮廓在该渲染器下极细，
   * 冒烟以 svg 字模轮廓可见 + canvas 无错/逐帧画面为准。
   */
  const textLayers = layers.filter(l => l.ty === 5);
  const charSet = [...new Set([...textLayers
    .flatMap(l => l.t.d.k.flatMap(p => [...String(p.s?.t || '')]))])].sort();
  const fStyle = fonts.list[0]?.fStyle || 'Regular', fFamily = fonts.list[0]?.fFamily || 'sans-serif';
  const glyphFill = textLayers[0]?.t?.d?.k?.[0]?.s?.fc || [0.0863, 0.1373, 0.2314];
  const chars = charSet.map(ch => glyphChar(ch, { style: fStyle, fFamily, unit: 100, fill: glyphFill }));
  const doc = { v: '5.7.4', fr, ip: 0, op, w: ir.canvas.width, h: ir.canvas.height, nm: ir.id || 'LAC', ddd: 0,
    assets: [], layers, fonts, chars, markers: [], meta: { g: 'LAC lottie/0.1.0', tokenSet } };
  // 字模轮廓使 JSON 体积变大（每字形数十条 sh 路径），紧凑序列化仍保持字节级确定；
  // 播放器/校验器都按 JSON 解析，不依赖缩进。
  const text = JSON.stringify(doc) + '\n';
  return { adapter: 'lottie', bytes: Buffer.from(text, 'utf8'), text, hash: sha256Hex(Buffer.from(text)), plan: exportPlan, doc };
}
/** Lottie Spec 1.0 / bodymovin 结构复验：顶层必需字段、图层公共字段、文本段落、关键帧缓动 */
export function lottieAudit(doc) {
  const checks = [];
  const required = ['v', 'fr', 'ip', 'op', 'w', 'h', 'layers'];
  checks.push({ gate: 'top-level-7-required', pass: required.every(k => doc[k] !== undefined), missing: required.filter(k => doc[k] === undefined) });
  const layers = doc.layers || [];
  const badLayers = layers.filter(l => l.ind === undefined || !l.ks || l.ip === undefined || l.op === undefined || !l.nm);
  checks.push({ gate: 'layer-common-fields', pass: badLayers.length === 0, bad: badLayers.map(l => l.nm) });
  const texts = layers.filter(l => l.ty === 5);
  checks.push({ gate: 'text-document-k-array', pass: texts.every(l => Array.isArray(l.t?.d?.k) && l.t.d.k.every(p => p.s && 't' in p.s)) });
  // 真实播放器契约：lottie-web completeData / TextAnimatorProperty 会读 t.p / t.a / t.m.a
  checks.push({ gate: 'text-player-contract', pass: texts.every(l => l.t?.p && !Array.isArray(l.t.p)
    && !('m' in l.t.p) && Array.isArray(l.t.a) && l.t.m?.a?.a === 0 && Array.isArray(l.t.m.a.k)),
    count: texts.length, note: 't.p 对象 / t.a 动画器数组 / t.m.a 对齐属性；缺则 lottie-web 在 completeData 崩溃' });
  checks.push({ gate: 'text-fc-normalized', pass: texts.every(l => (l.t?.d?.k || []).every(p =>
    Array.isArray(p.s?.fc) && p.s.fc.length === 3 && p.s.fc.every(v => typeof v === 'number' && v >= 0 && v <= 1))),
    note: 'bodymovin 颜色为 0–1 归一化，0–255 会被 clamp 成白色' });
  const usedChars = new Set(texts.flatMap(l => (l.t?.d?.k || []).flatMap(p => [...String(p.s?.t || '')])));
  const charEntries = Array.isArray(doc.chars) ? doc.chars : [];
  const outlineChars = charEntries.filter(c => (c.data?.shapes?.[0]?.it || [])
    .some(it => it.ty === 'sh' && it.ks?.k?.v?.length >= 3));
  checks.push({ gate: 'glyph-chars-contract', pass: charEntries.length > 0
    && [...usedChars].every(ch => charEntries.some(c => c.ch === ch))
    // 空白/缺字字符本就无墨点；但必须真有轮廓，否则是"空 it 蒙混过关"
    && outlineChars.length >= Math.max(1, Math.floor(usedChars.size * 0.5))
    && charEntries.every(c => c.style && c.fFamily
      // canvas 契约：it 里只能有 sh（播放器 completeShapes 自动补恰好 1 个 tr）；
      // 自己塞 tr 会让 createSizedArray 留空洞；fl 放顶层供 svg 填充
      && (c.data?.shapes?.[0]?.it || []).every(it => it.ty === 'sh')
      && (c.data?.shapes || []).some(s => s.ty === 'fl')),
    count: charEntries.length, used: usedChars.size, outlines: outlineChars.length,
    note: 'usesGlyphs 依赖 chars；条目须含真实 sh 轮廓 + fl + tr，否则文字在真实播放器里不可见' });
  const registered = new Set((doc.fonts?.list || []).map(f => f.fName));
  checks.push({ gate: 'text-fonts-registered', pass: texts.every(l => (l.t?.d?.k || []).every(p => registered.has(p.s?.f)))
    && (doc.fonts?.list || []).every(f => f.fName && f.fFamily && f.fStyle && typeof f.ascent === 'number'),
    fonts: [...registered], note: 'lottie-web 按 fName 查字体表；缺失会抛 renderFrameError 而非静默回退' });
  const solids = layers.filter(l => l.ty === 1);
  checks.push({ gate: 'solid-layer-sw-sh-sc', pass: solids.every(l => l.sw && l.sh && l.sc), count: solids.length });
  const shapes = layers.filter(l => l.ty === 4);
  checks.push({ gate: 'shape-ty-enum', pass: shapes.every(l => (l.shapes || []).every(s => ['rc', 'el', 'sh', 'sr', 'fl', 'st', 'gf', 'gs', 'tr', 'mm', 'op', 'rp', 'rd', 'tm'].includes(s.ty))) });
  const kfs = layers.flatMap(l => Object.values(l.ks || {}).filter(v => v && v.a === 1 && Array.isArray(v.k)).flatMap(v => v.k));
  checks.push({ gate: 'keyframe-i-o-t-s', pass: kfs.every(k => 't' in k && 's' in k && k.i && k.o), count: kfs.length });
  return { pass: checks.every(c => c.pass), checks, spec: 'Lottie Spec 1.0 / bodymovin 5.12', layers: layers.length };
}

export function validate(result) {
  const d = result.doc;
  const audit = lottieAudit(d);
  return { pass: d.v === '5.7.4' && Array.isArray(d.layers) && d.layers.length > 0 && audit.pass,
    hash: result.hash, checks: [
      { gate: 'lottie-schema', pass: !!d.v && d.op > 0 },
      { gate: 'animation', pass: d.op > 1, frames: d.op, fps: d.fr },
      ...audit.checks,
    ], lottieAudit: audit };
}
export function cacheKey({ irHash, tokenSetHash }) { return hashJson({ irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION, engineVersion: ENGINE_VERSION }); }

/* ---------- ICO：PNG-in-ICO 容器，确定性 ---------- */
export function ico(bytes, w, h) {
  const head = Buffer.alloc(6), entry = Buffer.alloc(16);
  head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(1, 4);
  entry[0] = w >= 256 ? 0 : w; entry[1] = h >= 256 ? 0 : h;
  entry[2] = 0; entry[3] = 0; entry.writeUInt16LE(1, 4); entry.writeUInt16LE(32, 6);
  entry.writeUInt32LE(bytes.length, 8); entry.writeUInt32LE(22, 12);
  return Buffer.concat([head, entry, bytes]);
}

/* ---------- TIFF / AVIF：sharp 固定参数 ---------- */
export async function encodeTiff(rr) {
  if (!sharp) return null;
  return await sharp(Buffer.from(rr.rgba.buffer, rr.rgba.byteOffset, rr.rgba.byteLength),
    { raw: { width: rr.width, height: rr.height, channels: 4 } })
    .tiff({ compression: 'none', predictor: 'none' }).toBuffer();
}
export async function encodeAvif(rr) {
  if (!sharp) return null;
  try {
    return await sharp(Buffer.from(rr.rgba.buffer, rr.rgba.byteOffset, rr.rgba.byteLength),
      { raw: { width: rr.width, height: rr.height, channels: 4 } })
      .avif({ lossless: true, effort: 9 }).toBuffer();
  } catch { return null; }
}
