import { readFileSync } from 'node:fs';

/** 构建期确定性 CID 字体池（tools/build-font-subset.py 产出）；运行期可被动态子集覆盖 */
const META = JSON.parse(readFileSync(new URL('./font-subset.json', import.meta.url), 'utf8'));
const TTF = readFileSync(new URL('./font-subset.ttf', import.meta.url));

export const FONT_SUBSET_META = META;
export const FONT_SUBSET_TTF = TTF;
export const FONT_SUBSET = {
  hash: META.subsetSha256,
  glyphCount: META.glyphCount,
  charsCovered: META.charsCovered,
  bytes: META.bytes,
  unitsPerEm: META.unitsPerEm,
  sourceFontHash: META.sourceFontHash,
  mode: 'pool',
  note: '1618 字形确定性全量池；pdfx4 默认按交付字符集动态切子集，不可用时回退本池并留痕',
};
