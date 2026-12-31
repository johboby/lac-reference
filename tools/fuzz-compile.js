/**
 * 编译期属性测试：随机变异合法计划 DAG，验证 compilePlan 一律拒绝且命中预期违规码。
 * 与 fuzzParallel（执行交织）/ fuzzBundle（交付复现）并列，覆盖「编译器说了算」这一层。
 * 纯确定性：LCG 随机源，无时间戳、无 IO。
 */
import { readFileSync } from 'node:fs';
import { assertIR } from '../core/ir/index.js';
import { compilePlan } from '../orchestrate/planner/compile.js';

const lcg = (seed) => { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); };
const U = (p) => new URL('../' + p, import.meta.url);
const readJSON = (p) => JSON.parse(readFileSync(U(p), 'utf8'));

function baseline() {
  const graph = assertIR(readJSON('fixtures/project.ir.json'));
  const plan = structuredClone(readJSON('fixtures/plan-parallel.json'));
  plan.ops[0].expect = [{ probe: 'region.mean_luma', region: '/背景', between: [0, 1] },
    { probe: 'region.contrast', region: '/背景', gte: 0 }];
  return { graph, plan };
}

/** 每个变异返回期望命中的违规码；变异必须是 compilePlan 能静态判定的 */
const MUTATIONS = [
  ['lock-violation', p => { p.ops[0].target = '/文案/主标题'; }],
  ['unknown-op', p => { p.ops[1].op = 'quantum-polish'; }],
  ['unknown-target', p => { p.ops[2].target = '/不存在的层'; }],
  ['invalid-param', p => { p.ops[0].params.exposure = NaN; }],
  ['nondeterministic-expect', p => { p.ops[0].expect.push({ probe: 'vlm.rank', between: [0, 1] }); }],
  ['unjudgeable-expect', p => { p.ops[0].expect.push({ probe: 'region.mean_luma', region: '/背景' }); }],
  ['invalid-expect', p => { p.ops[0].expect[0].between = [1, 0]; }],
  ['cyclic-dag', p => { p.nodes[0].deps = ['p4']; }],
  ['dangling-dep', p => { p.nodes[1].deps = ['ghost']; }],
  ['duplicate-op-id', p => { p.ops[1].id = p.ops[0].id; }],
  ['forbidden-field', p => { p.cacheKey = 'forged'; }],
  ['ambiguous-target', p => { p.ops[3].target = '/文案/*'; }],
  ['malformed-op', p => { p.ops.push(null); }],
  ['invalid-risk', p => { p.ops[1].risk = 'catastrophic'; }],
];

export function fuzzCompilePlan(cases = 40, seed = 20261227) {
  const rand = lcg(seed), base = baseline();
  const okBase = compilePlan(base.plan, { graph: base.graph });
  let checked = 0, rejected = 0, missed = 0, codeHits = 0, falseRejects = 0;
  const codes = new Set(), failures = [];
  for (let c = 0; c < cases; c++) {
    const p = structuredClone(base.plan);
    const k = 1 + Math.floor(rand() * 3);
    const expected = new Set();
    for (let i = 0; i < k; i++) {
      const [code, mutate] = MUTATIONS[Math.floor(rand() * MUTATIONS.length)];
      if (expected.has(code)) continue; // 同码不重复注入，避免某些变异互相覆盖
      expected.add(code);
      mutate(p);
    }
    const r = compilePlan(p, { graph: base.graph });
    checked++;
    if (r.pass) { missed++; failures.push(`case${c}: 变异未检出 ${[...expected].join(',')}`); continue; }
    rejected++;
    const got = new Set(r.violations.map(v => v.code));
    for (const e of expected) if (got.has(e)) { codeHits++; codes.add(e); }
    else failures.push(`case${c}: 漏检 ${e}`);
    // 合法基线必须始终通过（防止编译器误伤正常计划）
    if (!compilePlan(base.plan, { graph: base.graph }).pass) falseRejects++;
  }
  return { cases, checked, rejected, missed, codeHits, codes: [...codes].sort(),
    mutationKinds: MUTATIONS.length, seed, baselinePass: okBase.pass, falseRejects,
    violations: missed + failures.filter(f => f.includes('漏检')).length + falseRejects,
    failures: failures.slice(0, 10),
    note: '随机变异合法 DAG → compilePlan 须拒绝并命中预期违规码；合法基线须始终通过' };
}
