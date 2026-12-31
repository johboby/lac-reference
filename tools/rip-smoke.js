/** Node 包装：ghostscript 真实 RIP + 像素比对，返回结构化观测证据 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./rip_smoke.py', import.meta.url));

export function ripSmoke(pdfPath, flatPath) {
  const r = spawnSync('python3', [SCRIPT, pdfPath, flatPath], { encoding: 'utf8', timeout: 150000 });
  try {
    const out = JSON.parse((r.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}');
    if (out.kind !== 'lac/rip-smoke') throw new Error('unexpected output');
    return out;
  } catch (e) {
    return { kind: 'lac/rip-smoke', pass: false, checks: [], skipped: true,
      errors: ['probe failed: ' + e.message, (r.stderr || '').trim().slice(0, 200)],
      note: 'ghostscript / numpy / skimage 不可用时明确 skipped，不冒称通过' };
  }
}
