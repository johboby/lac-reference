import { canonicalize, sha256Hex, hashJson } from '../../core/ir/index.js';
import { parseColor } from '../../core/render/index.js';
import { ENGINE_VERSION } from '../../core/version.js';
import { zipStore, unzipStore } from '../../core/zip.js';

export const ADAPTER_VERSION = 'sketch/0.1.0';
export const capabilities = {
  layers: true, vectors: true, text: 'full', nonDestructive: [], bitDepth: [8],
  animation: false, tokens: 'swatches', bakes: ['adjust', 'generator', 'mask', 'effect'],
  loses: ['timeline', '非破坏调整', '锁', '注释', '语义路径（仅存为图层名）'],
};

export function plan(ir) {
  const direct = [], baked = [], dropped = [];
  for (const id of ir.order) {
    const n = ir.nodes[id];
    if (['annotation', 'lock'].includes(n.type)) { dropped.push(id); continue; }
    if (['adjust', 'generator', 'mask', 'effect'].includes(n.type)) baked.push({ id, reason: `${n.type} 在 .sketch 目标中烘焙或省略` });
    else direct.push(id);
  }
  return { adapter: 'sketch', direct, baked, dropped,
    warnings: ir.timeline ? ['timeline 不由 .sketch 承载；动画走 Lottie / AE 桥'] : [] };
}

/** 由语义路径派生的确定性 UUID（绝不用随机源；同一 IR 永远同一 ID） */
function detUUID(seed) {
  const h = sha256Hex(Buffer.from('lac/sketch/uuid/' + seed, 'utf8')).slice(0, 32).toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
const color = (c) => {
  const [r, g, b] = parseColor(c).slice(0, 3);
  return { _class: 'color', alpha: 1, blue: Number((b / 255).toFixed(6)),
    green: Number((g / 255).toFixed(6)), red: Number((r / 255).toFixed(6)) };
};
const frame = (b) => ({ _class: 'rect', constrainProportions: false,
  height: b[3] - b[1], width: b[2] - b[0], x: b[0], y: b[1] });
const exportOptions = (id) => ({ _class: 'exportOptions', exportFormats: [],
  includedLayerIds: [], layerOptions: 0, name: id });

function layerFor(n, ir) {
  const b = n.box || [0, 0, ir.canvas.width, ir.canvas.height];
  const c = color(n.fill || n.color || '#000000');
  const base = {
    do_objectID: detUUID(n.path || n.id), booleanOperation: -1,
    exportOptions: exportOptions(n.id), frame: frame(b),
    isFixedToViewport: false, isFlippedHorizontal: false, isFlippedVertical: false,
    isLocked: false, isTemplate: false, isVisible: n.visible !== false,
    layerListExpandedType: 0, name: n.path || n.id, nameIsFixed: false,
    resizingConstraint: 63, resizingType: 0, rotation: 0, shouldBreakMaskChain: false,
    clippingMaskMode: 0, hasClippingMask: false,
    style: { _class: 'style', endMarkerType: 0, miterLimit: 10, startMarkerType: 0, windingRule: 1,
      fills: [{ _class: 'fill', isEnabled: true, color: c, fillType: 0,
        noiseIndex: 0, noiseIntensity: 0, patternFillType: 1, patternTileScale: 1 }],
      borders: [], borderOptions: { _class: 'borderOptions', isEnabled: true,
        dashPattern: [], lineCapStyle: 0, lineJoinStyle: 0 },
      colorControls: { _class: 'colorControls', isEnabled: false, brightness: 0,
        contrast: 1, hue: 0, saturation: 1 },
      contextSettings: { _class: 'graphicsContextSettings', blendMode: 0, opacity: n.opacity ?? 1 },
      innerShadows: [], shadows: [], blur: null },
  };
  if (n.type === 'text') {
    const size = n.size || 16;
    return { ...base, _class: 'text',
      attributedString: { _class: 'attributedString', string: String(n.content || ''),
        attributes: [{ _class: 'attributedStringAttribute', location: 0, length: String(n.content || '').length,
          attributes: { MSAttributedStringFontAttribute: { _class: 'fontDescriptor',
            attributes: { name: 'Helvetica', size } },
            MSAttributedStringColorAttribute: c, textStyleVerticalAlignmentKey: 0,
            kerning: 0, paragraphStyle: { _class: 'paragraphStyle', alignment: 0 } } }] },
      automaticallyDrawOnUnderlyingPath: false, dontSynchroniseWithSymbol: false,
      glyphBounds: '{{0, 0}, {0, 0}}', lineSpacingBehaviour: 2, textBehaviour: 0 };
  }
  if (n.type === 'shape') {
    const oval = n.kind === 'ellipse';
    return { ...base, _class: oval ? 'oval' : 'rectangle', edited: true, isClosed: true,
      pointRadiusBehaviour: 1, fixedRadius: 0, hasConvertedToNewRoundCorners: true,
      points: oval ? [
        { _class: 'curvePoint', cornerRadius: 0, curveFrom: '{0.5, 0}', curveMode: 2, curveTo: '{0.5, 1}', hasCurveFrom: true, hasCurveTo: true, point: '{0.5, 0}' },
        { _class: 'curvePoint', cornerRadius: 0, curveFrom: '{1, 0.5}', curveMode: 2, curveTo: '{0, 0.5}', hasCurveFrom: true, hasCurveTo: true, point: '{1, 0.5}' },
        { _class: 'curvePoint', cornerRadius: 0, curveFrom: '{0.5, 1}', curveMode: 2, curveTo: '{0.5, 0}', hasCurveFrom: true, hasCurveTo: true, point: '{0.5, 1}' },
        { _class: 'curvePoint', cornerRadius: 0, curveFrom: '{0, 0.5}', curveMode: 2, curveTo: '{1, 0.5}', hasCurveFrom: true, hasCurveTo: true, point: '{0, 0.5}' },
      ] : ['{0, 0}', '{1, 0}', '{1, 1}', '{0, 1}'].map(p => ({ _class: 'curvePoint',
        cornerRadius: 0, curveFrom: p, curveMode: 1, curveTo: p, hasCurveFrom: false, hasCurveTo: false, point: p })) };
  }
  // fill / 其他：用矩形承载，语义路径保留在 name
  return { ...base, _class: 'rectangle', edited: true, isClosed: true,
    pointRadiusBehaviour: 1, fixedRadius: 0, hasConvertedToNewRoundCorners: true,
    points: ['{0, 0}', '{1, 0}', '{1, 1}', '{0, 1}'].map(p => ({ _class: 'curvePoint',
      cornerRadius: 0, curveFrom: p, curveMode: 1, curveTo: p, hasCurveFrom: false, hasCurveTo: false, point: p })) };
}

/**
 * Sketch 文档（zip store）：document.json / meta.json / user.json / pages/<uuid>.json / previews/preview.png。
 * 与 PPTX 共用 core/zip.js 的确定性 ZIP，条目顺序与 DOS 时间固定。
 * 诚实边界：这是可被 Sketch 读取的最小结构文档，不是 Sketch 官方导出规范的完整实现，
 * 也不声称与某个具体 Sketch 版本的私有 schema 完全等价；语义路径只保留在图层 name。
 */
export function render(exportPlan, ir, opts = {}) {
  const W = ir.canvas.width, H = ir.canvas.height;
  const pageId = detUUID('page:' + (ir.id || 'LAC'));
  const docId = detUUID('document:' + (ir.id || 'LAC'));
  const layers = [...exportPlan.direct].reverse().map(id => layerFor(ir.nodes[id], ir)).filter(Boolean);
  const created = { commit: 'lac-deterministic', appVersion: 'LAC', build: 1,
    app: 'com.bohemiancoding.sketch3', compatibilityVersion: 99, version: 130,
    variant: 'NONAPPSTORE', coeditVersion: 0 };
  const document = { _class: 'document', do_objectID: docId, colorSpace: 0,
    currentPageIndex: 0, enableLayerInteraction: true, enableSliceInteraction: true,
    pages: [{ _class: 'pageRef', _ref: `pages/${pageId}` }],
    foreignLayerStyles: [], foreignSymbols: [], foreignTextStyles: [],
    layerStyles: {}, layerTextStyles: {}, layerSymbols: {},
    documentLayerStates: {}, fontReferences: [], sharedSwatches: null,
    grid: { _class: 'simpleGrid', isEnabled: false, gridSize: 8, thickGridTimes: 4 },
    rulerBase: { x: 0, y: 0 } };
  const meta = { commit: 'lac-deterministic',
    pagesAndArtboards: { [pageId]: { name: 'LAC Page', artboards: {} } },
    version: 130, fonts: [], compatibilityVersion: 99, app: 'com.bohemiancoding.sketch3',
    autosaved: 0, variant: 'NONAPPSTORE', created, saveHistory: ['NONAPPSTORE.1'],
    appVersion: 'LAC', build: 1, coeditVersion: 0 };
  const page = { _class: 'page', do_objectID: pageId, name: 'LAC Page', layers,
    frame: { _class: 'rect', constrainProportions: false, height: H, width: W, x: 0, y: 0 },
    isLocked: false, isVisible: true, nameIsFixed: false, booleanOperation: -1,
    exportOptions: exportOptions('page'), hasClickThrough: true,
    horizontalRulerData: { _class: 'rulerData', base: 0, guides: [] },
    verticalRulerData: { _class: 'rulerData', base: 0, guides: [] },
    includeBackgroundColorInExport: true, includeInCloudUpload: true,
    isFlowHome: false, resizesContent: false };
  const user = { document: { pageListHeight: 85, pageListCollapsed: 0 } };
  const files = [
    ['document.json', canonicalize(document) + '\n'],
    ['meta.json', canonicalize(meta) + '\n'],
    ['user.json', canonicalize(user) + '\n'],
    [`pages/${pageId}.json`, canonicalize(page) + '\n'],
  ];
  if (opts.previewPng) files.push(['previews/preview.png', opts.previewPng]);
  const bytes = zipStore(files);
  return { adapter: 'sketch', bytes, hash: sha256Hex(bytes), pageId, docId,
    layerCount: layers.length, parts: files.map(f => f[0]),
    compliance: { claimed: 'Sketch document structural candidate', appVersion: 'LAC',
      schemaVersion: 130, compatibilityVersion: 99,
      note: '可由 zip/JSON 复验的最小结构文档；不声称与 Sketch 官方 schema 完全等价' } };
}

const REQUIRED = ['document.json', 'meta.json', 'user.json'];
/** 结构复验：zip 条目、pageRef 引用链、图层公共字段、frame 数值、颜色 0–1 归一化 */
export function sketchAudit(result) {
  const f = unzipStore(result.bytes), checks = [];
  const names = Object.keys(f);
  checks.push({ gate: 'sketch-required-parts', pass: REQUIRED.every(p => names.includes(p)), parts: names });
  let document = {}, meta = {}, page = {};
  try { document = JSON.parse(f['document.json'].toString('utf8')); } catch { /* 留到断言 */ }
  try { meta = JSON.parse(f['meta.json'].toString('utf8')); } catch { /* 留到断言 */ }
  checks.push({ gate: 'sketch-document-class', pass: document._class === 'document'
    && !!document.do_objectID && Array.isArray(document.pages) });
  // Sketch 的 _ref 省略 .json 后缀，实际磁盘条目是 pages/<uuid>.json
  const ref = document.pages?.[0]?._ref;
  const pageId = ref ? (ref.startsWith('pages/') ? ref.slice(6) : ref) : '';
  const pagePath = pageId ? `pages/${pageId}.json` : '';
  checks.push({ gate: 'sketch-pageref-chain', pass: !!pagePath && !!f[pagePath]
    && meta.pagesAndArtboards?.[pageId] !== undefined, ref });
  try { page = JSON.parse(f[pagePath]?.toString('utf8') || '{}'); } catch { /* 留到断言 */ }
  checks.push({ gate: 'sketch-page-class', pass: page._class === 'page' && Array.isArray(page.layers)
    && page.do_objectID === pageId });
  const ls = page.layers || [];
  checks.push({ gate: 'sketch-layer-common-fields', pass: ls.length > 0 && ls.every(l =>
    l._class && l.do_objectID && l.frame?._class === 'rect' && l.style?._class === 'style'
    && typeof l.isVisible === 'boolean' && typeof l.name === 'string') });
  checks.push({ gate: 'sketch-color-normalized', pass: ls.every(l =>
    (l.style?.fills || []).every(fi => ['red', 'green', 'blue', 'alpha']
      .every(k => typeof fi.color?.[k] === 'number' && fi.color[k] >= 0 && fi.color[k] <= 1))) });
  checks.push({ gate: 'sketch-text-attributed-string', pass: ls.filter(l => l._class === 'text')
    .every(l => l.attributedString?._class === 'attributedString'
      && typeof l.attributedString.string === 'string'
      && Array.isArray(l.attributedString.attributes)
      && l.attributedString.attributes[0]?.attributes?.MSAttributedStringFontAttribute?.attributes?.size > 0) });
  checks.push({ gate: 'sketch-deterministic-uuid', pass: ls.every(l => /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/.test(l.do_objectID))
    && new Set(ls.map(l => l.do_objectID)).size === ls.length });
  // 语义路径必须真正成为 Sketch 图层的身份：name 是 IR 语义路径，
  // 且 do_objectID 由同一路径确定性派生（不是随机 UUID，也不是图层序号）。
  checks.push({ gate: 'sketch-semantic-path-layers', pass: ls.length > 0 && ls.every(l =>
    typeof l.name === 'string' && l.name.startsWith('/') && l.do_objectID === detUUID(l.name)),
    note: 'name = IR 语义路径，do_objectID = detUUID(语义路径)；保证 PSD 是出口而非身份来源' });
  return { pass: checks.every(c => c.pass), checks, layers: ls.length,
    spec: 'Sketch document JSON schema (structural audit)' };
}

export function validate(result) {
  const a = sketchAudit(result);
  return { pass: a.pass, hash: result.hash, checks: a.checks, sketchAudit: a };
}
export function cacheKey({ irHash, tokenSetHash }) {
  return hashJson({ irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION, engineVersion: ENGINE_VERSION });
}
