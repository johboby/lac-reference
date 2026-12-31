/**
 * 服务化成品的真实 HTTP 冒烟：node tools/server_smoke.js --out <证据文件>
 *
 * 在进程内 listen(0) 起一个真实 HTTP 服务（TCP + fetch，非 mock），
 * 覆盖鉴权、控制台、目标清单、任务提交/轮询/日志/ZIP 下载、坏请求、并发上限。
 * 产出结构化证据，可喂给 CI；不改写任何交付字节。
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { createLacServer } from '../server/lac-server.js';
import { unzipStore } from '../core/zip.js';

const outArg = process.argv.indexOf('--out');
const OUT = outArg >= 0 ? resolve(process.argv[outArg + 1]) : resolve('server/.work/server-smoke.json');
const checks = [];
const add = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail }); return !!pass; };

const IR = { id: 'smoke-poster', version: '1.0', tokenSet: 'brand-a/light',
  canvas: { width: 160, height: 90, depth: 8, colorProfile: 'sRGB', background: { $ref: 'color.surface.base' } },
  nodes: { s_bg: { id: 's_bg', type: 'fill', path: '/画面/底色', fill: { $ref: 'color.surface.base' },
    box: [0, 0, 160, 90], opacity: 1 },
    s_title: { id: 's_title', type: 'text', path: '/文案/标题', content: '服务化验收', font: 'sans',
      size: 14, box: [8, 8, 152, 26], color: { $ref: 'color.text.primary' }, opacity: 1 },
    s_badge: { id: 's_badge', type: 'shape', path: '/装饰/徽标', kind: 'ellipse',
      fill: { $ref: 'color.brand.primary' }, box: [8, 62, 30, 84], opacity: 1 } },
  order: ['s_bg', 's_title', 's_badge'], locks: [], annotations: [] };

const TOKEN = 'smoke-secret-9f31';
const { server, queue } = createLacServer({ token: TOKEN, host: '127.0.0.1', port: 0 });
await new Promise(ok => server.listen(0, '127.0.0.1', ok));
const BASE = `http://127.0.0.1:${server.address().port}`;
const H = (tok = TOKEN) => ({ authorization: 'Bearer ' + tok, 'content-type': 'application/json' });
const api = async (p, opt = {}) => {
  const r = await fetch(BASE + p, { ...opt, headers: { ...H(opt.badToken || TOKEN), ...(opt.headers || {}) } });
  const ct = r.headers.get('content-type') || '';
  const d = ct.includes('json') ? await r.json() : null;
  return { status: r.status, headers: r.headers, data: d, bytes: ct.includes('zip') ? Buffer.from(await r.arrayBuffer()) : null };
};

try {
  // ① 健康检查（无需鉴权）
  const h = await api('/health');
  add('健康检查返回引擎指纹 / 鉴权模式 / 队列状态',
    h.status === 200 && h.data.kind === 'lac/health' && h.data.authMode === 'bearer'
    && /^lac-engine\//.test(h.data.engineVersion) && !!h.data.queue.states);
  add('并发上限按配置暴露', h.data.queue.concurrency === queue.concurrency);

  // ② 鉴权：无 / 错 / 正确
  const noAuth = await fetch(BASE + '/api/tasks');
  const badAuth = await api('/api/tasks', { badToken: 'wrong-token' });
  const okAuth = await api('/api/tasks');
  add('Bearer 鉴权：无 token 401 / 错 token 401 / 正确 200',
    noAuth.status === 401 && badAuth.status === 401 && okAuth.status === 200
    && badAuth.data.reason === 'invalid-token');

  // ③ 控制台与目标清单
  const page = await fetch(BASE + '/');
  const html = await page.text();
  add('内置控制台可直接打开且含提交/轮询/下载脚本',
    page.status === 200 && html.includes('LAC 构建控制台')
    && html.includes('/api/tasks') && html.includes('bundle.zip') && html.includes('download('));
  const tg = await api('/api/targets');
  add('目标清单与 CLI 白名单一致', tg.status === 200 && tg.data.count === 17
    && tg.data.targets.includes('semantics') && tg.data.targets.includes('exr'));

  // ④ 坏请求被编译期拦住
  const badName = await api('/api/tasks', { method: 'POST', body: JSON.stringify({ ir: IR, outName: '../escape' }) });
  const badTargets = await api('/api/tasks', { method: 'POST', body: JSON.stringify({ ir: IR, targets: ['ghost'] }) });
  const badSet = await api('/api/tasks', { method: 'POST', body: JSON.stringify({ ir: IR, tokenSet: 'BAD/SET' }) });
  const badBody = await fetch(BASE + '/api/tasks', { method: 'POST', headers: H(), body: 'not-json' });
  add('坏请求 400：目录穿越 / 未知目标 / 非法 tokenSet / 非 JSON',
    badName.status === 400 && badTargets.status === 400 && badSet.status === 400 && badBody.status === 400
    && badName.data.error === 'invalid-build-request');

  // ⑤ 提交真实构建任务（部分包，走完整 exportBundle + 自检）
  const body = { ir: IR, outName: 'smoke-delivery', targets: ['pptx', 'exr', 'semantics'], smoke: false };
  const created = await api('/api/tasks', { method: 'POST', body: JSON.stringify(body) });
  add('提交构建返回 202 + Location + 初始 queued/running', created.status === 202
    && created.headers.get('location') === '/api/tasks/' + created.data.id
    && ['queued', 'running'].includes(created.data.state));
  const id = created.data.id;

  let task = null, waited = 0;
  while (waited < 180000) {
    task = (await api('/api/tasks/' + id)).data;
    if (task.state === 'done' || task.state === 'failed') break;
    await new Promise(r => setTimeout(r, 300)); waited += 300;
  }
  add('任务轮询到 done 且构建自检通过', task?.state === 'done' && !task.error
    && task.summary?.ledger?.pass === true && task.summary?.specCoverage?.pass === true
    && task.summary?.targetCount === 10 && task.summary?.partial === true,
    `state=${task?.state} waited=${waited}ms targets=${task?.summary?.targetCount} error=${task?.error || ''}`);
  add('任务详情暴露复现与证据规模', !!task?.summary && task.summary.ledger.files >= 3
    && task.summary.specCoverage.checks >= 10 && task.summary.specCoverage.fuzz === task.summary.specCoverage.fuzzCases);

  // ⑥ 日志接口
  const log = await api('/api/tasks/' + id + '/log');
  add('任务日志接口可读', log.status === 200 && log.data.kind === 'lac/task-log' && log.data.lines === log.data.log.length);

  // ⑦ 交付包 ZIP 下载与真实解包
  const z = await api('/api/tasks/' + id + '/bundle.zip');
  let names = [];
  try { names = Object.keys(unzipStore(z.bytes)); } catch { /* 由断言报告 */ }
  add('交付包 ZIP 可下载且能被独立解包',
    z.status === 200 && z.bytes.slice(0, 2).toString() === 'PK' && names.length >= 8,
    `${names.length} 条目 / ${z.bytes?.length} bytes`);
  add('ZIP 内含 manifest / build-summary / 证据总账',
    names.includes('manifest.json') && names.includes('build-summary.json')
    && names.includes('evidence-ledger.json') && names.includes('spec-coverage.json'));

  // ⑧ 未完成任务不得下载
  const pending = await api('/api/tasks/t-not-exist/bundle.zip');
  add('未知任务 404', pending.status === 404);

  // ⑨ 任务列表与统计
  const list = await api('/api/tasks');
  add('任务列表与统计自洽', list.status === 200 && list.data.tasks.some(t => t.id === id)
    && list.data.stats.total >= 1 && list.data.stats.concurrency === queue.concurrency);
} catch (e) {
  add('冒烟过程无异常', false, e.message);
} finally {
  server.close();
}

const result = { kind: 'lac/server-smoke', version: '1.0',
  engine: 'node:http + global fetch（真实 TCP，非 mock）',
  note: '服务化成品的真实 HTTP 冒烟：鉴权 / 控制台 / 任务队列 / 构建 / ZIP 下载 / 坏请求',
  checks, pass: checks.every(c => c.pass), errors: checks.filter(c => !c.pass).map(c => c.name),
  counts: { checks: checks.length, passed: checks.filter(c => c.pass).length } };
// 全新解压后可能没有 build/ 目录；证据路径自己建，不依赖调用方先 mkdir
mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
console.log(`\n=== LAC 服务冒烟 · ${result.counts.passed}/${result.counts.checks} ===`);
for (const c of checks) console.log(`  ${c.pass ? '✓' : '✗'} ${c.name}${c.detail ? ' — ' + c.detail : ''}`);
console.log(`  证据：${OUT}\n`);
process.exitCode = result.pass ? 0 : 1;
