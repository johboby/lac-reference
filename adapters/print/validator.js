/**
 * PDF/X 独立校验器的可插拔接口 + 平台合规表（§P4 收尾）。
 *
 * 诚实边界：默认无任何独立校验器，只输出 skipped / not-verified；
 * CI 可用 registerPdfxValidator 注入 veraPDF / Acrobat preflight 的适配器，
 * 校验结果记录为 independentVerification，但 pdfxStatus 仍由调用方显式决定是否升级，
 * 绝不因「某个外部命令退出码为 0」就自动声称合规。
 */
import { spawnSync } from 'node:child_process';
import { hashJson } from '../../core/ir/index.js';

export const PDFX_PROFILES = Object.freeze({
  'PDF/X-1a': 'ISO 15930-4 · CMYK + 无透明 + 全字体嵌入',
  'PDF/X-4': 'ISO 15930-7 · 允许实时透明度与 ICC OutputIntent',
});
const REGISTRY = new Map();

export function registerPdfxValidator(spec) {
  const errs = [];
  if (!spec || typeof spec.name !== 'string' || !spec.name) errs.push('name 必填');
  if (typeof spec.validate !== 'function') errs.push('validate(bytes, opts) 必填');
  if (spec.profile && !(spec.profile in PDFX_PROFILES)) errs.push('未知 profile');
  if (!spec.version) errs.push('version 必填（校验器版本须可追溯）');
  if (errs.length) throw new Error('PDF/X 校验器契约不合法：' + errs.join('; '));
  const v = { name: spec.name, version: String(spec.version), profile: spec.profile || 'PDF/X-4',
    available: spec.available !== false, validate: spec.validate, registeredAt: REGISTRY.size + 1 };
  REGISTRY.set(v.name, v);
  return { name: v.name, version: v.version, profile: v.profile, count: REGISTRY.size };
}
export function clearPdfxValidators() { REGISTRY.clear(); }
export function listPdfxValidators() {
  return [...REGISTRY.values()].map(({ name, version, profile, available }) => ({ name, version, profile, available }));
}

/** 环境探测：只在没有注入校验器时作为「为什么 skipped」的证据 */
function verapdfOnPath() {
  const r = spawnSync('which', ['verapdf'], { encoding: 'utf8', timeout: 10000 });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}

/**
 * 跑独立校验；返回结构化结果，任何情况都不把 pdfxStatus 升级为 claimed。
 * opts.profile 指定档位；opts.validators 可限定本次使用的校验器名列表。
 */
export function runPdfxValidation(bytes, opts = {}) {
  const profile = opts.profile || 'PDF/X-4';
  if (!(profile in PDFX_PROFILES)) return { status: 'error', profile, reason: 'unknown-profile',
    compliance: 'not-claimed', note: 'profile 必须是 PDF/X-1a 或 PDF/X-4' };
  const names = opts.validators ? new Set(opts.validators) : null;
  const candidates = [...REGISTRY.values()].filter(v => v.available && v.profile === profile
    && (!names || names.has(v.name)));
  const base = { profile, profileSpec: PDFX_PROFILES[profile], candidates: candidates.map(v => v.name),
    compliance: 'not-claimed', verapdfOnPath: verapdfOnPath(),
    note: '独立校验结果不自动升级 pdfxStatus；声称合规须显式落决议并留痕' };
  if (!candidates.length) return { ...base, status: 'skipped', reason: 'no-independent-validator',
    note: base.note + '；本环境未注入可用校验器，合规未验证' };
  const results = [];
  for (const v of candidates) {
    try {
      const r = v.validate(Buffer.from(bytes), { profile });
      const pass = r === true || (r && r.pass === true);
      results.push({ validator: v.name, version: v.version, status: pass ? 'pass' : 'fail',
        findings: r && typeof r === 'object' ? (r.findings || []) : [], detail: r && typeof r === 'object' ? (r.detail || null) : null });
    } catch (e) { results.push({ validator: v.name, version: v.version, status: 'error', detail: e.message }); }
  }
  const status = results.some(r => r.status === 'error') ? 'error'
    : results.every(r => r.status === 'pass') ? 'pass' : 'fail';
  return { ...base, status, results, independentVerification: { status, results },
    suggestedClaim: status === 'pass' ? 'independently-verified' : null };
}

/** 平台合规表：把「已验证 / 结构候选 / 未验证 / 不声称」一次性摊开，避免散落在报告里含糊其辞 */
export function platformComplianceTable(ctx = {}) {
  const rows = [
    ['psd', 'RGB/8-bit/PSD 双向', 'verified', 'ag-psd 写出 + 反编译报告'],
    ['pdf', '确定性 PDF 1.4 结构', 'verified', 'PyMuPDF 打开 + ghostscript 解析'],
    ['svg', '静态首帧一致性', 'verified', 'sharp 光栅化比对'],
    ['png', 'RGBA8 编解码往返', 'verified', '自写 PNG 编解码 + Pillow 可解析'],
    ['css', '四平台令牌导出', 'verified', 'Style Dictionary 5.8.1 实测矩阵'],
    ['tokens', 'DTCG 严格导出', 'verified', '受控枚举 / com.lac 扩展校验'],
    ['pptx', 'OOXML OPC 部件链', 'verified', 'python-pptx + ooxmlAudit'],
    ['lottie', 'spec 结构与缓动语义', 'verified', 'lottieAudit + 真实 lottie-web 播放冒烟与帧位移比对'],
    ['ui', '六决策面交互脚本', 'verified', 'ui-smoke.js 最小 DOM 冒烟'],
    ['validate', '外部工具链 SSIM 复算', 'verified', 'scikit-image 高斯加权 SSIM'],
    ['pdfx4', 'PDF/X-4 结构 17 项', 'structural', 'pdfx4Linter + OutputIntent + 字体子集'],
    ['pdfx1a', 'PDF/X-1a 结构 21 项', 'structural', 'pdfx1aLinter + CMYK ICC(prtr) + 去透明 + 全字体嵌入'],
    ['pdfx1a', 'PDF/X-1a 真实 RIP', 'verified', 'gs 栅格化与 CMYK 数值往返偏差有界（近似 GCR）'],
    ['pdfx1a', 'CMYK ICC A2B0 转换路径', 'verified', 'lcms buildTransform + gs ICCBased /N4 探针（CLUT 为近似模型）'],
    ['print', 'CMYK 总墨量 / 色域 / 出血', 'verified', 'printLinter 实测（GCR 近似换算）'],
    ['print', 'PDF/X-1a 合规', 'not-claimed', '结构候选已完成；仍需 veraPDF / Acrobat preflight 独立校验'],
    ['pdfx4', 'PDF/X-4 合规', 'not-claimed', '需 veraPDF / Acrobat preflight 独立校验'],
    ['sketch', 'Sketch 文档结构 9 项', 'structural', 'sketchAudit + zipfile CRC + pageRef 引用链'],
    ['sketch', 'Sketch 图层数值对齐', 'verified', 'bridgeSmoke：frame/文本与 poster.ir 逐项比对'],
    ['bridge', 'AE / Premiere 桥结构 8 项', 'structural', 'bridgeAudit + node --check + ElementTree'],
    ['bridge', '桥关键帧数值对齐', 'verified', 'setValueAtTime / xmeml keyframe 与 IR timeline 同源 + LINEAR'],
    ['exr', 'OpenEXR 1.7 结构 7 项', 'structural', 'exrAudit + 8 必需属性 + offset table 完整性'],
    ['exr', 'EXR 真实解码逐像素一致', 'verified', 'OpenCV(OpenEXR) + ImageMagick(OpenEXR 2.5.7)：maxΔ=0'],
    ['figma', 'Figma 插件桥结构 10 项', 'structural', 'figmaAudit + node --check + 节点树与 IR 数值对齐'],
    ['figma', 'Figma 桥语义路径/色板', 'verified', 'figmaSmoke 逐项比对 poster.ir；未在真实 Figma 导入'],
    ['semantics', '语义守恒矩阵 6 项', 'structural', 'semanticConservationMatrix + 6 道守恒不变量闸门'],
    ['semantics', '交付证据总账可复核', 'verified', 'evidenceLedger 盘上证据文件逐条对账 + 6 对哈希复算'],
    ['coverage', '规格覆盖矩阵 10 项', 'structural', 'specCoverage 章节锚点 → gate/断言/证据存在性校验（10 道闸门）'],
    ['coverage', '覆盖失真变异属性测试', 'verified', 'fuzzSpecCoverage 6 类变异零漏检 + 基线零误伤（48 组实证）'],
    ['generator-cas', '模型指纹级联失效', 'verified', 'GeneratorCAS + engineVersion 源码指纹'],
    ['sequence', 'timeline 序列帧', 'verified', 'frameIR 插值 + 帧哈希'],
  ];
  const pdfx = ctx.pdfxValidation || runPdfxValidation(Buffer.alloc(0));
  if (pdfx.status === 'pass') {
    const row = rows.find(r => r[0] === 'pdfx4' && r[2] === 'not-claimed');
    if (row) { row[2] = 'independently-verified'; row[3] = `独立校验器 ${pdfx.results.map(r => r.validator).join(',')} 通过；仍不自动声称合规`; }
  }
  const items = rows.map(([target, capability, status, evidence]) => ({ target, capability, status, evidence }));
  const counts = items.reduce((m, x) => (m[x.status] = (m[x.status] || 0) + 1, m), {});
  return { kind: 'lac/platform-compliance-table', version: '1.0', note: '状态为工程证据分级；independent-verified 不等于声称合规',
    profiles: PDFX_PROFILES, validators: listPdfxValidators(), pdfxValidation: {
      status: pdfx.status, reason: pdfx.reason || null, candidates: pdfx.candidates, verapdfOnPath: pdfx.verapdfOnPath },
    items, counts, hash: hashJson(items) };
}
