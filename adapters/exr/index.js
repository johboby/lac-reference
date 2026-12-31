import { sha256Hex, hashJson } from '../../core/ir/index.js';
import { ENGINE_VERSION } from '../../core/version.js';

export const ADAPTER_VERSION = 'exr/0.1.0';
export const EXR_VERSION = 'OpenEXR 1.7 / single-part scanline / NO_COMPRESSION / FLOAT RGBA';
export const capabilities = {
  layers: false, vectors: false, text: 'none', nonDestructive: [], bitDepth: [16, 32],
  animation: false, tokens: 'none', bakes: ['all'],
  loses: ['图层语义', '文本可编辑性', 'timeline', '令牌语义', '矢量路径'],
};

export function plan(ir) {
  return { adapter: 'exr', direct: [], baked: ir.order.slice(),
    dropped: [], warnings: ['OpenEXR 只承载最终合成画面的线性/浮点像素，不承载图层与语义'] };
}

/** EXR 属性：name\0 type\0 size:int32 data */
const attr = (name, type, data) => {
  const n = Buffer.from(name + '\0', 'ascii'), t = Buffer.from(type + '\0', 'ascii');
  const sz = Buffer.alloc(4); sz.writeInt32LE(data.length, 0);
  return Buffer.concat([n, t, sz, data]);
};
const box2i = (w, h) => {
  const b = Buffer.alloc(16);
  b.writeInt32LE(0, 0); b.writeInt32LE(0, 4);
  b.writeInt32LE(w - 1, 8); b.writeInt32LE(h - 1, 12);
  return b;
};
const f32 = (v) => { const b = Buffer.alloc(4); b.writeFloatLE(v, 0); return b; };

/** chlist：字母序 A,B,G,R；每通道 18B + 末尾 \0 */
function channelList() {
  const one = (name) => {
    const b = Buffer.alloc(18);
    b.write(name, 0, 'ascii');           // name\0
    b.writeInt32LE(2, 2);                // pixelType = FLOAT (2)
    b[6] = 0;                            // pLinear
    // 7..9 reserved
    b.writeInt32LE(1, 10); b.writeInt32LE(1, 14); // xSampling / ySampling
    return b;
  };
  return Buffer.concat([...['A', 'B', 'G', 'R'].map(one), Buffer.from([0])]);
}

/** 头部：magic + version + 8 个必需属性 + \0 终止符 */
export function exrHeader(w, h) {
  const parts = [
    Buffer.from([0x76, 0x2f, 0x31, 0x01]),  // magic 0x01312f76 LE
    Buffer.from([0x02, 0x00, 0x00, 0x00]),  // version 2, 无 tiled/longnames/deep/multipart 标志
    attr('channels', 'chlist', channelList()),
    attr('compression', 'compression', Buffer.from([0])),      // NO_COMPRESSION
    attr('dataWindow', 'box2i', box2i(w, h)),
    attr('displayWindow', 'box2i', box2i(w, h)),
    attr('lineOrder', 'lineOrder', Buffer.from([0])),          // INCREASING_Y
    attr('pixelAspectRatio', 'float', f32(1)),
    attr('screenWindowCenter', 'v2f', Buffer.concat([f32(0), f32(0)])),
    attr('screenWindowWidth', 'float', f32(1)),
    Buffer.from([0]),
  ];
  return Buffer.concat(parts);
}

/**
 * 单分区 scanline EXR：NO_COMPRESSION 时每 chunk 1 行，
 * offset table 有 H 个 uint64；每个 chunk = y:int32 + dataSize:int32 + A/B/G/R 各 W 个 float32。
 * 像素值来自 LAC 渲染的 RGBA8（byte/255 线性映射到 float），字节级确定。
 */
export function render(exportPlan, ir, rr) {
  const W = rr.width, H = rr.height;
  const head = exrHeader(W, H);
  const rowBytes = W * 4 * 4, blockBytes = 8 + rowBytes;
  const table = Buffer.alloc(H * 8);
  const base = head.length + H * 8;
  for (let y = 0; y < H; y++) table.writeBigUInt64LE(BigInt(base + y * blockBytes), y * 8);
  const blocks = Buffer.alloc(H * blockBytes);
  for (let y = 0; y < H; y++) {
    const off = y * blockBytes;
    blocks.writeInt32LE(y, off);
    blocks.writeInt32LE(rowBytes, off + 4);
    // 按 chlist 字母序写出：每个通道单独一行 W 个 float
    for (const ch of [3, 2, 1, 0]) { // A,B,G,R
      for (let x = 0; x < W; x++) {
        blocks.writeFloatLE(rr.rgba[(y * W + x) * 4 + ch] / 255, off + 8 + (ch === 3 ? 0 : (3 - ch)) * W * 4 + x * 4);
      }
    }
  }
  const bytes = Buffer.concat([head, table, blocks]);
  return { adapter: 'exr', bytes, hash: sha256Hex(bytes), width: W, height: H,
    channels: ['A', 'B', 'G', 'R'], compression: 'NO_COMPRESSION', pixelType: 'FLOAT',
    compliance: { claimed: 'OpenEXR 1.7 single-part scanline structural candidate',
      version: EXR_VERSION,
      note: '可由真实 OpenEXR 库读取的最小子集；不承载图层语义，不声称多分区/tiled/压缩支持' } };
}

/** 结构预检：magic/version、8 个必需属性、offset table 完整性、chunk 长度、通道字母序 */
export function exrAudit(result) {
  const b = result.bytes, checks = [];
  checks.push({ gate: 'exr-magic-version', pass: b.readUInt32LE(0) === 0x01312f76
    && (b.readUInt32LE(4) & 0xff) === 2 && (b.readUInt32LE(4) & ~0xff) === 0 });
  // 解析属性表
  let p = 8; const attrs = {};
  while (p < b.length && b[p] !== 0) {
    const q = b.indexOf(0, p); if (q < 0) break;
    const name = b.subarray(p, q).toString('ascii'); p = q + 1;
    const r = b.indexOf(0, p); if (r < 0) break;
    const type = b.subarray(p, r).toString('ascii'); p = r + 1;
    const size = b.readInt32LE(p); p += 4;
    attrs[name] = { type, size, data: b.subarray(p, p + size) }; p += size;
  }
  const required = ['channels', 'compression', 'dataWindow', 'displayWindow', 'lineOrder',
    'pixelAspectRatio', 'screenWindowCenter', 'screenWindowWidth'];
  checks.push({ gate: 'exr-required-attributes', pass: required.every(k => attrs[k])
    && attrs.compression?.data[0] === 0 && attrs.lineOrder?.data[0] === 0, count: Object.keys(attrs).length });
  const dw = attrs.dataWindow?.data;
  checks.push({ gate: 'exr-window-matches-canvas', pass: !!dw && dw.length === 16
    && dw.readInt32LE(8) === result.width - 1 && dw.readInt32LE(12) === result.height - 1
    && attrs.displayWindow?.data.equals(dw) });
  const cl = attrs.channels?.data;
  checks.push({ gate: 'exr-chlist-abgr-float', pass: !!cl && cl[cl.length - 1] === 0
    && cl.length === 4 * 18 + 1 && ['A', 'B', 'G', 'R'].every((n, i) =>
      cl[i * 18] === n.charCodeAt(0) && cl.readInt32LE(i * 18 + 2) === 2
      && cl.readInt32LE(i * 18 + 10) === 1 && cl.readInt32LE(i * 18 + 14) === 1) });
  const H = result.height, W = result.width;
  const tableOff = p + 1, blockBytes = 8 + W * 4 * 4;
  let tableOk = tableOff + H * 8 <= b.length;
  if (tableOk) for (let y = 0; y < H; y++)
    if (Number(b.readBigUInt64LE(tableOff + y * 8)) !== tableOff + H * 8 + y * blockBytes) { tableOk = false; break; }
  checks.push({ gate: 'exr-offset-table-complete', pass: tableOk, entries: H,
    note: 'NO_COMPRESSION 每 chunk 1 行，offset 表恰好 H 个 uint64' });
  let chunksOk = tableOff + H * 8 + H * blockBytes === b.length;
  if (chunksOk) for (let y = 0; y < H; y++) {
    const o = tableOff + H * 8 + y * blockBytes;
    if (b.readInt32LE(o) !== y || b.readInt32LE(o + 4) !== W * 4 * 4) { chunksOk = false; break; }
  }
  checks.push({ gate: 'exr-scanline-chunks', pass: chunksOk, count: H,
    bytesPerBlock: blockBytes });
  checks.push({ gate: 'exr-bytes-deterministic', pass: result.hash === sha256Hex(b) });
  return { pass: checks.every(c => c.pass), checks, spec: EXR_VERSION };
}

export function validate(result) {
  const a = exrAudit(result);
  return { pass: a.pass, hash: result.hash, checks: a.checks, exrAudit: a };
}
export function cacheKey({ irHash, tokenSetHash }) {
  return hashJson({ irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION, engineVersion: ENGINE_VERSION });
}
