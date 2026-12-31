/**
 * 决策面 HTML 客户端脚本冒烟：零依赖，用最小 DOM mock 在 vm 中真实执行 <script>，
 * 断言六个决策面与审计时间线渲染不抛错、且交互协议可产出决议。
 * 只验字符串是否包含 id 的检查无法覆盖这类运行时错误。
 */
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';

function mockDom() {
  const store = new Map();
  const el = (sel) => {
    if (!store.has(sel)) store.set(sel, {
      innerHTML: '', textContent: '', value: '', dataset: {}, style: {}, onclick: null,
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      closest() { return { dataset: {}, remove() {} }; }, remove() {},
      getBoundingClientRect() { return { left: 0, top: 0, width: 240, height: 126 }; },
      click() {},
    });
    return store.get(sel);
  };
  const document = {
    querySelector: el,
    querySelectorAll: () => [],
    createElement: () => ({ click() {}, set href(v) {}, set download(v) {} }),
  };
  return { document, store, el };
}

/** 返回 { pass, checks, errors, htmlBytes } */
export function uiSmoke(html) {
  const m = /<script>([\s\S]*?)<\/script>/.exec(html);
  const checks = [], errors = [];
  const add = (name, v, detail = '') => { checks.push({ name, pass: !!v, detail }); if (!v) errors.push(name + (detail ? ': ' + detail : '')); };
  if (!m) return { pass: false, checks, errors: ['未找到 <script>'], htmlBytes: Buffer.byteLength(html) };
  const { document, store, el } = mockDom();
  const sandbox = {
    document, window: {}, console,
    Blob: class {}, URL: { createObjectURL: () => 'blob:mock' },
    alert: () => {}, Math, JSON, String, Number, Array, Object, Date,
  };
  try { runInNewContext(m[1], sandbox, { timeout: 5000 }); }
  catch (e) { return { pass: false, checks, errors: ['脚本抛错: ' + e.message], htmlBytes: Buffer.byteLength(html) }; }
  add('页面脚本无运行时异常', true);
  add('① 计划卡渲染', el('#steps').innerHTML.includes('step') || el('#steps').innerHTML.includes('hint'));
  add('② 变体网格渲染', el('#vgrid').innerHTML.includes('card'));
  add('③ 批注画布渲染', el('#alist').innerHTML.length > 0);
  add('④ 锁定面板渲染', el('#lpaths').innerHTML.length > 0 && el('#llist').innerHTML.length > 0);
  add('⑤ 令牌检视器渲染', el('#nlist').innerHTML.length > 0);
  add('⑥ 审批队列渲染', el('#qlist').innerHTML.length > 0 && el('#taste').textContent.length > 0);
  add('附录 审计时间线渲染', el('#astat').innerHTML.length > 0 && el('#atime').innerHTML.length > 0);
  add('决议计数器初始化', el('#count').textContent.includes('决议'));
  // 交互协议：新增约束 → 决议条数 +1
  const before = el('#count').textContent;
  el('#constraint').value = '不动文字';
  try { el('#addc').onclick?.(); } catch (e) { errors.push('addc.onclick 抛错: ' + e.message); }
  add('交互协议产生决议', el('#count').textContent !== before && el('#out').textContent.includes('plan'),
    `${before} → ${el('#count').textContent}`);
  add('无 Date()/Math.random 非确定源', !/Date\(|Math\.random/.test(m[1]));
  return { pass: errors.length === 0, checks, errors, htmlBytes: Buffer.byteLength(html),
    note: '最小 DOM mock 执行客户端脚本，非真实浏览器渲染' };
}

/** 直接对交付包中的 decision-center.html 跑冒烟 */
export function smokeFile(path) { return uiSmoke(readFileSync(path, 'utf8')); }
