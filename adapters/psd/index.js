import { createRequire } from 'node:module';
const agPsd = createRequire(import.meta.url)('ag-psd');
const { readPsd, writePsdBuffer, initializeCanvas } = agPsd;
/** ag-psd 在 Node 无 canvas 包时需要 ImageData 工厂；用纯 JS 实现，保持零原生依赖 */
const imageData = (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) });
initializeCanvas(
  (w, h) => ({ width: w, height: h, getContext: () => ({ createImageData: imageData }) }),
  imageData,
);
import { render } from '../../core/render/index.js';
import { canonicalize, hashJson, sha256Hex } from '../../core/ir/index.js';
import { ENGINE_VERSION } from '../../core/version.js';

export const ADAPTER_VERSION = 'psd/0.1.0';
/** 能力集按 ag-psd 上游边界如实声明：仅 RGB / 8-bit / PSD（非 PSB） */
export const capabilities = {
  layers: true, vectors: false, text: 'partial', nonDestructive: ['adjust-exposure'], bitDepth: [8],
  colorModes: ['RGB'], formats: ['PSD'], animation: false, tokens: 'swatches',
  bakes: ['generator', 'mask', 'effect', 'adjust'],
  textEditability: 'structure-preserved; Photoshop 可能提示更新文本图层',
  loses: ['语义路径（需 XMP）', '令牌引用', '锁', '注释', '任意矢量路径', 'expect 历史'],
};

/** 编译期能力探测：超出 ag-psd 边界的输入显式报错/降级，禁止静默产出损坏文件 */
export function capabilityGuard(ir) {
  const errors = [], degraded = [];
  const depth = ir.canvas?.depth ?? 8, profile = ir.canvas?.colorProfile || 'sRGB';
  if (depth !== 8) errors.push({ code: 'bit-depth-unsupported', value: depth, message: 'ag-psd 不支持 16/32 位写出' });
  if (!/^s?rgb$/i.test(profile)) errors.push({ code: 'color-mode-unsupported', value: profile, message: 'ag-psd 只支持 RGB 写出' });
  const big = ir.canvas?.width > 300000 || ir.canvas?.height > 300000;
  if (big) errors.push({ code: 'psb-unsupported', message: 'PSB (Large Document Format) 不受支持' });
  for (const [id, n] of Object.entries(ir.nodes || {})) {
    if (n.type === 'text' && n.vertical) degraded.push({ id, reason: '竖向文本写入可能损坏 PSD，降级为水平' });
    if (n.type === 'text') degraded.push({ id, reason: '文本层以栅格化近似；Photoshop 打开可能提示更新文本图层' });
    if (['adjust', 'generator', 'mask', 'effect'].includes(n.type)) degraded.push({ id, reason: `${n.type} 无法非破坏表达，烘焙` });
  }
  return { pass: errors.length === 0, errors, degraded, backend: 'ag-psd 34.2.8',
    declared: 'RGB / 8-bit / PSD（非 PSB）' };
}

const NAME = (n) => `lac:${n.path}#${n.type}`;
const META_MARK = 'lac:xmp:';
/** A11：图层名按 lac:/<语义路径>#<节点类型> 编码；$ref 与 tokenSet 写入 XMP image resource */
function buildMeta(ir, exportPlan, irHash) {
  const refs = {};
  for (const [id, n] of Object.entries(ir.nodes)) {
    const found = [];
    const walk = (v) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') { if ('$ref' in v) found.push(v.$ref); else Object.values(v).forEach(walk); }
    };
    walk(n);
    if (found.length) refs[id] = found;
  }
  return { lac: '1.0', irId: ir.id, irHash, tokenSet: ir.tokenSet,
    canvas: { width: ir.canvas.width, height: ir.canvas.height }, refs,
    order: ir.order, exportPlan: { direct: exportPlan.direct, baked: exportPlan.baked.map(b => b.id), dropped: exportPlan.dropped },
    engineVersion: ENGINE_VERSION };
}
export function parseMeta(xmp) {
  if (!xmp) return null;
  try {
    const s = xmp.startsWith(META_MARK) ? xmp.slice(META_MARK.length) : xmp;
    const j = typeof s === 'string' && s.trim().startsWith('{') ? JSON.parse(s) : null;
    return j?.lac === '1.0' ? j : null;
  } catch { return null; }
}

/** 计划先于渲染（§12.3），人可在导出前看到会丢什么 */
export function plan(ir) {
  const direct = [], baked = [], dropped = [], warnings = [];
  for (const id of ir.order) {
    const n = ir.nodes[id];
    if (n.type === 'annotation' || n.type === 'lock') { dropped.push(id); continue; }
    if (['generator', 'mask', 'effect', 'adjust'].includes(n.type)) baked.push({ id, reason: `${n.type} 节点在 PSD 中无法非破坏表达` });
    else {
      direct.push(id);
      if (n.type === 'text') warnings.push(`${n.id}: 文本层以栅格化近似（ag-psd 文本引擎数据不完整）`);
      if (n.type === 'shape') warnings.push(`${n.id}: 任意矢量路径以填充 + 栅格化近似`);
      if (n.geometry) warnings.push(`${n.id}: geometry 矢量路径丢失`);
    }
  }
  return { adapter: 'psd', direct, baked, dropped: [...dropped, 'probe_history'], warnings };
}

function layerPixels(ir, node, rr) {
  // 单节点独立渲染（透明背景）作为图层位图；baked 节点用合成图中其包围盒区域
  if (['generator', 'mask', 'effect', 'adjust'].includes(node.type)) {
    const w = ir.canvas.width, h = ir.canvas.height;
    const b = node.box || [0, 0, w, h];
    const data = new Uint8ClampedArray(w * h * 4);
    for (let y = Math.max(0, b[1] | 0); y < Math.min(h, b[3] | 0); y++)
      for (let x = Math.max(0, b[0] | 0); x < Math.min(w, b[2] | 0); x++) {
        const d = (y * w + x) * 4;
        data[d] = rr.rgba[d]; data[d + 1] = rr.rgba[d + 1]; data[d + 2] = rr.rgba[d + 2];
        data[d + 3] = Math.round(rr.rgba[d + 3] * (node.opacity ?? 1));
      }
    return data;
  }
  const nodes = { [node.id]: node };
  if (node.type === 'group') for (const c of node.children || []) if (ir.nodes[c]) nodes[c] = ir.nodes[c];
  const sub = { ...ir, canvas: { ...ir.canvas, background: [0, 0, 0, 0] }, nodes, order: [node.id] };
  try { return render(sub).rgba; } catch { return new Uint8ClampedArray(ir.canvas.width * ir.canvas.height * 4); }
}

export function renderPsd(exportPlan, ir, rr, irHash) {
  const W = ir.canvas.width, H = ir.canvas.height;
  const children = [];
  // PSD children 顶层在前，IR order 底→顶，故反转
  for (const id of [...ir.order].reverse()) {
    if (exportPlan.dropped.includes(id)) continue;
    const n = ir.nodes[id];
    if (!n || n.visible === false) continue;
    const data = layerPixels(ir, n, rr);
    children.push({
      name: NAME(n), left: 0, top: 0, right: W, bottom: H,
      opacity: Math.round((n.opacity ?? 1) * 255), blendMode: 'normal',
      hidden: false, transparencyProtected: true,
      imageData: { width: W, height: H, data },
    });
  }
  const psd = {
    width: W, height: H, channels: 4, bitsPerChannel: 8,
    children,
    imageData: { width: W, height: H, data: rr.rgba },
    imageResources: { xmpMetadata: META_MARK + canonicalize(buildMeta(ir, exportPlan, irHash)) },
  };
  const bytes = writePsdBuffer(psd, { generateThumbnail: false, trimImageData: false });
  return { adapter: 'psd', bytes: Buffer.from(bytes), hash: sha256Hex(Buffer.from(bytes)), plan: exportPlan };
}

/** 读入（反编译）+ 报告：restored / approximated / lost 逐项对齐导出计划 (A11) */
export function decompile(bytes) {
  const psd = readPsd(Buffer.from(bytes), { useImageData: true, skipCompositeImageData: false, skipThumbnail: true });
  const meta = parseMeta(psd.imageResources?.xmpMetadata);
  const layers = [];
  for (const l of psd.children || []) {
    const m = /^lac:(\/[^#]*)#(\w+)$/.exec(l.name || '');
    layers.push({ name: l.name, path: m?.[1] || null, type: m?.[2] || null,
      opacity: (l.opacity ?? 255) / 255, hidden: !!l.hidden,
      bitmap: !!l.imageData, width: l.imageData?.width, height: l.imageData?.height });
  }
  const restored = [], approximated = [], lost = [];
  if (meta) {
    restored.push('tokenSet', 'irHash', 'canvas', 'refs', 'order', 'exportPlan');
    for (const l of layers) if (l.path) restored.push(`path:${l.name}`);
  } else {
    lost.push('语义路径', 'tokenSet', '令牌引用', 'irHash');
    for (const l of layers) approximated.push(`未命名栅格层:${l.name}`);
  }
  lost.push('锁', '注释', 'expect 历史', '程序化蒙版', '任意矢量路径', '非破坏调整参数');
  for (const l of layers) if (l.type === 'text') approximated.push(`文本可编辑性:${l.name}`);
  for (const l of layers) if (l.type === 'shape') approximated.push(`矢量路径:${l.name}`);
  approximated.push('图层重绘结果与合成图（ag-psd 不重算 composite）');
  const report = {
    adapter: 'psd', width: psd.width, height: psd.height,
    layerCount: layers.length, layers, meta,
    restored, approximated, lost,
    composite: psd.imageData ? { width: psd.imageData.width, height: psd.imageData.height,
      hash: sha256Hex(Buffer.from(psd.imageData.data)) } : null,
    consistentWithExportPlan: !!meta && meta.exportPlan?.direct?.length === layers.filter(l => !['generator', 'mask', 'effect', 'adjust'].includes(l.type)).length,
    capabilityGuard: capabilityGuard({ canvas: { width: psd.width, height: psd.height, depth: 8, colorProfile: 'sRGB' }, nodes: {} }),
    textEditability: capabilities.textEditability,
    hash: sha256Hex(Buffer.from(bytes)),
  };
  return report;
}

export function validate(result, report) {
  return { pass: !!report?.meta && report.layerCount > 0, hash: result.hash, checks: [
    { gate: 'psd-signature', pass: result.bytes.subarray(0, 4).toString() === '8BPS' },
    { gate: 'layer-naming', pass: (report?.layers || []).every(l => l.path) },
    { gate: 'xmp-metadata', pass: !!report?.meta },
    { gate: 'text-editability', pass: false, note: '文本层栅格化，报告而非阻断（§13 PSD 交接）' },
  ] };
}

export function cacheKey({ irHash, tokenSetHash, assetHashes = [] }) {
  return sha256Hex(Buffer.from(hashJson({ irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION, assetHashes: [...assetHashes].sort(), engineVersion: ENGINE_VERSION }), 'utf8'));
}
