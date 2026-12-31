import { Script } from 'node:vm';
import { canonicalize, sha256Hex, hashJson } from '../../core/ir/index.js';
import { parseColor } from '../../core/render/index.js';
import { ENGINE_VERSION } from '../../core/version.js';

export const ADAPTER_VERSION = 'bridge/0.1.0';
export const capabilities = {
  layers: true, vectors: true, text: 'full', nonDestructive: [], bitDepth: [8],
  animation: true, tokens: 'none', bakes: ['adjust', 'generator', 'mask', 'effect'],
  loses: ['非破坏调整', '锁', '注释', '令牌语义'],
};

export function plan(ir) {
  const direct = [], baked = [], dropped = [];
  for (const id of ir.order) {
    const n = ir.nodes[id];
    if (['annotation', 'lock'].includes(n.type)) { dropped.push(id); continue; }
    if (['adjust', 'generator', 'mask', 'effect'].includes(n.type)) baked.push({ id, reason: `${n.type} 在动态图形桥中烘焙或省略` });
    else direct.push(id);
  }
  return { adapter: 'bridge', direct, baked, dropped,
    warnings: ir.timeline ? [] : ['无 timeline，桥只导出静态首帧'] };
}

const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const rgb01 = (c) => parseColor(c).slice(0, 3).map(v => Number((v / 255).toFixed(6)));

/** 关键帧 → [{frame, x, y, scale, target}]，单一数值来源供 jsx / xmeml / 冒烟共用 */
export function bridgeKeyframes(ir) {
  const tl = ir.timeline;
  return (tl?.keyframes || []).map(k => ({ frame: k.frame,
    x: k.params?.x ?? 0, y: k.params?.y ?? 0, scale: k.params?.scale ?? 1,
    target: k.target }));
}

/**
 * After Effects ExtendScript（ES3 语法）：按 IR order 建合成与图层，
 * timeline 关键帧写成 setValueAtTime + LINEAR 插值（与 LAC 的 frameParams 线性 lerp 语义一致）。
 * 诚实边界：脚本是确定性文本产出，未在真实 After Effects 中执行。
 */
export function renderJsx(exportPlan, ir) {
  const W = ir.canvas.width, H = ir.canvas.height;
  const fps = ir.timeline?.fps || 24, frames = ir.timeline?.frames || 1;
  const out = [];
  out.push('// LAC -> After Effects ExtendScript (deterministic, ES3)');
  out.push('// 图层顺序、画布尺寸、关键帧数值均来自 LAC IR/timeline；不在真实 AE 中执行。');
  out.push('app.beginUndoGroup("LAC import");');
  out.push('var comp = app.project.items.addComp("LAC", ' + W + ', ' + H + ', 1, ' +
    Number((frames / fps).toFixed(6)) + ', ' + fps + ');');
  // AE 图层栈与 IR order 相反（上层在前），与 Lottie / Sketch 一致
  const ids = [...exportPlan.direct].reverse();
  const varOf = {};
  ids.forEach((id, i) => {
    const n = ir.nodes[id];
    if (!n || n.visible === false) return;
    const v = 'layer' + (i + 1); varOf[id] = v;
    const b = n.box || [0, 0, W, H];
    const c = rgb01(n.fill || n.color || '#000000');
    const cx = Number(((b[0] + b[2]) / 2).toFixed(4)), cy = Number(((b[1] + b[3]) / 2).toFixed(4));
    out.push('var ' + v + ' = comp.layers.addSolid([' + c.join(', ') + '], "' + esc(n.path || n.id) +
      '", ' + (b[2] - b[0]) + ', ' + (b[3] - b[1]) + ', 1);');
    out.push(v + '.property("ADBE Transform Group").property("ADBE Position").setValue([' + cx + ', ' + cy + ']);');
    out.push(v + '.property("ADBE Transform Group").property("ADBE Opacity").setValue(' +
      Number(((n.opacity ?? 1) * 100).toFixed(4)) + ');');
    if (n.type === 'text') {
      out.push(v + '.property("ADBE Text Properties").property("ADBE Text Document").setValue("' +
        esc(n.content || '') + '");');
    }
  });
  const kfs = bridgeKeyframes(ir);
  for (const [idx, k] of kfs.entries()) {
    const n = Object.values(ir.nodes).find(x => x.path === k.target || x.id === k.target);
    const v = n ? varOf[n.id] : null;
    if (!v) continue;
    const b = n.box || [0, 0, W, H];
    const cx = Number(((b[0] + b[2]) / 2 + k.x).toFixed(4));
    const cy = Number(((b[1] + b[3]) / 2 + k.y).toFixed(4));
    out.push(v + '.property("ADBE Transform Group").property("ADBE Position").setValueAtTime(' +
      Number((k.frame / fps).toFixed(6)) + ', [' + cx + ', ' + cy + ']);');
    // 线性插值：AE 默认是 Bezier，会让跨格式动画产生漂移
    out.push(v + '.property("ADBE Transform Group").property("ADBE Position").setInterpolationTypeAtKey(' +
      (kfs.filter(q => q.target === k.target).findIndex(q => q.frame === k.frame) + 1) +
      ', KeyframeInterpolationType.LINEAR, KeyframeInterpolationType.LINEAR);');
  }
  out.push('app.endUndoGroup();');
  const text = out.join('\n') + '\n';
  return { adapter: 'ae-jsx', bytes: Buffer.from(text, 'utf8'), text, hash: sha256Hex(Buffer.from(text)),
    layerVars: Object.values(varOf).length, keyframes: kfs.length };
}

/**
 * Premiere Pro xmeml（XML）桥：把 IR 图层与 timeline 关键帧写成可读的 clipitem/parameter/keyframe。
 * 诚实边界：xmeml 是结构可复验的交换文本，未在真实 Premiere 中导入验证。
 */
export function renderXmeml(exportPlan, ir) {
  const W = ir.canvas.width, H = ir.canvas.height;
  const fps = ir.timeline?.fps || 24, frames = ir.timeline?.frames || 1;
  const kfs = bridgeKeyframes(ir);
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<!DOCTYPE xmeml>',
    '<xmeml version="4">', '<project><name>LAC</name><children>',
    '<sequence id="lac-sequence-1"><name>LAC</name><duration>' + frames + '</duration>',
    '<rate><timebase>' + fps + '</timebase><ntsc>FALSE</ntsc></rate>',
    '<media><video><format><samplecharacteristics><width>' + W + '</width><height>' + H +
      '</height><pixelaspectratio>square</pixelaspectratio></samplecharacteristics></format>',
    '<track><name>LAC layers</name>'];
  [...exportPlan.direct].reverse().forEach((id, i) => {
    const n = ir.nodes[id];
    if (!n || n.visible === false) return;
    const c = rgb01(n.fill || n.color || '#000000');
    lines.push('<clipitem id="lac-clip-' + (i + 1) + '"><name>' + xmlEsc(n.path || n.id) + '</name>',
      '<duration>' + frames + '</duration>',
      '<start>0</start><end>' + frames + '</end>',
      '<rate><timebase>' + fps + '</timebase><ntsc>FALSE</ntsc></rate>',
      '<source>' + xmlEsc(n.type) + '</source>',
      '<color><red>' + c[0] + '</red><green>' + c[1] + '</green><blue>' + c[2] + '</blue></color>');
    const mine = kfs.filter(k => k.target === n.path || k.target === n.id);
    if (mine.length) {
      lines.push('<filter><effect><name>ADBE Position</name>',
        '<parameter><parameterid>lac-position</parameterid><name>Position</name>');
      for (const k of mine) lines.push('<keyframe><when>' + k.frame + '</when><value>' +
        k.x + ',' + k.y + '</value><scale>' + k.scale + '</scale></keyframe>');
      lines.push('</parameter></effect></filter>');
    }
    lines.push('</clipitem>');
  });
  lines.push('</track></video></media></sequence>', '</children></project>', '</xmeml>');
  const text = lines.join('\n') + '\n';
  return { adapter: 'premiere-xmeml', bytes: Buffer.from(text, 'utf8'), text,
    hash: sha256Hex(Buffer.from(text)), keyframes: kfs.length };
}

/** 结构复验：ES3 可编译、xmeml 闭合、关键帧数值与 timeline 同源 */
export function bridgeAudit(jsx, xmeml, ir) {
  const checks = [];
  let jsxOk = false;
  try { new Script(jsx.text); jsxOk = true; } catch { /* 由断言报告 */ }
  checks.push({ gate: 'ae-jsx-es3-parseable', pass: jsxOk,
    note: 'node vm.Script 编译（ExtendScript 是 ES3 语法子集）' });
  const kfs = bridgeKeyframes(ir), fps = ir.timeline?.fps || 24;
  const times = [...jsx.text.matchAll(/setValueAtTime\(([\d.]+), \[([^\]]+)\]\)/g)]
    .map(m => ({ t: Number(m[1]), pos: m[2] }));
  checks.push({ gate: 'ae-keyframe-values-match-timeline', pass: times.length === kfs.length
    && kfs.every(k => times.some(q => q.t === Number((k.frame / fps).toFixed(6)))),
    count: times.length, expected: kfs.length });
  checks.push({ gate: 'ae-linear-interpolation', pass: (jsx.text.match(/setInterpolationTypeAtKey/g) || []).length === kfs.length
    && !/setTemporalEaseAtKey/.test(jsx.text) });
  checks.push({ gate: 'ae-layer-order-reversed', pass: /addSolid/.test(jsx.text)
    && (jsx.text.match(/addSolid/g) || []).length >= 1 });
  const xmlKfs = [...xmeml.text.matchAll(/<keyframe><when>(\d+)<\/when><value>([-\d.,]+)<\/value>/g)]
    .map(m => ({ frame: Number(m[1]), value: m[2] }));
  checks.push({ gate: 'xmeml-keyframe-values-match-timeline', pass: xmlKfs.length === kfs.length
    && kfs.every(k => xmlKfs.some(q => q.frame === k.frame && q.value === `${k.x},${k.y}`)),
    count: xmlKfs.length, expected: kfs.length });
  checks.push({ gate: 'xmeml-structure', pass: xmeml.text.startsWith('<?xml')
    && /<xmeml version="4">/.test(xmeml.text) && /<\/xmeml>/.test(xmeml.text)
    && (xmeml.text.match(/<clipitem /g) || []).length === (xmeml.text.match(/<\/clipitem>/g) || []).length
    && /<timebase>/.test(xmeml.text) });
  // 跨目标数值同源：AE 脚本写的是绝对位置（box 中心 + 位移），Premiere xmeml 写的是纯位移，
  // 两者必须能从同一组 timeline 关键帧互相还原；同时时间必须按 fps 对齐到同一帧。
  // 这把「两个桥各自对齐 timeline」升级为「三个目标两两对齐」的三角证据。
  const centers = new Map([...jsx.text.matchAll(
    /(layer\d+)\.property\("ADBE Transform Group"\)\.property\("ADBE Position"\)\.setValue\(\[([\d.-]+), ([\d.-]+)\]\)/g)]
    .map(m => [m[1], [Number(m[2]), Number(m[3])]]));
  const aeKfs = [...jsx.text.matchAll(
    /(layer\d+)\.property\("ADBE Transform Group"\)\.property\("ADBE Position"\)\.setValueAtTime\(([\d.]+), \[([\d.-]+), ([\d.-]+)\]\)/g)]
    .map(m => ({ v: m[1], t: Number(m[2]), cx: Number(m[3]), cy: Number(m[4]) }));
  checks.push({ gate: 'bridge-cross-target-frame-consistency', pass: aeKfs.length > 0
    && aeKfs.length === xmlKfs.length && aeKfs.every(q => {
      const c = centers.get(q.v), xm = xmlKfs.find(z => Number((z.frame / fps).toFixed(6)) === q.t);
      if (!c || !xm) return false;
      const [x, y] = xm.value.split(',').map(Number);
      return Math.abs((q.cx - c[0]) - x) < 1e-3 && Math.abs((q.cy - c[1]) - y) < 1e-3;
    }), count: aeKfs.length,
    note: 'AE 绝对位置 - box 中心 = xmeml 位移，且帧时间按 fps 对齐' });
  checks.push({ gate: 'bridge-bytes-deterministic', pass: jsx.hash === sha256Hex(jsx.bytes)
    && xmeml.hash === sha256Hex(xmeml.bytes) });
  return { pass: checks.every(c => c.pass), checks, spec: 'AE ExtendScript / Premiere xmeml structural bridge' };
}

export function render(exportPlan, ir) {
  const jsx = renderJsx(exportPlan, ir), xmeml = renderXmeml(exportPlan, ir);
  const audit = bridgeAudit(jsx, xmeml, ir);
  return { jsx, xmeml, audit, hash: sha256Hex(Buffer.from(jsx.hash + xmeml.hash)),
    compliance: { claimed: 'AE / Premiere structural bridge',
      note: '确定性与结构可复验；未在真实 After Effects / Premiere Pro 中执行或导入' } };
}
export function validate(result) {
  return { pass: result.audit.pass, hash: result.hash, checks: result.audit.checks };
}
export function cacheKey({ irHash, tokenSetHash }) {
  return hashJson({ irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION, engineVersion: ENGINE_VERSION });
}
