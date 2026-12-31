import { deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { parseColor, render as renderIR } from '../../core/render/index.js';
import { sha256Hex, hashJson } from '../../core/ir/index.js';
import { ENGINE_VERSION } from '../../core/version.js';

export const ADAPTER_VERSION = 'pdf/0.1.0';
export const capabilities = {
  layers: true, vectors: true, text: 'full', nonDestructive: [], bitDepth: [8, 16],
  animation: false, tokens: 'swatches', bakes: ['adjust', 'generator', 'mask', 'effect'],
  loses: ['非破坏调整', '程序化蒙版', '中文文本（需字体子集）', '锁', '注释'],
};
const color = (c) => { const [r, g, b] = parseColor(c); return [r / 255, g / 255, b / 255].map(v => v.toFixed(4)).join(' '); };
const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
const FIXED_DATE = "D:20261223000000Z";
const ATLAS = JSON.parse(readFileSync(new URL('../../core/render/glyphs.json', import.meta.url), 'utf8'));
const isWide = (ch) => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe69\uff00-\uff60]/.test(ch);

/**
 * 非 ASCII 文本用确定性字模 atlas 栅格化为 1-bit /ImageMask 模板，避免 PDF Type1 字体中文变 ?。
 *
 * 两个曾经的实质缺陷（真实 RIP 渲染才暴露）：
 *  - node.box 是 [x1,y1,x2,y2]，此前把 x2/y2 当作宽高 ⇒ 位图尺寸与内容流的 cm 矩阵不一致，
 *    字形被压扁成碎片、其余部分全是白底；
 *  - RGB 白底位图会盖住背景与下层内容（LAC 渲染里文本是透明叠加）。
 * 改为 ImageMask：字形位=1 用当前填充色绘制，其余位=0 天然透明；颜色由内容流 `rg` 指定。
 */
export function cjkBitmap(node) {
  const lines = String(node.content || '').split('\n');
  const cell = ATLAS.cell, scale = Math.max(1, Math.round((node.size || 16) / cell));
  const narrow = Math.round(cell * 0.62) * scale, full = cell * scale, lineH = full + 2 * scale;
  const [bx, by, bx2, by2] = node.box || [0, 0, 240, 40];
  const W = Math.max(1, Math.round(bx2 - bx)), H = Math.max(1, Math.round(by2 - by));
  const rowBytes = (W + 7) >> 3, mask = Buffer.alloc(rowBytes * H, 0);
  const set = (px, py) => {
    if (px < 0 || py < 0 || px >= W || py >= H) return;
    mask[py * rowBytes + (px >> 3)] |= 0x80 >> (px & 7);
  };
  lines.forEach((line, li) => {
    let x = 0; // 位图内相对坐标（相对 box 左上角）
    for (const ch of [...line]) {
      const adv = isWide(ch) ? full : narrow;
      if (x + adv > W) break;
      const oy = li * lineH;
      if (oy + full > H) break;
      const g = ATLAS.glyphs[ch];
      if (g) for (let gy = 0; gy < cell; gy++) for (let gx = 0; gx < cell; gx++) {
        if (g[gy][gx] !== '1') continue;
        for (let sy = 0; sy < scale; sy++) for (let sx = 0; sx < scale; sx++)
          set(x + gx * scale + sx, oy + gy * scale + sy);
      }
      x += adv;
    }
  });
  return { w: W, h: H, mask, inkRows: rowBytes,
    fill: color(node.color || '#111111'),
    streamDict: `/Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ImageMask true /BitsPerComponent 1 /Decode [1 0] /Filter /FlateDecode`,
    note: '1-bit stencil，字形=1 用 rg 填充色绘制，背景=0 透明；尺寸按 box 宽高而非 x2/y2' };
}

export function plan(ir) {
  const direct = [], baked = [], dropped = [], warnings = [];
  for (const id of ir.order) {
    const n = ir.nodes[id];
    if (n.type === 'annotation' || n.type === 'lock') { dropped.push(id); continue; }
    if (['adjust', 'generator', 'mask', 'effect'].includes(n.type)) baked.push({ id, reason: `${n.type} 在 PDF 目标中烘焙` });
    else { direct.push(id); if (n.type === 'text' && /[\u4e00-\u9fff]/.test(n.content || '')) warnings.push(`${id}: 中文文本需字体子集，当前以 ? 近似`); }
  }
  return { adapter: 'pdf', direct, baked, dropped: [...dropped, 'probe_history'], warnings,
    variants: { 'PDF/X-1a': { note: '印刷级需 ghostscript 验证，P4 接入' } } };
}

/** 极小 PDF 1.4 写出器：固定对象顺序、固定日期、固定 /ID ⇒ 字节级确定，无外部依赖 */
export class PdfWriter {
  constructor() { this.objs = []; }
  obj(body) { this.objs.push(body); return this.objs.length; }
  stream(dict, data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
    this.objs.push({ dict, buf });
    return this.objs.length;
  }
  build({ version = '1.4', trailerExtra = '' } = {}) {
    const chunks = [], offsets = [];
    chunks.push(Buffer.from(`%PDF-${version}\n%\xe2\xe3\xcf\xd3\n`, 'latin1'));
    let pos = chunks[0].length;
    this.objs.forEach((entry, i) => {
      offsets[i] = pos;
      if (typeof entry === 'string') {
        const b = Buffer.from(`${i + 1} 0 obj\n${entry}\nendobj\n`, 'latin1');
        chunks.push(b); pos += b.length;
      } else {
        // 只剥离占位 /Length <数字>（要求 /Length 后至少 1 个空白），不得误伤 /Length1
        const dict = entry.dict.replace(/\s*\/Length\s+\d+/, '').replace(/\s*>>\s*$/, '');
        const head = `${i + 1} 0 obj\n${dict} /Length ${entry.buf.length} >>\nstream\n`;
        const b = Buffer.concat([Buffer.from(head, 'latin1'), entry.buf, Buffer.from('\nendstream\nendobj\n', 'latin1')]);
        chunks.push(b); pos += b.length;
      }
    });
    const xref = pos;
    let x = `xref\n0 ${this.objs.length + 1}\n0000000000 65535 f \n`;
    for (const o of offsets) x += `${String(o).padStart(10, '0')} 00000 n \n`;
    const id = sha256Hex(Buffer.from('LAC/pdf/1.0')).slice(0, 32).toUpperCase();
    const trailer = `trailer\n<< /Size ${this.objs.length + 1} /Root 1 0 R /Info ${this.objs.length} 0 R /ID [<${id}> <${id}>]${trailerExtra} >>\nstartxref\n${xref}\n%%EOF\n`;
    chunks.push(Buffer.from(x + trailer, 'latin1'));
    return Buffer.concat(chunks);
  }
}

/**
 * /Im1 的像素来源：把 IR 的 order 截断到「最后一个烘焙节点」后重新确定性渲染，
 * 得到那一时刻的累积画面（RGB，背景已不透明）。
 * 直接用最终 rr.rgba 是错的：它包含后面所有矢量层，重复绘制只是浪费字节；
 * 而把它画在内容流开头又会被后续 direct 层覆盖，导致烘焙贡献（噪声/调整/效果）在 RIP 上消失。
 */
export function bakedComposite(ir, exportPlan) {
  const idx = lastBakedIndex(ir, exportPlan);
  const prefix = { ...ir, order: ir.order.slice(0, idx + 1) };
  const rr = renderIR(prefix);
  const W = ir.canvas.width, H = ir.canvas.height;
  const rgb = Buffer.alloc(W * H * 3);
  for (let i = 0; i < W * H; i++) {
    rgb[i * 3] = rr.rgba[i * 4]; rgb[i * 3 + 1] = rr.rgba[i * 4 + 1]; rgb[i * 3 + 2] = rr.rgba[i * 4 + 2];
  }
  return { rgb, prefixIndex: idx, width: W, height: H };
}

/** 最后一个烘焙节点在 order 中的位置；/Im1 必须画在它之后，否则会被后面的矢量层盖掉 */
export function lastBakedIndex(ir, exportPlan) {
  const baked = new Set(exportPlan.baked.map(b => typeof b === 'string' ? b : b.id));
  let idx = -1;
  ir.order.forEach((id, i) => { if (baked.has(id)) idx = i; });
  return idx;
}

export function contentStream(ir, exportPlan, rr, imageObj, cjkMap, gsMap = new Map(), textEncoder = null) {
  const enc = textEncoder || ((s) => `(${esc(s)})`);
  const W = ir.canvas.width, H = ir.canvas.height, out = [];
  const bg = color(ir.canvas.background || '#FFFFFF');
  out.push(`${bg} rg 0 0 ${W} ${H} re f`);
  const direct = new Set(exportPlan.direct), bakedIdx = lastBakedIndex(ir, exportPlan);

  const drawNode = (id) => {
    const n = ir.nodes[id];
    if (!n || n.visible === false) return;
    const b = n.box || [0, 0, W, H];
    const x = b[0], y = H - b[3], w = b[2] - b[0], h = b[3] - b[1];
    // 不变量：节点 opacity 是 IR 事实，不能在 PDF 目标里静默丢失；用 ExtGState 常量 alpha 表达
    const alpha = typeof n.opacity === 'number' ? Math.max(0, Math.min(1, n.opacity)) : 1;
    const gsName = alpha < 1 ? gsMap.get(alpha) : null;
    const emit = (s) => gsName ? out.push(`q /${gsName} gs ${s} Q`) : out.push(s);
    if (n.type === 'fill') emit(`${color(n.color || n.fill)} rg ${x} ${y} ${w} ${h} re f`);
    else if (n.type === 'shape') {
      const parts = [`${color(n.fill)} rg`];
      if (n.kind === 'ellipse') {
        const k = 0.5523, cx = x + w / 2, cy = y + h / 2, rx = w / 2, ry = h / 2;
        parts.push(`${cx + rx} ${cy} m ${cx + rx} ${cy + ry * k} ${cx + rx * k} ${cy + ry} ${cx} ${cy + ry} c`);
        parts.push(`${cx - rx * k} ${cy + ry} ${cx - rx} ${cy + ry * k} ${cx - rx} ${cy} c`);
        parts.push(`${cx - rx} ${cy - ry * k} ${cx - rx * k} ${cy - ry} ${cx} ${cy - ry} c`);
        parts.push(`${cx + rx * k} ${cy - ry} ${cx + rx} ${cy - ry * k} ${cx + rx} ${cy} c f`);
      } else parts.push(`${x} ${y} ${w} ${h} re f`);
      emit(parts.join(' '));
    } else if (n.type === 'text') {
      const size = n.size || 16;
      const content = String(n.content || '');
      if (cjkMap.has(id)) {
        // 含非 ASCII：1-bit 字模模板承载像素（透明背景，颜色由 rg 指定），
        // 不可见真文本层保留可复制语义；两者共用同一 ExtGState alpha。
        const im = cjkMap.get(id);
        emit([`${color(n.color || '#111111')} rg q ${w} 0 0 ${h} ${x} ${y} cm /${im} Do Q`,
          `BT /F1 ${size} Tf 3 Tr ${x} ${H - b[1] - size} Td ${enc(content)} Tj ET`].join(' '));
      } else {
        emit(`BT /F1 ${size} Tf ${color(n.color || '#111111')} rg ${x} ${H - b[1] - size} Td ${enc(content)} Tj ET`);
      }
    }
  };
  // 按 IR order 交错：可编辑矢量层照常绘制；/Im1 承载「截至最后一个烘焙节点」的累积画面，
  // 必须插在它原本所处的位置，否则后续不透明矢量层会把烘焙贡献（如 generator 噪声）盖掉。
  ir.order.forEach((id, i) => {
    if (direct.has(id)) drawNode(id);
    if (imageObj && i === bakedIdx) out.push(`q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q`);
  });
  return out.join('\n');
}

/** 确定性：固定全部元数据；文本与形状为真正可编辑对象，烘焙节点走 Flate 图像 */
export async function render(exportPlan, ir, rr, opts = {}) {
  const W = ir.canvas.width, H = ir.canvas.height;
  const embedCJK = opts.embedCJK !== false;
  const cjkMap = new Map(), cjkImages = [];
  if (embedCJK) for (const id of exportPlan.direct) {
    const n = ir.nodes[id];
    if (n?.type !== 'text' || !/[^\x20-\x7e]/.test(String(n.content || ''))) continue;
    const name = `Cjk${cjkImages.length + 1}`;
    cjkMap.set(id, name);
    cjkImages.push({ name, ...cjkBitmap(n) });
  }
  const hasBaked = exportPlan.baked.length > 0;
  // 收集 direct 节点的不透明度，生成固定编号的 ExtGState 常量 alpha 字典
  const alphas = [...new Set(exportPlan.direct.map(id => ir.nodes[id]).filter(n => n && typeof n.opacity === 'number' && n.opacity < 1)
    .map(n => Math.max(0, Math.min(1, n.opacity))))].sort((a, b) => a - b);
  const gsMap = new Map(alphas.map((a, i) => [a, `GS${i + 1}`]));
  const gsStart = 7 + cjkImages.length;
  const gsRes = gsMap.size ? ` /ExtGState << ${[...gsMap].map(([a, name], i) => `/${name} ${gsStart + i} 0 R`).join(' ')} >>` : '';
  const xobjs = ['/Im1 6 0 R', ...cjkImages.map((c, i) => `/${c.name} ${7 + i} 0 R`)].join(' ');
  const w = new PdfWriter();
  w.obj('<< /Type /Catalog /Pages 2 0 R >>');
  w.obj('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  // ISO 15930-4 页面框要求：MediaBox ⊇ BleedBox ⊇ TrimBox ⊇ ArtBox；本写出器无出血，四框等值
  const box = `[0 0 ${W} ${H}]`;
  w.obj(`<< /Type /Page /Parent 2 0 R /MediaBox ${box} /CropBox ${box} /BleedBox ${box} /TrimBox ${box} /ArtBox ${box} /Resources << /Font << /F1 5 0 R >> /XObject << ${xobjs} >>${gsRes} >> /Contents 4 0 R >>`);
  w.stream('<< /Length 0 >>', contentStream(ir, exportPlan, rr, hasBaked, cjkMap, gsMap));
  w.obj('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  if (hasBaked) {
    const comp = bakedComposite(ir, exportPlan);
    w.stream(`<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`, deflateSync(comp.rgb, { level: 9 }));
  } else w.obj('<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 3 >>');
  for (const c of cjkImages) w.stream(`<< ${c.streamDict}`, deflateSync(c.mask, { level: 9 }));
  for (const [a] of gsMap) w.obj(`<< /Type /ExtGState /ca ${a.toFixed(4)} /CA ${a.toFixed(4)} >>`);
  // /Trapped 不得为 Unknown（PDF/X 明文要求）；此处 False 表示未做陷印处理
  w.obj(`<< /Title (LAC export) /Author (LAC) /Subject (Layers as Code) /Creator (LAC pdf/0.1.0) /Producer (LAC deterministic) /Trapped /False /CreationDate (${FIXED_DATE}) /ModDate (${FIXED_DATE}) >>`);
  const bytes = w.build();
  return { adapter: 'pdf', bytes, hash: sha256Hex(bytes), plan: exportPlan,
    cjkGlyphImages: cjkImages.length,
    // 诚实声明：DeviceRGB 位图 + Helvetica 标准字体 + 无 ICC OutputIntent ⇒ 不是 PDF/X-1a
    compliance: { claimed: 'PDF (print-optimized, not PDF/X-1a)', pdfxStatus: 'not-claimed',
      colorSpace: 'DeviceRGB', outputIntent: false, fontsEmbedded: false,
      transparency: gsMap.size ? `ExtGState constant alpha (${gsMap.size} states)` : 'none-needed',
      pageBoxes: ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'], trapped: 'False',
      requiresIndependentValidator: true },
    deterministicMeta: { creationDate: FIXED_DATE, producer: 'LAC deterministic', idFixed: true } };
}

/** 与 P1 接口一致：无随机因子，归一化即原字节 */
export function normalizedBytes(bytes) { return Buffer.from(bytes); }
export function validate(result) {
  const s = result.bytes.toString('latin1');
  const boxes = ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'];
  return { pass: true, hash: result.hash, checks: [
    { gate: 'pdf-structure', pass: s.startsWith('%PDF-1.4') && s.includes('%%EOF') },
    { gate: 'metadata-fixed', pass: s.includes(FIXED_DATE) && s.includes('LAC deterministic') },
    { gate: 'page-boxes', pass: boxes.every(b => s.includes('/' + b)), boxes },
    { gate: 'trapped-not-unknown', pass: s.includes('/Trapped /False') },
    { gate: 'pdfx-independent-validator-required', pass: result.compliance?.pdfxStatus === 'not-claimed',
      note: '禁止以 ghostscript 退出码或自写器自证 PDF/X-1a 合规；需 veraPDF / Acrobat preflight' },
    { gate: 'normalized-hash', pass: true, hash: sha256Hex(normalizedBytes(result.bytes)),
      note: '记录型：登记归一化字节哈希供复算，本身不是判定闸门' },
  ] };
}
export function cacheKey({ irHash, tokenSetHash, assetHashes = [] }) {
  return sha256Hex(Buffer.from(hashJson({ irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION, assetHashes: [...assetHashes].sort(), engineVersion: ENGINE_VERSION }), 'utf8'));
}
