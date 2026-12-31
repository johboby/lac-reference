#!/usr/bin/env python3
"""构建期：生成确定性 CID 字体池 → core/render/font-subset.ttf + .json"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lac_font import ROOT, make_subset, pool_chars

ttf = os.path.join(ROOT, 'core/render/font-subset.ttf')
meta = make_subset(pool_chars(), ttf)
meta['mode'] = 'pool'
with open(os.path.join(ROOT, 'core/render/font-subset.json'), 'w', encoding='utf8') as f:
    json.dump(meta, f, ensure_ascii=False, sort_keys=True, indent=2)
print(f'font-subset.ttf: {meta["bytes"]} bytes, {meta["glyphCount"]} glyphs, hash={meta["subsetSha256"][:12]}')
