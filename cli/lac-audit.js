/**
 * 独立证据复核入口：npm run audit [交付目录]
 * 从盘上交付文件重新聚合证据总账，与合规表逐条对账、复算声明哈希，
 * 再把结果写成 evidence-ledger.json（确定性重算产物，不改写任何交付字节）。
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { evidenceLedger } from '../core/evidence/ledger.js';
import { specCoverage, fuzzSpecCoverage } from '../core/spec/coverage.js';

const U = (p) => new URL('../' + p, import.meta.url);
const OUT = process.argv[2] || fileURLToPath(U('deliver/2026-12-24_v4/'));

if (!existsSync(OUT)) {
  console.error('交付目录不存在：' + OUT);
  process.exit(1);
}
const dir = OUT.endsWith('/') ? OUT : OUT + '/';
// 部分交付包（--targets 子集）：按 manifest.targets 自动识别范围，
// 用同一套闸门复核，不因目标少就判红，也不把部分包包装成全包合规。
const manifest = JSON.parse(readFileSync(dir + 'manifest.json', 'utf8'));
const scope = manifest.targets || [];
const partial = scope.length < 20;
const ledger = evidenceLedger(dir, { partial, scope });
// 独立重算规格覆盖矩阵：引用存在性、目标复现分类、变异零漏检，与 demo 通道互为旁证
const ROOT = fileURLToPath(U('./'));
const ctx = { manifest, report: JSON.parse(readFileSync(dir + 'report.json', 'utf8')),
  outDir: dir, root: ROOT, partial, scope };
const cov = specCoverage(ctx);
const covFuzz = fuzzSpecCoverage(ctx, partial ? 24 : 48);
const okCount = ledger.checks.filter(c => c.pass).length;
console.log(`\n=== LAC 交付证据复核 · ${ledger.counts.files} 份盘上证据${partial ? `（部分包，${scope.length} 目标）` : ''} ===`);
for (const c of ledger.checks)
  console.log(`  ${c.pass ? '✓' : '✗'} ${c.gate}${c.pass ? '' : ' — ' + JSON.stringify(c).slice(0, 220)}`);
console.log(`\n${okCount}/${ledger.checks.length} 项通过 · 合规表 verified=${ledger.counts.verified} `
  + `structural=${ledger.counts.structural} not-claimed=${ledger.counts.notClaimed} `
  + `· 哈希复算 ${ledger.counts.hashPairs} 对`);
console.log(`  规格覆盖矩阵复核：${cov.pass ? '通过' : '未通过'} · ${cov.checks.filter(c => c.pass).length}/${cov.checks.length} 闸门 · `
  + `${cov.counts.sections} 章节 / ${cov.counts.targets} 目标 · `
  + `变异 ${covFuzz.detected}/${covFuzz.cases} 检出、基线${covFuzz.baseline ? '通过' : '失败'}`);
if (existsSync(dir + 'spec-coverage.json')) {
  const deliver = JSON.parse(readFileSync(dir + 'spec-coverage.json', 'utf8'));
  // 交付的是 canonicalize 后的 body，没有顶层 pass 字段；用 checks 自身判定，不假设结构
  const agree = deliver.checks.every(c => c.pass) === cov.pass && deliver.checks.length === cov.checks.length
    && deliver.counts.sections === cov.counts.sections && deliver.counts.targets === cov.counts.targets;
  console.log(`  与交付 spec-coverage.json 结论：${agree ? '一致' : '不一致'}`);
  if (!agree) process.exitCode = 1;
}
// 与交付目录里已有的总账比对（若存在）：同一批交付字节必须得出同一份总账
const existing = dir + 'evidence-ledger.json';
if (existsSync(existing)) {
  const prior = readFileSync(existing, 'utf8');
  const same = prior === ledger.bytes.toString('utf8');
  console.log(`  交付总账复核：${same ? '字节一致' : '不一致（判定规则或交付字节已变更，重跑 npm run demo && npm run audit）'}`);
  if (!same) process.exitCode = 1;
}
writeFileSync(existing, ledger.bytes);
console.log(`  已写出 evidence-ledger.json（hash=${ledger.hash.slice(0, 12)}）\n`);
if (!ledger.pass || !cov.pass || !covFuzz.baseline || covFuzz.detected !== covFuzz.cases) process.exit(1);
