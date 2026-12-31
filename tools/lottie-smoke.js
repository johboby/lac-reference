/** Node 包装：调用 lottie-web + Chromium 真实播放冒烟，返回结构化观测证据 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./lottie_smoke.py', import.meta.url));

export function lottieSmoke(animationPath) {
  const r = spawnSync('python3', [SCRIPT, animationPath], { encoding: 'utf8', timeout: 90000 });
  try {
    const out = JSON.parse((r.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}');
    if (out.kind !== 'lac/lottie-smoke') throw new Error('unexpected output');
    return out;
  } catch (e) {
    return { kind: 'lac/lottie-smoke', pass: false, checks: [], skipped: true,
      errors: ['probe failed: ' + e.message, (r.stderr || '').trim().slice(0, 200)],
      note: 'playwright / chromium / lottie-web 不可用时明确 skipped，不冒称通过' };
  }
}
