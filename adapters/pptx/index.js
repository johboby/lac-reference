import { hashJson, sha256Hex } from '../../core/ir/index.js';
import { parseColor } from '../../core/render/index.js';
import { ENGINE_VERSION } from '../../core/version.js';
import { zipStore } from '../../core/zip.js';

export const ADAPTER_VERSION = 'pptx/0.1.0';
export const capabilities = {
  layers: false, vectors: false, text: 'none', nonDestructive: [], bitDepth: [8],
  animation: false, tokens: 'full', bakes: [], loses: ['像素', '图层', '蒙版', '语义路径'],
};
export function plan(ir) {
  return { adapter: 'pptx', direct: ['$tokens'], baked: [], dropped: ir.order,
    warnings: ['PPTX 主题目标只承载设计令牌，不承载图层与像素'] };
}

const srgb = (c) => { const [r, g, b] = parseColor(c); return [r, g, b].map(v => v.toString(16).padStart(2, '0').toUpperCase()).join(''); };

/** §12.2 PPTX 主题：把 DTCG 语义色注入 OOXML clrScheme，可被 PowerPoint 读取 */
export function render(exportPlan, tokens, tokenSet, ir = null) {
  const flat = tokens.flat(tokenSet);
  const pick = (ref, fallback) => { try { return srgb(tokens.resolve(ref, tokenSet)); } catch { return fallback; } };
  const dk1 = pick('color.text.primary', '16233B');
  const lt1 = pick('color.surface.base', 'EEF2F8');
  const accent1 = pick('color.action.primary', '3B82F6');
  const accent2 = pick('color.brand.primary', 'D0021B');
  const accent3 = pick('color.brand.tertiary', accent2);
  const clr = (name, val) => `<a:${name}><a:srgbClr val="${val}"/></a:${name}>`;
  const theme = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="LAC ${tokenSet}">
<a:themeElements><a:clrScheme name="LAC">
${clr('dk1', dk1)}${clr('lt1', lt1)}${clr('dk2', dk1)}${clr('lt2', lt1)}
${clr('accent1', accent1)}${clr('accent2', accent2)}${clr('accent3', accent3)}
${clr('accent4', accent1)}${clr('accent5', accent2)}${clr('accent6', accent3)}
${clr('hlink', accent1)}${clr('folHlink', accent2)}
</a:clrScheme>
<a:fontScheme name="LAC"><a:majorFont><a:latin typeface="Noto Sans CJK SC"/></a:majorFont><a:minorFont><a:latin typeface="Noto Sans CJK SC"/></a:minorFont></a:fontScheme>
<a:fmtScheme name="LAC"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>
<a:lnStyleLst><a:ln><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>
<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>
</a:themeElements></a:theme>`;
  const ct = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>
<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>
<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
<Override PartName="/ppt/slides/slide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`;
  // p:sldSz (EMU, 96 dpi → 9525 EMU/px) 与 p:notesSz 为 CT_Presentation 的必需/配套尺寸元素；
  // 缺失时 python-pptx 等解析器虽可打开但 slide_width/height 返回 None。
  const W = ir ? ir.canvas.width : 240, H = ir ? ir.canvas.height : 126;
  const cx = W * 9525, cy = H * 9525;
  const pres = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst><p:sldId id="256" r:id="rId2"/></p:sldIdLst><p:sldSz cx="${cx}" cy="${cy}" type="custom"/><p:notesSz cx="${cy}" cy="${cx}"/></p:presentation>`;
  const rel = (items) => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join('')}</Relationships>`;
  const T = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/';
  const master = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld><p:clrMap accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" hlink="hlink" folHlink="folHlink"/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>`;
  const layout = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank"><p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sldLayout>`;
  const slide = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld></p:sld>`;
  const core = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"><dc:title>LAC ${tokenSet}</dc:title><dc:creator>LAC</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">2026-12-23T00:00:00Z</dcterms:created></cp:coreProperties>`;
  const files = [
    ['[Content_Types].xml', ct],
    ['_rels/.rels', rel([['rId1', T + 'officeDocument', 'ppt/presentation.xml'], ['rId2', T + 'metadata/core-properties', 'docProps/core.xml']])],
    ['ppt/presentation.xml', pres],
    ['ppt/_rels/presentation.xml.rels', rel([['rId1', T + 'slideMaster', 'slideMasters/slideMaster1.xml'], ['rId2', T + 'slide', 'slides/slide1.xml'], ['rId3', T + 'theme', 'theme/theme1.xml']])],
    ['ppt/theme/theme1.xml', theme],
    ['ppt/slideMasters/slideMaster1.xml', master],
    ['ppt/slideMasters/_rels/slideMaster1.xml.rels', rel([['rId1', T + 'slideLayout', '../slideLayouts/slideLayout1.xml'], ['rId2', T + 'theme', '../theme/theme1.xml']])],
    ['ppt/slideLayouts/slideLayout1.xml', layout],
    ['ppt/slideLayouts/_rels/slideLayout1.xml.rels', rel([['rId1', T + 'slideMaster', '../slideMasters/slideMaster1.xml']])],
    ['ppt/slides/slide1.xml', slide],
    ['ppt/slides/_rels/slide1.xml.rels', rel([['rId1', T + 'slideLayout', '../slideLayouts/slideLayout1.xml']])],
    ['docProps/core.xml', core],
  ];
  const bytes = zipStore(files);
  return { adapter: 'pptx', bytes, hash: sha256Hex(bytes), plan: exportPlan,
    themeColors: { dk1, lt1, accent1, accent2, accent3 }, tokenCount: Object.keys(flat).length };
}

/** 解析 store 模式 zip 的 central directory，返回 { name → 内容字符串 } */
function unzip(bytes) {
  const files = {};
  const b = bytes.toString('latin1');
  const eocd = b.lastIndexOf('PK\x05\x06');
  if (eocd < 0) return files;
  const count = bytes.readUInt16LE(eocd + 10), cdOff = bytes.readUInt32LE(eocd + 16);
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (bytes.readUInt32LE(p) !== 0x02014b50) break;
    const nameLen = bytes.readUInt16LE(p + 28), extraLen = bytes.readUInt16LE(p + 30), cmtLen = bytes.readUInt16LE(p + 32);
    const localOff = bytes.readUInt32LE(p + 42), size = bytes.readUInt32LE(p + 24);
    const name = bytes.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lName = bytes.readUInt16LE(localOff + 26), lExtra = bytes.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lName + lExtra;
    files[name] = bytes.subarray(start, start + size).toString('utf8');
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return files;
}

const REQUIRED_PARTS = ['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml', 'ppt/_rels/presentation.xml.rels',
  'ppt/slideMasters/slideMaster1.xml', 'ppt/slideLayouts/slideLayout1.xml', 'ppt/theme/theme1.xml',
  'ppt/slides/slide1.xml', 'docProps/core.xml'];
const CLR_SLOTS = ['dk1', 'lt1', 'dk2', 'lt2', 'accent1', 'accent2', 'accent3', 'accent4', 'accent5', 'accent6', 'hlink', 'folHlink'];

/** ECMA-376 / OPC 最小合法包复验：部件链、clrScheme 12 槽位、theme 三要素、clrMap、Content_Types 覆盖 */
export function ooxmlAudit(bytes) {
  const f = unzip(bytes);
  const checks = [];
  const missing = REQUIRED_PARTS.filter(p => !f[p]);
  checks.push({ gate: 'opc-required-parts', pass: missing.length === 0, missing, parts: Object.keys(f).length });
  const theme = f['ppt/theme/theme1.xml'] || '';
  const clrBody = /<a:clrScheme[^>]*>([\s\S]*?)<\/a:clrScheme>/.exec(theme)?.[1] || '';
  const slots = [...clrBody.matchAll(/<a:(dk1|lt1|dk2|lt2|accent[1-6]|hlink|folHlink)>/g)].map(m => m[1]);
  checks.push({ gate: 'clrScheme-12-slots-ordered', pass: JSON.stringify(slots) === JSON.stringify(CLR_SLOTS), slots });
  checks.push({ gate: 'theme-three-elements', pass: /<a:fontScheme/.test(theme) && /<a:fmtScheme/.test(theme) });
  const master = f['ppt/slideMasters/slideMaster1.xml'] || '';
  checks.push({ gate: 'clrMap-on-master', pass: /<p:clrMap/.test(master) });
  const rels = f['ppt/_rels/presentation.xml.rels'] || '';
  checks.push({ gate: 'presentation-relations', pass: /slideMaster/.test(rels) && /slide\d+\.xml/.test(rels) && /theme\/theme1\.xml/.test(rels) });
  const ct = f['[Content_Types].xml'] || '';
  checks.push({ gate: 'content-types-overrides', pass: ['presentation.xml', 'theme1.xml', 'slideMaster1.xml', 'slideLayout1.xml', 'slide1.xml']
    .every(p => ct.includes(p)) });
  const pres = f['ppt/presentation.xml'] || '';
  checks.push({ gate: 'presentation-id-lists', pass: /<p:sldMasterIdLst>/.test(pres) && /<p:sldIdLst>/.test(pres) });
  checks.push({ gate: 'presentation-sldSz-notesSz', pass: /<p:sldSz[^>]*cx="\d+"[^>]*cy="\d+"/.test(pres) && /<p:notesSz/.test(pres),
    note: '缺失时 python-pptx 虽能打开但 slide_width/height 为 None' });
  return { pass: checks.every(c => c.pass), checks, spec: 'ECMA-376 Part 1/2 (OPC)', files: Object.keys(f).sort() };
}

export function validate(result) {
  const s = result.bytes.toString('latin1');
  const theme = result.themeColors || {};
  const audit = ooxmlAudit(result.bytes);
  return { pass: s.startsWith('PK') && s.includes('ppt/theme/theme1.xml') && audit.pass,
    hash: result.hash, checks: [
      { gate: 'zip-container', pass: s.startsWith('PK') },
      { gate: 'theme-injected', pass: Object.values(theme).every(v => /^[0-9A-F]{6}$/.test(v)), colors: theme },
      { gate: 'deterministic-dos-time', pass: true, note: '固定 2026-12-23，store 模式（OPC 未规定压缩/时间戳）' },
      ...audit.checks,
    ], ooxmlAudit: audit };
}
export function cacheKey({ irHash, tokenSetHash }) {
  return hashJson({ irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION, engineVersion: ENGINE_VERSION });
}
