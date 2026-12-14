/* ============================================================
   数据看板页（B 版重设计，2026-10-14 集成）
   原独立原型：proto/variant-b.html —— 已按面板机制适配：
   鉴权走 getJSON / 主题跟随 data-theme / 悬浮提示走全局 data-tip /
   刷新入口重接线到 loadAnalytics。
   ============================================================ */
(function(){

/* ============================================================
   基础工具
   ============================================================ */
const $ = id => document.getElementById(id);

function fmtCompact(n, digits){
  n = Number(n) || 0;
  const a = Math.abs(n);
  if (a < 1e4) return n.toLocaleString('zh-CN', {maximumFractionDigits: digits ?? 0});
  if (a < 1e6) return trim0((n/1e3).toFixed(a < 1e5 ? 1 : 0)) + 'K';
  if (a < 1e9) return trim0((n/1e6).toFixed(a < 1e7 ? 2 : 1)) + 'M';
  return trim0((n/1e9).toFixed(2)) + 'B';
}
function trim0(s){ return s.replace(/\.?0+$/, ''); }
function fullNum(v, digits){
  if (v == null || !isFinite(v)) return '—';
  return Number(v).toLocaleString('zh-CN', {maximumFractionDigits: digits ?? 0});
}
/* 紧凑值 + 悬停显示完整精确值的 span */
function numSpan(v, digits){
  if (v == null || !isFinite(v)) return '—';
  const full = fullNum(v, digits);
  const brief = fmtCompact(v, digits);
  return brief === full ? brief : `<span data-tip="${full}">${brief}</span>`;
}
function fmtSec(ms){
  if (ms == null || !isFinite(ms)) return '—';
  const s = ms / 1000;
  return s >= 100 ? s.toFixed(0) + ' s' : s.toFixed(s >= 10 ? 1 : 2) + ' s';
}
function fmtPct(v, d){ return (v == null || !isFinite(v)) ? '—' : Number(v).toFixed(d ?? 1) + '%'; }
function fmtCostCny(v){
  if (v == null || !isFinite(v)) return '—';
  return '￥' + Number(v).toLocaleString('zh-CN', {minimumFractionDigits:2, maximumFractionDigits:2});
}
function fmtTime(epoch){
  const d = new Date(epoch * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getMonth()+1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function fmtDate(epoch){
  const d = new Date(epoch * 1000);
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
}

/* ============================================================
   数据层：直接用面板的 getJSON（自动带 X-Panel-Token、单飞合并、401 统一处理、
   POLL_READ 走 ETag 条件请求），不再自管 token 与登录。
   ============================================================ */
const api = (path, opts) => getJSON(path, opts || POLL_READ);

/* ============================================================
   状态
   ============================================================ */
const state = {
  range: 'today',
  metric: 'tokens',
  dim: 'model',
  analytics: null,
  series: null,
  perf: null,
  heat: null,
  openKey: null,
};
let prevSummary = null; /* B 版：上一等长周期汇总（环比） */

function deltaBadge(cur, prev){
  if (prev == null || !isFinite(prev) || prev === 0 || cur == null) return '';
  const d = (cur - prev) / Math.abs(prev) * 100;
  if (!isFinite(d)) return '';
  return `${d >= 0 ? '▲' : '▼'} ${Math.abs(d).toFixed(1)}%`;
}
function setDelta(id, cur, prev){
  const el = $(id); if (!el) return;
  const txt = deltaBadge(cur, prev);
  el.textContent = txt;
  el.className = 'delta' + (txt.startsWith('▲') ? ' up' : '');
}
function drawSpark(id, vals, colorVar){
  const cv = $(id);
  if (!cv || !vals || vals.length < 2) return;
  const dpr = window.devicePixelRatio || 1;
  const W = cv.clientWidth || 120, H = 44;
  cv.width = W * dpr; cv.height = H * dpr;
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const color = seriesColor(colorVar);
  const max = Math.max(...vals), min = Math.min(...vals);
  const rng = (max - min) || 1;
  const step = W / (vals.length - 1);
  const X = i => i * step;
  const Y = v => H - 3 - (v - min) / rng * (H - 8);
  ctx.beginPath();
  vals.forEach((v, i) => { i ? ctx.lineTo(X(i), Y(v)) : ctx.moveTo(X(i), Y(v)); });
  ctx.strokeStyle = color; ctx.lineWidth = 1.4; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  ctx.stroke();
  ctx.lineTo(W, H); ctx.lineTo(0, H); ctx.closePath();
  ctx.globalAlpha = .14; ctx.fillStyle = color; ctx.fill(); ctx.globalAlpha = 1;
}
function drawSparks(){
  const s = state.series;
  if (!s || !s.series) return;
  const step = s.bucket_seconds || 3600;
  const arr = s.series;
  drawSpark('sparkTokens', arr.map(b => b.total_tokens || 0), '--chart-bar');
  drawSpark('sparkReqs',   arr.map(b => b.requests || 0), '--chart-line');
  drawSpark('sparkSpeed',  arr.map(b => (b.completion_tokens || 0) / step), '--chart-bar');
  drawSpark('sparkCache',  arr.map(b => b.prompt_tokens ? (b.cached_tokens || 0) / b.prompt_tokens * 100 : 0), '--chart-line');
  drawSpark('sparkCost',   arr.map(b => b.credit || 0), '--chart-bar');
}
function nicknameOf(uid){
  const acc = ((state.analytics || {}).accounts || []).find(x => x.uid === uid);
  return acc ? (acc.nickname || acc.uid.slice(0, 8)) : (uid || '').slice(0, 8);
}
/* 「实时活动流」原先只截 HH:MM:SS：昨天 22:11 和今天 22:11 看起来一模一样。
   同一天仍只显示时分秒，跨天补上月日。 */
function recentStamp(iso){
  const s = (iso || '').replace('T', ' ');
  const time = s.slice(11, 19);
  if (!time) return '—';
  const now = new Date();
  const pad = v => String(v).padStart(2, '0');
  const today = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate());
  return s.slice(0, 10) === today ? time : s.slice(5, 16);
}
let recentListRevision = '';
let recentListRows = [];
const recentListKeys = new WeakMap();
async function loadRecent(){
  try{
    const r = await api('/usage/recent?realm=all&limit=12&watch=1&rev=' + recentListRevision, {});
    const list = $('recentList');
    if(!r.unchanged){
      recentListRevision = r.revision || '';
      recentListRows = r.rows || [];
      $('recentMeta').textContent = `共 ${fmtCompact(r.total || 0)} 条记录`;
    }
    if(!recentListRows.length){
      if(!r.unchanged) list.innerHTML = '<div class="empty">暂无请求记录</div>';
      return;
    }
    const previous = new Map();
    for(const node of list.children){
      const key = recentListKeys.get(node);
      if(key) {
        if(!previous.has(key)) previous.set(key, []);
        previous.get(key).push(node);
      }
    }
    const displayed = new Set();
    recentListRows.forEach((x, i) => {
      const ok = x.outcome === 'completed';
      const isMiniMax = x.route_id === 'minimax';
      const nm = isMiniMax ? 'MiniMax' : nicknameOf(x.account);
      const shownModel = (CHANNEL_BY_ROUTE.get(x.route_id)?.api_catalog && x.requested_model) || x.model || '';
      // 失败行原来只有一个 [failed] 标签；把 HTTP 码带上、上游原话挂进悬停气泡，
      // 概览页看到「失败了」的时候当场就能知道为什么，不用切回最近请求表。
      const why = String(x.message == null ? '' : x.message).replace(/\s+/g, ' ').trim();
      const code = (Number(x.status) > 0) ? ('HTTP ' + Number(x.status)) : '';
      const whyText = [code, why].filter(Boolean).join(' · ');
      const tag = ok ? ''
        : ' <span class="err"' + (whyText ? ' data-tip="' + esc(whyText) + '"' : '')
          + '>[' + esc(x.outcome || '失败') + (code ? ' ' + esc(code) : '') + ']</span>';
      const html = `<span class="t">${esc(recentStamp(x.iso))}</span>
        <span class="m"><b>${esc(shownModel)}</b> → ${esc(nm.length > 16 ? nm.slice(0, 16) + '…' : nm)}${tag}</span>
        <span class="r"><b>${fmtCompact(x.total_tokens || 0)}</b> tok · ${((x.elapsed_ms || 0) / 1000).toFixed(1)}s</span>`;
      let node = previous.get(html)?.shift();
      if(!node){
        node = document.createElement('div');
        node.className = 'recent-item';
        node.innerHTML = html;
        recentListKeys.set(node, html);
      }
      if(list.children[i] !== node) list.insertBefore(node, list.children[i] || null);
      displayed.add(node);
    });
    for(const node of Array.from(list.children)){
      if(!displayed.has(node)) list.removeChild(node);
    }
  }catch(e){ console.error('recent failed', e); }
}

/* ============================================================
   主题：跟随面板（documentElement 的 data-theme，由顶部主题菜单控制）。
   切换时重绘画布图表，让配色即时跟上。
   ============================================================ */
// 守卫与 i18n 的观察者同款：测试的 DOM 桩里没有 MutationObserver，缺了它会
// 让整个脚本在求值时就抛 ReferenceError，其余函数一个都测不到。
if(typeof MutationObserver !== 'undefined'){
  new MutationObserver(() => {
    if (state.series) drawSeries();
    drawSparks();
  }).observe(document.documentElement, {attributes: true, attributeFilter: ['data-theme']});
}

/* ============================================================
   加载与渲染
   ============================================================ */
let WBA_GEN = 0;
let boardQuery = '';
let boardInFlight = false;
let boardForcePending = false;
let boardPending = true;
let boardClosed = false;
let boardRevision = '';
let boardMatrixRevision = '';
let boardPreviewRevision = '';
let boardRecentAt = 0;
let boardRecentInFlight = false;
let boardDetailsAt = 0;

function usageBoardQuery(){
  const query = new URLSearchParams({range: state.range});
  if(state.range === 'custom'){
    for (const [key, id] of [['since','rangeCustomSince'], ['until','rangeCustomUntil']]){
      const stamp = fromLocalInputValue($(id).value);
      if(stamp !== null) query.set(key, stamp);
    }
  }
  return query;
}

async function loadRange(polled, force){
  const query = usageBoardQuery();
  const queryKey = query.toString();
  if(queryKey !== boardQuery){
    boardQuery = queryKey;
    boardRevision = boardMatrixRevision = '';
    boardPreviewRevision = '';
    boardPending = true;
    boardClosed = query.has('until') && Math.max(
      Number(query.get('since')), Number(query.get('until'))) <= Date.now() / 1000;
    WBA_GEN++;
  }
  if(force) boardForcePending = true;
  if(boardInFlight || (polled && boardClosed && !boardPending && !boardForcePending)) return;
  const gen = WBA_GEN;
  const status = $('usageBoardStatus');
  boardInFlight = true;
  query.set('rev', boardRevision);
  query.set('matrix_rev', boardMatrixRevision);
  query.set('preview_rev', boardPreviewRevision);
  if(boardForcePending){
    query.set('refresh', '1');
    boardForcePending = false;
  }
  try{
    const result = await api('/usage/board?' + query, {});
    if(gen !== WBA_GEN) return;
    boardPending = result.pending || (!result.revision && !result.error);
    $('kpis').style.opacity = result.revision || result.preview_revision ? 1 : .55;
    if(result.error){
      status.textContent = result.revision ? '统计更新失败，显示上次结果' : '用量统计失败，请刷新重试';
    } else if(result.pending && !result.revision){
      const pct = result.total_bytes
        ? Math.min(100, Math.floor(100 * result.indexed_bytes / result.total_bytes))
        : null;
      status.textContent = (result.preview_revision ? '今日已更新，累计与历史计算中' : '正在后台计算用量')
        + (pct === null ? '' : ' · ' + pct + '%');
    } else if(result.updated_at){
      status.textContent = '统计更新于 ' + new Date(result.updated_at * 1000).toLocaleTimeString();
    }
    if(result.matrix){
      state.perf = result.matrix.perf;
      state.heat = result.matrix.heat;
      prevSummary = result.matrix.previous;
      renderPerfFold();
      buildHeatGrid(state.heat);
      boardMatrixRevision = result.matrix_revision;
    }
    if(result.core){
      state.analytics = result.core.analytics;
      state.analytics.updated_at = result.updated_at;
      state.series = result.core.series;
      boardRevision = result.revision;
      renderSeriesMeta();
      drawSeries();
      drawSparks();
      renderDim();
    }
    if(result.preview){
      state.analytics = result.preview;
      state.series = null;
      state.perf = null;
      prevSummary = null;
      boardPreviewRevision = result.preview_revision;
    }
    if(result.core || result.matrix || result.preview) renderKpis();
  }catch(e){
    if(gen === WBA_GEN) status.textContent = '无法读取用量统计';
  }finally{
    boardInFlight = false;
    if(gen !== WBA_GEN || boardForcePending) loadRange(false);
  }
}

/* ---------------- KPI ---------------- */
function renderKpis(){
  const a = state.analytics;
  if (!a){ return; }
  const w = a.summary.window;

  // ① Token
  $('kTokens').innerHTML = numSpan(w.total_tokens);
  // 副行按桌面端原本的「行」分组，每项一个 span：
  //   * 桌面端 .kline 是 block、.ksep 显示为「 · 」，渲染结果与从前逐字一致；
  //   * 窄屏 .kvi 各占一行、.ksep 隐藏，于是每行只有一项（字号/颜色不变）。
  const subItems = (lines) => lines.map(line =>
    '<span class="kline">' +
    line.map(t => `<span class="kvi">${t}</span>`).join('<span class="ksep"> · </span>') +
    '</span>').join('');
  $('kTokensSub').innerHTML = subItems([
    [`输入 <b>${numSpan(w.prompt_tokens)}</b>`,
     `输出 <b>${numSpan(w.completion_tokens)}</b>`],
    [`思考 <b>${numSpan(w.reasoning_tokens)}</b>`,
     `缓存 <b>${numSpan(w.cached_tokens)}</b>`],
  ]);
  // 组成条用墨色深浅分四段（输入 / 缓存 / 输出 / 思考）：它们是同一笔数的拆分，
  // 不是四种状态，不该各占一个彩色。
  const parts = [
    ['输入', w.prompt_tokens - (w.cached_tokens||0), 'var(--fg)'],
    ['缓存', w.cached_tokens, 'var(--hm3)'],
    ['输出', w.completion_tokens, 'var(--hm2)'],
    ['思考', w.reasoning_tokens, 'var(--hm1)'],
  ];
  const tot = parts.reduce((s,x)=>s+(x[1]||0),0) || 1;
  $('kTokensFlow').innerHTML = parts.map(([n,v,c]) =>
    `<i style="width:${Math.max(1.5,(v||0)/tot*100)}%;background:${c}" title="${n} ${fmtCompact(v)}"></i>`).join('');

  // ② 请求
  const okRate = w.requests ? (w.requests - w.errors) / w.requests * 100 : 100;
  $('kReqs').innerHTML = `${numSpan(w.requests)}<small>次</small>`;
  $('kReqsSub').innerHTML = subItems([
    [`失败 <b>${numSpan(w.errors)}</b>`,
     `成功率 <span class="${okRate>=99?'ratio-ok':(okRate>=95?'ratio-gold':'ratio-bad')}"><b>${fmtPct(okRate)}</b></span>`],
  ]);

  // ⑥′ 环形成功率卡
  const ringEl = $('ringSuccess');
  if (ringEl && w.requests){
    const p = Math.max(0, Math.min(100, okRate));
    ringEl.style.setProperty('--p', p.toFixed(1));
    $('ringPct').textContent = p >= 99.95 ? '100%' : p.toFixed(1) + '%';
    $('kSuccessSub').innerHTML = `${fmtCompact(w.requests)} 次 · 失败 <b data-tip="${fullNum(w.errors)}">${fmtCompact(w.errors)}</b> 次`;
  }

  // ③ 速度（TTFT 并入副行）
  $('kSpeed').innerHTML = `${w.speed_avg != null ? Number(w.speed_avg).toFixed(1) : '—'}<small>tok/s</small>`;
  const peak = peakThroughput();
  const speedLines = [[
    `平均耗时 <b>${fmtSec(w.elapsed_ms_avg)}</b>`,
    `首字 <b>${fmtSec(w.ttft_ms_avg)}</b>`,
  ]];
  const speedTail = [];
  if(peak != null) speedTail.push(`峰值吞吐 <b>${fmtCompact(peak, 0)} tok/s</b>`);
  if(state.perf && state.perf.ttft_ms) speedTail.push(`p90 首字 <b>${fmtSec(state.perf.ttft_ms.p90)}</b>`);
  if(speedTail.length) speedLines.push(speedTail);
  $('kSpeedSub').innerHTML = subItems(speedLines);

  // ⑤ 缓存
  $('kCache').innerHTML = fmtPct(w.cache_hit_pct);
  $('kCacheSub').innerHTML = `缓存复用 <b>${numSpan(w.cached_tokens)}</b> tokens`;

  // ⑥ 花费
  const usd = a.usd_cny ? w.cost_cny / a.usd_cny : null;
  $('kCost').innerHTML = `<span style="color:var(--red)" ${w.cost_cny != null ? `data-tip="${fullNum(w.cost_cny, 4)} 元"` : ''}>${fmtCostCny(w.cost_cny)}</span>`;
  $('kCostSub').innerHTML = a.realm === 'loomy'
    ? '积分消耗 ' + loomyPoints(w.loomy_points_reports ? w.credit : null)
    : usd != null ? `<span style="color:var(--green)">${usd.toLocaleString('zh-CN',{minimumFractionDigits:2,maximumFractionDigits:2})}</span> · 积分消耗 ${numSpan(w.credit, 1)}` : '—';

  const updated = a.updated_at ? new Date(a.updated_at * 1000) : new Date();
  $('pageSub').textContent = `区间 ${fmtCompact(w.total_tokens)} tokens · ${fmtCompact(w.requests)} 次请求 · 更新于 ${updated.toLocaleTimeString('zh-CN', {hour12:false})}`;

  // B 版：环比徽章
  const selfCache = w.prompt_tokens ? (w.cached_tokens || 0) / w.prompt_tokens * 100 : null;
  const prevCache = (prevSummary && prevSummary.prompt) ? prevSummary.cached / prevSummary.prompt * 100 : null;
  setDelta('deltaTokens', w.total_tokens, prevSummary ? prevSummary.tok : null);
  setDelta('deltaReqs', w.requests, prevSummary ? prevSummary.req : null);
  setDelta('deltaCache', selfCache, prevCache);
  setDelta('deltaCost', w.credit, prevSummary ? prevSummary.cred : null);
}
function peakThroughput(){
  const s = state.series;
  if (!s || !s.series || !s.bucket_seconds) return null;
  let m = 0;
  for (const b of s.series) m = Math.max(m, (b.completion_tokens||0) / s.bucket_seconds);
  return m > 0 ? m : null;
}

/* ---------------- 时序图 ---------------- */
const seriesCanvas = $('seriesCanvas');
const seriesTip = $('seriesTip');
function renderSeriesMeta(){
  const s = state.series;
  if (!s) return;
  const unit = s.bucket_seconds >= 86400 ? '天' : s.bucket_seconds >= 3600 ? '小时' : '分钟';
  const tot = s.series.reduce((acc,b)=>({req:acc.req+b.requests, tok:acc.tok+b.total_tokens, cred:acc.cred+b.credit}),{req:0,tok:0,cred:0});
  $('seriesHint').textContent = `${fmtTime(s.since)}→${fmtTime(s.until)} · ${unit}粒度 · 总 ${fmtCompact(tot.tok)} tok / ${fmtCompact(tot.req)} 请求`;
}
function metricValue(b, metric, step){
  if (metric === 'tokens') return b.total_tokens || 0;
  if (metric === 'requests') return b.requests || 0;
  // Output throughput: prompt tokens are the whole conversation re-sent on
  // every turn, so total_tokens / wall time inflates the number on long
  // sessions (issue #509). What the model actually generates is completion.
  return (b.completion_tokens || 0) / step;
}
const seriesColorHost = document.getElementById('pageAnalytics');
function seriesColor(i){
  return getComputedStyle(seriesColorHost || document.documentElement).getPropertyValue(i).trim();
}
let seriesLayout = null;
function drawSeries(){
  const s = state.series;
  const cv = seriesCanvas, tip = seriesTip;
  const box = cv.parentElement;
  const dpr = window.devicePixelRatio || 1;
  const W = box.clientWidth, H = 176;
  cv.width = W * dpr; cv.height = H * dpr;
  cv.style.width = W + 'px'; cv.style.height = H + 'px';
  const ctx = cv.getContext('2d');
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  if (!s || !s.series){ return; }
  const series = s.series;
  const step = s.bucket_seconds || 3600;
  const metric = state.metric;
  const padL = 62, padR = 18, padT = 16, padB = 30;
  const iw = W - padL - padR, ih = H - padT - padB;
  const vals = series.map(b => metricValue(b, metric, step));
  const maxV = Math.max(1, ...vals);
  const dim = seriesColor('--dim'), dim2 = seriesColor('--dim2'), line = seriesColor('--line');
  const barC = seriesColor('--chart-bar'), lineC = seriesColor('--chart-line');

  // y 网格
  const nGrid = 4;
  ctx.font = '10.5px ' + getComputedStyle(document.body).fontFamily;
  ctx.fillStyle = dim2; ctx.textBaseline = 'middle';
  for (let g = 0; g <= nGrid; g++){
    const y = padT + ih - ih * g / nGrid;
    ctx.strokeStyle = line; ctx.globalAlpha = .7;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    ctx.globalAlpha = 1;
    const v = maxV * g / nGrid;
    const label = fmtCompact(v, 0);
    ctx.fillText(label, 8, y);
  }

  // 柱（细柱风格：宽度上限 10px，桶少时也不过宽）
  const n = series.length;
  const bw = Math.max(1, Math.min(iw / n - Math.min(6, iw / n * .35), 10));
  const gap = iw / n;
  const bars = [];
  for (let i = 0; i < n; i++){
    const v = vals[i];
    const h = v / maxV * ih;
    const x = padL + gap * i + (gap - bw) / 2;
    const y = padT + ih - h;
    const grd = barC;
    ctx.fillStyle = i === n - 1 ? barC : grd;
    if (h >= 0.5){
      const r = Math.min(3, bw / 2);
      ctx.beginPath();
      ctx.moveTo(x, y + h); ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.lineTo(x + bw - r, y); ctx.quadraticCurveTo(x + bw, y, x + bw, y + r);
      ctx.lineTo(x + bw, y + h); ctx.closePath(); ctx.fill();
    }
    bars.push({x, y: padT + ih - h, w: bw, h, i});
  }

  // 折线（第二序列）：tokens 视图看请求数；requests 视图看错误；throughput 视图不画
  let lineVals = null, lineMax = 1, lineLabel = '';
  if (metric === 'tokens'){ lineVals = series.map(b => b.requests || 0); lineLabel = '请求数'; }
  if (metric === 'requests'){ lineVals = series.map(b => b.errors || 0); lineLabel = '失败数'; }
  if (lineVals){
    lineMax = Math.max(1, ...lineVals);
    ctx.strokeStyle = lineC; ctx.lineWidth = 1.6; ctx.globalAlpha = .9;
    ctx.beginPath();
    for (let i = 0; i < n; i++){
      const x = padL + gap * i + gap / 2;
      const y = padT + ih - lineVals[i] / lineMax * ih * .92;
      i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
    }
    ctx.stroke(); ctx.globalAlpha = 1;
  }

  // x 轴标签：均匀取 6 个
  ctx.fillStyle = dim2; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
  const ticks = Math.min(6, n);
  for (let t = 0; t < ticks; t++){
    const idx = Math.round(t * (n - 1) / Math.max(1, ticks - 1));
    const b = series[idx];
    const x = padL + gap * idx + gap / 2;
    const lbl = step >= 86400 ? fmtDate(b.at).slice(5)
      : `${String(new Date(b.at*1000).getHours()).padStart(2,'0')}:00`;
    ctx.fillText(lbl, Math.max(padL + 14, Math.min(W - padR - 14, x)), padT + ih + 8);
  }
  ctx.textAlign = 'left';

  // 图例
  const legend = [];
  legend.push(`<span><i style="background:${barC}"></i>${metric === 'tokens' ? 'Token 总量' : metric === 'requests' ? '请求数' : '输出 tok/s'}</span>`);
  if (lineVals) legend.push(`<span><i style="background:${lineC}"></i>${lineLabel}</span>`);
  $('seriesLegend').innerHTML = legend.join('');

  seriesLayout = {bars, series, step, metric, padL, padR, iw, gap, lineVals, lineMax, barC, lineC};

  // hover
  cv.onmousemove = ev => {
    if (!seriesLayout) return;
    // 空数据（今日还没有请求 / 新装实例）时 series.length 是 0，而下面那行的夹取是
    // Math.max(0, Math.min(n - 1, idx))：n-1 = -1 会被 Math.max 拉回 0，于是
    // series[0] 是 undefined，B 版气泡里的 b.at 直接抛 TypeError。没有点就收起返回。
    if (!series.length) { tip.style.opacity = 0; return; }
    const rect = cv.getBoundingClientRect();
    const mx = ev.clientX - rect.left;
    let idx = Math.round((mx - padL) / gap - .5);
    idx = Math.max(0, Math.min(series.length - 1, idx));
    const b = series[idx];
    if (!b) return;
    tip.style.opacity = 1;
    tip.style.left = Math.min(window.innerWidth - 200, ev.clientX + 14) + 'px';
    tip.style.top = Math.max(8, ev.clientY - 46) + 'px';
    const tt = step >= 86400 ? fmtDate(b.at) : fmtTime(b.at);
    const rows = [
      ['请求', fmtCompact(b.requests)],
      ['Token', fmtCompact(b.total_tokens)],
      ['吞吐', ((b.completion_tokens||0)/step).toFixed(1) + ' tok/s'],
      ['失败', fmtCompact(b.errors)],
      ['积分', (b.credit||0).toFixed(2)],
    ];
    tip.innerHTML = `<div class="tt-t">${tt}</div>` +
      rows.map(r => `<div class="tt-r"><span>${r[0]}</span><b>${r[1]}</b></div>`).join('');
  };
  cv.onmouseleave = () => { tip.style.opacity = 0; };
}

/* ---------------- 热力图 ---------------- */
const heatMobile = window.matchMedia('(max-width: 860px)');
let heatRange = null;
let heatSelectedDay = null;

function buildHeatGrid(heat, alignLatest = false){
  if (!heat || !Array.isArray(heat.series)) return;
  const grid = $('hmGrid'), months = $('hmMonths'), scroll = $('hmScroll');
  const focused = grid.contains(document.activeElement);
  const atLatest = scroll.scrollWidth - scroll.clientWidth - scroll.scrollLeft <= 1;
  const previousToday = grid.querySelector('[aria-current="date"]')?.dataset.d;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const todayKey = fmtDate(today.getTime() / 1000);
  const yearStart = new Date(today);
  yearStart.setDate(yearStart.getDate() - 365);
  const yearStartKey = fmtDate(yearStart.getTime() / 1000);
  const range = heatRange || (heatMobile.matches ? 'recent' : 'year');
  const start = new Date(yearStart);
  if (range === 'recent'){
    start.setTime(today.getTime());
    start.setDate(start.getDate() - (start.getDay() + 6) % 7 - 12 * 7);
  }
  const startKey = fmtDate(start.getTime() / 1000);
  const map = new Map(heat.series.filter(b => b.at > 0).map(b => [fmtDate(b.at), b])
    .filter(([day]) => day >= yearStartKey && day <= todayKey));
  let totalReq = 0, totalTok = 0, activeDays = 0, peakRequests = 0, peakDate = '';
  for (const [day, bucket] of map){
    const requests = Number(bucket.requests) || 0;
    totalReq += requests;
    totalTok += Number(bucket.total_tokens) || 0;
    if (requests <= 0) continue;
    activeDays++;
    if (requests > peakRequests || (requests === peakRequests && day > peakDate)){
      peakRequests = requests;
      peakDate = day;
    }
  }

  const padding = (start.getDay() + 6) % 7;
  const cells = Array(padding).fill('<span aria-hidden="true"></span>');
  const monthSpans = [];
  if (heatSelectedDay && (heatSelectedDay < startKey || heatSelectedDay > todayKey)) heatSelectedDay = null;
  const selected = heatSelectedDay || todayKey;
  let lastMonth = -1;
  for (let d = new Date(start); d <= today; d.setDate(d.getDate() + 1)){
    const key = fmtDate(d.getTime() / 1000);
    const bucket = map.get(key);
    const requests = Number(bucket?.requests) || 0;
    const tokens = Number(bucket?.total_tokens) || 0;
    const level = requests === 0 ? 0 : requests < 10 ? 1 : requests < 50 ? 2 : requests < 200 ? 3 : 4;
    const month = d.getMonth();
    if (month !== lastMonth){
      monthSpans.push({month, col: Math.floor(cells.length / 7)});
      lastMonth = month;
    }
    const pressed = key === selected;
    const dayLabel = `${key} · 请求数 ${fmt(requests)} · Token ${fmt(tokens)}`;
    cells.push(`<button type="button" class="hm-cell l${level}" data-d="${key}" data-r="${requests}" data-t="${tokens}" tabindex="${pressed ? 0 : -1}" aria-label="${dayLabel}" title="${dayLabel}" aria-pressed="${pressed}"${key === todayKey ? ' aria-current="date"' : ''}></button>`);
  }
  const totalCols = Math.ceil(cells.length / 7);
  const columns = `repeat(${totalCols}, var(--hm-cell-size))`;
  const wrap = $('hmWrap');
  wrap.style.setProperty('--hm-weeks', totalCols);
  grid.style.gridTemplateColumns = months.style.gridTemplateColumns = columns;
  grid.innerHTML = cells.join('');
  months.innerHTML = monthSpans.map(({month, col}, i) => {
    const nextCol = monthSpans[i + 1]?.col ?? totalCols;
    const width = nextCol - col;
    if (width < 2 && i !== monthSpans.length - 1) return '';
    // A trailing partial month can use the space before its last column.
    const labelCol = i === monthSpans.length - 1 && width < 2 ? Math.max(0, col - 1) : col;
    return `<span style="grid-column:${labelCol + 1} / ${nextCol + 1}">${month + 1}月</span>`;
  }).join('');
  $('hmMeta').textContent = `${startKey} – ${todayKey}`;
  $('hmStats').innerHTML = `
    <div class="hm-stat"><b>${activeDays}</b><span>天有活动</span></div>
    <div class="hm-stat"><b>${fmtCompact(totalReq)}</b><span>总请求</span></div>
    <div class="hm-stat"><b>${fmtCompact(totalTok)}</b><span>总 Token</span></div>
    <div class="hm-stat"><b>${peakDate ? fmtCompact(peakRequests) : '—'}</b><span>峰值单日</span>${peakDate ? ` <span>${peakDate.slice(5)}</span>` : ''}</div>`;
  $('hmRange').querySelectorAll('button').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.heatRange === range));
  });
  const firstRender = wrap.hidden;
  wrap.hidden = $('hmFoot').hidden = $('hmAnnual').hidden = $('hmCalendarTools').hidden = false;
  $('hmEmpty').hidden = true;
  const selectedCell = grid.querySelector('[aria-pressed="true"]');
  showHeatDay(selectedCell);
  if (focused) selectedCell.focus({preventScroll: true});
  if (alignLatest && heatSelectedDay){
    revealHeatDay(selectedCell);
  } else if (firstRender || alignLatest || (atLatest && !heatSelectedDay && previousToday !== todayKey)){
    scroll.scrollLeft = scroll.scrollWidth;
  }
}

function showHeatDay(cell){
  const {d, r, t} = cell.dataset;
  $('hmDate').textContent = d;
  $('hmRequests').textContent = Number(r).toLocaleString();
  $('hmTokens').textContent = Number(t).toLocaleString();
}

function selectHeatDay(cell, focus = false){
  const grid = $('hmGrid');
  const previous = grid.querySelector('[aria-pressed="true"]');
  previous.tabIndex = -1;
  previous.setAttribute('aria-pressed', 'false');
  cell.tabIndex = 0;
  cell.setAttribute('aria-pressed', 'true');
  heatSelectedDay = cell.dataset.d;
  showHeatDay(cell);
  if (!focus) return;
  cell.focus({preventScroll: true});
  revealHeatDay(cell);
}

function revealHeatDay(cell){
  const scroll = $('hmScroll');
  const bounds = scroll.getBoundingClientRect();
  const day = cell.getBoundingClientRect();
  if (day.left < bounds.left + 2) scroll.scrollLeft += day.left - bounds.left - 2;
  if (day.right > bounds.right - 2) scroll.scrollLeft += day.right - bounds.right + 2;
}

/* ---------------- 用量明细（维度切换） ---------------- */
const dimDefs = {
  model: {
    columns: [
      {id:'who', label:'模型'}, {id:'req', label:'请求', align:'num'},
      {id:'tok', label:'Token'}, {id:'speed', label:'平均速度', align:'num'},
      {id:'cache', label:'缓存命中', align:'num'}, {id:'credit', label:'消耗积分', align:'num'},
      {id:'cost', label:'花费', align:'num'},
    ],
    rows(){
      const a = state.analytics; if (!a) return [];
      const list = Array.isArray(a.models) ? a.models : Object.entries(a.models || {}).map(([name,v])=>({model:name, window:v}));
      return list.map(m => ({
        key: m.model || m.name,
        who: `<div class="who"><b>${m.model || m.name || '—'}</b><span>${fmtCompact(m.window.requests)} 次请求</span></div>`,
        req: m.window.requests,
        tok: m.window.total_tokens ?? m.window.tokens,
        tokSub: `思考 ${fmtCompact(m.window.reasoning_tokens ?? m.window.reasoning ?? 0)} · 缓存 ${fmtCompact(m.window.cached_tokens ?? 0)}`,
        speed: m.window.speed_avg,
        cache: m.window.cache_hit_pct,
        credit: m.model?.startsWith('loomy/') ? loomyPoints(m.window.loomy_points_reports ? m.window.credit : null)
          : CHANNEL_BY_ROUTE.get(m.model?.split('/')[0])?.api_catalog || m.window.credit == null
          ? '—' : Number(m.window.credit).toFixed(2),
        cost: m.window.cost_cny,
      }));
    }
  },
  account: {
    columns: [
      {id:'who', label:'账号'}, {id:'req', label:'请求', align:'num'},
      {id:'tok', label:'Token'}, {id:'speed', label:'平均速度', align:'num'},
      {id:'cache', label:'缓存命中', align:'num'}, {id:'credit', label:'消耗积分', align:'num'},
      {id:'cost', label:'花费', align:'num'},
    ],
    rows(){
      const a = state.analytics; if (!a) return [];
      return (a.accounts || []).map(acc => {
        const realm = acc.realm || 'cn';
        const isMiniMax = realm === 'minimax';
        const name = isMiniMax
          ? ((window.MINIMAX_ACCOUNTS || []).find(account => account.uid === acc.uid)?.name
            || (acc.uid === 'minimax-plan' ? 'MiniMax 官方套餐' : acc.nickname || acc.uid))
          : ((window.API_CHANNEL_ACCOUNTS?.[realm] || []).find(account => account.uid === acc.uid)?.name
             || acc.nickname || acc.uid.slice(0, 8));
        const badgeClass = realm === 'intl' || realm === 'cn' ? ' realm-' + realm : '';
        const badge = isMiniMax ? '' : ` <span class="realm-tag${badgeClass}">${realmLabel(realm)}</span>`;
        return {
          key: acc.uid,
          who: isMiniMax ? `<div class="who"><b>${esc(name)}</b></div>`
            : `<div class="who"><b>${esc(name)}${badge}</b><span data-tip="UID：${esc(acc.uid)}">${esc(acc.uid.slice(0, 13))}…</span></div>`,
          req: acc.window.requests,
          tok: acc.window.total_tokens,
          tokSub: `思考 ${fmtCompact(acc.window.reasoning_tokens)} · 缓存 ${fmtCompact(acc.window.cached_tokens)}`,
          speed: acc.window.speed_avg,
          cache: acc.window.cache_hit_pct,
          credit: realm === 'loomy' ? loomyPoints(acc.window.loomy_points_reports ? acc.window.credit : null)
            : isMiniMax || API_TEXT_CHANNELS.includes(realm) || acc.window.credit == null
            ? '—' : Number(acc.window.credit).toFixed(2),
          cost: acc.window.cost_cny,
        };
      });
    }
  },
  key: {
    columns: [
      {id:'who', label:'API Key'}, {id:'req', label:'请求', align:'num'},
      {id:'tok', label:'Token'}, {id:'speed', label:'平均速度', align:'num'},
      {id:'cache', label:'缓存命中', align:'num'}, {id:'credit', label:'消耗积分', align:'num'},
      {id:'cost', label:'花费', align:'num'},
    ],
    rows(){
      const a = state.analytics; if (!a) return [];
      return (a.keys || []).map(k => ({
        key: 'key:' + (k.key || k.name),
        who: `<div class="who"><b>${k.name || k.key}</b><span>${k.source === 'panel' ? '面板创建' : k.source || ''}${k.realm ? ' · ' + k.realm : ''}</span></div>`,
        req: k.window.requests,
        tok: k.window.total_tokens,
        tokSub: `思考 ${fmtCompact(k.window.reasoning_tokens)} · 缓存 ${fmtCompact(k.window.cached_tokens)}`,
        speed: k.window.speed_avg,
        cache: k.window.cache_hit_pct,
        credit: k.window.credit != null ? Number(k.window.credit).toFixed(2) : '—',
        cost: k.window.cost_cny,
      }));
    }
  },
};
const DIM_LAYOUT_KEY = 'wb-analytics-dim-layout-v1';
function dimLayout(dim){
  const known = dimDefs[dim].columns.map(c => c.id);
  const fallback = {order: known.slice(), hidden: []};
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(DIM_LAYOUT_KEY + ':' + dim) || 'null'); } catch(e){}
  const order = [], seen = new Set();
  (saved && Array.isArray(saved.order) ? saved.order : []).forEach(id => {
    if(known.includes(id) && !seen.has(id)){ seen.add(id); order.push(id); }
  });
  known.forEach(id => { if(!seen.has(id)) order.push(id); });
  const hidden = new Set(saved && Array.isArray(saved.hidden) ? saved.hidden.filter(id => known.includes(id)) : []);
  hidden.delete('who');
  if(order.every(id => hidden.has(id))) hidden.delete('who');
  return {order, hidden: Array.from(hidden)};
}
function saveDimLayout(dim, layout){
  try { localStorage.setItem(DIM_LAYOUT_KEY + ':' + dim, JSON.stringify(layout)); } catch(e){}
}
function visibleDimColumns(dim){
  const def = dimDefs[dim], layout = dimLayout(dim);
  return layout.order.map(id => def.columns.find(c => c.id === id)).filter(c => c && !layout.hidden.includes(c.id));
}
function renderDimColumnsMenu(){
  const menu = $('dimColumnsMenu'); if(!menu) return;
  const def = dimDefs[state.dim], layout = dimLayout(state.dim);
  const byId = Object.fromEntries(def.columns.map(c => [c.id, c]));
  menu.innerHTML = layout.order.map(id => {
    const c = byId[id]; if(!c) return '';
    const locked = id === 'who';
    return `<label class="dim-col-item ${locked ? 'locked' : ''}" draggable="${locked ? 'false' : 'true'}" data-dim-col="${id}">
      <span class="dim-col-grip">${locked ? '•' : '⋮⋮'}</span><input type="checkbox" ${layout.hidden.includes(id) ? '' : 'checked'} ${locked ? 'disabled checked' : ''} data-dim-toggle="${id}"><span>${c.label}</span></label>`;
  }).join('');
}
function updateDimLayout(dim, mutate){
  const layout = dimLayout(dim); mutate(layout);
  layout.order = layout.order.filter((id, i, arr) => arr.indexOf(id) === i && dimDefs[dim].columns.some(c => c.id === id));
  dimDefs[dim].columns.forEach(c => { if(!layout.order.includes(c.id)) layout.order.push(c.id); });
  layout.hidden = layout.hidden.filter(id => id !== 'who' && layout.order.includes(id));
  if(layout.order.every(id => layout.hidden.includes(id))) layout.hidden = layout.hidden.filter(id => id !== 'who');
  saveDimLayout(dim, layout); renderDim();
}


function renderDim(){
  const a = state.analytics;
  if (a){
    const cnt = def => dimDefs[def].rows().filter(r => (r.req || 0) > 0 || (r.tok || 0) > 0).length;
    $('cntModel').textContent = a ? cnt('model') : 0;
    $('cntAccount').textContent = a ? cnt('account') : 0;
    $('cntKey').textContent = a ? cnt('key') : 0;
  }
  const def = dimDefs[state.dim];
  const columns = visibleDimColumns(state.dim);
  const rows = def.rows()
    .filter(r => (r.req || 0) > 0 || (r.tok || 0) > 0)
    .sort((a, b) => (b.tok || 0) - (a.tok || 0));
  $('dimHead').innerHTML = '<tr>' + columns.map(c => `<th data-dim-col="${c.id}" draggable="true" class="${c.align === 'num' ? 'num' : ''}">${c.label}</th>`).join('') + '</tr>';
  if (!rows.length){
    $('dimBody').innerHTML = `<tr><td colspan="${columns.length}" class="skel">该区间暂无数据</td></tr>`;
    return;
  }
  const maxTok = Math.max(1, ...rows.map(r => r.tok || 0));
  // 小条只表示同一列里的大小对比：统一墨色，行身份由左侧标签给，不靠五种语义色。
  const colors = ['var(--fg)'];
  const canExpand = state.dim !== 'key';
  $('dimBody').innerHTML = rows.map((r, ri) => {
    const pct = (r.tok || 0) / maxTok * 100;
    const cacheCls = r.cache == null ? '' : r.cache >= 90 ? 'ratio-ok' : r.cache >= 60 ? 'ratio-gold' : 'ratio-bad';
    const remainTxt = r.remain != null
      ? (r.remain > 100 ? `${fmtCompact(r.remain)}` : `<span class="${r.remain > 10 ? '' : 'ratio-bad'}">${Number(r.remain).toFixed(1)}</span>`)
      : '—';
    const cells = {
      who: `${canExpand ? '<span class="expander">▶</span>' : ''}${r.who}`,
      req: numSpan(r.req),
      tok: `<div class="tokcell"><span class="t">${numSpan(r.tok)}</span><div class="minibar"><i style="width:${Math.max(2,pct)}%;--bar-color:${colors[ri % colors.length]}"></i></div><span class="sub">${r.tokSub || ''}</span></div>`,
      speed: r.speed != null ? Number(r.speed).toFixed(0) + ' tok/s' : '—',
      cache: fmtPct(r.cache),
      credit: (r.credit != null && r.credit !== '—') ? (Number(r.credit) > 0 ? '<b>' + r.credit + '</b>' : r.credit) : '—',
      remain: remainTxt,
      cost: r.cost != null ? fmtCostCny(r.cost) : '—',
    };
    return `<tr class="dim-row" data-key="${encodeURIComponent(r.key || '')}">` + columns.map(c => `<td class="${c.align === 'num' ? 'num ' : ''}${c.id === 'cache' ? cacheCls : ''}" data-dim-col="${c.id}">${cells[c.id] == null ? '—' : cells[c.id]}</td>`).join('') + '</tr>';
  }).join('');
  applyOpenKey();
}
/* 轮询重渲染后恢复展开行（openKey 在 renderDim 的点击委托里维护） */
function applyOpenKey(){
  if (!state.openKey) return;
  const tr = Array.from($('dimBody').children).find(el => el.dataset && el.dataset.key === state.openKey);
  if (!tr){ state.openKey = null; return; }
  const row = buildExpandRow(state.openKey);
  if (row){
    tr.insertAdjacentHTML('afterend', row);
    tr.classList.add('open');
  }
}

/* ---------------- 行展开：分布钻取 ---------------- */
function modelByAccount(modelName){
  const a = state.analytics;
  const out = [];
  for (const acc of (a.accounts || [])){
    const wm = (acc.window_models || {})[modelName];
    if (wm && (wm.tokens || wm.requests)){
      out.push({
        name: acc.nickname || acc.uid.slice(0, 8),
        realm: acc.realm,
        tokens: wm.tokens || 0,
        requests: wm.requests || 0,
      });
    }
  }
  return out.sort((x, y) => y.tokens - x.tokens);
}
function accountByModel(uid){
  const a = state.analytics;
  const acc = (a.accounts || []).find(x => x.uid === uid);
  if (!acc || !acc.window_models) return [];
  return Object.entries(acc.window_models)
    .filter(([, v]) => (v.tokens || 0) > 0 || (v.requests || 0) > 0)
    .map(([model, v]) => ({ name: model, tokens: v.tokens || 0, requests: v.requests || 0 }))
    .sort((x, y) => y.tokens - x.tokens);
}
function donutHTML(items, colors){
  const total = items.reduce((s, x) => s + x.tokens, 0) || 1;
  let acc = 0;
  const segs = items.map((x, i) => {
    const s0 = acc / total * 360; acc += x.tokens;
    const s1 = acc / total * 360;
    return `${colors[i % colors.length]} ${s0.toFixed(2)}deg ${s1.toFixed(2)}deg`;
  });
  const top = items[0];
  const topPct = top ? (top.tokens / total * 100) : 0;
  return `<div class="donut" style="background:conic-gradient(${segs.join(',')})">
    <div class="hole"><b>${topPct.toFixed(0)}%</b><span>${top ? top.name.slice(0, 9) : ''}</span></div>
  </div>`;
}
function buildExpandRow(rowKey){
  const cols = visibleDimColumns(state.dim).length;
  let items = [], label = '';
  if (state.dim === 'model'){
    items = modelByAccount(decodeURIComponent(rowKey));
    label = '各账号使用分布';
  } else if (state.dim === 'account'){
    items = accountByModel(decodeURIComponent(rowKey));
    label = '各模型使用分布';
  } else {
    return null;
  }
  if (!items.length){
    return `<tr class="dim-expand"><td colspan="${cols}"><div class="exp-wrap"><span class="exp-none">该区间暂无分布明细</span></div></td></tr>`;
  }
  const colors = ['var(--accent)', 'var(--blue)', 'var(--green)', 'var(--gold)', 'var(--red)',
                  'var(--accent-2)', 'var(--dim)', 'var(--line2)'];
  const total = items.reduce((s, x) => s + x.tokens, 0) || 1;
  // 超过 8 项聚合为「其他」
  let shown = items;
  if (items.length > 8){
    const head = items.slice(0, 7);
    const rest = items.slice(7);
    head.push({ name: `其他 ${rest.length} 项`, tokens: rest.reduce((s, x) => s + x.tokens, 0), requests: rest.reduce((s, x) => s + x.requests, 0) });
    shown = head;
  }
  const list = shown.map((x, i) => `<div class="exp-item">
      <i style="background:${colors[i % colors.length]}"></i>
      <span class="nm" title="${x.name}">${x.name}</span>
      <span class="pct">${(x.tokens / total * 100).toFixed(1)}%</span>
      <span class="val" ${Number.isFinite(x.tokens) ? `data-tip="${fullNum(x.tokens)}"` : ''}>${fmtCompact(x.tokens)}</span>
    </div>`).join('');
  return `<tr class="dim-expand"><td colspan="${cols}">
    <div class="exp-wrap">
      ${donutHTML(shown, colors)}
      <div style="flex:1;min-width:280px">
        <div class="exp-title">${label} · 共 ${items.length} 项 · ${fullNum(total)} tokens</div>
        <div class="exp-list">${list}</div>
      </div>
    </div>
  </td></tr>`;
}
$('dimBody').addEventListener('click', ev => {
  const tr = ev.target.closest('tr.dim-row');
  if (!tr) return;
  const next = tr.nextElementSibling;
  const isOpen = next && next.classList.contains('dim-expand');
  document.querySelectorAll('.dim-expand').forEach(x => x.remove());
  document.querySelectorAll('tr.dim-row.open').forEach(x => x.classList.remove('open'));
  if (isOpen){ state.openKey = null; return; } // 再点收起
  const row = buildExpandRow(tr.dataset.key);
  if (row){
    tr.insertAdjacentHTML('afterend', row);
    tr.classList.add('open');
    state.openKey = tr.dataset.key;
  } else {
    state.openKey = null;
  }
});

/* ---------------- 折叠区 ---------------- */
function renderPerfFold(){
  const p = state.perf;
  if (!p){ return; }
  $('foldPerfBadge').textContent = `近 ${fmtCompact(p.sampled)} 个样本 · 成功率 ${fmtPct(p.success_rate_pct)}`;
  const rows = [['首字延迟 TTFT', p.ttft_ms, v => fmtSec(v)], ['生成时长', p.generation_ms, v => fmtSec(v)],
                ['全程耗时', p.wall_ms, v => fmtSec(v)], ['生成速度', p.tokens_per_sec, v => v?.toFixed(1) + ' tok/s'],
                ['缓存命中', p.cache_hit_pct, v => fmtPct(v)]];
  $('foldPerf').innerHTML = `<table class="dim"><thead><tr>
    <th>指标</th><th class="num">平均</th><th class="num">P50</th><th class="num">P90</th><th class="num">P99</th><th class="num">最大</th></tr></thead>
    <tbody>${rows.map(([name, d, f]) => d ? `<tr>
      <td><b>${name}</b></td>
      <td class="num">${f(d.avg)}</td><td class="num">${f(d.p50)}</td><td class="num">${f(d.p90)}</td><td class="num">${f(d.p99)}</td><td class="num">${f(d.max)}</td>
    </tr>` : '').join('')}</tbody></table>`;
}

/* ============================================================
   事件
   ============================================================ */
$('rangeSeg').addEventListener('click', ev => {
  const btn = ev.target.closest('button'); if (!btn) return;
  [...$('rangeSeg').children].forEach(b => b.classList.toggle('on', b === btn));
  state.range = btn.dataset.range;
  $('rangeCustomBox').hidden = state.range !== 'custom';
  if(state.range === 'custom') prefillCustomRange();
  // 新区间的数字还没到：先把页头的旧读数清成占位，别让「全部」标题下面继续挂着本月的
  // 数字（那一段是页头最长的一行，误读代价最大）。取回后 renderKpis() 会重新写满。
  $('pageSub').textContent = '—';
  loadRange();
});
$('rangeCustomBox').addEventListener('change', () => loadRange(false));
$('usageBoardRefresh').addEventListener('click', () => loadRange(false, true));
$('hmRange').addEventListener('click', event => {
  const button = event.target.closest('[data-heat-range]');
  if (!button || button.getAttribute('aria-pressed') === 'true') return;
  heatRange = button.dataset.heatRange;
  buildHeatGrid(state.heat, true);
});
$('hmToday').addEventListener('click', () => {
  const cell = $('hmGrid').querySelector('[aria-current="date"]');
  if (!cell) return;
  selectHeatDay(cell);
  heatSelectedDay = null;
  $('hmScroll').scrollLeft = $('hmScroll').scrollWidth;
});
heatMobile.addEventListener('change', () => {
  if (!heatRange) buildHeatGrid(state.heat, true);
});
$('hmGrid').addEventListener('click', event => {
  const cell = event.target.closest('.hm-cell');
  if (cell) selectHeatDay(cell);
});
$('hmGrid').addEventListener('keydown', event => {
  const cell = event.target.closest('.hm-cell');
  if (!cell) return;
  const offsets = {ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1};
  if (!Object.hasOwn(offsets, event.key) && event.key !== 'Home' && event.key !== 'End') return;
  event.preventDefault();
  const cells = [...$('hmGrid').querySelectorAll('.hm-cell')];
  const last = cells.length - 1;
  const index = event.key === 'Home' ? 0 : event.key === 'End' ? last :
    Math.max(0, Math.min(last, cells.indexOf(cell) + offsets[event.key]));
  selectHeatDay(cells[index], true);
});
$('metricSeg').addEventListener('click', ev => {
  const btn = ev.target.closest('button'); if (!btn) return;
  [...$('metricSeg').children].forEach(b => b.classList.toggle('on', b === btn));
  state.metric = btn.dataset.metric;
  drawSeries();
});
$('dimTabs').addEventListener('click', ev => {
  const btn = ev.target.closest('button'); if (!btn) return;
  [...$('dimTabs').children].forEach(b => b.classList.toggle('on', b === btn));
  state.dim = btn.dataset.dim;
  state.openKey = null;
  renderDim();
  renderDimColumnsMenu();
});
const dimColumnsBtn = $('dimColumnsBtn');
const dimColumnsMenu = $('dimColumnsMenu');
if(dimColumnsBtn && dimColumnsMenu){
  dimColumnsBtn.addEventListener('click', ev => {
    ev.stopPropagation();
    const open = dimColumnsMenu.hidden;
    dimColumnsMenu.hidden = !open;
    dimColumnsBtn.setAttribute('aria-expanded', String(open));
    if(open) renderDimColumnsMenu();
  });
  dimColumnsMenu.addEventListener('change', ev => {
    const id = ev.target && ev.target.dataset && ev.target.dataset.dimToggle;
    if(!id || id === 'who') return;
    updateDimLayout(state.dim, layout => {
      const hidden = new Set(layout.hidden);
      if(ev.target.checked) hidden.delete(id); else hidden.add(id);
      layout.hidden = Array.from(hidden);
    });
    renderDimColumnsMenu();
  });
  let dragId = '';
  dimColumnsMenu.addEventListener('dragstart', ev => {
    const item = ev.target.closest('.dim-col-item');
    if(!item || item.classList.contains('locked')) return;
    dragId = item.dataset.dimCol;
    ev.dataTransfer.effectAllowed = 'move';
    ev.dataTransfer.setData('text/plain', dragId);
  });
  dimColumnsMenu.addEventListener('dragover', ev => {
    if(ev.target.closest('.dim-col-item')) ev.preventDefault();
  });
  dimColumnsMenu.addEventListener('drop', ev => {
    ev.preventDefault();
    const target = ev.target.closest('.dim-col-item');
    const toId = target && target.dataset.dimCol;
    if(!dragId || !toId || dragId === toId) return;
    updateDimLayout(state.dim, layout => {
      const from = layout.order.indexOf(dragId), to = layout.order.indexOf(toId);
      if(from < 0 || to < 0) return;
      layout.order.splice(from, 1); layout.order.splice(to, 0, dragId);
    });
    dragId = '';
    renderDimColumnsMenu();
  });
  document.addEventListener('click', ev => {
    if(!dimColumnsMenu.hidden && !ev.target.closest('#dimColumnsMenu, #dimColumnsBtn')){
      dimColumnsMenu.hidden = true; dimColumnsBtn.setAttribute('aria-expanded', 'false');
    }
  });
}
renderDimColumnsMenu();
window.addEventListener('resize', () => { drawSeries(); drawSparks(); });

/* 数字悬停：复用面板全局 [data-tip] 气泡（ensureHoverTip 的委托监听），
   本页的 numSpan/data-tip 元素自动生效。 */
try { ensureHoverTip(); } catch(e){}

/* 剩余用量 / 积分扣减 / 积分获取历史：数据由原版管道（loadRemainingUsage /
   loadCreditHistory / loadCreditGrants）画进折叠区；展开时按需再刷新一次
   （老版是每次进入看板都拉，这里收窄到按需）。积分扣减历史要跟随本页的范围
   选择器（旧管线的 analyticsRange 只认 today/week/month/all/custom）。 */
function syncOldRange(){
  const r = state.range;
  analyticsRange = (r === 'd3' || r === 'd30') ? 'today' : r;
}
{
  const rb = $('foldRemainBox');
  if (rb) rb.addEventListener('toggle', () => { if (rb.open) { try{ loadRemainingUsage(); }catch(e){} } });
  const cb = $('foldCreditsBox');
  if (cb) cb.addEventListener('toggle', () => { if (cb.open) { try{ syncOldRange(); loadCreditHistory(); }catch(e){} } });
  const gb = $('foldGrantsBox');
  if (gb) gb.addEventListener('toggle', () => { if (gb.open) { try{ loadCreditGrants(); }catch(e){} } });
}

/* ============================================================
   启动与对外接线
   ============================================================ */
function wbaTick(){
  if(currentMainTab !== 'analytics' || document.hidden) return;
  loadRange(true);
  if(!boardRecentInFlight && Date.now() - boardRecentAt >= 5000){
    boardRecentAt = Date.now();
    boardRecentInFlight = true;
    loadRecent().finally(() => { boardRecentInFlight = false; });
  }
  if(Date.now() - boardDetailsAt >= 30000){
    boardDetailsAt = Date.now();
    if($('foldRemainBox').open) loadRemainingUsage();
    if($('foldGrantsBox').open) loadCreditGrants();
    if($('foldCreditsBox').open){ syncOldRange(); loadCreditHistory(); }
  }
}
window.loadAnalytics = wbaTick;
window.loadAnalyticsMatrix = function(){};
window.wbaLoad = wbaTick;
window.wbaRenderCost = function(){ renderKpis(); renderDim(); };
/* 面板每 5 秒扫描全页表格并自动接排序（applyAllTableSorts）：把本页表格登记进
   禁排名单，避免表头被挂上排序箭头、破坏紧凑版式。剩余用量 / 积分扣减 / 积分
   获取三张表沿用原版的排序接线（自带 id 且已登记），不在此列。 */
if (typeof SORT_DENY_TABLES !== 'undefined' && SORT_DENY_TABLES && SORT_DENY_TABLES.add){
  ['dimTable', 'foldPerf'].forEach(function(id){ SORT_DENY_TABLES.add(id); });
}

})();
