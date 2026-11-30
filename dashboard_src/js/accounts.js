function disabledRows(){
  const rows = [];
  const now = Math.floor(Date.now() / 1000);
  // 日限额与积分护栏按本地自然日恢复，这里取下一个零点。
  const nextMidnight = (() => {
    const d = new Date(); d.setHours(24, 0, 0, 0);
    return Math.floor(d.getTime() / 1000);
  })();
  accountsInView().forEach(a => {
    const who = (a.nickname || '?') + ' (' + String(a.uid || '').slice(0, 8) + ')';
    const realm = a.realm === 'cn' ? '国内版' : '国际版';
    const detail = a.lastErrorDetail || '';
    if(a.accountBanned){
      rows.push({who, realm, scope: '账号', kind: '账号封禁', detail,
                 reason: '上游已封禁该账号（403 / code 11140）；停止换号重试，请按 WorkBuddy 官方渠道申诉，解封后手动启用',
                 until: '—（需手动启用）', manual: true});
    } else if(!a.enabled){
      rows.push({who, realm, scope: '账号', kind: '本地停用', manual: true,
                 reason: '面板手动停用，该账号不参与轮询', until: ''});
    }
    if(a.inCooldown && !a.accountBanned){
      const secs = Number(a.cooldownFor || 0);
      const streak = Number(a.softStreak || 0);
      rows.push({who, realm, scope: '账号', kind: '上游限流', detail,
                 reason: (a.lastError || '上游 429')
                       + (streak > 1 ? '（连续软限流 ' + streak + ' 次，冷却按 2 倍递增）' : ''),
                 until: secs > 0 ? fmtCoolAt(now + secs) : ''});
    }
    if(a.breakerFor){
      const secs = Number(a.breakerFor || 0);
      rows.push({who, realm, scope: '账号', kind: '熔断', detail,
                 reason: '上游连续失败触发熔断，本窗口内不接单（账号与凭证本身没问题，恢复后可继续用）',
                 until: secs > 0 ? fmtCoolAt(now + secs) : ''});
    }
    if(a.degradeFor){
      const secs = Number(a.degradeFor || 0);
      rows.push({who, realm, scope: '账号', kind: '降权', detail,
                 reason: '连续未知失败进入降权窗口，优先级被压低',
                 until: secs > 0 ? fmtCoolAt(now + secs) : ''});
    }
    (Array.isArray(a.modelCooldowns) ? a.modelCooldowns : []).forEach(c => {
      if(!c || !c.model) return;
      // 带 cappedAt 的是 6004 撞线（恢复时间来自上游）：撞线时间单独一列。
      const hit = c.cappedAt ? fmtCoolAt(c.cappedAt) : '';
      // 起始时刻：6004 用上游给的撞线时刻；其余 429 用 hub 记下的限流时刻
      // （c.startedAt）。两者都取不到时才留空——不用假值填充表格。
      const started = hit || (c.startedAt ? fmtCoolAt(c.startedAt) : '');
      // 两类模型级限流的原因必须分开写：带 cappedAt 的是上游 6004 配额耗尽
      // （恢复时间以小时计），不带 cappedAt 的只是一次 429 临时限流（60s~10m
      // 的短窗口，到点自动恢复）。共用一句「配额耗尽」会把短时 parking 说成
      // 要等几小时，也让真正该关注的 6004 淹没在里面。
      rows.push({who, realm, scope: c.model, kind: '上游限流', detail, cappedAt: hit,
                 startedAt: started,
                 reason: hit
                   ? '该模型配额耗尽（code 6004），同账号其他模型不受影响'
                   : '该模型被上游临时限流（429），仅此模型受限，到点自动恢复',
                 until: fmtCoolAt(c.expiresAt)});
    });
    if(a.dailyLimitBlocked){
      rows.push({who, realm, scope: '账号', kind: '日限额',
                 reason: '今日 token ' + Number(a.dailyTokensToday || 0).toLocaleString()
                       + ' / 上限 ' + Number(a.dailyTokenLimit || 0).toLocaleString(),
                 until: fmtCoolAt(nextMidnight)});
    }
    if(a.creditLimitReached){
      rows.push({who, realm, scope: '账号', kind: '积分限额',
                 reason: '剩余积分低于保留线', until: fmtCoolAt(nextMidnight)});
    }
    const mcap = Number(a.modelDailyTokenLimit || 0);
    if(mcap > 0 && a.modelDailyTokens){
      Object.entries(a.modelDailyTokens).forEach(([mid, v]) => {
        if(Number(v) >= mcap){
          rows.push({who, realm, scope: mid, kind: '日限额',
                     reason: '今日 token ' + Number(v).toLocaleString() + ' / 上限 ' + mcap.toLocaleString(),
                     until: fmtCoolAt(nextMidnight)});
        }
      });
    }
  });
  return rows;
}

function renderDisabled(){
  const box = document.getElementById('disabledList');
  if(!box) return;
  ensureHoverTip();
  const count = document.getElementById('disabledCount');
  const rows = disabledRows();
  const details = document.getElementById('workbuddyDisabledSection');
  if(details) details.hidden = rows.length === 0;
  if(count) count.textContent = rows.length ? '(' + rows.length + ')' : '';
  if(!rows.length){
    box.innerHTML = '<div class="legend"><span>当前没有禁用的账号或模型。</span></div>';
    return;
  }
  const badge = k => k === '上游限流' ? 'warn st'
    : (k === '本地停用' || k === '熔断' || k === '账号封禁' ? 'bad st' : 's');
  box.innerHTML = '<div class="table-wrap"><table class="data-cards"><thead><tr>'
    + '<th class="t">账号</th>'
    + '<th class="c col-realm">版本</th>'
    + '<th class="t">范围</th>'
    + '<th class="c col-kind">类型</th>'
    + '<th class="t">原因</th>'
    + '<th class="c col-time">开始时间</th>'
    + '<th class="c col-time">恢复时间</th>'
    + '</tr></thead><tbody>'
    + rows.map(r => '<tr>'
        + '<td class="t" data-label="账号">' + esc(r.who) + '</td>'
        + '<td class="c" data-label="版本">' + esc(r.realm) + '</td>'
        + '<td class="t mono" data-label="范围">' + esc(r.scope) + '</td>'
        + '<td class="c" data-label="类型"><span class="badge ' + badge(r.kind) + '">' + esc(r.kind) + '</span></td>'
        + '<td class="t" data-label="原因"' + (r.detail ? ' data-tip="' + esc(r.detail) + '"' : '') + '>'
          + esc(r.reason) + '</td>'
        // 开始时间：这一行是何时进入该状态的。模型级限流两类都有真实时刻——
        // 6004 是上游给的撞线时刻（cappedAt），临时 429 是 hub 记下的限流时刻
        // （startedAt）；其余行类没有起始时刻，留「—」。
        + '<td class="c mono" data-label="开始时间">' + esc(r.startedAt || '—') + '</td>'
        + '<td class="c mono" data-label="恢复时间">' + (r.manual ? '—（需手动启用）' : (r.until || '—')) + '</td>'
        + '</tr>').join('')
    + '</tbody></table></div>';
  applyTableSort('disabledList');
}

/* ---- 签到与活跃记录（GET /activity/history，issue #176）----
   国内版签到与国际版每日活跃的每一次真实尝试，都由 wb_activity.py 落成一行：
   时间 / uid / 昵称 / 区域 / 任务 / 触发来源 / 结果 / 说明。筛选全部交给服务端
   （range/task/result/uid/limit），它还会校验认不出来的值并回 400——前端不再
   自己过滤一遍，两处各写一份筛选规则迟早会跑偏。
   这份历史是按需读的日志视图，不跟着 15 秒轮询走：轮询会每轮把「加载更多」翻
   出来的页码重置回第一页，操作者正看着的记录会跳走。 */
const ACTIVITY_PAGE = 100;
const ACTIVITY_MAX_LIMIT = 1000;
let ACTIVITY_LIMIT = ACTIVITY_PAGE;
let ACTIVITY_LOADING = false;

const ACTIVITY_TASK_LABEL = {checkin: '国内版签到', daily_chat: '国际版每日活跃'};
function activityTaskLabel(r){
  if(r && r.task === 'checkin' && r.realm === 'codearts') return 'CodeArts 签到';
  return ACTIVITY_TASK_LABEL[r.task] || r.task || '—';
}
const ACTIVITY_TRIGGER_LABEL = {scheduler: '定时', manual: '手动', account_add: '添加账号',
                                account_import: '导入', unknown: '未知'};
const ACTIVITY_REALM_LABEL = {cn: '国内版', intl: '国际版', codearts: 'CodeArts'};

function activityValue(id){
  const el = document.getElementById(id);
  return el ? String(el.value == null ? '' : el.value) : '';
}

function activityQuery(limit){
  const q = new URLSearchParams();
  q.set('range', activityValue('activityRange') || '7d');
  const task = activityValue('activityTask');
  if(task) q.set('task', task);
  const result = activityValue('activityResult');
  if(result) q.set('result', result);
  const uid = activityValue('activityAccount');
  if(uid) q.set('uid', uid);
  q.set('limit', String(limit));
  return '/activity/history?' + q.toString();
}

/* 账号下拉的选项取自当前账号池（/accounts）。账号轮询每 15 秒刷一次窗口，这里
   每次重建选项都要把操作者已选中的 uid 放回去，否则筛选条件会被悄悄清掉。 */
function renderActivityAccounts(){
  const sel = document.getElementById('activityAccount');
  if(!sel) return;
  const keep = String(sel.value || '');
  const opts = ['<option value="">全部账号</option>'];
  (window.ACCOUNTS || []).forEach(a => {
    if(!a || !a.uid) return;
    const name = a.nickname || String(a.uid).slice(0, 8);
    // 昵称是数据不是界面文案，别让 i18n 按汉字逐字转换它。
    opts.push('<option value="' + esc(a.uid) + '" data-no-i18n>' + esc(name) + '</option>');
  });
  sel.innerHTML = opts.join('');
  if(keep) sel.value = keep;
}

/* 时间按记录里写的墙上时间显示（服务端落盘时带本机偏移量），所以这里只做字符串
   截取，不做时区换算：换算一次就等于把运维看到的本地时间再挪一遍。 */
function activityTime(ts){
  const m = String(ts || '').match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if(!m) return String(ts || '') || '—';
  return m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5];
}

function activityWho(r){
  const nick = String((r && r.nickname) || '').trim();
  if(nick) return nick;
  return (r && r.uid) ? String(r.uid).slice(0, 8) : '—';
}

// 上游错误原文常常是一整页 HTML（<html><head>…）：列表里只显示剥掉标签的文本，
// 原文留在 title 里，窄屏卡片也不会被一条尖括号垃圾撑成十几行。
function activityMessageText(r){
  return String((r && r.message) || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

function renderActivityBoard(data){
  const box = document.getElementById('activityList');
  if(!box) return;
  const rows = (data && data.rows) || [];
  const total = Number((data && data.total) || 0);
  const count = document.getElementById('activityCount');
  if(count) count.textContent = total ? '(共 ' + total + ' 条)' : '';
  const more = document.getElementById('activityMore');
  const info = document.getElementById('activityMoreInfo');
  if(more) more.style.display = (rows.length < total) ? 'flex' : 'none';
  if(info) info.textContent = (rows.length < total)
    ? ('已显示最新 ' + rows.length + ' 条 / 共 ' + total + ' 条') : '';
  if(!rows.length){
    box.innerHTML = '<div class="legend" style="margin:0"><span>这个区间里没有签到或活跃记录。</span></div>';
    return;
  }
  const resultBadge = ok => ok ? '<span class="badge ok">成功</span>'
                               : '<span class="badge bad">失败</span>';
  box.innerHTML = '<table class="data-cards activity-table"><thead><tr>'
    + '<th style="text-align:left;width:132px">时间</th>'
    + '<th style="text-align:left;width:11%">账号</th>'
    + '<th style="text-align:center;width:76px">区域</th>'
    + '<th style="text-align:left;width:132px">任务</th>'
    + '<th style="text-align:center;width:76px">来源</th>'
    + '<th style="text-align:center;width:76px">结果</th>'
    + '<th style="text-align:left">说明</th>'
    + '</tr></thead><tbody>'
    + rows.map(r => '<tr>'
        + '<td class="mono" data-label="时间">' + esc(activityTime(r.ts)) + '</td>'
        + '<td data-label="账号" title="' + esc(r.uid || '') + '">'
          + '<span class="note-clip" style="max-width:160px" title="'
          + esc(activityWho(r)) + '" data-no-i18n>' + esc(activityWho(r)) + '</span></td>'
        + '<td style="text-align:center" data-label="区域">'
          + esc(ACTIVITY_REALM_LABEL[r.realm] || '—') + '</td>'
        + '<td data-label="任务">' + esc(activityTaskLabel(r)) + '</td>'
        + '<td style="text-align:center" data-label="来源">'
          + esc(ACTIVITY_TRIGGER_LABEL[r.trigger] || r.trigger || '—') + '</td>'
        + '<td style="text-align:center" data-label="结果">' + resultBadge(r.ok) + '</td>'
        // 上游原文可能很长：在 span 上做行内截断（td 自身不吃 max-width，撑宽的是
        // 整张表），完整内容留在 title 里，表格不会被一条 429 原文拉出横向滚动。
        // 上限分档给（.note-clip）：大屏 520px，中屏 641–960px 桌面布局还在但
        // 宽度有限，收到 300px，免得账号贴着时间；手机卡片模式下改折行显示全文。
        + '<td data-label="说明" style="text-align:left">'
        +   (r.message
              ? '<span class="note-clip" style="max-width:520px" title="' + esc(r.message) + '">' + esc(activityMessageText(r)) + '</span>'
              : '<span class="muted">—</span>')
        + '</td>'
        + '</tr>').join('')
    + '</tbody></table>';
}

async function loadActivityBoard(showToast, more){
  if(ACTIVITY_LOADING) return;
  ACTIVITY_LOADING = true;
  const btn = document.getElementById('btnActivityRefresh');
  if(btn) btn.disabled = true;
  const box = document.getElementById('activityList');
  if(more) ACTIVITY_LIMIT = Math.min(ACTIVITY_MAX_LIMIT, ACTIVITY_LIMIT + ACTIVITY_PAGE);
  else ACTIVITY_LIMIT = ACTIVITY_PAGE;
  if(box && !more) box.innerHTML = '<div class="legend" style="margin:0"><span>加载中…</span></div>';
  try {
    renderActivityAccounts();
    const data = await getJSON(activityQuery(ACTIVITY_LIMIT));
    renderActivityBoard(data);
    if(showToast) toast('签到记录已刷新', 'ok');
  } catch(e) {
    if(box) box.innerHTML = '<div class="legend" style="margin:0"><span>读取签到记录失败: '
      + esc(e && e.message ? e.message : e) + '</span></div>';
    if(showToast) toast('读取签到记录失败: ' + (e && e.message ? e.message : e), 'bad');
  } finally {
    ACTIVITY_LOADING = false;
    if(btn) btn.disabled = false;
  }
}

// 账号表客户端分页（上百个号时整表重画是面板卡顿的主因之一）。排序在全部账号上
// 做完再切页；页码跨轮询保留，账号变少时夹回最后一页，切换视图区域回第一页。
const ACCT_PAGE_SIZE = 50;
let ACCT_PAGE = 1;
let ACCT_TOTAL_PAGES = 1;
let ACCT_PAGE_REALM = null;
let ACCT_PAGE_FILTER = null;
let POOL_FILTER = 'all';
// 账号表上次真正画进 DOM 的内容指纹（同最近请求表的 lastRecentFp）：轮询拿回来
// 的数据没变就整段跳过，不重拼 HTML、不重排。
let lastAccountsFp = null;
// 分页 + 表头排序时，全量排序那一遍推断出的列类型；页内的 applyTableSort（含每 5
// 秒的 applyAllTableSorts）照它挂表头、且不再重排。其余情况为 null，照常推断。
let ACCT_FIXED_KINDS = null;
function accountsRenderFp(){
  // 行里用到的全部输入：账号本身、按账号用量、代理槽（出口下拉）、今日活动
  // （今日活动列）、视图区域、页码、表头排序、筛选条件、本地日期（「今日」口径）。
  // 筛选也进指纹：不靠「改筛选一定无参调用 renderAccounts()」这条约定兜底。
  return [
    window.VIEW_REALM || 'intl', ACCT_PAGE,
    ACCT_GROUP_MODE ? 'group' : 'flat', [...ACCT_GROUP_COLLAPSED].sort().join('\u0003'),
    POOL_FILTER,
    JSON.stringify([...ACCOUNT_SELECTED].sort()),
    JSON.stringify(SORT_STATE.accounts || null),
    JSON.stringify(ACCOUNT_FILTERS),
    new Date().toDateString(),
    JSON.stringify(window.ACCOUNTS || []), JSON.stringify(USAGE_BY_ACCOUNT || {}),
    JSON.stringify(PROXY_SLOTS || []), JSON.stringify(ACTIVITY_TODAY || null),
  ].join('\u0002');
}
function changeAcctPage(delta){
  const next = ACCT_PAGE + delta;
  if(next < 1 || next > ACCT_TOTAL_PAGES) return;
  ACCT_PAGE = next;
  renderAccounts();
}
function gotoAcctPage(p){
  if(p < 1 || p > ACCT_TOTAL_PAGES || p === ACCT_PAGE) return;
  ACCT_PAGE = p;
  renderAccounts();
}
function acctPagerHtml(total){
  // 与最近请求表的分页条同一套样式（generatePageList + range-btn）。
  const pages = generatePageList(ACCT_PAGE, ACCT_TOTAL_PAGES);
  return '<div id="acctPagination" class="pager">'
    + '<div id="acctPageInfo">第 ' + ACCT_PAGE + ' / ' + ACCT_TOTAL_PAGES + ' 页 · 共 ' + fmt(total) + ' 个账号</div>'
    + '<div class="pager-btns">'
    +   '<button class="sec mini" id="btnAcctPrev" onclick="changeAcctPage(-1)"' + (ACCT_PAGE <= 1 ? ' disabled' : '') + '>上一页</button>'
    +     pages.map(p => p === '...'
              ? '<span class="pager-ellipsis">…</span>'
              : '<button class="range-btn pg' + (p === ACCT_PAGE ? ' active' : '') + '" onclick="gotoAcctPage(' + p + ')">' + p + '</button>').join('')
    +   '<button class="sec mini" id="btnAcctNext" onclick="changeAcctPage(1)"' + (ACCT_PAGE >= ACCT_TOTAL_PAGES ? ' disabled' : '') + '>下一页</button>'
    + '</div></div>';
}
/* ── 分組檢視 ─────────────────────────────────────────────────────
   账号本来就按用途分组（Team A / 免费池 / 备用…），但列表一直是一张平表：
   分组只是每行一颗 chip，唯一的「按分组看」入口是筛选条里的下拉，而那条筛选
   条在非 console 布局下整块被 CSS 藏掉——默认布局里根本没有按分组检视的口子。
   这里补两件事：
     1. 账号页的筛选条永远可见（CSS 里给 .acct-filterbar 豁免）；
     2. 「按分组查看」开关：清单切成可折叠的分组小节，每节标题带计数与
        「本组启用 / 本组停用 / 只看此组」，未分组账号收在最后一节。
   分組檢視下不做表头排序：排序是跨全表重排，会把小节打散；把整表登进
   SORT_DENY_TABLES 之后，每 5 秒那一轮 applyAllTableSorts 也不会动它。 */
const ACCT_GROUP_VIEW_KEY = 'wb-acct-group-view';
const ACCT_GROUP_COLLAPSED_KEY = 'wb-acct-group-collapsed';
let ACCT_GROUP_MODE = (function(){
  try { return localStorage.getItem(ACCT_GROUP_VIEW_KEY) === 'group'; } catch(e){ return false; }
})();
const ACCT_GROUP_COLLAPSED = (function(){
  try {
    const raw = localStorage.getItem(ACCT_GROUP_COLLAPSED_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(list) ? list.map(String) : []);
  } catch(e){ return new Set(); }
})();
if(ACCT_GROUP_MODE) SORT_DENY_TABLES.add('accounts');

function acctGroupKey(a){ return String((a && a.group) || '').trim(); }
function saveAcctGroupPrefs(){
  try {
    localStorage.setItem(ACCT_GROUP_VIEW_KEY, ACCT_GROUP_MODE ? 'group' : 'flat');
    localStorage.setItem(ACCT_GROUP_COLLAPSED_KEY, JSON.stringify([...ACCT_GROUP_COLLAPSED]));
  } catch(e){}
}
function syncAccountGroupButton(){
  const btn = document.getElementById('btnAcctGroupView');
  if(!btn) return;
  btn.classList.toggle('active', ACCT_GROUP_MODE);
  btn.setAttribute('aria-pressed', ACCT_GROUP_MODE ? 'true' : 'false');
  btn.textContent = ACCT_GROUP_MODE ? '平铺查看' : '按分组查看';
}
function toggleAccountGroupView(){
  ACCT_GROUP_MODE = !ACCT_GROUP_MODE;
  if(ACCT_GROUP_MODE) SORT_DENY_TABLES.add('accounts');
  else SORT_DENY_TABLES.delete('accounts');
  saveAcctGroupPrefs();
  ACCT_PAGE = 1;
  renderAccounts();
}
function toggleAccountGroupCollapse(name){
  const key = String(name || '');
  if(ACCT_GROUP_COLLAPSED.has(key)) ACCT_GROUP_COLLAPSED.delete(key);
  else ACCT_GROUP_COLLAPSED.add(key);
  saveAcctGroupPrefs();
  renderAccounts();
}
// 「只看此组」= 把筛选条上的分组下拉切到该组；不另开一套过滤口径。
function focusAccountGroup(name){
  ACCOUNT_FILTERS.group = String(name || '');
  const sel = document.getElementById('accountGroupFilter');
  if(sel) sel.value = ACCOUNT_FILTERS.group;
  ACCT_PAGE = 1;
  renderAccounts();
}
// 本组启停走服务端的 group 作用域（与「当前分组启用/停用」同一个端点），
// 不按前端看到的行发 uid 列表：分页、筛选、折叠都不影响这一击的作用范围。
async function setGroupAccountsEnabled(name, enable, btn){
  const group = String(name || '').trim();
  if(!group){ toast('未分组的账号没有服务端分组，先给它们设置分组再批量启停', 'warn'); return; }
  if(!confirm((enable ? '启用' : '停用') + '分组「' + group + '」中的全部账号？')) return;
  if(btn) btn.disabled = true;
  try{
    await postJSON('/accounts/set-all', {enabled: enable, group: group});
    await loadAccounts();
    toast((enable ? '已启用' : '已停用') + '分组「' + group + '」', 'ok');
  }catch(e){
    toast('分组操作失败: ' + e.message, 'bad');
  }finally{
    if(btn) btn.disabled = false;
  }
}
function accountGroupHeaderRow(name, rows){
  const key = esc(String(name || ''));
  const label = esc(name || '未分组');
  const enabled = rows.filter(a => a.enabled).length;
  const collapsed = ACCT_GROUP_COLLAPSED.has(String(name || ''));
  const actions = name
    ? '<button class="sec mini" onclick="setGroupAccountsEnabled(&quot;' + key + '&quot;, true, this)">本组启用</button>'
      + '<button class="sec mini" onclick="setGroupAccountsEnabled(&quot;' + key + '&quot;, false, this)">本组停用</button>'
      + '<button class="sec mini" onclick="focusAccountGroup(&quot;' + key + '&quot;)">只看此组</button>'
    : '<span class="acct-group-count">未归组的账号没有服务端分组，先给它们设一个分组</span>';
  return '<tr class="acct-group-row" data-group="' + key + '"><td colspan="11">'
    + '<div class="acct-group-head">'
    +   '<button type="button" class="acct-group-toggle" aria-expanded="' + (collapsed ? 'false' : 'true') + '"'
    +     ' onclick="toggleAccountGroupCollapse(&quot;' + key + '&quot;)">'
    +     '<span class="acct-group-caret" aria-hidden="true"></span>'
    +     '<span>' + label + '</span>'
    +   '</button>'
    +   '<span class="acct-group-count">' + rows.length + ' 个，启用 ' + enabled + ' 个</span>'
    +   '<span class="acct-group-actions">' + actions + '</span>'
    + '</div></td></tr>';
}
function accountRowsGrouped(list){
  const buckets = new Map();
  list.forEach(a => {
    const key = acctGroupKey(a);
    if(!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(a);
  });
  // 有名字的分组按名字排，未分组永远收在最后一节（不参与排序）。
  const names = [...buckets.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
  if(buckets.has('')) names.push('');
  return names.map(name => {
    const rows = buckets.get(name) || [];
    const collapsed = ACCT_GROUP_COLLAPSED.has(name);
    return accountGroupHeaderRow(name, rows) + (collapsed ? '' : rows.map(accountRow).join(''));
  }).join('');
}

// 第一个参数严格等于 true（只有轮询这么传）——数据与视图都没变就不重画表格。
// 用户操作（启停、排序、翻页、切区域）一律无参调用，照常重画；只认 === true，
// 免得被当回调时传进来的事件/数据对象误触发跳过。
function renderAccounts(){
  // Same data source as the account cards, so the two views can never disagree.
  renderDisabled();
  if(typeof updateTaskPageCheckinCards === 'function') updateTaskPageCheckinCards();
  const box = document.getElementById('accounts');
  if(!box) return;
  // 重画后原来的「⋯」按钮已经不在文档里，打开着的菜单跟着关掉。
  if(ACCT_MENU && typeof document.contains === 'function' && !document.contains(ACCT_MENU.btn)) closeAcctMenu();
  const currentView = (window.VIEW_REALM || "intl");
  let list = accountsInView();
  if(POOL_FILTER !== 'all'){
    list = list.filter(a => String(a.poolScope || 'text') === POOL_FILTER);
  }
  const skipIfSame = arguments[0] === true;
  if(ACCT_PAGE_REALM !== currentView){ ACCT_PAGE_REALM = currentView; ACCT_PAGE = 1; }
  const filterKey = ACCOUNT_FILTERS.query + '\u0001' + ACCOUNT_FILTERS.status
    + '\u0001' + ACCOUNT_FILTERS.group + '\u0001' + ACCOUNT_FILTERS.errorCode + '\u0001'
    + POOL_FILTER;
  const groupSelect = document.getElementById('accountGroupFilter');
  if(groupSelect){
    const groups = Array.from(new Set(list.map(a => String(a.group || '')).filter(Boolean))).sort();
    const current = ACCOUNT_FILTERS.group;
    groupSelect.innerHTML = '<option value="">全部分组</option>'
      + groups.map(g => '<option value="' + esc(g) + '">' + esc(g) + '</option>').join('');
    groupSelect.value = groups.includes(current) ? current : '';
    if(groupSelect.value !== current) ACCOUNT_FILTERS.group = '';
  }
  if(ACCT_PAGE_FILTER !== filterKey){ ACCT_PAGE_FILTER = filterKey; ACCT_PAGE = 1; }
  const unfilteredCount = list.length;
  list = list.filter(accountMatchesFilters);
  const filterCount = document.getElementById('accountFilterCount');
  if(filterCount) filterCount.textContent = '显示 ' + list.length + ' / ' + unfilteredCount + ' 个账号';
  // 排序：停用的永远沉底（备注/权重再高也一样）→ 备注是启用组内的加分项
  // （有备注的账号只在同权重时排前面，不再全局置顶）→ 权重高的在前 →
  // 同权重保持服务端顺序稳定，表格不乱跳。
  list = list.map((a, i) => [a, i])
    .sort((x, y) => {
      if(x[0].enabled !== y[0].enabled) return x[0].enabled ? -1 : 1;
      const nx = x[0].note ? 0 : 1, ny = y[0].note ? 0 : 1;
      if(nx !== ny) return nx - ny;
      const wx = Number(x[0].weight || 1) || 1, wy = Number(y[0].weight || 1) || 1;
      if(wx !== wy) return wy - wx;
      return x[1] - y[1];
    })
    .map(pair => pair[0]);
  const usable = list.filter(a => a.enabled).length;
  const viewName = currentView === 'cn' ? '国内版' : '国际版';
  // 分組檢視不分頁：一節一節折疊著看，比「第 3 頁的第 2 組」直覺得多。
  ACCT_TOTAL_PAGES = ACCT_GROUP_MODE ? 1 : Math.max(1, Math.ceil(list.length / ACCT_PAGE_SIZE));
  if(ACCT_PAGE > ACCT_TOTAL_PAGES) ACCT_PAGE = ACCT_TOTAL_PAGES;
  if(ACCT_PAGE < 1) ACCT_PAGE = 1;
  const fp = accountsRenderFp();
  if(skipIfSame && fp === lastAccountsFp) return;
  lastAccountsFp = fp;
  document.getElementById('acctCount').textContent =
    list.length ? ('（' + viewName + '共 ' + list.length + ' 个，启用 ' + usable + ' 个）') : '';
  if(!list.length){
    if(unfilteredCount){
      box.innerHTML = '<div class="console-filter-empty"><span>没有符合当前条件的账号</span><button type="button" class="sec mini" onclick="clearAccountFilters()">清除筛选</button></div>';
      return;
    }
    box.innerHTML =
      '<div class="empty-state">'
      + '<div class="empty-title">当前' + viewName + '还没有账号</div>'
      + '<div class="empty-text">请先登录或导入一个 ' + viewName + ' 账号，之后相关请求都会走该账号</div>'
      + '<button class="primary" onclick="openLoginModal()">登录新账号 (OAuth)</button>'
      + '</div>';
    return;
  }
  // 11 列：勾选、状态、账号、今日活动、出口、权重、积分、请求、Token、缓存、操作。
  const tableHtml = body => '<div class="table-wrap"><table class="data-cards account-cards"><thead><tr>'
    + '<th class="acct-check"><input type="checkbox" id="acctSelAll" onchange="toggleAcctSelAll(this)" title="全选 / 全不选当前筛选结果（含未显示的分页）"></th>'
    + '<th class="acct-state">状态</th>'
    + '<th class="acct-main">账号</th>'
    + '<th class="col-activity">今日活动</th>'
    + '<th class="acct-slot">出口</th>'
    + '<th class="acct-weight">权重</th>'
    + '<th class="acct-credit">积分</th>'
    + '<th class="num">请求</th>'
    + '<th class="num" title="总 token">Token</th>'
    + '<th class="num">缓存</th>'
    + '<th class="acct-actions">操作</th>'
    + '</tr></thead><tbody>' + body + '</tbody></table></div>';
  const pager = (!ACCT_GROUP_MODE && ACCT_TOTAL_PAGES > 1) ? acctPagerHtml(list.length) : '';
  const lo = (ACCT_PAGE - 1) * ACCT_PAGE_SIZE;
  ACCT_FIXED_KINDS = null;
  if(ACCT_GROUP_MODE){
    box.innerHTML = tableHtml(accountRowsGrouped(list)) + pager;
  } else if(ACCT_TOTAL_PAGES > 1 && SORT_STATE.accounts){
    // 有表头排序时按单元格排（applyTableSort 的口径），而它只认 DOM：先在游离
    // 节点里画出全部账号排好序（不进文档、不触发布局），再把这一页的行搬进来。
    const tmp = document.createElement('div');
    tmp.innerHTML = tableHtml(list.map(accountRow).join(''));
    ACCT_FIXED_KINDS = applyTableSort('accounts', tmp) || null;
    const units = [];
    Array.from(tmp.querySelector('tbody').children).forEach(r => {
      if(units.length && r.classList.contains('cool-row')) units[units.length - 1].push(r);
      else units.push([r]);
    });
    box.innerHTML = tableHtml('') + pager;
    const tbody = box.querySelector('tbody');
    units.slice(lo, lo + ACCT_PAGE_SIZE).forEach(u => u.forEach(r => tbody.appendChild(r)));
  } else {
    box.innerHTML = tableHtml(list.slice(lo, lo + ACCT_PAGE_SIZE).map(accountRow).join('')) + pager;
  }
  // 表下不再堆两行说明图例（出站身份解释留在每行身份按钮组的悬停提示里，
  // 轮询/粘性说明挂到「账号列表」标题上），表格底部保持干净。
  // 分組檢視下不排序：排序是跨全表重排，会把分组小节打散（SORT_DENY_TABLES
  // 已经挡住每 5 秒那一轮，这里挡住本次重画）。
  if(!ACCT_GROUP_MODE) applyTableSort('accounts');
  updateBatchPoolBar();
  syncAccountGroupButton();
}

// 自动补积分快照：每个账号每次页面加载最多补一次，只补缺积分的那几个号。原来
// 只要有一个号缺积分就 POST 不带参数的 /accounts/credits——服务端把整池逐个
// 刷一遍（上百个号要几分钟），刷不到的号（失效 / API Key）每 15 秒再触发一轮。
// 手动「一键刷新积分」不走这里，行为不变。
const CREDITS_AUTO_TRIED = new Set();
let CREDITS_AUTO_BUSY = false;
function autoFetchMissingCredits(){
  if(CREDITS_AUTO_BUSY) return;
  const uids = (window.ACCOUNTS || [])
    .filter(a => a && a.uid && !a.credits && !CREDITS_AUTO_TRIED.has(a.uid))
    .map(a => a.uid);
  if(!uids.length) return;
  uids.forEach(u => CREDITS_AUTO_TRIED.add(u));
  CREDITS_AUTO_BUSY = true;
  postJSON('/accounts/credits', {uids: uids}).then(r => {
    // 撞上别人正在跑的全量刷（busy）：这一次什么都没刷，放回去下一轮再补。
    if(r && r.busy){ uids.forEach(u => CREDITS_AUTO_TRIED.delete(u)); return; }
    window.ACCOUNTS = r.accounts || ACCOUNTS;
    renderAccounts();
  }).catch(e => {
    console.log('[wb] 自动补积分失败: ' + (e && e.message));
  }).finally(() => { CREDITS_AUTO_BUSY = false; });
}

// poll=true 只给定时轮询 / 切页签 / 回到前台用：数据没变时不重画表格。操作之后
// 的回读一律不带参数，整表重画。/accounts 始终 no-store：响应里有带凭据的代理
// 地址，不能落浏览器磁盘缓存。
async function loadAccounts(poll, opts){
  try{
    // 今日活动来自 /activity/history，可能比账号列表和用量慢；启动首屏
    // 先用核心数据把账号区画出来，活动记录回来后再补一次重绘。默认仍等待，
    // 保持设置页、操作回读和既有调用方的完整性语义。
    const activityPromise = loadActivityToday();
    const [acct, byAcct] = await Promise.all([
      getJSON('/accounts?realm=all'),
      getJSON('/usage/by-account', POLL_READ),
    ]);
    if(!(opts && opts.deferActivity)) await activityPromise;
    window.ACCOUNTS = acct.accounts || [];
    if(!MODEL_SELECTION_CONFIGURED && !MODEL_SELECTION_DIRTY) syncModelPickBoxes();
    if(!MODEL_SELECTION_SAVED && typeof AGENT_MODELS !== 'undefined' && AGENT_MODELS.length && typeof renderAgentConnForm === 'function') renderAgentConnForm();
    USAGE_BY_ACCOUNT = {};
    (byAcct.accounts || []).forEach(a => { USAGE_BY_ACCOUNT[a.account] = a; });
    renderProviderAccountUsage(true);
    await loadProxySlots();
    renderAccounts(!!poll);
    renderConsoleAccountHealth(window.ACCOUNTS || []);
    updateUI();
    // 昵称刚到位，补画一次积分扣减历史：它和本请求是并行的，先渲染的那次只有 uid。
    if(LAST_CREDIT_DATA) renderCreditHistory();
    autoFetchMissingCredits();
    if(opts && opts.deferActivity){
      activityPromise.then(() => {
        // 活动记录是账号表的输入之一；它回来时必须重画，否则「今日活动」列
        // 会一直停在中性态，直到下一次 15 秒轮询。
        renderAccounts(true);
      });
    }
  }catch(e){ toast('账号加载失败: ' + e.message); }
}

async function fetchCredits(btn){
  const scope = acctScopeUids();
  if(!scope.uids.length){
    if(btn){ btn.disabled = false; btn.textContent = '刷新积分'; }
    toast('当前没有可刷新的账号', 'warn');
    return;
  }
  if(btn){ btn.disabled = true; btn.textContent = '刷新中...'; }
  try{
    const r = await postJSON('/accounts/credits', {uids: scope.uids});
    await loadAccounts();
    const count = (r.results || []).length;
    toast('已刷新' + (scope.selected ? '勾选的 ' : '当前筛选的 ') + count + ' 个账号的积分', 'ok');
  }catch(e){
    toast('刷新积分失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '刷新积分'; }
  }
}
async function toggleAccount(uid, enable, btn){
  if(btn) btn.disabled = true;
  try{
    await postJSON('/accounts/set', {uid: uid, enabled: enable});
    await loadAccounts();
    toast(enable ? '账号已成功启用' : '账号已停用', 'ok');
  }catch(e){
    toast('操作失败: ' + e.message, 'bad');
  }finally{
    if(btn) btn.disabled = false;
  }
}
function poolFilter(scope){
  POOL_FILTER = scope === 'media' ? 'media' : (scope === 'text' ? 'text' : 'all');
  const sel = document.getElementById('poolFilterSelect');
  if(sel) sel.value = POOL_FILTER;
  clearAccountSelection();
  ACCT_PAGE = 1;
  renderAccounts();
}
function applyPoolSeparationUi(enabled){
  const group = document.getElementById('poolToolsGroup');
  if(group) group.hidden = !enabled;
  if(!enabled && POOL_FILTER !== 'all') poolFilter('all');
  const sel = document.getElementById('poolFilterSelect');
  if(sel) sel.value = POOL_FILTER;
  updateBatchPoolBar();
}
// 勾选集合的真源是 ACCOUNT_SELECTED（不是 DOM 的 :checked）：翻页、轮询整表
// 重画之后仍能算出「已勾选」，也天然限定在当前视图内。
function acctSelUids(){
  return selectedAccountsForBulk().map(function(a){ return String(a.uid || ''); })
    .filter(Boolean);
}
// 批量操作的作用范围：有勾选就是勾选的号，没有勾选就是「当前筛选结果」。
// 与 filteredAccountsForBulk() 同一口径（视图 + 号池 + 搜索 / 状态 / 分组 /
// 错误码），但不分页——按钮文案是「全部」，只作用于当前页会让人以为漏了。
function acctScopeUids(){
  const picked = acctSelUids();
  if(picked.length) return {uids: picked, selected: true};
  return {
    uids: filteredAccountsForBulk().map(function(a){ return String(a.uid || ''); })
      .filter(Boolean),
    selected: false,
  };
}
function updateBatchPoolBar(){
  const n = acctSelUids().length;
  ['batchToMedia','batchToText'].forEach(function(id){
    const el = document.getElementById(id);
    if(el) el.disabled = !n;
  });
  // 启用 / 停用 / 删除 / 导出 始终可用：有勾选时只作用于勾选的账号，没有
  // 勾选时作用于当前筛选结果。勾选时在按钮上标出数量，让人一眼知道这次只
  // 处理这几个号。
  [['btnBulkEnable', '启用'], ['btnBulkDisable', '停用'],
   ['btnBulkDelete', '删除'], ['btnExport', '导出']].forEach(function(pair){
    const el = document.getElementById(pair[0]);
    if(!el) return;
    el.textContent = n ? (pair[1] + ' (' + n + ')') : pair[1];
    el.classList.toggle('has-selection', n > 0);
  });
  // 表头全选框三态按「当前筛选结果」算，不只看本页：勾选集合本来就能跨页，
  // 只按本页回填会在翻页后把已选中的账号显示成未选。
  const all = document.getElementById('acctSelAll');
  if(all){
    const scope = filteredAccountsForBulk().map(function(a){ return String(a.uid || ''); });
    const on = scope.filter(function(u){ return ACCOUNT_SELECTED.has(u); }).length;
    all.checked = !!scope.length && on === scope.length;
    all.indeterminate = on > 0 && on < scope.length;
  }
}
// 表头全选框：作用于当前筛选结果（跨页），与批量操作同一口径——勾上就是
// 「这些筛选出来的账号全都要」。取消勾选只清掉筛选结果内的账号，不会误清
// 筛选范围之外的勾选。
function toggleAcctSelAll(box){
  const on = !!(box && box.checked);
  const scope = filteredAccountsForBulk().map(function(a){ return String(a.uid || ''); });
  if(!scope.length) return;
  scope.forEach(function(uid){
    if(on) ACCOUNT_SELECTED.add(uid); else ACCOUNT_SELECTED.delete(uid);
  });
  renderAccounts();
  toast((on ? '已全选 ' : '已取消全选 ') + scope.length + ' 个筛选结果账号', 'ok');
}

function toggleAcctAdvanced(btn){
  const box = document.getElementById('acctAdvancedTools');
  if(!box) return;
  const willOpen = box.classList.contains('is-collapsed');
  box.classList.toggle('is-collapsed', !willOpen);
  if(btn) btn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
}

function bulkActionLabel(account){
  return (account && (account.nickname || String(account.uid || '').slice(0, 8))) || '';
}

async function batchPoolScope(scope, btn){
  // 只挪勾选的账号：号池归属是一次明确的指派，没有勾选就无从下手（不像刷新
  // / 测试 / 启停那样有「当前筛选结果」这个自然默认）。
  const uids = acctSelUids();
  if(!uids.length){ toast('先勾选要挪号池的账号', 'warn'); return; }
  if(btn) btn.disabled = true;
  try{
    const r = await postJSON('/accounts/set-all', {uids: uids, poolScope: scope});
    toast('已把 ' + (r.moved == null ? uids.length : r.moved)
          + ' 个账号移入' + (scope === 'media' ? '媒体号池' : '文本号池'), 'ok');
    await loadAccounts();
    updateBatchPoolBar();
  }catch(e){
    toast('批量挪号池失败: ' + e.message, 'bad');
  }finally{
    if(btn) btn.disabled = false;
  }
}
async function toggleAccountPoolScope(uid, toMedia){
  try{
    await postJSON('/accounts/set', {uid: uid, poolScope: toMedia ? 'media' : 'text'});
    await loadAccounts();
    toast(toMedia ? '已移入媒体号池（只跑图片 / 视频）' : '已移回文本号池', 'ok');
  }catch(e){
    toast('切换号池失败: ' + e.message, 'bad');
  }
}
async function toggleAccountTasks(uid, enable){
  try{
    await postJSON('/accounts/set', {uid: uid, tasksEnabled: enable});
    await loadAccounts();
    toast(enable ? '该账号已参与任务' : '该账号已停止任务', 'ok');
  }catch(e){
    toast('操作失败: ' + e.message, 'bad');
  }
}

async function setAccountWeight(uid, weight, sel){
  if(sel) sel.disabled = true;
  try{
    await postJSON('/accounts/set', {uid: uid, weight: Number(weight)});
    await loadAccounts();
    toast(Number(weight) > 1 ? '权重已调整：该账号将优先接单' : '权重已恢复默认', 'ok');
  }catch(e){
    toast('权重设置失败: ' + e.message, 'bad');
    renderAccounts();
  }finally{
    if(sel) sel.disabled = false;
  }
}
async function editAccountNote(uid){
  const cur = (window.ACCOUNTS || []).find(a => a.uid === uid);
  const next = prompt('账号备注（留空清除；可用来标记「批量」/「自用」）:', (cur && cur.note) || '');
  if(next === null) return;
  try{
    await postJSON('/accounts/set', {uid: uid, note: next});
    await loadAccounts();
    toast(next.trim() ? '备注已保存' : '备注已清除', 'ok');
  }catch(e){
    toast('备注保存失败: ' + e.message, 'bad');
  }
}

async function editAccountGroup(uid){
  const cur = (window.ACCOUNTS || []).find(a => a.uid === uid);
  const next = prompt('账号分组（留空取消分组；同组账号可批量启停）:',
                      (cur && cur.group) || '');
  if(next === null) return;
  try{
    await postJSON('/accounts/set', {uid: uid, group: next});
    await loadAccounts();
    toast(next.trim() ? '分组已保存' : '已取消分组', 'ok');
  }catch(e){
    toast('分组保存失败: ' + e.message, 'bad');
  }
}

async function editAccountDisabledModels(uid){
  const cur = (window.ACCOUNTS || []).find(a => a.uid === uid);
  if(!cur) return;
  // 按**该账号自己的**区域取模型清单：看板当前视图切到别的区域时，
  // MODELS_DATA 里那份是另一个区域的，用它会给出对不上的选项。
  const realm = cur.realm || window.VIEW_REALM;
  let models = [];
  try{
    const r = await getJSON('/panel/model-catalog?realm=' + encodeURIComponent(realm));
    models = (r.data || []).map(m => m.id).filter(Boolean).sort();
  }catch(e){
    toast('取模型清单失败: ' + e.message, 'bad');
    return;
  }
  if(!models.length){ toast('该区域没有可用模型', 'bad'); return; }

  const denied = new Set(cur.disabledModels || []);
  // 面板按「启用的模型」勾选，默认全选 = 不限制；**取消勾选即禁用**。
  const picked = new Set(models.filter(m => !denied.has(m)));
  const nick = esc(cur.nickname || uid.slice(0, 8));

  const mask = document.createElement('div');
  mask.className = 'modal-mask';
  mask.style.display = 'flex';
  mask.innerHTML = '<div class="modal" role="dialog" aria-modal="true" style="width:min(560px,100%)">'
    + '<div class="modal-hd"><h2>启用模型 · ' + nick + '</h2>'
    +   '<button class="modal-x" aria-label="关闭">×</button></div>'
    + '<div class="modal-bd">'
    +   '<div style="font-size:12px;color:var(--dim);line-height:1.7;margin-bottom:10px">'
    +     '取消勾选的模型<b>不再派给这个账号</b>，请求会自动落到池子里其他账号；其余模型不受影响。'
    +     '<br>默认全部勾选 = 不限制。区域 <b>' + esc(realm) + '</b>，共 ' + models.length + ' 个模型。'
    +   '</div>'
    +   '<div id="mdmList" style="max-height:46vh;overflow:auto;border:1px solid var(--line);border-radius:8px;padding:4px 10px"></div>'
    +   '<div style="display:flex;align-items:center;gap:8px;margin-top:12px">'
    +     '<button class="sec" id="mdmAll">全选</button>'
    +     '<button class="sec" id="mdmNone">全不选</button>'
    +     '<span style="flex:1"></span><span id="mdmCount" style="font-size:12px"></span>'
    +   '</div>'
    + '</div>'
    + '<div class="modal-ft">'
    +   '<button class="sec" id="mdmCancel">取消</button>'
    +   '<button id="mdmSave">保存</button>'
    + '</div></div>';

  const listEm = mask.querySelector('#mdmList');
  const countEm = mask.querySelector('#mdmCount');
  listEm.innerHTML = models.map(m =>
    '<label style="display:flex;align-items:center;gap:8px;padding:5px 2px;cursor:pointer;font-size:13px">'
    + '<input type="checkbox" data-model="' + esc(m) + '"' + (picked.has(m) ? ' checked' : '') + '>'
    + '<span class="mono">' + esc(m) + '</span></label>').join('');
  function updateCount(){
    const off = models.length - picked.size;
    countEm.textContent = off ? ('将禁用 ' + off + ' 个') : '不限制';
    countEm.style.color = off ? 'var(--warn)' : 'var(--dim)';
  }
  updateCount();
  // 只更新计数、不重建复选框：重建会把滚动位置和焦点抖掉。
  listEm.addEventListener('change', function(ev){
    const box = ev.target;
    if(!box || box.type !== 'checkbox') return;
    if(box.checked) picked.add(box.dataset.model);
    else picked.delete(box.dataset.model);
    updateCount();
  });
  function setAll(on){
    picked.clear();
    if(on) models.forEach(m => picked.add(m));
    listEm.querySelectorAll('input[type=checkbox]').forEach(b => { b.checked = on; });
    updateCount();
  }
  mask.querySelector('#mdmAll').onclick = function(){ setAll(true); };
  mask.querySelector('#mdmNone').onclick = function(){ setAll(false); };
  function close(){ mask.remove(); }
  mask.querySelector('.modal-x').onclick = close;
  mask.querySelector('#mdmCancel').onclick = close;
  mask.addEventListener('click', function(ev){ if(ev.target === mask) close(); });
  mask.querySelector('#mdmSave').onclick = async function(){
    const denyList = models.filter(m => !picked.has(m));   // 未勾选 = 禁用
    try{
      await postJSON('/accounts/set', {uid: uid, disabledModels: denyList});
      await loadAccounts();
      toast(denyList.length ? ('已禁用 ' + denyList.length + ' 个模型') : '已取消模型禁用', 'ok');
      close();
    }catch(e){
      toast('保存失败: ' + e.message, 'bad');
    }
  };
  document.body.appendChild(mask);
}
async function setAccountProduct(uid, prod, btn){
  const names = {
    'workbuddy': 'WorkBuddy 独立桌面客户端 (WB)',
    'vscode': '官方 VSCode 插件 (VSC)',
    'cli': '官方 CodeBuddy CLI (CLI)'
  };
  const label = names[prod] || prod;
  if(!confirm('将该账号的出站身份切换为 ' + label + '？\n\n不同身分对应不同的出站指纹、端点和配额通道。')) return;
  if(btn){ btn.disabled = true; }
  try {
    const r = await postJSON('/accounts/product', {uid: uid, product: prod});
    toast('已切换为 ' + label, 'ok');
    await loadAccounts();
  } catch(e) {
    toast('切换失败: ' + e.message, 'bad');
  } finally {
    if(btn){ btn.disabled = false; }
  }
}
async function switchProduct(uid, btn){ return setAccountProduct(uid, 'workbuddy', btn); }
// 一键切换所有出站身份：后端 /accounts/product 不带 uid / realm 就是全量
// （含另一个版本），所以这里只负责挑下一个身分、并把当前身分显示在按钮上。
const PRODUCT_ORDER = ['workbuddy', 'vscode', 'cli'];
const PRODUCT_SHORT = {workbuddy: 'WB', vscode: 'VSC', cli: 'CLI'};
function allProductsUniform(list){
  list = list || window.ACCOUNTS || [];
  if(!list.length) return null;
  const first = list[0].product || 'workbuddy';
  return list.every(a => (a.product || 'workbuddy') === first) ? first : null;
}
function updateProductAllButton(){
  const label = document.getElementById('productAllLabel');
  if(!label) return;
  // 账号还没加载完时保持原样，别把按钮先写成「混合」再改回来。
  if(!(window.ACCOUNTS || []).length) return;
  const cur = allProductsUniform();
  label.textContent = cur ? PRODUCT_SHORT[cur] : '混合';
}
async function cycleAllProducts(btn){
  // 作用于「勾选的账号」，没有勾选时作用于当前筛选结果的全部账号。按钮上显示的
  // 当前身分也按同一批账号算，否则会显示成整池的口径。
  const scope = acctScopeUids();
  if(!scope.uids.length){ toast('当前没有可切换的账号', 'bad'); return; }
  const want = new Set(scope.uids);
  const list = (window.ACCOUNTS || []).filter(a => want.has(String(a.uid || '')));
  if(!list.length){ toast('当前没有可切换的账号', 'bad'); return; }
  const cur = allProductsUniform(list);
  // cur 为 null（这批账号身分不一致）时落到第一项，等于「统一成 WB」。
  const next = PRODUCT_ORDER[(PRODUCT_ORDER.indexOf(cur) + 1) % PRODUCT_ORDER.length];
  const label = PRODUCT_SHORT[next];
  const target = scope.selected
    ? ('勾选的 ' + list.length + ' 个账号')
    : ('当前筛选的 ' + list.length + ' 个账号');
  if(!confirm('将把' + target + '的出站身份切换为 ' + label + '？')) return;
  if(btn) btn.disabled = true;
  try{
    await postJSON('/accounts/product', {product: next, uids: list.map(a => a.uid)});
    await loadAccounts();
    toast('已把' + target + '的出站身份切换为 ' + label, 'ok');
  }catch(e){
    toast('切换失败: ' + e.message, 'bad');
  }finally{
    if(btn) btn.disabled = false;
  }
}

async function refreshOne(uid, btn){
  if(btn){ btn.disabled = true; btn.textContent = '刷新中...'; }
  try{
    const r = await postJSON('/accounts/refresh', {uid: uid});
    const ok = (r.results||[])[0];
    toast(ok && ok.ok ? '账号凭证刷新成功' : ('刷新失败: ' + (ok && ok.error || '未知错误')), ok && ok.ok ? 'ok' : 'bad');
    await loadAccounts();
  }catch(e){
    toast('刷新失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '刷新凭证'; }
  }
}
async function syncProfile(uid, btn){
  if(btn){ btn.disabled = true; btn.textContent = '同步中...'; }
  try{
    const r = await postJSON('/accounts/sync-profile', {uid: uid});
    const item = (r.updated || [])[0];
    const bad = (r.failed || [])[0];
    if(item && item.nickname) toast('昵称已同步: ' + item.nickname, 'ok');
    else if(bad) toast('同步失败: ' + bad.error, 'bad');
    else toast('同步完成（上游未返回昵称）', 'warn');
    await loadAccounts();
  }catch(e){
    toast('同步失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '同步昵称'; }
  }
}
async function testAccount(uid, btn){
  if(btn){ btn.disabled = true; btn.textContent = '测试中...'; }
  try{
    const r = await postJSON('/accounts/test', {uid: uid});
    if(r.ok){
      toast('测试通过 (' + r.elapsed_ms + 'ms) [' + r.model + ']: ' + (r.reply || '正常'), 'ok');
    } else if(r.network){
      // 本机断网时上游一个字节都没收到：说清是网络问题，别让人以为账号坏了。
      toast('本机网络不可用: ' + (r.error || 'DNS/路由失败'), 'bad');
    } else {
      toast('测试失败: ' + (r.error || r.status || '异常'), 'bad');
    }
    await loadAccounts();
  }catch(e){
    toast('测试请求失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '测试'; }
  }
}

/* 一键测试：区域内每个已启用账号 + 本机连通性一次看全。
   池子出问题时最需要分辨的就是「账号真不行」与「本机没网 / 只是被本地窗口关着」，
   红点一屏的时候，逐个点测出来的结论往往是错的。 */
function openTestAll(){
  const m = document.getElementById('testAllModal');
  const body = document.getElementById('testAllBody');
  if(body) body.innerHTML = '<p class="hint">正在测试…</p>';
  if(m) m.classList.add('show');
}
function closeTestAll(){
  const m = document.getElementById('testAllModal');
  if(m) m.classList.remove('show');
}

async function testAccounts(btn){
  const scope = acctScopeUids();
  if(btn){ btn.disabled = true; btn.textContent = '测试中...'; }
  openTestAll();
  if(!scope.uids.length){
    if(btn){ btn.disabled = false; btn.textContent = '测试'; }
    const body = document.getElementById('testAllBody');
    if(body) body.innerHTML = '<p class="hint">当前没有可测试的账号。</p>';
    toast('当前没有可测试的账号。', 'warn');
    return;
  }
  try{
    const r = await postJSON('/accounts/test', {realm: window.VIEW_REALM, uids: scope.uids});
    renderTestAll(r);
    const s = r.summary || {};
    if(s.networkDown){
      toast('本机网络不通：' + ((r.network || {}).error || 'DNS/路由失败') + '（账号未被计入熔断）', 'bad');
    } else {
      toast('测试: ' + (s.passed || 0) + '/' + (s.tested || 0) + ' 通过 (' + (s.elapsed_ms || 0) + 'ms)',
            (s.failed ? 'warn' : 'ok'));
    }
    await loadAccounts();
  }catch(e){
    const body = document.getElementById('testAllBody');
    if(body) body.innerHTML = '<p class="hint" style="color:var(--warn)">测试请求失败: ' + esc(e.message) + '</p>';
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '测试'; }
  }
}

function renderTestAll(r){
  const body = document.getElementById('testAllBody');
  if(!body) return;
  const net = r.network || {};
  const s = r.summary || {};
  const rows = r.results || [];
  let html = '';
  // 本机连通性单独一行放最前面：它不通的话，下面的红点一个都不能算账号的账。
  html += '<div style="background:' + (net.ok ? 'var(--accent2-soft)' : 'var(--bad-soft)')
    + ';border:1px solid var(--line);border-radius:10px;padding:10px 12px;margin-bottom:12px;font-size:13px">'
    + '<b>' + (net.ok ? '本机网络正常' : '本机网络不通') + '</b>'
    + '<span class="hint" style="margin-left:8px">' + esc(net.host || '')
    + (net.ip ? ' → ' + esc(net.ip) : '')
    + (net.dns_ms !== null && net.dns_ms !== undefined ? ' · DNS ' + net.dns_ms + 'ms' : '')
    + (net.tcp_ms !== null && net.tcp_ms !== undefined ? ' · TCP ' + net.tcp_ms + 'ms' : '')
    + (net.ok ? '' : ' · ' + esc(net.error || ''))
    + '</span></div>';
  html += '<div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:10px;font-size:13px">'
    + '<span>共测 <b>' + esc(String(s.tested || 0)) + '</b></span>'
    + '<span>通过 <b style="color:var(--accent2)">' + esc(String(s.passed || 0)) + '</b></span>'
    + '<span>失败 <b style="color:var(--warn)">' + esc(String(s.failed || 0)) + '</b></span>'
    + '<span class="hint">模型 ' + esc(s.model || '') + ' · 耗时 ' + esc(String(s.elapsed_ms || 0)) + 'ms</span>'
    + '</div>';
  if(!rows.length){
    html += '<p class="hint">该区域没有已启用的账号。</p>';
  } else {
    html += '<div class="table-wrap"><table class="data-cards"><thead><tr>'
      + '<th style="text-align:left">账号</th><th style="text-align:center">结果</th>'
      + '<th style="text-align:center;width:90px">耗时</th>'
      + '<th style="text-align:left">回复 / 原因</th></tr></thead><tbody>';
    rows.forEach(row => {
      // 本机断网的行单独标出来：这不是账号的问题，不该跟真失败画成一个颜色。
      const badge = row.ok ? '<span class="badge ok">通过</span>'
                  : row.network ? '<span class="badge warn">本机网络</span>'
                  : '<span class="badge bad">失败</span>';
      const detail = row.ok ? (row.reply || '正常') : (row.error || '');
      // 失败行带上「连续失败 N 次」：这是熔断的唯一依据，看得见才知道离熔断还有多远。
      const ladder = (!row.ok && Number(row.fails || 0) > 0)
        ? '（连续失败 ' + Number(row.fails) + ' 次）' : '';
      html += '<tr>'
        + '<td style="text-align:left"><b>' + esc(row.nickname || (row.uid || '').slice(0, 8)) + '</b>'
        + '<div class="mono" style="font-size:11px;color:var(--dim)">'
        + esc((row.uid || '').slice(0, 8)) + ' · ' + esc(row.realm === 'cn' ? '国内版' : '国际版') + '</div></td>'
        + '<td style="text-align:center">' + badge + '</td>'
        + '<td style="text-align:center">' + esc(String(row.elapsed_ms || 0)) + 'ms</td>'
        + '<td style="text-align:left;font-size:12px">' + esc(detail + ladder) + '</td>'
        + '</tr>';
    });
    html += '</tbody></table></div>';
  }
  body.innerHTML = html;
}
async function refreshAccounts(btn){
  const scope = acctScopeUids();
  if(!scope.uids.length){
    if(btn){ btn.disabled = false; btn.textContent = '刷新凭证'; }
    toast('当前没有可刷新的账号', 'warn');
    return;
  }
  if(btn){ btn.disabled = true; btn.textContent = '刷新中...'; }
  try{
    const r = await postJSON('/accounts/refresh', {uids: scope.uids});
    const results = r.results || [];
    const okc = results.filter(x=>x.ok).length;
    const bad = results.filter(x=>!x.ok);
    toast('刷新完成: ' + okc + '/' + results.length, bad.length ? 'warn' : 'ok');
    if(bad.length){
      toast('刷新失败: ' + (bad[0].error || '未知错误') + ' (' + bad.length + ')', 'bad');
    }
    await loadAccounts();
  }catch(e){
    toast('刷新失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '刷新凭证'; }
  }
}
async function setAll(enable, btn){
  // 有勾选就是勾选的号，没有勾选就是当前筛选结果的全部账号（与刷新 / 测试 /
  // 切换身分同一套作用范围）。
  const scope = acctScopeUids();
  if(!scope.uids.length){ toast('当前没有可操作的账号', 'warn'); return; }
  if(btn) btn.disabled = true;
  try{
    await postJSON('/accounts/set-all', {enabled: enable, uids: scope.uids});
    await loadAccounts();
    toast((enable ? '已启用' : '已停用') + (scope.selected ? '勾选的 ' : '当前筛选的 ')
          + scope.uids.length + ' 个账号', 'ok');
  }catch(e){
    toast('批量操作失败: ' + e.message, 'bad');
  }finally{
    if(btn) btn.disabled = false;
  }
}
async function setCurrentGroup(enable, btn){
  const group = String(ACCOUNT_FILTERS.group || '').trim();
  if(!group){ toast('请先在账号筛选栏选择分组', 'warn'); return; }
  if(!confirm((enable ? '启用' : '停用') + '分组「' + group + '」中的全部账号？')) return;
  if(btn) btn.disabled = true;
  try{
    await postJSON('/accounts/set-all', {enabled: enable, group: group});
    await loadAccounts();
    toast((enable ? '已启用' : '已停用') + '分组「' + group + '」', 'ok');
  }catch(e){
    toast('分组操作失败: ' + e.message, 'bad');
  }finally{
    if(btn) btn.disabled = false;
  }
}
async function deleteAccount(uid, name, btn){
  if(!confirm("确定删除账号 " + name + "？")) return;
  if(btn) btn.disabled = true;
  try{
    await postJSON('/accounts/delete', {uid: uid});
    if(typeof CURRENT_GROWTH_UID !== 'undefined' && CURRENT_GROWTH_UID === uid){
      CURRENT_GROWTH_UID = 'all';
    }
    await loadAccounts();
    if(typeof loadGrowthTasks === 'function'){
      await loadGrowthTasks();
    }
    toast('已成功删除账号 ' + name, 'ok');
  }catch(e){
    toast('删除失败: ' + e.message, 'bad');
  }finally{
    if(btn) btn.disabled = false;
  }
}

/* ---- 账号导出 / 导入 ---- */
async function downloadExport(query, fallbackLabel){
  // Fetch through the authorised JSON API and save the blob client-side.
  // A plain <a href> would not carry the X-Panel-Token header, so a
  // password-only session would be rejected.
  const r = await fetch('/accounts/export' + (query || ''), {cache:'no-store', headers: authHeaders()});
  if(r.status === 401 || r.status === 403){ panelSessionLost(); throw new Error('unauthorized'); }
  if(r.status === 404){
    let msg = '账号不存在';
    try{ const e = await r.json(); msg = (e.error && e.error.message) || msg; }catch(_){}
    throw new Error(msg);
  }
  if(!r.ok) throw new Error('HTTP ' + r.status);
  const text = await r.text();
  let doc;
  try{ doc = JSON.parse(text); }catch(e){ throw new Error('返回内容不是 JSON'); }
  const stamp = new Date().toISOString().slice(0,19).replace(/[-:T]/g,'');
  const name = 'workbuddy-accounts-' + (fallbackLabel || '') + stamp + '.json';
  // 浏览器路径走 Blob；测试 / 无 DOM 宿主则返回同一份文本，由调用方提示即可。
  if(typeof Blob === 'function' && typeof URL !== 'undefined'
      && typeof URL.createObjectURL === 'function'){
    const blob = new Blob([text], {type:'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return {count: doc.count || 0, name: name};
}

// 导出与启停 / 删除同一套作用域：有勾选只导出勾选的号，没有勾选导出当前
// 筛选结果（视图 + 号池 + 搜索 / 状态 / 分组 / 错误码）。导出全部账号没有
// 单独入口——「没有勾选」时的筛选结果通常就是全部。
async function exportAccounts(btn){
  const scope = acctScopeUids();
  if(!scope.uids.length){ toast('当前没有可导出的账号', 'warn'); return; }
  if(btn){ btn.disabled = true; btn.textContent = '导出中...'; }
  try{
    const query = '?' + scope.uids.map(u => 'uid=' + encodeURIComponent(u)).join('&');
    const r = await downloadExport(query,
      scope.uids.length === 1 ? (String(scope.uids[0]).slice(0, 8) + '-') : '');
    toast('已导出 ' + r.count + ' 个' + (scope.selected ? '勾选的 ' : '当前筛选的 ')
          + '账号 → ' + r.name);
  }catch(e){
    toast('导出失败: ' + e.message, 'err');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '导出'; }
    updateBatchPoolBar();
  }
}

async function exportOne(uid){
  // Same document format as the bulk export, just narrowed to one account, so
  // the file can be re-imported on another instance without editing.
  try{
    const r = await downloadExport('?uid=' + encodeURIComponent(uid), uid.slice(0,8) + '-');
    toast('已导出 1 个账号 → ' + r.name);
  }catch(e){
    toast('导出失败: ' + e.message, 'err');
  }
}

let importRows = null;   // 已解析、待导入的账号行
let importFileCount = 0; // 批量选择时已读取的文件数
let importMode = 'file'; // 'file' = 选文件，'paste' = 粘贴 JSON

function importShowHint(text, warn){
  const body = document.getElementById('importBody');
  if(!body) return;
  body.innerHTML = '<p class="hint"' + (warn ? ' style="color:var(--warn)"' : '')
    + '>' + esc(text) + '</p>';
}

// 失败即清空待导入行：预览区还留着上一次的内容、按钮还挂着上一份的行数，
// 是最容易让人按错「确认导入」的状态。
function importReset(hint, warn){
  importRows = null;
  importFileCount = 0;
  const btn = document.getElementById('btnImportCommit');
  if(btn){ btn.disabled = true; btn.textContent = '确认导入'; }
  importShowHint(hint, !!warn);
}

function importAbort(msg){ importReset(msg, true); }

function setImportMode(mode){
  importMode = mode === 'paste' ? 'paste' : 'file';
  const filePane = document.getElementById('importFilePane');
  const pastePane = document.getElementById('importPastePane');
  const fileBtn = document.getElementById('importModeFile');
  const pasteBtn = document.getElementById('importModePaste');
  if(filePane) filePane.style.display = importMode === 'file' ? '' : 'none';
  if(pastePane) pastePane.style.display = importMode === 'paste' ? '' : 'none';
  if(fileBtn){
    fileBtn.classList.toggle('active', importMode === 'file');
    fileBtn.setAttribute('aria-selected', importMode === 'file' ? 'true' : 'false');
  }
  if(pasteBtn){
    pasteBtn.classList.toggle('active', importMode === 'paste');
    pasteBtn.setAttribute('aria-selected', importMode === 'paste' ? 'true' : 'false');
  }
  // 换入口就等于换来源：上一份预览作废，免得把选中的文件当成粘贴内容导进去。
  importReset(importMode === 'paste' ? '尚未粘贴内容。' : '尚未选择文件。');
  if(importMode === 'paste'){
    const input = document.getElementById('importPasteInput');
    if(input) setTimeout(() => input.focus(), 50);
  }
}

function openImport(){
  const m = document.getElementById('importModal');
  const ow = document.getElementById('importOverwrite');
  const group = document.getElementById('importGroup');
  const paste = document.getElementById('importPasteInput');
  if(ow) ow.checked = false;
  if(group) group.value = String(ACCOUNT_FILTERS.group || '');
  // 粘贴框里是账号本身，等同于凭证：每次开关都清空，不留在 DOM 里。
  if(paste) paste.value = '';
  if(m) m.classList.add('show');
  setImportMode('file');
  // 默认仍走老路径：一进来就弹选择器，少一次点击。现在取消选择只留在这个
  // 弹窗里，不关窗，用户可以直接切到「粘贴 JSON」。
  pickImportFiles();
}

function pickImportFiles(){
  setImportMode('file');
  importShowHint('正在打开文件…');
  // The picker is created per call so choosing the same file twice still fires.
  // `multiple` lets one picker pass every exported JSON at once; all files are
  // parsed and dry-run together before anything is written.
  const picker = document.createElement('input');
  picker.type = 'file';
  picker.multiple = true;
  picker.accept = '.json,application/json';
  picker.onchange = () => {
    const files = picker.files ? Array.from(picker.files) : [];
    if(!files.length) return;
    readImportFiles(files);
  };
  // 取消选择（Chrome 走 cancel 事件）时把提示改回「尚未选择文件」，别把
  // 「正在打开文件…」一直挂在预览区里。
  picker.oncancel = () => { if(!importRows) importReset('尚未选择文件。'); };
  picker.click();
}

function openApiKeyModal(){
  const m = document.getElementById('apiKeyModal');
  const input = document.getElementById('apiKeyInput');
  const name = document.getElementById('apiKeyNickname');
  const msg = document.getElementById('apiKeyModalMsg');
  const btn = document.getElementById('btnApiKeyCommit');
  if(input) input.value = '';
  if(name) name.value = '';
  if(msg) msg.textContent = '';
  if(btn){ btn.disabled = false; btn.textContent = '验证并添加'; }
  if(m) m.classList.add('show');
  if(input) setTimeout(() => input.focus(), 50);
}

function closeApiKeyModal(){
  const m = document.getElementById('apiKeyModal');
  if(m) m.classList.remove('show');
  const input = document.getElementById('apiKeyInput');
  // 关掉就抹掉：这串东西等同于账号本身，留在 DOM 里没有任何好处。
  if(input) input.value = '';
}

async function commitApiKey(btn){
  const input = document.getElementById('apiKeyInput');
  const name = document.getElementById('apiKeyNickname');
  const msg = document.getElementById('apiKeyModalMsg');
  const key = (input && input.value || '').trim();
  if(!key){
    if(msg){ msg.style.color = 'var(--warn)'; msg.textContent = '请先填入 API Key'; }
    return;
  }
  if(!/^(ck_|pt_)/.test(key)){
    if(msg){ msg.style.color = 'var(--warn)'; msg.textContent = '前缀不对：应当以 ck_ 或 pt_ 开头'; }
    return;
  }
  if(btn){ btn.disabled = true; btn.textContent = '验证中…'; }
  if(msg){ msg.style.color = 'var(--dim)'; msg.textContent = '正在用企业额度端点验一次…'; }
  try{
    const r = await postJSON('/accounts/add-api-key', {
      key: key,
      nickname: (name && name.value || '').trim(),
    });
    const probe = r.probe || {};
    let msg = (r.updated ? '已更新 ' : '已添加 ') + (r.nickname || r.uid || 'API Key 账号');
    if(probe.limit !== undefined && probe.limit !== null){
      msg += ' · 额度 ' + probe.limit
           + (probe.used !== undefined && probe.used !== null ? '，本期已用 ' + probe.used : '');
    }
    toast(msg);
    closeApiKeyModal();
    // 与导入一致：只重拉账号列表，不整页刷新（会打断正在看的其他面板）。
    await loadAccounts();
    if(r.uid && r.account && r.account.realm === 'cn' && taskActive(r.account)){
      await offerCnTasksAfterImport([r.uid]);
    }
  }catch(e){
    if(msg){ msg.style.color = 'var(--warn)'; msg.textContent = '添加失败: ' + e.message; }
    if(btn){ btn.disabled = false; btn.textContent = '验证并添加'; }
  }
}

function closeImport(){
  const m = document.getElementById('importModal');
  if(m) m.classList.remove('show');
  importRows = null;
  importFileCount = 0;
  const btn = document.getElementById('btnImportCommit');
  if(btn) btn.disabled = true;
  const paste = document.getElementById('importPasteInput');
  // 贴进来的就是账号凭证，关窗即抹掉，留在 DOM 里没有任何好处。
  if(paste) paste.value = '';
}

function importRowsFromDocument(doc, label){
  // Accept the export document, a bare array, or a single account object.
  let rows;
  if(Array.isArray(doc)) rows = doc;
  else if(doc && Array.isArray(doc.accounts)) rows = doc.accounts;
  else if(doc && (doc.accessToken || doc.auth)) rows = [doc];
  else throw new Error((label ? label + '：' : '') + '文件里没有找到账号（既没有 accounts 数组，也不是单个账号）');
  if(!rows.length) throw new Error((label ? label + '：' : '') + '账号列表是空的');
  return rows;
}

// 粘贴入口和文件入口吃同一套格式，只是文本来源不同。
function importRowsFromText(text, label){
  let doc;
  try{ doc = JSON.parse(text); }
  catch(e){ throw new Error((label ? label + '：' : '') + '不是合法 JSON'); }
  return importRowsFromDocument(doc, label);
}

async function parseImportFile(file){
  let text;
  try{ text = await file.text(); }
  catch(e){ throw new Error(file.name + '：无法读取文件'); }
  let doc;
  try{ doc = JSON.parse(text); }
  catch(e){ throw new Error(file.name + '：文件不是合法 JSON'); }
  return {file: file, doc: doc, rows: importRowsFromDocument(doc, file.name)};
}

// 两个入口共用的预检：同一端点、同一载荷形状，失败一律清空待导入行。
// A bare array is accepted by /accounts/import and keeps rows from different
// files in one document, so duplicate UIDs are reported once across the batch.
async function runImportDryRun(rows, label){
  try{
    if(!rows.length) throw new Error('账号列表是空的');
    importRows = rows;
    const group = String((document.getElementById('importGroup') || {}).value || '').trim();
    const r = await postJSON('/accounts/import',
      {data: rows, dryRun: true, group: group});
    renderImportPreview(label, r.result || {}, rows.length);
  }catch(e){
    importAbort('读取失败: ' + e.message);
  }
}

async function readImportFiles(files){
  const btn = document.getElementById('btnImportCommit');
  try{
    importRows = null;
    importFileCount = files.length;
    if(btn){ btn.disabled = true; btn.textContent = '校验中…'; }
    importShowHint('正在校验 ' + files.length + ' 个文件…');
    // Read and parse every file before the dry run. Sequential reads preserve
    // picker order, and a rejected file aborts the whole batch so a later
    // click cannot import only half of what the user selected.
    const parsed = [];
    for(const file of files) parsed.push(await parseImportFile(file));
    const rows = [];
    for(const item of parsed) rows.push(...item.rows);
    const label = files.length === 1 ? files[0].name : files.length + ' 个文件';
    await runImportDryRun(rows, label);
  }catch(e){
    importAbort('读取失败: ' + e.message);
  }
}

// 内容一动，上一份预览就作废：宁可让人再点一次「解析并预览」，也不要拿
// 旧行数去覆盖账号。
function onImportPasteInput(){
  const input = document.getElementById('importPasteInput');
  if(importRows){ importReset('内容已改动，点「解析并预览」重新校验。'); return; }
  if(input && String(input.value || '').trim()) importShowHint('点「解析并预览」校验这份内容。');
  else importShowHint('尚未粘贴内容。');
}

// 「粘贴 JSON」入口：先解析文本，再走与文件导入相同的预检和预览。
function parseImportPaste(){
  const input = document.getElementById('importPasteInput');
  const btn = document.getElementById('btnImportCommit');
  const text = String((input && input.value) || '').trim();
  importRows = null;
  importFileCount = 0;
  if(!text){
    importAbort('粘贴框是空的：先把账号 JSON 贴进来。');
    return null;
  }
  if(btn){ btn.disabled = true; btn.textContent = '校验中…'; }
  importShowHint('正在校验粘贴的内容…');
  let rows;
  try{
    rows = importRowsFromText(text, '粘贴内容');
  }catch(e){
    importAbort('读取失败: ' + e.message);
    return null;
  }
  return runImportDryRun(rows, '粘贴的内容');
}

function renderImportPreview(filename, res, total){
  const body = document.getElementById('importBody');
  const btn = document.getElementById('btnImportCommit');
  const added = res.added || [], updated = res.updated || [];
  const skipped = res.skipped || [], invalid = res.invalid || [];

  const rowsHtml = list => list.map(x => {
    const uid = (typeof x === 'string' ? x : x.uid) || '?';
    const reason = (typeof x === 'object' && x.reason) ? ' — ' + esc(x.reason) : '';
    return '<li><code>' + esc(String(uid).slice(0,8)) + '</code>' + reason + '</li>';
  }).join('');

  let html = '<p class="hint" style="margin-top:0">来源：<b>' + esc(filename) + '</b>'
    + ' · 共 ' + total + ' 条</p>';
  html += '<div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:10px">'
    + '<span>新增 <b style="color:var(--accent2)">' + added.length + '</b></span>'
    + '<span>覆盖 <b>' + updated.length + '</b></span>'
    + '<span>跳过 <b>' + skipped.length + '</b></span>'
    + '<span>无效 <b style="color:var(--warn)">' + invalid.length + '</b></span>'
    + '</div>';

  if(added.length)   html += '<div style="margin-bottom:8px"><b>将新增</b><ul class="hint" style="margin:4px 0 0 18px;padding:0">' + rowsHtml(added) + '</ul></div>';
  if(updated.length) html += '<div style="margin-bottom:8px"><b>将覆盖</b><ul class="hint" style="margin:4px 0 0 18px;padding:0">' + rowsHtml(updated) + '</ul></div>';
  if(skipped.length) html += '<div style="margin-bottom:8px"><b>将跳过</b><ul class="hint" style="margin:4px 0 0 18px;padding:0">' + rowsHtml(skipped) + '</ul></div>';
  if(invalid.length) html += '<div style="margin-bottom:8px"><b>无法解析</b><ul class="hint" style="margin:4px 0 0 18px;padding:0">' + rowsHtml(invalid) + '</ul></div>';

  if(!added.length && !updated.length){
    html += '<p class="hint" style="color:var(--warn)">没有可导入的账号。'
      + (skipped.length ? '若要覆盖已存在的账号，请勾选下方「覆盖同 UID 账号」。' : '') + '</p>';
  }
  if(body) body.innerHTML = html;

  const canCommit = (added.length + updated.length) > 0;
  if(btn){
    btn.disabled = !canCommit;
    btn.textContent = '确认导入 ' + (added.length + updated.length) + ' 个';
  }
}

async function commitImport(btn){
  if(!importRows) return;
  const ow = document.getElementById('importOverwrite');
  const overwrite = !!(ow && ow.checked);
  const group = String((document.getElementById('importGroup') || {}).value || '').trim();
  const rows = importRows.slice();
  if(overwrite && !confirm('将覆盖同 UID 的现有账号（含其凭证），确定继续？')) return;

  if(btn){ btn.disabled = true; btn.textContent = '导入中...'; }
  try{
    const r = await postJSON('/accounts/import',
      {data: rows, overwrite: overwrite, group: group});
    const res = r.result || {};
    const n = (res.added || []).length + (res.updated || []).length;
    toast('导入完成：新增 ' + (res.added || []).length
          + '，覆盖 ' + (res.updated || []).length
          + '，跳过 ' + (res.skipped || []).length
          + '，无效 ' + (res.invalid || []).length);
    if(n > 0){
      closeImport();
      await loadAccounts();
      const cnUids = importedCnTaskUids(rows, res, r.accounts || []);
      if(cnUids.length) await offerCnTasksAfterImport(cnUids);
    }
    else { renderImportPreview(importFileCount > 1 ? importFileCount + ' 个文件' : '（已导入）', res, rows.length); }
  }catch(e){
    toast('导入失败: ' + e.message, 'err');
    if(btn){ btn.disabled = false; btn.textContent = '确认导入'; }
  }
}

function importedCnTaskUids(rows, result, accounts){
  // Only accounts touched by this import are eligible. Running the whole
  // existing CN pool here would silently spend daily task quota on old accounts.
  const changed = new Set([].concat(result.added || [], result.updated || []));
  if(!changed.size) return [];
  const byUid = new Map();
  (accounts || []).forEach(a => { if(a && a.uid) byUid.set(a.uid, a); });
  (window.ACCOUNTS || []).forEach(a => { if(a && a.uid && !byUid.has(a.uid)) byUid.set(a.uid, a); });
  const candidates = new Set();
  byUid.forEach((a, uid) => {
    if(changed.has(uid) && a.realm === 'cn' && taskActive(a)) candidates.add(uid);
  });
  // Imported rows are the fallback when the account view is stale or filtered.
  rows.forEach(row => {
    if(!row || typeof row !== 'object') return;
    const flat = (row.account && typeof row.account === 'object') ? row.account : row;
    const auth = (row.auth && typeof row.auth === 'object') ? row.auth : {};
    const uid = String(row.uid || flat.uid || auth.uid || '').trim();
    const realm = String(row.realm || flat.realm || auth.realm || '').trim();
    const tasks = row.tasksEnabled !== undefined ? row.tasksEnabled
      : (flat.tasksEnabled !== undefined ? flat.tasksEnabled : auth.tasksEnabled);
    // The row's realm is only a hint: normalise_import_row() may derive it from
    // the JWT/domain. An account already found above is authoritative.
    const known = byUid.get(uid);
    const isCn = known ? known.realm === 'cn' : realm === 'cn';
    const tasksOn = known ? taskActive(known) : tasks !== false;
    if(changed.has(uid) && isCn && tasksOn) candidates.add(uid);
  });
  return [...candidates];
}

async function offerCnTasksAfterImport(uids){
  const labels = uids.map(uid => {
    const a = (window.ACCOUNTS || []).find(x => x.uid === uid);
    return a && a.nickname ? a.nickname : uid.slice(0, 8);
  });
  const who = labels.length === 1 ? labels[0] : (labels.length + ' 个国内版账号');
  const oneTime = confirm('本次导入包含 ' + who + '，是否立即执行一次性 / 活动任务？\n\n'
      + '将执行成长任务、活动任务与小程序任务；只处理本次导入的账号。');
  const daily = confirm('是否同时执行这些账号的国内版每日任务？\n\n'
      + '将执行 Buddy 加油站签到、猫猫旅行、连登管家与抽奖、夜猫子任务；'
      + '只处理本次导入的账号，不会跑国际版签到。');
  if(!oneTime && !daily) return;
  if(oneTime){
    toast('正在执行一次性 / 活动任务：只处理本次导入账号', 'ok');
    await runOneTimeTasksForUids(document.getElementById('btnRunTasks'), uids);
  }
  if(daily){
    toast('正在执行国内版每日任务：只处理本次导入账号', 'ok');
    await runAllDailyTasks(document.getElementById('btnRunAllDailyTasks'), uids,
      {skipIntl: true});
  }
}

/* 桌面客户端账号：两步确认（先扫描展示弹窗，再逐条导入） */
async function scanDesktop(btn){
  if(btn){ btn.disabled = true; btn.textContent = '扫描中...'; }
  openDesktopScan();
  try{
    const acct = await getJSON('/accounts?realm=all').catch(() => ({accounts: []}));
    window.SCAN_POOL = new Set((acct.accounts || []).map(a => a.uid));
    const r = await postJSON('/accounts/import/desktop', {});
    renderDesktopScan(r.detected || [], r.atrest || null);
  }catch(e){
    const body = document.getElementById('desktopScanBody');
    if(body) body.innerHTML = '<p class="hint" style="color:var(--warn)">扫描失败: ' + esc(e.message) + '</p>';
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '扫描桌面客户端'; }
  }
}

/* --------------------------- credits detail modal --------------------------- */
let CURRENT_CREDIT_DETAIL_UID = null;
let CURRENT_CREDITS_DATA = null;
let CURRENT_PKG_FILTER = 'active';
let CURRENT_PKG_SEARCH = '';
let CURRENT_PKG_SORT = 'expiry_asc';

async function openCreditsDetail(uid, forceRefresh = false){
  CURRENT_CREDIT_DETAIL_UID = uid;
  CURRENT_PKG_FILTER = 'active';
  CURRENT_PKG_SEARCH = '';
  CURRENT_PKG_SORT = 'expiry_asc';

  const m = document.getElementById("creditsDetailModal");
  if(m) m.classList.add("show");

  const errEl = document.getElementById("creditsModalError");
  if(errEl) errEl.style.display = "none";
  const contEl = document.getElementById("creditsModalContent");
  if(contEl) contEl.style.display = "block";

  const searchInput = document.getElementById("cmPkgSearch");
  if(searchInput) searchInput.value = "";
  const sortSelect = document.getElementById("cmPkgSort");
  if(sortSelect) sortSelect.value = "expiry_asc";

  // 重置过滤器按钮高亮
  const filterBtns = document.querySelectorAll(".realm-filter button[data-filter]");
  filterBtns.forEach(b => {
    if(b.getAttribute("data-filter") === "all") b.classList.add("active");
    else b.classList.remove("active");
  });

  const acct = (window.ACCOUNTS || []).find(a => a.uid === uid);
  const titleEl = document.getElementById("creditsModalTitle");
  const realmEl = document.getElementById("creditsModalRealm");
  const tierEl = document.getElementById("creditsModalTier");
  if(titleEl) titleEl.textContent = (acct ? (acct.nickname || acct.uid.slice(0,8)) : uid.slice(0,8)) + " · 积分明细";
  if(realmEl && acct){
    realmEl.className = acct.realm === 'cn' ? 'realm-badge-cn' : 'realm-badge-intl';
    realmEl.textContent = acct.realm === 'cn' ? '国内版' : '国际版';
  }
  if(tierEl){
    if(acct && acct.credits && acct.credits.is_paid_user !== undefined){
      tierEl.style.display = "inline-block";
      tierEl.className = acct.credits.is_paid_user ? "badge mini ok" : "badge mini";
      tierEl.textContent = acct.credits.is_paid_user ? "付费用户" : "普通用户";
      const tier = acct.tier;
      tierEl.title = (tier && tier.package)
        ? (tier.package + (tier.checked_at ? " · " + new Date(tier.checked_at * 1000).toLocaleString() : ""))
        : "";
    } else {
      tierEl.style.display = "none";
    }
  }

  // 检查已缓存的数据是否包含有效期字段，若包含且无需强制刷新，先秒开渲染本地已缓存数据
  const cachedPkgs = (acct && acct.credits && Array.isArray(acct.credits.packages)) ? acct.credits.packages : [];
  const hasExpiryData = cachedPkgs.length > 0 && cachedPkgs.some(p => p.cycle_end_time || p.cycleEndTime || p.CycleEndTime || p.expired_time || p.ExpiredTime);
  if(!forceRefresh && hasExpiryData){
    CURRENT_CREDITS_DATA = acct.credits;
    renderCreditsDetail(acct.credits, acct);
    return;
  }

  await reloadCreditsDetail();
}

async function reloadCreditsDetail(btn){
  if(!CURRENT_CREDIT_DETAIL_UID) return;
  const btnEl = btn || document.getElementById("btnRefreshCreditsDetail");
  if(btnEl){ btnEl.disabled = true; btnEl.textContent = "刷新中..."; }
  const loadingEl = document.getElementById("creditsModalLoading");
  const contentEl = document.getElementById("creditsModalContent");
  const errorEl = document.getElementById("creditsModalError");
  if(loadingEl && (!contentEl || contentEl.style.display === 'none')) loadingEl.style.display = "block";
  if(errorEl) errorEl.style.display = "none";

  try {
    const res = await postJSON("/accounts/credits/detail", { uid: CURRENT_CREDIT_DETAIL_UID, refresh: true });
    if(res && res.ok && res.credits){
      CURRENT_CREDITS_DATA = res.credits;
      // 同步更新全局 window.ACCOUNTS 中的 credits
      const acct = (window.ACCOUNTS || []).find(a => a.uid === CURRENT_CREDIT_DETAIL_UID);
      if(acct){
        acct.credits = res.credits;
        acct.tokenExpired = false;
        renderAccounts();
      }
      if(errorEl) errorEl.style.display = "none";
      if(contentEl) contentEl.style.display = "block";
      renderCreditsDetail(res.credits, acct);
    } else {
      const errMsg = (res && res.error) || "请确认后端代理服务已重启以加载新代码";
      const isAuthErr = errMsg.includes("401") || errMsg.includes("登录") || errMsg.includes("过期")
        || errMsg.includes("Unauthorized") || errMsg.includes("Authorization")
        || errMsg.toLowerCase().includes("token") || !!(res && res.need_relogin);
      if(contentEl) contentEl.style.display = "none";
      if(errorEl){
        errorEl.style.display = "block";
        const titleEl = document.getElementById("creditsModalErrorTitle");
        const msgEl = document.getElementById("creditsModalErrorMsg");
        const btnRelogin = document.getElementById("btnCreditsRelogin");
        if(titleEl) titleEl.textContent = isAuthErr ? "登录凭证已失效" : "拉取积分明细失败";
        if(msgEl) msgEl.textContent = errMsg;
        if(btnRelogin) btnRelogin.style.display = isAuthErr ? "inline-block" : "none";
      }
      if(isAuthErr){
        const acct = (window.ACCOUNTS || []).find(a => a.uid === CURRENT_CREDIT_DETAIL_UID);
        if(acct){
          acct.tokenExpired = true;
          acct.lastError = errMsg;
          renderAccounts();
        }
      }
      toast(isAuthErr ? "登录已过期，请重新登录" : ("拉取积分明细失败: " + errMsg), "bad");
    }
  } catch(e) {
    if(contentEl) contentEl.style.display = "none";
    if(errorEl){
      errorEl.style.display = "block";
      const titleEl = document.getElementById("creditsModalErrorTitle");
      const msgEl = document.getElementById("creditsModalErrorMsg");
      const btnRelogin = document.getElementById("btnCreditsRelogin");
      if(titleEl) titleEl.textContent = "网络异常";
      if(msgEl) msgEl.textContent = e.message;
      if(btnRelogin) btnRelogin.style.display = "none";
    }
    toast("网络异常: " + e.message, "bad");
  } finally {
    if(loadingEl) loadingEl.style.display = "none";
    if(btnEl){ btnEl.disabled = false; btnEl.textContent = "刷新明细"; }
  }
}

function filterCreditsPackages(filterType, btn){
  CURRENT_PKG_FILTER = filterType;
  const parent = btn && btn.parentNode;
  if(parent){
    parent.querySelectorAll("button").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
  }
  renderCreditsPackagesTable();
}

function onCreditsSearchInput(val){
  CURRENT_PKG_SEARCH = (val || "").trim().toLowerCase();
  renderCreditsPackagesTable();
}

function onCreditsSortChange(val){
  CURRENT_PKG_SORT = val || "expiry_asc";
  renderCreditsPackagesTable();
}

function renderCreditsDetail(credits, acct){
  if(!credits) return;
  CURRENT_CREDITS_DATA = credits;
  const remain = Number(credits.remain) || 0;
  const used = Number(credits.used) || 0;
  const size = Number(credits.size) || (remain + used);
  const usedPct = credits.used_percent || (size > 0 ? (used / size * 100).toFixed(1) + '%' : '0.0%');

  const elRemain = document.getElementById("cmMetricRemain");
  const elUsed = document.getElementById("cmMetricUsed");
  const elTotal = document.getElementById("cmMetricTotal");
  const elUsedPct = document.getElementById("cmUsedPercent");
  const elBar = document.getElementById("cmProgressBar");
  const elUpdated = document.getElementById("cmUpdatedText");

  if(elRemain) elRemain.textContent = fmt(remain);
  if(elUsed) elUsed.textContent = fmt(used);
  if(elTotal) elTotal.textContent = fmt(size);
  if(elUsedPct) elUsedPct.textContent = usedPct;
  if(elBar){
    const frac = size > 0 ? Math.min(100, Math.max(0, (used / size) * 100)) : 0;
    elBar.style.width = frac.toFixed(1) + "%";
    elBar.style.background = frac >= 90 ? "var(--bad)" : frac >= 70 ? "var(--warn)" : "var(--accent)";
  }
  if(elUpdated) elUpdated.textContent = "更新时间: " + (credits.updated_iso || "刚刚");

  // 会员等级徽章
  const tierEl = document.getElementById("creditsModalTier");
  if(tierEl){
    if(credits.is_paid_user !== undefined){
      tierEl.style.display = "inline-block";
      tierEl.className = credits.is_paid_user ? "badge mini ok" : "badge mini";
      tierEl.textContent = credits.is_paid_user ? "付费用户" : "普通用户";
    } else {
      tierEl.style.display = "none";
    }
  }

  // 最近到期卡片（优先取后端计算的 earliest_expiring，缺失时前端自动推导）
  const elExpVal = document.getElementById("cmExpiryValue");
  const elExpSub = document.getElementById("cmExpirySub");
  if(elExpVal && elExpSub){
    let ep = credits.earliest_expiring;
    if(!ep && Array.isArray(credits.packages)){
      const candidates = [];
      credits.packages.forEach(p => {
        if(p.no_expiry) return;
        const rem = Number(p.remain ?? p.CycleCapacityRemain) || 0;
        const eStr = p.cycle_end_time || p.cycleEndTime || p.CycleEndTime || p.expired_time || p.ExpiredTime || '';
        if(rem > 0 && eStr && eStr !== '-'){
          try {
            const clean = eStr.replace(/-/g, '/').replace('T', ' ');
            const ts = new Date(clean).getTime();
            if(!isNaN(ts)){
              const d = Math.round((ts - Date.now()) / 86400000 * 10) / 10;
              candidates.push({ name: p.name || '套餐包', remain: rem, cycle_end_time: eStr, days_left: d });
            }
          } catch(e){}
        }
      });
      if(candidates.length){
        candidates.sort((a, b) => a.days_left - b.days_left);
        ep = candidates[0];
      }
    }

    if(ep && ep.days_left !== undefined && ep.days_left !== null){
      const days = Number(ep.days_left);
      const endStr = String(ep.cycle_end_time || '');
      if(days < 0){
        elExpVal.textContent = "已有包过期";
        elExpVal.style.color = "var(--bad)";
        elExpSub.textContent = esc(ep.name) + " · 周期已过";
      } else if(days <= 3){
        elExpVal.textContent = "剩 " + days.toFixed(1) + " 天";
        elExpVal.style.color = "var(--bad)";
        elExpSub.textContent = esc(endStr.slice(5, 16)) + " · " + fmt(ep.remain) + " 积分即将到期";
      } else if(days <= 7){
        elExpVal.textContent = "剩 " + Math.ceil(days) + " 天";
        elExpVal.style.color = "var(--warn)";
        elExpSub.textContent = esc(endStr.slice(5, 10)) + " 到期 · " + fmt(ep.remain) + " 积分";
      } else {
        elExpVal.textContent = "剩 " + Math.floor(days) + " 天";
        elExpVal.style.color = "var(--fg)";
        elExpSub.textContent = esc(endStr.slice(5, 10)) + " 到期 · " + fmt(ep.remain) + " 积分";
      }
      elExpSub.title = (ep.name || "") + " (" + endStr + ")";
    } else {
      elExpVal.textContent = "长期有效";
      elExpVal.style.color = "var(--accent2)";
      elExpSub.textContent = "暂无临期生效套餐包";
    }
  }

  // 扩展状态（签到与会员信息）
  const checkinCard = document.getElementById("cmCheckinCard");
  const checkinText = document.getElementById("cmCheckinText");
  if(checkinCard && checkinText){
    let items = [];
    if(credits.checkin){
      const c = credits.checkin;
      const st = c.today_checked_in
        ? '<span style="color:var(--accent2);font-weight:600">今日已签到</span>'
        : '<span style="color:var(--warn);font-weight:600">今日未签到</span>';
      items.push('每日签到: ' + st + ' (连续 ' + (c.streak_days || 0) + ' 天)');
      if(c.daily_credit) items.push('签到奖励: ' + c.daily_credit + ' 积分');
      if(c.today_credit) items.push('今日领取: ' + c.today_credit + ' 积分');
    }
    if(credits.is_paid_user !== undefined){
      // 档位来自计费摘要（#505）：付费 / 免费之外把包名也带上，方便一眼看出
      // 池子里哪些号是免费档、结论是什么时候读的。
      let tierText = credits.is_paid_user ? '<span class="badge ok mini">付费用户</span>' : '<span class="badge mini">普通/体验用户</span>';
      const tier = acct && acct.tier;
      if(tier && tier.package){
        const checked = tier.checked_at ? new Date(tier.checked_at * 1000).toLocaleString() : '';
        tierText += ' <span class="badge mini" title="计费摘要' + (checked ? ' · ' + checked : '') + '">' + escapeHtml(tier.package) + '</span>';
      }
      items.push('会员类型: ' + tierText);
    }
    if(items.length){
      checkinText.innerHTML = items.join(' · ');
      checkinCard.style.display = "block";
    } else {
      checkinCard.style.display = "none";
    }
  }

  // 渲染套餐权益包明细表格
  renderCreditsPackagesTable();
}

function renderCreditsPackagesTable(){
  const credits = CURRENT_CREDITS_DATA;
  if(!credits) return;
  const tbody = document.getElementById("cmPackagesBody");
  if(!tbody) return;

  const rawPkgs = Array.isArray(credits.packages) ? credits.packages : [];
  const countBadge = document.getElementById("cmPkgCountBadge");
  if(countBadge) countBadge.textContent = "共 " + rawPkgs.length + " 个";

  // 统一预处理各套餐包的有效期与数值
  const preparedPkgs = rawPkgs.map(p => {
    const pSize = Number(p.size ?? p.total ?? p.CycleCapacitySize) || 0;
    const pUsed = Number(p.used ?? p.CycleCapacityUsed) || 0;
    const pRemain = Number(p.remain ?? p.CycleCapacityRemain) || 0;
    const endTime = p.cycle_end_time || p.cycleEndTime || p.CycleEndTime || p.expired_time || p.ExpiredTime || '';
    const startTime = p.cycle_start_time || p.cycleStartTime || p.CycleStartTime || '';

    // no_expiry：上游的抵扣截止时间远超真实周期，CycleEndTime 只是每月
    // 计费边界。这种包不能拿周期结束算倒计时，否则表格会显示「剩 12 天」
    // 而最近到期卡片又正确地不认它（#474）。
    const noExpiry = !!p.no_expiry;
    // cycle_reset：no_expiry 里的免费套餐 / 体验版，CycleStartTime→CycleEndTime
    // 是一个月的计费周期，月底会重新发额度。文案要跟普通「长期有效」区分开。
    const cycleReset = !!p.cycle_reset;
    let days = (p.days_left !== undefined && p.days_left !== null) ? Number(p.days_left) : null;
    if(days === null && !noExpiry && endTime && endTime !== '-'){
      try {
        const cleanStr = endTime.replace(/-/g, '/').replace('T', ' ');
        const endTs = new Date(cleanStr).getTime();
        if(!isNaN(endTs)){
          days = Math.round((endTs - Date.now()) / 86400000 * 10) / 10;
        }
      } catch(e){}
    }
    const isExpired = p.is_expired !== undefined ? !!p.is_expired : (days !== null && days < 0);
    return {
      raw: p,
      name: p.name || '套餐包',
      package_code: p.package_code || p.packageCode || p.PackageCode || '',
      resource_id: p.resource_id || p.resourceId || p.ResourceId || '',
      grant_reason: p.grant_reason || p.grantReason || '',
      sub_product_name: p.sub_product_name || p.subProductName || p.SubProductName || '',
      in_usage: p.in_usage ?? p.inUsage ?? p.InUsage,
      auto_renew: p.auto_renew ?? p.autoRenew ?? p.AutoRenewFlag,
      size: pSize,
      used: pUsed,
      remain: pRemain,
      cycle_start_time: startTime,
      cycle_end_time: endTime,
      days_left: days,
      no_expiry: noExpiry,
      cycle_reset: cycleReset,
      cycle_reset_days_left: p.cycle_reset_days_left ?? null,
      is_expired: isExpired,
      /* status 3 = 上游标记为失效/用完。这类实例不会出现在「有效」查询里，但用户
         想知道「签到这么多天到底发了多少」，所以必须显示出来并归到「已用完/过期」。 */
      status: p.status !== undefined && p.status !== null ? Number(p.status) : null,
      is_exhausted: isExpired || pRemain <= 0 || Number(p.status) === 3
    };
  });

  // 过滤
  let pkgs = preparedPkgs.filter(p => {
    const remain = p.remain;
    const isExpired = p.is_expired;
    const daysLeft = p.days_left;

    if(CURRENT_PKG_FILTER === 'active'){
      if(remain <= 0 || isExpired) return false;
    } else if(CURRENT_PKG_FILTER === 'expiring'){
      if(isExpired || remain <= 0) return false;
      if(daysLeft === null || daysLeft > 7) return false;
    } else if(CURRENT_PKG_FILTER === 'exhausted'){
      if(!p.is_exhausted) return false;
    }

    if(CURRENT_PKG_SEARCH){
      const q = CURRENT_PKG_SEARCH;
      const match = (p.name && p.name.toLowerCase().includes(q))
        || (p.package_code && p.package_code.toLowerCase().includes(q))
        || (p.grant_reason && p.grant_reason.toLowerCase().includes(q))
        || (p.sub_product_name && p.sub_product_name.toLowerCase().includes(q))
        || (p.resource_id && p.resource_id.toLowerCase().includes(q));
      if(!match) return false;
    }
    return true;
  });

  // 排序
  pkgs.sort((a, b) => {
    if(CURRENT_PKG_SORT === 'expiry_asc'){
      const inUseA = a.in_usage ? 0 : 1;
      const inUseB = b.in_usage ? 0 : 1;
      if(inUseA !== inUseB) return inUseA - inUseB;
      const expA = a.is_expired ? 1 : 0;
      const expB = b.is_expired ? 1 : 0;
      if(expA !== expB) return expA - expB;
      const daysA = a.days_left !== null ? a.days_left : 99999;
      const daysB = b.days_left !== null ? b.days_left : 99999;
      if(daysA !== daysB) return daysA - daysB;
      return (b.remain || 0) - (a.remain || 0);
    } else if(CURRENT_PKG_SORT === 'remain_desc'){
      return (b.remain || 0) - (a.remain || 0);
    } else if(CURRENT_PKG_SORT === 'used_desc'){
      return (b.used || 0) - (a.used || 0);
    } else if(CURRENT_PKG_SORT === 'size_desc'){
      return (b.size || 0) - (a.size || 0);
    }
    return 0;
  });

  if(!pkgs.length){
    tbody.innerHTML = '<tr><td colspan="6" class="empty" style="text-align:center;padding:24px;color:var(--dim)">无符合条件的套餐权益包</td></tr>';
    return;
  }

  tbody.innerHTML = pkgs.map(p => {
    const pSize = p.size;
    const pUsed = p.used;
    const pRemain = p.remain;
    const pct = pSize > 0 ? Math.min(100, (pUsed / pSize) * 100) : 0;
    const days = p.days_left;

    // 到期倒计时与周期格式化
    let expiryBadge = '';
    if(p.is_expired || (days !== null && days < 0)){
      expiryBadge = '<span class="badge mini off">已过期</span>';
    } else if(days !== null){
      if(days <= 3){
        expiryBadge = '<span class="badge mini bad">剩 ' + days.toFixed(1) + ' 天 (即将到期)</span>';
      } else if(days <= 7){
        expiryBadge = '<span class="badge mini warn">剩 ' + Math.ceil(days) + ' 天</span>';
      } else if(days < 365){
        expiryBadge = '<span class="badge mini ok">剩 ' + Math.floor(days) + ' 天</span>';
      } else {
        expiryBadge = '<span class="badge mini">长期有效</span>';
      }
    } else if(p.no_expiry && p.cycle_reset){
      expiryBadge = '<span class="badge mini" title="积分不设抵扣截止；计费周期每月重置">长期有效 · 每月重置</span>';
    } else if(p.no_expiry){
      expiryBadge = '<span class="badge mini">长期有效</span>';
    } else if(p.cycle_end_time){
      expiryBadge = '<span class="badge mini">正常</span>';
    }

    const cycleEndTimeStr = p.cycle_end_time ? p.cycle_end_time.slice(0, 19) : '-';
    const cycleStartTimeStr = p.cycle_start_time ? p.cycle_start_time.slice(0, 19) : '';

    // 来源/原因/产品描述
    const reasonParts = [];
    if(p.grant_reason) reasonParts.push(esc(p.grant_reason));
    if(p.sub_product_name && p.sub_product_name !== p.name) reasonParts.push(esc(p.sub_product_name));
    const reasonLine = reasonParts.length ? ('<div style="font-size:11px;color:var(--dim);margin-top:2px">' + reasonParts.join(' · ') + '</div>') : '';

    // 标识行
    const idParts = [];
    if(p.package_code) idParts.push(esc(p.package_code));
    if(p.resource_id) idParts.push(esc(p.resource_id));
    const idLine = idParts.length ? ('<div class="mono" style="font-size:10px;color:var(--dim);margin-top:2px">' + idParts.join(' · ') + '</div>') : '';

    // 状态标签
    let statusTags = '';
    if(p.in_usage){
      statusTags += '<span class="badge mini s" style="margin-left:4px;font-size:10px">生效中</span>';
    }
    if(p.auto_renew){
      statusTags += '<span class="badge mini ok" style="margin-left:4px;font-size:10px">自动续费</span>';
    }
    if(p.is_exhausted && !p.is_expired){
      statusTags += '<span class="badge mini off" style="margin-left:4px;font-size:10px">已用完</span>';
    }

    const barColor = pct >= 90 ? "var(--bad)" : pct >= 70 ? "var(--warn)" : "var(--accent)";

    return '<tr>'
      + '<td style="text-align:left;padding:8px 10px">'
      +   '<div style="display:flex;align-items:center;flex-wrap:wrap;gap:4px">'
      +     '<span style="font-weight:600;color:var(--fg)">' + esc(p.name) + '</span>'
      +     statusTags
      +   '</div>'
      +   reasonLine
      +   idLine
      + '</td>'
      + '<td style="text-align:center;padding:8px 10px">'
      +   (expiryBadge ? ('<div style="margin-bottom:3px">' + expiryBadge + '</div>') : '')
      +   '<div class="mono" style="font-size:11px;color:var(--fg)" title="' + (p.cycle_reset ? '计费周期结束（积分按月重置）' : (p.no_expiry ? '计费周期结束（积分不过期）' : '到期时间')) + '">' + esc(cycleEndTimeStr) + '</div>'
      +   (cycleStartTimeStr ? ('<div class="mono" style="font-size:10px;color:var(--dim)" title="生效时间">自 ' + esc(cycleStartTimeStr.slice(0, 10)) + '</div>') : '')
      + '</td>'
      + '<td style="text-align:right;padding:8px 10px;font-weight:600">' + fmt(pSize) + '</td>'
      + '<td style="text-align:right;padding:8px 10px;color:var(--dim)">' + fmt(pUsed) + '</td>'
      + '<td style="text-align:right;padding:8px 10px;color:var(--accent2);font-weight:700;font-size:13px">' + fmt(pRemain) + '</td>'
      + '<td style="text-align:center;padding:8px 10px">'
      +   '<div style="display:flex;align-items:center;justify-content:center;gap:6px">'
      +     '<span style="font-size:11px;min-width:34px;text-align:right">' + pct.toFixed(1) + '%</span>'
      +     '<div style="width:46px;height:5px;background:var(--line);border-radius:3px;overflow:hidden">'
      +       '<div style="width:' + pct.toFixed(1) + '%;height:100%;background:' + barColor + '"></div>'
      +     '</div>'
      +   '</div>'
      + '</td>'
      + '</tr>';
  }).join('');
}

function reloginFromCreditsModal(){
  const acct = (window.ACCOUNTS || []).find(a => a.uid === CURRENT_CREDIT_DETAIL_UID);
  const realm = acct ? acct.realm : (window.VIEW_REALM || "intl");
  closeCreditsDetail();
  openLoginModal(realm);
}

function closeCreditsDetail(){
  const m = document.getElementById("creditsDetailModal");
  if(m) m.classList.remove("show");
  CURRENT_CREDIT_DETAIL_UID = null;
}

function openDesktopScan(){
  const m = document.getElementById('desktopScanModal');
  const body = document.getElementById('desktopScanBody');
  if(body) body.innerHTML = '<p class="hint">正在检测本机桌面客户端账号…</p>';
  if(m) m.classList.add('show');
}

function closeDesktopScan(){
  const m = document.getElementById('desktopScanModal');
  if(m) m.classList.remove('show');
}

async function refreshDesktopScan(btn){
  if(btn){ btn.disabled = true; btn.textContent = '扫描中...'; }
  const body = document.getElementById('desktopScanBody');
  if(body) body.innerHTML = '<p class="hint">正在检测本机桌面客户端账号…</p>';
  try{
    const r = await postJSON('/accounts/import/desktop', {});
    renderDesktopScan(r.detected || [], r.atrest || null);
  }catch(e){
    if(body) body.innerHTML = '<p class="hint" style="color:var(--warn)">扫描失败: ' + esc(e.message) + '</p>';
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '重新扫描'; }
  }
}

/* at-rest 密钥：桌面端把 token 加密存了，得先从客户端进程内存里把静态密钥
   找回来才能解密导入。密钥只留在网关进程内存里，不落盘、不写日志。 */
async function recoverAtrestKey(btn){
  const idle = btn.textContent;
  btn.disabled = true;
  btn.textContent = '正在扫描 WorkBuddy.exe 内存…';
  try{
    const r = await postJSON('/accounts/import/desktop', {recoverKey: true});
    if(!r.ok){ throw new Error(r.msg || '回收失败'); }
    toast('密钥已回收，正在重新扫描');
    await refreshDesktopScan();
  }catch(e){
    toast('回收失败: ' + e.message, 'err');
    btn.disabled = false;
    btn.textContent = idle;
    const tip = document.getElementById('atrestTip');
    if(tip){
      tip.innerHTML = '回收失败：' + esc(e.message)
        + '<br><span style="color:var(--dim)">请确认 WorkBuddy 桌面客户端正在运行并已登录；'
        + '权限不足时可以管理员身份运行网关再试一次。</span>';
    }
  }
}

/* 手工导入解码密钥：macOS / Linux 上回收不了客户端进程内存（huntSupported
   为 false），用户可以把保护密钥贴进来。后端会用 keyblob 自检，贴错直接报错。 */
async function adoptAtrestKey(btn){
  const input = document.getElementById('adoptKeyInput');
  const value = (input && input.value || '').trim();
  if(!value){ toast('请先粘贴密钥', 'err'); return; }
  const idle = btn.textContent;
  btn.disabled = true;
  btn.textContent = '校验中…';
  try{
    const r = await postJSON('/accounts/import/desktop', {keyText: value});
    if(!r.ok){ throw new Error(r.msg || '导入失败'); }
    if(input) input.value = '';
    toast('密钥已导入，正在重新扫描');
    await refreshDesktopScan();
  }catch(e){
    toast('导入失败: ' + e.message, 'err');
    btn.disabled = false;
    btn.textContent = idle;
    const tip = document.getElementById('atrestTip');
    if(tip){
      tip.innerHTML = '导入失败：' + esc(e.message)
        + '<br><span style="color:var(--dim)">密钥必须与桌面客户端 keyblob 里的 '
        + 'protectorKeyId 对得上；贴错或客户端已换钥都会走到这里。</span>';
    }
  }
}

function renderAtrestBar(atrest, list){
  if(!atrest) return '';
  if(atrest.keyCached){
    // 手工导入的密钥会随客户端换钥失效，所以把来路也写出来，便于用户对照。
    const how = atrest.keySource === 'manual' ? '手动导入' : '进程内存回收';
    return '<div class="hint" style="margin:0 0 12px;color:var(--accent2)">解码密钥已就绪（keyId '
      + esc(atrest.keyId || '-') + '，' + how + '），加密凭据可直接导入。</div>';
  }
  if(!list.some(d => d.needsKey)) return '';
  let html = '<div style="background:var(--panel2);border:1px solid var(--line);border-radius:10px;'
    + 'padding:12px 14px;margin-bottom:14px;font-size:13px">'
    + '<b>检测到加密凭据</b><div class="hint" style="margin:6px 0 8px" id="atrestTip">';
  if(atrest.huntSupported){
    html += '桌面客户端把 token 加密存储了，需要从正在运行的客户端进程内存里回收静态密钥'
      + '（只读，密钥只留在网关内存里）。通常几秒钟，内存大时要十几秒。'
      + '<br>回收不到时，也可以在下面手动粘贴密钥。';
  }else{
    html += esc(atrest.huntHint || '当前系统不支持从进程内存回收密钥。')
      + '<br>可以在下面手动粘贴解码密钥，或改用「+ 添加账号 (OAuth)」走浏览器登录。';
  }
  html += '</div>';
  if(atrest.huntSupported){
    html += '<button class="primary mini" onclick="recoverAtrestKey(this)">回收密钥</button>';
  }
  html += '<div style="display:flex;gap:8px;align-items:center;margin-top:10px">'
    + '<input id="adoptKeyInput" class="slot-input" type="password" autocomplete="off"'
    + ' spellcheck="false" placeholder="粘贴解码密钥：64 位 hex，或 44 字符 base64"'
    + ' style="flex:1;max-width:460px">'
    + '<button class="mini" onclick="adoptAtrestKey(this)">导入密钥</button>'
    + '</div>'
    + '<div class="hint" style="margin-top:6px">手工导入的密钥只留在网关内存里，'
    + '不落盘、不写日志；导入时会先用 keyblob 校验，贴错会直接报错。</div>';
  return html + '</div>';
}

function renderDesktopScan(list, atrest){
  const body = document.getElementById('desktopScanBody');
  if(!body) return;
  const valid = list.filter(d => d.valid);
  const bad = list.filter(d => !d.valid);
  const needKey = bad.filter(d => d.needsKey);
  const broken = bad.filter(d => !d.needsKey);
  // 回收只在 Windows 上有；其他平台这一列改成「导入」（手工粘贴）。
  const keyAction = (atrest && atrest.huntSupported) ? '需要先回收密钥' : '需要先导入密钥';
  // Use every account across both realms: the visible list is filtered by the
  // current view, so an earlier import could otherwise look "not imported".
  const already = window.SCAN_POOL && window.SCAN_POOL.size
    ? window.SCAN_POOL
    : new Set((window.ACCOUNTS || []).map(a => a.uid));

  const section = (title, items, cls) => {
    let html = '<div style="margin:14px 0 6px;font-size:12px;font-weight:600" class="' + cls + '">'
      + title + ' <span style="color:var(--dim);font-weight:400">(' + items.length + ')</span></div>';
    if(!items.length){
      html += '<div class="hint" style="margin:4px 0 10px">未检测到该版本账号</div>';
      return html;
    }
    html += '<table><thead><tr><th>账号</th><th>域名</th><th>有效期</th><th></th></tr></thead><tbody>';
    items.forEach(d => {
      const dup = already.has(d.uid);
      // NOTE: never interpolate the path into an inline onclick - JSON.stringify
      // emits double quotes, which would terminate the HTML attribute and make
      // the button silently do nothing. Use a data attribute + delegation.
      const act = dup
        ? '<span class="badge off">已导入</span>'
        : '<button class="primary mini btn-import-desktop"'
          + ' data-path="' + esc(d.path) + '"'
          + ' data-realm="' + esc(d.realm) + '">导入</button>';
      html += '<tr>'
        + '<td><b>' + esc(d.nickname || (d.uid||'').slice(0,8)) + '</b>'
        + '<div class="mono" style="font-size:11px;color:var(--dim)">' + esc((d.uid||'').slice(0,8)) + ' · ' + esc(d.file) + '</div></td>'
        + '<td class="mono" style="font-size:11px">' + esc(d.domain || '-') + '</td>'
        + '<td>' + esc(d.expiresIn || '未知') + '</td>'
        + '<td style="text-align:right">' + act + '</td>'
        + '</tr>';
    });
    html += '</tbody></table>';
    return html;
  };

  let html = renderAtrestBar(atrest, list);
  if(!list.length && !html){
    body.innerHTML = '<p class="hint">未在本机检测到桌面客户端登录凭证。<br>'
      + '请确认已安装并登录 WorkBuddy 客户端后点「重新扫描」。</p>';
    return;
  }
  if(list.length){
    html += section('国际版 (Global) · www.workbuddy.ai',
                    valid.filter(d => d.realm !== 'cn'), '');
    html += section('国内版 (China) · copilot.tencent.com',
                    valid.filter(d => d.realm === 'cn'), '');
  }

  if(needKey.length){
    html += '<div style="margin:14px 0 6px;font-size:12px;font-weight:600;color:var(--warn)">'
      + '待解码的凭证（加密存储）</div>';
    html += '<table><tbody>';
    needKey.forEach(d => {
      html += '<tr><td class="mono" style="font-size:11px">' + esc(d.file) + '</td>'
        + '<td style="color:var(--dim);font-size:12px;text-align:right">' + esc(keyAction) + '</td></tr>';
    });
    html += '</tbody></table>';
  }
  if(broken.length){
    html += '<div style="margin:14px 0 6px;font-size:12px;font-weight:600;color:var(--warn)">无法读取的凭证</div>';
    html += '<table><tbody>';
    broken.forEach(d => {
      html += '<tr><td class="mono" style="font-size:11px">' + esc(d.file) + '</td>'
        + '<td style="color:var(--warn);font-size:12px;text-align:right">' + esc(d.error || '未知原因') + '</td></tr>';
    });
    html += '</tbody></table>';
  }
  if(!html){
    html = '<p class="hint">未在本机检测到桌面客户端登录凭证。<br>'
      + '请确认已安装并登录 WorkBuddy 客户端后点「重新扫描」。</p>';
  }
  body.innerHTML = html;
  // Wire the import buttons through event delegation (see renderDesktopScan).
  body.querySelectorAll('.btn-import-desktop').forEach(btn => {
    btn.addEventListener('click', () => {
      doImportDesktop(btn, btn.getAttribute('data-path'), btn.getAttribute('data-realm'));
    });
  });
}

async function doImportDesktop(btn, path, realm){
  btn.disabled = true;
  btn.textContent = '导入中...';
    try{
    const r = await postJSON('/accounts/import/desktop', {path: path, realm: realm});
    const a = (r.imported || [])[0] || {};
    toast('已导入 ' + (a.nickname || (a.uid||'').slice(0,8)) + ' 到 ' + (a.realm === 'cn' ? '国内版' : '国际版'));
    if(a.uid && window.SCAN_POOL) window.SCAN_POOL.add(a.uid);
    await loadAccounts();
    try {
      const s = await postJSON('/accounts/import/desktop', {});
      if(s.pool_uids) window.SCAN_POOL = new Set(s.pool_uids);
      renderDesktopScan(s.detected || [], s.atrest || null);
    } catch(e2) { /* keep the refreshed toasts; list will refresh on next scan */ }
    // The scan list is filtered by the current view; tell the user where the
    // account actually landed so this never looks like a no-op.
    if(a.realm && a.realm !== window.VIEW_REALM){
      toast('该账号属于' + (a.realm === 'cn' ? '国内版' : '国际版')
            + '列表，点击上方选项卡即可查看', 'err');
    }
    if(a.uid && a.realm === 'cn' && taskActive(a)){
      await offerCnTasksAfterImport([a.uid]);
    }
  }catch(e){
    toast('导入失败: ' + e.message, 'err');
    btn.disabled = false;
    btn.textContent = '导入';
  }
}

/* 概览附加图只读当前已加载的数据，不新增请求，也不把当前页分布冒充历史趋势。 */
let CONSOLE_INSIGHT_ROWS = [];
