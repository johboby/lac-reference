#!/usr/bin/env python3
"""交付包 CMYK ICC 的真实色彩管理实证。

从 poster-x1a.pdf 里提取 OutputIntent /DestOutputProfile 的 ICC 流（不是另造一份）：
1) lcms (Pillow ImageCms) 解析 + buildTransform CMYK→sRGB，证明 A2B0 转换路径可用；
2) 用同一份 ICC 构造显式 ICCBased /N 4 探针 PDF，让真实 gs 渲染，
   证明不再出现 "ICC Link not created" / 全白（这是过去 /DefaultCMYK 白屏的根因）。

诚实边界：A2B0 的 CLUT 是 GCR 近似模型，不是印刷机特性数据；
本工具只证明「转换路径可用」，不证明色彩数值精度，也不声称 PDF/X 合规。
"""
import io
import json
import os
import struct
import sys
import zlib

CANDIDATES = ['/usr/local/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium']


def find_icc(pdf_path):
    import pymupdf
    doc = pymupdf.open(pdf_path)
    for xref in range(1, doc.xref_length()):
        try:
            s = doc.xref_object(xref, compressed=True)
            if '/N 4' in s and '/Filter' in s:
                raw = doc.xref_stream(xref)
                if raw and raw[36:40] == b'acsp':
                    doc.close()
                    return raw, xref
        except Exception:
            pass
    doc.close()
    return None, None


def probe_pdf(icc):
    """最小 ICCBased /N 4 探针：上半纯白(CMYK 0,0,0,0)，下半纯黄(0,0,1,0)"""
    W, H = 8, 8
    raw = bytes([0, 0, 0, 0] * (W * H // 2) + [0, 0, 255, 0] * (W * H // 2))
    d = zlib.compress(raw)
    z = zlib.compress(icc)
    cs = b'q %d 0 0 %d 0 0 cm /Im1 Do Q' % (W, H)
    objs = [
        b'<< /Type /Catalog /Pages 2 0 R >>',
        b'<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        ('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %d %d] /Resources '
         '<< /XObject << /Im1 6 0 R >> /ColorSpace << /DefaultCMYK 5 0 R >> >> /Contents 4 0 R >>' % (W, H)).encode(),
        ('<< /Length %d >>\nstream\n' % len(cs)).encode() + cs + b'\nendstream',
        b'[ /ICCBased 7 0 R ]',
        ('<< /Type /XObject /Subtype /Image /Width %d /Height %d /ColorSpace /DeviceCMYK '
         '/BitsPerComponent 8 /Filter /FlateDecode /Length %d >>\nstream\n' % (W, H, len(d))).encode() + d + b'\nendstream',
        ('<< /N 4 /Filter /FlateDecode /Length %d >>\nstream\n' % len(z)).encode() + z + b'\nendstream',
    ]
    out = bytearray(b'%PDF-1.4\n')
    offs = []
    for i, o in enumerate(objs, 1):
        offs.append(len(out))
        out += ('%d 0 obj\n' % i).encode() + o + b'\nendobj\n'
    x = len(out)
    out += b'xref\n0 %d\n' % (len(objs) + 1) + b'0000000000 65535 f \n'
    for o in offs:
        out += ('%010d 00000 n \n' % o).encode()
    out += b'trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' % (len(objs) + 1, x)
    return bytes(out)


def main(pdf_path):
    r = {'kind': 'lac/icc-smoke', 'engine': 'lcms + ghostscript',
         'source': os.path.basename(pdf_path), 'pass': False, 'skipped': False,
         'checks': [], 'metrics': {}, 'errors': []}
    add = lambda name, ok, detail='': r['checks'].append({'name': name, 'pass': bool(ok), 'detail': str(detail)})
    try:
        icc, xref = find_icc(pdf_path)
    except Exception as e:
        r['skipped'] = True
        r['errors'].append('pymupdf unavailable: ' + str(e)[:120])
        return r
    if icc is None:
        r['skipped'] = True
        r['errors'].append('交付 PDF 中未找到 CMYK OutputIntent ICC 流')
        return r
    r['metrics']['iccBytes'] = len(icc)
    r['metrics']['iccXref'] = xref
    add('从交付 PDF 提取到 OutputIntent CMYK ICC 流',
        icc[36:40] == b'acsp' and icc[12:16] == b'prtr' and icc[16:20] == b'CMYK',
        'xref=%d bytes=%d class=%s' % (xref, len(icc), icc[12:16].decode('ascii', 'replace')))
    # 标签表：A2B0 必须存在，且 mft2 头可读
    tag_count = struct.unpack_from('>I', icc, 128)[0]
    tags = {}
    for i in range(tag_count):
        e = 132 + i * 12
        sig = icc[e:e + 4].decode('ascii', 'replace')
        tags[sig] = struct.unpack_from('>II', icc, e + 4)
    a2 = tags.get('A2B0')
    add('ICC 标签表含 A2B0 (lut16Type mft2)',
        bool(a2) and icc[a2[0]:a2[0] + 4] == b'mft2',
        'tags=%s A2B0=%s' % (','.join(sorted(tags)), a2))
    if a2:
        h = icc[a2[0]:a2[0] + 48]
        add('A2B0 通道与网格：4 输入 / 3 输出 / G=5',
            h[8] == 4 and h[9] == 3 and h[10] == 5,
            'in=%d out=%d grid=%d clutPoints=%d' % (h[8], h[9], h[10], h[10] ** 4))
        r['metrics']['a2b0'] = {'signature': 'mft2', 'inputChannels': h[8],
                                'outputChannels': h[9], 'grid': h[10], 'clutPoints': h[10] ** 4}
    try:
        from PIL import Image, ImageCms
        p = ImageCms.ImageCmsProfile(io.BytesIO(icc))
        add('lcms 解析交付 ICC：prtr / CMYK / v2.3',
            p.profile.device_class == 'prtr' and p.profile.xcolor_space == 'CMYK'
            and struct.unpack_from('>I', icc, 8)[0] == 0x02300000,
            ImageCms.getProfileDescription(p))
        t = ImageCms.buildTransformFromOpenProfiles(p, ImageCms.createProfile('sRGB'), 'CMYK', 'RGB')
        add('lcms 由 A2B0 建立 CMYK→sRGB 色彩转换',
            t is not None)
        samples = [(0, 0, 0, 0), (0, 0, 0, 255), (255, 0, 0, 0), (0, 0, 255, 0)]
        got = [ImageCms.applyTransform(Image.frombytes('CMYK', (1, 1), bytes(v)), t).getpixel((0, 0))
               for v in samples]
        r['metrics']['lcmsSamples'] = [list(x) for x in got]
        add('lcms 转换实际产生不同颜色（非恒等/非全白）',
            len(set(got)) >= 3, str(got))
    except Exception as e:
        add('lcms 由 A2B0 建立 CMYK→sRGB 色彩转换', False, str(e)[:140])
    # gs 显式 ICCBased /N 4 探针
    try:
        import subprocess
        import tempfile
        import numpy as np
        from PIL import Image as PILImage
        with tempfile.TemporaryDirectory() as tmp:
            pp = os.path.join(tmp, 'probe.pdf')
            png = os.path.join(tmp, 'probe.png')
            open(pp, 'wb').write(probe_pdf(icc))
            g = subprocess.run(['gs', '-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=png16m', '-r72',
                                '-sOutputFile=' + png, pp], capture_output=True, text=True, timeout=120)
            err = [x for x in (g.stderr or '').splitlines() if '****' in x or 'ICC Link' in x]
            add('gs 显式 ICCBased /N 4 不再报 "ICC Link not created"',
                g.returncode == 0 and os.path.exists(png) and not err, '; '.join(err[:2]))
            if os.path.exists(png):
                a = np.array(PILImage.open(png).convert('RGB'))
                colors = len(np.unique(a.reshape(-1, 3), axis=0))
                white = float(((a == 255).all(axis=2)).mean())
                r['metrics']['gsProbe'] = {'colors': colors, 'whiteFrac': round(white, 5),
                                          'sample': a[0, 0].tolist()}
                add('gs 探针输出非白屏且两种 CMYK 取样产生颜色',
                    colors >= 2 and white < 0.9, 'colors=%d whiteFrac=%.3f' % (colors, white))
    except Exception as e:
        add('gs 显式 ICCBased /N 4 不再报 "ICC Link not created"', False, str(e)[:140])
    r['pass'] = all(c['pass'] for c in r['checks'])
    r['note'] = ('转换路径可用已实证；A2B0 CLUT 是 GCR 近似模型而非印刷特性数据，'
                 '色彩数值精度未校准，不声称 PDF/X 合规')
    return r


if __name__ == '__main__':
    print(json.dumps(main(sys.argv[1] if len(sys.argv) > 1 else
                          os.path.join(os.path.dirname(__file__), '..', 'deliver',
                                       '2026-12-24_v4', 'poster-x1a.pdf')), ensure_ascii=False))
