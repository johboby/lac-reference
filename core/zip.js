/**
 * 确定性 ZIP（store，无压缩）：固定 DOS 时间 2026-12-23 00:00:00、固定条目顺序、
 * CRC32 标准多项式。PPTX / .sketch 等 zip 容器目标共用同一实现，
 * 保证"同一输入 → 同一字节"且不依赖系统 zip 命令或第三方库。
 */
const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
export function crc32(b) {
  let c = -1;
  for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/** files: [ [name, Buffer|string], ... ]，顺序即写出顺序 */
export function zipStore(files) {
  const locals = [], centrals = [];
  let off = 0;
  const DOS_TIME = 0, DOS_DATE = ((2026 - 1980) << 9) | (12 << 5) | 23;
  for (const [name, raw] of files) {
    const n = Buffer.from(name, 'utf8');
    const d = typeof raw === 'string' ? Buffer.from(raw, 'utf8') : Buffer.from(raw);
    const c = crc32(d);
    const lh = Buffer.alloc(30 + n.length);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8); lh.writeUInt16LE(DOS_TIME, 10); lh.writeUInt16LE(DOS_DATE, 12);
    lh.writeUInt32LE(c, 14); lh.writeUInt32LE(d.length, 18); lh.writeUInt32LE(d.length, 22);
    lh.writeUInt16LE(n.length, 26); n.copy(lh, 30);
    locals.push(lh, d);
    const ch = Buffer.alloc(46 + n.length);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8); ch.writeUInt16LE(0, 10); ch.writeUInt16LE(DOS_TIME, 12); ch.writeUInt16LE(DOS_DATE, 14);
    ch.writeUInt32LE(c, 16); ch.writeUInt32LE(d.length, 20); ch.writeUInt32LE(d.length, 24);
    ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(off, 42); n.copy(ch, 46);
    centrals.push(ch);
    off += lh.length + d.length;
  }
  const cdir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cdir.length, 12); end.writeUInt32LE(off, 16);
  return Buffer.concat([...locals, cdir, end]);
}

/** 解析 store 模式 zip 的 central directory，返回 { name → Buffer } */
export function unzipStore(bytes) {
  const files = {};
  const b = Buffer.from(bytes);
  const eocd = b.toString('latin1').lastIndexOf('PK\x05\x06');
  if (eocd < 0) return files;
  const count = b.readUInt16LE(eocd + 10), cdOff = b.readUInt32LE(eocd + 16);
  let p = cdOff;
  for (let i = 0; i < count; i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) break;
    const nameLen = b.readUInt16LE(p + 28), extraLen = b.readUInt16LE(p + 30), cmtLen = b.readUInt16LE(p + 32);
    const localOff = b.readUInt32LE(p + 42), size = b.readUInt32LE(p + 24);
    const name = b.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lName = b.readUInt16LE(localOff + 26), lExtra = b.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lName + lExtra;
    files[name] = b.subarray(start, start + size);
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return files;
}
