#!/usr/bin/env python3
"""真实打开看看：node --check 编译 Figma 插件桥脚本 + JSON 解析节点树 + 与 poster.ir 数值比对。

与 figmaAudit（自写结构预检）互补：这里用 node 编译器与 Python JSON 独立复验，
逐项把 frame 数值、语义路径、文本、颜色与 IR 分片对齐。
诚实边界：未在真实 Figma 中导入执行，只证明桥文件可被解析且与 IR 数值同源。
"""
import json
import os
import re
import subprocess
import sys


def main(root):
    script_path = os.path.join(root, 'poster-figma.js')
    tree_path = os.path.join(root, 'poster.figma.json')
    ir_dir = os.path.join(root, 'poster.ir')
    report_path = os.path.join(root, 'report.json')
    r = {'kind': 'lac/figma-smoke', 'engine': 'node --check + python json',
         'pass': False, 'skipped': False, 'checks': [], 'metrics': {}, 'errors': []}
    add = lambda name, ok, detail='': r['checks'].append({'name': name, 'pass': bool(ok), 'detail': str(detail)})
    if not all(os.path.exists(p) for p in [script_path, tree_path, report_path]):
        r['skipped'] = True
        r['errors'].append('Figma 桥交付物缺失')
        return r
    try:
        tree = json.load(open(tree_path, encoding='utf8'))
        report = json.load(open(report_path, encoding='utf8'))
        graph = json.load(open(os.path.join(ir_dir, 'graph.json'), encoding='utf8'))
        nodes = {}
        for fn in os.listdir(ir_dir):
            if fn.endswith('.json') and fn not in ('graph.json', 'annotations.json', 'locks.json'):
                d = json.load(open(os.path.join(ir_dir, fn), encoding='utf8'))
                if isinstance(d, dict) and 'id' in d and 'type' in d:
                    nodes[d['id']] = d
    except Exception as e:
        r['skipped'] = True
        r['errors'].append('JSON 不可读: ' + str(e)[:120])
        return r
    script = open(script_path, encoding='utf8').read()
    try:
        c = subprocess.run(['node', '--check', script_path], capture_output=True, text=True, timeout=60)
        add('Figma 插件桥脚本由 node --check 编译通过',
            c.returncode == 0 and 'SyntaxError' not in (c.stderr or ''), (c.stderr or '').strip()[:140])
    except Exception as e:
        add('Figma 插件桥脚本由 node --check 编译通过', False, str(e)[:140])
    add('节点树 JSON 身份与画布尺寸齐全',
        tree.get('kind') == 'lac/figma-bridge' and tree.get('canvas', {}).get('width') == graph['canvas']['width']
        and tree.get('canvas', {}).get('height') == graph['canvas']['height'],
        'canvas=%s' % tree.get('canvas'))
    direct = report['plans']['figma']['direct']
    expect = [nodes[i] for i in reversed(direct)]
    got = tree.get('nodes', [])
    add('节点数等于 IR direct 节点数', len(got) == len(expect),
        'nodes=%d direct=%d' % (len(got), len(expect)))
    frames_ok, names_ok, colors_ok, script_val_ok, texts_ok = True, True, True, True, True
    for n, e in zip(got, expect):
        b = e['box']
        want_frame = (b[0], b[1], b[2] - b[0], b[3] - b[1])
        cur_frame = (n.get('x'), n.get('y'), n.get('width'), n.get('height'))
        if cur_frame != want_frame: frames_ok = False
        if n.get('name') != e.get('path') or not (n.get('name') or '').startswith('/') \
                or ('name: "%s"' % n.get('name')) not in script: names_ok = False
        f = (n.get('fills') or [{}])[0]
        col = f.get('color', {})
        if not (f.get('type') == 'SOLID' and all(0 <= col.get(k, -1) <= 1 for k in ('r', 'g', 'b'))):
            colors_ok = False
        if ('c: [%s, %s, %s]' % (col.get('r'), col.get('g'), col.get('b'))) not in script:
            script_val_ok = False
        if e['type'] == 'text' and (n.get('figmaType') != 'TEXT'
                                    or n.get('characters') != str(e['content'])
                                    or ('s: "%s"' % e['content']) not in script): texts_ok = False
    add('Figma 图层 frame 与 IR box 数值一致', frames_ok,
        'got=%s' % [(n.get('x'), n.get('y'), n.get('width'), n.get('height')) for n in got[:3]])
    add('语义路径绑定图层 name 且脚本引用同一路径', names_ok)
    add('SOLID 填充色 0–1 归一化且脚本数值同源', colors_ok and script_val_ok)
    add('文本 characters 与 IR content 一致且脚本同源', texts_ok,
        str([n.get('characters') for n in got if n.get('figmaType') == 'TEXT']))
    apis = ['figma.loadFontAsync', 'figma.createFrame', 'figma.createRectangle',
            'figma.createText', 'figma.currentPage.appendChild', 'figma.viewport.scrollAndZoomIntoView']
    add('插件脚本覆盖 6 个 Figma Plugin API 入口', all(a in script for a in apis),
        'apis=%d' % len(apis))
    add('timeline 明确不承载（动画交给 Lottie / AE 桥）',
        tree.get('timeline') is None and not re.search(r'keyframe|setValueAtTime|goToAndStop', script, re.I))
    sw = tree.get('swatches', [])
    add('设计令牌以 Figma 色板导出（DTCG $value → hex）',
        len(sw) >= 5 and all(re.match(r'^#[0-9A-F]{6}$', s['hex']) for s in sw),
        'swatches=%d' % len(sw))
    r['metrics'] = {'nodes': len(got), 'textNodes': sum(1 for n in got if n.get('figmaType') == 'TEXT'),
                    'swatches': len(sw), 'scriptBytes': len(script),
                    'apis': len(apis), 'timeline': tree.get('timeline')}
    r['pass'] = not r['errors'] and all(x['pass'] for x in r['checks'])
    r['note'] = '脚本与节点树可被解析且与 IR 数值同源；不是 .fig 私有格式，未在真实 Figma 中导入执行'
    return r


if __name__ == '__main__':
    print(json.dumps(main(sys.argv[1] if len(sys.argv) > 1 else
                          os.path.join(os.path.dirname(__file__), '..', 'deliver', '2026-12-24_v4')),
                     ensure_ascii=False))
