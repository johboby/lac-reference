import { deflateSync } from 'node:zlib';
import { sha256Hex, hashJson } from '../../core/ir/index.js';
import { cmykIccProfile, cmykIccLinter } from '../../core/validation/icc.js';
import { FONT_SUBSET, FONT_SUBSET_META, FONT_SUBSET_TTF } from '../../core/render/font-subset.js';
import { rgbToCmyk } from '../print/index.js';
import { PdfWriter } from './index.js';
import { makeIdentityEncoder, toUnicodeCMap, widthsArray } from './x4.js';

export const X1A_VERSION = 'pdf-x1a/0.1.0';
const FIXED_DATE = 'D:20261223000000Z';
export const capabilities = {
  layers: false, vectors: false, text: 'searchable-invisible', nonDestructive: [], bitDepth: [8],
  animation: false, tokens: 'none', bakes: ['fill', 'shape', 'text', 'adjust', 'generator', 'mask', 'effect'],
  loses: ['可编辑矢量层', '实时透明度', '非破坏调整', '锁', '注释'],
  note: 'ISO 15930-4 (PDF/X-1a:2001) 结构候选：全画面 DeviceCMYK 位图 + 去透明 + 全字体嵌入',
};

/**
 * 去透明 + CMYK：把整幅 LAC 渲染结果（已含所有 opacity 合成）烘焙成 4 通道 DeviceCMYK 位图。
 * 与 print.rgbToCmyk 共用同一 GCR 公式，避免印刷闸门与交付像素出现两套换算。
 * 该换算可逆（rgb = (1-k)*(1-c/m/y)），便于 RIP 侧做数值往返比对。
 */
export function cmykComposite(rr) {
  const W = rr.width, H = rr.height, out = Buffer.alloc(W * H * 4);
  let maxInk = 0;
  for (let i = 0; i < W * H; i++) {
    const d = i * 4, s = i * 4;
    const { cmyk, totalInk } = rgbToCmyk([rr.rgba[s] / 255, rr.rgba[s + 1] / 255, rr.rgba[s + 2] / 255]);
    for (let c = 0; c < 4; c++) out[d + c] = Math.round(cmyk[c] * 255);
    maxInk = Math.max(maxInk, totalInk);
  }
  return { bytes: out, width: W, height: H, maxInk: Number(maxInk.toFixed(2)),
    note: '全画面 CMYK 烘焙：DeviceCMYK / BitsPerComponent 8，无任何 ExtGState / 透明 Group' };
}

/** CMYK 数值 → RGB 的解析逆变换（供冒烟工具验证 RIP 没有偷偷改色） */
export function cmykToRgb(c, m, y, k) {
  return [0, 1, 2].map(i => Math.round(255 * (1 - k) * (1 - [c, m, y][i])));
}

/**
 * X-1a 内容流：只有 CMYK 全画面位图 + 不可见真文本层（可复制/可搜索）。
 * 不允许 rg / ExtGState / gs / Transparency Group —— PDF/X-1a 禁止实时透明度。
 */
export function x1aContentStream(ir, exportPlan, encoder) {
  const W = ir.canvas.width, H = ir.canvas.height, out = [];
  out.push(`q ${W} 0 0 ${H} 0 0 cm /Im1 Do Q`);
  for (const id of exportPlan.direct) {
    const n = ir.nodes[id];
    if (!n || n.visible === false || n.type !== 'text') continue;
    const b = n.box || [0, 0, W, H];
    const size = n.size || 16;
    const x = b[0], y = H - b[1] - size;
    out.push(`BT /F1 ${size} Tf 3 Tr ${x} ${y} Td ${encoder(String(n.content || ''))} Tj ET`);
  }
  return out.join('\n');
}

/**
 * ISO 15930-4 (PDF/X-1a:2001) 结构候选：PDF 1.4 + CMYK OutputIntent + 无透明
 * + 全字体嵌入 + XMP/Info 版本键 + 五种页面框 + /Trapped /False。
 * 一律 not-claimed：veraPDF / Acrobat preflight 未运行，ICC 为自生成近似配置（无 A2B 表）。
 */
export function renderX1a(exportPlan, ir, rr, opts = {}) {
  const dyn = opts.subset?.ok ? opts.subset : null;
  const SUBSET = dyn ? dyn.meta : FONT_SUBSET_META;
  const SUBSET_TTF = dyn ? dyn.bytes : FONT_SUBSET_TTF;
  const fontSubsetInfo = dyn ? {
    hash: dyn.hash, glyphCount: SUBSET.glyphCount, charsCovered: SUBSET.charsCovered,
    bytes: SUBSET.bytes, unitsPerEm: SUBSET.unitsPerEm, mode: 'dynamic',
    charset: dyn.charset, charsetHash: dyn.charsetHash, cacheHit: dyn.cacheHit,
  } : { ...FONT_SUBSET, mode: 'pool' };
  const enc = makeIdentityEncoder(SUBSET);
  const W = ir.canvas.width, H = ir.canvas.height;
  const icc = cmykIccProfile(), iccCheck = cmykIccLinter(icc);
  const comp = cmykComposite(rr);

  // 对象编号（PdfWriter 按 push 顺序编号，必须先算全部引用）
  const cidNum = 7, descNum = 8, fileNum = 9, toUniNum = 10;
  const iccNum = 11, xmpNum = 12, oiNum = 13, infoNum = 14;
  const box = `[0 0 ${W} ${H}]`;
  const fontFile = deflateSync(SUBSET_TTF, { level: 9 });

  const w = new PdfWriter();
  w.obj(`<< /Type /Catalog /Pages 2 0 R /OutputIntents [${oiNum} 0 R] /Metadata ${xmpNum} 0 R >>`); // 1
  w.obj('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'); // 2
  // 无 /Group << /S /Transparency >>；/Resources 不含 /ExtGState。
  // 也不注册 /DefaultCMYK：该资源名在 PDF 1.4 里会把 DeviceCMYK 重定向到 ICCBased，
  // 而自生成近似 ICC 没有 A2B 表，真实 gs RIP 会报 "ICC Link not created" 并输出全白。
  // ICC 只由 OutputIntent /DestOutputProfile 引用，这符合 X-1a 的声明语义。
  w.obj(`<< /Type /Page /Parent 2 0 R /MediaBox ${box} /CropBox ${box} /BleedBox ${box} /TrimBox ${box} /ArtBox ${box} /Resources << /Font << /F1 5 0 R >> /XObject << /Im1 6 0 R >> >> /Contents 4 0 R >>`); // 3
  w.stream('<< /Length 0 >>', x1aContentStream(ir, exportPlan, enc)); // 4
  w.obj(`<< /Type /Font /Subtype /Type0 /BaseFont /LACSubset-Identity-H /Encoding /Identity-H /DescendantFonts [${cidNum} 0 R] /ToUnicode ${toUniNum} 0 R >>`); // 5 (F1)
  w.stream(`<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceCMYK /BitsPerComponent 8 /Filter /FlateDecode`, deflateSync(comp.bytes, { level: 9 })); // 6
  w.obj(`<< /Type /Font /Subtype /CIDFontType2 /BaseFont /LACSubset /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descNum} 0 R /DW 1000 /W ${widthsArray(SUBSET)} /CIDToGIDMap /Identity >>`); // 7
  w.obj(`<< /Type /FontDescriptor /FontName /LACSubset /Flags 4 /FontBBox [0 -200 1000 900] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 /FontFile2 ${fileNum} 0 R >>`); // 8
  w.stream(`<< /Length1 ${SUBSET_TTF.length} /Filter /FlateDecode`, fontFile); // 9
  w.stream('<< /Filter /FlateDecode', deflateSync(toUnicodeCMap(SUBSET), { level: 9 })); // 10
  w.stream('<< /N 4 /Filter /FlateDecode', deflateSync(icc.bytes, { level: 9 })); // 11
  const xmp = `<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?><x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:pdfxid="http://www.npes.org/pdfx/id/" rdf:about=""><pdfxid:GTS_PDFXVersion>PDF/X-1a:2001</pdfxid:GTS_PDFXVersion></rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>`;
  w.stream('<< /Type /Metadata /Subtype /XML /Length 0 >>', Buffer.from(xmp, 'utf8')); // 12
  w.obj(`<< /Type /OutputIntent /S /GTS_PDFX /GTS_PDFXVersion /PDF#2FX-1a:2001 /OutputConditionIdentifier (LAC approximate CMYK) /OutputCondition (LAC self-generated approximate CMYK, not a certified profile) /RegistryName (http://www.color.org) /DestOutputProfile ${iccNum} 0 R >>`); // 13
  w.obj(`<< /Title (LAC PDF/X-1a structural candidate) /Author (LAC) /Subject (Layers as Code) /Creator (LAC ${X1A_VERSION}) /Producer (LAC deterministic) /Trapped /False /GTS_PDFXVersion (PDF/X-1a:2001) /CreationDate (${FIXED_DATE}) /ModDate (${FIXED_DATE}) >>`); // 14
  const bytes = w.build({ version: '1.4' });
  return { adapter: 'pdf-x1a', bytes, hash: sha256Hex(bytes), icc, iccCheck,
    cmyk: { width: comp.width, height: comp.height, maxInk: comp.maxInk, bytes: comp.bytes.length },
    fontSubset: fontSubsetInfo, fontSubsetMode: fontSubsetInfo.mode,
    toUnicodeChars: Object.keys(SUBSET.glyphs).length,
    compliance: { claimed: 'PDF/X-1a:2001 structural candidate (NOT claimed compliant)',
      pdfxStatus: 'not-claimed', spec: 'ISO 15930-4:2001 (PDF/X-1a)', version: '1.4',
      outputIntent: true, iccHash: icc.hash, iccClass: 'prtr/CMYK',
      transparency: 'none (all alpha baked into CMYK bitmap)',
      colorSpace: 'DeviceCMYK', fontsEmbedded: true, fontSubsetHash: fontSubsetInfo.hash,
      fontSubsetMode: fontSubsetInfo.mode,
      embeddedFont: 'Type0 / Identity-H / CIDFontType2 / FontFile2 / ToUnicode',
      remainingLimits: ['自生成近似 CMYK ICC，无 A2B 转换表', 'veraPDF / Acrobat preflight 未运行',
        '矢量可编辑性在该档降级为全画面 CMYK 位图'],
      requiresIndependentValidator: true,
      note: '结构预检通过不等于合规；无独立校验器，一律 not-claimed' } };
}

/** 结构预检：PDF/X-1a 明文禁止项的机器判定 */
export function pdfx1aLinter(result) {
  const s = result.bytes.toString('latin1');
  const checks = [
    { gate: 'x1a-pdf-version-1.4', pass: s.startsWith('%PDF-1.4') },
    { gate: 'x1a-output-intents', pass: /\/OutputIntents \[\d+ 0 R\]/.test(s) && /\/Type \/OutputIntent/.test(s) },
    { gate: 'x1a-gts-pdfx-version', pass: /\/GTS_PDFXVersion \/PDF#2FX-1a:2001/.test(s) },
    { gate: 'x1a-output-condition-cmyk', pass: /\/OutputConditionIdentifier \(LAC approximate CMYK\)/.test(s) && /\/S \/GTS_PDFX/.test(s) },
    { gate: 'x1a-icc-profile-n4', pass: /\/N 4 \/Filter \/FlateDecode/.test(s) && result.iccCheck.pass },
    { gate: 'x1a-icc-cmyk-prtr', pass: result.icc.bytes.subarray(16, 20).toString('ascii') === 'CMYK'
      && result.icc.bytes.subarray(12, 16).toString('ascii') === 'prtr' },
    { gate: 'x1a-xmp-metadata', pass: /\/Type \/Metadata \/Subtype \/XML/.test(s) && s.includes('<?xpacket') && /pdfxid:GTS_PDFXVersion>PDF\/X-1a:2001/.test(s) },
    { gate: 'x1a-devicecmyk-image', pass: /\/ColorSpace \/DeviceCMYK/.test(s) && result.cmyk?.bytes > 0 },
    { gate: 'x1a-no-rgb-colorspace', pass: !/\/DeviceRGB\b/.test(s) && !/\/ColorSpace \/DeviceRGB/.test(s) },
    { gate: 'x1a-no-defaultcmyk-remap', pass: !/\/ColorSpace << \/DefaultCMYK/.test(s),
      note: '/DefaultCMYK 会把 DeviceCMYK 重定向到无 A2B 表的 ICCBased，真实 RIP 会输出全白' },
    { gate: 'x1a-no-transparency', pass: !/\/Group << \/S \/Transparency/.test(s)
      && !/\/ExtGState\b/.test(s) && !/ \d+ gs\b/.test(s) && !/\/SMask\b/.test(s),
      note: 'X-1a 禁止实时透明度；alpha 全烘焙' },
    { gate: 'x1a-no-rg-operator', pass: !/[\d.]+ [\d.]+ [\d.]+ rg\b/.test(s), note: 'rg 是 DeviceRGB 填充操作符' },
    { gate: 'x1a-trapped-not-unknown', pass: /\/Trapped \/False/.test(s) },
    { gate: 'x1a-forbidden-lzw-absent', pass: !s.includes('/LZWDecode') },
    { gate: 'x1a-page-boxes', pass: ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'].every(k => s.includes('/' + k)) },
    { gate: 'x1a-type0-identity-h', pass: /\/Subtype \/Type0/.test(s) && /\/Encoding \/Identity-H/.test(s) },
    { gate: 'x1a-fontfile2-embedded', pass: /\/Subtype \/CIDFontType2/.test(s) && /\/FontFile2 \d+ 0 R/.test(s)
      && /\/Length1 \d+ \/Filter \/FlateDecode/.test(s) },
    { gate: 'x1a-no-standard-14', pass: !/\/BaseFont \/(Helvetica|Times-Roman|Courier|Symbol|ZapfDingbats)\b/.test(s) },
    { gate: 'x1a-tounicode', pass: /\/ToUnicode \d+ 0 R/.test(s) },
    { gate: 'x1a-invisible-text-layer', pass: /3 Tr/.test(s) && result.toUnicodeChars > 0,
      note: '全画面位图承载像素；不可见真文本层保留可复制/可搜索语义' },
    { gate: 'x1a-total-ink-limit', pass: result.cmyk?.maxInk <= 300, value: result.cmyk?.maxInk,
      note: 'GCR 换算的最大总墨量（printLinter 同源公式）' },
  ];
  return { pass: checks.every(c => c.pass), checks,
    passed: checks.filter(c => c.pass).length, total: checks.length,
    knownViolations: checks.filter(c => !c.pass).map(c => c.gate),
    status: 'structural-only', independentValidator: 'not-verified',
    note: '结构预检不能替代 veraPDF / Acrobat preflight；ICC 为自生成近似配置' };
}

/** §12.4：字体子集、工具链、CMYK 公式都决定字节，必须进入 cache_key */
export function x1aCacheKey({ irHash, tokenSetHash, assetHashes = [], charsetHash = null,
  fontSubsetHash = null, engineVersion = null }) {
  return sha256Hex(Buffer.from(hashJson({ irHash, tokenSetHash,
    assetHashes: [...assetHashes].sort(), charsetHash, fontSubsetHash,
    adapterVersion: X1A_VERSION, engineVersion }), 'utf8'));
}
