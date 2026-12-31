/**
 * 落地体检：npm run doctor [--json] [交付目录]
 *
 * 回答三个部署者真正关心的问题：
 *   1. 这台机器能不能跑核心链路？
 *   2. 25 个目标里哪些会降级、缺什么、怎么装？
 *   3. 引擎指纹 / 依赖锁 / 构建期资产是否与交付包一致（跨环境复现前提）？
 *
 * 只读、不改写任何文件；可用 --json 直接喂给 CI 或部署脚本。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ENGINE_VERSION, runtimeProbe, dependencyLock } from '../core/version.js';

const U = (p) => new URL('../' + p, import.meta.url);
const ROOT = fileURLToPath(U('./'));
const asJson = process.argv.includes('--json');
const simArg = process.argv.find(a => a.startsWith('--simulate='));
const argDir = process.argv.slice(2).find(a => !a.startsWith('--'));
const deliver = argDir || fileURLToPath(U('deliver/2026-12-24_v4/'));

const ASSETS = [
  ['core/render/glyphs.json', '1618 字形点阵 atlas（中文 PDF / Lottie 字模）', 'npm run assets:glyphs'],
  ['core/render/font-subset.ttf', '确定性 CID 字体池', 'npm run assets:font'],
  ['core/render/font-subset.json', '字体池元数据', 'npm run assets:font'],
  ['package-lock.json', '依赖锁（引擎指纹输入）', 'npm install'],
  ['schema/ir.schema.json', 'IR schema', '随源码交付'],
  ['schema/op.schema.json', 'op schema', '随源码交付'],
  ['schema/token.schema.json', 'token schema', '随源码交付'],
];

/** 目标 → 依赖的可实证能力。core=true 表示不需要任何外部工具即可产出。 */
const TARGETS = [
  { name: 'psd', core: false, needs: ['ag-psd'], hint: 'npm ci', claim: 'PSD 双向 / 反编译' },
  { name: 'pdf', core: true }, { name: 'svg', core: true }, { name: 'png', core: true },
  { name: 'css', core: true }, { name: 'tokens', core: true },
  { name: 'webp', core: false, needs: ['sharp'], hint: 'npm ci', claim: 'WebP 编码' },
  { name: 'sequence', core: true },
  { name: 'pptx', core: true, verify: ['pptx'], claim: 'OOXML 写出（python-pptx 仅用于实证）' },
  { name: 'lottie', core: true, smoke: ['lottie-web', 'playwright'], hint: 'npm ci + pip install playwright', claim: 'Lottie JSON + 真实播放冒烟' },
  { name: 'ui', core: true, smoke: ['playwright'], hint: 'pip install playwright && playwright install chromium', claim: '决策面 HTML + 真实 Chromium 冒烟' },
  { name: 'tiff', core: false, needs: ['sharp'], hint: 'npm ci' },
  { name: 'avif', core: false, needs: ['sharp'], hint: 'npm ci' },
  { name: 'ico', core: true },
  { name: 'print', core: false, needs: ['ghostscript'], hint: 'apt install ghostscript', claim: 'CMYK linter + gs -dPDFX 校验' },
  { name: 'validate', core: false, needs: ['pptx', 'fitz', 'skimage'], hint: 'pip install python-pptx PyMuPDF scikit-image', claim: '外部工具链独立复验' },
  { name: 'generator-cas', core: true },
  { name: 'pdfx4', core: true, degrade: ['fontTools'], hint: 'pip install fonttools（缺失时降级到 CID 字体池）', claim: '结构候选 + 动态字体子集' },
  { name: 'pdfx1a', core: true, degrade: ['fontTools'], hint: 'pip install fonttools（缺失时降级到 CID 字体池）', claim: '结构候选 + 动态字体子集' },
  { name: 'sketch', core: true }, { name: 'bridge', core: true },
  { name: 'exr', core: true, smoke: ['cv2', 'imagemagick'], hint: 'apt install imagemagick / pip install opencv-python-headless', claim: 'OpenEXR 写出 + 真实解码实证' },
  { name: 'figma', core: true },
  { name: 'semantics', core: true }, { name: 'compliance', core: true },
];

function nodeModules() {
  const out = {};
  for (const m of ['ag-psd', 'sharp', 'lottie-web']) {
    try { out[m] = JSON.parse(readFileSync(ROOT + 'node_modules/' + m + '/package.json', 'utf8')).version || 'installed'; }
    catch { out[m] = null; }
  }
  return out;
}
export function doctorReport(dir = deliver, opts = {}) {
  const rp = runtimeProbe(true);
  const mods = nodeModules();
  // runtimeProbe 用 "m=missing" 字符串表示缺失，不能拿字符串当"已安装"
  const avail = (v) => (v && v !== 'missing' ? v : null);
  const modAvail = { 'ag-psd': mods['ag-psd'], sharp: mods.sharp, 'lottie-web': mods['lottie-web'],
    ...Object.fromEntries(Object.entries(rp.modules).map(([k, v]) => [k, avail(v)])),
    cv2: null, imagemagick: null };
  // cv2 / ImageMagick 不在 runtimeProbe 的模块清单里，单独轻量探测
  try {
    const r = spawnSync('python3', ['-c', 'import cv2; print(cv2.__version__)'], { encoding: 'utf8', timeout: 8000 });
    if (r.status === 0) modAvail.cv2 = (r.stdout || '').trim().slice(0, 40) || 'installed';
  } catch { /* 明确留 null */ }
  try {
    const r = spawnSync('identify', ['-list', 'format'], { encoding: 'utf8', timeout: 8000 });
    if (r.status === 0 && /EXR/.test(r.stdout || '')) modAvail.imagemagick = 'OpenEXR delegate';
  } catch { /* 明确留 null */ }
  modAvail.ghostscript = avail(rp.binaries.ghostscript);
  modAvail.playwright = avail(rp.modules.playwright);
  // --simulate=bare：模拟一台只跑了 npm ci、没有任何 python/外部工具的机器。
  // 用来实证"最小可运行环境"下的降级矩阵，而不是只在本机全装齐时看着全绿。
  if (opts.simulate === 'bare') for (const k of Object.keys(modAvail))
    if (!['ag-psd', 'sharp', 'lottie-web'].includes(k)) modAvail[k] = null;

  const assets = ASSETS.map(([path, purpose, repair]) => ({ path, purpose, repair,
    exists: existsSync(ROOT + path), bytes: existsSync(ROOT + path) ? statSync(ROOT + path).size : 0 }));

  const capabilities = TARGETS.map(t => {
    const missing = (t.needs || []).filter(n => !modAvail[n]);
    const smokeMissing = (t.smoke || []).filter(n => !modAvail[n]);
    const degraded = (t.degrade || []).filter(n => !modAvail[n]);
    const status = missing.length ? 'requires-external' : 'ready';
    return { target: t.name, status, core: !!t.core, claim: t.claim || null,
      missing, smokeMissing, degraded,
      hint: missing.length || smokeMissing.length || degraded.length ? t.hint || null : null,
      note: smokeMissing.length ? '目标可产出，真实工具链实证降级为 skipped（不冒称通过）' : null };
  });
  const checks = [];
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  checks.push({ gate: 'doctor-node-version', pass: nodeMajor >= 20, detail: `node ${process.version}` });
  checks.push({ gate: 'doctor-core-assets', pass: ASSETS.filter(a => a[1].includes('atlas') || a[1].includes('字体池') || a[0].endsWith('schema.json') || a[0] === 'package-lock.json')
    .every(a => existsSync(ROOT + a[0])), missing: assets.filter(a => !a.exists).map(a => a.path) });
  checks.push({ gate: 'doctor-runtime-deps', pass: !!mods['ag-psd'] && !!mods.sharp,
    detail: `ag-psd=${mods['ag-psd'] || 'missing'} sharp=${mods.sharp || 'missing'}`, hint: 'npm ci' });
  checks.push({ gate: 'doctor-engine-fingerprint-stable', pass: ENGINE_VERSION.startsWith('lac-engine/')
    && dependencyLock().engineVersion === ENGINE_VERSION, detail: ENGINE_VERSION });
  const d = dir.endsWith('/') ? dir : dir + '/';
  const manifestPath = d + 'manifest.json';
  let delivery = { exists: false, engineMatches: null, targets: 0 };
  if (existsSync(manifestPath)) {
    try {
      const m = JSON.parse(readFileSync(manifestPath, 'utf8'));
      delivery = { exists: true, engineMatches: m.engineVersion === ENGINE_VERSION,
        targets: (m.targets || []).length, evidenceFiles: existsSync(d + 'evidence-ledger.json') };
      checks.push({ gate: 'doctor-delivery-fingerprint-matches', pass: delivery.engineMatches,
        detail: `交付包 ${delivery.targets} 目标 / 源码 ${ENGINE_VERSION.slice(0, 22)}`,
        hint: delivery.engineMatches ? null : '源码已变更，需 npm run demo 重新导出交付包' });
      checks.push({ gate: 'doctor-delivery-evidence-present', pass: !!delivery.evidenceFiles,
        hint: 'npm run audit' });
    } catch (e) { checks.push({ gate: 'doctor-delivery-fingerprint-matches', pass: false, detail: String(e).slice(0, 120) }); }
  }
  return { kind: 'lac/doctor', version: '1.0',
    note: '只读体检：核心链路可用性 / 25 目标降级矩阵 / 跨环境复现前提；不改写任何文件',
    environment: { node: process.version, platform: process.platform, arch: process.arch,
      engineVersion: ENGINE_VERSION, packageVersion: dependencyLock().packageVersion, root: ROOT,
      simulation: opts.simulate || null },
    // 核心链路 = 不声明任何外部工具依赖的目标；裸机缺失 python/gs 不应影响它们
    coreRunnable: capabilities.filter(c => c.core).every(c => c.status === 'ready'),
    externalMissing: capabilities.filter(c => c.missing.length).map(c => c.target),
    modules: modAvail, binaries: rp.binaries, assets, capabilities, delivery, checks,
    counts: { ready: capabilities.filter(c => c.status === 'ready').length,
      requiresExternal: capabilities.filter(c => c.status === 'requires-external').length,
      withSmokeDegraded: capabilities.filter(c => c.smokeMissing.length).length,
      withGracefulDegrade: capabilities.filter(c => c.degraded.length).length },
    pass: checks.every(c => c.pass) };
}

// 仅作为 CLI 直接执行时打印/设退出码；被 verify.js import 时不产生任何副作用
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
const r = doctorReport(deliver, { simulate: simArg ? simArg.split('=')[1] : null });
if (!isMain) { /* 供测试与部署脚本以函数形式调用 */ }
else if (asJson) {
  console.log(JSON.stringify(r, null, 2));
} else {
  console.log(`\n=== LAC 落地体检 · ${r.pass ? '核心链路可用' : '存在阻断项'} ===`);
  console.log(`  node ${r.environment.node} · ${r.environment.platform}/${r.environment.arch} · ${r.environment.engineVersion}`);
  for (const c of r.checks) console.log(`  ${c.pass ? '✓' : '✗'} ${c.gate}${c.detail ? ' — ' + c.detail : ''}`+ (!c.pass && c.hint ? `  → ${c.hint}` : ''));
  console.log(`\n  目标能力：${r.counts.ready} ready / ${r.counts.requiresExternal} 需外部工具 / `
    + `${r.counts.withSmokeDegraded} 实证降级 / ${r.counts.withGracefulDegrade} 优雅降级`);
  if (simArg) console.log(`  （--simulate=${simArg.split('=')[1]}：模拟最小可运行环境）`);
  const needs = r.capabilities.filter(c => c.missing.length || c.smokeMissing.length || c.degraded.length);
  if (needs.length) {
    console.log('\n  降级明细（目标可产出，实证/精度按实标注）：');
    for (const c of needs) console.log(`    - ${c.target}: ${[...c.missing, ...c.smokeMissing, ...c.degraded].join(', ')}`
      + (!c.pass && c.hint ? `  → ${c.hint}` : ''));
  }
  console.log('\n  常用命令：npm ci → npm run doctor → npm test → npm run demo → npm run audit\n');
}
if (isMain) process.exitCode = r.pass ? 0 : 1;
