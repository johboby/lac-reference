import { readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const sha = (s) => createHash('sha256').update(s).digest('hex');

/**
 * 源码指纹：随包交付的 .js/.py 字节哈希；代码一改缓存自动失效。
 * 只吃源码目录，不吃运行时产物：隐藏目录（.work / .cache / .inputs）、
 * build / deliver / cache / node_modules 一律排除，否则服务跑过一次指纹就变，
 * 「跨环境字节级复现」会被工作目录状态破坏。
 */
function sourceFingerprint() {
  const files = [];
  const IGNORE = new Set(['node_modules', 'deliver', 'cache', 'build', '.work']);
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.')) continue;
      const p = dir + name;
      const st = statSync(p);
      if (st.isDirectory()) { if (!IGNORE.has(name)) walk(p + '/'); }
      else if (name.endsWith('.js') || name.endsWith('.py')) files.push([p.slice(ROOT.length), sha(readFileSync(p))]);
    }
  };
  for (const d of ['core/', 'adapters/', 'orchestrate/', 'gates/', 'cli/', 'tools/', 'server/', 'scripts/'])
    walk(ROOT + d);
  return sha(files.map(([p, h]) => p + ':' + h).join('\n'));
}
const assetHash = (rel) => { try { return sha(readFileSync(ROOT + rel)); } catch { return 'missing'; } };

/**
 * 依赖锁的精确版本取自随源码一起交付的 package-lock.json，而不是手抄常量。
 * lock 是确定性输入（同一份源码同一份 lock），因此可安全进入 ENGINE_VERSION；
 * 「本机实际装了什么」属于观测，交给 runtimeProbe()，绝不进 cache_key。
 */
function lockedVersions() {
  let lock = {};
  try { lock = JSON.parse(readFileSync(ROOT + 'package-lock.json', 'utf8')); } catch { /* 缺失时退化为 unknown */ }
  const v = (name) => lock.packages?.['node_modules/' + name]?.version || 'not-in-lock';
  // 键排序规范化：npm install 可能重写 lock 里声明对象的键顺序，
  // 直接 JSON.stringify 原对象会让"同一份依赖、不同写法"产出不同引擎指纹。
  // 用 code point 比较而非 localeCompare：后者跟随 LC_ALL/ICU locale，
  // 实测 sv_SE 与 en_US 对非 ASCII 键的排序不同，会破坏跨环境确定性。
  const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const sorted = (o) => Object.fromEntries(Object.entries(o || {}).sort(([a], [b]) => cmp(a, b)));
  return {
    agPsd: v('ag-psd'), sharp: v('sharp'),
    declared: sorted(lock.packages?.['']?.dependencies),
    optionalDeclared: sorted(lock.packages?.['']?.optionalDependencies),
    lockfileVersion: lock.lockfileVersion ?? null,
    packageVersion: lock.version || null,
  };
}
const LOCKED = lockedVersions();

/** 确定性引擎指纹：只吃随包交付的源码/资源/lock 内容，不吃本机运行时状态 */
export const ENGINE_VERSION = 'lac-engine/1.13.0+' + sha([
  sourceFingerprint(),
  assetHash('core/render/glyphs.json'),
  assetHash('core/render/font-subset.json'),
  assetHash('core/render/font-subset.ttf'),
  `ag-psd@${LOCKED.agPsd}`, `sharp@${LOCKED.sharp}`,
  JSON.stringify(LOCKED.declared), JSON.stringify(LOCKED.optionalDeclared),
].join('|')).slice(0, 24);

/** manifest 的依赖锁：外部工具与构建期资源全部可枚举，便于复现与失效判定 */
export function dependencyLock() {
  return {
    node: process.version,
    agPsd: LOCKED.agPsd, sharp: LOCKED.sharp,
    packageVersion: LOCKED.packageVersion, lockfileVersion: LOCKED.lockfileVersion,
    declared: LOCKED.declared, optionalDeclared: LOCKED.optionalDeclared,
    // 构建期资源（随包确定性资产）
    fontFamily: 'AlibabaPuHuiTi-2-55-Regular (deterministic CJK TrueType)',
    glyphAtlasHash: assetHash('core/render/glyphs.json'),
    fontSubsetHash: assetHash('core/render/font-subset.ttf'),
    subsetMetaHash: assetHash('core/render/font-subset.json'),
    toolsFingerprint: sha(['tools/lac_font.py', 'tools/subset-font.py', 'tools/build-glyphs.py',
      'tools/build-font-subset.py', 'tools/external_validate.py',
      'tools/browser_smoke.py', 'tools/lottie_smoke.py', 'tools/rip_smoke.py', 'tools/office_smoke.py', 'tools/bridge_smoke.py', 'tools/icc_smoke.py', 'tools/exr_smoke.py', 'tools/figma_smoke.py',
      'tools/ui-smoke.js', 'tools/browser-smoke.js', 'tools/lottie-smoke.js', 'tools/rip-smoke.js', 'tools/office-smoke.js', 'tools/bridge-smoke.js',
      'tools/icc-smoke.js', 'tools/exr-smoke.js', 'tools/figma-smoke.js',
      'tools/fuzz-compile.js', 'tools/fuzz-model.js', 'tools/fuzz-parallel.js']
      .map(f => f + ':' + assetHash(f)).join('|')),
    sourceFingerprint: sourceFingerprint(),
    engineVersion: ENGINE_VERSION,
    note: '精确版本来自 package-lock.json；本机工具可用性另记于观测留痕，不进入 cache_key',
  };
}

const probe = (cmd, args, timeout = 8000) => {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout });
    return r.status === 0 ? (r.stdout || '').trim().slice(0, 120) || null : null;
  } catch { return null; }
};

let probeCache = null;
/**
 * 运行时探测：真实记录本机能用什么，属于**观测留痕**而非引擎指纹。
 * 只写进 observations.json；同样的源码在不同机器上 ENGINE_VERSION 不变，
 * 否则跨环境字节级复现会被工具链安装状态破坏。
 * 同一进程内环境不会变，故 memo 复用，避免每次导出都 spawn 一整轮外部命令。
 */
export function runtimeProbe(force = false) {
  if (probeCache && !force) return probeCache;
  const py = probe('python3', ['-c', `import importlib
for m in ['fontTools','pptx','fitz','skimage','PIL','playwright']:
    try:
        x=importlib.import_module(m); print(m+'='+str(getattr(x,'__version__','installed')))
    except Exception: print(m+'=missing')`], 12000);
  const modules = {};
  for (const line of (py || '').split('\n')) {
    const [k, ...rest] = line.trim().split('=');
    if (k) modules[k] = rest.join('=') || null;
  }
  const binaries = {};
  for (const [name, cmd, args] of [
    ['ghostscript', 'gs', ['--version']], ['verapdf', 'which', ['verapdf']],
    ['chromium', 'chromium', ['--version']], ['python3', 'python3', ['--version']],
  ]) binaries[name] = probe(cmd, args);
  probeCache = { kind: 'lac/runtime-probe', modules, binaries,
    note: '本机工具链可用性观测；不进入 engineVersion / cache_key，跨环境复现不受影响' };
  return probeCache;
}
export default ENGINE_VERSION;
