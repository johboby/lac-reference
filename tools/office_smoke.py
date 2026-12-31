#!/usr/bin/env python3
"""真实办公软件冒烟：LibreOffice Impress 打开交付的 theme.pptx 并转 PDF / PNG。

补上「PPTX 只做过 python-pptx / OPC 结构复验，未在真实办公软件打开」这一证据缺口：
Impress 必须真的解析 presentation.xml、slideMasters 与主题，才能导出正确页数与页面尺寸。
输出单个 JSON 到 stdout；LibreOffice 缺失时明确 skipped，不冒称通过。
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import zipfile

EMU_PER_PT = 12700  # 1 pt = 12700 EMU


def slide_size(pptx_path):
    with zipfile.ZipFile(pptx_path) as z:
        xml = z.read('ppt/presentation.xml').decode('utf8')
    import re
    cx = int(re.search(r'cx="(\d+)"', xml).group(1))
    cy = int(re.search(r'cy="(\d+)"', xml).group(1))
    return cx / EMU_PER_PT, cy / EMU_PER_PT


def main(pptx_path):
    result = {'kind': 'lac/office-smoke', 'engine': 'LibreOffice Impress (headless)',
              'pptx': os.path.basename(pptx_path), 'pass': False, 'skipped': False,
              'checks': [], 'errors': [], 'metrics': {}}
    add = lambda name, ok, detail='': result['checks'].append({'name': name, 'pass': bool(ok), 'detail': str(detail)})
    soffice = shutil.which('soffice') or shutil.which('libreoffice')
    if not soffice:
        result['skipped'] = True
        result['errors'].append('LibreOffice 不可用')
        return result
    try:
        import pymupdf
        from PIL import Image
    except Exception as e:
        result['skipped'] = True
        result['errors'].append('pymupdf/PIL unavailable: ' + str(e))
        return result
    try:
        ver = subprocess.run([soffice, '--version'], capture_output=True, text=True, timeout=60)
        result['metrics']['libreoffice'] = (ver.stdout or ver.stderr).strip()[:100]
        sx, sy = slide_size(pptx_path)
        with tempfile.TemporaryDirectory(prefix='lac-office-') as tmp:
            profile = os.path.join(tmp, 'profile')
            env = dict(os.environ)
            env['HOME'] = tmp
            base = [soffice, '--headless', '--norestore', '-env:UserInstallation=file://' + profile]
            r = subprocess.run(base + ['--convert-to', 'pdf', '--outdir', tmp, pptx_path],
                               capture_output=True, text=True, timeout=180, env=env)
            pdf = os.path.join(tmp, os.path.splitext(os.path.basename(pptx_path))[0] + '.pdf')
            errs = [x for x in (r.stderr or '').splitlines() if 'error' in x.lower() and 'javaldx' not in x.lower()]
            add('Impress 打开 PPTX 并导出 PDF 成功', r.returncode == 0 and os.path.exists(pdf) and not errs,
                '; '.join(errs[:2]) or ('rc=%d' % r.returncode))
            if os.path.exists(pdf):
                doc = pymupdf.open(pdf)
                add('导出 PDF 页数与幻灯片数一致', len(doc) == 1, 'pages=%d' % len(doc))
                rect = doc[0].rect
                result['metrics']['slidePt'] = [round(sx, 3), round(sy, 3)]
                result['metrics']['pdfPt'] = [round(rect.width, 3), round(rect.height, 3)]
                add('页面尺寸与 presentation.xml 的 sldSz 一致（证明 Impress 真解析了 OPC）',
                    abs(rect.width - sx) < 0.1 and abs(rect.height - sy) < 0.1,
                    'sldSz=%.2f×%.2f pt / PDF=%.2f×%.2f pt' % (sx, sy, rect.width, rect.height))
                doc.close()
            r2 = subprocess.run(base + ['--convert-to', 'png', '--outdir', tmp, pptx_path],
                                capture_output=True, text=True, timeout=180, env=env)
            png = os.path.join(tmp, os.path.splitext(os.path.basename(pptx_path))[0] + '.png')
            add('Impress 首页栅格化成功', r2.returncode == 0 and os.path.exists(png))
            if os.path.exists(png):
                im = Image.open(png)
                result['metrics']['pngSize'] = list(im.size)
                add('首页 PNG 非空且尺寸有效', im.size[0] > 0 and im.size[1] > 0, str(im.size))
    except Exception as e:
        result['errors'].append('fatal: ' + str(e)[:300])
    result['pass'] = not result['skipped'] and not result['errors'] and bool(result['checks']) and all(c['pass'] for c in result['checks'])
    result['note'] = '真实 LibreOffice Impress 打开与转换（非 PowerPoint）；观测证据，不参与字节级复现比对'
    return result


if __name__ == '__main__':
    print(json.dumps(main(sys.argv[1] if len(sys.argv) > 1 else 'theme.pptx'), ensure_ascii=False))
