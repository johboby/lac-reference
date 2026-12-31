import { mkdtempSync, rmSync, readdirSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { assertIR, irHash } from '../core/ir/index.js';
import { TokenSet } from '../core/tokens/index.js';
import { applyIR } from '../core/ops/index.js';
import { ProbeRunner } from '../core/probes/index.js';
import { EventLog } from '../core/log/index.js';
import { ExportCache } from '../core/cache/index.js';
import { executePlan } from '../orchestrate/executor/index.js';
import { exportBundle } from '../adapters/bundle/index.js';

const readJSON = (p) => JSON.parse(readFileSync(new URL('../' + p, import.meta.url), 'utf8'));
const lcg = (seed) => { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); };

function fixture() {
  const L = readJSON('fixtures/tokens.json');
  delete L.component.color.sampled.$extensions;
  const tokens = TokenSet.fromJSON(L);
  return { graph: assertIR(readJSON('fixtures/project.ir.json')), tokens, tokenSet: 'brand-a/light' };
}

/** 并行 DAG 交织属性测试：任意层内交织顺序都应与串行基准字节一致 */
export async function fuzzParallel(cases = 12, seed = 99173) {
  const rand = lcg(seed), base = fixture();
  let steps = 0, violations = 0, halted = 0;
  const targets = ['/背景', '/主体/人物', '/装饰/徽标'];
  for (let c = 0; c < cases; c++) {
    const graph = base.graph.clone(), probes = new ProbeRunner(), log = new EventLog();
    const ops = [], nodes = [];
    const n = 2 + Math.floor(rand() * 3);
    for (let i = 0; i < n; i++) {
      const target = targets[Math.floor(rand() * targets.length)];
      const op = { id: `f${c}_${i}`, op: rand() > 0.5 ? 'set' : 'transform', target,
        params: rand() > 0.5 ? { opacity: 0.6 + rand() * 0.4 } : { scale: 0.9 + rand() * 0.2 } };
      ops.push(op);
      nodes.push({ id: `s${i}`, opId: op.id, op: op.op, target, deps: i > 0 && rand() > 0.6 ? [`s${i - 1}`] : [] });
    }
    const plan = { planId: `fuzz-${c}`, nodes, ops, constraints: [] };
    const exec = await executePlan(plan, { graph, tokens: base.tokens, tokenSet: base.tokenSet, probes, log, ops, parallel: true });
    let serial = graph.toJSON();
    for (const op of ops) serial = applyIR(serial, op);
    const replay = log.replay(readJSON('fixtures/project.ir.json'), applyIR);
    steps += ops.length;
    if (exec.halted) halted++;
    if (!exec.results.every(r => r.ok) || irHash(serial) !== irHash(exec.graph.toJSON())
      || irHash(replay) !== irHash(exec.graph.toJSON())) violations++;
  }
  return { cases, steps, violations, halted, seed,
    note: '随机种子驱动并行 DAG 交织；并行结果须与串行基准和日志回放一致' };
}

function walkFiles(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const p = dir + name;
    if (statSync(p).isDirectory()) walkFiles(p + '/', out);
    else out.push({ rel: p.slice(dir.length), bytes: readFileSync(p) });
  }
  return out;
}

/**
 * 全目标复现属性测试：并发/多次导出同输入 → 确定性交付文件逐字节一致。
 * §12.4 / §17.2：observations.json 是「非确定性观测留痕」（缓存命中/统计/工具可用性），
 * 按设计不参与字节级复现比对；但必须单独校验其契约结构，防止观测字段泄漏进主交付文件。
 */
const OBSERVATION_FILES = new Set(['observations.json']);
export async function fuzzBundle(cases = 2, seed = 4242) {
  const rand = lcg(seed), base = fixture();
  const tmp = mkdtempSync(tmpdir() + '/lac-fuzz-bundle-');
  let files = 0, violations = 0, baseline = null, observed = 0;
  try {
    const cache = new ExportCache(tmp + 'cache/');
    for (let c = 0; c < cases; c++) {
      const outDir = `${tmp}case${c}/`;
      const log = new EventLog();
      const bundle = await exportBundle({ graph: base.graph, tokens: base.tokens, tokenSet: base.tokenSet,
        outDir, cache, log, gateTarget: 'web', includeWebp: false });
      const list = walkFiles(outDir);
      files += list.length;
      if (!bundle.ok || !bundle.delivered) { violations++; continue; }
      // 观测留痕：结构合法且明确标注不参与复现；主交付文件不得含缓存命中统计
      for (const f of list.filter(x => OBSERVATION_FILES.has(x.rel))) {
        observed++;
        try {
          const o = JSON.parse(f.bytes.toString('utf8'));
          if (o.kind !== 'lac/export-observations' || !Array.isArray(o.cacheTrace) || !o.cacheStats
            || !/不参与字节级复现比对/.test(o.note || '')) violations++;
          // 新增观测区块也须自证身份；否则新字段悄悄混进观测文件却无人校验
          if (o.audit?.kind !== 'lac/audit-trail' || !Array.isArray(o.audit.timeline)) violations++;
          if (o.runtimeProbe?.kind !== 'lac/runtime-probe' || !o.runtimeProbe.modules || !o.runtimeProbe.binaries) violations++;
          // 可选真实播放器/浏览器冒烟：摘要存在时，extra 中必须有自证身份的完整证据
          if (o.browserSmoke && o.extra?.ui?.browserSmoke?.kind !== 'lac/browser-smoke') violations++;
          if (o.lottieSmoke && o.extra?.lottie?.playerSmoke?.kind !== 'lac/lottie-smoke') violations++;
          if (o.ripSmoke && o.extra?.rip?.ripSmoke?.kind !== 'lac/rip-smoke') violations++;
          if (o.officeSmoke && o.extra?.office?.officeSmoke?.kind !== 'lac/office-smoke') violations++;
          if (o.bridgeSmoke && o.extra?.bridge?.bridgeSmoke?.kind !== 'lac/bridge-smoke') violations++;
          if (o.iccSmoke && o.extra?.icc?.iccSmoke?.kind !== 'lac/icc-smoke') violations++;
          if (o.exrSmoke && o.extra?.exr?.exrSmoke?.kind !== 'lac/exr-smoke') violations++;
          if (o.figmaSmoke && o.extra?.figma?.figmaSmoke?.kind !== 'lac/figma-smoke') violations++;
        } catch { violations++; }
      }
      // 主交付文件不得出现观测区块的**键**；用结构化检查而非字符串包含，
      // 否则 dependencyLock 的说明文字里提到观测字段也会误报
      const RESERVED = new Set(['cacheTrace', 'cacheStats', 'runtimeProbe', 'browserSmoke',
        'lottieSmoke', 'ripSmoke', 'officeSmoke', 'bridgeSmoke', 'iccSmoke', 'exrSmoke', 'figmaSmoke', 'observations']);
      const hasReservedKey = (v) => {
        if (Array.isArray(v)) return v.some(hasReservedKey);
        if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => RESERVED.has(k) || hasReservedKey(x));
        return false;
      };
      for (const f of list.filter(x => /^(manifest|report)\.json$/.test(x.rel))) {
        const s = f.bytes.toString('utf8');
        try { if (hasReservedKey(JSON.parse(s)) || s.includes('gate.decision')) violations++; }
        catch { violations++; }
      }
      const deterministic = list.filter(x => !OBSERVATION_FILES.has(x.rel));
      if (baseline) {
        if (deterministic.length !== baseline.length) violations++;
        else for (let i = 0; i < deterministic.length; i++)
          if (deterministic[i].rel !== baseline[i].rel || !deterministic[i].bytes.equals(baseline[i].bytes)) violations++;
      } else baseline = deterministic;
    }
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  return { cases, files, violations, observed, seed,
    note: '多次导出同 IR + tokens → 确定性交付文件逐字节复现；observations.json 按契约单独校验并排除' };
}
