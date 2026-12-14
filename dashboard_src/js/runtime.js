function renderConsoleAccountHealth(accts){
  const box = document.getElementById('consoleAccountHealth');
  if(!box) return;
  const groups = [];
  for(const realm of Object.keys(CHANNEL_INPUTS)){
    if((RUNTIME_REALM !== 'all' && RUNTIME_REALM !== realm) || !runtimeRealmAvailable(realm)) continue;
    const label = realmLabel(realm);
    if(realm === 'minimax'){
      const subscriptions = window.MINIMAX_ACCOUNTS || [];
      const enabled = window.MINIMAX_PLAN?.enabled ? subscriptions.filter(account => account.enabled).length : 0;
      groups.push({label, total: subscriptions.length, ok: enabled, qualifier: '启用'});
    }else if(realm === 'trae'){
      const accounts = window.TRAE_ACCOUNTS || [];
      groups.push({label, total: accounts.length, ok: accounts.filter(account => account.enabled).length, qualifier: '启用'});
    }else if(API_TEXT_CHANNELS.includes(realm)){
      const accounts = window.API_CHANNEL_ACCOUNTS?.[realm] || [];
      groups.push({label, total: accounts.length, ok: accounts.filter(account => account.enabled).length, qualifier: '启用'});
    }else if(realm === 'codearts'){
      const stats = window.CODEARTS_OVERVIEW?.stats;
      groups.push({label, total: stats?.total || 0, ok: stats?.healthy || 0, qualifier: '可用',
        unknown: !stats});
    }else{
      const accounts = (accts || []).filter(account => (account.realm || 'intl') === realm);
      groups.push({label, total: accounts.length, ok: accounts.filter(accountIsHealthy).length, qualifier: '可用'});
    }
  }
  box.innerHTML = groups.map(g => {
    if(!g.total) return '<div class="console-health-row"><span>' + esc(g.label) + '</span>'
      + '<div class="console-health-track" aria-hidden="true"></div><strong class="console-health-unconfigured">'
      + (g.unknown ? '等待状态' : '未接入') + '</strong></div>';
    const ratio = Math.max(0, Math.min(100, g.ok / g.total * 100));
    return '<div class="console-health-row"><span>' + esc(g.label) + '</span>'
      + '<div class="console-health-track" role="progressbar" aria-label="' + esc(g.label) + '账号' + g.qualifier + '比例" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + ratio.toFixed(1) + '"><span class="console-health-fill" style="width:' + ratio + '%"></span></div>'
      + '<strong>' + g.ok + ' / ' + g.total + ' ' + g.qualifier + '</strong></div>';
  }).join('');
}
function renderConsoleUsageChart(rows){
  const cv = document.getElementById('consoleUsageChart');
  if(!cv) return;
  const vals = rows.map(r => Math.max(0, Number(r.total_tokens) || 0));
  const hasUsage = vals.some(value => value > 0);
  const empty = document.getElementById('consoleUsageEmpty');
  cv.hidden = !hasUsage;
  if(empty){
    empty.hidden = hasUsage;
    if(!hasUsage) empty.textContent = rows.length ? '当前页请求暂无 Token 用量' : '当前页暂无请求';
  }
  if(!hasUsage) return;
  const host = cv.parentElement;
  if(!host || !host.clientWidth) return;
  const style = getComputedStyle(host);
  const available = host.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
  const W = Math.max(1, available), H = 168;
  const dpr = window.devicePixelRatio || 1;
  cv.width = W * dpr; cv.height = H * dpr;
  const ctx = cv.getContext('2d');
  if(!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const ink = style.getPropertyValue('--dim').trim() || '#4e5969';
  const grid = style.getPropertyValue('--line').trim() || '#e3e8ef';
  const color = style.getPropertyValue('--chart-bar').trim() || '#1677ff';
  const pad = {l: 44, r: 10, t: 8, b: 30};
  const iw = W - pad.l - pad.r, ih = H - pad.t - pad.b;
  const max = Math.ceil(Math.max(...vals) / 4) * 4;
  ctx.font = '11px ' + getComputedStyle(document.body).fontFamily;
  ctx.textBaseline = 'middle'; ctx.fillStyle = ink;
  for(let i = 0; i <= 4; i++){
    const y = pad.t + ih - ih * i / 4;
    ctx.strokeStyle = grid; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad.l, y); ctx.lineTo(W - pad.r, y); ctx.stroke();
    ctx.fillText(fmtCompact(max * i / 4), 4, y);
  }
  const step = iw / rows.length, bw = Math.max(2, Math.min(24, step * .62));
  rows.forEach((r, i) => {
    const h = vals[i] / max * ih;
    const x = pad.l + i * step + (step - bw) / 2;
    ctx.fillStyle = color;
    if(h > 0) ctx.fillRect(x, pad.t + ih - h, bw, h);
    if(rows.length <= 12 || i % Math.ceil(rows.length / 6) === 0){
      const label = String(r.model || '—');
      ctx.fillStyle = ink; ctx.textAlign = 'center'; ctx.textBaseline = 'top';
      ctx.fillText(label.length > 11 ? label.slice(0, 10) + '…' : label, Math.max(pad.l + 25, Math.min(W - 30, x + bw / 2)), H - 20);
    }
  });
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
}
function renderConsoleInsights(rows, accts){
  CONSOLE_INSIGHT_ROWS = rows || [];
  renderConsoleUsageChart(CONSOLE_INSIGHT_ROWS);
  const totals = new Map();
  CONSOLE_INSIGHT_ROWS.forEach(r => {
    const tokens = Number(r.total_tokens) || 0;
    if(tokens <= 0) return;
    const id = String(r.model || '未命名模型');
    totals.set(id, (totals.get(id) || 0) + tokens);
  });
  const ranked = Array.from(totals).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const total = Array.from(totals.values()).reduce((n, value) => n + value, 0);
  const note = document.getElementById('consoleUsageNote');
  if(note) note.textContent = '当前页 ' + CONSOLE_INSIGHT_ROWS.length + ' 条请求 · 非时间序列';
  const share = document.getElementById('consoleModelShare');
  if(share){
    share.hidden = !ranked.length;
    share.innerHTML = ranked.map(([id, tokens]) => {
      const ratio = tokens / total * 100;
      return '<div class="console-share-row"><span class="console-share-name" title="' + esc(id) + '">' + esc(id) + '</span>'
        + '<span class="console-share-track"><span class="console-share-fill" style="display:block;width:' + ratio + '%"></span></span>'
        + '<span class="console-share-value">' + fmtCompact(tokens) + ' · ' + ratio.toFixed(1) + '%</span></div>';
    }).join('');
  }
  renderConsoleAccountHealth(accts || []);
}

/* ------------------------------- dashboard ------------------------------ */
let REFRESH_RUNNING = false;
let REFRESH_QUEUED = false;
let REFRESH_GEN = 0;
const RUNTIME_REFRESH_TIMEOUT_MS = 20000;
let RUNTIME_SUMMARY = null;
const RECENT_SNAPSHOTS = new Map();
async function recentSnapshot(url, hold, signal){
  const cached = RECENT_SNAPSHOTS.get(url);
  if(hold && cached) return cached;
  const data = await getJSON(url + '&watch=1' + (cached && cached.revision
    ? '&rev=' + encodeURIComponent(cached.revision) : ''), {signal});
  signal?.throwIfAborted();
  if(data.unchanged && cached) return cached;
  RECENT_SNAPSHOTS.delete(url);
  RECENT_SNAPSHOTS.set(url, data);
  if(RECENT_SNAPSHOTS.size > 12) RECENT_SNAPSHOTS.delete(RECENT_SNAPSHOTS.keys().next().value);
  return data;
}
/* 网关状态灯：侧栏脚上的圆点与文字（#nextStatusDot / #nextStatusText）。
   连不上反代时圆点转红、文字改成「无法连接反代」，恢复后由下一轮刷新改回。 */
function setGatewayStatus(err){
  const dot = document.getElementById('nextStatusDot');
  if(dot) dot.classList.toggle('err', !!err);
  const text = document.getElementById('nextStatusText');
  if(text) text.textContent = err ? '无法连接反代' : '网关运行中';
  const runtimeDot = document.getElementById('runtimeGatewayDot');
  if(runtimeDot) runtimeDot.classList.toggle('err', !!err);
  const runtimeText = document.getElementById('runtimeGatewayText');
  if(runtimeText) runtimeText.textContent = err ? '网关不可达' : '网关在线';
}
function stopRuntimeRefresh(){
  REFRESH_GEN++;
  REFRESH_QUEUED = false;
  const active = REFRESH_RUNNING;
  REFRESH_RUNNING = false;
  if(active) active.abort();
}

async function refresh(polled = false, recentOnly = false){
  // 定时轮询复用正在进行的一轮。同范围手动刷新合并为一次补跑。
  if(polled && REFRESH_RUNNING) return;
  REFRESH_GEN++;
  if(REFRESH_RUNNING){
    REFRESH_QUEUED = {recentOnly: recentOnly && (REFRESH_QUEUED?.recentOnly ?? true)};
    return;
  }
  const active = new AbortController();
  REFRESH_RUNNING = active;
  const deadline = setTimeout(() => active.abort(), RUNTIME_REFRESH_TIMEOUT_MS);
  const gen = REFRESH_GEN;
  try { await refreshInner(gen, polled === true, recentOnly, active.signal); }
  finally {
    clearTimeout(deadline);
    active.abort();
    if(REFRESH_RUNNING === active){
      REFRESH_RUNNING = false;
      if(REFRESH_QUEUED){
        const queued = REFRESH_QUEUED;
        REFRESH_QUEUED = false;
        refresh(false, queued.recentOnly);
      }
    }
  }
}
// 展示货币切换后，把带费用的视图就地重画：各接口有服务端 TTL 缓存，
// 重新拉取的代价很小，不必为每处维护一份数据副本。
function refreshAllCostViews(){
  if(currentMainTab === 'runtime') refresh();
  if(currentMainTab === 'analytics'){
    if(window.wbaRenderCost) window.wbaRenderCost();
    loadAnalytics();
  }
}
async function refreshInner(gen, polled, recentOnly, signal){
  const scope = RUNTIME_REALM;
  const scopeQuery = '?realm=' + encodeURIComponent(scope);
  let summary, recent;
  try{
    const cachedSummary = recentOnly && RUNTIME_SUMMARY?.scope === scope ? RUNTIME_SUMMARY : null;
    [summary, recent] = await Promise.all([
      cachedSummary || Promise.all([
        getJSON('/usage' + scopeQuery, {...POLL_READ, signal}),
        getJSON('/usage/perf' + scopeQuery, {...POLL_READ, signal}),
      ]).then(([usage, perf]) => ({scope, usage, perf})),
      recentSnapshot(recentUrl(), polled && RECENT_PINNED, signal),
    ]);
    // 取数期间又发起了更新的一轮（例如刚切了区域），这批结果已经过期，
    // 丢弃过期结果，避免把旧区域的数字画上去。
    if(gen !== REFRESH_GEN) return;
    RUNTIME_SUMMARY = summary;
    setGatewayStatus(false);
  }catch(e){
    if(gen === REFRESH_GEN){
      setGatewayStatus(true);
      if(String(e.message) !== 'unauthorized'){
        document.getElementById('meta').innerHTML = '<b>无法连接反代</b>';
        const result = document.getElementById('recent');
        if(result?.getAttribute('aria-busy') === 'true'){
          result.setAttribute('aria-busy', 'false');
          result.innerHTML = '<div class="empty">请求列表加载失败，请重试。</div>';
        }
      }
    }
    return;
  }

  const {usage: t, perf} = summary;
  const metaEl = document.getElementById('meta');
  if(metaEl) metaEl.innerHTML = '';
  document.getElementById('logfile').textContent = t.log_file || '';
  const rEl = document.getElementById('realm'); if(rEl) rEl.textContent = t.realm ? ' · ' + t.realm : '';

  const accts = window.ACCOUNTS || [];
  if(t.usd_cny) costUsdRate = Number(t.usd_cny) || costUsdRate;
  const rate = perf.success_rate_pct;
  const sample = perf.sampled ? '最近 ' + fmt(perf.sampled) + ' 条请求' : '暂无样本';
  const firstToken = perf.ttft_ms?.p50;
  document.getElementById('cards').innerHTML =
    card('调用量', fmt(t.requests || 0), '累计请求') +
    card('Token 用量', fmt(t.total_tokens || 0), '累计 Token') +
    card('成功率', rate == null ? '—' : pct(rate), sample, perf.errors ? 'warn' : '') +
    card('首字延迟', firstToken == null ? '—' : fmt(firstToken) + ' <span class="unit">ms</span>', '中位数 · ' + sample);

  const total = recent.total || 0;
  if(recent.history_reset){
    resetRecentHistory();
    toast('分页记录已失效，已返回最新记录', 'info');
  }
  RECENT_ANCHOR = recent.snapshot || '';
  RECENT_OLDER_CURSOR = recent.older_cursor || '';
  RECENT_PAGE = recent.page || 1;
  RECENT_TOTAL_PAGES = recent.total_pages || Math.max(1, Math.ceil(total / RECENT_LIMIT));

  const pageInfo = document.getElementById('recentPageInfo');
  if(pageInfo){
    const lowerBound = recent.total_exact === false;
    const prefix = RECENT_BEFORE ? '较早记录 · ' : '';
    pageInfo.textContent = prefix + '第 ' + RECENT_PAGE + ' 页 · '
      + (RECENT_OLDER_CURSOR ? '已扫描 ' + fmt(recent.scanned || 0) + ' 行，命中 ' + fmt(total) + ' 条，可继续查找更早记录'
        : lowerBound ? '至少 ' + fmt(total) + ' 条' : '共 ' + fmt(total) + ' 条记录');
  }
  document.getElementById('recent').setAttribute('aria-busy', 'false');
  const older = document.getElementById('recentOlder');
  if(older) { older.hidden = !RECENT_OLDER_CURSOR; older.disabled = false; }
  const newer = document.getElementById('recentNewer');
  if(newer) { newer.hidden = !RECENT_HISTORY.length; newer.disabled = false; }
  const live = document.getElementById('recentLive');
  if(live) { live.hidden = !RECENT_PINNED; live.disabled = false; }
  const btnPrev = document.getElementById('btnRecentPrev');
  if(btnPrev) btnPrev.disabled = (RECENT_PAGE <= 1);
  const btnNext = document.getElementById('btnRecentNext');
  if(btnNext) btnNext.disabled = (RECENT_PAGE >= RECENT_TOTAL_PAGES);
  const btnBox = document.getElementById('recentPageButtons');
  if(btnBox){
    const pages = generatePageList(RECENT_PAGE, RECENT_TOTAL_PAGES);
    const html = pages.map(p => {
      if(p === '...'){
        return '<span class="pager-ellipsis">…</span>';
      }
      const active = (p === RECENT_PAGE);
      return '<button class="range-btn pg' + (active ? ' active' : '') + '"'
        + (active ? ' aria-current="page"' : '') + ' onclick="gotoRecentPage(' + p + ')">' + p + '</button>';
    }).join('');
    if(btnBox.dataset.pageButtons !== html){
      btnBox.innerHTML = html;
      btnBox.dataset.pageButtons = html;
    }else{
      btnBox.querySelectorAll('button').forEach(button => { button.disabled = false; });
    }
  }

  const rows = recent.rows || [];
  // 过滤下拉的选项池与「扫描了多少行」都从这一份响应里更新。
  syncRecentFilterOptions(rows, t.accounts_map);
  renderConsoleInsights(rows, accts);
  // Terminal state of a request. Rows written before the outcome field only
  // carry error/status, so fall back to that; a client cancellation is shown
  // apart from a real failure because the gateway did nothing wrong.
  // 非完成的徽章是可点的：点开就是这一行的失败详情（状态码 + 上游原话）。
  const outcomeBadge = (r, idx) => {
    const o = r.outcome || (r.error ? 'failed' : 'completed');
    if(o === 'completed') return '<span class="badge ok">完成</span>';
    const cls = o === 'client_aborted' ? 'off' : (o === 'upstream_aborted' ? 'warn' : 'bad');
    const label = o === 'client_aborted' ? '客户端取消' : (o === 'upstream_aborted' ? '上游中断' : '失败');
    const open = (typeof idx === 'number')
      ? ' onclick="openRecentFailDetail(' + idx + ', this)" aria-haspopup="dialog" title="查看失败详情"' : '';
    return '<button type="button" class="badge ' + cls + ' badge-btn"' + open + '>' + label + '</button>';
  };
  const countEl = document.getElementById('recentCount');
  if(countEl) countEl.textContent = '（本页 ' + fmt(rows.length) + ' 条）';
  // 推理强度：这次请求实际跑在哪个档位（网关写入 usage 行时的 reasoning_effort）。
  // v1.6.16 拆分为独立「推理强度」列展示。
  // 账号列显示昵称：uid -> 昵称取自 /usage 的 accounts_map（当前账号池）。
  // 已删除/不存在的账号回退到 uid 前 8 位，避免留空。
  const acctName = (uid) => {
    if(!uid) return '—';
    const m = (t.accounts_map && t.accounts_map[uid]);
    return (m && m.nickname) ? m.nickname : String(uid).slice(0,8);
  };
  // 5 秒一轮的重画里，内容没变就不碰 DOM：实测 100 行时一次 innerHTML 重写要花
  // ~10ms 解析 + 50~65ms 强制布局（每个 tick 一个 57~77ms 的长任务），而相邻两轮
  // 里有 1/4~1/2 的轮次数据逐字节相同——代价全白付。指纹覆盖所有会画进表格的
  // 输入：行数据本身（JSON 快照，任何字段变化都算）、页码/每页条数/区域、账号
  // 昵称（来自 /usage 的 accounts_map，与行分开变化）、以及价格列的三个开关
  // （PRICING_ON、CNY/USD 显示币种、汇率——它们和行数据分开变化，漏一个就会
  // 让"切换币种"这类操作被指纹挡住、表格停在旧币种上）。相同就整段跳过：
  // 不重拼 HTML、不重排、不重挂悬停明细。
  const recentFp = [
    total, RECENT_PAGE, RECENT_LIMIT, scope, recentUrl(),
    PRICING_ON ? '1' : '0', costCurrency, costUsdRate,
    rows.map(r => acctName(r.account) + '\u0000' + (r.key_name || '')).join('\u0001'),
    JSON.stringify(rows),
  ].join('\u0002');
  if(recentFp === lastRecentFp) return;
  lastRecentFp = recentFp;
  COST_TIP_ROWS.clear();
  const buildRecentTable = tableRows => (RECENT_RENDER.tableRows = tableRows).length ?
    '<table class="data-cards"><thead><tr><th class="t c-time">时间</th><th class="t c-model">模型</th><th class="t c-effort">推理强度</th><th class="t c-acct">账号</th><th class="t c-key">API Key</th><th class="t c-mode">模式</th><th class="t c-result">结果</th><th class="num c-elapsed">耗时</th><th class="num c-ttft">首字</th><th class="num c-speed">速度</th><th class="num">输入</th><th class="num">输出</th><th class="num">思考</th><th class="num">缓存</th><th class="num">总 token</th><th class="num">积分</th><th class="num pricing-col cost-cell">估算价格</th></tr></thead><tbody>'
    + tableRows.map((r, i) => {
        // 关闭时不登记悬停明细，也不挂 data-cost-key：列还在（观感不变），
        // 但没有任何可解释的价格，省掉整张表的明细构建与 hover 开销。
        const costKey = PRICING_ON ? costRowKey(r, i) : '';
        if(costKey) COST_TIP_ROWS.set(costKey, r);
        return '<tr>'
        + '<td class="mono c-time t" data-label="时间">' + esc((r.iso||'').replace('T',' ').slice(5)) + '</td>'
        + '<td class="mono c-model t" data-label="模型" title="' + esc(r.model) + '">' + esc(r.model)
        + (scope === 'all' && Object.hasOwn(CHANNEL_INPUTS, r.realm)
          ? '<span class="badge mini runtime-request-route">' + realmLabel(r.realm) + '</span>' : '') + '</td>'
        + '<td class="t c-effort" data-label="推理强度">' + (r.reasoning_effort ? ('<span class="badge-effort">' + esc(r.reasoning_effort) + '</span>') : '<span class="dim">—</span>') + '</td>'
        + '<td class="mono c-acct t" data-label="账号" title="' + esc(r.account||'') + '">' + esc(acctName(r.account)) + '</td>'
        + '<td class="mono c-key t" data-label="API Key" title="' + esc(r.key||'') + '">' + esc(r.key_name || '—') + '</td>'
        + '<td class="t c-mode" data-label="模式"><span class="badge ' + (r.stream?'s':'') + '">' + (r.stream?'流式':'非流式') + '</span></td>'
        + '<td class="t c-result" data-label="结果">' + outcomeBadge(r, i) + '</td>'
        + '<td class="c-elapsed num" data-label="耗时">' + ms(r.elapsed_ms) + '</td>'
        + '<td class="c-ttft num" data-label="首字">' + ms(r.ttft_ms) + '</td>'
        + '<td class="num" data-label="速度">' + (r.tokens_per_sec ? r.tokens_per_sec.toFixed(1) : '—') + '</td>'
        + '<td class="num" data-label="输入">' + fmt(r.prompt_tokens) + '</td>'
        + '<td class="num" data-label="输出">' + fmt(r.completion_tokens) + '</td>'
        + '<td class="c-think num" data-label="思考">' + fmt(r.reasoning_tokens) + '</td>'
        + '<td class="num" data-label="缓存">' + (r.cache_hit_pct!=null ? r.cache_hit_pct+'%' : '—') + '</td>'
        + '<td class="num" data-label="总 token"><b>' + fmt(r.total_tokens) + '</b></td>'
        + '<td class="c-credit num" data-label="积分">' + (r.realm === 'loomy' ? loomyPoints(r.credit)
          : r.credit != null ? Number(r.credit).toFixed(2) : '—') + '</td>'
        + '<td data-label="OpenRouter 价估算" class="cost-cell pricing-col num"'
        +   (costKey ? ' data-cost-key="' + esc(costKey) + '"' : '') + '>'
        +   fmtCost(r.cost_cny)
        +   (r.cost_backfilled ? '<span class="dim">*</span>' : '')
        + '</td>'
      + '</tr>';
      }).join('') + '</tbody></table>'
    : '<div class="empty">还没有请求记录</div>';
  RECENT_RENDER = {rows: rows, acctName: acctName, buildTable: buildRecentTable};
  renderRecentView();
  reanchorCostTip();
}

(async function initDashboard(){
  await bootPanel();
})();

/* 侧栏尽早建：区块是静态标记，现场生成不依赖任何接口。原来只在
   switchMainTab() 里建，而它排在启动链的末端——/panel/status、/settings、
   /realm 三趟串行往返，再加 Promise.all 里那批数据加载（含走上游的
   /panel/model-catalog 与国内版成长任务）之后才轮到，所以刷新时左侧要先空一列、
   过一会儿才补上。这里在 DOMContentLoaded 就建（head 里那段已按 ?tab=
   与上次选择定好 .active），switchMainTab() 那次会因清单未变直接返回，
   不会重建、也不会闪。 */
document.addEventListener('DOMContentLoaded', function(){
  initPageNav(document.querySelector('.main-page.active'));
});

let RECENT_LIMIT = parseInt(localStorage.getItem('WB_RECENT_LIMIT') || '20', 10);
if(![10, 20, 50, 100].includes(RECENT_LIMIT)) RECENT_LIMIT = 20;
let RECENT_PAGE = 1;
let RECENT_TOTAL_PAGES = 1;
// 最近请求表上次真正画进 DOM 的内容指纹（见 refreshInner 里的 recentFp）。
// 5 秒一轮的重画代价几乎全在布局（100 行实测 50~65ms），数据没变就不该重画。
let lastRecentFp = null;
let RECENT_RENDER = null;
const RECENT_FILTERS = {query: '', outcome: '', account: '', model: '', key: ''};
let RECENT_SEARCH_TIMER;
let RECENT_BEFORE = '';
let RECENT_OLDER_CURSOR = '';
let RECENT_ANCHOR = '';
let RECENT_PINNED = false;
const RECENT_HISTORY = [];
// 三个过滤下拉的选项池：跨轮次累积。切到某个账号之后当前页只剩这一个账号，
// 若每轮都按当前页重建选项，其它账号就会从下拉里消失、想切回去还得先清筛选。
const RECENT_OPTIONS = {account: new Map(), model: new Set(), key: new Map()};
const RECENT_FILTER_IDS = {
  query: 'recentSearchFilter', outcome: 'recentOutcomeFilter',
  account: 'recentAccountFilter', model: 'recentModelSelect', key: 'recentKeySelect',
};
function recentServerFilters(){
  return Object.keys(RECENT_FILTERS).filter(k => RECENT_FILTERS[k]);
}
function recentUrl(){
  let url = '/usage/recent?limit=' + RECENT_LIMIT + '&page=' + RECENT_PAGE
    + '&realm=' + encodeURIComponent(RUNTIME_REALM);
  recentServerFilters().forEach(k => {
    url += '&' + (k === 'query' ? 'q' : k) + '=' + encodeURIComponent(RECENT_FILTERS[k]);
  });
  if(RECENT_BEFORE) url += '&before=' + encodeURIComponent(RECENT_BEFORE);
  return url + '&snapshot=' + encodeURIComponent(RECENT_PINNED && RECENT_ANCHOR || 'latest');
}

function resetRecentHistory(){
  RECENT_BEFORE = RECENT_OLDER_CURSOR = '';
  RECENT_ANCHOR = '';
  RECENT_PINNED = false;
  RECENT_HISTORY.length = 0;
}

function scheduleRecentSearch(){
  clearTimeout(RECENT_SEARCH_TIMER);
  RECENT_SEARCH_TIMER = setTimeout(submitRecentSearch, 320);
}

function cancelPendingRecentSearch(){
  clearTimeout(RECENT_SEARCH_TIMER);
  const input = document.getElementById('recentSearchFilter');
  if(input) input.value = RECENT_FILTERS.query;
}

function submitRecentSearch(explicit = false){
  clearTimeout(RECENT_SEARCH_TIMER);
  if(currentMainTab !== 'runtime') return;
  const value = document.getElementById('recentSearchFilter')?.value || '';
  const query = value.trim();
  if(explicit && RECENT_FILTERS.query === query) reloadRecentResults();
  else setRecentFilter('query', query);
}

function reloadRecentResults(){
  stopRuntimeRefresh();
  const result = document.getElementById('recent');
  if(result){
    result.setAttribute('aria-busy', 'true');
    result.innerHTML = '<div class="empty">正在加载请求…</div>';
  }
  const pager = document.getElementById('recentPagination');
  pager?.querySelectorAll('button').forEach(button => { button.disabled = true; });
  lastRecentFp = '';
  return refresh(false, true);
}

function setRecentFilter(key, value){
  if(!Object.hasOwn(RECENT_FILTERS, key)) return;
  const v = value || '';
  if(RECENT_FILTERS[key] === v) return;
  RECENT_FILTERS[key] = v;
  resetRecentHistory();
  RECENT_PAGE = 1;
  reloadRecentResults();
}
function clearRecentFilters(){
  clearTimeout(RECENT_SEARCH_TIMER);
  Object.keys(RECENT_FILTERS).forEach(k => { RECENT_FILTERS[k] = ''; });
  Object.keys(RECENT_FILTER_IDS).forEach(k => {
    const el = document.getElementById(RECENT_FILTER_IDS[k]);
    if(el) el.value = '';
  });
  RECENT_PAGE = 1;
  resetRecentHistory();
  reloadRecentResults();
}

function openRecentHistory(older){
  if(older){
    if(!RECENT_OLDER_CURSOR) return;
    RECENT_HISTORY.push({before: RECENT_BEFORE, page: RECENT_PAGE});
    RECENT_BEFORE = RECENT_OLDER_CURSOR;
    RECENT_PAGE = 1;
  }else{
    if(!RECENT_HISTORY.length) return;
    const previous = RECENT_HISTORY.pop();
    RECENT_BEFORE = previous.before;
    RECENT_PAGE = previous.page;
  }
  RECENT_OLDER_CURSOR = '';
  RECENT_PINNED = true;
  reloadRecentResults();
}

function openRecentLive(){
  resetRecentHistory();
  RECENT_PAGE = 1;
  reloadRecentResults();
}
function fillRecentSelect(id, allLabel, items, current){
  const sel = document.getElementById(id);
  if(!sel) return;
  const opts = ['<option value="">' + esc(allLabel) + '</option>'];
  items.forEach(pair => {
    const value = pair[0], label = pair[1];
    opts.push('<option value="' + esc(value) + '"'
      + (value === current ? ' selected' : '') + '>' + esc(label) + '</option>');
  });
  const html = opts.join('');
  if(sel.dataset.recentOptions !== html){
    sel.innerHTML = html;
    sel.dataset.recentOptions = html;
  }
  if(sel.value !== (current || '')) sel.value = current || '';
}
// 选项池只增不减：见过的账号 / 模型 / Key 一直留在下拉里。
function syncRecentFilterOptions(rows, accountsMap){
  (rows || []).forEach(r => {
    const uid = String(r.account || '');
    if(uid && !RECENT_OPTIONS.account.has(uid)){
      const m = (accountsMap || {})[uid];
      RECENT_OPTIONS.account.set(uid, (m && m.nickname) ? m.nickname : uid.slice(0, 8));
    }
    if(r.model) RECENT_OPTIONS.model.add(String(r.model));
    const k = String(r.key || '');
    if(k && !RECENT_OPTIONS.key.has(k)) RECENT_OPTIONS.key.set(k, r.key_name || k);
  });
  const acctItems = [...RECENT_OPTIONS.account.entries()]
    .sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  fillRecentSelect('recentAccountFilter', '全部账号', acctItems, RECENT_FILTERS.account);
  fillRecentSelect('recentModelSelect', '全部模型',
    [...RECENT_OPTIONS.model].sort().map(m => [m, m]), RECENT_FILTERS.model);
  fillRecentSelect('recentKeySelect', '全部 Key',
    [...RECENT_OPTIONS.key.entries()], RECENT_FILTERS.key);
  const outcomeSel = document.getElementById('recentOutcomeFilter');
  if(outcomeSel) outcomeSel.value = RECENT_FILTERS.outcome || '';
}
function renderRecentView(){
  if(!RECENT_RENDER) return;
  const {rows} = RECENT_RENDER;
  const serverCount = recentServerFilters().length;
  const count = document.getElementById('recentFilterCount');
  if(count){
    count.textContent = serverCount ? '已应用 ' + serverCount + ' 项筛选' : '';
  }
  const box = document.getElementById('recent');
  if(!rows.length){
    box.innerHTML = serverCount
      ? '<div class="console-filter-empty">这段记录中没有匹配的请求</div>'
      : '<div class="console-filter-empty">暂无请求记录</div>';
  } else {
    box.innerHTML = RECENT_RENDER.buildTable(rows);
  }
}

/* 请求失败详情：点结果列的「失败 / 上游中断 / 客户端取消」徽章展开。
   usage 行里能看到的都摆出来，上游原话整段可选中、可复制（落盘时已截断 200 字，
   这一点在弹窗里也写明，免得有人以为网关把错误吃掉了）。 */
let recentFailTrigger = null;

function openRecentFailDetail(idx, trigger){
  const rows = (RECENT_RENDER && RECENT_RENDER.tableRows) || [];
  showRecentFailDetail(rows[idx], trigger);
}
function showRecentFailDetail(r, trigger){
  const mask = document.getElementById('recentFailModal');
  if(!r || !mask) return;
  recentFailTrigger = trigger || document.activeElement;
  // A native fullscreen page can only show overlays that are inside it.
  const host = (currentMainTab === 'overview' && document.getElementById('pageOverview')) || document.body;
  if(mask.parentNode !== host) host.appendChild(mask);
  const outcome = r.outcome || (r.error ? 'failed' : 'completed');
  const label = outcome === 'client_aborted' ? '客户端取消'
    : outcome === 'upstream_aborted' ? '上游中断' : '失败';
  const badge = document.getElementById('recentFailBadge');
  const code = Number(r.status) > 0 ? String(Number(r.status)) : '';
  if(badge) badge.innerHTML = '<span class="badge ' + (outcome === 'failed' ? 'bad' : 'warn') + '">' + esc(label) + '</span>';
  const accountName = RECENT_RENDER?.acctName(r.account);
  const pairs = [
    ['渠道', channelDefinition(r.realm)?.label || '—'],
    ['模型', r.model || '—'],
    ['账号', accountName && accountName !== String(r.account || '').slice(0, 8)
      ? accountName + '（' + r.account + '）' : (r.account || '—')],
    ['HTTP 状态', code || '—'],
    ['结果', label],
    ['耗时', (r.elapsed_ms != null ? ms(r.elapsed_ms) : '—')],
    ['时间', String(r.iso || '').replace('T', ' ') || '—'],
    ['API Key', r.key_name || r.key || '—'],
    ['模式', r.stream ? '流式' : '非流式'],
    ['token', '输入 ' + fmt(r.prompt_tokens) + ' · 输出 ' + fmt(r.completion_tokens)
      + ' · 总 ' + fmt(r.total_tokens)],
    ['请求类型', r.kind || 'chat'],
  ];
  const meta = document.getElementById('recentFailMeta');
  if(meta){
    meta.innerHTML = pairs.map(([label, value]) => '<div><dt>' + esc(label)
      + '</dt><dd>' + esc(value) + '</dd></div>').join('');
  }
  const msg = String(r.message == null ? '' : r.message).trim();
  const body = [];
  if(code) body.push('HTTP ' + code);
  if(msg) body.push(msg);
  else body.push('没有记录到具体的失败原因');
  const pre = document.getElementById('recentFailMsg');
  if(pre) pre.textContent = body.join('\n');
  mask.classList.add('show');
  const copyBtn = document.getElementById('recentFailCopy');
  if(copyBtn) copyBtn.textContent = '复制详情';
  document.getElementById('recentFailClose')?.focus({preventScroll: true});
}
function closeRecentFailDetail(){
  const mask = document.getElementById('recentFailModal');
  if(!mask?.classList.contains('show')) return;
  mask.classList.remove('show');
  if(recentFailTrigger?.isConnected) recentFailTrigger.focus({preventScroll: true});
  recentFailTrigger = null;
}
function handleRecentFailKeys(event){
  if(event.key === 'Escape'){
    event.preventDefault();
    closeRecentFailDetail();
  }else if(event.key === 'Tab'){
    const buttons = event.currentTarget.querySelectorAll('button:not([disabled])');
    const index = event.shiftKey ? 0 : buttons.length - 1;
    if(document.activeElement === buttons[index]){
      event.preventDefault();
      buttons[buttons.length - 1 - index].focus();
    }
  }
}
function copyRecentFailDetail(btn){
  const meta = document.getElementById('recentFailMeta');
  const pre = document.getElementById('recentFailMsg');
  const text = [meta ? meta.innerText : '', '', pre ? pre.textContent : ''].join('\n').trim();
  const done = () => {
    if(!btn) return;
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = '复制详情'; }, 1500);
  };
  if(navigator.clipboard && navigator.clipboard.writeText){
    navigator.clipboard.writeText(text).then(done).catch(() => copyViaTextarea(text, done));
    return;
  }
  copyViaTextarea(text, done);
}
function copyViaTextarea(text, done){
  try{
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    if(done) done();
  }catch(e){ toast('复制失败: ' + e.message, 'bad'); }
}

function updateRecentLimitButtons(){
  [10, 20, 50, 100].forEach(n => {
    const btn = document.getElementById('btnRecentLimit' + n);
    if(btn) btn.classList.toggle('active', RECENT_LIMIT === n);
  });
}

function setRecentLimit(n){
  RECENT_LIMIT = n;
  try { localStorage.setItem('WB_RECENT_LIMIT', String(n)); } catch(e){}
  updateRecentLimitButtons();
  openRecentLive();
}

async function changeRecentPage(delta){
  await gotoRecentPage(RECENT_PAGE + delta);
}

async function gotoRecentPage(p){
  if(p < 1 || p > RECENT_TOTAL_PAGES || p === RECENT_PAGE) return;
  RECENT_PAGE = p;
  RECENT_PINNED = true;
  await reloadRecentResults();
}

function generatePageList(current, total){
  if(total <= 7){
    return Array.from({length: total}, (_, i) => i + 1);
  }
  const pages = [1];
  let start = Math.max(2, current - 2);
  let end = Math.min(total - 1, current + 2);
  if(current <= 4){
    end = 5;
  }
  if(current >= total - 3){
    start = total - 4;
  }
  if(start > 2) pages.push('...');
  for(let i = start; i <= end; i++){
    pages.push(i);
  }
  if(end < total - 1) pages.push('...');
  pages.push(total);
  return pages;
}

// Tab ids in nav order. One list so the restore path and the nav cannot
// drift apart.
const MAIN_TABS = ['overview', 'runtime', 'gateway', 'accounts', 'api', 'analytics', 'tasks', 'agents', 'media', 'settings', 'logs', 'chat'];
const MAIN_TAB_STORE = 'wb-proxy-main-tab';
let currentMainTab = 'gateway';
let analyticsRange = 'today';
let cachedMatrixData = null;
let matrixAcctFilter = '';
let matrixModelFilter = '';
// Model allowlist for the combined matrix; filled by loadAnalyticsMatrix().
let MATRIX_MODELS = new Set();


/* ---- panel password gate ---- */
