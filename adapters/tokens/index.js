import { canonicalize, hashJson } from '../../core/ir/index.js';

export const ADAPTER_VERSION = 'tokens/0.1.0';
export const capabilities = {
  layers: false, vectors: false, text: 'none', nonDestructive: [], bitDepth: [8],
  animation: false, tokens: 'full', bakes: [], loses: ['像素', '图层', '蒙版'],
};

export function plan(ir) {
  return { adapter: 'tokens', direct: ['$tokens'], baked: [], dropped: ir.order, warnings: ['令牌目标只承载设计决策，不承载像素'] };
}

/**
 * 输出严格 W3C DTCG 树（Format Module 2025.10）：
 * 受控 $type、token/group 互斥、$extensions['com.lac'] 反向域名、结构化 $value。
 * 能力声明降级：CSS 自定义属性由 Style Dictionary 直接消费；Swift/Compose/Flutter 需自定义 transform，覆盖度以实测为准。
 */
export function render(exportPlan, tokens, tokenSet, opts = {}) {
  // 默认 hex 安全模式：Style Dictionary 5.8.1 实测显示原生平台 transform 会把 oklch() 原样写入源码
  const colorMode = opts.colorMode || 'hex';
  const { tree, colorFunctions } = tokens.strictDTCGReport(tokenSet, { colorMode });
  const compliance = tokens.dtcgCompliance();
  return {
    dtcg: tree,
    json: canonicalize(tree),
    css: tokens.toCss(tokenSet),
    tokenSetHash: tokens.tokenSetHash(tokenSet),
    hash: hashJson(tree),
    colorMode, colorFunctions,
    compliance: { spec: compliance.spec, pass: compliance.pass, errors: compliance.errors,
      warnings: compliance.warnings, vendor: compliance.vendor },
    consumer: { styleDictionary: {
      version: '5.8.1', measured: true,
      css: 'direct', swift: 'direct-hex-only', compose: 'direct-hex-only', flutter: 'direct-hex-only',
      color4: 'oklch()/color() 在原生平台原样泄漏，编译期降级为 hex；CSS 平台可保留函数',
      note: '四平台实测均成功构建；DTCG 2025.10 的 CSS Color 4 函数在 Swift/Compose/Flutter 无 transform 覆盖' } },
  };
}

export function validate(result, linter) {
  const blocking = linter?.blocking ?? false;
  return { pass: !blocking, hash: result.hash,
    checks: [
      { gate: 'escape-linter', pass: !blocking, escapes: linter?.escapes || [], message: linter?.message || '' },
      { gate: 'dtcg-format-2025.10', pass: result.compliance?.pass !== false,
        errors: result.compliance?.errors || [], warnings: result.compliance?.warnings || [] },
    ] };
}
