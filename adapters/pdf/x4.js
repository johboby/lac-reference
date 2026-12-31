import { deflateSync } from 'node:zlib';
import { sha256Hex, hashJson } from '../../core/ir/index.js';
import { srgbIccProfile, iccLinter } from '../../core/validation/icc.js';
import { FONT_SUBSET, FONT_SUBSET_META, FONT_SUBSET_TTF } from '../../core/render/font-subset.js';
import { PdfWriter, contentStream, bakedComposite } from './index.js';

export const X4_VERSION = 'pdf-x4/0.3.0';
const FIXED_DATE = 'D:20261223000000Z';
export { FONT_SUBSET };

/** 字符 → 2 字节 CID(=GID) 的十六进制串；未覆盖字符回退空格 GID */
export function makeIdentityEncoder(SUBSET) {
  const SPACE_GID = SUBSET.glyphs[' '] ?? 0;
  return (content) => {
    let s = '';
    for (const ch of String(content)) {
      const gid = SUBSET.glyphs[ch] ?? SPACE_GID;
      s += gid.toString(16).padStart(4, '0').toUpperCase();
    }
    return `<${s}>`;
  };
}

/** /ToUnicode CMap：CID(=GID) → Unicode，保证中文文本层可复制/可搜索 */
export function toUnicodeCMap(SUBSET) {
  const pairs = Object.entries(SUBSET.glyphs)
    .sort((a, b) => SUBSET.glyphs[a[0]] - SUBSET.glyphs[b[0]])
    .map(([ch, gid]) => `<${gid.toString(16).padStart(4, '0').toUpperCase()}> <${ch.codePointAt(0).toString(16).padStart(4, '0').toUpperCase()}>`);
  const head = `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n`;
  const chunks = [];
  for (let i = 0; i < pairs.length; i += 100) {
    const part = pairs.slice(i, i + 100);
    chunks.push(`${part.length} beginbfchar\n${part.join('\n')}\nendbfchar\n`);
  }
  return Buffer.from(head + chunks.join('') + 'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n', 'latin1');
}

/** 字体子集描述：/W 连续 CID 宽度数组（1000 单位 em） */
export function widthsArray(SUBSET) {
  const a = SUBSET.advances;
  const rows = [];
  for (let i = 0; i < a.length; i += 32) rows.push(a.slice(i, i + 32).join(' '));
  return `[0 [${rows.join('\n')}]]`;
}

/**
 * ISO 15930-7 (PDF/X-4) 结构候选：PDF 1.6 + OutputIntent(ICC) + 透明度 Group
 * + ExtGState + XMP/Info 版本键 + Type0/CIDFontType2 全字体嵌入（确定性子集 TTF）。
 * 诚实边界：无 veraPDF 独立校验；ICC 为自生成近似；像素仍由字模位图承载。
 * 一律 `not-claimed`，只作结构研究与预检材料，绝不声称合规。
 */
export function renderX4(exportPlan, ir, rr, opts = {}) {
  // 字体子集可注入：默认构建期全量池；传入 opts.subset 则按交付实际文本动态切分（内容寻址）
  const dyn = opts.subset?.ok ? opts.subset : null;
  const SUBSET = dyn ? dyn.meta : FONT_SUBSET_META;
  const SUBSET_TTF = dyn ? dyn.bytes : FONT_SUBSET_TTF;
  const fontSubsetInfo = dyn ? {
    hash: dyn.hash, glyphCount: SUBSET.glyphCount, charsCovered: SUBSET.charsCovered,
    bytes: SUBSET.bytes, unitsPerEm: SUBSET.unitsPerEm,
    mode: 'dynamic', charset: dyn.charset, charsetHash: dyn.charsetHash, cacheHit: dyn.cacheHit,
  } : { ...FONT_SUBSET, mode: 'pool' };
  const identityEncoder = makeIdentityEncoder(SUBSET);
  const W = ir.canvas.width, H = ir.canvas.height;
  const icc = srgbIccProfile(), iccCheck = iccLinter(icc);
  const cjkMap = new Map(), cjkImages = [];
  const cjkBitmap = opts.cjkBitmap;
  if (cjkBitmap) for (const id of exportPlan.direct) {
    const n = ir.nodes[id];
    if (n?.type !== 'text' || !/[^\x20-\x7e]/.test(String(n.content || ''))) continue;
    const name = `Cjk${cjkImages.length + 1}`;
    cjkMap.set(id, name); cjkImages.push({ name, ...cjkBitmap(n) });
  }
  const alphas = [...new Set(exportPlan.direct.map(id => ir.nodes[id])
    .filter(n => n && typeof n.opacity === 'number' && n.opacity < 1)
    .map(n => Math.max(0, Math.min(1, n.opacity))))].sort((a, b) => a - b);
  const gsMap = new Map(alphas.map((a, i) => [a, `GS${i + 1}`]));

  // 对象编号规划（PdfWriter 按 push 顺序编号，必须先算全部引用）
  const cjkStart = 7;                                  // 1..6 固定：Catalog/Pages/Page/Contents/F1/Im1
  const gsStart = cjkStart + cjkImages.length;
  const cidNum = gsStart + gsMap.size;
  const descNum = cidNum + 1, fileNum = cidNum + 2, toUniNum = cidNum + 3;
  const iccNum = cidNum + 4;
  const xmpNum = iccNum + 1, oiNum = xmpNum + 1, infoNum = oiNum + 1;
  const gsRes = gsMap.size ? ` /ExtGState << ${[...gsMap].map(([, name], i) => `/${name} ${gsStart + i} 0 R`).join(' ')} >>` : '';
  const xobjs = ['/Im1 6 0 R', ...cjkImages.map((c, i) => `/${c.name} ${cjkStart + i} 0 R`)].join(' ');
  const box = `[0 0 ${W} ${H}]`;
  const fontBBox = '[0 -200 1000 900]';
  const fontFile = deflateSync(SUBSET_TTF, { level: 9 });

  const w = new PdfWriter();
  w.obj(`<< /Type /Catalog /Pages 2 0 R /OutputIntents [${oiNum} 0 R] /Metadata ${xmpNum} 0 R >>`);           // 1
  w.obj('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');                                                        // 2
  w.obj(`<< /Type /Page /Parent 2 0 R /MediaBox ${box} /CropBox ${box} /BleedBox ${box} /TrimBox ${box} /ArtBox ${box} /Group << /S /Transparency /CS /DeviceRGB /I true >> /Resources << /Font << /F1 5 0 R >> /XObject << ${xobjs} >>${gsRes} >> /Contents 4 0 R >>`); // 3
  w.stream('<< /Length 0 >>', contentStream(ir, exportPlan, rr, exportPlan.baked.length > 0, cjkMap, gsMap, identityEncoder)); // 4
  w.obj(`<< /Type /Font /Subtype /Type0 /BaseFont /LACSubset-Identity-H /Encoding /Identity-H /DescendantFonts [${cidNum} 0 R] /ToUnicode ${toUniNum} 0 R >>`); // 5 (F1)
  if (exportPlan.baked.length) {                                                                            // 6 (Im1)
    const comp = bakedComposite(ir, exportPlan);
    w.stream(`<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode`, deflateSync(comp.rgb, { level: 9 }));
  } else w.obj('<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 3 >>');
  for (const c of cjkImages) w.stream(`<< ${c.streamDict}`, deflateSync(c.mask, { level: 9 }));
  for (const [a] of gsMap) w.obj(`<< /Type /ExtGState /ca ${a.toFixed(4)} /CA ${a.toFixed(4)} >>`);
  // 字体对象簇：CIDFontType2 / FontDescriptor / FontFile2 / ToUnicode
  w.obj(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /LACSubset /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descNum} 0 R /DW 1000 /W ${widthsArray(SUBSET)} /CIDToGIDMap /Identity >>`);
  w.obj(`<< /Type /FontDescriptor /FontName /LACSubset /Flags 4 /FontBBox ${fontBBox} /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 /FontFile2 ${fileNum} 0 R >>`);
  w.stream(`<< /Length1 ${SUBSET_TTF.length} /Filter /FlateDecode`, fontFile);
  w.stream('<< /Filter /FlateDecode', deflateSync(toUnicodeCMap(SUBSET), { level: 9 }));
  // ICC / XMP / OutputIntent / Info
  w.stream('<< /N 3 /Filter /FlateDecode', deflateSync(icc.bytes, { level: 9 }));
  const xmp = `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:pdfxid="http://www.npes.org/pdfx/id/" rdf:about=""><pdfxid:GTS_PDFXVersion>PDF/X-4</pdfxid:GTS_PDFXVersion></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  w.stream('<< /Type /Metadata /Subtype /XML /Length 0 >>', Buffer.from(xmp, 'utf8'));
  w.obj(`<< /Type /OutputIntent /S /GTS_PDFX /GTS_PDFXVersion /PDF#2FX-4 /OutputConditionIdentifier (sRGB IEC61966-2.1) /OutputCondition (LAC self-generated approximate sRGB) /RegistryName (http://www.color.org) /DestOutputProfile ${iccNum} 0 R >>`);
  w.obj(`<< /Title (LAC PDF/X-4 structural candidate) /Author (LAC) /Subject (Layers as Code) /Creator (LAC ${X4_VERSION}) /Producer (LAC deterministic) /Trapped /False /GTS_PDFXVersion (PDF/X-4) /CreationDate (${FIXED_DATE}) /ModDate (${FIXED_DATE}) >>`);
  const bytes = w.build({ version: '1.6' });
  return { adapter: 'pdf-x4', bytes, hash: sha256Hex(bytes), icc, iccCheck,
    extGStates: gsMap.size, cjkGlyphImages: cjkImages.length,
    fontSubset: fontSubsetInfo, fontSubsetMode: fontSubsetInfo.mode,
    toUnicodeChars: Object.keys(SUBSET.glyphs).length,
    compliance: { claimed: 'PDF/X-4 structural candidate (NOT claimed compliant)', pdfxStatus: 'not-claimed',
      spec: 'ISO 15930-7:2010 (PDF/X-4)', version: '1.6', outputIntent: true, iccHash: icc.hash,
      transparency: 'live (ExtGState + /Group /S /Transparency)',
      fontsEmbedded: true, fontSubsetHash: fontSubsetInfo.hash,
      fontSubsetMode: fontSubsetInfo.mode,
      ...(dyn ? {} : { fontSubsetFallback: '构建期全量池（运行时 fontTools 不可用或未启用动态切分）' }),
      embeddedFont: 'Type0 / Identity-H / CIDFontType2 / FontFile2 / ToUnicode',
      knownViolations: [],
      remainingLimits: ['自生成近似 ICC，非官方配置文件', 'veraPDF / Acrobat preflight 未运行',
        '画布像素由字模位图承载，嵌入字体用于可搜索文本层'],
      requiresIndependentValidator: true,
      note: '结构预检通过不等于合规；无独立校验器，一律 not-claimed' } };
}

/** 结构预检：只做可机器判定的字节/键检查；不替代独立校验器 */
export function pdfx4Linter(result) {
  const s = result.bytes.toString('latin1');
  const checks = [
    { gate: 'x4-pdf-version-1.6', pass: s.startsWith('%PDF-1.6') },
    { gate: 'x4-output-intents', pass: /\/OutputIntents \[\d+ 0 R\]/.test(s) && /\/Type \/OutputIntent/.test(s) },
    { gate: 'x4-gts-pdfx-version', pass: /\/GTS_PDFXVersion \/PDF#2FX-4/.test(s) },
    { gate: 'x4-output-condition', pass: /\/OutputConditionIdentifier \(sRGB/.test(s) && /\/S \/GTS_PDFX/.test(s) },
    { gate: 'x4-icc-profile-n3', pass: /\/N 3 \/Filter \/FlateDecode/.test(s) && result.iccCheck.pass },
    { gate: 'x4-xmp-metadata', pass: /\/Type \/Metadata \/Subtype \/XML/.test(s) && s.includes('<?xpacket') && /pdfxid:GTS_PDFXVersion>PDF\/X-4/.test(s) },
    { gate: 'x4-transparency-group', pass: /\/Group << \/S \/Transparency/.test(s) },
    { gate: 'x4-trapped-not-unknown', pass: /\/Trapped \/False/.test(s) },
    { gate: 'x4-forbidden-lzw-absent', pass: !s.includes('/LZWDecode') },
    { gate: 'x4-page-boxes', pass: ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'].every(k => s.includes('/' + k)) },
    { gate: 'x4-type0-identity-h', pass: /\/Subtype \/Type0/.test(s) && /\/Encoding \/Identity-H/.test(s) },
    { gate: 'x4-cid-system-info', pass: /\/CIDSystemInfo << \/Registry \(Adobe\) \/Ordering \(Identity\) \/Supplement 0 >>/.test(s) },
    { gate: 'x4-cid-to-gid-identity', pass: /\/CIDToGIDMap \/Identity/.test(s) && /\/W \[0 \[/.test(s) },
    { gate: 'x4-fontfile2-embedded', pass: /\/Subtype \/CIDFontType2/.test(s) && /\/FontFile2 \d+ 0 R/.test(s)
      && /\/Length1 \d+ \/Filter \/FlateDecode/.test(s), note: '确定性子集 TTF 嵌入' },
    { gate: 'x4-fonts-embedded', pass: /\/FontFile2 \d+ 0 R/.test(s) && !/\/BaseFont \/Helvetica/.test(s)
      && result.compliance.fontsEmbedded === true },
    { gate: 'x4-tounicode', pass: /\/ToUnicode \d+ 0 R/.test(s) },
    { gate: 'x4-no-standard-14', pass: !/\/BaseFont \/(Helvetica|Times-Roman|Courier|Symbol|ZapfDingbats)\b/.test(s) },
  ];
  return { pass: checks.every(c => c.pass), checks,
    passed: checks.filter(c => c.pass).length, total: checks.length,
    knownViolations: checks.filter(c => !c.pass).map(c => c.gate),
    status: 'structural-only', independentValidator: 'not-verified',
    note: '结构预检不能替代 veraPDF / Acrobat preflight；ICC 为自生成近似配置' };
}

/** §12.4：动态字体子集与工具链都决定字节，必须进入 cache_key，不得只依赖 IR */
export function cacheKey({ irHash, tokenSetHash, assetHashes = [], charsetHash = null,
  fontSubsetHash = null, engineVersion = null }) {
  return sha256Hex(Buffer.from(hashJson({ irHash, tokenSetHash,
    assetHashes: [...assetHashes].sort(), charsetHash, fontSubsetHash,
    adapterVersion: X4_VERSION, engineVersion }), 'utf8'));
}
