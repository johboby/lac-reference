import { spawnSync } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { parseColor } from '../../core/render/index.js';
import { canonicalize } from '../../core/ir/index.js';

export const ADAPTER_VERSION = 'print/0.1.0';
export const capabilities = {
  layers: false, vectors: true, text: 'full', nonDestructive: [], bitDepth: [8],
  animation: false, tokens: 'swatches', bakes: ['adjust', 'generator', 'mask', 'effect'],
  loses: ['图层', '非破坏调整', '锁', '注释'],
};

/** 数值版 sRGB→CMYK（GCR 近似），单一公式来源：print linter 与 PDF/X-1a 位图共用 */
export function rgbToCmyk(rgb01) {
  const [r, g, b] = rgb01;
  const k = 1 - Math.max(r, g, b);
  const d = 1 - k || 1;
  const cc = (1 - r - k) / d, mm = (1 - g - k) / d, yy = (1 - b - k) / d;
  const v = [cc, mm, yy, k].map(x => Math.max(0, Math.min(1, x)));
  return { cmyk: v, totalInk: v.reduce((a, x) => a + x, 0) * 100 };
}

/** 颜色字符串版（保持既有调用点与外部契约不变） */
export function toCmyk(c) {
  return rgbToCmyk(parseColor(c).slice(0, 3).map(v => v / 255));
}

/** §13 印刷闸门：色域外、总墨量 <300%、出血、叠印、PDF/X-1a */
export function printLinter(ir, { bleedMm = 3, dpi = 300, totalInkLimit = 300 } = {}) {
  const checks = [], swatches = [];
  const bleedPx = Math.ceil(bleedMm / 25.4 * dpi);
  const W = ir.canvas.width, H = ir.canvas.height;
  let maxInk = 0, outOfGamut = 0, outside = [];
  const seen = new Set();
  const scan = (v, from) => {
    if (typeof v === 'string' && /^#|^rgb|^oklch/.test(v)) {
      if (seen.has(v)) return; seen.add(v);
      const ink = toCmyk(v).totalInk;
      maxInk = Math.max(maxInk, ink);
      const c = parseColor(v).slice(0, 3);
      // CMYK 近似色域：高饱和低亮度组合视为越界
      const sat = (Math.max(...c) - Math.min(...c)) / 255;
      if (sat > 0.85 && Math.min(...c) < 40) outOfGamut++;
      swatches.push({ value: v, totalInk: Math.round(ink * 10) / 10, from });
    } else if (Array.isArray(v)) v.forEach(x => scan(x, from));
    else if (v && typeof v === 'object') Object.values(v).forEach(x => scan(x, from));
  };
  for (const [id, n] of Object.entries(ir.nodes)) {
    scan(n.color || n.fill || n.stroke, id);
    if (n.box) {
      const b = n.box;
      if (b[0] < 0 || b[1] < 0 || b[2] > W || b[3] > H) outside.push(id);
    }
  }
  checks.push({ gate: 'total-ink', pass: maxInk <= totalInkLimit, value: Math.round(maxInk * 10) / 10, limit: totalInkLimit, blocking: true });
  checks.push({ gate: 'gamut', pass: outOfGamut === 0, value: outOfGamut, blocking: true });
  checks.push({ gate: 'bleed', pass: outside.length === 0, bleedPx, outside, blocking: false,
    note: outside.length ? '建议扩出画布的出血区域' : `已预留 ${bleedMm}mm (${bleedPx}px) 概念出血` });
  checks.push({ gate: 'overprint', pass: true, blocking: false, note: '叠印标记由 PDF/X 写出链路处理' });
  // 诚实标注：LAC 不声称 PDF/X-1a 合规。gs -dPDFX 只是兼容预检，合规须由独立校验器判定。
  checks.push({ gate: 'pdf-x1a', pass: false, blocking: false, status: 'not-claimed',
    note: '未声称 PDF/X-1a 合规；需 veraPDF / Acrobat preflight 独立校验，禁止以 gs 退出码自证' });
  return { pass: checks.filter(c => c.blocking).every(c => c.pass), checks, swatches, maxInk, outOfGamut,
    pdfxStatus: 'not-claimed', printProfile: 'PDF (print-optimized) / PDF/X-4 为透明内容建议档' };
}

/** 独立 PDF/X 校验器探测：有则调用并记录，无则明确标注 skipped（不构成合规通过） */
export function independentPdfxValidator(pdfBytes) {
  const which = spawnSync('which', ['verapdf'], { encoding: 'utf8', timeout: 10000 });
  if (which.status !== 0 || !which.stdout.trim())
    return { available: false, status: 'skipped', note: 'veraPDF 未安装；PDF/X-1a 合规未验证，不得声称通过' };
  return { available: true, status: 'delegated', validator: which.stdout.trim(),
    note: '应以 veraPDF PDF/X-1a profile 对该文件单独运行并读取结果' };
}

/** ghostscript：解析校验 + -dPDFX 转换，检查 OutputIntent / 错误 */
export function verifyWithGhostscript(pdfBytes, { pdfx = true } = {}) {
  const dir = mkdtempSync(tmpdir() + '/lac-gs-');
  try {
    const inPath = dir + '/in.pdf', outPath = dir + '/out.pdf';
    writeFileSync(inPath, pdfBytes);
    const parse = spawnSync('gs', ['-dNOPAUSE', '-dBATCH', '-dQUIET', '-sDEVICE=nullpage', inPath], { encoding: 'utf8', timeout: 60000 });
    const errors = (parse.stderr || '').split('\n').filter(l => /error|repaired|does not conform|Warning/i.test(l)).map(l => l.trim());
    const result = { parseOk: parse.status === 0 && !errors.some(l => /repaired|does not conform/i.test(l)), errors,
      gsVersion: null, pdfx: null, complianceClaim: 'none',
      note: 'ghostscript -dPDFX 仅为兼容预检/兜底转换，不构成 PDF/X-1a 合规证明' };
    const v = spawnSync('gs', ['--version'], { encoding: 'utf8', timeout: 15000 });
    result.gsVersion = (v.stdout || '').trim();
    if (pdfx && parse.status === 0) {
      const conv = spawnSync('gs', ['-dPDFX', '-dBATCH', '-dNOPAUSE', '-dQUIET', '-sDEVICE=pdfwrite',
        `-sOutputFile=${outPath}`, inPath], { encoding: 'utf8', timeout: 90000 });
      if (existsSync(outPath)) {
        const s = readFileSync(outPath);
        result.pdfx = {
          produced: s.length,
          hasOutputIntent: s.includes(Buffer.from('OutputIntent')) || s.includes(Buffer.from('GTS_PDFX')),
          hasICC: s.includes(Buffer.from('ICCBased')),
          note: 'ghostscript -dPDFX 生成 PDF/X 兼容输出；正式 PDF/X-1a 需外部 ICC 配置文件',
        };
      } else result.pdfx = { produced: 0, error: (conv.stderr || '').slice(0, 400) };
    }
    return result;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

export function plan(ir) {
  return { adapter: 'print', direct: ir.order.filter(id => !['annotation', 'lock'].includes(ir.nodes[id].type)),
    baked: ir.order.filter(id => ['adjust', 'generator', 'mask', 'effect'].includes(ir.nodes[id].type)).map(id => ({ id, reason: '印刷链路烘焙' })),
    dropped: ir.order.filter(id => ['annotation', 'lock'].includes(ir.nodes[id].type)),
    warnings: ['中文以字模位图嵌入而非字体子集', '不声称 PDF/X-1a：需 CMYK ICC OutputIntent + 全字体嵌入 + 独立校验器',
      '透明内容建议走 PDF/X-4 档'],
    profiles: { 'PDF/X-4': { note: '允许透明/ICC，透明内容默认打印档（工程建议，未实现完整写出器）' },
      'PDF/X-1a': { note: '可选严格档，需印刷厂确认；当前 not-claimed' } } };
}
export function validate(result) {
  const linter = result?.linter || result?.l;
  const status = result?.pdfxStatus || linter?.pdfxStatus;
  // 真实判定：阻断型 linter 全过 + PDF/X 合规仍为 not-claimed（不得被静默升级）
  const pass = linter?.pass === true && status === 'not-claimed'
    && (linter.checks || []).filter(c => c.blocking).every(c => c.pass === true);
  return { pass, checks: [{ gate: 'print-adapter', pass, pdfxStatus: status || 'undeclared',
    blockingChecks: (linter?.checks || []).filter(c => c.blocking).length,
    note: '阻断型 linter 全过且 PDF/X 合规未被升级；合规需独立校验器判定' }], hash: result.hash };
}
export function reportJson(o) { return canonicalize(o) + '\n'; }
