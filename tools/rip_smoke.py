#!/usr/bin/env python3
"""真实 RIP 冒烟：ghostscript 把交付的 poster.pdf 栅格化，与 LAC 自算的 flat PNG 逐像素比对。

「验证靠测量，不靠人眼」的硬证据：此前 PDF 结构预检全绿，真实 RIP 却显示
中文被白色矩形压成碎片、generator 噪声整层消失——这两类缺陷只有把 PDF 真的画出来才看得见。
输出单个 JSON 到 stdout；工具缺失时明确 skipped，不冒称通过。
"""
import json
import os
import subprocess
import sys
import tempfile


def main(pdf_path, flat_path):
    result = {'kind': 'lac/rip-smoke', 'engine': 'ghostscript/png16m',
              'pdf': os.path.basename(pdf_path), 'flat': os.path.basename(flat_path),
              'pass': False, 'skipped': False, 'checks': [], 'errors': [], 'metrics': {}}
    add = lambda name, ok, detail='': result['checks'].append({'name': name, 'pass': bool(ok), 'detail': str(detail)})
    import shutil
    if not shutil.which('gs'):
        result['skipped'] = True
        result['errors'].append('ghostscript 不可用')
        return result
    try:
        import numpy as np
        from PIL import Image
        from skimage.metrics import structural_similarity as ssim
    except Exception as e:
        result['skipped'] = True
        result['errors'].append('numpy/PIL/skimage unavailable: ' + str(e))
        return result
    try:
        # 同目录若存在 PDF/X-4 结构候选，顺带做真实 RIP 比对（结构预检 17/17 之外的像素证据）
        x4_path = os.path.join(os.path.dirname(os.path.abspath(pdf_path)), 'poster-x4.pdf')
        has_x4 = os.path.basename(pdf_path) != 'poster-x4.pdf' and os.path.exists(x4_path)
        x1a_path = os.path.join(os.path.dirname(os.path.abspath(pdf_path)), 'poster-x1a.pdf')
        has_x1a = os.path.exists(x1a_path)
        with tempfile.TemporaryDirectory(prefix='lac-rip-') as tmp:
            out = os.path.join(tmp, 'rip.png')
            r = subprocess.run(['gs', '-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=png16m',
                                '-r72', '-sOutputFile=' + out, pdf_path],
                               capture_output=True, text=True, timeout=120)
            add('ghostscript 栅格化成功且无致命错误', r.returncode == 0 and os.path.exists(out),
                (r.stderr or '').strip()[:200])
            if r.returncode != 0 or not os.path.exists(out):
                result['errors'].extend(x for x in (r.stderr or '').splitlines() if 'error' in x.lower())
            else:
                a = np.array(Image.open(out).convert('RGB')).astype(float)
                b = np.array(Image.open(flat_path).convert('RGB')).astype(float)
                add('RIP 尺寸与 LAC 画布一致', a.shape == b.shape, '%s vs %s' % (a.shape, b.shape))
                if a.shape == b.shape:
                    d = np.abs(a - b).max(axis=2)
                    p50, p90, mean = np.percentile(d, 50), np.percentile(d, 90), d.mean()
                    s = ssim(a.astype('uint8'), b.astype('uint8'), channel_axis=2)
                    white = ((a == 255).all(axis=2)).mean()
                    colors = len(np.unique(a.reshape(-1, 3).astype(int), axis=0))
                    big = d > 50
                    ys, xs = np.where(big)
                    # ASCII 可编辑文本带：PDF 用 Helvetica、LAC 用字模 atlas，字体差异是已知边界
                    ascii_band = ((ys < 30) & (xs < 140)).sum()
                    share = ascii_band / max(1, len(ys))
                    result['metrics'] = {'meanAbsDiff': round(float(mean), 3),
                                        'p50': float(p50), 'p90': float(p90),
                                        'ssim': round(float(s), 4), 'whiteFrac': round(float(white), 5),
                                        'uniqueColors': int(colors), 'bigPixels': int(big.sum()),
                                        'asciiBandShare': round(float(share), 4)}
                    add('90% 像素与 LAC 渲染完全一致（p90=0）', p90 == 0, 'p50=%s p90=%s mean=%.3f' % (p50, p90, mean))
                    add('结构相似度 SSIM ≥ 0.85', s >= 0.85, 'ssim=%.4f' % s)
                    # 旧缺陷 1：cjkBitmap 白底 RGB 位图 → RIP 里出现大面积纯白矩形
                    add('无字模白底矩形遮挡', white < 0.01, 'whiteFrac=%.5f' % white)
                    # 旧缺陷 2：烘焙图被后续矢量层盖掉 → 噪声网点消失，颜色种类塌缩
                    add('烘焙层（generator 噪声）在 RIP 上保真', colors >= 12, 'uniqueColors=%d' % colors)
                    add('残余大差异集中在 ASCII 可编辑文本带（Helvetica vs 字模 atlas）',
                        share >= 0.5 or big.sum() == 0, 'bandShare=%.3f big=%d' % (share, big.sum()))
                    if has_x4:
                        x4out = os.path.join(tmp, 'x4.png')
                        rx = subprocess.run(['gs', '-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=png16m',
                                            '-r72', '-sOutputFile=' + x4out, x4_path],
                                           capture_output=True, text=True, timeout=120)
                        if rx.returncode == 0 and os.path.exists(x4out):
                            c = np.array(Image.open(x4out).convert('RGB')).astype(float)
                            dx = np.abs(c - b).max(axis=2)
                            sx = ssim(c.astype('uint8'), b.astype('uint8'), channel_axis=2)
                            result['metrics']['x4'] = {'meanAbsDiff': round(float(dx.mean()), 3),
                                                       'p90': float(np.percentile(dx, 90)),
                                                       'ssim': round(float(sx), 4),
                                                       'whiteFrac': round(float(((c == 255).all(axis=2)).mean()), 5)}
                            add('PDF/X-4 结构候选真实 RIP 与 LAC 渲染一致',
                                np.percentile(dx, 90) == 0 and sx >= 0.85
                                and ((c == 255).all(axis=2)).mean() < 0.01,
                                'p90=%s ssim=%.4f' % (np.percentile(dx, 90), sx))
                        else:
                            add('PDF/X-4 结构候选真实 RIP 与 LAC 渲染一致', False,
                                (rx.stderr or '').strip()[:160])
                    if has_x1a:
                        x1out = os.path.join(tmp, 'x1a.png')
                        r1 = subprocess.run(['gs', '-q', '-dNOPAUSE', '-dBATCH', '-sDEVICE=png16m',
                                            '-r72', '-sOutputFile=' + x1out, x1a_path],
                                           capture_output=True, text=True, timeout=120)
                        rip_err = [x for x in (r1.stderr or '').splitlines() if '****' in x or 'Error' in x]
                        add('PDF/X-1a 结构候选真实 RIP 无错误且非白屏',
                            r1.returncode == 0 and os.path.exists(x1out) and not rip_err,
                            '; '.join(rip_err[:2]))
                        if r1.returncode == 0 and os.path.exists(x1out):
                            e = np.array(Image.open(x1out).convert('RGB')).astype(float)
                            de = np.abs(e - b).max(axis=2)
                            se = ssim(e.astype('uint8'), b.astype('uint8'), channel_axis=2)
                            colors_e = len(np.unique(e.reshape(-1, 3).astype(int), axis=0))
                            result['metrics']['x1a'] = {'meanAbsDiff': round(float(de.mean()), 3),
                                                       'p90': float(np.percentile(de, 90)),
                                                       'ssim': round(float(se), 4),
                                                       'uniqueColors': int(colors_e),
                                                       'whiteFrac': round(float(((e == 255).all(axis=2)).mean()), 5)}
                            add('PDF/X-1a RIP 与 LAC 渲染结构一致（去透明后无字体差异）',
                                se >= 0.90 and colors_e >= 12 and ((e == 255).all(axis=2)).mean() < 0.01,
                                'ssim=%.4f colors=%d p90=%s' % (se, colors_e, np.percentile(de, 90)))
                            # CMYK 数值往返：从 PDF 提取原始 4 通道采样，用 GCR 逆变换反推 RGB，
                            # 与 gs 输出比对，证明 RIP 正确解释了我们写出的 CMYK 数值。
                            try:
                                import pymupdf
                                doc = pymupdf.open(x1a_path)
                                xref = doc[0].get_images(full=True)[0][0]
                                pix = pymupdf.Pixmap(doc, xref)
                                if pix.n == 4:
                                    s4 = np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, 4).astype(float) / 255
                                    cc, mm, yy, kk = [s4[:, :, i] for i in range(4)]
                                    inv = np.stack([(1 - kk) * (1 - cc), (1 - kk) * (1 - mm), (1 - kk) * (1 - yy)], axis=2) * 255
                                    dr = np.abs(inv - e).max(axis=2)
                                    result['metrics']['x1a']['cmykRoundTrip'] = {
                                        'channels': 4, 'meanAbsDiff': round(float(dr.mean()), 3),
                                        'p90': float(np.percentile(dr, 90))}
                                    add('CMYK 数值往返有界（gs 正确解释 DeviceCMYK 采样）',
                                        dr.mean() < 12 and np.percentile(dr, 90) < 20,
                                        'mean=%.3f p90=%s' % (dr.mean(), np.percentile(dr, 90)))
                                else:
                                    add('CMYK 数值往返有界（gs 正确解释 DeviceCMYK 采样）', False,
                                        'pix.n=%d 非 4 通道' % pix.n)
                                doc.close()
                            except Exception as ex:
                                add('CMYK 数值往返有界（gs 正确解释 DeviceCMYK 采样）', False,
                                    'pymupdf unavailable: ' + str(ex)[:120])
    except Exception as e:
        result['errors'].append('fatal: ' + str(e)[:300])
    result['pass'] = not result['skipped'] and not result['errors'] and bool(result['checks']) and all(c['pass'] for c in result['checks'])
    result['note'] = '真实 ghostscript RIP 与 LAC 渲染逐像素比对；观测证据，不参与字节级复现比对'
    return result


if __name__ == '__main__':
    print(json.dumps(main(sys.argv[1] if len(sys.argv) > 1 else 'poster.pdf',
                          sys.argv[2] if len(sys.argv) > 2 else 'poster_flat.png'), ensure_ascii=False))
