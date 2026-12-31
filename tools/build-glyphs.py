#!/usr/bin/env python3
"""构建期：生成确定性字模 atlas → core/render/glyphs.json"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lac_font import ROOT, make_glyphs, pool_chars

out = os.path.join(ROOT, 'core/render/glyphs.json')
data = make_glyphs(pool_chars())
with open(out, 'w', encoding='utf8') as f:
    json.dump(data, f, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
print(f'glyphs.json: {len(data["glyphs"])} glyphs, cell={data["cell"]}, font={data["font"]}')
