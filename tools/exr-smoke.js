/** Node 包装：OpenCV(OpenEXR) + ImageMagick 真实解码 EXR，返回结构化观测证据 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./exr_smoke.py', import.meta.url));

export function exrSmoke(deliverDir) {
  const r = spawnSync('python3', [SCRIPT, deliverDir], { encoding: 'utf8', timeout: 150000 });
  try {
    const out = JSON.parse((r.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}');
    if (out.kind !== 'lac/exr-smoke') throw new Error('unexpected output');
    return out;
  } catch (e) {
    return { kind: 'lac/exr-smoke', pass: false, checks: [], skipped: true,
      errors: ['probe failed: ' + e.message, (r.stderr || '').trim().slice(0, 200)],
      note: 'OpenCV / ImageMagick 不可用时明确 skipped，不冒称通过' };
  }
}
