#!/usr/bin/env python3
"""运行期：按交付字符集切确定性字体子集。

用法: python3 tools/subset-font.py <chars.json> <out.ttf>
stdout 只输出 meta JSON（供 adapters/pdf/subset.js 读取）。
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lac_font import make_subset

if __name__ == '__main__':
    chars_path, out_path = sys.argv[1], sys.argv[2]
    with open(chars_path, encoding='utf8') as f:
        chars = ''.join(json.load(f))
    meta = make_subset(chars, out_path)
    meta['mode'] = 'dynamic'
    print(json.dumps(meta, ensure_ascii=False, sort_keys=True))
