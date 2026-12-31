import { Script } from 'node:vm';
import { canonicalize, sha256Hex, hashJson } from '../../core/ir/index.js';
import { parseColor } from '../../core/render/index.js';
import { ENGINE_VERSION } from '../../core/version.js';

export const ADAPTER_VERSION = 'figma/0.1.0';
export const capabilities = {
  layers: true, vectors: true, text: 'full', nonDestructive: [], bitDepth: [8],
  animation: false, tokens: 'swatches', bakes: ['adjust', 'generator', 'mask', 'effect'],
  loses: ['timeline', '非破坏调整', '锁', '注释', '令牌语义（仅导出为色板）'],
};

export function plan(ir) {
  const direct = [], baked = [], dropped = [];
  for (const id of ir.order) {
    const n = ir.nodes[id];
    if (['annotation', 'lock'].includes(n.type)) { dropped.push(id); continue; }
    if (['adjust', 'generator', 'mask', 'effect'].includes(n.type)) baked.push({ id, reason: `${n.type} 在 Figma 桥中烘焙或省略` });
    else direct.push(id);
  }
  return { adapter: 'figma', direct, baked, dropped,
    warnings: ir.timeline ? ['timeline 不由 Figma 承载；动画走 Lottie / AE 桥'] : [] };
}

const esc = (s) => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const rgb01 = (c) => parseColor(c).slice(0, 3).map(v => Number((v / 255).toFixed(6)));

/** 节点树：Figma Plugin API 可复用的最小描述（不是 .fig 私有二进制格式） */
export function figmaNodes(exportPlan, ir) {
  const W = ir.canvas.width, H = ir.canvas.height;
  // Figma 图层栈上层在前，与 Sketch / Lottie / AE 一致
  return [...exportPlan.direct].reverse().map(id => {
    const n = ir.nodes[id];
    if (!n || n.visible === false) return null;
    const b = n.box || [0, 0, W, H];
    const c = rgb01(n.fill || n.color || '#000000');
    const node = {
      figmaType: n.type === 'text' ? 'TEXT' : 'RECTANGLE',
      name: n.path || n.id,
      x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1],
      opacity: n.opacity ?? 1, visible: n.visible !== false,
      fills: [{ type: 'SOLID', color: { r: c[0], g: c[1], b: c[2] }, opacity: 1 }],
      semanticPath: n.path || n.id,
    };
    if (n.type === 'text') Object.assign(node, {
      characters: String(n.content || ''), fontSize: n.size || 16,
      fontName: { family: 'Inter', style: 'Regular' },
    });
    return node;
  }).filter(Boolean);
}

/**
 * 可在 Figma 插件沙箱执行的确定性脚本（ES2017，node --check 可编译）。
 * 用 figma.createFrame / createRectangle / createText / loadFontAsync 把节点树落地；
 * 数值全部来自 IR，不引入随机源。诚实边界：未在真实 Figma 中导入执行。
 */
export function figmaScript(nodes, ir) {
  const W = ir.canvas.width, H = ir.canvas.height;
  const out = [];
  out.push('// LAC -> Figma plugin bridge (deterministic; not executed in real Figma)');
  out.push('// 节点顺序、画布尺寸、颜色与文本均来自 LAC IR；语义路径保留在 node.name。');
  out.push('async function main() {');
  out.push('  await figma.loadFontAsync({ family: "Inter", style: "Regular" });');
  out.push('  const frame = figma.createFrame();');
  out.push('  frame.name = "LAC ' + esc(ir.id || 'poster') + '";');
  out.push('  frame.resize(' + W + ', ' + H + ');');
  out.push('  const nodes = [');
  for (const n of nodes) {
    out.push('    { t: "' + n.figmaType + '", name: "' + esc(n.name) + '", x: ' + n.x + ', y: ' + n.y +
      ', w: ' + n.width + ', h: ' + n.height + ', o: ' + n.opacity +
      ', c: [' + n.fills[0].color.r + ', ' + n.fills[0].color.g + ', ' + n.fills[0].color.b + ']' +
      (n.characters !== undefined ? ', s: "' + esc(n.characters) + '", fs: ' + n.fontSize : '') + ' },');
  }
  out.push('  ];');
  out.push('  for (const d of nodes) {');
  out.push('    const node = d.t === "TEXT" ? figma.createText() : figma.createRectangle();');
  out.push('    node.name = d.name;');
  out.push('    node.resize(d.w, d.h);');
  out.push('    node.x = d.x; node.y = d.y;');
  out.push('    node.opacity = d.o;');
  out.push('    node.fills = [{ type: "SOLID", color: { r: d.c[0], g: d.c[1], b: d.c[2] } }];');
  out.push('    if (d.t === "TEXT") { node.characters = d.s; node.fontSize = d.fs; }');
  out.push('    frame.appendChild(node);');
  out.push('  }');
  out.push('  figma.currentPage.appendChild(frame);');
  out.push('  figma.viewport.scrollAndZoomIntoView([frame]);');
  out.push('}');
  out.push('main();');
  return out.join('\n') + '\n';
}

export function render(exportPlan, ir, tokens = null, tokenSet = null) {
  const nodes = figmaNodes(exportPlan, ir);
  const script = figmaScript(nodes, ir);
  const swatches = tokens ? Object.entries(tokens.flat(tokenSet)).filter(([, v]) =>
    v && v.$type === 'color' && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(v.$value || ''))
    .map(([k, v]) => ({ name: k, hex: v.$value.toUpperCase(), color: rgb01(v.$value) }))
    .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) : [];
  const tree = {
    kind: 'lac/figma-bridge', version: '1.0', adapter: ADAPTER_VERSION,
    canvas: { width: ir.canvas.width, height: ir.canvas.height },
    frameName: 'LAC ' + (ir.id || 'poster'),
    nodes, swatches,
    timeline: null,
    note: 'Figma 插件桥节点树；timeline 不由 Figma 承载，动画走 Lottie / AE 桥',
  };
  const treeBytes = Buffer.from(canonicalize(tree) + '\n', 'utf8');
  const scriptBytes = Buffer.from(script, 'utf8');
  const audit = figmaAudit({ tree, script, treeBytes, scriptBytes });
  return { adapter: 'figma', tree, script, treeBytes, scriptBytes, audit,
    hash: sha256Hex(Buffer.from(sha256Hex(treeBytes) + sha256Hex(scriptBytes))),
    compliance: { claimed: 'Figma plugin bridge (structural candidate)',
      note: '可由 node --check / JSON 复验的确定性脚本与节点树；不是 .fig 私有格式，未在真实 Figma 中导入执行' } };
}

/** 结构预检：脚本可编译、API 面、节点数值/语义路径/颜色/文本与 IR 同源 */
export function figmaAudit(result) {
  const { tree, script, treeBytes, scriptBytes } = result;
  const checks = [];
  let parseOk = false;
  try { new Script(script); parseOk = true; } catch { /* 由断言报告 */ }
  checks.push({ gate: 'figma-script-parseable', pass: parseOk,
    note: 'node vm.Script 编译（Figma 插件沙箱支持 ES2017 async/await）' });
  const apis = ['figma.loadFontAsync', 'figma.createFrame', 'figma.createRectangle',
    'figma.createText', 'figma.currentPage.appendChild', 'figma.viewport.scrollAndZoomIntoView'];
  checks.push({ gate: 'figma-script-api-surface', pass: apis.every(a => script.includes(a))
    && /async function main\(\)/.test(script) && /main\(\);/.test(script), count: apis.length });
  const ns = tree.nodes || [];
  checks.push({ gate: 'figma-node-count', pass: ns.length > 0
    && script.includes('const nodes = [') && (script.match(/\{ t: "/g) || []).length === ns.length,
    count: ns.length });
  checks.push({ gate: 'figma-frame-values', pass: ns.every(n =>
    Number.isFinite(n.x) && Number.isFinite(n.y) && n.width > 0 && n.height > 0)
    && script.includes('frame.resize(' + tree.canvas.width + ', ' + tree.canvas.height + ')') });
  checks.push({ gate: 'figma-semantic-path-layers', pass: ns.length > 0
    && ns.every(n => typeof n.name === 'string' && n.name.startsWith('/') && n.semanticPath === n.name)
    && ns.every(n => script.includes('name: "' + esc(n.name) + '"')) });
  checks.push({ gate: 'figma-color-normalized', pass: ns.every(n => n.fills?.length === 1
    && n.fills[0].type === 'SOLID' && ['r', 'g', 'b'].every(k =>
      typeof n.fills[0].color[k] === 'number' && n.fills[0].color[k] >= 0 && n.fills[0].color[k] <= 1)) });
  const texts = ns.filter(n => n.figmaType === 'TEXT');
  checks.push({ gate: 'figma-text-characters', pass: texts.length > 0
    && texts.every(n => typeof n.characters === 'string' && n.fontSize > 0
      && n.fontName?.family === 'Inter' && script.includes('s: "' + esc(n.characters) + '"')) });
  checks.push({ gate: 'figma-script-values-match-tree', pass: ns.every(n => {
    const c = n.fills[0].color;
    return script.includes('x: ' + n.x + ', y: ' + n.y + ', w: ' + n.width + ', h: ' + n.height)
      && script.includes('c: [' + c.r + ', ' + c.g + ', ' + c.b + ']');
  }) });
  // frame.name 可能带 "timeline" 字样（IR id），不能拿任意字符串匹配当动画证据；
  // 检查的是脚本里是否真的承载了时间轴/关键帧 API。
  checks.push({ gate: 'figma-timeline-not-claimed', pass: tree.timeline === null
    && !/keyframe|setValueAtTime|goToAndStop|createAnimation/i.test(script)
    && /timeline 不由 Figma 承载/.test(tree.note) });
  checks.push({ gate: 'figma-bytes-deterministic', pass: sha256Hex(treeBytes) === sha256Hex(Buffer.from(canonicalize(tree) + '\n'))
    && sha256Hex(scriptBytes) === sha256Hex(Buffer.from(script)) });
  return { pass: checks.every(c => c.pass), checks, spec: 'Figma plugin bridge structural audit' };
}

export function validate(result) {
  return { pass: result.audit.pass, hash: result.hash, checks: result.audit.checks, figmaAudit: result.audit };
}
export function cacheKey({ irHash, tokenSetHash }) {
  return hashJson({ irHash, tokenSetHash, adapterVersion: ADAPTER_VERSION, engineVersion: ENGINE_VERSION });
}
