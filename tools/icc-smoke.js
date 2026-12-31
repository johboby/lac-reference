/** Node 包装：交付包 CMYK ICC 的 lcms + ghostscript 真实色彩管理实证 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./icc_smoke.py', import.meta.url));

export function iccSmoke(pdfPath) {
  const r = spawnSync('python3', [SCRIPT, pdfPath], { encoding: 'utf8', timeout: 150000 });
  try {
    const out = JSON.parse((r.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}');
    if (out.kind !== 'lac/icc-smoke') throw new Error('unexpected output');
    return out;
  } catch (e) {
    return { kind: 'lac/icc-smoke', pass: false, checks: [], skipped: true,
      errors: ['probe failed: ' + e.message, (r.stderr || '').trim().slice(0, 200)],
      note: 'lcms / ghostscript / PyMuPDF 不可用时明确 skipped，不冒称通过' };
  }
}
