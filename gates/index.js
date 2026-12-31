import { normalizePath } from '../core/ir/index.js';
import { parseColor } from '../core/render/index.js';

const ratio = (fg, bg) => {
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const L = (c) => { const [r, g, b] = parseColor(c); return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b); };
  const a = L(fg), b = L(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
};

/** 编译期 IR linter：语义路径、order/nodes 一致性、锁/注释不进渲染 */
export function irLinter(graph) {
  const ir = typeof graph.toJSON === 'function' ? graph.toJSON() : graph;
  const checks = [];
  const paths = new Set();
  for (const [id, n] of Object.entries(ir.nodes || {})) {
    if (n.type === 'annotation' || n.type === 'lock') checks.push({ gate: `non-render-node:${id}`, pass: false, reason: '锁/注释不得进入 nodes' });
    const p = normalizePath(n.path);
    if (paths.has(p)) checks.push({ gate: `duplicate-path:${id}`, pass: false, reason: `重复语义路径 ${p}` });
    paths.add(p);
  }
  for (const id of ir.order || []) if (!ir.nodes?.[id]) checks.push({ gate: `unknown-order:${id}`, pass: false, reason: 'order 含未知节点' });
  for (const id of Object.keys(ir.nodes || {})) if (!(ir.order || []).includes(id)) checks.push({ gate: `missing-order:${id}`, pass: false, reason: '节点未列入 order' });
  return { pass: checks.length === 0, checks, nodes: Object.keys(ir.nodes || {}).length, paths: paths.size };
}

/** plan-time 闸门：在 adapter.plan() 之后、render() 之前阻断（编译期错误） */
export async function planTimeGates(ctx) {
  const { tokens, tokenSet, fg = '#16233B', bg = '#EEF2F8', graph = null } = ctx;
  const esc = tokens.linter(tokenSet, 'deliver');
  const naming = tokens.namingLinter(tokenSet);
  const dtcg = tokens.dtcgCompliance();
  const wcag = ratio(fg, bg);
  const checks = [
    { gate: 'escape-linter', pass: !esc.blocking, blocking: true, escapes: esc.escapes, message: esc.message },
    { gate: 'WCAG-AA', pass: wcag >= 4.5, blocking: true, value: wcag, limit: 4.5, fg, bg },
    { gate: 'token-naming', pass: naming.pass, blocking: true, bad: naming.bad },
    { gate: 'dtcg-compliance', pass: dtcg.pass, blocking: true, errors: dtcg.errors, spec: dtcg.spec },
  ];
  if (graph) { const l = irLinter(graph); checks.push({ gate: 'ir-linter', pass: l.pass, blocking: true, checks: l.checks }); }
  const violations = checks.filter(c => !c.pass);
  return { pass: violations.length === 0, phase: 'plan-time', checks, violations };
}

/** post-render 闸门：警告与阻断分离；警告可入异步审批队列，AI 不等人 */
export async function postRenderGates(target = 'web', ctx = {}) {
  const checks = [], warnings = [];
  const bytes = ctx.exportBytes ?? 0;
  const budget = 4 * 1024 * 1024;
  if (target === 'video') {
    const fps = ctx.fps ?? 24, size = ctx.minFontSize ?? 14;
    // 安全区由文本节点包围盒与画布尺寸实测驱动；无画布/文本节点时标注不适用，不冒称已验证
    const g = ctx.pctx?.graph || ctx.pctx?.ir;
    const W = g?.canvas?.width, H = g?.canvas?.height;
    const textIds = g?.order ? g.order.filter(id => g.nodes?.[id]?.type === 'text') : [];
    const applicable = !!(W && H && textIds.length);
    const offenders = [];
    const x0 = W ? W * 0.1 : 0, y0 = H ? H * 0.1 : 0, x1 = W ? W * 0.9 : 0, y1 = H ? H * 0.9 : 0;
    if (applicable) {
      for (const id of textIds) {
        const n = g.nodes[id], b = n.box;
        if (Array.isArray(b) && b.length === 4 && (b[0] < x0 || b[1] < y0 || b[2] > x1 || b[3] > y1))
          offenders.push(n.path || id);
      }
    }
    checks.push({ gate: 'video-safe-area', pass: applicable ? offenders.length === 0 : true,
      applicable, blocking: false, offenders,
      value: applicable ? { x0: Math.round(x0), y0: Math.round(y0), x1: Math.round(x1), y1: Math.round(y1) } : null,
      note: applicable ? '文本包围盒实测落在画布 10% 内缩安全区内' : '无画布/文本节点，检查不适用（不声称已验证）' });
    checks.push({ gate: 'video-fps', pass: fps >= 24, blocking: false, value: fps });
    checks.push({ gate: 'video-min-font-size', pass: size >= 14, blocking: false, value: size });
  } else {
    checks.push({ gate: 'volume-budget', pass: bytes <= budget, blocking: true, value: bytes, limit: budget });
    checks.push({ gate: 'WCAG-AA', pass: ratio(ctx.fg || '#16233B', ctx.bg || '#EEF2F8') >= 4.5,
      blocking: true, value: ratio(ctx.fg || '#16233B', ctx.bg || '#EEF2F8'), limit: 4.5 });
    checks.push({ gate: 'ir-linter', pass: ctx.pctx?.graph ? irLinter(ctx.pctx.graph).pass : true, blocking: true });
  }
  const ev = ctx.fontSubsetEvidence;
  const degraded = !!ev && !ev.subset?.ok;
  if (ev) {
    // 交付字符集覆盖率与字体哈希实测驱动；pool 兜底若覆盖率=1 仍算「已覆盖」，
    // 降级本身只是警告级，不阻断导出（§13 / 决策面闭环）。
    const pass = ev.coverageRatio === 1 && !!ev.fontSubsetHash;
    checks.push({ gate: 'font-subset', pass, blocking: true, mode: ev.mode, degraded,
      coverageRatio: ev.coverageRatio, fontSubsetHash: ev.fontSubsetHash,
      note: '由字符集覆盖率与字体子集哈希实测驱动，不再写死 pass:true；pool 兜底覆盖率=1 时算已覆盖' });
    checks.push({ gate: 'font-subset-degradation', pass: !degraded, blocking: false,
      reason: degraded ? `字体子集降级：${ev.fallbackReason}` : null,
      note: '警告级；不阻断导出，进 violations 与异步审批队列' });
    if (degraded) warnings.push({ gate: 'font-subset-degradation', reason: `字体子集降级：${ev.fallbackReason}`,
      source: 'post-render-gate', severity: 'warning' });
  }
  const violations = checks.filter(c => !c.pass);
  const required = ctx.requiredConstraints || [];
  const blockingViolations = checks.filter(c => c.blocking && !c.pass).map(c => ({ gate: c.gate, reason: c.message || c.reason || c.note }));
  // 决议驳回 → 硬约束：下一轮把警告升级为编译期阻断，人工覆盖仍留痕
  if (required.includes('require-dynamic-font-subset') && degraded)
    blockingViolations.push({ gate: 'font-subset-degradation', reason: '决议要求禁止降级（编译期硬约束）' });
  return { pass: blockingViolations.length === 0, phase: 'post-render', target, checks,
    violations, blockingViolations, warnings };
}

/** P0 兼容入口：编译期 + 渲染后一次性判定 */
export async function runGates(target, ctx) {
  const plan = await planTimeGates(ctx);
  const post = await postRenderGates(target, ctx);
  return { pass: plan.pass && post.pass, checks: [...plan.checks, ...post.checks],
    violations: [...plan.violations, ...post.violations], phases: [plan.phase, post.phase] };
}
