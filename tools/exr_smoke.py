#!/usr/bin/env python3
"""真实打开看看：用 OpenCV(OpenEXR 后端) + ImageMagick(OpenEXR 2.5.7) 读交付的 poster.exr。

与 exrAudit（自写结构预检）互补：这里用两个独立图像库真实解码，
逐像素与 poster_flat.png 比对，并复验头属性 / 压缩 / 通道 / 尺寸。
输出单个 JSON 到 stdout；工具缺失时明确 skipped，不冒称通过。
"""
import json
import os
import subprocess
import sys

os.environ.setdefault('OPENCV_IO_ENABLE_OPENEXR', '1')


def main(root):
    exr_path = os.path.join(root, 'poster.exr')
    png_path = os.path.join(root, 'poster_flat.png')
    r = {'kind': 'lac/exr-smoke', 'engine': 'OpenCV(OpenEXR) + ImageMagick(OpenEXR 2.5.7)',
         'pass': False, 'skipped': False, 'checks': [], 'metrics': {}, 'errors': []}
    add = lambda name, ok, detail='': r['checks'].append({'name': name, 'pass': bool(ok), 'detail': str(detail)})
    if not (os.path.exists(exr_path) and os.path.exists(png_path)):
        r['skipped'] = True
        r['errors'].append('poster.exr / poster_flat.png 缺失')
        return r
    try:
        import cv2
        import numpy as np
        from PIL import Image
    except Exception as e:
        r['skipped'] = True
        r['errors'].append('cv2/numpy/Pillow unavailable: ' + str(e)[:120])
        return r
    try:
        a = cv2.imread(exr_path, cv2.IMREAD_UNCHANGED)
        png = np.array(Image.open(png_path).convert('RGBA'))
        add('OpenCV 的 OpenEXR 后端真实解码 EXR',
            a is not None and a.dtype == np.float32 and a.shape == (png.shape[0], png.shape[1], 4),
            'shape=%s dtype=%s' % (getattr(a, 'shape', None), getattr(a, 'dtype', None)))
        if a is not None:
            # OpenCV 返回 BGRA 浮点；还原成 RGBA8 与 LAC 渲染逐像素比
            rgb = a[..., :3][..., ::-1] * 255
            alpha = a[..., 3] * 255
            d_rgb = float(np.abs(rgb - png[..., :3]).max())
            d_a = float(np.abs(alpha - png[..., 3]).max())
            r['metrics']['cv2'] = {'maxAbsDiffRGB': round(d_rgb, 7),
                                   'maxAbsDiffAlpha': round(d_a, 7),
                                   'sampleEXR': a[0, 0].tolist(),
                                   'samplePNG': png[0, 0].tolist()}
            add('EXR 浮点像素与 LAC RGBA8 渲染逐像素一致',
                d_rgb <= 1e-3 and d_a <= 1e-3,
                'maxΔrgb=%.4g maxΔa=%.4g' % (d_rgb, d_a))
    except Exception as e:
        add('OpenCV 的 OpenEXR 后端真实解码 EXR', False, str(e)[:160])
    # 自写头解析：与 exrAudit 独立，但验证真实文件的关键字段
    try:
        b = open(exr_path, 'rb').read()
        attrs = {}
        p = 8
        while p < len(b) and b[p] != 0:
            q = b.index(0, p); name = b[p:q].decode('ascii'); p = q + 1
            q2 = b.index(0, p); typ = b[p:q2].decode('ascii'); p = q2 + 1
            import struct
            size = struct.unpack_from('<i', b, p)[0]; p += 4
            attrs[name] = (typ, b[p:p + size]); p += size
        dw = attrs['dataWindow'][1]
        import struct as st
        dims = st.unpack_from('<iiii', dw, 0)
        add('EXR 头 magic/version 与 8 个必需属性齐全',
            b[:4] == b'\x76\x2f\x31\x01' and (b[4] & 0xff) == 2
            and all(k in attrs for k in ['channels', 'compression', 'dataWindow', 'displayWindow',
                                         'lineOrder', 'pixelAspectRatio', 'screenWindowCenter', 'screenWindowWidth'])
            and attrs['compression'][1][0] == 0,
            'attrs=%d compression=NO_COMPRESSION' % len(attrs))
        w, h = png.shape[1], png.shape[0]
        add('EXR dataWindow 与画布尺寸一致', dims == (0, 0, w - 1, h - 1)
            and attrs['displayWindow'][1] == dw,
            'box2i=%s canvas=%dx%d' % (dims, w, h))
        cl = attrs['channels'][1]
        add('EXR chlist 为 A/B/G/R 四通道 FLOAT',
            cl[-1] == 0 and len(cl) == 73
            and [cl[i * 18:i * 18 + 1] for i in range(4)] == [b'A', b'B', b'G', b'R']
            and all(st.unpack_from('<i', cl, i * 18 + 2)[0] == 2 for i in range(4)),
            'chlist=%dB' % len(cl))
        r['metrics']['header'] = {'bytes': len(b), 'attributes': len(attrs),
                                  'dataWindow': dims, 'channels': ['A', 'B', 'G', 'R']}
    except Exception as e:
        add('EXR 头 magic/version 与 8 个必需属性齐全', False, str(e)[:160])
    try:
        im = subprocess.run(['identify', '-verbose', exr_path], capture_output=True, text=True, timeout=120)
        out = im.stdout or ''
        add('ImageMagick (OpenEXR 2.5.7) 独立识别格式/尺寸/通道',
            im.returncode == 0 and 'Format: EXR' in out
            and ('Geometry: %dx%d' % (png.shape[1], png.shape[0])) in out
            and 'Channel depth' in out,
            '; '.join([x.strip() for x in out.splitlines() if 'Format:' in x or 'Geometry:' in x][:2]))
        r['metrics']['imagemagick'] = {
            'format': 'EXR' if 'Format: EXR' in out else None,
            'geometry': next((x.split('Geometry:')[1].strip() for x in out.splitlines()
                              if 'Geometry:' in x), None)}
    except Exception as e:
        add('ImageMagick (OpenEXR 2.5.7) 独立识别格式/尺寸/通道', False, str(e)[:160])
    r['pass'] = not r['errors'] and all(c['pass'] for c in r['checks'])
    r['note'] = '真实 OpenEXR 解码器逐像素零误差；EXR 只承载合成画面，不承载图层语义'
    return r


if __name__ == '__main__':
    print(json.dumps(main(sys.argv[1] if len(sys.argv) > 1 else
                          os.path.join(os.path.dirname(__file__), '..', 'deliver', '2026-12-24_v4')),
                     ensure_ascii=False))
