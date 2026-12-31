/** Node 包装：LibreOffice Impress 真实打开 PPTX，返回结构化观测证据 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./office_smoke.py', import.meta.url));

export function officeSmoke(pptxPath) {
  const r = spawnSync('python3', [SCRIPT, pptxPath], { encoding: 'utf8', timeout: 240000 });
  try {
    const out = JSON.parse((r.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}');
    if (out.kind !== 'lac/office-smoke') throw new Error('unexpected output');
    return out;
  } catch (e) {
    return { kind: 'lac/office-smoke', pass: false, checks: [], skipped: true,
      errors: ['probe failed: ' + e.message, (r.stderr || '').trim().slice(0, 200)],
      note: 'LibreOffice / pymupdf 不可用时明确 skipped，不冒称通过' };
  }
}
