/** Node 包装：调用 playwright 真实浏览器冒烟，返回结构化观测证据 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./browser_smoke.py', import.meta.url));

export function browserSmoke(htmlPath) {
  const r = spawnSync('python3', [SCRIPT, htmlPath], { encoding: 'utf8', timeout: 90000 });
  try {
    const out = JSON.parse((r.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}');
    if (out.kind !== 'lac/browser-smoke') throw new Error('unexpected output');
    return out;
  } catch (e) {
    return { kind: 'lac/browser-smoke', pass: false, checks: [], skipped: true,
      errors: ['probe failed: ' + e.message, (r.stderr || '').trim().slice(0, 200)],
      note: 'playwright / chromium 不可用时明确 skipped，不冒称通过' };
  }
}
