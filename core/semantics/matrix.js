import { canonicalize, sha256Hex, irHash } from '../ir/index.js';

/**
 * §17「源是语义，不是像素」的机器可读证据：把每条语义路径 × 每个导出目标展开成矩阵。
 * direct = 保真出口（语义仍可编辑/可寻址）；baked = 降级为像素或省略；dropped = 明确不承载。
 * 目标分为两类：节点型（逐 IR 节点声明立场）与令牌型（用 $tokens / pixels 伪条目）。
 */
export const MATRIX_VERSION = '1.0';

/** 只承载动画的目标白名单（capabilities.animation === true 由调用方传入校验） */
export const TIMELINE_CARRIERS = new Set(['lottie', 'bridge', 'sequence']);

/**
 * 编排层统一给「无 animation 能力」的目标补一条 timeline 立场声明。
 * 立场必须是显式契约，而不是靠"没写就当没有"的沉默约定。
 */
export function declareTimelineStance(plans, capabilityOf) {
  for (const [t, p] of Object.entries(plans)) {
    if (capabilityOf(t)?.animation === true) continue;
    const msg = `timeline 不由 ${t} 目标承载；动画走 Lottie / AE 桥`;
    if (!(p.warnings || []).some(w => /timeline|动画|帧/.test(String(w))))
      p.warnings = [...(p.warnings || []), msg];
  }
  return plans;
}

/**
 * §12.5 / 不变量 8：烘焙的生成节点必须说清用的是哪个模型指纹。
 * 编排层与各验收入口共用同一注入逻辑，避免"只有 bundle 里的矩阵看得到证据"。
 */
export function annotateBakes(plans, generators) {
  const byId = new Map(generators.map(g => [g.id, g]));
  for (const p of Object.values(plans)) for (const b of (p.baked || [])) {
    const g = byId.get(b.id);
    if (!g || typeof b !== 'object') continue;
    b.modelHash = g.modelHash; b.engine = g.engine; b.casPath = g.casPath;
    b.reason = `${b.reason || '参数化生成节点无法表达'}（modelHash=${g.modelHash.slice(0, 12)}）`;
  }
  return plans;
}

const classifyTarget = (plan) => {
  const ids = [...(plan.direct || []), ...(plan.baked || []).map(b => typeof b === 'string' ? b : b.id),
    ...(plan.dropped || [])];
  return ids.some(x => typeof x === 'string' && /^n_/.test(x)) ? 'node' : 'token';
};

/** 返回 { targets, paths, checks, counts, hash, bytes } */
export function semanticConservationMatrix(ir, plans, opts = {}) {
  const capOf = opts.capabilityOf || (() => null);
  const generators = opts.generators || [];
  const genById = new Map(generators.map(g => [g.id, g]));
  const order = ir.order || Object.keys(ir.nodes || {});
  const targets = Object.keys(plans).sort();
  const paths = [], checks = [];

  const bucketOf = (plan, id) => {
    const inDirect = (plan.direct || []).includes(id);
    const inBaked = (plan.baked || []).some(b => (typeof b === 'string' ? b : b.id) === id);
    const inDropped = (plan.dropped || []).includes(id)
      || (plan.dropped || []).some(d => typeof d === 'object' && d.id === id);
    return { inDirect, inBaked, inDropped, n: Number(inDirect) + Number(inBaked) + Number(inDropped) };
  };

  for (const id of order) {
    const n = (ir.nodes || {})[id] || {};
    const disposition = {};
    for (const t of targets) {
      const b = bucketOf(plans[t], id);
      disposition[t] = b.n === 0 ? 'absent' : b.inDirect ? 'direct' : b.inBaked ? 'baked' : 'dropped';
    }
    paths.push({ id, path: n.path || id, type: n.type || 'unknown', disposition,
      faithfulExports: targets.filter(t => disposition[t] === 'direct'),
      bakedEvidence: targets.filter(t => disposition[t] === 'baked')
        .map(t => ({ target: t, bake: (plans[t].baked || []).find(b => (typeof b === 'string' ? b : b.id) === id) }))
        .filter(x => x.bake && typeof x.bake === 'object') });
  }

  // ① 节点型目标里每个 IR 节点恰好出现一次（无重复 / 无遗漏 / 无双桶）
  const nodeTargets = targets.filter(t => classifyTarget(plans[t]) === 'node');
  const misplaced = [];
  for (const t of nodeTargets) for (const id of order) {
    const b = bucketOf(plans[t], id);
    if (b.n !== 1) misplaced.push({ target: t, id, count: b.n });
  }
  checks.push({ gate: 'semantic-exact-disposition', pass: misplaced.length === 0,
    violations: misplaced.slice(0, 8), nodeTargets: nodeTargets.length,
    note: '每个节点型目标里，每条语义路径恰好落在 direct/baked/dropped 之一' });

  // ② 每条路径要么有保真出口，要么被「显式降级」：烘焙必须带 reason，生成节点还带 modelHash。
  //    生成/效果节点本就无法在栅格目标里保真，强行要求"至少一个 direct"会制造假合规；
  //    规格要的是「源是语义」——降级必须留痕、不能静默消失。
  const degraded = [], orphan = [];
  for (const p of paths) {
    if (p.faithfulExports.length > 0) continue;
    const baked = p.bakedEvidence;
    const explicit = baked.length > 0 && baked.every(e => e.bake.reason
      && (p.type !== 'generator' || e.bake.modelHash));
    if (explicit) degraded.push({ id: p.id, path: p.path, type: p.type, bakedIn: baked.length });
    orphan.push({ id: p.id, path: p.path, faithful: 0, baked: baked.length, explicit });
  }
  checks.push({ gate: 'semantic-faithful-or-explicitly-degraded', pass: orphan.every(o => o.explicit),
    faithfulPaths: paths.length - orphan.length, degraded, orphan: orphan.filter(o => !o.explicit),
    note: '保真出口或显式降级（烘焙带 reason / modelHash）；静默丢弃视为守恒违规' });

  // ③ 语义路径格式与唯一性
  const badPath = paths.filter(p => typeof p.path !== 'string' || !p.path.startsWith('/'));
  const dup = paths.length - new Set(paths.map(p => p.path)).size;
  checks.push({ gate: 'semantic-path-wellformed-unique', pass: badPath.length === 0 && dup === 0,
    bad: badPath.map(p => p.id), duplicates: dup });

  // ④ 生成节点被烘焙时必须说清模型指纹（与 bundle 注入的 baked.modelHash 同源）
  const genBakes = [];
  for (const t of targets) for (const b of (plans[t].baked || [])) {
    if (typeof b !== 'object') continue;
    const n = (ir.nodes || {})[b.id];
    if (n?.type !== 'generator') continue;
    genBakes.push({ target: t, id: b.id, modelHash: b.modelHash || null });
  }
  // 条件式不变量：IR 里没有 generator 节点时本闸门不适用（applicable:false），
  // 不能把「参考示例恰好有生成节点」当成所有调用方 IR 的硬要求。
  const generatorIds = order.filter(id => (ir.nodes || {})[id]?.type === 'generator');
  const applicable = generatorIds.length > 0;
  const badBakes = genBakes.filter(x => !x.modelHash
    || (genById.size && genById.get(x.id)?.modelHash !== x.modelHash));
  checks.push({ gate: 'semantic-generator-bake-evidence',
    pass: applicable ? genBakes.length > 0 && badBakes.length === 0 : true,
    applicable, generatorIds, bakeCount: genBakes.length,
    missing: badBakes.map(x => `${x.target}/${x.id}`),
    note: '§12.5 若存在烘焙的生成节点，必须写明用的是哪个模型指纹；无生成节点时不适用' });

  // ⑤ 令牌型目标不得把图层节点当保真出口（令牌语义与图层语义不能混）
  // 判断依据是「声明了 $tokens 语义」而非「没有节点条目」：tokens 目标把图层节点
  // 列入 dropped 来显式不承载，仍是令牌型目标；不能因为它含 n_ 条目就漏检。
  const tokenTargets = targets.filter(t => (plans[t].direct || []).includes('$tokens'));
  const tokenLeak = tokenTargets.filter(t => (plans[t].direct || []).some(x => /^n_/.test(String(x))));
  checks.push({ gate: 'semantic-token-target-separation', pass: tokenTargets.length > 0 && tokenLeak.length === 0,
    tokenTargets, leak: tokenLeak });

  // ⑥ timeline 只能由具备 animation 能力的目标承载；其余目标必须显式声明不承载
  const stance = {};
  for (const t of targets) {
    const cap = capOf(t);
    const declared = (plans[t].warnings || []).some(w => /timeline|动画|帧/.test(String(w)));
    stance[t] = cap?.animation === true ? 'carrier' : declared ? 'declared-not-carrier' : 'silent';
  }
  const illegalCarrier = targets.filter(t => stance[t] === 'carrier' && !TIMELINE_CARRIERS.has(t));
  const silentNonCarrier = targets.filter(t => capOf(t) && capOf(t).animation !== true
    && stance[t] !== 'declared-not-carrier');
  checks.push({ gate: 'semantic-timeline-stance', pass: illegalCarrier.length === 0 && silentNonCarrier.length === 0,
    illegalCarrier, silentNonCarrier, stance,
    note: '无 animation 能力的目标必须在 warnings 里声明 timeline 不由其承载' });

  const counts = {
    paths: paths.length, targets: targets.length, nodeTargets: nodeTargets.length,
    tokenTargets: tokenTargets.length,
    direct: paths.reduce((s, p) => s + Object.values(p.disposition).filter(v => v === 'direct').length, 0),
    baked: paths.reduce((s, p) => s + Object.values(p.disposition).filter(v => v === 'baked').length, 0),
    dropped: paths.reduce((s, p) => s + Object.values(p.disposition).filter(v => v === 'dropped').length, 0),
    absent: paths.reduce((s, p) => s + Object.values(p.disposition).filter(v => v === 'absent').length, 0),
  };
  const body = { kind: 'lac/semantic-conservation-matrix', version: MATRIX_VERSION,
    irHash: irHash(ir), order, targets, nodeTargets, tokenTargets,
    timeline: ir.timeline ? { fps: ir.timeline.fps, frames: ir.timeline.frames,
      keyframes: (ir.timeline.keyframes || []).length } : null,
    paths, stance, counts, checks,
    note: '语义路径 × 导出目标的守恒矩阵；direct=保真、baked=降级、dropped=不承载、absent=未声明' };
  const bytes = Buffer.from(canonicalize(body) + '\n', 'utf8');
  return { ...body, bytes, hash: sha256Hex(bytes), pass: checks.every(c => c.pass) };
}

/** 变异属性测试：给合法矩阵注入 5 类守恒违规，验证闸门零漏检、合法基线零误伤 */
export function fuzzSemanticMatrix(ir, plans, opts = {}, cases = 40, seed = 7751) {
  let s = seed >>> 0;
  const rand = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  const base = semanticConservationMatrix(ir, plans, opts);
  const mutations = [
    'drop-direct', 'duplicate-bucket', 'strip-modelhash', 'orphan-path', 'token-leak', 'timeline-silent',
  ];
  let detected = 0, falsePositive = 0;
  const perMutation = Object.fromEntries(mutations.map(k => [k, { cases: 0, detected: 0 }]));
  for (let c = 0; c < cases; c++) {
    const kind = mutations[c % mutations.length];
    const p = structuredClone(plans);
    const nodeTargets = Object.keys(p).filter(t => classifyTarget(p[t]) === 'node');
    const bakedIds = (t) => new Set((p[t].baked || []).map(b => typeof b === 'string' ? b : b.id));
    const genBakeTargets = nodeTargets.filter(t => (p[t].baked || []).some(b =>
      typeof b === 'object' && ir.nodes[b.id]?.type === 'generator'));
    const nonCarriers = nodeTargets.filter(t => opts.capabilityOf?.(t)?.animation !== true);
    // 只在「会产生真实违规」的候选里挑，避免"变异没生效"被误当成漏检
    const pairs = [];
    for (const t of nodeTargets) for (const id of ir.order) {
      const baked = bakedIds(t).has(id);
      if (kind === 'drop-direct' && (p[t].direct || []).includes(id)) pairs.push([t, id]);
      if (kind === 'duplicate-bucket' && !baked) pairs.push([t, id]);
    }
    let t, id;
    if (kind === 'drop-direct' || kind === 'duplicate-bucket') [t, id] = pairs[Math.floor(rand() * pairs.length)];
    else if (kind === 'strip-modelhash') {
      // 无生成节点的 IR 上该变异不生效，跳过（不能把"没生效"误算成漏检）
      if (!genBakeTargets.length) { /* 由 cases 计数覆盖，回到合法基线 */ }
      t = genBakeTargets.length ? genBakeTargets[Math.floor(rand() * genBakeTargets.length)] : null;
    }
    else if (kind === 'timeline-silent') t = nonCarriers[Math.floor(rand() * nonCarriers.length)];
    else { t = nodeTargets[Math.floor(rand() * nodeTargets.length)];
      id = ir.order[Math.floor(rand() * ir.order.length)]; }

    if (kind === 'drop-direct') {
      p[t].direct = (p[t].direct || []).filter(x => x !== id);
    } else if (kind === 'duplicate-bucket') {
      p[t].baked = [...(p[t].baked || []), { id, reason: 'fuzz duplicate' }];
    } else if (kind === 'strip-modelhash') {
      if (t) p[t].baked = (p[t].baked || []).map(b => typeof b === 'object' ? { ...b, modelHash: undefined } : b);
    } else if (kind === 'orphan-path') {
      for (const k of nodeTargets) {
        p[k].direct = (p[k].direct || []).filter(x => x !== id);
        p[k].baked = (p[k].baked || []).filter(b => (typeof b === 'string' ? b : b.id) !== id);
        p[k].dropped = [...(p[k].dropped || []), id];
      }
    } else if (kind === 'token-leak') {
      p.tokens.direct = [...(p.tokens.direct || []), id];
    } else if (kind === 'timeline-silent') {
      p[t].warnings = (p[t].warnings || []).filter(w => !/timeline|动画|帧/.test(String(w)));
    }
    const m = semanticConservationMatrix(ir, p, opts);
    perMutation[kind].cases++;
    if (!m.pass) { detected++; perMutation[kind].detected++; }
    // 合法基线必须一直通过（防止闸门变成"永远失败"）
    if (semanticConservationMatrix(ir, plans, opts).pass === false) falsePositive++;
  }
  return { cases, seed, detected, falsePositive, mutations, perMutation,
    baseline: base.pass, gateCount: base.checks.length,
    note: '6 类守恒违规随机注入（只挑会产生真实违规的候选），闸门须零漏检；合法基线须零误伤' };
}
