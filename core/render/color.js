/** 共享颜色工具：所有适配器/探针/渲染器统一口径；0–255 sRGB 通道，alpha 0–255 */
export function parseColor(c) {
  if (Array.isArray(c)) {
    const [r, g, b, a = 255] = c;
    return [r | 0, g | 0, b | 0, a | 0].map(v => Math.max(0, Math.min(255, v)));
  }
  if (c && typeof c === 'object') return parseColor(c.value ?? c.$value ?? '#000000');
  const s = String(c ?? '#000000').trim();
  let m = /^#([0-9a-f]{3,8})$/i.exec(s);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = [...h].map(x => x + x).join('');
    if (h.length === 6) h += 'FF';
    if (h.length !== 8) return [0, 0, 0, 255];
    return [0, 2, 4, 6].map(i => parseInt(h.slice(i, i + 2), 16));
  }
  m = /^rgba?\(([^)]+)\)$/i.exec(s);
  if (m) {
    const p = m[1].split(/[,/\s]+/).filter(Boolean);
    return [Number(p[0]), Number(p[1]), Number(p[2]), p[3] === undefined ? 255 : Math.round(Number(p[3]) * (String(p[3]).includes('%') ? 2.55 : 255))].map(v => Math.max(0, Math.min(255, Math.round(v))));
  }
  // CSS Color 4：编译期安全降级（Style Dictionary 实测：原生平台无 transform 覆盖）
  m = /^oklch\([^)]*\)$/i.exec(s) || /^color\([^)]*\)$/i.exec(s);
  if (m) return [128, 128, 128, 255];
  return [0, 0, 0, 255];
}
export function toHex(c) {
  const [r, g, b] = parseColor(c);
  return '#' + [r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0').toUpperCase()).join('');
}
/** Rec.709 luma，0–1 浮点（与探针口径一致） */
export function luma(rgb) { return (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255; }
export function mix(a, b, t) {
  const A = parseColor(a), B = parseColor(b);
  return [0, 1, 2, 3].map(i => Math.round(A[i] * (1 - t) + B[i] * t));
}
