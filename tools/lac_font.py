"""LAC 确定性字体工具（构建期与运行期共用）。

所有产出只依赖固定源字体 + 固定 Options + 固定字符集，不含时间戳/随机源。
源字体为环境内可用的中文 TrueType（glyf 表），便于 PDF CIDFontType2 嵌入。
"""
import hashlib
import json
import os

from fontTools import subset
from fontTools.ttLib import TTFont

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, '..'))
SOURCE_FONT = '/usr/share/fonts/truetype/alibaba-puhuiti/AlibabaPuHuiTi-2-55-Regular.ttf'
if not os.path.exists(SOURCE_FONT):
    SOURCE_FONT = '/usr/share/fonts/truetype/noto-serif/NotoSerifSC-VF.ttf'
CELL = 16

# 交付语料：必须进 atlas；其余用连续汉字区补齐到 1618 字形池
CORPUS = (
    '图层即代码语义操作纯函数验证测量像素Adobe海报品牌主标题副标题背景主体人物脸部装饰图标'
    '中文标注太暗压住主体标题再清晰些勿动客户指定不可改对外交付变体批注锁定令牌检视器'
    '异步审批队列决策中心计划卡改参数删节点加约束圈选文字保护范围点击元素看驱动令牌'
    '高质量闸门印刷级链路探针精度适配器广度一稿多出确定性复现反编译烘焙逃逸留痕'
    '分辨率画布透明度总墨量出血叠印色域轮廓可编辑性结构候选字体子集内容寻址缓存'
    'LightLayers as Code 2026 LAC AI 原生图像编辑技术规格参考实现'
)


def sha256_file(path):
    with open(path, 'rb') as f:
        return hashlib.sha256(f.read()).hexdigest()


def pool_chars():
    """1618 个确定性字形池：ASCII 可见字符 + 语料汉字 + 连续 CJK 补齐。"""
    chars = set(chr(c) for c in range(32, 127))
    for ch in CORPUS:
        if ord(ch) >= 32:
            chars.add(ch)
    code = 0x4E00
    while len(chars) < 1618:
        chars.add(chr(code))
        code += 1
    return ''.join(sorted(chars))[:1618]


def make_subset(chars, out_path):
    """按字符集切确定性 TTF 子集，返回 meta（与 JS 侧 x4/subset 契约一致）。"""
    charset = ''.join(sorted(set(c for c in chars if ord(c) >= 32) | {' '}))
    font = TTFont(SOURCE_FONT, fontNumber=0)
    options = subset.Options()
    options.layout_features = []
    options.name_IDs = [1, 2, 4, 6]
    options.name_legacy = False
    options.notdef_outline = True
    options.recalc_bounds = True
    options.drop_tables += ['DSIG']
    options.glyph_names = True
    sub = subset.Subsetter(options=options)
    sub.populate(text=charset)
    sub.subset(font)
    # 固定 head 修改时间，保证字节级确定
    font['head'].modified = 0
    font.save(out_path)
    font.close()

    out = TTFont(out_path, fontNumber=0)
    order = out.getGlyphOrder()
    gid = {name: i for i, name in enumerate(order)}
    hmtx = out['hmtx'].metrics
    upm = out['head'].unitsPerEm
    cmap = out.getBestCmap()
    glyphs = {}
    for cp, name in sorted(cmap.items()):
        ch = chr(cp)
        if ch in charset and name in gid:
            glyphs[ch] = gid[name]
    advances = [int(round(hmtx.get(name, (1000, 0))[0] * 1000 / upm)) for name in order]
    out.close()
    with open(out_path, 'rb') as f:
        data = f.read()
    meta = {
        'subsetSha256': hashlib.sha256(data).hexdigest(),
        'charset': charset,
        'glyphs': glyphs,
        'advances': advances,
        'glyphCount': len(order),
        'charsCovered': len(glyphs),
        'bytes': len(data),
        'unitsPerEm': upm,
        'sourceFontHash': sha256_file(SOURCE_FONT),
        'fontFamily': 'LAC Deterministic CJK',
        'options': 'fontTools subset / layout_features=[] / name_IDs=[1,2,4,6] / head.modified=0',
    }
    return meta


def make_glyphs(chars, cell=CELL):
    """用 PIL 把字符集渲染成 cell×cell 的 0/1 位图 atlas（确定性）。"""
    from PIL import Image, ImageDraw, ImageFont
    font = ImageFont.truetype(SOURCE_FONT, size=cell - 1)
    out = {}
    for ch in sorted(set(chars)):
        if ord(ch) < 32:
            continue
        img = Image.new('L', (cell, cell), 0)
        d = ImageDraw.Draw(img)
        d.text((0, -1), ch, fill=255, font=font)
        px = img.load()
        out[ch] = [''.join('1' if px[x, y] > 96 else '0' for x in range(cell)) for y in range(cell)]
    return {'cell': cell, 'font': os.path.basename(SOURCE_FONT),
            'fontHash': sha256_file(SOURCE_FONT), 'glyphs': out}
