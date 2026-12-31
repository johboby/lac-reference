import { mkdirSync, writeFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * 原子写的确定性临时名：pid + 进程内单调递增计数器。
 * 此前四处用 Math.random() 拼临时名——虽不进交付字节，但让"核心零随机源"的声称不干净，
 * 且并发碰撞理论上是概率事件。序号在同一进程内唯一，rename 覆盖本身是原子的。
 */
let seq = 0;
export const tmpName = (p) => `${p}.tmp-${process.pid}-${++seq}`;

/** mkdir -p + 临时文件 + rename 覆盖；读者不会读到半截文件 */
export function atomicWrite(p, bytes) {
  mkdirSync(dirname(p), { recursive: true });
  const t = tmpName(p);
  writeFileSync(t, bytes);
  renameSync(t, p);
  return p;
}
