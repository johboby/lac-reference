import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { tmpName } from '../../core/atomic.js';
import { fileURLToPath } from 'node:url';
import { sha256Hex } from '../../core/ir/index.js';

/**
 * 按交付实际字符集生成确定性字体子集（内容寻址缓存 + 优雅降级）。
 * - 缓存键 = charsetHash，天然幂等；原子 rename 覆盖，多进程并发安全。
 * - fontTools 不可用 → 返回 null，调用方回退构建期全量池并留痕，绝不伪造证据。
 */
const TOOL = fileURLToPath(new URL('../../tools/subset-font.py', import.meta.url));
const CWD = fileURLToPath(new URL('../../', import.meta.url));

export function fontToolsAvailable() {
  const r = spawnSync('python3', ['-c', 'import fontTools;from fontTools import subset'],
    { encoding: 'utf8', timeout: 20000 });
  return r.status === 0;
}

/** 规范化字符集：排序去重 + 空格（文本层必需）+ 可见字符 */
export function normalizeCharset(chars) {
  const set = new Set();
  for (const c of String(chars)) if (c.codePointAt(0) >= 32) set.add(c);
  set.add(' ');
  return [...set].sort().join('');
}

export function dynamicFontSubset(chars, opts = {}) {
  const available = opts.available ?? fontToolsAvailable();
  if (!available) return { ok: false, reason: 'fontTools-unavailable', mode: 'pool-fallback' };
  const charset = normalizeCharset(chars);
  const charsetHash = sha256Hex(Buffer.from(charset, 'utf8'));
  const dir = opts.cacheDir || fileURLToPath(new URL('../../cache/font-subsets/', import.meta.url));
  const stem = `font-${charsetHash.slice(0, 20)}`;
  const ttfPath = `${dir}${stem}.ttf`, metaPath = `${dir}${stem}.json`;

  // CAS 命中：校验内容哈希，避免读到半截/被污染文件
  if (existsSync(ttfPath) && existsSync(metaPath)) {
    try {
      const bytes = readFileSync(ttfPath), meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      if (meta.subsetSha256 === sha256Hex(bytes) && meta.charset === charset) {
        return { ok: true, bytes, meta, hash: meta.subsetSha256, charset, charsetHash,
          cacheHit: true, mode: 'dynamic', path: ttfPath };
      }
    } catch { /* 落到重新生成 */ }
  }

  mkdirSync(dir, { recursive: true });
  const charsFile = `${dir}${stem}.chars.json`;
  const tmpTtf = tmpName(ttfPath);
  writeFileSync(charsFile, JSON.stringify([...charset]));
  const r = spawnSync('python3', [TOOL, charsFile, tmpTtf],
    { encoding: 'utf8', cwd: CWD, timeout: 120000, maxBuffer: 8 * 1024 * 1024 });
  if (r.status !== 0 || !existsSync(tmpTtf)) {
    return { ok: false, reason: 'subset-failed', detail: (r.stderr || '').trim().slice(0, 300), mode: 'pool-fallback' };
  }
  let meta;
  try { meta = JSON.parse(r.stdout.trim()); }
  catch { return { ok: false, reason: 'bad-meta', mode: 'pool-fallback' }; }
  const bytes = readFileSync(tmpTtf);
  if (meta.subsetSha256 !== sha256Hex(bytes)) return { ok: false, reason: 'hash-mismatch', mode: 'pool-fallback' };
  // 原子落盘：同 key 多进程并发写同内容，rename 覆盖是原子的
  const tmpMeta = tmpName(metaPath);
  writeFileSync(tmpMeta, JSON.stringify(meta, null, 2) + '\n');
  renameSync(tmpMeta, metaPath);
  renameSync(tmpTtf, ttfPath);
  return { ok: true, bytes, meta, hash: meta.subsetSha256, charset, charsetHash,
    cacheHit: false, mode: 'dynamic', path: ttfPath };
}

/** 从 IR 收集所有文本节点字符（含批注不计入，注释不渲染） */
export function collectTextChars(ir) {
  let s = '';
  for (const n of Object.values(ir.nodes || {})) {
    if (n.type === 'text' && n.visible !== false) s += String(n.content ?? '');
  }
  return s;
}
