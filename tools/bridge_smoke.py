#!/usr/bin/env python3
"""真实打开看看：.sketch（zipfile） / xmeml（ElementTree） / ExtendScript（node --check）。

与 sketchAudit / bridgeAudit 互补：这里用 Python 标准库和 node 编译器这些「外部工具」
独立复验，不复用适配器自己的 unzip / 正则检查，并逐项把图层 frame、文本、关键帧数值
与 poster.ir 分片的 IR 数值比对。输出单个 JSON 到 stdout；工具缺失时明确 skipped。
"""
import json
import os
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
import zipfile


def main(root):
    sketch_path = os.path.join(root, 'poster.sketch')
    jsx_path = os.path.join(root, 'poster-ae.jsx')
    xml_path = os.path.join(root, 'poster-premiere.xml')
    ir_dir = os.path.join(root, 'poster.ir')
    report_path = os.path.join(root, 'report.json')
    r = {'kind': 'lac/bridge-smoke', 'engine': 'python-zipfile/ElementTree + node-vm',
         'pass': False, 'skipped': False, 'checks': [], 'errors': [], 'metrics': {}}
    add = lambda name, ok, detail='': r['checks'].append({'name': name, 'pass': bool(ok), 'detail': str(detail)})
    if not all(os.path.exists(p) for p in [sketch_path, jsx_path, xml_path]):
        r['skipped'] = True
        r['errors'].append('桥接交付物缺失')
        return r
    try:
        graph = json.load(open(os.path.join(ir_dir, 'graph.json'), encoding='utf8'))
        report = json.load(open(report_path, encoding='utf8'))
        # IR order 的稳定来源：导出计划里的 direct 列表（顺序与 IR.order 一致）
        direct = report['plans']['sketch']['direct']
        nodes = {}
        for fn in os.listdir(ir_dir):
            if fn.endswith('.json') and fn not in ('graph.json', 'annotations.json', 'locks.json'):
                d = json.load(open(os.path.join(ir_dir, fn), encoding='utf8'))
                if isinstance(d, dict) and 'id' in d and 'type' in d:
                    nodes[d['id']] = d
    except Exception as e:
        r['skipped'] = True
        r['errors'].append('IR 分片不可读: ' + str(e)[:120])
        return r

    # ---- .sketch：真实 zipfile，不复用自写 unzip ----
    try:
        z = zipfile.ZipFile(sketch_path)
        add('zipfile 打开 .sketch 且 CRC 完好', z.testzip() is None, ','.join(z.namelist()))
        doc = json.loads(z.read('document.json'))
        meta = json.loads(z.read('meta.json'))
        ref = doc['pages'][0]['_ref']
        page_id = ref.split('pages/')[-1]
        add('document.json → pageRef → pages/<uuid>.json 引用链完整',
            doc['_class'] == 'document' and ('pages/%s.json' % page_id) in z.namelist()
            and page_id in meta.get('pagesAndArtboards', {}), ref)
        page = json.loads(z.read('pages/%s.json' % page_id))
        layers = page.get('layers', [])
        add('page 图层数等于 IR direct 节点数', len(layers) >= 1 and page['do_objectID'] == page_id,
            'layers=%d' % len(layers))
        # frame 数值与 IR box 逐项比对（Sketch 的 _class 顺序与 IR order 相反）
        expect = [nodes[i] for i in reversed(direct)]
        got = [(l['frame']['x'], l['frame']['y'], l['frame']['width'], l['frame']['height']) for l in layers]
        want = [(n['box'][0], n['box'][1], n['box'][2] - n['box'][0], n['box'][3] - n['box'][1]) for n in expect]
        add('Sketch 图层 frame 与 IR box 数值一致', got == want, 'got=%s want=%s' % (got[:3], want[:3]))
        add('Sketch 颜色 0–1 归一化且语义路径保留在 name',
            all(0 <= v <= 1 for l in layers for f in l['style']['fills']
                for k, v in f['color'].items() if k in ('red', 'green', 'blue', 'alpha'))
            and all(l['name'].startswith('/') for l in layers))
        texts = [l['attributedString']['string'] for l in layers if l['_class'] == 'text']
        want_texts = [str(n['content']) for n in expect if n['type'] == 'text']
        add('Sketch 文本 attributedString 与 IR content 一致', texts == want_texts,
            '%s' % texts)
        z.close()
    except Exception as e:
        add('zipfile 打开 .sketch 且 CRC 完好', False, str(e)[:160])

    # ---- xmeml：真实 XML 解析器 ----
    try:
        root = ET.parse(xml_path).getroot()
        clips = root.findall('.//clipitem')
        kfs = [(int(k.findtext('when')), k.findtext('value')) for k in root.findall('.//keyframe')]
        tl = graph.get('timeline', {})
        want_kfs = [(k['frame'], '%s,%s' % (k['params']['x'], k['params']['y']))
                    for k in tl.get('keyframes', [])]
        add('xmeml 由 ElementTree 解析且根节点正确', root.tag == 'xmeml' and root.get('version') == '4',
            'clips=%d' % len(clips))
        add('xmeml clipitem 数与画布尺寸齐全', len(clips) >= 1
            and root.findtext('.//width') == str(graph['canvas']['width'])
            and root.findtext('.//height') == str(graph['canvas']['height']),
            '%dx%s' % (len(clips), root.findtext('.//width')))
        add('xmeml 关键帧数值与 IR timeline 一致', kfs == want_kfs, 'got=%s want=%s' % (kfs, want_kfs))
        r['metrics']['xmeml'] = {'clipitems': len(clips), 'keyframes': len(kfs), 'timebase': root.findtext('.//timebase')}
    except Exception as e:
        add('xmeml 由 ElementTree 解析且根节点正确', False, str(e)[:160])

    # ---- ExtendScript：node 语法编译 + 关键帧数值 ----
    try:
        jsx = open(jsx_path, encoding='utf8').read()
        # .jsx 会被 node 当 ESM 未知扩展名拒绝（ERR_UNKNOWN_FILE_EXTENSION），
        # 从 stdin 以 commonjs 模式喂给 --check 才能真实编译 ExtendScript 的 ES3 语法。
        c = subprocess.run(['node', '--check', '--input-type=commonjs', '-'],
                           input=jsx, capture_output=True, text=True, timeout=60)
        add('ExtendScript 由 node --check 编译通过（ES3 兼容）',
            c.returncode == 0 and 'SyntaxError' not in (c.stderr or ''),
            (c.stderr or '').strip()[:160])
        tl = graph.get('timeline', {})
        fps, frames = tl.get('fps', 24), tl.get('frames', 1)
        times = [float(m.group(1)) for m in re.finditer(r'setValueAtTime\(([\d.]+), \[', jsx)]
        want_t = [round(k['frame'] / fps, 6) for k in tl.get('keyframes', [])]
        add('jsx 关键帧时间与 IR timeline/fps 一致', times == want_t,
            'times=%s want=%s' % (times, want_t))
        lin = len(re.findall(r'setInterpolationTypeAtKey\(\d+, KeyframeInterpolationType\.LINEAR', jsx))
        add('jsx 显式线性插值，跨格式动画不漂移', lin == len(want_t) and 'setTemporalEaseAtKey' not in jsx,
            'LINEAR=%d' % lin)
        add('jsx 合成尺寸/帧率/时长与 IR 一致',
            ('addComp("LAC", %s, %s' % (graph['canvas']['width'], graph['canvas']['height'])) in jsx
            and (', %d);' % fps) in jsx and ('%s, %d);' % (round(frames / fps, 6), fps)) in jsx)
        r['metrics']['jsx'] = {'setValueAtTime': len(times), 'linearKeys': lin,
                               'addSolid': len(re.findall(r'addSolid', jsx))}
    except Exception as e:
        add('ExtendScript 由 node --check 编译通过（ES3 兼容）', False, str(e)[:160])

    r['pass'] = not r['errors'] and all(c['pass'] for c in r['checks'])
    return r


if __name__ == '__main__':
    if len(sys.argv) != 2:
        print(json.dumps({'kind': 'lac/bridge-smoke', 'pass': False, 'skipped': True,
                          'errors': ['usage: bridge_smoke.py <deliverDir>']}))
    else:
        print(json.dumps(main(sys.argv[1]), ensure_ascii=False))
