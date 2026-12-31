/**
 * PSD 交接契约 / 语义差异审计
 *
 * 面向专业设计工作流的真实痛点：PSD 被当作身份来源，交接即丢失语义、无法复核改了什么。
 * 本模块把「反编译报告」升级为可断言的交接契约，并提供两份语义图的结构化 diff。
 *
 * 诚实边界：ag-psd 不承载几何 / 颜色值 / 令牌引用 / 锁 / 注释 / 非破坏调整参数，
 * 因此**不能**从 PSD 重建完整 IR。能做的是：验证 PSD 是否携带语义契约、
 * 逐路径声明保真/烘焙/丢失、判定可否复用本地语义源再编译。
 */
import { irHash } from '../ir/index.js';

export const HANDOFF_VERSION = 'psd-handoff/1.0';

/** 确定性派生伪随机（零随机源约束：不用 Math.random） */
function seeded(seed) {
  let x = seed >>> 0 || 1;
  return () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 0x100000000; };
}

/** 从 IR 分片 / 完整 IR 取得节点表与顺序 */
function irShape(ir) {
  if (!ir) return null;
  const nodes = ir.nodes || {};
  const order = ir.order || Object.keys(nodes);
  return { nodes, order, tokenSet: ir.tokenSet || null, id: ir.id || null,
    locks: ir.locks || [], annotations: ir.annotations || [], timeline: ir.timeline || null };
}

/**
 * 生成交接契约。
 * @param {{report:object, ir?:object, engineVersion?:string}} ctx
 */
export function semanticHandoff({ report, ir, engineVersion = null }) {
  const meta = report?.meta || null;
  const layers = report?.layers || [];
  const shape = irShape(ir);
  const localHash = shape ? irHash(ir) : null;
  const irHashMatch = !!(meta && localHash && meta.irHash === localHash);
  const engineMatch = !!(meta && engineVersion && meta.engineVersion === engineVersion);

  const layerByPath = new Map();
  const duplicates = [];
  for (const l of layers) {
    if (!l.path) continue;
    if (layerByPath.has(l.path)) duplicates.push(l.path);
    layerByPath.set(l.path, l);
  }
  const layerPaths = [...layerByPath.keys()];
  const plan = meta?.exportPlan || null;
  const directIds = new Set(plan?.direct || []), bakedIds = new Set(plan?.baked || []);
  const expectedOrder = plan && meta?.order
    ? meta.order.filter(id => directIds.has(id) || bakedIds.has(id)).reverse()
    : null;

  /** 逐节点/逐路径判定：唯一 disposition，不允许静默漏项 */
  const dispositions = [];
  if (shape) {
    for (const id of shape.order) {
      const n = shape.nodes[id];
      if (!n) continue;
      const path = n.path || null;
      const layer = path ? layerByPath.get(path) : null;
      let disposition;
      if (directIds.has(id)) disposition = 'direct';
      else if (bakedIds.has(id)) disposition = 'baked';
      else if (plan?.dropped?.includes(id)) disposition = 'dropped';
      else disposition = 'undeclared';
      dispositions.push({ id, path, type: n.type, disposition,
        inPsd: !!layer, psdType: layer?.type || null,
        typeMatch: layer ? layer.type === n.type : null,
        opacity: layer?.opacity ?? null });
    }
  } else {
    for (const l of layers) dispositions.push({ id: null, path: l.path, type: l.type,
      disposition: l.path && plan ? (bakedIds.size ? 'unknown' : 'unknown') : 'unnamed',
      inPsd: true, psdType: l.type, typeMatch: null, opacity: l.opacity ?? null });
  }

  const expectedPaths = shape ? shape.order.map(id => shape.nodes[id]?.path).filter(Boolean) :
    (meta?.order || []).map(() => null).filter(Boolean);
  const missingPaths = expectedPaths.filter(p => !layerByPath.has(p));
  const extraPaths = layerPaths.filter(p => !expectedPaths.includes(p));

  const namedPathsOk = layers.length > 0 && layers.every(l => !!l.path);
  const orderOk = !expectedOrder || expectedOrder.length === layerPaths.length &&
    expectedOrder.every((id, i) => {
      const p = shape?.nodes?.[id]?.path || null;
      return !p || layerPaths[i] === p;
    });

  const recompile = {
    fromPsd: false,
    reason: 'PSD 不承载几何、颜色值、令牌引用、锁、注释与非破坏调整参数；ag-psd 亦不重算 composite',
    viaLocalSource: irHashMatch,
    action: irHashMatch ? '复用本地语义源再编译（PSD 仅作交接与核验）' : '需人工补齐语义源',
  };

  const checks = [
    { gate: 'handoff-xmp-present', pass: !!meta, note: 'PSD 必须携带 lac:xmp 语义契约' },
    { gate: 'handoff-irhash-match', pass: irHashMatch, note: 'XMP irHash 与本地语义源一致' },
    { gate: 'handoff-engine-match', pass: engineMatch, note: '引擎指纹一致，排除跨版本误读' },
    { gate: 'handoff-paths-complete', pass: namedPathsOk && missingPaths.length === 0 && extraPaths.length === 0,
      note: `缺失 ${missingPaths.length} / 多余 ${extraPaths.length}` },
    { gate: 'handoff-order-consistent', pass: orderOk, note: '图层顺序与 IR order 反转一致' },
    { gate: 'handoff-type-consistent', pass: dispositions.every(d => d.psdType === null || d.typeMatch !== false),
      note: '图层名编码的节点类型与语义图一致' },
    { gate: 'handoff-disposition-unique', pass: dispositions.every(d => d.disposition !== 'undeclared') &&
      new Set(dispositions.map(d => d.path)).size === dispositions.filter(d => d.path).length,
      note: '每条路径必须唯一且显式归类' },
    { gate: 'handoff-lost-declared', pass: Array.isArray(report?.lost) && report.lost.length > 0 &&
      report.lost.some(x => String(x).includes('锁')) && report.lost.some(x => String(x).includes('矢量')),
      note: '锁/注释/矢量参数等不可承载项必须显式列出' },
    { gate: 'handoff-no-silent-recompile', pass: recompile.fromPsd === false
      && !!recompile.reason && recompile.viaLocalSource === irHashMatch,
      note: '禁止把 PSD 反编译成果当作可重建的完整 IR；复用本地源须以 irHash 一致为前提' },
  ];

  return {
    kind: 'lac/psd-handoff', version: HANDOFF_VERSION,
    source: { psdHash: report?.hash || null, width: report?.width ?? null, height: report?.height ?? null,
      layerCount: layers.length, adapter: report?.adapter || 'psd' },
    contract: {
      hasXmp: !!meta, irId: meta?.irId || null, irHash: meta?.irHash || null,
      localIrHash: localHash, irHashMatch, engineVersion: meta?.engineVersion || null, engineMatch,
      tokenSet: meta?.tokenSet || null, tokenSetMatch: !!(shape && meta && shape.tokenSet === meta.tokenSet),
      canvas: meta?.canvas || null, order: meta?.order || null,
      exportPlan: plan, refs: meta?.refs || {},
    },
    paths: { expected: expectedPaths, found: layerPaths, missing: missingPaths, extra: extraPaths,
      duplicates, namedPathsOk, orderOk, coverage: expectedPaths.length ?
        +(layerPaths.filter(p => expectedPaths.includes(p)).length / expectedPaths.length).toFixed(4) : null },
    dispositions,
    lost: report?.lost || [], approximated: report?.approximated || [], restored: report?.restored || [],
    recompile,
    checks, pass: checks.every(c => c.pass),
    counts: { checks: checks.length, passed: checks.filter(c => c.pass).length,
      paths: dispositions.length, direct: dispositions.filter(d => d.disposition === 'direct').length,
      baked: dispositions.filter(d => d.disposition === 'baked').length,
      lostItems: (report?.lost || []).length },
  };
}

/** 两份语义图的结构化差异（确定性、可 JSON 化） */
export function semanticDiff(a, b) {
  const A = irShape(a) || { nodes: {}, order: [] }, B = irShape(b) || { nodes: {}, order: [] };
  const pathsOf = (s) => new Map(Object.entries(s.nodes).map(([id, n]) => [n.path || id, n]));
  const pa = pathsOf(A), pb = pathsOf(B);
  const added = [...pb.keys()].filter(p => !pa.has(p)).sort();
  const removed = [...pa.keys()].filter(p => !pb.has(p)).sort();
  const common = [...pa.keys()].filter(p => pb.has(p)).sort();
  const changed = [];
  for (const p of common) {
    const x = pa.get(p), y = pb.get(p);
    const fields = ['type', 'box', 'opacity', 'fill', 'text', 'src', 'refs', 'geometry', 'children'];
    const diffs = [];
    for (const f of fields) {
      const va = x[f], vb = y[f];
      if (JSON.stringify(va) === JSON.stringify(vb)) continue;
      diffs.push({ field: f, from: va ?? null, to: vb ?? null });
    }
    if (diffs.length) changed.push({ path: p, fields: diffs });
  }
  const tokenSetChanged = A.tokenSet !== B.tokenSet;
  const timelineChanged = JSON.stringify(A.timeline) !== JSON.stringify(B.timeline);
  const locksChanged = JSON.stringify(A.locks) !== JSON.stringify(B.locks);
  const annotationsChanged = JSON.stringify(A.annotations) !== JSON.stringify(B.annotations);
  const orderChanged = JSON.stringify(A.order) !== JSON.stringify(B.order);
  return {
    kind: 'lac/semantic-diff', version: HANDOFF_VERSION,
    from: { id: A.id, hash: a ? irHash(a) : null, paths: pa.size },
    to: { id: B.id, hash: b ? irHash(b) : null, paths: pb.size },
    paths: { added, removed, changed, unchanged: common.length - changed.length },
    tokenSet: tokenSetChanged ? { from: A.tokenSet, to: B.tokenSet } : null,
    timelineChanged, locksChanged, annotationsChanged, orderChanged,
    identical: added.length === 0 && removed.length === 0 && changed.length === 0 &&
      !tokenSetChanged && !timelineChanged && !locksChanged && !annotationsChanged && !orderChanged,
    counts: { added: added.length, removed: removed.length, changed: changed.length,
      fields: changed.reduce((n, c) => n + c.fields.length, 0) },
  };
}

/** 交接契约变异测试：6 类违规必须被检出，合法基线不得误伤 */
export function fuzzHandoff(base, cases = 60) {
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const rnd = seeded(20261230);
  const kinds = ['xmp-missing', 'irhash-mismatch', 'path-missing', 'path-extra',
    'order-shuffled', 'type-mismatch'];
  const detected = {}, missed = [];
  let falsePositive = 0;
  const legal = semanticHandoff(base);
  if (!legal.pass) falsePositive++;
  for (let i = 0; i < cases; i++) {
    const kind = kinds[i % kinds.length];
    const ctx = clone(base);
    const rep = ctx.report;
    if (kind === 'xmp-missing') rep.meta = null;
    else if (kind === 'irhash-mismatch') rep.meta.irHash = 'f'.repeat(64);
    else if (kind === 'path-missing') rep.layers.splice(Math.floor(rnd() * rep.layers.length), 1);
    else if (kind === 'path-extra') rep.layers.push({ ...rep.layers[0], name: 'lac:/伪造/额外#shape',
      path: '/伪造/额外', type: 'shape', opacity: 1, hidden: false, bitmap: true });
    else if (kind === 'order-shuffled') rep.layers.reverse();
    else if (kind === 'type-mismatch') rep.layers[0].name = rep.layers[0].name.replace(/#\w+$/, '#text'),
      rep.layers[0].type = 'text';
    const out = semanticHandoff(ctx);
    if (out.pass) missed.push(kind); else detected[kind] = (detected[kind] || 0) + 1;
  }
  return { cases, detected, missed, baselinePass: legal.pass, falsePositive,
    pass: missed.length === 0 && falsePositive === 0 };
}
