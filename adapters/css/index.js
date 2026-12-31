import { hashJson } from '../../core/ir/index.js';

export const ADAPTER_VERSION = 'css/0.1.0';
export const capabilities = {
  layers: false, vectors: false, text: 'none', nonDestructive: [], bitDepth: [8],
  animation: false, tokens: 'full', bakes: [], loses: ['像素', '图层', '蒙版'],
};
export function plan() { return { adapter: 'css', direct: ['$tokens'], baked: [], dropped: ['pixels'], warnings: [] }; }

const cssName = (p) => '--' + p.replace(/\./g, '-');
const fmt = (v) => typeof v === 'object' ? JSON.stringify(v) : String(v);
const dim = (s) => /^\d+(\.\d+)?(px|rem|em)$/.test(String(s)) ? String(s) : String(s);

export function render(exportPlan, tokens, tokenSet) {
  const flat = tokens.flat(tokenSet);
  const vars = Object.values(flat).map(t => `  ${cssName(t.path)}: ${dim(fmt(tokens.resolve(t.path, tokenSet)))};`).join('\n');
  const css = `:root {\n${vars}\n}\n`;
  const groups = {};
  for (const t of Object.values(flat)) {
    const parts = t.path.split('.');
    let cur = groups;
    for (const p of parts.slice(0, -1)) { cur[p] = cur[p] || {}; cur = cur[p]; }
    cur[parts.at(-1)] = fmt(tokens.resolve(t.path, tokenSet));
  }
  const tailwind = `/** @type {import('tailwindcss').Config} */\nmodule.exports = {\n  theme: { extend: ${JSON.stringify({ colors: groups.color || {}, spacing: groups.space || {} }, null, 2)} },\n};\n`;
  const android = `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n${Object.values(flat).filter(t => t.$type === 'color').map(t => `  <color name="${t.path.replace(/\./g, '_')}">${String(tokens.resolve(t.path, tokenSet)).replace(/^#/, '#')}</color>`).join('\n')}\n</resources>\n`;
  const swift = `import SwiftUI\n\nextension Color {\n${Object.values(flat).filter(t => t.$type === 'color').map(t => `  static let ${t.path.replace(/\./g, '_')} = Color(red: 0, green: 0, blue: 0) // ${tokens.resolve(t.path, tokenSet)}`).join('\n')}\n}\n`;
  return {
    adapter: 'css',
    files: { 'tokens.css': css, 'tailwind.config.js': tailwind, 'colors.xml': android, 'LACColors.swift': swift },
    hash: hashJson({ css, tailwind, android, swift }),
  };
}

export function validate(result, naming) {
  return { pass: naming?.pass !== false, checks: [{ gate: 'token-naming', pass: naming?.pass !== false, bad: naming?.bad || [] }], hash: result.hash };
}
