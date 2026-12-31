#!/usr/bin/env python3
"""真实 Lottie 播放器冒烟：用 lottie-web + Chromium 播放交付的 poster.json。

与 lottieAudit（结构复验）互补：这里验证真实播放器能加载、无 renderFrameError、
形状/文本真的渲染出 DOM，且关键帧位移与 LAC timeline 的线性插值数值一致
（"跨格式动画不得漂移"的硬证据，而非只看 JSON 里写了关键帧）。
输出单个 JSON 到 stdout；工具缺失时明确 skipped，不冒称通过。
"""
import json
import os
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
LIB = os.path.join(ROOT, '..', 'node_modules', 'lottie-web', 'build', 'player', 'lottie.min.js')
CANDIDATES = ['/usr/local/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium']


def executable():
    for c in CANDIDATES:
        if os.path.exists(c):
            return c
    return None


def expected_positions(doc, frames):
    """从 Lottie 关键帧反推 LAC timeline 线性插值的期望 x（与适配器缓动语义一致）"""
    for layer in doc.get('layers', []):
        p = layer.get('ks', {}).get('p', {})
        kfs = p.get('k') if p.get('a') == 1 else None
        if not isinstance(kfs, list) or len(kfs) < 2:
            continue
        out = {}
        for f in frames:
            x = None
            for i in range(len(kfs) - 1):
                a, b = kfs[i], kfs[i + 1]
                if a['t'] <= f <= b['t']:
                    x0 = a['s'][0]
                    # Lottie 关键帧的 e 属于「本段」：a.e 是到 b.t 的终点值，不是 b.e
                    x1 = a.get('e', [b['s'][0]])[0]
                    span = b['t'] - a['t']
                    x = x0 + (x1 - x0) * ((f - a['t']) / span if span else 0)
                    break
            if x is not None:
                out[f] = round(x, 3)
        return out, layer.get('nm')
    return {}, None


def main(path):
    result = {'kind': 'lac/lottie-smoke', 'engine': 'lottie-web/chromium',
              'animation': os.path.basename(path), 'pass': False, 'skipped': False,
              'checks': [], 'errors': []}
    add = lambda name, ok, detail='': result['checks'].append({'name': name, 'pass': bool(ok), 'detail': str(detail)})
    exe = executable()
    if not exe or not os.path.exists(LIB):
        result['skipped'] = True
        result['errors'].append('chromium 或 lottie-web 不可用')
        return result
    try:
        from playwright.sync_api import sync_playwright
    except Exception as e:
        result['skipped'] = True
        result['errors'].append('playwright unavailable: ' + str(e))
        return result
    try:
        doc = json.load(open(path, encoding='utf8'))
        frames = list(range(min(int(doc.get('op', 1)), 6)))
        expected, animated_layer = expected_positions(doc, frames)
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=exe,
                                         args=['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'])
            page = browser.new_page()
            page.on('pageerror', lambda e: result['errors'].append('pageerror: ' + str(e)))
            page.on('console', lambda m: result['errors'].append('console: ' + m.text) if m.type == 'error' else None)
            page.set_content('<div id="c" style="width:%spx;height:%spx"></div>' % (doc.get('w', 240), doc.get('h', 126)))
            page.add_script_tag(path=os.path.abspath(LIB))
            raw = page.evaluate("""(args)=>{
              const {data, frames}=args;
              const a=lottie.loadAnimation({container:document.getElementById('c'),renderer:'svg',
                loop:false,autoplay:false,animationData:data});
              const out={isLoaded:a.isLoaded,total:a.totalFrames,events:[],frames:{},fonts:(data.fonts||{}).list||[]};
              a.addEventListener('error',(e)=>out.events.push(e.message||e.nativeError?.message||'unknown'));
              for(const f of frames){
                a.goToAndStop(f,true);
                const svg=document.querySelector('#c svg');
                out.frames[f]={
                  paths:[...svg.querySelectorAll('path')].map(x=>x.getAttribute('d')).filter(Boolean).length,
                  glyphPaths:[...svg.querySelectorAll('path[d]')].filter(x=>x.getAttribute('d').length>300).length,
                  texts:[...svg.querySelectorAll('text')].map(x=>x.textContent).join(''),
                  matrices:[...svg.querySelectorAll('g[transform]')].map(x=>x.getAttribute('transform')),
                  gs:svg.querySelectorAll('g').length, html:svg.outerHTML};
              }
              return out;
            }""", {'data': doc, 'frames': frames})

            add('lottie-web 加载成功且帧数一致', raw['isLoaded'] and raw['total'] == doc.get('op'),
                'totalFrames=%s op=%s' % (raw['total'], doc.get('op')))
            add('无 renderFrameError / pageerror / console error',
                not raw['events'] and not result['errors'], ';'.join(raw['events'][:2]))
            f0 = raw['frames'].get('0') or raw['frames'].get('1') or {}
            add('SVG 容器与图层 DOM 生成', f0.get('gs', 0) >= len(doc.get('layers', [])),
                'g=%s layers=%s' % (f0.get('gs'), len(doc.get('layers', []))))
            add('形状层真实渲染出 path[d]', f0.get('paths', 0) >= 1, 'paths=%s' % f0.get('paths'))
            text_layers = [l for l in doc.get('layers', []) if l.get('ty') == 5]
            char_entries = doc.get('chars', [])
            outline_chars = [c for c in char_entries
                             if any(it.get('ty') == 'sh' for it in c['data']['shapes'][0]['it'])]
            if text_layers:
                want = ''.join(l['t']['d']['k'][0]['s']['t'] for l in text_layers)
                registered = set(c.get('ch') for c in char_entries)
                # usesGlyphs=true 后 svg 不再生成 <text>，文字由 chars 里的字模轮廓承载；
                # 同时用截图统计墨点，防止"轮廓条目写了但 DOM 没画出来"的假阳性。
                add('文本层由字模轮廓真实渲染（含中文，不依赖浏览器字体）',
                    all(ch in registered for ch in want) and len(outline_chars) >= 5
                    and f0.get('glyphPaths', 0) >= 5
                    and f0.get('paths', 0) >= len(outline_chars),
                    'chars=%d outlines=%d paths=%d glyphPaths=%d' % (
                        len(char_entries), len(outline_chars), f0.get('paths', 0), f0.get('glyphPaths', 0)))
                try:
                    from io import BytesIO
                    import numpy as np
                    from PIL import Image
                    shot = page.screenshot(clip={'x': 0, 'y': 0,
                                                 'width': int(doc.get('w', 240)), 'height': int(doc.get('h', 126))})
                    a = np.array(Image.open(BytesIO(shot)).convert('RGB')).astype(int)
                    reg = a[8:50, 8:230]
                    ink = int(((reg[:, :, 2] > reg[:, :, 0] + 10) & (reg[:, :, 0] < 235)).sum())
                    add('svg 字模轮廓真实可见（截图墨点）', ink > 10, 'inkPx=%d' % ink)
                except Exception as ex:
                    add('svg 字模轮廓真实可见（截图墨点）', False, 'PIL/screenshot unavailable: ' + str(ex)[:100])
            htmls = [raw['frames'][str(f)]['html'] for f in frames]
            add('关键帧跳帧驱动 DOM 变化', len(set(htmls)) > 1, '%d 帧 / %d 种 DOM' % (len(htmls), len(set(htmls))))
            registered = set(x.get('fName') for x in raw['fonts'])
            used = set(l['t']['d']['k'][0]['s']['f'] for l in text_layers)
            add('字体表覆盖所有文本层字体', used.issubset(registered), ','.join(sorted(registered)))

            if expected:
                # 逐帧找最接近期望值的 matrix x，构成一条动画轨迹；
                # 用「轨迹必须真的变化」排除静态层 x=0 造成的假阳性。
                drift, track = [], []
                for f, want in expected.items():
                    xs = []
                    for m in raw['frames'][str(f)]['matrices']:
                        if m and m.startswith('matrix('):
                            try:
                                xs.append(float(m[7:-1].split(',')[4]))
                            except (ValueError, IndexError):
                                pass
                    if not xs:
                        drift.append('f%s: 无 matrix' % f)
                        continue
                    got = min(xs, key=lambda x: abs(x - want))
                    track.append(round(got, 3))
                    if abs(got - want) >= 1e-3:
                        drift.append('f%s: want %.3f got %.3f (all=%s)' % (f, want, got, [round(x, 3) for x in xs]))
                moving = len(set(track)) > 1
                add('关键帧位移与 LAC 线性插值数值一致（跨格式不漂移）', not drift and moving,
                    '; '.join(drift[:3]) if drift else '%s: want %s / track %s' % (animated_layer, expected, track))
            # 第二个渲染器：canvas。lottie-web 的 CVTextElement 走 getCharData →
            # data.shapes[0].it，与 svg 路径完全不同；只在 svg 冒烟会漏掉整类缺陷。
            cv_page = browser.new_page()
            cv_page.on('pageerror', lambda e: result['errors'].append('canvas pageerror: ' + str(e)))
            cv_page.set_content('<div id="c" style="width:%spx;height:%spx"></div>' % (doc.get('w', 240), doc.get('h', 126)))
            cv_page.add_script_tag(path=os.path.abspath(LIB))
            cv_raw = cv_page.evaluate("""(args)=>{
              const {data, frames}=args;
              const a=lottie.loadAnimation({container:document.getElementById('c'),renderer:'canvas',
                loop:false,autoplay:false,animationData:data});
              const cv=document.querySelector('#c canvas');
              const out={type:a.renderer.rendererType,hasCanvas:!!cv,events:[],frames:{}};
              a.addEventListener('error',(e)=>out.events.push(e.message||e.nativeError?.message||'unknown'));
              for(const f of frames){a.goToAndStop(f,true);out.frames[f]=cv.toDataURL();}
              return out;
            }""", {'data': doc, 'frames': frames})
            add('canvas renderer 加载成功且无 renderFrameError',
                cv_raw['hasCanvas'] and cv_raw['type'] == 'canvas' and not cv_raw['events'],
                ';'.join(cv_raw['events'][:2]))
            hashes = list(cv_raw['frames'].values())
            distinct = len(set(hashes))
            add('canvas 逐帧真实像素变化（关键帧驱动，非静止画面）', distinct >= 3,
                '%d 帧 / %d 种画面' % (len(hashes), distinct))
            add('canvas 首尾帧一致（轨迹 0→峰值→0 闭环）',
                len(hashes) >= 2 and hashes[0] == hashes[-1])
            used_chars = set(''.join(l['t']['d']['k'][0]['s']['t'] for l in text_layers))
            registered_chars = set(c.get('ch') for c in doc.get('chars', []))
            add('chars 字形条目覆盖交付字符集（canvas 渲染器契约）',
                used_chars.issubset(registered_chars) and all(
                    c.get('data', {}).get('shapes', [{}])[0].get('it') is not None
                    for c in doc.get('chars', [])),
                '%d 字符 / %d 条目' % (len(used_chars), len(registered_chars)))
            result['canvas'] = {'renderer': cv_raw['type'], 'distinctFrames': distinct,
                               'events': cv_raw['events'][:3], 'chars': len(registered_chars)}
            # 移动端播放验证：真实 Chromium 移动上下文（触摸 + DPR 2 + 小视口），
            # 与桌面 svg 冒烟分开，覆盖清单里"移动端播放验证"这一条。
            try:
                ctx = browser.new_context(viewport={'width': 390, 'height': 844},
                                          device_scale_factor=2, is_mobile=True, has_touch=True)
                mp = ctx.new_page()
                mp.on('pageerror', lambda e: result['errors'].append('mobile pageerror: ' + str(e)))
                mp.set_content('<div id="c" style="width:%spx;height:%spx"></div>'
                               % (doc.get('w', 240), doc.get('h', 126)))
                mp.add_script_tag(path=os.path.abspath(LIB))
                mr = mp.evaluate("""(args)=>{
                  const {data, frames}=args;
                  const a=lottie.loadAnimation({container:document.getElementById('c'),renderer:'svg',
                    loop:false,autoplay:false,animationData:data});
                  const out={isLoaded:a.isLoaded,events:[],html:[]};
                  a.addEventListener('error',(e)=>out.events.push(e.message||e.nativeError?.message||'?'));
                  for(const f of frames){a.goToAndStop(f,true);out.html.push(document.querySelector('#c svg').outerHTML);}
                  return out;
                }""", {'data': doc, 'frames': frames})
                err_before = len(result['errors'])
                add('移动端上下文（触摸 + DPR2）加载 lottie-web 且无 renderFrameError',
                    mr['isLoaded'] and not mr['events'] and len(result['errors']) == err_before,
                    ';'.join(mr['events'][:2]))
                add('移动端逐帧 DOM 随关键帧变化', len(set(mr['html'])) >= 3,
                    '%d 种 DOM' % len(set(mr['html'])))
                mp.tap('#c')
                add('移动端触摸交互后仍无控制台/页面错误',
                    len(result['errors']) == err_before, str(result['errors'][-1:][:1]))
                result['mobile'] = {'viewport': '390x844', 'dpr': 2, 'isMobile': True,
                                    'hasTouch': True, 'distinctDom': len(set(mr['html'])),
                                    'events': mr['events'][:3]}
                ctx.close()
            except Exception as ex:
                add('移动端上下文（触摸 + DPR2）加载 lottie-web 且无 renderFrameError', False,
                    'playwright mobile context unavailable: ' + str(ex)[:120])
            result['expected'] = expected
            result['frames'] = {str(f): {'paths': raw['frames'][str(f)]['paths'],
                                         'texts': len(raw['frames'][str(f)]['texts']),
                                         'matrices': raw['frames'][str(f)]['matrices']} for f in frames}
            browser.close()
    except Exception as e:
        result['errors'].append('fatal: ' + str(e)[:300])
    result['pass'] = not result['skipped'] and not result['errors'] and all(c['pass'] for c in result['checks'])
    result['note'] = '真实 lottie-web/Chromium 播放与关键帧数值比对；观测证据，不参与字节级复现比对'
    return result


if __name__ == '__main__':
    print(json.dumps(main(sys.argv[1] if len(sys.argv) > 1 else 'poster.json'), ensure_ascii=False))
