#!/usr/bin/env python3
"""真实浏览器冒烟：用 playwright 打开决策中心 HTML，验证渲染、交互与决议导出。

与 ui-smoke.js（最小 DOM mock）互补：这里跑的是真实 Chromium 的解析与 JS 引擎。
输出单个 JSON 到 stdout；任何步骤失败都返回结构化结果而非崩溃，便于 CI 判定。
仅作为观测证据，不参与交付文件的字节级复现比对。
"""
import json
import os
import sys

CANDIDATES = ['/usr/local/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium']


def executable():
    for c in CANDIDATES:
        if os.path.exists(c):
            return c
    return None


def main(path):
    result = {'kind': 'lac/browser-smoke', 'engine': 'chromium/playwright',
              'html': os.path.basename(path), 'pass': False, 'checks': [], 'errors': []}
    add = lambda name, ok, detail='': result['checks'].append({'name': name, 'pass': bool(ok), 'detail': str(detail)})
    exe = executable()
    if not exe:
        result['errors'].append('no chromium binary')
        return result
    try:
        from playwright.sync_api import sync_playwright
    except Exception as e:
        result['errors'].append('playwright unavailable: ' + str(e))
        return result
    try:
        with sync_playwright() as pw:
            browser = pw.chromium.launch(executable_path=exe,
                                         args=['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'])
            ctx = browser.new_context(accept_downloads=True)
            page = ctx.new_page()
            page.on('pageerror', lambda e: result['errors'].append('pageerror: ' + str(e)))
            page.on('console', lambda m: result['errors'].append('console: ' + m.text) if m.type == 'error' else None)
            page.goto('file://' + os.path.abspath(path), wait_until='load')
            page.wait_for_timeout(150)

            surfaces = [s for s in ['plan', 'variants', 'annot', 'locks', 'tokens', 'queue', 'audit']
                        if page.query_selector('#' + s)]
            add('六个决策面 + 审计附录存在', len(surfaces) == 7, ','.join(surfaces))
            add('① 计划卡步骤渲染', len(page.query_selector_all('#steps .step')) > 0)
            add('② 变体缩略图真实加载', len(page.query_selector_all('#vgrid .card img')) == 6
                and page.eval_on_selector('#vgrid .card img', 'e => e.complete && e.naturalWidth > 0'))
            add('③ 批注列表 / ④ 锁定路径 / ⑤ 令牌节点渲染',
                bool(page.inner_text('#alist').strip()) and len(page.query_selector_all('#lpaths .lp')) > 0
                and len(page.query_selector_all('#nlist .nt')) > 0)
            add('⑥ 审批队列渲染', bool(page.inner_text('#qlist').strip()))
            add('附录审计时间线表格', len(page.query_selector_all('#atime table tr')) >= 2,
                page.inner_text('#astat').strip()[:120])

            # 交互协议：新增约束 → 决议计数 +1，输出 JSON 可解析
            page.fill('#constraint', '不动文字')
            page.click('#addc')
            count = page.inner_text('#count')
            out = page.inner_text('#out')
            try:
                items = json.loads(out)
            except Exception:
                items = []
            add('交互协议产生决议', '1 项决议' in count and len(items) == 1 and items[0]['kind'] == 'plan', count)
            # 变体选择 → 合并
            cards = page.query_selector_all('#vgrid .card')
            if cards:
                cards[0].click()
            page.click('#merge')
            items2 = json.loads(page.inner_text('#out'))
            add('变体合并进决议', len(items2) == 2 and items2[1]['kind'] == 'variant', str(len(items2)))
            # 导出决议文件
            try:
                with page.expect_download(timeout=8000) as dl:
                    page.click('#export')
                saved = dl.value.path()
                data = json.load(open(saved, encoding='utf8'))
                add('导出决议 JSON 可下载且契约正确',
                    data.get('kind') == 'lac/interaction-resolution'
                    and len(data.get('interactions', [])) == 2 and 'constraints' in data,
                    '%d 项' % len(data.get('interactions', [])))
            except Exception as e:
                add('导出决议 JSON 可下载且契约正确', False, str(e)[:160])
            add('无 pageerror / console error', not result['errors'], ';'.join(result['errors'][:3]))
            browser.close()
    except Exception as e:
        result['errors'].append('fatal: ' + str(e)[:300])
    result['pass'] = not result['errors'] and bool(result['checks']) and all(c['pass'] for c in result['checks'])
    result['note'] = '真实 Chromium 解析与 JS 执行；结果为观测证据，不参与字节级复现比对'
    return result


if __name__ == '__main__':
    print(json.dumps(main(sys.argv[1] if len(sys.argv) > 1 else 'decision-center.html'), ensure_ascii=False))
