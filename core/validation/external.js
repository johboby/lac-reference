import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../../tools/external_validate.py', import.meta.url));

/** 用 python-pptx / PyMuPDF / skimage / Pillow 独立复验交付物，13 项结构/数值检查 */
export function externalValidation(opts) {
  const r = spawnSync('python3', [SCRIPT, JSON.stringify(opts)],
    { encoding: 'utf8', timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout?.trim()) {
    return { status: 'failed', pass: false, checks: [], agreement: { pass: false },
      pdfx: { status: 'not-verified' }, styleDictionary: { status: 'unavailable', pass: false },
      availability: { python: null, modules: {}, binaries: {} },
      error: (r.stderr || 'external validator produced no output').slice(0, 500) };
  }
  try { return JSON.parse(r.stdout.trim()); } catch (e) {
    return { status: 'failed', pass: false, checks: [], agreement: { pass: false },
      pdfx: { status: 'not-verified' }, styleDictionary: { status: 'unavailable', pass: false },
      availability: { python: null, modules: {}, binaries: {} }, error: e.message };
  }
}
