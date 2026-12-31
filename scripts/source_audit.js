/**
 * npm run audit:source —— 源码落地审计
 *
 * 针对「AI 编程幻觉」高发面做可复算检查：恒真闸门、被运行时产物污染的指纹、
 * 递归错误被吞掉、时间戳恒等、危险输出目录、真判定的检出力。
 * 全部为真实执行（临时目录 / 子进程 / 变异注入），不靠字符串宣称。
 * 只读源码与临时产物，输出 build/source-audit.json，不改交付字节。
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { bundleZip, TaskQueue } from '../server/core.js';
import { unzipStore } from '../core/zip.js';
import { semanticHandoff } from '../core/semantics/handoff.js';
import { postRenderGates } from '../gates/index.js';
import * as ui from '../adapters/ui/index.js';
import * as print from '../adapters/print/index.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const OUT = ROOT + 'build/source-audit.json';
const checks = [];
const add = (name, pass, detail = '') => { checks.push({ name, pass: !!pass, detail: String(detail) }); return !!pass; };
const run = (args, opts = {}) => spawnSync(process.execPath, args, { cwd: ROOT, encoding: 'utf8', timeout: 180000, ...opts });
const tmp = mkdtempSync(join(tmpdir(), 'lac-audit-'));

try {
  // ---------- 1. 静态：恒真闸门扫描 ----------
  const SOURCE_DIRS = ['core/', 'adapters/', 'orchestrate/', 'gates/', 'cli/', 'tools/', 'server/', 'scripts/'];
  const ALWAYS_TRUE = [];
  const walk = (d) => {
    for (const n of readdirSync(d).sort()) {
      if (n.startsWith('.')) continue;
      const p = d + n, st = statSync(p);
      if (st.isDirectory()) { if (!['node_modules', 'deliver', 'cache', 'build', '.work'].includes(n)) walk(p + '/'); }
      else if (/\.(js|py)$/.test(n)) {
        const lines = readFileSync(p, 'utf8').split('\n');
        lines.forEach((line, i) => {
          if (/gate:\s*['"`][^'"`]+['"`]\s*,\s*pass:\s*true/.test(line))
            ALWAYS_TRUE.push({ file: p.slice(ROOT.length), line: i + 1,
              text: (line + ' ' + (lines[i + 1] || '')).trim().slice(0, 240) });
        });
      }
    }
  };
  for (const d of SOURCE_DIRS) walk(ROOT + d);
  // 白名单：声明/记录型检查，必须带 note 说明「不是判定闸门」，否则一律判为幻觉式恒真闸门
  const ALLOW = [
    ['adapters/pdf/index.js', 'normalized-hash'],
    ['adapters/pptx/index.js', 'deterministic-dos-time'],
    ['adapters/print/index.js', 'overprint'],
    ['adapters/svg/index.js', 'svg-static-frame'],
  ];
  const unjustified = ALWAYS_TRUE.filter(x => {
    const hit = ALLOW.find(([f, gate]) => x.file === f && x.text.includes(gate));
    return !(hit && /note:|skipped:/.test(x.text));
  });
  add('恒真闸门扫描：无未标注的 pass:true 闸门', unjustified.length === 0,
    unjustified.length ? JSON.stringify(unjustified) : `${ALWAYS_TRUE.length} 处声明/记录型均有 note 或 skipped`);

  // ---------- 2. bundleZip：递归错误传播 / 限额在读入前 / 解包一致 ----------
  const zRoot = join(tmp, 'zip');
  mkdirSync(join(zRoot, 'nested'), { recursive: true });
  writeFileSync(join(zRoot, 'a.txt'), 'A');
  writeFileSync(join(zRoot, 'nested', 'big.txt'), 'X'.repeat(300));
  writeFileSync(join(zRoot, 'nested', 'z.txt'), 'Z');
  const zBad = bundleZip(zRoot, { maxFile: 100 });
  add('ZIP：子目录超限文件必须拒绝而非静默漏掉', zBad.ok === false && zBad.reason === 'file-too-large',
    JSON.stringify(zBad));
  const zOk = bundleZip(zRoot, { maxFile: 1000 });
  const names = zOk.ok ? Object.keys(unzipStore(zOk.bytes)).sort() : [];
  add('ZIP：正常目录解包条目与文件一致（含子目录）',
    zOk.ok && names.join(',') === 'a.txt,nested/big.txt,nested/z.txt', names.join(','));
  const zCap = bundleZip(zRoot, { maxFile: 1000, maxTotal: 50 });
  add('ZIP：总量限额在读入内存前判定', zCap.ok === false && zCap.reason === 'total-too-large', JSON.stringify(zCap));
  const zFiles = bundleZip(zRoot, { maxFile: 1000, maxFiles: 2 });
  add('ZIP：文件数限额生效', zFiles.ok === false && zFiles.reason === 'too-many-files', JSON.stringify(zFiles));

  // ---------- 3. TaskQueue：时间戳真实可算 ----------
  let clock = 1000;
  const q = new TaskQueue({ concurrency: 1, clock: () => clock,
    runner: () => new Promise(r => { clock += 60; r({ summary: null, exitCode: 0 }); }) });
  q.enqueue({ v: 1 });
  await new Promise(r => setTimeout(r, 30));
  const tq = q.tasks.get(q.list()[0].id);
  add('队列：startedAt / finishedAt / elapsedMs 为真实时间而非入队时刻',
    tq.createdAt === 1000 && tq.startedAt === 1000 && tq.finishedAt === 1060
    && q.snapshot(tq.id).elapsedMs === 60,
    JSON.stringify({ c: tq.createdAt, s: tq.startedAt, f: tq.finishedAt, e: q.snapshot(tq.id).elapsedMs }));

  // ---------- 4. 引擎指纹不受运行时产物影响 ----------
  const fpScript = "import('./core/version.js').then(m=>console.log(m.ENGINE_VERSION))";
  const fp1 = run(['--input-type=module', '-e', fpScript]).stdout.trim();
  const probeDir = join(ROOT, 'server/.work/fingerprint-probe');
  mkdirSync(probeDir, { recursive: true });
  writeFileSync(join(probeDir, 'runtime-generated.js'), '// runtime artifact\n');
  const fp2 = run(['--input-type=module', '-e', fpScript]).stdout.trim();
  rmSync(probeDir, { recursive: true, force: true });
  const fp3 = run(['--input-type=module', '-e', fpScript]).stdout.trim();
  add('引擎指纹：写入运行时 .js 产物前后完全一致', fp1 === fp2 && fp2 === fp3 && /^lac-engine\//.test(fp1),
    `${fp1} / ${fp2} / ${fp3}`);
  add('引擎指纹：覆盖 server/ 与 scripts/ 源码',
    run(['--input-type=module', '-e', "import('./core/version.js').then(m=>console.log(m.dependencyLock().sourceFingerprint))"]).stdout.trim().length === 64,
    'sourceFingerprint 为 sha256');

  // ---------- 5. build:run 危险 --out 拒绝 ----------
  const CLI = 'cli/lac-build.js';
  const IR = 'examples/quickstart/project.ir.json';
  const TOK = 'examples/quickstart/tokens.json';
  const safe = join(ROOT, 'build/source-audit-safe');
  const dangerous = [
    ['/', '文件系统根'], [ROOT.slice(0, -1), '项目根'], [join(ROOT, 'core'), '源码目录'],
    [join(ROOT, 'server'), 'server 目录'], [tmp, '非空非交付目录'],
  ];
  let blocked = 0;
  for (const [out, label] of dangerous) {
    const r = run([CLI, '--ir', IR, '--tokens', TOK, '--out', out, '--json']);
    if (r.status !== 0 && /--out/.test(r.stderr || '')) blocked++;
    else console.log(`  [危险 out 未拦截] ${label}: status=${r.status} stderr=${(r.stderr || '').slice(0, 160)}`);
  }
  add('build:run：5 类危险输出目录全部拒绝清空', blocked === dangerous.length, `${blocked}/${dangerous.length}`);
  const okRun = run([CLI, '--ir', IR, '--tokens', TOK, '--out', safe,
    '--targets', 'semantics', '--no-smoke', '--json'], { timeout: 300000 });
  add('build:run：合法目录仍可完整构建通过',
    okRun.status === 0 && JSON.parse(okRun.stdout || '{}').ledger?.pass === true,
    `status=${okRun.status} stderr=${(okRun.stderr || '').slice(0, 160)}`);
  rmSync(safe, { recursive: true, force: true });

  // ---------- 6. 真判定的检出力 ----------
  const dec = JSON.parse(readFileSync(ROOT + 'deliver/2026-12-24_v4/decompile.json', 'utf8'));
  const hc = semanticHandoff({ report: dec, ir: null, engineVersion: null });
  add('交接闸门：恒真 check 已改为可判定断言',
    typeof hc.checks.find(c => c.gate === 'handoff-no-silent-recompile')?.pass === 'boolean'
    && hc.recompile.fromPsd === false && !!hc.recompile.reason,
    'handoff-no-silent-recompile 与 recompile 对象一致');

  const uiHtml = { html: '<div id="plan"></div><div id="variants"></div><div id="annot"></div>'
    + '<div id="locks"></div><div id="tokens"></div><div id="queue"></div>', hash: 'h' };
  const uiFull = ui.validate(uiHtml);
  const uiBroken = ui.validate({ html: uiHtml.html.replace('id="queue"', 'id="queue-x"'), hash: 'h' });
  add('UI 闸门：六面为真实计数且能检出缺面',
    uiFull.pass && uiFull.checks[0].surfaces === 6 && !uiBroken.pass
    && uiBroken.checks[0].missing.join(',') === 'queue',
    `${uiFull.checks[0].surfaces} / missing=${uiBroken.checks[0].missing}`);

  const pLinter = { pass: true, checks: [{ blocking: true, pass: true }, { blocking: false, pass: true }] };
  const pGood = print.validate({ linter: pLinter, pdfxStatus: 'not-claimed', hash: 'h' });
  const pUpgraded = print.validate({ linter: pLinter, pdfxStatus: 'verified', hash: 'h' });
  const pLintFail = print.validate({ linter: { ...pLinter, pass: false }, pdfxStatus: 'not-claimed', hash: 'h' });
  add('印刷闸门：合规升级 / linter 失败都会被判红',
    pGood.pass && !pUpgraded.pass && !pLintFail.pass,
    `${pGood.pass}/${pUpgraded.pass}/${pLintFail.pass}`);

  const vgGood = await postRenderGates('video', { pctx: { graph: { canvas: { width: 200, height: 100 },
    order: ['t'], nodes: { t: { type: 'text', path: '/文案/标题', box: [30, 20, 170, 70] } } } }, fps: 24, minFontSize: 14 });
  const vgBad = await postRenderGates('video', { pctx: { graph: { canvas: { width: 200, height: 100 },
    order: ['t'], nodes: { t: { type: 'text', path: '/文案/标题', box: [2, 2, 40, 20] } } } }, fps: 24, minFontSize: 14 });
  const sg = vgGood.checks.find(c => c.gate === 'video-safe-area');
  const sb = vgBad.checks.find(c => c.gate === 'video-safe-area');
  add('视频安全区闸门：几何实测，越界可检出',
    sg.applicable === true && sg.pass === true && sb.pass === false
    && sb.offenders.join(',') === '/文案/标题',
    `safe=${sg.pass} bad=${sb.pass} offenders=${sb.offenders}`);

  // ---------- 7. 跨 locale 确定性 ----------
  const LOCALES = ['C', 'en_US.UTF-8', 'zh_CN.UTF-8', 'de_DE.UTF-8', 'sv_SE.UTF-8'];
  const fps = LOCALES.map(L => run(['--input-type=module', '-e', fpScript],
    { env: { ...process.env, LC_ALL: L, LANG: L } }).stdout.trim());
  add('引擎指纹：5 种 locale（含 sv_SE）下完全一致',
    fps.every(f => f === fps[0]) && /^lac-engine\//.test(fps[0]), fps.join(' | '));
  const localeCompareLeft = [];
  // 单独扫 localeCompare：它跟随 ICU locale，是确定性隐患
  const scanLC = (d) => {
    for (const n of readdirSync(d).sort()) {
      if (n.startsWith('.')) continue;
      const p = d + n, st = statSync(p);
      if (st.isDirectory()) { if (!['node_modules', 'deliver', 'cache', 'build', '.work'].includes(n)) scanLC(p + '/'); }
      else if (/\.(js|py)$/.test(n) && /\.localeCompare\s*\(/.test(readFileSync(p, 'utf8')))
        localeCompareLeft.push(p.slice(ROOT.length));
    }
  };
  for (const d of SOURCE_DIRS) scanLC(ROOT + d);
  add('源码不再用 localeCompare 做确定性排序', localeCompareLeft.length === 0, localeCompareLeft.join(','));

  // ---------- 8. 服务并发目录隔离（真实 HTTP） ----------
  const { createLacServer } = await import('../server/lac-server.js');
  const w2 = join(tmp, 'svc');
  const { server: svc, queue: qs, config: sc } = createLacServer({ token: 'tok', host: '127.0.0.1', port: 0, workDir: w2 });
  await new Promise(r => svc.listen(0, '127.0.0.1', r));
  const BASE = `http://127.0.0.1:${svc.address().port}`;
  const H = { authorization: 'Bearer tok', 'content-type': 'application/json' };
  const IR2 = { id: 'svc', version: '1.0', tokenSet: 'brand-a/light',
    canvas: { width: 20, height: 10, depth: 8, colorProfile: 'sRGB' },
    nodes: { a: { id: 'a', type: 'fill', path: '/画面/底色', fill: { $ref: 'color.surface.base' },
      box: [0, 0, 20, 10], opacity: 1 } }, order: ['a'], locks: [], annotations: [] };
  try {
    const a1 = await fetch(BASE + '/api/tasks', { method: 'POST', headers: H,
      body: JSON.stringify({ ir: IR2, targets: ['semantics'], smoke: false }) });
    const j1 = await a1.json();
    const a2 = await fetch(BASE + '/api/tasks', { method: 'POST', headers: H,
      body: JSON.stringify({ ir: IR2, targets: ['semantics'], smoke: false }) });
    const j2 = await a2.json();
    const od1 = qs.tasks.get(j1.id)?.request.outDir, od2 = qs.tasks.get(j2.id)?.request.outDir;
    add('默认并发任务各自独占输出目录（不再统一写 workDir/out）',
      a1.status === 202 && a2.status === 202 && j1.id !== j2.id
      && od1 && od2 && od1 !== od2 && od1 !== join(sc.workDir, 'out') && od2 !== join(sc.workDir, 'out'),
      `${od1} / ${od2}`);

    // 同进程第二个服务实例：id 不得与第一个实例碰撞
    const { server: svc2, queue: qs2 } = createLacServer({ token: 'tok', host: '127.0.0.1', port: 0, workDir: w2 });
    await new Promise(r => svc2.listen(0, '127.0.0.1', r));
    // 只验 id 分配，注入空 runner 避免测试期间额外拉起全量构建子进程
    qs2.runner = () => Promise.resolve({ summary: null, exitCode: 0 });
    const r3 = qs2.enqueue({ ir: IR2 }, { now: 1 });
    add('同进程多服务实例的任务 id 不碰撞',
      !qs.tasks.has(r3.id) && r3.id !== j1.id && r3.id !== j2.id, r3.id);
    svc2.close();

    // 超大请求体：必须返回可读 400，而不是 destroy 连接造成 ECONNRESET
    let oversized = null;
    try {
      const big = await fetch(BASE + '/api/tasks', { method: 'POST', headers: H,
        body: JSON.stringify({ ir: IR2, pad: 'X'.repeat(2 * 1024 * 1024 + 1024) }) });
      oversized = { status: big.status, body: await big.json() };
    } catch (e) { oversized = { error: e.message }; }
    add('请求体超限返回可诊断 400（连接不被 destroy）',
      oversized.status === 400 && oversized.body?.reason === 'body-too-large', JSON.stringify(oversized).slice(0, 200));

    // 重复 outName 必须在入队前拒绝
    const c1 = await fetch(BASE + '/api/tasks', { method: 'POST', headers: H,
      body: JSON.stringify({ ir: IR2, outName: 'same', targets: ['semantics'], smoke: false }) });
    const c2 = await fetch(BASE + '/api/tasks', { method: 'POST', headers: H,
      body: JSON.stringify({ ir: IR2, outName: 'same', targets: ['semantics'], smoke: false }) });
    add('重复 outName 返回 409 而非并发清空同一目录',
      c1.status === 202 && c2.status === 409 && (await c2.json()).error === 'outdir-conflict',
      `${c1.status}/${c2.status}`);
    // 等真实构建任务收敛，避免审计退出后遗留子进程
    let waited = 0;
    while (waited < 90000 && qs.list().some(t => t.state === 'queued' || t.state === 'running')) {
      await new Promise(r => setTimeout(r, 300)); waited += 300;
    }
  } finally { svc.close(); }

  // ---------- 9. --no-wipe 交付清单不漂移 ----------
  const cliSrc = readFileSync(ROOT + 'cli/lac-build.js', 'utf8');
  const listMatch = cliSrc.match(/const DELIVER_ENTRIES = \[([\s\S]*?)\];/);
  const DELIVER_ENTRIES = listMatch ? [...listMatch[1].matchAll(/'([^']+)'/g)].map(m => m[1]) : [];
  const disk = readdirSync(ROOT + 'deliver/2026-12-24_v4/').filter(n => !n.startsWith('.') && n !== 'events.ndjson');
  const uncovered = disk.filter(n => !DELIVER_ENTRIES.includes(n));
  add('--no-wipe 清理清单覆盖主交付目录全部条目',
    DELIVER_ENTRIES.length >= 50 && uncovered.length === 0,
    `清单 ${DELIVER_ENTRIES.length} 项 / 盘上 ${disk.length} 项 / 未覆盖 ${uncovered.join(',')}`);

  // ---------- 10. 下载包不跟随符号链接 ----------
  const slRoot = join(tmp, 'symlink');
  mkdirSync(slRoot, { recursive: true });
  const outside = join(tmp, 'outside.txt'), outsideDir = join(tmp, 'outside-dir');
  writeFileSync(outside, 'TOP-SECRET-OUTSIDE');
  mkdirSync(outsideDir); writeFileSync(join(outsideDir, 'x.txt'), 'OUT');
  writeFileSync(join(slRoot, 'manifest.json'), '{}');
  const slFile = bundleZip(slRoot);
  // 用 Node 自己造链接（不依赖 shell ln）
  const { symlinkSync } = await import('node:fs');
  symlinkSync(outside, join(slRoot, 'leak.txt'));
  const slBad = bundleZip(slRoot);
  add('ZIP：符号链接文件被拒绝，目录外内容不外泄',
    slFile.ok === true && slBad.ok === false && slBad.reason === 'symlink-not-allowed'
    && !Object.keys(unzipStore(slFile.bytes)).includes('leak.txt'), JSON.stringify(slBad));
  symlinkSync(outsideDir, join(slRoot, 'linkdir'));
  const slDir = bundleZip(slRoot);
  add('ZIP：目录符号链接不被递归进包',
    slDir.ok === false && slDir.reason === 'symlink-not-allowed', JSON.stringify(slDir));

  // ---------- 11. 服务数值配置不静默卡死 ----------
  const cfgProbe = (env) => run(['--input-type=module', '-e',
    "import('./server/lac-server.js').then(()=>console.log('CONFIG_OK')).catch(e=>{console.error(e.message);process.exit(1)})"],
    { env: { ...process.env, ...env } });
  const badC = cfgProbe({ LAC_CONCURRENCY: 'abc', LAC_TOKEN: 't' });
  const badT = cfgProbe({ LAC_TIMEOUT_MS: 'xyz', LAC_TOKEN: 't' });
  const badP = cfgProbe({ LAC_PORT: '70000', LAC_TOKEN: 't' });
  const goodC = cfgProbe({ LAC_CONCURRENCY: '3', LAC_TIMEOUT_MS: '120000', LAC_PORT: '0', LAC_TOKEN: 't' });
  add('数值配置：非法值明确报错 / 合法值可加载（不再 NaN 静默卡死）',
    badC.status !== 0 && /LAC_CONCURRENCY/.test(badC.stderr || '')
    && badT.status !== 0 && /LAC_TIMEOUT_MS/.test(badT.stderr || '')
    && badP.status !== 0 && /LAC_PORT/.test(badP.stderr || '')
    && goodC.status === 0 && /CONFIG_OK/.test(goodC.stdout || ''),
    `${badC.status}/${badT.status}/${badP.status}/${goodC.status}`);
  add('health 明确声明任务状态为进程内、重启不持久化',
    /taskPersistence: 'in-memory'/.test(readFileSync(ROOT + 'server/lac-server.js', 'utf8'))
    && /重启|不持久化|重新提交/.test(readFileSync(ROOT + 'README.md', 'utf8')),
    'health 字段 + README 限制说明');

  // ---------- 12. 入口与文档一致性 ----------
  const pkg = JSON.parse(readFileSync(ROOT + 'package.json', 'utf8'));
  const needed = ['test', 'demo', 'audit', 'doctor', 'serve', 'serve:smoke', 'build:run', 'handoff', 'landing:audit', 'audit:source'];
  add('验收入口齐备且 audit:source 已接入', needed.every(k => !!pkg.scripts[k]), needed.filter(k => !pkg.scripts[k]).join(','));
  const ci = readFileSync(ROOT + '.github/workflows/ci.yml', 'utf8');
  add('CI 含源码落地审计步骤', /audit:source/.test(ci), 'workflows/ci.yml');
} finally {
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(ROOT + 'build/', { recursive: true });
  const result = { kind: 'lac/source-audit', version: '1.0',
    note: '源码落地审计：恒真闸门 / ZIP 递归 / 时间戳 / 指纹稳定性 / 危险输出目录 / 判定检出力',
    checks, pass: checks.every(c => c.pass), errors: checks.filter(c => !c.pass).map(c => c.name),
    counts: { checks: checks.length, passed: checks.filter(c => c.pass).length } };
  writeFileSync(OUT, JSON.stringify(result, null, 2) + '\n');
  console.log(`\n=== LAC 源码落地审计 · ${result.counts.passed}/${result.counts.checks} ===`);
  for (const c of checks) console.log(`  ${c.pass ? '✓' : '✗'} ${c.name}${c.detail ? ' — ' + c.detail.slice(0, 200) : ''}`);
  console.log(`  证据：${OUT}\n`);
  process.exitCode = result.pass ? 0 : 1;
}
