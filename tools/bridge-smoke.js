/** Node 包装：zipfile / ElementTree / node --check 真实打开桥接交付物，返回结构化观测证据 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./bridge_smoke.py', import.meta.url));

export function bridgeSmoke(deliverDir) {
  const r = spawnSync('python3', [SCRIPT, deliverDir], { encoding: 'utf8', timeout: 150000 });
  try {
    const out = JSON.parse((r.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}');
    if (out.kind !== 'lac/bridge-smoke') throw new Error('unexpected output');
    return out;
  } catch (e) {
    return { kind: 'lac/bridge-smoke', pass: false, checks: [], skipped: true,
      errors: ['probe failed: ' + e.message, (r.stderr || '').trim().slice(0, 200)],
      note: 'python3 / node 不可用或交付物缺失时明确 skipped，不冒称通过' };
  }
}
