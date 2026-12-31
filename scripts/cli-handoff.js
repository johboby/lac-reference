/**
 * npm run handoff —— PSD 交接契约 + 语义差异审计
 *
 * 从交付包真实产物读 poster.psd / decompile.json / poster.ir 分片，重建本地语义源，
 * 验证 XMP 语义契约、逐路径处置、顺序/类型一致性与「不静默重建」约束；
 * 另对 demo IR 与 quickstart IR 做结构化 diff，并跑变异测试。
 * 只读交付包，产出 build/handoff/ 下的独立证据，不改写任何确定性交付字节。
 */
import { readFileSync, readdirSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import { ENGINE_VERSION } from '../core/version.js';
import { irHash } from '../core/ir/index.js';
import { semanticHandoff, semanticDiff, fuzzHandoff } from '../core/semantics/handoff.js';
import { decompile } from '../adapters/psd/index.js';

const ROOT = new URL('../', import.meta.url).pathname;
const D = ROOT + 'deliver/2026-12-24_v4/';
const OUT = ROOT + 'build/handoff/';
mkdirSync(OUT, { recursive: true });
const R = (f) => JSON.parse(readFileSync(D + f, 'utf8'));

/** 从 poster.ir 分片重建完整 IR */
function loadShardedIR(dir) {
  const head = R(dir + 'graph.json');
  const order = R(dir + 'order.json');
  const locks = R(dir + 'locks.json');
  const annotations = R(dir + 'annotations.json');
  const nodes = {};
  for (const f of readdirSync(D + dir)) {
    if (!/^n_\w+\.json$/.test(f)) continue;
    const n = R(dir + f);
    nodes[n.id] = n;
  }
  return { ...head, nodes, order, locks, annotations };
}

const ir = loadShardedIR('poster.ir/');
const psdBytes = readFileSync(D + 'poster.psd');
// 直接从真实 PSD 重新反编译，不复用交付包里现成的 decompile.json
const report = decompile(psdBytes);
const base = { report, ir, engineVersion: ENGINE_VERSION };
const handoff = semanticHandoff(base);
const quick = JSON.parse(readFileSync(ROOT + 'examples/quickstart/project.ir.json', 'utf8'));
const diff = semanticDiff(ir, quick);
const selfDiff = semanticDiff(ir, ir);
const fuzz = fuzzHandoff(base, 60);

writeFileSync(OUT + 'psd-handoff.json', JSON.stringify(handoff, null, 2) + '\n');
writeFileSync(OUT + 'semantic-diff.json', JSON.stringify(diff, null, 2) + '\n');
writeFileSync(OUT + 'handoff-fuzz.json', JSON.stringify({ kind: 'lac/handoff-fuzz', ...fuzz }, null, 2) + '\n');
writeFileSync(OUT + 'summary.json', JSON.stringify({
  kind: 'lac/handoff-summary', engineVersion: ENGINE_VERSION,
  psdBytes: statSync(D + 'poster.psd').size, localIrHash: irHash(ir), xmpIrHash: report.meta?.irHash || null,
  handoff: handoff.pass, handoffChecks: handoff.counts, diff: diff.counts,
  selfDiffIdentical: selfDiff.identical, fuzz: { cases: fuzz.cases, missed: fuzz.missed,
    falsePositive: fuzz.falsePositive, pass: fuzz.pass },
}, null, 2) + '\n');

const checks = [
  ['交接契约 9 道闸门', handoff.pass, handoff.counts],
  ['XMP irHash 与本地语义源一致', handoff.contract.irHashMatch, handoff.contract],
  ['路径覆盖率 1.0', handoff.paths.coverage === 1, handoff.paths.coverage],
  ['不声称从 PSD 重建 IR', handoff.recompile.fromPsd === false, handoff.recompile],
  ['可复用本地语义源再编译', handoff.recompile.viaLocalSource === true, handoff.recompile.viaLocalSource],
  ['两份 IR 差异可检出', !diff.identical && diff.counts.added > 0 && diff.counts.removed > 0, diff.counts],
  ['自身 diff 无差异', selfDiff.identical, selfDiff.identical],
  ['变异 60 组零漏检 / 基线零误伤', fuzz.pass, { missed: fuzz.missed, falsePositive: fuzz.falsePositive }],
];
console.log(`\n=== LAC PSD 交接审计 · ${checks.filter(c => c[1]).length}/${checks.length} ===`);
for (const [n, ok, d] of checks) if (!ok) console.log('  ✗', n, JSON.stringify(d).slice(0, 220));
console.log(`  PSD ${(statSync(D + 'poster.psd').size / 1024).toFixed(1)} KiB · 语义路径 ${handoff.counts.paths}`
  + ` · direct ${handoff.counts.direct} / baked ${handoff.counts.baked} · 丢失项 ${handoff.counts.lostItems}`);
console.log(`  diff: +${diff.counts.added} / -${diff.counts.removed} / ~${diff.counts.changed}`
  + ` · 变异 ${fuzz.cases} 组零漏检`);
console.log(`  证据：${OUT}\n`);
process.exitCode = checks.every(c => c[1]) ? 0 : 1;
