/** Node 包装：node --check 编译 Figma 插件桥 + 节点树数值复验，返回结构化观测证据 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./figma_smoke.py', import.meta.url));

export function figmaSmoke(deliverDir) {
  const r = spawnSync('python3', [SCRIPT, deliverDir], { encoding: 'utf8', timeout: 150000 });
  try {
    const out = JSON.parse((r.stdout || '').trim().split('\n').filter(Boolean).pop() || '{}');
    if (out.kind !== 'lac/figma-smoke') throw new Error('unexpected output');
    return out;
  } catch (e) {
    return { kind: 'lac/figma-smoke', pass: false, checks: [], skipped: true,
      errors: ['probe failed: ' + e.message, (r.stderr || '').trim().slice(0, 200)],
      note: 'node / python3 不可用或交付物缺失时明确 skipped，不冒称通过' };
  }
}
