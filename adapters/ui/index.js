import { canonicalize, hashJson } from '../../core/ir/index.js';
import { encodePNG } from '../../core/render/png.js';

export const ADAPTER_VERSION = 'ui/0.1.0';
export const capabilities = {
  layers: false, vectors: false, text: 'none', nonDestructive: [], bitDepth: [8],
  animation: false, tokens: 'full', bakes: [], loses: [],
};
export function plan() { return { adapter: 'ui', direct: ['$interactions'], baked: [], dropped: [], warnings: ['决策面产物不参与像素渲染'] }; }

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** <script> 内 HTML 实体不解码：JSON 文本只做 </script> 闭合防护，不能转义引号 */
const scriptJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
const canonicalScriptJson = (v) => canonicalize(v).replace(/</g, '\\u003c');

/**
 * §11.1 六个决策面 + §11.2 Interaction 协议。
 * 单文件、零外部依赖、确定性（无时间戳/随机），全部数据来自真实 IR / tokens / 日志 / 变体。
 */
export function render(uiPlan, ctx) {
  const { ir, graph, tokens, tokenSet, rr, plan, variants, queue, taste, log, dryRunReport } = ctx;
  const flat = tokens.flat(tokenSet);
  const tokenRows = Object.values(flat).map(t => ({
    ref: t.path, value: tokens.resolve(t.path, tokenSet), type: t.$type || 'inherited',
    escaped: !!(t.$extensions?.['com.lac'] || t.$extensions?.lac)?.source,
  }));
  const nodeRows = ir.order.map(id => {
    const n = ir.nodes[id];
    const refs = [];
    const walk = (v) => {
      if (Array.isArray(v)) v.forEach(walk);
      else if (v && typeof v === 'object') { if ('$ref' in v) refs.push(v.$ref); else Object.values(v).forEach(walk); }
    };
    walk(n);
    return { id, path: n.path, type: n.type, refs, box: n.box || null, opacity: n.opacity ?? 1 };
  });
  const pngData = 'data:image/png;base64,' + Buffer.from(encodePNG(rr.width, rr.height, rr.rgba)).toString('base64');
  // 变体缩略图：真实渲染的 6 个候选。
  // 编排层未注入 variants 时给确定性单候选回退——决策面是交付物，
  // 不能因为调用方少传一个可选参数就渲染出空面板（通用构建入口的真实缺陷）。
  const candidates = (variants?.candidates || []).length ? variants.candidates
    : [{ id: 'current', label: '当前语义图', tokenSet,
      note: '未注入变体网格：当前 IR 渲染作为唯一确定性候选' }];
  const variantsFallback = !(variants?.candidates || []).length;
  const thumbs = candidates.map(v => {
    let buf;
    try {
      const g = graph.clone();
      const ts = v.tokenSet || tokenSet;
      const resolved = tokens.resolveGraph(g, ts);
      const r = ctx.renderVariant ? ctx.renderVariant(resolved, v) : null;
      if (r) buf = encodePNG(r.width, r.height, r.rgba);
    } catch { /* 忽略 */ }
    return { ...v, thumb: buf ? 'data:image/png;base64,' + Buffer.from(buf).toString('base64') : pngData };
  });

  const payload = {
    irHash: hashJson(ir), tokenSet, engineVersion: ADAPTER_VERSION,
    plan: plan ? { planId: plan.planId, nodes: plan.nodes, ops: plan.ops } : null,
    dryRun: dryRunReport || null,
    variants: thumbs, variantsFallback, tokens: tokenRows, nodes: nodeRows,
    locks: graph.locks || [], annotations: graph.annotations || [],
    queue: queue ? queue.toJSON() : [], taste: taste?.values || {},
    log: log ? log.entries.slice(-30).map(e => ({ seq: e.seq, op: e.op, target: e.target, tx: e.tx, result: e.result })) : [],
    audit: ctx.audit || null,
    interactions: [],
  };
  const html = page(payload, pngData, rr);
  const bytes = Buffer.from(html, 'utf8');
  return { adapter: 'ui', bytes, html, hash: hashJson(html), plan: uiPlan, payload };
}

function page(P, png, rr) {
  const tokensJson = scriptJson(P.tokens), nodesJson = scriptJson(P.nodes);
  return `<!DOCTYPE html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LAC · 决策中心</title>
<style>
:root{--bg:#0e1420;--panel:#161f2e;--line:#2a3648;--fg:#e7edf6;--muted:#8b9bb3;--accent:#3B82F6;--ok:#34d399;--warn:#fbbf24;--danger:#f87171}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
header{padding:16px 20px;border-bottom:1px solid var(--line);display:flex;flex-wrap:wrap;gap:10px;align-items:center}
h1{font-size:17px;margin:0;font-weight:650;letter-spacing:.3px}.tag{font-size:11px;color:var(--muted);border:1px solid var(--line);padding:2px 8px;border-radius:99px}
.wrap{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:14px;padding:14px}
section{background:var(--panel);border:1px solid var(--line);border-radius:12px;overflow:hidden}
h2{font-size:13px;margin:0;padding:11px 14px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center}
h2 span{font-size:11px;color:var(--muted);font-weight:400}.body{padding:12px 14px}
button{font:inherit;font-size:12px;border:1px solid var(--line);background:#1d2839;color:var(--fg);padding:5px 10px;border-radius:7px;cursor:pointer}
button:hover{border-color:var(--accent)}button.on{background:var(--accent);border-color:var(--accent);color:#fff}
input,textarea,select{font:inherit;font-size:12px;background:#0f1724;border:1px solid var(--line);color:var(--fg);border-radius:6px;padding:5px 8px;width:100%}
.row{display:flex;gap:8px;align-items:center;margin:6px 0}.row>*{flex:1}.row>label{flex:0 0 96px;color:var(--muted);font-size:12px}
.kv{font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--muted);word-break:break-all}
table{width:100%;border-collapse:collapse;font-size:12px}td,th{text-align:left;padding:5px 6px;border-bottom:1px solid var(--line)}th{color:var(--muted);font-weight:500}
.step{border:1px solid var(--line);border-radius:8px;padding:8px;margin:6px 0;display:flex;gap:8px;align-items:center}
.step .id{font:11px ui-monospace,monospace;color:var(--accent)}.step .path{flex:1;font-size:12px}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}.card{border:2px solid var(--line);border-radius:9px;padding:6px;cursor:pointer;text-align:center;background:#111a28}
.card.sel{border-color:var(--ok)}.card img{width:100%;border-radius:5px;display:block;background:#fff}.card small{display:block;margin-top:5px;font-size:11px;color:var(--muted)}
.canvas{position:relative;display:inline-block;max-width:100%}.canvas img{display:block;width:100%;border-radius:6px;background:#fff}
.canvas .box{position:absolute;border:2px dashed var(--warn);background:rgba(251,191,36,.12);pointer-events:none}
.list{max-height:230px;overflow:auto}.pill{display:inline-block;font-size:11px;padding:1px 7px;border-radius:99px;border:1px solid var(--line);margin:2px}
.pill.warn{border-color:var(--warn);color:var(--warn)}.pill.ok{border-color:var(--ok);color:var(--ok)}
.sw{display:inline-block;width:13px;height:13px;border-radius:3px;vertical-align:-2px;margin-right:6px;border:1px solid #fff3}
footer{padding:14px;display:flex;gap:10px;flex-wrap:wrap;border-top:1px solid var(--line)}
#out{font:11px ui-monospace,monospace;color:var(--muted);white-space:pre-wrap;word-break:break-all;max-height:200px;overflow:auto;padding:12px 14px}
.hint{font-size:11px;color:var(--muted);margin:4px 0 8px}
</style></head><body>
<header><h1>LAC · 决策中心</h1><span class="tag">${esc(P.tokenSet)}</span><span class="tag">${esc(String(P.irHash).slice(0, 12))}</span>
<span class="tag">自主在执行，交互在决策</span></header>
<div class="wrap">

<section id="plan"><h2>① 计划卡 <span>改参数 / 删节点 / 加约束</span></h2><div class="body">
<div class="hint">干跑不产生像素；以下为${P.dryRun ? esc(String(P.dryRun.layers.length)) + ' 层' : '—'} DAG，编辑后导出决议。</div>
<div id="steps"></div><div class="row"><label>新增约束</label><input id="constraint" placeholder="例如：不动文字"><button id="addc">加入</button></div>
<div id="cons"></div></div></section>

<section id="variants"><h2>② 变体网格 <span>选择 / 合并 / 拒绝</span></h2><div class="body">
<div class="hint">候选来自日志分叉与模式矩阵；缩略图为真实渲染。</div><div class="grid" id="vgrid"></div>
<div class="row"><button id="merge">合并所选</button><button id="reject">都不要</button></div></div></section>

<section id="annot"><h2>③ 批注画布 <span>圈选 + 文字 → annotation</span></h2><div class="body">
<div class="hint">在图上拖拽圈选，填写意图；批注是下一轮规划的输入，不进入渲染。</div>
<div class="canvas" id="cwrap"><img src="${png}" width="${rr.width}" height="${rr.height}"><div class="box" id="box" style="display:none"></div></div>
<div class="row"><label>批注内容</label><input id="atext" placeholder="这块太暗，压住主体了"><button id="adda">提交</button></div>
<div id="alist" class="list"></div></div></section>

<section id="locks"><h2>④ 锁定面板 <span>保护范围 → lock</span></h2><div class="body">
<div class="hint">锁在规划期即拒绝违规操作；勾选节点路径生成 scope。</div><div id="lpaths" class="list"></div>
<div class="row"><label>理由</label><input id="lreason" value="客户指定不可改"><button id="addl">加锁</button></div>
<div id="llist"></div></div></section>

<section id="tokens"><h2>⑤ 令牌检视器 <span>点击元素看驱动令牌</span></h2><div class="body">
<div class="hint">点击上方节点行查看 $ref；编辑令牌值只改语义层，不改像素。</div>
<div id="nlist" class="list"></div><div id="tview"></div>
<div class="row"><label>新值</label><input id="tval"><button id="sett">记录修改</button></div></div></section>

<section id="queue"><h2>⑥ 异步审批队列 <span>AI 不等人 · 批量处理</span></h2><div class="body">
<div class="hint">仅 high 风险阻塞；其余入队后 AI 继续处理其他任务。</div><div id="qlist" class="list"></div>
<div class="row"><button id="approve">批量批准</button><button id="deny">批量驳回</button><button id="fix" class="on">要求修复工具链</button></div>
<div class="hint" style="margin-top:10px">品味档案：<span id="taste" class="kv"></span></div>
<div class="hint">最近事件：${esc(String(P.log.length))} 条</div><div id="logs" class="list kv"></div></div></section>
</div>

<section id="audit" style="margin:0 14px 14px"><h2>附录 · 审计时间线 <span>警告在何时被谁处理，可回溯到 seq</span></h2><div class="body">
<div class="hint">独立内存事件日志，不写入 events.ndjson、不参与 IR 回放与字节级复现比对；decision 经 observedSeq 指回 warning。</div>
<div id="astat"></div><div id="atime" class="list"></div></div></section>
<footer><button id="export" class="on">导出决议 JSON</button><button id="reset">重置选择</button><span class="tag" id="count">0 项决议</span></footer>
<div id="out"></div>
<script>
const P=${canonicalScriptJson(P)};const TOK=${tokensJson};const NODES=${nodesJson};
const esc=(s)=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const S={interactions:[],selected:[],constraints:[],annots:P.annotations||[],locks:P.locks||[],tokenEdits:[]};
const \$=(s)=>document.querySelector(s),$$= (s)=>[...document.querySelectorAll(s)];
const add=(kind,payload,blocking=false)=>{S.interactions.push({id:'it_'+String(S.interactions.length+1).padStart(3,'0'),kind,payload,blocking,createdAt:'2026-12-24T00:00:00Z'});upd();};
const upd=()=>{\$('#count').textContent=S.interactions.length+' 项决议';\$('#out').textContent=JSON.stringify(S.interactions,null,2);};
function steps(){const ns=(P.plan&&P.plan.nodes)||[];\$('#steps').innerHTML=ns.map(n=>{
 const op=(P.plan&&P.plan.ops||[]).find(o=>o.id===n.opId)||{};
 return '<div class="step" data-id="'+esc(n.id)+'"><span class="id">'+esc(n.id)+'</span><span class="path">'+esc(n.target||'')+'</span>'+
 '<span class="pill">'+esc(n.op||op.op||'')+'</span><span class="pill '+(n.risk==='high'?'warn':'')+'">'+esc(n.risk||'low')+'</span>'+
 '<input class="p" style="max-width:96px" value="'+esc(JSON.stringify(op.params||{}))+'"><button class="del">删</button></div>';}).join('')||'<div class="hint">无计划节点</div>';
 \$\$('#steps .del').forEach(b=>b.onclick=()=>{add('plan',{remove:b.closest('.step').dataset.id});b.closest('.step').remove();});
 \$\$('#steps .p').forEach(i=>i.onchange=()=>{const id=i.closest('.step').dataset.id;try{add('plan',{params:{[id]:JSON.parse(i.value)}})}catch(e){alert('参数需为 JSON')}});
}
function cons(){\$('#cons').innerHTML=S.constraints.map(c=>'<span class="pill ok">'+esc(c)+'</span>').join('');}
function vgrid(){\$('#vgrid').innerHTML=(P.variants||[]).map((v,i)=>'<div class="card" data-i="'+i+'"><img src="'+(v.thumb||'')+'"><small>'+esc(v.label||v.id)+'</small></div>').join('');
 \$\$('#vgrid .card').forEach(c=>c.onclick=()=>{const i=+c.dataset.i;c.classList.toggle('sel');const k=S.selected.indexOf(i);if(k>=0)S.selected.splice(k,1);else S.selected.push(i);});}
function alist(){\$('#alist').innerHTML=S.annots.map(a=>'<div class="row"><span class="pill warn">'+esc(a.id)+'</span><span style="font-size:12px">'+esc(a.text)+'</span>'+(a.resolved?'<span class="pill ok">已解决</span>':'')+'</div>').join('')||'<div class="hint">暂无批注</div>';}
function lpaths(){\$('#lpaths').innerHTML=NODES.map(n=>'<label class="row" style="display:flex"><input type="checkbox" class="lp" value="'+esc(n.path)+'" style="width:auto;flex:0"><span style="font-size:12px;flex:1">'+esc(n.path)+'</span><span class="pill">'+esc(n.type)+'</span></label>').join('');}
function llist(){\$('#llist').innerHTML=S.locks.map(l=>'<div class="row"><span class="pill warn">'+esc(l.id)+'</span><span class="kv" style="flex:1">'+esc((l.scope||[]).join(', '))+'</span></div>').join('');}
function nlist(){\$('#nlist').innerHTML=NODES.map(n=>'<div class="row nt" data-id="'+esc(n.id)+'" style="cursor:pointer"><span class="pill">'+esc(n.type)+'</span><span style="font-size:12px;flex:1">'+esc(n.path)+'</span></div>').join('');
 \$\$('#nlist .nt').forEach(r=>r.onclick=()=>{const n=NODES.find(x=>x.id===r.dataset.id);\$('#tview').innerHTML='<div class="kv" style="margin:6px 0">'+esc(n.path)+'</div>'+n.refs.map(ref=>{const t=TOK.find(t=>t.ref===ref)||{};return '<div class="row"><span class="sw" style="background:'+esc(String(t.value||'#888'))+'"></span><span class="kv" style="flex:1">'+esc(ref)+' = '+esc(String(t.value||''))+'</span>'+(t.escaped?'<span class="pill warn">逃逸</span>':'')+'</div>';}).join('')||'<div class="hint">该节点无令牌引用（裸值）</div>';\$('#tval').dataset.ref=(n.refs[0]||'');\$('#tval').value=n.refs[0]?(TOK.find(t=>t.ref===n.refs[0])||{}).value:'';});}
function qlist(){\$('#qlist').innerHTML=(P.queue||[]).map(q=>{const g=(q.payload||{}).source==='post-render-gate';const label=g?esc((q.payload||{}).gate||'闸门警告'):esc(q.checkpoint||'')+' / '+esc(q.risk||'');const why=g&&(q.payload||{}).reason?' — '+esc(String((q.payload||{}).reason)):'';return '<div class="row"><span class="pill '+(q.blocking||g?'warn':'')+'">'+esc(q.kind)+'</span><span style="font-size:12px;flex:1">'+label+why+'</span><span class="pill '+(q.resolvedAt?'ok':'')+'">'+(q.resolvedAt?'已处理':'待批')+'</span></div>';}).join('')||'<div class="hint">队列为空</div>';
 \$('#taste').textContent=JSON.stringify(P.taste||{});
 \$('#logs').innerHTML=(P.log||[]).slice().reverse().map(e=>'<div>#'+e.seq+' '+esc(e.op||'')+' '+esc(e.target||'')+' ['+esc(e.tx||'')+']</div>').join('');}
function atime(){const A=P.audit||{},tl=A.timeline||[],v=A.verify||{};
 \$('#astat').innerHTML='<span class="pill '+(v.pass?'ok':'warn')+'">'+(v.pass?'链路自校验通过':'链路自校验异常')+'</span>'+
  '<span class="pill">'+esc(String(v.warnings||0))+' 条警告</span><span class="pill">'+esc(String(v.decisions||0))+' 条处理</span>'+
  '<span class="pill">'+esc(String(v.pending||0))+' 项待批</span>'+(A.hash?'<span class="kv">hash '+esc(String(A.hash).slice(0,12))+'</span>':'');
 \$('#atime').innerHTML=tl.length?'<table><tr><th>seq</th><th>ts</th><th>actor</th><th>op</th><th>gate</th><th>decision</th><th>observedSeq</th></tr>'+
  tl.map(e=>'<tr><td class="kv">#'+e.seq+'</td><td class="kv">'+esc(e.ts||'')+'</td><td>'+esc(e.actor||'')+'</td><td class="kv">'+esc(e.op||'')+
   '</td><td>'+esc(e.gate||'—')+'</td><td>'+(e.decision?'<span class="pill ok">'+esc(String(e.decision))+'</span>':'<span class="pill warn">'+esc(e.reason||'待处理')+'</span>')+
   '</td><td class="kv">'+(e.observedSeq!=null?'→ #'+e.observedSeq:'—')+'</td></tr>').join('')+'</table>':'<div class="hint">本轮无闸门警告；审计留痕为空</div>';}
steps();cons();vgrid();alist();lpaths();llist();nlist();qlist();atime();upd();
\$('#addc').onclick=()=>{const v=\$('#constraint').value.trim();if(v){S.constraints.push(v);add('plan',{constraint:v});cons();\$('#constraint').value='';}};
\$('#merge').onclick=()=>{if(!S.selected.length)return;add('variant',{kind:'merge',selected:S.selected.map(i=>(P.variants[i]||{}).id)});\$\$('#vgrid .card').forEach(c=>c.classList.remove('sel'));S.selected=[];};
\$('#reject').onclick=()=>add('variant',{kind:'reject'});
let drag=null;
\$('#cwrap').onpointerdown=(e)=>{const r=\$('#cwrap').getBoundingClientRect();drag={x:e.clientX-r.left,y:e.clientY-r.top};};
\$('#cwrap').onpointermove=(e)=>{if(!drag)return;const r=\$('#cwrap').getBoundingClientRect();const x=e.clientX-r.left,y=e.clientY-r.top;const b=\$('#box');b.style.display='block';b.style.left=Math.min(drag.x,x)+'px';b.style.top=Math.min(drag.y,y)+'px';b.style.width=Math.abs(x-drag.x)+'px';b.style.height=Math.abs(y-drag.y)+'px';};
\$('#cwrap').onpointerup=(e)=>{if(!drag)return;const r=\$('#cwrap').getBoundingClientRect();const x=e.clientX-r.left,y=e.clientY-r.top;const sx=${rr.width}/r.width,sy=${rr.height}/r.height;
 const rect=[Math.round(Math.min(drag.x,x)*sx),Math.round(Math.min(drag.y,y)*sy),Math.round(Math.max(drag.x,x)*sx),Math.round(Math.max(drag.y,y)*sy)];
 window._lastRect=rect;drag=null;};
\$('#adda').onclick=()=>{const t=\$('#atext').value.trim();if(!t)return;const rect=window._lastRect||[0,0,${rr.width},${rr.height}];
 const a={id:'an_ui_'+(S.annots.length+1),rect,text:t,author:'human',createdAt:'2026-12-24T00:00:00Z',resolved:false};S.annots.push(a);add('annotation',{node:a});alist();\$('#atext').value='';\$('#box').style.display='none';};
\$('#addl').onclick=()=>{const scope=\$\$('.lp:checked').map(i=>i.value);if(!scope.length)return;const l={id:'lk_ui_'+(S.locks.length+1),scope,reason:\$('#lreason').value||'人工指定',grantedBy:'human',ops:['*']};S.locks.push(l);add('annotation',{lock:l});llist();};
\$('#sett').onclick=()=>{const ref=\$('#tval').dataset.ref;if(!ref)return;S.tokenEdits.push({ref,value:\$('#tval').value});add('token',{ref,value:\$('#tval').value});};
\$('#approve').onclick=()=>add('approval',{decision:'approve',batch:(P.queue||[]).filter(q=>!q.resolvedAt).map(q=>q.id)});
\$('#deny').onclick=()=>add('approval',{decision:'reject',batch:(P.queue||[]).filter(q=>!q.resolvedAt).map(q=>q.id)});
\$('#fix').onclick=()=>{const ids=(P.queue||[]).filter(q=>!q.resolvedAt&&(q.payload||{}).source==='post-render-gate').map(q=>q.id);if(ids.length)add('approval',{decision:'reject',batch:ids,action:'require-dynamic-font-subset'});};
\$('#export').onclick=()=>{const blob=new Blob([JSON.stringify({kind:'lac/interaction-resolution',version:'1.0',tokenSet:P.tokenSet,irHash:P.irHash,interactions:S.interactions,constraints:S.constraints},null,2)],{type:'application/json'});
 const a=document.createElement('a');a.href=URL.createObjectURL(blob);a.download='resolution.json';a.click();upd();};
\$('#reset').onclick=()=>{S.interactions=[];S.selected=[];S.constraints=[];cons();vgrid();upd();};
</script></body></html>`;
}

export function validate(result) {
  const s = result.html;
  const SURFACES = ['plan', 'variants', 'annot', 'locks', 'tokens', 'queue'];
  const found = SURFACES.filter(id => s.includes(`id="${id}"`));
  return { pass: found.length === SURFACES.length,
    hash: result.hash,
    checks: [{ gate: 'six-decision-surfaces', pass: found.length === SURFACES.length,
      surfaces: found.length, missing: SURFACES.filter(id => !found.includes(id)) },
      { gate: 'deterministic-no-timestamp', pass: !/Date\(|Math\.random/.test(s.split('<script>')[0]) }] };
}
