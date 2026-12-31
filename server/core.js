import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { resolve, join, sep } from 'node:path';
import { zipStore } from '../core/zip.js';

/**
 * LAC 服务层核心：纯函数 + 无 I/O 的状态机，便于独立验收覆盖。
 * HTTP 壳（lac-server.js）只负责把这些能力接起来，不藏业务逻辑。
 */
export const SERVER_VERSION = '1.0';
export const DEFAULT_TARGETS = ['pptx', 'lottie', 'ui', 'tiff', 'avif', 'ico', 'print', 'validate',
  'generator-cas', 'pdfx4', 'pdfx1a', 'sketch', 'bridge', 'exr', 'figma', 'semantics', 'compliance'];
export const TASK_STATES = ['queued', 'running', 'done', 'failed'];

/** 恒定时间比较，避免 token 逐字节时序侧信道 */
export function constantTimeEqual(a, b) {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  if (x.length !== y.length) { timingSafeEqual(x, x); return false; }
  return timingSafeEqual(x, y);
}

/**
 * 鉴权：配置了 LAC_TOKEN 就要求 Bearer 精确匹配；
 * 未配置时进入本地开发模式，只接受 loopback 连接（不对外裸奔）。
 */
export function checkAuth({ headers = {}, remoteAddress = '' }, token, opts = {}) {
  const loopback = /^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(remoteAddress);
  if (opts.forceLoopback && !loopback) return { ok: false, reason: 'loopback-only' };
  if (token) {
    const h = headers.authorization || '';
    const m = /^Bearer\s+(.+)$/i.exec(h);
    return m && constantTimeEqual(m[1].trim(), token)
      ? { ok: true, mode: 'bearer' }
      : { ok: false, reason: 'invalid-token' };
  }
  return loopback ? { ok: true, mode: 'local-dev' } : { ok: false, reason: 'loopback-only' };
}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

/**
 * 构建请求校验：所有外部输入在这里被收敛成 CLI 参数白名单。
 * 关键是 outName 只能落在 workDir 下，杜绝 ../ 与绝对路径穿越。
 */
export function validateBuildRequest(body, opts = {}) {
  const allowed = opts.allowedTargets || DEFAULT_TARGETS;
  const errs = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) errs.push('body 必须是 JSON 对象');
  const b = body || {};
  const ir = b.ir, tokens = b.tokens;
  if (!ir || typeof ir !== 'object' || Array.isArray(ir)) errs.push('ir 必须是语义图对象');
  if (tokens !== undefined && (typeof tokens !== 'object' || Array.isArray(tokens) || !tokens))
    errs.push('tokens 必须是 DTCG 层对象');
  const tokenSet = b.tokenSet === undefined ? null : b.tokenSet;
  if (tokenSet !== null && (typeof tokenSet !== 'string'
    || !/^[a-z0-9-]+\/[a-z0-9-]+(\+[a-z0-9-]+)*$/.test(tokenSet))) errs.push('tokenSet 语法非法');
  const targets = b.targets === undefined ? null : b.targets;
  if (targets !== null) {
    if (!Array.isArray(targets) || !targets.length || targets.length > allowed.length
      || targets.some(t => typeof t !== 'string' || !allowed.includes(t))
      || new Set(targets).size !== targets.length) errs.push('targets 必须是去重的目标名数组，且在白名单内');
  }
  const outName = b.outName === undefined ? null : b.outName;
  if (outName !== null && (typeof outName !== 'string' || !SAFE_NAME.test(outName)))
    errs.push('outName 只允许字母数字/下划线/连字符，长度 1–48');
  if (b.smoke !== undefined && typeof b.smoke !== 'boolean') errs.push('smoke 必须是布尔值');
  if (b.noWipe !== undefined && typeof b.noWipe !== 'boolean') errs.push('noWipe 必须是布尔值');
  const workDir = opts.workDir ? resolve(opts.workDir) : null;
  const outDir = outName && workDir ? join(workDir, outName) : null;
  if (outDir && (outDir !== resolve(outDir) || !outDir.startsWith(workDir + sep)))
    errs.push('outDir 越出工作目录');
  return { ok: errs.length === 0, errors: errs,
    value: errs.length ? null : {
      ir, tokens: tokens || null, tokenSet, targets,
      outName: outName || null, smoke: b.smoke !== false, noWipe: b.noWipe === true,
      outDir,
    } };
}

/** CLI 参数拼装：只从这里产生 argv，HTTP 层不直接拼字符串 */
export function buildArgv(v, paths) {
  const a = ['--ir', paths.ir, '--tokens', paths.tokens, '--out', v.outDir, '--json'];
  if (v.tokenSet) a.push('--set', v.tokenSet);
  if (v.targets) a.push('--targets', v.targets.join(','));
  if (!v.smoke) a.push('--no-smoke');
  if (v.noWipe) a.push('--no-wipe');
  return a;
}

/** 路由解析：返回 { name, id } 或 null */
export function parseRoute(method, pathname) {
  const p = pathname.replace(/\/+$/, '') || '/';
  if (method === 'GET' && (p === '/' || p === '/console')) return { name: 'console' };
  if (method === 'GET' && p === '/health') return { name: 'health' };
  if (method === 'GET' && p === '/api/targets') return { name: 'targets' };
  if (method === 'GET' && p === '/api/tasks') return { name: 'taskList' };
  if (method === 'POST' && p === '/api/tasks') return { name: 'taskCreate' };
  let m = /^\/api\/tasks\/([A-Za-z0-9_-]+)$/.exec(p);
  if (m && method === 'GET') return { name: 'taskGet', id: m[1] };
  m = /^\/api\/tasks\/([A-Za-z0-9_-]+)\/bundle\.zip$/.exec(p);
  if (m && method === 'GET') return { name: 'taskBundle', id: m[1] };
  m = /^\/api\/tasks\/([A-Za-z0-9_-]+)\/log$/.exec(p);
  if (m && method === 'GET') return { name: 'taskLog', id: m[1] };
  return null;
}

/**
 * 有界并发任务队列：状态机 + 排队 + 快照，不自带 I/O。
 * 进程内序号生成 id（与 core/atomic 的零随机源约定一致）。
 */
export class TaskQueue {
  constructor({ concurrency = 2, maxQueued = 32, runner = null, clock = null, prepare = null, instance = '' } = {}) {
    this.concurrency = Math.max(1, concurrency);
    this.maxQueued = Math.max(1, maxQueued);
    this.runner = runner;
    this.clock = clock || (() => Date.now());
    // prepare 在 drain 之前调用：可在拿到 id 后把默认输出目录绑定到该任务，
    // 避免并发任务写同一目录互相清空。
    this.prepare = prepare;
    this.instance = instance;
    this.tasks = new Map();
    this.waiting = [];
    this.running = 0;
    this.seq = 0;
    this.pid = process.pid;
  }
  nextId() { return `t${this.pid}${this.instance ? '-' + this.instance : ''}-${++this.seq}`; }
  enqueue(request, meta = {}) {
    if (this.waiting.length + this.running >= this.concurrency + this.maxQueued)
      return { ok: false, reason: 'queue-full' };
    const id = this.nextId();
    const req = this.prepare ? this.prepare(request, id, meta) : request;
    const task = { id, state: 'queued', request: req, meta,
      createdAt: meta.now ?? this.clock(), startedAt: null, finishedAt: null,
      exitCode: null, summary: null, log: [], error: null };
    this.tasks.set(id, task);
    this.waiting.push(id);
    this.drain();
    return { ok: true, id, task: this.snapshot(id) };
  }
  drain() {
    while (this.running < this.concurrency && this.waiting.length) {
      const id = this.waiting.shift(), t = this.tasks.get(id);
      if (!t) continue;
      this.running++;
      t.state = 'running'; t.startedAt = this.clock();
      Promise.resolve(this.runner ? this.runner(t) : null)
        .then(result => this.finish(id, true, result))
        .catch(e => this.finish(id, false, null, e));
    }
  }
  finish(id, ok, result, error) {
    const t = this.tasks.get(id);
    if (!t) return;
    t.state = ok ? 'done' : 'failed';
    t.finishedAt = this.clock();
    t.summary = result?.summary || null;
    t.exitCode = result?.exitCode ?? null;
    t.error = ok ? null : (error?.message || String(error || 'unknown'));
    this.running = Math.max(0, this.running - 1);
    this.drain();
    return t;
  }
  appendLog(id, chunk) {
    const t = this.tasks.get(id);
    if (!t) return;
    for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) {
      if (t.log.length >= 400) t.log.shift();
      t.log.push(line.slice(0, 2000));
    }
  }
  snapshot(id) {
    const t = this.tasks.get(id);
    if (!t) return null;
    const { request, meta, log, ...rest } = t;
    return { ...rest, logLines: log.length,
      elapsedMs: t.startedAt != null && t.finishedAt != null ? t.finishedAt - t.startedAt : null,
      inputs: { hasIr: !!request?.ir, hasTokens: !!request?.tokens,
        tokenSet: request?.tokenSet || null, targets: request?.targets || null,
        smoke: request?.smoke !== false, noWipe: request?.noWipe === true },
      queuePosition: this.waiting.indexOf(id) >= 0 ? this.waiting.indexOf(id) + 1 : null };
  }
  list() { return [...this.tasks.keys()].map(id => this.snapshot(id)); }
  stats() { return { total: this.tasks.size, running: this.running, queued: this.waiting.length,
    concurrency: this.concurrency, maxQueued: this.maxQueued,
    states: Object.fromEntries(TASK_STATES.map(s => [s, this.list().filter(t => t.state === s).length])) }; }
}

/**
 * 从交付目录打 ZIP：跳过隐藏目录（.cache）、限制单文件与总量，
 * 用确定性 zipStore，保证同一批交付字节 → 同一份下载包。
 */
export function bundleZip(dir, { maxFile = 8 * 1024 * 1024, maxTotal = 32 * 1024 * 1024, maxFiles = 200 } = {}) {
  const files = [];
  let total = 0;
  /** 返回 null 表示成功，否则返回拒绝原因；递归错误必须逐层向上传播，不能静默吞掉 */
  const walk = (base, rel) => {
    for (const name of readdirSync(join(base, rel)).sort()) {
      const r = rel ? rel + '/' + name : name;
      const p = join(base, r), st = lstatSync(p);
      // lstat 不跟随符号链接：--no-wipe 复用目录或 outName 指向预置目录时，
      // statSync 会把目录外文件（甚至整个目录树）读进下载 ZIP，造成越界外泄。
      if (st.isSymbolicLink()) return { ok: false, reason: 'symlink-not-allowed', file: r };
      if (st.isDirectory()) {
        if (!name.startsWith('.')) { const e = walk(base, r); if (e) return e; }
        continue;
      }
      if (!st.isFile()) return { ok: false, reason: 'non-regular-file', file: r };
      // 限额在读入内存之前判定：避免「先读满再拒绝」的内存放大
      if (st.size > maxFile) return { ok: false, reason: 'file-too-large', file: r };
      if (files.length + 1 > maxFiles) return { ok: false, reason: 'too-many-files', count: files.length + 1 };
      if (total + st.size > maxTotal) return { ok: false, reason: 'total-too-large', bytes: total + st.size };
      files.push([r, readFileSync(p)]);
      total += st.size;
    }
    return null;
  };
  const err = walk(dir, '');
  if (err) return err;
  return { ok: true, bytes: zipStore(files), files: files.length, total };
}
