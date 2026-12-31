/**
 * LAC HTTP 服务：npm run serve
 *
 * 把 build:run 包成可部署的服务：Bearer 鉴权 / 有界并发任务队列 /
 * 异步构建 / 状态与日志查询 / 交付包 ZIP 下载 / 内置控制台 / 健康检查。
 * 零第三方依赖，只用 Node 内置 http 与 child_process。
 *
 * 环境变量：
 *   LAC_TOKEN      设置后所有 /api/* 需要 Authorization: Bearer <token>
 *   LAC_HOST       默认 127.0.0.1（设 0.0.0.0 对外时必须同时设置 LAC_TOKEN）
 *   LAC_PORT       默认 8787
 *   LAC_WORK_DIR   任务工作目录，默认 <repo>/server/.work
 *   LAC_CONCURRENCY 并发构建数，默认 2
 *   LAC_TIMEOUT_MS 单任务超时，默认 600000
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, join } from 'node:path';
import { checkAuth, validateBuildRequest, buildArgv, parseRoute, TaskQueue,
  bundleZip, DEFAULT_TARGETS, SERVER_VERSION } from './core.js';
import { ENGINE_VERSION } from '../core/version.js';

const U = (p) => new URL('../' + p, import.meta.url);
const ROOT = fileURLToPath(U('./'));
const CLI = fileURLToPath(U('cli/lac-build.js'));
const CONSOLE = fileURLToPath(U('server/console.html'));
const DEFAULT_TOKENS = fileURLToPath(U('fixtures/tokens.json'));
const BODY_LIMIT = 2 * 1024 * 1024;

const cfg = {
  token: process.env.LAC_TOKEN || '',
  host: process.env.LAC_HOST || '127.0.0.1',
  port: Number(process.env.LAC_PORT || 8787),
  workDir: resolve(process.env.LAC_WORK_DIR || fileURLToPath(U('server/.work/'))),
  concurrency: Number(process.env.LAC_CONCURRENCY || 2),
  timeoutMs: Number(process.env.LAC_TIMEOUT_MS || 600000),
};
// 数值配置必须显式校验：Number('abc') = NaN 会让 TaskQueue 的并发比较恒 false，
// 任务永远停在 queued 且不报错（静默卡死），比直接崩更难排查。
const posInt = (name, v, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) => {
  if (!Number.isFinite(v) || !Number.isInteger(v) || v < min || v > max)
    throw new Error(`${name} 必须是 ${min}–${max} 的整数，当前值：${process.env[name] ?? v}`);
  return v;
};
posInt('LAC_PORT', cfg.port, { min: 0, max: 65535 });
posInt('LAC_CONCURRENCY', cfg.concurrency, { min: 1, max: 64 });
posInt('LAC_TIMEOUT_MS', cfg.timeoutMs, { min: 1000, max: 3600000 });
if (cfg.host !== '127.0.0.1' && cfg.host !== '::1' && !cfg.token)
  throw new Error('对外监听（LAC_HOST 非 loopback）时必须设置 LAC_TOKEN');
mkdirSync(cfg.workDir, { recursive: true });

const json = (res, code, data, extra = {}) => {
  const b = Buffer.from(JSON.stringify(data, null, 2) + '\n');
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8',
    'content-length': b.length, 'cache-control': 'no-store', ...extra });
  res.end(b);
};
const readBody = (req) => new Promise((ok, fail) => {
  const chunks = []; let n = 0, over = false;
  req.on('data', c => {
    n += c.length;
    if (over) return;
    if (n > BODY_LIMIT) { over = true; fail(new Error('body-too-large')); return; }
    chunks.push(c);
  });
  // 超限不 destroy 连接：否则响应写不出去，客户端只看到 ECONNRESET 而非可读的 400。
  req.on('end', () => { if (over) return; try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
    catch (e) { fail(new Error('invalid-json')); } });
  req.on('error', e => { if (!over) fail(e); });
});

/** 单任务执行：写输入 → spawn CLI → 收集 --json 摘要 → 超时兜底 */
function makeRunner(c, log) {
  return (task) => new Promise((done, fail) => {
    const v = task.request;
    const dir = join(c.workDir, '.inputs', task.id);
    mkdirSync(dir, { recursive: true });
    const pIr = join(dir, 'project.ir.json'), pTok = join(dir, 'tokens.json');
    writeFileSync(pIr, JSON.stringify(v.ir, null, 2) + '\n');
    writeFileSync(pTok, JSON.stringify(v.tokens || JSON.parse(readFileSync(DEFAULT_TOKENS, 'utf8')), null, 2) + '\n');
    const outDir = v.outDir || join(c.workDir, task.id);
    mkdirSync(outDir, { recursive: true });
    const argv = buildArgv({ ...v, outDir }, { ir: pIr, tokens: pTok });
    task.argv = argv;
    const child = spawn(process.execPath, [CLI, ...argv], { cwd: ROOT,
      env: { ...process.env, LAC_SERVER_TASK: task.id }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', settled = false;
    const finishOnce = (fn, val) => { if (!settled) { settled = true; fn(val); } };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      log(task.id, `任务超时 ${c.timeoutMs}ms，已终止`);
      // 子进程忽略 SIGTERM 时强制兜底，避免构建进程残留
      const killer = setTimeout(() => child.kill('SIGKILL'), 2000);
      child.once('close', () => clearTimeout(killer));
      finishOnce(fail, new Error('task-timeout'));
    }, c.timeoutMs);
    child.stdout.on('data', x => { stdout += x.toString(); });
    child.stderr.on('data', x => log(task.id, x.toString()));
    child.on('error', e => { clearTimeout(timer); finishOnce(fail, e); });
    child.on('close', code => {
      clearTimeout(timer);
      let summary = null;
      try { summary = JSON.parse(stdout); } catch { /* 由 failed 状态与日志反映 */ }
      if (code === 0 && summary && summary.ledger?.pass && summary.specCoverage?.pass)
        finishOnce(done, { summary, exitCode: code });
      else finishOnce(fail, new Error(summary ? `build-selfcheck-failed (exit ${code})` : `build-exit-${code}: ${stdout.slice(0, 200)}`));
      rmSync(dir, { recursive: true, force: true }); // 输入临时目录不留在盘上
    });
  });
}
let instanceSeq = 0;
/** 导出供验收与冒烟直接调用（不依赖起端口） */
export function createLacServer(options = {}) {
  const c = { ...cfg, ...options };
  let q;
  const log = (id, x) => q?.appendLog(id, x);
  // runner 必须绑定合并后的配置：createLacServer({ workDir }) 时，
  // 输入临时目录与日志队列都要落在该 workDir / queue 上，不能回退到模块级默认值。
  // prepare 在 drain 前给每个任务分配专属 outDir；默认并发 2，若统一写 workDir/out
  // 会互相清空交付目录，产出「假性回归」。
  q = options.queue || new TaskQueue({ concurrency: c.concurrency, maxQueued: 32,
    instance: 'i' + (++instanceSeq), runner: makeRunner(c, log),
    prepare: (r, id) => r.outDir ? r : { ...r, outDir: join(c.workDir, id) } });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const route = parseRoute(req.method, url.pathname);
    if (!route) return json(res, 404, { error: 'not-found', path: url.pathname });
    if (route.name === 'console') {
      const b = readFileSync(CONSOLE);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': b.length });
      return res.end(b);
    }
    if (route.name === 'health') return json(res, 200, { kind: 'lac/health', version: SERVER_VERSION,
      engineVersion: ENGINE_VERSION, authMode: c.token ? 'bearer' : 'local-dev',
      queue: q.stats(), workDir: c.workDir,
      // 任务状态只在进程内，重启即丢失；交付目录本身在盘上，可独立取用。
      taskPersistence: 'in-memory', note: '任务状态不持久化；重启后需重新提交，盘上交付目录不受影响' });
    const auth = checkAuth({ headers: req.headers, remoteAddress: req.socket.remoteAddress }, c.token,
      { forceLoopback: !c.token });
    if (!auth.ok) return json(res, 401, { error: 'unauthorized', reason: auth.reason,
      hint: auth.reason === 'invalid-token' ? 'Authorization: Bearer <LAC_TOKEN>' : '仅本地回环可访问' });
    if (route.name === 'targets') return json(res, 200, { kind: 'lac/targets',
      targets: DEFAULT_TARGETS, count: DEFAULT_TARGETS.length,
      note: '不传 targets 时全部启用；部分目标包自检范围随选中目标收缩' });
    if (route.name === 'taskList') return json(res, 200, { kind: 'lac/task-list',
      stats: q.stats(), tasks: q.list() });
    if (route.name === 'taskCreate') {
      let body;
      try { body = await readBody(req); } catch (e) {
        return json(res, 400, { error: 'bad-request', reason: e.message });
      }
      const v = validateBuildRequest(body, { workDir: c.workDir, allowedTargets: DEFAULT_TARGETS });
      if (!v.ok) return json(res, 400, { error: 'invalid-build-request', errors: v.errors });
      // 显式 outName 可被重复提交；默认目录由任务 id 派生，天然唯一。
      // 同一 outDir 并发构建会互相清空交付目录，必须在入队前挡住。
      if (v.value.outName) {
        const clash = [...q.tasks.values()].find(t => t.request.outDir === v.value.outDir);
        if (clash) return json(res, 409, { error: 'outdir-conflict', outDir: v.value.outDir,
          withTask: clash.id, hint: '换一个 outName 或不传（默认按任务 id 分配专属目录）' });
      }
      const r = q.enqueue(v.value, { now: Date.now() });
      if (!r.ok) return json(res, 429, { error: 'queue-full', stats: q.stats() });
      return json(res, 202, { kind: 'lac/task-accepted', ...r.task,
        poll: `/api/tasks/${r.id}`, bundle: `/api/tasks/${r.id}/bundle.zip` },
      { location: `/api/tasks/${r.id}` });
    }
    const t = q.snapshot(route.id);
    if (!t) return json(res, 404, { error: 'task-not-found', id: route.id });
    if (route.name === 'taskGet') return json(res, 200, { kind: 'lac/task', ...t,
      bundle: t.state === 'done' ? `/api/tasks/${t.id}/bundle.zip` : null });
    if (route.name === 'taskLog') {
      const raw = q.tasks.get(route.id)?.log || [];
      return json(res, 200, { kind: 'lac/task-log', id: route.id, lines: raw.length, log: raw });
    }
    if (route.name === 'taskBundle') {
      if (t.state !== 'done') return json(res, 409, { error: 'task-not-done', state: t.state });
      const dir = q.tasks.get(route.id).request.outDir;
      if (!dir || !existsSync(dir)) return json(res, 404, { error: 'delivery-missing' });
      const z = bundleZip(dir);
      if (!z.ok) return json(res, 413, { error: 'bundle-too-large', ...z });
      res.writeHead(200, { 'content-type': 'application/zip',
        'content-disposition': `attachment; filename="${route.id}.zip"`,
        'content-length': z.bytes.length, 'x-lac-files': String(z.files) });
      return res.end(z.bytes);
    }
  });
  return { server, queue: q, config: c };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  const { server } = createLacServer();
  server.listen(cfg.port, cfg.host, () => {
    console.log(`\n=== LAC 服务 v${SERVER_VERSION} ===`);
    console.log(`  http://${cfg.host}:${cfg.port}/          控制台`);
    console.log(`  http://${cfg.host}:${cfg.port}/health    健康检查`);
    console.log(`  鉴权：${cfg.token ? 'Bearer' : 'local-dev（仅回环）'} · 并发 ${cfg.concurrency} · 工作目录 ${cfg.workDir}`);
    console.log(`  ${ENGINE_VERSION}\n`);
  });
  const stop = () => { server.close(() => process.exit(0)); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
