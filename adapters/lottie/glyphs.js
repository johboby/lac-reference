import { readFileSync } from 'node:fs';

/** 与 core/render 同源的 1618 字形确定性位图 atlas（构建期产物） */
const ATLAS = JSON.parse(readFileSync(new URL('../../core/render/glyphs.json', import.meta.url), 'utf8'));
export const GLYPH_CELL = ATLAS.cell;
export const isWide = (ch) => /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe69\uff00-\uff60]/.test(ch);

/**
 * 把 16×16 位图字形转成 Lottie 'sh' 路径数组：同一行连续墨点合并为一个矩形轮廓，
 * i/o 全零（折线），c=true（闭合）。坐标归一化到 unit 单位（默认 1，即字形盒 0..1）。
 * 这是确定性变换：同 atlas 同字符永远产出同一组路径。
 */
export function glyphPaths(ch, unit = 100) {
  const g = ATLAS.glyphs[ch];
  if (!g) return [];
  const s = unit / ATLAS.cell, paths = [];
  for (let y = 0; y < ATLAS.cell; y++) {
    const row = g[y] || '';
    let x = 0;
    while (x < ATLAS.cell) {
      if (row[x] !== '1') { x++; continue; }
      const x0 = x;
      while (x < ATLAS.cell && row[x] === '1') x++;
      const X0 = x0 * s, X1 = x * s, Y0 = y * s, Y1 = (y + 1) * s;
      const v = [[X0, Y0], [X1, Y0], [X1, Y1], [X0, Y1]];
      paths.push({ ty: 'sh', ind: paths.length, ks: { a: 0, k: {
        i: v.map(() => [0, 0]), o: v.map(() => [0, 0]), v, c: true,
      } }, nm: `ink-r${y}-c${x0}` });
    }
  }
  return paths;
}

/**
 * 单个字符的 bodymovin chars 条目。
 * data.shapes[0].it 必须同时含轮廓、填充与末尾 tr（lottie-web 的
 * SVGTextLottieElement.buildShapeData 会把最后一项 tr 的 s.k 改成 finalSize；
 * CVTextElement.buildNewText 则读 shapes[0].it 里的 'sh' 项画到 canvas）。
 */
export function glyphChar(ch, { style = 'Regular', fFamily = 'sans-serif', unit = 100,
  fill = [0.0863, 0.1373, 0.2314] } = {}) {
  const paths = glyphPaths(ch, unit);
  const tr = { ty: 'tr', p: { a: 0, k: [0, 0] }, a: { a: 0, k: [0, 0] }, s: { a: 0, k: [100, 100] },
    r: { a: 0, k: 0 }, o: { a: 0, k: 100 }, sk: { a: 0, k: 0 }, sa: { a: 0, k: 0 }, nm: 'LAC glyph transform' };
  // canvas renderer 的 CVTextElement 用 createSizedArray(it.length-1) 装轮廓、
  // 只按 ty==='sh' 递增计数。lottie-web 的 completeShapes 会自动给 'gr' 补一个 'tr'，
  // 所以 it 里只能放 sh：播放器补完后恰好 it.length = sh+1 ⇒ 无 undefined 空洞。
  // 若自己再放 tr，就变成 2 个非 sh 项，renderInnerContent 读 pathArr.length 直接抛错。
  // 填充色放到顶层 fl（svg 渲染器照常生效，buildShapeData 缩放自动补的 tr）。
  const it = [...paths];
  return {
    ch, style, fFamily, size: 100,
    // LAC 渲染的 advance：wide=cell*scale，narrow=round(cell*0.62)*scale（size=100 时 scale=100/cell）
    w: Number((isWide(ch) ? 100 : 62.5).toFixed(3)),
    data: {
      ddd: 0, ind: 0, ty: 4, nm: `LAC glyph ${ch}`, sr: 1,
      ks: { o: { a: 0, k: 100 }, r: { a: 0, k: 0 }, p: { a: 0, k: [0, 0, 0] },
        a: { a: 0, k: [0, 0, 0] }, s: { a: 0, k: [100, 100, 100] } },
      ao: 0, ip: 0, op: 99999, st: 0, bm: 0,
      shapes: [
        { ty: 'gr', it, nm: `LAC glyph outline ${ch}`, np: it.length - 1, cix: 2, ix: 1, bm: 0, hd: false },
        { ty: 'fl', c: { a: 0, k: [...fill, 1] }, o: { a: 0, k: 100 }, r: 1, nm: 'LAC glyph fill' },
      ],
    },
  };
}
