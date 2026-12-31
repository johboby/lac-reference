import { sha256Hex } from '../ir/index.js';

/** 自生成近似 sRGB ICC v2.3（'mntr'/'RGB '/'XYZ '），固定日期与标签顺序，字节级确定 */
const S15 = (v) => Math.round(v * 65536);
const U8F8 = (v) => Math.round(v * 256);
function xyzType(x, y, z) {
  const b = Buffer.alloc(20);
  b.write('XYZ ', 0, 'ascii'); b.writeUInt32BE(0, 4);
  b.writeInt32BE(S15(x), 8); b.writeInt32BE(S15(y), 12); b.writeInt32BE(S15(z), 16);
  return b;
}
function textType(s) {
  const b = Buffer.alloc(8 + s.length + 1);
  b.write('text', 0, 'ascii'); b.writeUInt32BE(0, 4); b.write(s, 8, 'ascii');
  return b;
}
function descType(s) {
  const ascii = Buffer.from(s + '\0', 'ascii');
  const b = Buffer.alloc(12 + 78 + 4 + 2 + 67 + 2 + 2 + 6 + 12);
  b.write('desc', 0, 'ascii'); b.writeUInt32BE(0, 4);
  b.writeUInt32BE(ascii.length, 8); ascii.copy(b, 12);
  // unicode/scriptcode 字段留空（确定性）
  return b;
}
function curveType(gamma) {
  const b = Buffer.alloc(16);
  b.write('curv', 0, 'ascii'); b.writeUInt32BE(0, 4);
  b.writeUInt32BE(1, 8); b.writeUInt16BE(U8F8(gamma), 12);
  return b;
}

export function srgbIccProfile() {
  const tags = [
    ['desc', descType('LAC self-generated approximate sRGB (not a certified profile)')],
    ['wtpt', xyzType(0.9642, 1.0, 0.8249)],
    ['rXYZ', xyzType(0.4360, 0.2225, 0.0139)],
    ['gXYZ', xyzType(0.3851, 0.7169, 0.0971)],
    ['bXYZ', xyzType(0.1431, 0.0606, 0.7141)],
    ['rTRC', curveType(2.2)], ['gTRC', curveType(2.2)], ['bTRC', curveType(2.2)],
    ['cprt', textType('LAC deterministic ICC')],
  ];
  const header = Buffer.alloc(128);
  header.write('LAC ', 4, 'ascii');
  header.writeUInt32BE(0x02300000, 8);
  header.write('mntr', 12, 'ascii'); header.write('RGB ', 16, 'ascii'); header.write('XYZ ', 20, 'ascii');
  header.writeUInt16BE(2026, 24); header.writeUInt16BE(12, 26); header.writeUInt16BE(23, 28);
  header.writeUInt16BE(0, 30); header.writeUInt16BE(0, 32); header.writeUInt16BE(0, 34);
  header.write('acsp', 36, 'ascii'); header.write('APPL', 40, 'ascii');
  header.write('LAC ', 48, 'ascii');
  header.writeInt32BE(S15(0.9642), 68); header.writeInt32BE(S15(1.0), 72); header.writeInt32BE(S15(0.8249), 76);
  header.write('LAC ', 80, 'ascii');
  let off = 128 + 4 + tags.length * 12;
  const entries = [], bodies = [];
  for (const [sig, body] of tags) {
    const padded = Buffer.alloc(Math.ceil(body.length / 4) * 4);
    body.copy(padded);
    const e = Buffer.alloc(12);
    e.write(sig, 0, 'ascii'); e.writeUInt32BE(off, 4); e.writeUInt32BE(padded.length, 8);
    entries.push(e); bodies.push(padded); off += padded.length;
  }
  header.writeUInt32BE(off, 0);
  const bytes = Buffer.concat([header, Buffer.from([0, 0, 0, tags.length]), ...entries, ...bodies]);
  return { bytes, hash: sha256Hex(bytes), spec: 'ICC v2.3 / mntr / RGB / XYZ / acsp',
    note: '自生成近似 sRGB 配置（非官方 ICC），lcms 可解析；不声称色彩管理合规' };
}

/** sRGB 电光转换的逆（线性化），用于把 GCR 近似的 RGB 送进 PCS XYZ 矩阵 */
const srgbLinear = (u) => u <= 0.04045 ? u / 12.92 : ((u + 0.055) / 1.055) ** 2.4;
const SRGB_MATRIX = [[0.4360, 0.3851, 0.1431], [0.2225, 0.7169, 0.0606], [0.0139, 0.0971, 0.7141]];
/** GCR 近似的 CMYK → PCS XYZ（与 core/render、print.rgbToCmyk 同一套换算） */
function cmykToXyz(c, m, y, k) {
  const rgb = [(1 - k) * (1 - c), (1 - k) * (1 - m), (1 - k) * (1 - y)].map(srgbLinear);
  return SRGB_MATRIX.map(row => row.reduce((s, a, i) => s + a * rgb[i], 0));
}
const U16 = (v) => Math.max(0, Math.min(65535, Math.round(v)));
/**
 * ICC v2.3 lut16Type ('mft2') A2B0 标签：4 输入通道(CMYK) → 3 输出通道(PCS XYZ)。
 * 头 48B（签名/通道数/网格点数/3×3 单位矩阵）+ 4×256 输入表 + G^4×3 CLUT + 3×256 输出表。
 * CLUT 按「第一输入通道变化最慢、最后最快」排列，节点值用 PCS XYZ 16-bit 编码（XYZ/1.99997）。
 * 网格 G=5（625 节点）是确定性与体积的折中；G 提高只增加 CLUT 体积，不改变结构。
 * 诚实边界：CLUT 内容来自 GCR 近似模型，不是印刷机特性数据，色彩数值精度未校准。
 */
export function cmykA2B0Tag(grid = 5) {
  const head = Buffer.alloc(48);
  head.write('mft2', 0, 'ascii');
  head[8] = 4; head[9] = 3; head[10] = grid; head[11] = 0;
  for (let i = 0; i < 9; i++) head.writeInt32BE(i % 4 === 0 ? 65536 : 0, 12 + 4 * i);
  const ident = Buffer.alloc(256 * 2);
  for (let j = 0; j < 256; j++) ident.writeUInt16BE(U16(j / 255 * 65535), j * 2);
  const inputs = Buffer.concat([ident, ident, ident, ident]);
  const clut = Buffer.alloc(grid ** 4 * 3 * 2);
  const idx = Array.from({ length: grid }, (_, t) => t / (grid - 1));
  let n = 0;
  for (const c of idx) for (const m of idx) for (const y of idx) for (const k of idx) {
    for (const X of cmykToXyz(c, m, y, k)) {
      clut.writeUInt16BE(U16(X / 1.99997 * 65535), n); n += 2;
    }
  }
  const outputs = Buffer.concat([ident, ident, ident]);
  return { bytes: Buffer.concat([head, inputs, clut, outputs]),
    grid, inputChannels: 4, outputChannels: 3, clutPoints: grid ** 4,
    note: 'ICC v2.3 lut16Type / A2B0；CLUT 为 GCR 近似模型，非印刷特性数据' };
}

/**
 * 自生成近似 CMYK ICC v2.3（'prtr'/'CMYK'/'XYZ '），固定日期与标签顺序，字节级确定。
 * 供 PDF/X-1a 结构候选的 OutputIntent /DestOutputProfile 使用：
 * X-1a 要求输出意图指向 CMYK 输出配置文件，不能用 sRGB 的 mntr/RGB 配置凑数。
 * 含 desc/wtpt/cprt/A2B0；A2B0 是真实色彩转换的入口：lcms 可 buildTransform，
 * gs 的 ICCBased /N 4 路径不再报 "ICC Link not created" 输出全白。
 * 诚实边界：CLUT 是 GCR 近似模型而非印刷特性文件，不声称色彩管理精度合规。
 */
export function cmykIccProfile() {
  const tags = [
    ['desc', descType('LAC self-generated approximate CMYK (not a certified profile)')],
    ['wtpt', xyzType(0.9642, 1.0, 0.8249)],
    ['cprt', textType('LAC deterministic ICC')],
    ['A2B0', cmykA2B0Tag().bytes],
  ];
  const header = Buffer.alloc(128);
  header.write('LAC ', 4, 'ascii');
  header.writeUInt32BE(0x02300000, 8);
  header.write('prtr', 12, 'ascii'); header.write('CMYK', 16, 'ascii'); header.write('XYZ ', 20, 'ascii');
  header.writeUInt16BE(2026, 24); header.writeUInt16BE(12, 26); header.writeUInt16BE(23, 28);
  header.writeUInt16BE(0, 30); header.writeUInt16BE(0, 32); header.writeUInt16BE(0, 34);
  header.write('acsp', 36, 'ascii'); header.write('APPL', 40, 'ascii');
  header.write('LAC ', 48, 'ascii');
  header.writeInt32BE(S15(0.9642), 68); header.writeInt32BE(S15(1.0), 72); header.writeInt32BE(S15(0.8249), 76);
  header.write('LAC ', 80, 'ascii');
  let off = 128 + 4 + tags.length * 12;
  const entries = [], bodies = [];
  for (const [sig, body] of tags) {
    const padded = Buffer.alloc(Math.ceil(body.length / 4) * 4);
    body.copy(padded);
    const e = Buffer.alloc(12);
    e.write(sig, 0, 'ascii'); e.writeUInt32BE(off, 4); e.writeUInt32BE(padded.length, 8);
    entries.push(e); bodies.push(padded); off += padded.length;
  }
  header.writeUInt32BE(off, 0);
  const bytes = Buffer.concat([header, Buffer.from([0, 0, 0, tags.length]), ...entries, ...bodies]);
  const a2b0 = cmykA2B0Tag();
  return { bytes, hash: sha256Hex(bytes), spec: 'ICC v2.3 / prtr / CMYK / XYZ / acsp / A2B0(mft2)',
    a2b0: { grid: a2b0.grid, inputChannels: 4, outputChannels: 3, clutPoints: a2b0.clutPoints,
      bytes: a2b0.bytes.length },
    note: '自生成近似 CMYK 配置，含确定性 A2B0 lut16Type；lcms 可 buildTransform，但 CLUT 是 GCR 近似模型而非印刷特性文件' };
}

export function cmykIccLinter(icc) {
  const b = icc.bytes, a2 = cmykA2B0Tag();
  const tagCount = b.readUInt32BE(128);
  const a2Offset = (() => {
    for (let i = 0; i < tagCount; i++) {
      const e = 132 + i * 12;
      if (b.subarray(e, e + 4).toString('ascii') === 'A2B0') return b.readUInt32BE(e + 4);
    }
    return -1;
  })();
  const head = a2Offset >= 0 ? b.subarray(a2Offset, a2Offset + 48) : Buffer.alloc(0);
  const checks = [
    { gate: 'icc-signature-acsp', pass: b.subarray(36, 40).toString('ascii') === 'acsp' },
    { gate: 'icc-version-2.3', pass: b.readUInt32BE(8) === 0x02300000 },
    { gate: 'icc-device-class-prtr', pass: b.subarray(12, 16).toString('ascii') === 'prtr' },
    { gate: 'icc-color-space-cmyk', pass: b.subarray(16, 20).toString('ascii') === 'CMYK' },
    { gate: 'icc-pcs-xyz', pass: b.subarray(20, 24).toString('ascii') === 'XYZ ' },
    { gate: 'icc-size-consistent', pass: b.readUInt32BE(0) === b.length },
    { gate: 'icc-tag-table', pass: tagCount === 4
      && ['desc', 'wtpt', 'cprt', 'A2B0'].every(s => b.includes(Buffer.from(s, 'ascii'))) },
    { gate: 'icc-a2b0-mft2', pass: a2Offset > 0 && head.subarray(0, 4).toString('ascii') === 'mft2'
      && head[8] === 4 && head[9] === 3 && head[10] === a2.grid },
    { gate: 'icc-a2b0-table-length', pass: a2Offset > 0
      && b.readUInt32BE(132 + [...Array(tagCount).keys()].find(i =>
        b.subarray(132 + i * 12, 136 + i * 12).toString('ascii') === 'A2B0') * 12 + 8)
        % 4 === 0 && a2.bytes.length === 48 + 4 * 512 + a2.clutPoints * 3 * 2 + 3 * 512 },
    { gate: 'icc-a2b0-deterministic', pass: a2Offset > 0
      && b.subarray(a2Offset, a2Offset + a2.bytes.length).equals(a2.bytes) },
  ];
  return { pass: checks.every(c => c.pass), checks, hash: icc.hash,
    note: '结构预检通过不等于官方 ICC 合规；A2B0 存在证明转换路径可用，CLUT 数值仍为近似模型' };
}

/** 结构预检：只做可机器判定的字节/键检查，不替代独立校验器 */
export function iccLinter(icc) {
  const b = icc.bytes;
  const checks = [
    { gate: 'icc-signature-acsp', pass: b.subarray(36, 40).toString('ascii') === 'acsp' },
    { gate: 'icc-version-2.3', pass: b.readUInt32BE(8) === 0x02300000 },
    { gate: 'icc-device-class-mntr', pass: b.subarray(12, 16).toString('ascii') === 'mntr' },
    { gate: 'icc-color-space-rgb', pass: b.subarray(16, 20).toString('ascii') === 'RGB ' },
    { gate: 'icc-pcs-xyz', pass: b.subarray(20, 24).toString('ascii') === 'XYZ ' },
    { gate: 'icc-size-consistent', pass: b.readUInt32BE(0) === b.length },
    { gate: 'icc-tag-table', pass: b.readUInt32BE(128) >= 9 },
    { gate: 'icc-rgb-trc-tags', pass: ['rXYZ', 'gXYZ', 'bXYZ', 'rTRC', 'gTRC', 'bTRC']
      .every(s => b.includes(Buffer.from(s, 'ascii'))) },
  ];
  return { pass: checks.every(c => c.pass), checks, hash: icc.hash,
    note: '结构预检通过不等于官方 ICC 合规；配置自生成、日期固定、字节确定' };
}
