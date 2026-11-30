function authHeaders(base){
  const h = Object.assign({}, base || {});
  const key = usableKey(API_KEY);
  if(key) h['Authorization'] = 'Bearer ' + key;
  if(PANEL_TOKEN) h['X-Panel-Token'] = PANEL_TOKEN;
  return h;
}

// 同一 URL 的在飞请求只保留一份（单飞）。5 秒轮询、手动切页/切窗口、可见性回调
// 叠在一起时，同一个 URL 会同时发出好几份完全相同的请求：冷窗口的 /usage 扫描
// 要十几秒，这几份就全在服务端重跑一遍聚合，还占着浏览器的连接池，把后面的
// /accounts、/scheduler 一起堵住——"切窗口后面板像死了"有一半是这里自己放大的。
// 登记表按 URL 键控，后来者直接等第一份的结果；请求落定（无论成败）就摘掉登记项，
// 下一次轮询照常发新请求，所以不会把"每次都要新数据"的语义变成缓存。
const GETJSON_INFLIGHT = new Map();
// 挂死保护：网络层僵住时 fetch 可能永远不落定，登记项会一直占着这个 URL，之后
// 每一轮轮询都陪它一起等。超过这个时长就把登记项视为已死，放行新请求。
const GETJSON_STALE_MS = 60000;
// ---- 顶栏：运行日志窗口 + 关闭服务 ------------------------------------
// 「眼睛」按钮在新窗口打开运行日志页：服务端不 spawn 任何进程，Windows /
// macOS / 容器走同一条路（#427）。关闭服务不能凭一次 postJSON 的成败就宣布
// 成功——容器或守护进程可能把进程重新拉起，所以要用 /health 复核（#426）。
let GATEWAY_DOWN = false;

function toggleConsoleWindow(){
  let win = null;
  try{ win = window.open('/dashboard?tab=logs', 'wb-logs', 'width=1000,height=640'); }catch(e){}
  if(!win){ toast('浏览器拦截了新窗口，请允许弹窗后重试', 'bad'); return; }
  try{ win.focus(); }catch(e){}
  toast('已在新窗口打开运行日志', 'ok');
}

async function shutdownGateway(opts){
  if(!confirm('确定关闭网关服务？进程会退出，需要重新运行启动脚本才能再次使用。')) return;
  const pollMs = (opts && opts.pollMs) || 600;
  const tries = (opts && opts.tries) || 10;
  let sent = false;
  try{ await postJSON('/shutdown', {}); sent = true; }
  catch(e){
    if(String(e.message) === 'unauthorized'){
      toast('面板会话已失效，请重新登录后再关闭服务', 'bad');
      return;
    }
    // 进程退出会掐断连接（Failed to fetch / 空响应），真正死没死看 /health。
  }
  for(let i = 0; i < tries; i++){
    await new Promise(function(resolve){ setTimeout(resolve, pollMs); });
    let alive = false;
    try{
      const res = await fetch('/health', {cache: 'no-store'});
      alive = !!res.ok;
    }catch(e){ alive = false; }
    if(!alive) break;
    if(i === tries - 1){
      toast(sent
        ? '停止请求已发送，但服务仍在运行：可能由容器或守护进程自动拉起'
        : '关闭请求失败：服务仍在运行', sent ? 'warn' : 'bad');
      return;
    }
  }
  GATEWAY_DOWN = true;
  toast('网关服务已关闭，需重新运行启动脚本才能恢复', 'warn');
  const dot = document.getElementById('nextStatusDot');
  if(dot) dot.classList.add('err');
  const t = document.getElementById('btnConsoleToggle');
  if(t) t.disabled = true;
  const s = document.getElementById('btnGatewayShutdown');
  if(s) s.disabled = true;
}
async function getJSON(url, opts){
  // 服务已关闭：所有轮询静默挂起，不再发请求（见 shutdownGateway）。
  const signal = opts?.signal;
  if(GATEWAY_DOWN){
    if(signal) throw new Error('服务已关闭');
    return new Promise(function(){});
  }
  // cache 模式分两档，按"响应体在服务端是否有一份 TTL 缓存"来选：
  //
  //  - 默认 no-store：不落盘、每次整份重取。登录轮询（/accounts/login/poll）、
  //    密钥类读取（/settings/reveal）以及任何"写完之后立刻回读"都必须走这档。
  //  - opts.revalidate（见 POLL_READ）：允许浏览器存一份、每次使用前回源校验。
  //    用量那几个读接口在服务端带 _STATS_TTL 缓存，同一份缓存期间响应体逐字节
  //    不变，服务端会发 ETag + Cache-Control: no-cache。no-cache 的语义正是
  //    "可以存、每次使用前必须回源校验"，于是浏览器自动带上 If-None-Match：
  //    数字没变就只回一个 304（无 body），省下 10~100KB 的重复传输。
  //    这里绝不能写 no-store——那会让浏览器连副本都不存，条件请求无从谈起，
  //    服务端的 ETag 也就永远用不上。
  const cache = (opts && opts.revalidate) ? 'no-cache' : 'no-store';
  // 键里带上 cache 档位：同一 URL 若一处走可校验、一处走 no-store，两者语义不同
  // （前者允许浏览器回 304 复用副本），合并会让其中一方悄悄拿到不该拿的副本。
  const run = async () => {
    const r = await fetch(url, {cache, headers: authHeaders(), signal});
    signal?.throwIfAborted();
    if(r.status === 401 || r.status === 403){ panelSessionLost(); throw new Error('unauthorized'); }
    if(!r.ok) throw new Error(r.status);
    return r.json();
  };
  // 由页面取消的请求独立执行，避免取消时连带中止其他页面的同地址读取。
  if(signal) return run();
  const key = cache + ' ' + url;
  const hit = GETJSON_INFLIGHT.get(key);
  if(hit && (Date.now() - hit.at) < GETJSON_STALE_MS) return hit.p;
  // 落定即摘除；只摘自己那一份，别误删后来顶替的登记项（上面超时换新时会顶替）。
  const entry = {p: null, at: Date.now()};
  entry.p = run().finally(() => { if(GETJSON_INFLIGHT.get(key) === entry) GETJSON_INFLIGHT.delete(key); });
  GETJSON_INFLIGHT.set(key, entry);
  return entry.p;
}
// 轮询读取的 fetch 选项：这些接口的响应体由服务端的 TTL 缓存决定，同一份缓存
// 期间不变，所以可以让浏览器存一份、每次回源校验（服务端 ETag 命中即 304）。
// 只有真的会被轮询、且服务端确实发 ETag 的只读接口才用它；其余读取保持默认的
// no-store，免得"顺手加上"之后把必须每次都新的响应也变成可缓存校验的。
const POLL_READ = {revalidate: true};
async function postJSON(url, body){
  if(GATEWAY_DOWN) throw new Error('服务已关闭');
  const r = await fetch(url, {method:'POST', headers: authHeaders({'Content-Type':'application/json'}),
                              body: JSON.stringify(body || {})});
  const t = await r.text();
  let parsed = {};
  try { parsed = t ? JSON.parse(t) : {}; } catch(e) { parsed = {raw: t}; }
  if(r.status === 401 || r.status === 403){ panelSessionLost(); throw new Error('unauthorized'); }
  if(!r.ok) throw new Error((parsed.error && parsed.error.message) || r.status);
  return parsed;
}
function toast(msg, kind){
  console.log('[wb]', msg);
  // An expired session already raised the gate; a toast per failing poll
  // would repeat the same line every few seconds until the user logs in.
  if(String(msg).indexOf('unauthorized') !== -1) return;
  let box = document.getElementById('toastBox');
  if(!box){
    box = document.createElement('div');
    box.id = 'toastBox';
    box.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:9999;'
      + 'display:flex;flex-direction:column;gap:10px;align-items:flex-end;pointer-events:none';
    document.body.appendChild(box);
  }
  const item = document.createElement('div');
  const isBad = (kind === 'bad' || kind === 'err' || kind === 'error');
  const isWarn = (kind === 'warn' || kind === 'warning');
  const isOk = (kind === 'ok' || kind === 'success');
  const borderColor = isBad ? 'var(--bad)' : (isWarn ? 'var(--warn)' : (isOk ? 'var(--accent2)' : 'var(--accent)'));
  const textColor = isBad ? 'var(--bad)' : (isWarn ? 'var(--warn)' : (isOk ? 'var(--accent2)' : 'var(--fg)'));
  const icon = '';
  const bg = isBad ? 'rgba(254,242,242,.98)' : (isWarn ? 'rgba(255,251,235,.98)' : 'var(--panel)');

  item.textContent = icon + msg;
  item.style.cssText = 'background:' + bg + ';border:1px solid var(--line);'
    + 'border-left:4px solid ' + borderColor + ';'
    + 'border-radius:8px;padding:10px 16px;font-size:13px;font-weight:500;color:' + textColor + ';'
    + 'box-shadow:0 10px 25px -5px rgba(0,0,0,.15),0 8px 10px -6px rgba(0,0,0,.1);'
    + 'max-width:380px;word-break:break-all;pointer-events:auto;transition:all .2s ease;';
  box.appendChild(item);
  setTimeout(() => {
    item.style.opacity = '0';
    item.style.transform = 'translateY(6px)';
    setTimeout(() => item.remove(), 250);
  }, 4200);
}

/* ------------------------------- accounts ------------------------------- */
let USAGE_BY_ACCOUNT = {};

/* The API sends epoch seconds; display the recovery in the browser's local time. */
function fmtCoolAt(epoch){
  const seconds = Number(epoch);
  if(!Number.isFinite(seconds) || seconds <= 0) return '';
  const d = new Date(seconds * 1000);
  if(!Number.isFinite(d.getTime())) return '';
  const two = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate())
    + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
}
// 徽章里放不下完整时间，折算成剩余量：45s / 29m / 2h05m。
function fmtLeft(seconds){
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if(s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if(m < 60) return m + 'm';
  return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') + 'm';
}
// 模型冷却 / 达日限额的胶囊：从账号列里拆出来，单独占一整行（colspan 跨满表头
// 列数），文本完整可见、不再被 180px 的账号列切掉。
//
// 胶囊的悬停提示只补「可见文本没说的部分」——原因与影响范围。模型名、撞线 /
// 恢复时刻、本地时间口径都已经画在胶囊上了，再塞进 title 就是同一句话说两遍
// （第一版就是那样：悬停里一半是重复内容，用户明确要求去掉）。
// 用整句常量而不是拼动态值：title 在 i18n 的 ATTRS 里，整句才能被 DICT 精确
// 命中；一旦拼进模型名与时间戳，整串命不中键，只剩逐片段匹配，容易漏译。
const TIP_COOL_HIT = '上游判定该模型额度用满（code 6004）；仅此模型受限，同账号其他模型照常接单';
const TIP_COOL_PLAIN = '上游临时限流（429），到点自动恢复；仅此模型受限，同账号其他模型照常接单';
const TIP_LIMIT = '该模型今日 token 用量达到「按模型每日 Token 限额」；仅此模型受限，同账号其他模型照常接单';
const COOL_ROW_COLS = 11;   // 与 accounts 表头的列数一致（含最左侧勾选列）
function coolRow(a){
  const list = a && Array.isArray(a.modelCooldowns) ? a.modelCooldowns : [];
  const pills = list.map(c => {
    const at = c && fmtCoolAt(c.expiresAt);
    if(!at) return '';
    // 撞过线（上游 code 6004）的模型带 cappedAt：把撞线时间一并写出来，
    // 两段时间配合就能看出这是窗口配额用满，而不是一次临时限流。
    const hit = c && fmtCoolAt(c.cappedAt);
    return hit
      ? '<span class="cool-pill" title="' + esc(TIP_COOL_HIT) + '">'
        + esc(c.model) + ' · 撞线 ' + hit + ' · 恢复 ' + at + '（时间为本地时间）</span>'
      // 这一支的措辞刻意与 6004 那支错开：用「恢复时刻」而不是「恢复」。因为
      // DICT 里已有一条 ' 恢复': ''（给「剩余用量」的「），额度 X 恢复」用，
      // 那边整词要并进 returns at），胶囊若也用「X 恢复」，英文会被那段规则
      // 先手吃掉，变成「18:04(times are local)」——「back」整个丢了。
      : '<span class="cool-pill" title="' + esc(TIP_COOL_PLAIN) + '">'
        + esc(c.model) + ' · 恢复时刻 ' + at + '（时间为本地时间）</span>';
  }).filter(Boolean);
  if(!pills.length) return '';
  return '<tr class="cool-row"><td colspan="' + COOL_ROW_COLS + '">'
    + '<div class="cool-list">' + pills.join('') + '</div></td></tr>';
}

// 按模型达日限额的清单（与冷却同一行承载）：只影响列出的模型，其他模型照常。
function limitRow(a){
  const limit = Number(a.modelDailyTokenLimit || 0);
  if(limit <= 0 || !a.modelDailyTokens) return '';
  const hit = Object.entries(a.modelDailyTokens)
    .filter(([mid, v]) => Number(v) >= limit);
  if(!hit.length) return '';
  return '<tr class="cool-row"><td colspan="' + COOL_ROW_COLS + '">'
    + '<div class="cool-list">' + hit.map(([mid, v]) =>
        '<span class="cool-pill" title="' + esc(TIP_LIMIT) + '">'
        + esc(mid) + ' · 今日已用 ' + fmt(v)
        + ' / 上限 ' + fmt(limit) + ' token 已达限额（本地 0 点恢复）</span>'
      ).join('') + '</div></td></tr>';
}

// ---- 每日活动（国内签到 / 国际活跃）------------------------------------
// GET /activity/history 是唯一事实来源。账号行上的状态只由「今天已记录的事件」
// 推导：**没有记录不等于失败**，所以缺记录时给的是中性文案而不是红色。账号自带
// 的 lastCheckin / lastDailyChat 只在「今天确实完成过、但这一版还没留下历史行」
// 时补一个中性的「今日已完成」，不据此伪造事件、时间或说明。
//
// 关联键始终是 uid：切区域、刷新账号都只是重画同一份按 uid 建的表，另一个账号的
// 事件不会画到这一行上。
let ACTIVITY_TODAY = {byUid: {}, error: '', loaded: false};
const ACT_FILTER = {range: '7d', uid: '', task: '', result: ''};

const ACTIVITY_TASKS = {checkin: '国内签到', daily_chat: '国际活跃'};
const ACTIVITY_TRIGGERS = {scheduler: '定时', manual: '手动',
                           account_add: '添加账号', account_import: '导入账号'};

function todayStamp(){
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

// 一个账号今天的活动状态。
// 国际版只有一项：今日活跃（daily_chat 流水或 lastDailyChat）。
// 国内版有两项独立活动：
//   1. Buddy 加油站（checkin 流水或 lastCheckin）
//   2. 成长计划签到（连登活跃上报 lastActivityReport）
function activityStatusOf(a){
  const uid = String((a && a.uid) || '');
  const isCn = (a && a.realm) === 'cn';
  if(!isCn){
    const label = '今日活跃';
    const done = a && a.lastDailyChat;
    const event = ACTIVITY_TODAY.byUid[uid];
    if(event){
      return {kind: event.ok ? 'ok' : 'failed', label: label,
              state: event.ok ? '成功' : '失败',
              at: String(event.ts || '').replace('T', ' ').slice(0, 19),
              message: String(event.message || '')};
    }
    if(done && String(done).startsWith(todayStamp())){
      return {kind: 'done', label: label, state: '已完成', at: '', message: ''};
    }
    return {kind: 'none', label: label, state: '无记录', at: '', message: ''};
  }

  // 国内版：加油站
  const event = ACTIVITY_TODAY.byUid[uid];
  const gasDone = a && a.lastCheckin;
  let gas = {kind: 'none', label: '加油站', state: '无本地记录', at: '', message: ''};
  if(event && event.task === 'checkin'){
    gas = {kind: event.ok ? 'ok' : 'failed', label: '加油站',
           state: event.ok ? '已领' : '失败',
           at: String(event.ts || '').replace('T', ' ').slice(0, 19),
           message: String(event.message || '')};
  } else if(gasDone && String(gasDone).startsWith(todayStamp())){
    gas = {kind: 'done', label: '加油站', state: '已领', at: '', message: ''};
  }

  // 国内版：成长计划连登打卡
  const streakDone = a && a.lastActivityReport;
  let streak = {kind: 'none', label: '成长连登', state: '无本地记录', at: '', message: ''};
  if(streakDone && String(streakDone).startsWith(todayStamp())){
    streak = {kind: 'done', label: '成长连登', state: '已打卡', at: String(streakDone), message: '连登活跃已上报'};
  }

  return {isCn: true, gas: gas, streak: streak,
          // 整体是否算已完成（供任务页统计卡片判断）
          kind: (gas.kind === 'ok' || gas.kind === 'done') ? 'done' : 'none'};
}

function activityStatusChip(a){
  const status = activityStatusOf(a);
  const uidAttr = esc(String((a && a.uid) || '').replace(/[^\w.@-]/g, ''));
  const item = (label, activity) => {
    const kind = activity.kind === 'failed' ? 'bad' : (activity.kind === 'none' ? 'off' : 'ok');
    const tip = [label + '：' + activity.state, activity.at, activity.message].filter(Boolean).join(' · ');
    return '<button type="button" class="act-link" title="' + esc(tip) + '"'
      + ' onclick="openActivityHistory(&quot;' + uidAttr + '&quot;)">'
      + '<span class="act-label">' + esc(label) + '</span>'
      + '<span class="badge ' + kind + ' act-state">' + esc(activity.state) + '</span></button>';
  };
  return '<div class="act-stack">' + (status.isCn
    ? item('Buddy 加油站', status.gas) + item('成长计划', status.streak)
    : item(status.label, status)) + '</div>';
}

// 今天的事件，按 uid 建表。rows 是最新在前，所以第一次见到的就是最近一次。
// 读不到历史只是没有状态可显示：绝不能让它把账号区一起带坏。
async function loadActivityToday(){
  try{
    const payload = await getJSON('/activity/history?range=today&limit=200');
    const rows = (payload && Array.isArray(payload.rows)) ? payload.rows : [];
    const byUid = {};
    rows.forEach(row => {
      const uid = String((row && row.uid) || '');
      if(uid && !byUid[uid]) byUid[uid] = row;
    });
    ACTIVITY_TODAY = {byUid: byUid, error: '', loaded: true};
  }catch(e){
    ACTIVITY_TODAY = {byUid: {}, error: (e && e.message) || '读取失败', loaded: true};
  }
}

// 国际版每日活跃的现场面板：时段、下次到点、正在跑的账号与未完成名单。
// 名单与「未活跃打卡一键打卡」同源（pending 由 updateTaskPageCheckinCards 传进来），
// 原因取今天最近一条活跃流水的说明，所以「没跑」和「失败」在界面上分得开。
let DAILY_CHAT_PANEL_CACHE = {at: 0, data: null};
async function fetchDailyChatScheduler(){
  const now = Date.now();
  if(DAILY_CHAT_PANEL_CACHE.data && now - DAILY_CHAT_PANEL_CACHE.at < 10000){
    return DAILY_CHAT_PANEL_CACHE.data;
  }
  try{
    const s = await getJSON('/scheduler');
    const info = (s && s.daily_chat) ? s.daily_chat : null;
    DAILY_CHAT_PANEL_CACHE = {at: now, data: info};
    return info;
  }catch(e){
    return DAILY_CHAT_PANEL_CACHE.data;
  }
}
function fmtDuration(sec){
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if(s < 60) return s + 's';
  const m = Math.floor(s / 60);
  return m + 'm' + String(s % 60).padStart(2, '0') + 's';
}
async function renderDailyChatPanel(pending, intlAccts){
  const slotsEl = document.getElementById('intlDailyChatSlots');
  const liveEl = document.getElementById('intlDailyChatLive');
  const pendingEl = document.getElementById('intlDailyChatPending');
  if(!slotsEl && !liveEl && !pendingEl) return;
  const info = await fetchDailyChatScheduler();
  const total = (intlAccts || []).length;
  const done = total - ((pending || []).length);
  if(slotsEl){
    if(!info || !Array.isArray(info.times) || !info.times.length){
      slotsEl.textContent = '今日时段：未读取到排程（调度器未运行？）';
    }else{
      const label = info.random ? '（每天随机，间隔 12 小时）' : '';
      const next = info.next_slot ? (' · 下次 ' + info.next_slot) : ' · 今日时段已全部触发';
      slotsEl.textContent = '今日时段 ' + info.times.join(' / ') + label + next
        + ' · 完成 ' + done + '/' + total
        + (info.budget_s ? (' · 单账号预算 ' + fmtDuration(info.budget_s)) : ' · 预算不限制');
    }
  }
  if(liveEl){
    const live = (info && Array.isArray(info.live)) ? info.live : [];
    if(!live.length){
      liveEl.textContent = '';
    }else{
      liveEl.innerHTML = live.map(function(item){
        const left = item.remaining_s == null ? '' : (' / 剩余 ' + fmtDuration(item.remaining_s));
        return '<span class="v-warn">运行中 ' + esc(item.uid8 || '') + ' · 已用 '
          + fmtDuration(item.elapsed_s) + left + '</span>';
      }).join('<br>');
    }
  }
  if(pendingEl){
    const list = pending || [];
    if(!list.length){
      pendingEl.innerHTML = '<span class="v-ok">今天全部完成</span>';
      return;
    }
    const rows = list.map(function(a){
      const uid8 = String(a.uid || '').slice(0, 8);
      const nick = a.nickname || '';
      const row = (ACTIVITY_TODAY && ACTIVITY_TODAY.byUid) ? ACTIVITY_TODAY.byUid[a.uid] : null;
      let reason = '未到时段';
      if(row && row.message){
        // 上游错误常常是一整页 HTML（<html><head>…），先剥标签再截断，
        // 否则列表里会出现一条横向顶出面板的尖括号垃圾。
        const text = String(row.message).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
        reason = (row.ok === false ? '失败：' : '') + text;
      }
      return '<div class="pend-row"><span class="dim-text">·</span> <span class="mono">' + esc(uid8) + '</span> '
        + '<span class="pend-name">' + esc(nick) + '</span> '
        + '<span class="pend-reason' + (row && row.ok === false ? ' bad' : '') + '">' + esc(reason.slice(0, 160)) + '</span></div>';
    }).join('');
    pendingEl.innerHTML = '<div class="dim-text">未完成 ' + list.length + '</div>' + rows;
  }
}

// 任务与福利页面的今日打卡/签到卡片状态：与网关与账号页面的今日活跃/今日签到完全同一口径
// 统一通过 activityStatusOf(a) 判定（以今天真实流水为准，回落到本日本地时间前缀）。
function updateTaskPageCheckinCards(){
  const allList = window.ACCOUNTS || [];
  const stateEl = document.getElementById("intlTodayActiveState");
  const intlCard = document.getElementById("cardIntlTodayActive");
  if(stateEl){
    // 卡片（与卡片里的数值）都挂上同一个 title，鼠标落在卡片任何位置都能看到名单。
    const setCardTip = tip => {
      stateEl.title = tip;
      if(intlCard) intlCard.title = tip;
    };
    const intlAccts = allList.filter(a => a.realm === 'intl' && taskActive(a));
    if(!intlAccts.length){
      stateEl.textContent = '无国际账号';
      setCardTip('');
    } else {
      const isDone = a => {
        const s = activityStatusOf(a);
        return s.kind === 'ok' || s.kind === 'done';
      };
      const pending = intlAccts.filter(a => !isDone(a));
      const doneCount = intlAccts.length - pending.length;
      if(doneCount === intlAccts.length){
        stateEl.innerHTML = '<span class="v-ok">今日已打卡 (' + doneCount + '/' + intlAccts.length + ')</span>';
      } else if(doneCount > 0){
        stateEl.innerHTML = '<span class="v-warn">部分已打卡 (' + doneCount + '/' + intlAccts.length + ')</span>';
      } else {
        stateEl.innerHTML = '<span class="v-warn">今日未打卡 (0/' + intlAccts.length + ')</span>';
      }
      // 悬停看未打卡名单：与「未活跃打卡一键打卡」按钮要打的那批同源，看到什么就打什么。
      setCardTip(pending.length ? pendingDailyChatTip(pending) : '国际版账号今天都已打卡');
      renderDailyChatPanel(pending, intlAccts);
    }
  }

  const chkStateEl = document.getElementById("cnTodayCheckinState");
  if(chkStateEl){
    let targetAccts = allList.filter(a => a.realm === 'cn' && taskActive(a));
    if(typeof CURRENT_GROWTH_UID !== 'undefined' && CURRENT_GROWTH_UID && CURRENT_GROWTH_UID !== 'all'){
      targetAccts = targetAccts.filter(a => a.uid === CURRENT_GROWTH_UID);
    }
    if(!targetAccts.length){
      chkStateEl.textContent = '无国内账号';
    } else {
      const isDone = a => {
        const s = activityStatusOf(a);
        return s.kind === 'ok' || s.kind === 'done';
      };
      const doneCount = targetAccts.filter(isDone).length;
      if(doneCount === targetAccts.length){
        chkStateEl.innerHTML = '<span class="v-ok">今日已领 (' + doneCount + '/' + targetAccts.length + ')</span>';
      } else if(doneCount > 0){
        chkStateEl.innerHTML = '<span class="v-warn">部分已领 (' + doneCount + '/' + targetAccts.length + ')</span>';
      } else {
        chkStateEl.innerHTML = '<span class="v-warn">今日未领 (0/' + targetAccts.length + ')</span>';
      }
    }
  }
}


// 面板拼查询串，筛选在服务端做；写错的取值服务端会回 400，这里原样透出。
function activityFilterQuery(){
  const parts = ['range=' + encodeURIComponent(ACT_FILTER.range || '7d'), 'limit=200'];
  if(ACT_FILTER.uid) parts.push('uid=' + encodeURIComponent(ACT_FILTER.uid));
  if(ACT_FILTER.task) parts.push('task=' + encodeURIComponent(ACT_FILTER.task));
  if(ACT_FILTER.result) parts.push('result=' + encodeURIComponent(ACT_FILTER.result));
  return '/activity/history?' + parts.join('&');
}

function renderActivityFilters(){
  const uidSel = document.getElementById('actUid');
  if(uidSel){
    const accounts = Array.isArray(window.ACCOUNTS) ? window.ACCOUNTS : [];
    uidSel.innerHTML = '<option value="">全部账号</option>' + accounts.map(a =>
      '<option value="' + esc(String(a.uid || '')) + '">'
      + esc((a.nickname || a.uid || '') + (a.realm === 'cn' ? ' · 国内版' : ' · 国际版'))
      + '</option>').join('');
  }
  const bind = (id, value) => {
    const el = document.getElementById(id);
    if(el) el.value = value;
  };
  bind('actRange', ACT_FILTER.range);
  bind('actUid', ACT_FILTER.uid);
  bind('actTask', ACT_FILTER.task);
  bind('actResult', ACT_FILTER.result);
}

function activityHistoryRow(row){
  const uid = String((row && row.uid) || '');
  const nick = String((row && row.nickname) || '') || (uid ? uid.slice(0, 8) : '未知账号');
  const task = ACTIVITY_TASKS[row && row.task] || '—';
  const trigger = ACTIVITY_TRIGGERS[row && row.trigger] || '';
  const message = String((row && row.message) || '');
  return '<tr>'
    + '<td class="mono" data-label="时间">'
    +   esc(String((row && row.ts) || '').replace('T', ' ').slice(0, 19)) + '</td>'
    + '<td data-label="账号">' + esc(nick)
    +   (uid ? '<div class="mono" style="color:var(--dim);font-size:11px">' + esc(uid.slice(0, 8)) + '</div>' : '')
    + '</td>'
    + '<td data-label="任务">' + esc(task)
    +   (trigger ? '<div style="color:var(--dim);font-size:11px">' + esc(trigger) + '</div>' : '')
    + '</td>'
    + '<td data-label="结果">'
    +   (row && row.ok ? '<span class="badge ok">成功</span>' : '<span class="badge bad">失败</span>')
    + '</td>'
    // 上游原文可能很长：在 span 上做行内截断（td 自身不吃 max-width），完整
    // 内容留在 title 里，模态框不会被撑宽。.note-clip 与账号页活动表共用分档
    // 上限（中屏 300px），手机上由 640px 断点改折行。
    + '<td data-label="说明" style="text-align:left">'
    +   '<span class="note-clip" style="max-width:420px"'
    +   ' title="' + esc(message) + '">' + esc(message || '—') + '</span></td>'
    + '</tr>';
}

function renderActivityHistory(payload, error){
  const box = document.getElementById('activityHistoryRows');
  const meta = document.getElementById('activityHistoryMeta');
  if(!box) return;
  if(error){
    box.innerHTML = '<tr><td colspan="5" class="empty">活动记录读取失败：'
      + esc(error) + '</td></tr>';
    if(meta) meta.textContent = '';
    return;
  }
  const rows = (payload && Array.isArray(payload.rows)) ? payload.rows : [];
  const total = (payload && payload.total != null) ? payload.total : rows.length;
  if(meta) meta.textContent = rows.length ? ('显示 ' + rows.length + ' / ' + total + ' 条') : '';
  if(!rows.length){
    box.innerHTML = '<tr><td colspan="5" class="empty">这段时间没有活动记录</td></tr>';
    return;
  }
  box.innerHTML = rows.map(activityHistoryRow).join('');
}

function loadActivityHistory(){
  const box = document.getElementById('activityHistoryRows');
  if(box) box.innerHTML = '<tr><td colspan="5" class="empty">正在读取活动记录…</td></tr>';
  return getJSON(activityFilterQuery()).then(payload => {
    renderActivityHistory(payload, '');
  }).catch(e => {
    renderActivityHistory(null, (e && e.message) || '读取失败');
  });
}

function setActivityFilter(name, value){
  if(!Object.prototype.hasOwnProperty.call(ACT_FILTER, name)) return undefined;
  ACT_FILTER[name] = String(value == null ? '' : value);
  return loadActivityHistory();
}

// uid 为空表示「全部账号」；从账号行的状态徽章点进来时带上该账号，等于预筛选。
function openActivityHistory(uid){
  ACT_FILTER.uid = String(uid || '');
  const mask = document.getElementById('activityHistoryModal');
  if(mask) mask.style.display = 'flex';
  renderActivityFilters();
  return loadActivityHistory();
}

function closeActivityHistory(){
  const mask = document.getElementById('activityHistoryModal');
  if(mask) mask.style.display = 'none';
}

// 账号的手动调度权重提示：与 wb_accounts._pick_weighted_first 的行为一一对应。
const WEIGHT_TIP = '权重 >1 的账号优先接单，多个高权重账号按权重比分流量；它们都接不了单时其他账号照常顶上。已开始的会话保持粘性不换号，权重对新会话生效。1 = 不干预，临期积分优先等自动规则照旧。';

// 号池标签：账号在媒体号池时画一枚，点一下移回文本号池。文本号池是默认归属，
// 不占位；移入媒体号池的入口在行尾的「⋯」菜单里。
function poolChip(a, uidAttr){
  if(a.poolScope !== 'media') return '';
  return '<span class="note-chip has" title="号池：文本号池只跑对话，媒体号池只跑图片 / 视频。点一下切换"'
    + ' onclick="toggleAccountPoolScope(&quot;' + uidAttr + '&quot;,false)">媒体号池</span>';
}
function accountRow(a){
  // Inline handlers embed these in an HTML attribute, so they must survive
  // both the attribute and the quoted JS string. uid comes from an upstream
  // JWT; treat it as untrusted and keep it to a safe charset.
  const uidAttr = esc(String(a.uid || '').replace(/[^\w.@-]/g, ''));
  const realmAttr = esc(String(a.realm || 'intl').replace(/[^\w-]/g, ''));
  const nameAttr = esc(String(a.nickname || '').replace(/["'\\<>]/g, ''));
  const usage = USAGE_BY_ACCOUNT[a.uid] || {};
  const isTokenBad = !!(a.tokenExpired || a.expiresIn === 'expired');
  const state = a.accountBanned
              ? '<span class="badge bad st" title="上游已封禁该账号（403 / code 11140），已停止派发与自动任务。官方申诉解封后请在面板手动启用；不会自动恢复。">账号封禁</span>'
              : !a.enabled
              ? (a.tasksEnabled
                 ? '<span class="badge off st" title="不接 API 流量，但仍参与签到 / 任务">已停用 · 任务中</span>'
                 : '<span class="badge off st">已停用</span>')
              : isTokenBad ? '<span class="badge bad st" title="登录凭证已失效（上游返回 401 或已过期），请重新登录">凭证失效</span>'
              : a.reserveBlocked ? '<span class="badge warn st">保留积分</span>'
              : a.dailyLimitBlocked ? '<span class="badge warn st" title="今日已用 ' + fmt(a.dailyTokensToday || 0) + ' / ' + fmt(a.dailyTokenLimit || 0) + ' token，暂停接单（本地 0 点恢复）">日限额</span>'
              : a.creditLimitReached ? '<span class="badge warn st" title="今日已消费 ' + Number(a.dailyCreditsToday || 0).toFixed(2) + ' / ' + (a.dailyCreditLimit || 0) + ' 积分，仅免费模型可用（本地 0 点恢复）">积分限额</span>'
              // 熔断/降权也是"不接单"，但跟上游配额无关：上游连续失败把账号
              // 关进本地保护窗口。少了这两支，账号会被画成绿色「可用」，而池子
              // 其实是空的——生产上就是这么误导排查的。
              : a.breakerFor ? '<span class="badge bad st" title="上游连续失败触发熔断，本窗口内不接单；账号与凭证本身没问题，' + fmtLeft(a.breakerFor) + '后自动恢复">熔断 ' + fmtLeft(a.breakerFor) + '</span>'
              : a.degradeFor ? '<span class="badge warn st" title="连续未知失败进入降权窗口，' + fmtLeft(a.degradeFor) + '后恢复">降权 ' + fmtLeft(a.degradeFor) + '</span>'
              : a.inCooldown ? '<span class="badge warn st"' + (Number(a.softStreak || 0) > 1 ? ' title="连续软限流 ' + Number(a.softStreak) + ' 次，冷却时间按 2 倍递增"' : '') + '>冷却 ' + (a.cooldownFor||0) + 's</span>'
              : a.expiresIn === 'expired' ? '<span class="badge bad st">已过期</span>'
              : '<span class="badge ok st">可用</span>';
  // 桌面是 11 列的紧凑单行：勾选、状态、账号、今日活动、出口、权重、积分、请求、
  // Token、缓存、操作。版本不再单独占一列（一个视图里只有一个版本），会员档位跟在
  // 昵称后面，凭证到期收进账号格的次要信息行。窄屏不显示「状态」列，状态徽章另有
  // 一份副本放在昵称旁边（.acct-mobile-badges，桌面隐藏）。列宽与对齐见
  // #workbenchStyles 的账号表一段。
  // 「到期 358 days」收成「到期：358d」；完整原值（data-tip）保持后端给的原样。
  const expRaw = String(a.expiresIn || '?');
  // 后端用字面量 expired 表示凭证已过期；这里换成词典里的词，EN / 繁體才跟着走。
  const expShort = expRaw === 'expired'
    ? '已过期'
    : expRaw.replace(/\s*days?$/i, 'd').replace(/\s*hours?$/i, 'h');
  const errFull = a.lastErrorDetail || a.lastError || '';
  let err = '';
  // 模型级 429（6004）由 coolRow 画「撞线 / 恢复」；lastError 只是那次的
  // 历史记录，冷却到期后也不能把旧记录再画成账号级错误（#454）。
  if (a.lastError && a.lastError !== 'HTTP 429 (model throttled)') {
    const httpM = String(a.lastError).match(/HTTP\s+(\d{3})/);
    const codeM = String(errFull).match(/"code"\s*:\s*(\d+)/);
    const label = codeM && codeM[1] === '11140'
      ? '账号封禁 · code:11140'
      : httpM
      ? ('HTTP ' + httpM[1] + (codeM ? ' · code:' + codeM[1] : ''))
      : String(a.lastError).slice(0, 60);
    err = '<div class="acct-err" data-tip="' + esc(errFull) + '">'
        + '<span class="err-label">' + esc(label) + '</span>'
        + '<span class="err-info" aria-hidden="true">ⓘ</span></div>';
  }
  const cred = a.credits;
  let expBadge = '';
  if(cred && cred.earliest_expiring && cred.earliest_expiring.days_left !== undefined && cred.earliest_expiring.days_left !== null){
    const d = Number(cred.earliest_expiring.days_left);
    if(d <= 3 && d >= 0){
      const expEnd = String(cred.earliest_expiring.cycle_end_time || '');
      expBadge = '<span class="badge mini bad" title="最近套餐包将于 ' + esc(expEnd.slice(5,10)) + ' 到期 (剩' + d.toFixed(1) + '天)">临期</span>';
    } else if(d <= 7 && d >= 0){
      const expEnd = String(cred.earliest_expiring.cycle_end_time || '');
      expBadge = '<span class="badge mini warn" title="最近套餐包将于 ' + esc(expEnd.slice(5,10)) + ' 到期 (剩' + Math.ceil(d) + '天)">7天内到期</span>';
    }
  }
  // 会员档位（#505）跟在昵称后面：读自上游计费摘要，包名原样显示（国际版 Free、
  // 国内版体验版），与 workbuddy 官方叫法一致。tier 为空 = 还没读过，那是「未知」
  // 而不是免费，所以不画任何胶囊（企业号与被封禁的号也是空）。
  const tier = a.tier && typeof a.tier === 'object' ? a.tier : null;
  const tierPkg = tier && tier.package ? String(tier.package) : '';
  let tierBadge = '';
  if(tierPkg){
    const at = tier.checked_at ? new Date(tier.checked_at * 1000).toLocaleString() : '';
    tierBadge = '<span class="badge mini' + (tier.paid === true ? ' ok' : '') + '"'
      + ' title="会员类型: ' + esc(tierPkg) + (at ? ' · 读取于 ' + esc(at) : '') + '">'
      + esc(tierPkg) + '</span>';
  }
  const credText = cred
    ? ('<div class="credit-stack">'
       + '<div class="credit-main"><b>' + fmt(cred.remain) + '</b>'
       + '<span class="credit-total">/ ' + fmt(cred.size) + '</span></div>'
       + '<div class="credit-meta">' + expBadge
       + '<button type="button" class="acct-link" onclick="openCreditsDetail(&quot;' + uidAttr + '&quot;)" title="点击查看积分与套餐明细">明细</button></div>'
       + '</div>')
    : ('<div class="credit-stack">'
       + '<div class="credit-main"><span class="dim-text">未查询</span></div>'
       + '<div class="credit-meta"><button type="button" class="acct-link" onclick="openCreditsDetail(&quot;' + uidAttr + '&quot;)" title="点击查询积分明细">查询</button></div>'
       + '</div>');
  // 权重下拉：选项给 1-10；历史值超出范围时不让 select 悄悄跳回最近的档位，
  // 补一个选中项把真实值显示出来。
  const weight = Math.max(1, Math.min(100, Number(a.weight || 1) || 1));
  let weightOpts = '';
  for(let i = 1; i <= 10; i++){
    weightOpts += '<option value="' + i + '"' + (weight === i ? ' selected' : '') + '>' + i + '</option>';
  }
  if(weight > 10) weightOpts += '<option value="' + weight + '" selected>' + weight + '</option>';
  // 人工禁用的模型名单（账号级黑名单，与自动冷却无关）
  const deny = (a.disabledModels || []);
  // 冷却 / 达日限额的胶囊紧跟本账号行另起一整行（coolRow / limitRow）：整行才放得下
  // 完整的模型名与时间，colspan 跨满表头列数（COOL_ROW_COLS）。有续行时给账号行打
  // has-alert：两行是同一块内容，中间不该有分割线。
  const alertRows = coolRow(a) + limitRow(a);
  // 次要信息行后面只挂「有值」的标签。没设备注 / 分组 / 禁用模型、任务没开、不在
  // 媒体号池的账号，这一行只有 UID 与到期——不再每行挂四个灰色的「+ 备注」「+ 分组」
  // 占位；这些入口都收进行尾的「⋯」菜单（openAcctMenu）。
  const chips = [
    poolChip(a, uidAttr),
    (!a.apiKey && a.tasksEnabled
      ? '<span class="note-chip has" title="参与签到 / 成长任务 / 连登管家 / 猫猫旅行 / 国际版活跃；与 API 取号无关，点一下切换" onclick="toggleAccountTasks(&quot;' + uidAttr + '&quot;,false)">任务开</span>'
      : ''),
    (a.note
      ? '<span class="note-chip has" title="点击编辑备注" onclick="editAccountNote(&quot;' + uidAttr + '&quot;)">' + esc(a.note) + '</span>'
      : ''),
    (a.group
      ? '<span class="note-chip has" title="点击编辑账号分组" onclick="editAccountGroup(&quot;' + uidAttr + '&quot;)">' + esc(a.group) + '</span>'
      : ''),
    (deny.length
      ? '<span class="note-chip warn" title="' + esc('点击编辑该账号禁用的模型（逗号分隔；留空 = 不限制）') + '" onclick="editAccountDisabledModels(&quot;' + uidAttr + '&quot;)">禁用的模型: ' + esc(deny.join(', ')) + '</span>'
      : ''),
  ].filter(Boolean).join('');
  return '<tr' + (alertRows ? ' class="has-alert"' : '') + '>'
    // 勾选列：固定在最左侧，表头有全选框。批量操作（刷新 / 测试 / 启停 /
    // 挪号池）都以勾选为准，所以这一列始终渲染。
    + '<td class="acct-check">'
    +   '<input type="checkbox" class="acct-sel" data-uid="' + uidAttr + '"'
    +   (ACCOUNT_SELECTED.has(String(a.uid || '')) ? ' checked' : '')
    +   ' onchange="toggleAccountSelection(this)" onclick="event.stopPropagation()"'
    +   ' title="勾选后批量操作只作用于这些账号">'
    + '</td>'
    + '<td class="acct-state" data-label="状态">' + state + '</td>'
    + '<td class="acct-main" data-label="账号">'
    // 第一行：昵称 + 会员档位 + 静态 API Key 标记；窄屏再跟一枚状态徽章。
    +   '<div class="acct-name-row">'
    +     '<span class="acct-name" title="' + esc(a.nickname) + '">' + esc(a.nickname) + '</span>'
    +     tierBadge
    // 静态 API Key 账号：没有登录身份，也没有签到/成长体系，标出来省得当成
    // 普通 OAuth 号去点「重新登录」。悬停给出脱敏后的凭证，方便对上是哪一把。
    +     (a.apiKey
          ? '<span class="badge mini" title="静态 API Key 账号（' + esc(a.credentialMask || 'ck_***') + '）：不参与刷新 / 签到 / 成长任务，额度走企业口径">API Key</span>'
          : '')
    +     '<span class="acct-mobile-badges">' + state + '</span>'
    +   '</div>'
    // 第二行：UID 前几位 · 到期；来源与设备码收进 UID 的悬浮气泡（data-tip），
    // 这一行才放得下后面那些「有值才出现」的标签（媒体号池 / 任务 / 备注 / 分组 /
    // 禁用模型）。
    +   '<div class="acct-sub">'
    +     '<span class="acct-meta">'
    +       '<span data-tip="' + esc('账号 ID：' + String(a.uid || '')
          + (a.machineId ? '\n设备码：' + String(a.machineId) + '（由账号 UID 稳定派生的专属设备码，防多号关联风控）' : '')
          + (a.source ? '\n来源：' + String(a.source) : '')) + '">' + esc(String(a.uid || '').slice(0, 8)) + '…</span>'
    +       ' · <span data-tip="凭证到期：' + esc(expRaw) + '">到期：' + esc(expShort) + '</span>'
    +     '</span>'
    +     chips
    +   '</div>'
    +   err + '</td>'
    + '<td class="acct-activity" data-label="今日活动">' + activityStatusChip(a) + '</td>'
    + '<td class="acct-slot" data-label="出口">' + slotSelectHtml(a) + '</td>'
    // data-sort：这一格是下拉框，文字排不出大小，排序值直接给权重本身。
    + '<td class="acct-weight" data-label="权重" data-sort="' + weight + '">'
    +   '<select class="mini-select" title="' + esc(WEIGHT_TIP) + '" onchange="setAccountWeight(&quot;' + uidAttr + '&quot;, this.value, this)">' + weightOpts + '</select></td>'
    + '<td class="acct-credit" data-label="积分">' + credText + '</td>'
    + '<td class="num" data-label="请求">' + fmt(usage.requests) + '</td>'
    + '<td class="num" data-label="总 token" data-tip="' + fmt(usage.total_tokens) + '">' + fmtCompact(usage.total_tokens) + '</td>'
    + '<td class="num" data-label="缓存" data-tip="' + fmt(usage.cached_tokens) + '">' + fmtCompact(usage.cached_tokens) + '</td>'
    // 行里只留三个按钮：测试、启停（凭证失效时换成「重新登录」）、更多。其余操作
    // 在 openAcctMenu 的菜单里。
    + '<td class="acct-actions" data-label="操作"><div class="acct-actions-col">'
    +   '<button class="sec mini" onclick="testAccount(&quot;' + uidAttr + '&quot;, this)">测试</button>'
    +   (isTokenBad
          ? '<button class="bad mini" onclick="openLoginModal(&quot;' + realmAttr + '&quot;)" title="凭证已失效，点击重新扫码授权并自动更新该账号">重新登录</button>'
          : (a.enabled
             ? '<button class="sec mini" onclick="toggleAccount(&quot;' + uidAttr + '&quot;,false,this)">停用</button>'
             : '<button class="sec mini" onclick="toggleAccount(&quot;' + uidAttr + '&quot;,true,this)">启用</button>'))
    +   '<button class="sec mini acct-more" aria-haspopup="menu" aria-expanded="false" title="更多操作" onclick="openAcctMenu(&quot;' + uidAttr + '&quot;, this)">⋯</button>'
    + '</div></td></tr>'
    + alertRows;
}

/* 账号行「⋯」菜单。低频操作（刷新凭证 / 重新登录、同步昵称、导出、出站身份、任务、
   号池、备注、分组、禁用模型、启停、删除）收进一个小浮层，行里才放得下。菜单项调的
   还是原来那些函数，只是把菜单项自己当 btn 传进去（它们只改 btn 的 disabled 和文案）。
   浮层挂在 body 上、fixed 定位，右缘与按钮对齐，下方放不下就翻到上面；点外面、按 Esc、
   滚动或缩放窗口都会关掉。监听只在菜单打开期间挂着。 */
let ACCT_MENU = null;
function closeAcctMenu(){
  if(!ACCT_MENU) return;
  const m = ACCT_MENU;
  ACCT_MENU = null;
  if(m.btn.setAttribute) m.btn.setAttribute('aria-expanded', 'false');
  if(m.pop.parentNode) m.pop.parentNode.removeChild(m.pop);
  if(document.removeEventListener){
    document.removeEventListener('pointerdown', acctMenuOutside, true);
    document.removeEventListener('keydown', acctMenuKey);
  }
  if(typeof window !== 'undefined' && window.removeEventListener){
    window.removeEventListener('resize', closeAcctMenu);
    window.removeEventListener('scroll', closeAcctMenu, true);
  }
}
// 点菜单外面就关。点的是「⋯」按钮自己时不在这里关：随后的 click 会走到
// openAcctMenu，由它按「已打开就关」处理，按钮才点得第二下。
function acctMenuOutside(e){
  if(!ACCT_MENU) return;
  const t = e.target;
  if(t && ACCT_MENU.pop.contains && ACCT_MENU.pop.contains(t)) return;
  if(t === ACCT_MENU.btn) return;
  closeAcctMenu();
}
function acctMenuKey(e){
  if(e.key !== 'Escape') return;
  const btn = ACCT_MENU.btn;
  closeAcctMenu();
  if(btn.focus) btn.focus();
}
function openAcctMenu(uid, btn){
  if(ACCT_MENU && ACCT_MENU.btn === btn){ closeAcctMenu(); return; }
  closeAcctMenu();
  const uidStr = String(uid || '');
  const a = (window.ACCOUNTS || []).find(x => String(x.uid) === uidStr);
  if(!a || !document.body || !document.createElement) return;
  const uidAttr = esc(uidStr.replace(/[^\w.@-]/g, ''));
  const realmAttr = esc(String(a.realm || 'intl').replace(/[^\w-]/g, ''));
  const nameAttr = esc(String(a.nickname || '').replace(/["'\\<>]/g, ''));
  const isTokenBad = !!(a.tokenExpired || a.expiresIn === 'expired');
  const isKey = !!a.apiKey;
  const deny = a.disabledModels || [];
  const q = v => '&quot;' + v + '&quot;';
  const sep = '<div class="acct-menu-sep" role="separator"></div>';
  const item = (label, act, val, danger) => '<button type="button" role="menuitem"'
    + (danger ? ' class="danger"' : '') + ' onclick="' + act + '">' + label
    + (val ? '<span class="menu-val">' + esc(val) + '</span>' : '') + '</button>';
  // 出站身份：三枚小分段按钮，语义与原来行内那组一致。
  const products = [['workbuddy', 'WB'], ['vscode', 'VSC'], ['cli', 'CLI']];
  const current = a.product || 'workbuddy';
  const idGroup = '<div class="acct-menu-row" role="group" aria-label="出站身份">'
    + '<span class="id-btn-label">出站身份：</span>'
    + '<span class="id-btn-group" title="出站身份：WB = WorkBuddy 独立桌面客户端（默认），VSC = 官方 VSCode 插件，CLI = 官方 CodeBuddy CLI；三者对应不同的出站指纹与配额通道。">'
    + products.map(p => '<button type="button" class="id-btn' + (current === p[0] ? ' active' : '') + '"'
        + ' onclick="setAccountProduct(' + q(uidAttr) + ',' + q(p[0]) + ', this)">' + p[1] + '</button>').join('')
    + '</span></div>';
  const parts = [
    isTokenBad
      ? item('重新登录', 'openLoginModal(' + q(realmAttr) + ')')
      : item('刷新凭证', 'refreshOne(' + q(uidAttr) + ',this)'),
    isKey ? '' : item('同步昵称', 'syncProfile(' + q(uidAttr) + ',this)'),
    item('导出', 'exportOne(' + q(uidAttr) + ')'),
    sep,
    idGroup,
    isKey ? '' : item(a.tasksEnabled ? '任务开' : '任务关', 'toggleAccountTasks(' + q(uidAttr) + ',' + (!a.tasksEnabled) + ')'),
    item(a.poolScope === 'media' ? '移入文本号池' : '移入媒体号池',
         'toggleAccountPoolScope(' + q(uidAttr) + ',' + (a.poolScope === 'media' ? 'false' : 'true') + ')'),
    sep,
    item('备注', 'editAccountNote(' + q(uidAttr) + ')', a.note),
    item('分组', 'editAccountGroup(' + q(uidAttr) + ')', a.group),
    item('禁用模型', 'editAccountDisabledModels(' + q(uidAttr) + ')', deny.join(', ')),
    sep,
    item(a.enabled ? '停用' : '启用', 'toggleAccount(' + q(uidAttr) + ',' + (!a.enabled) + ',this)'),
    item('删除', 'deleteAccount(' + q(uidAttr) + ',' + q(nameAttr) + ',this)', '', true),
  ].filter(Boolean);
  const pop = document.createElement('div');
  pop.className = 'acct-menu-pop';
  pop.id = 'acctMenuPop';
  pop.setAttribute('role', 'menu');
  pop.setAttribute('aria-label', '账号操作');
  pop.innerHTML = '<div class="acct-menu-head">' + esc(a.nickname || uidStr) + '</div>' + parts.join('');
  document.body.appendChild(pop);
  // 菜单项一点就关：捕获阶段先于菜单项自己的 onclick 跑，函数拿到的 btn 是菜单项，
  // 之后它改 disabled / 文案都落在一个已经摘掉的节点上，不会报错。
  if(pop.addEventListener) pop.addEventListener('click', () => closeAcctMenu(), true);
  const r = btn.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  let left = r.right - w;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  let top = r.bottom + 4;
  if(top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 4);
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
  if(btn.setAttribute) btn.setAttribute('aria-expanded', 'true');
  ACCT_MENU = {btn: btn, pop: pop};
  document.addEventListener('pointerdown', acctMenuOutside, true);
  document.addEventListener('keydown', acctMenuKey);
  window.addEventListener('resize', closeAcctMenu);
  window.addEventListener('scroll', closeAcctMenu, true);
}

// 「!」帮助标记的展开/收起：说明文本只写一份（在 .help-detail 里），
// 点击标记才显示，再点一次收起。
function toggleHelpDetail(id, evt){
  if(evt && evt.stopPropagation) evt.stopPropagation();
  const box = document.getElementById(id);
  if(!box) return;
  const willOpen = box.hasAttribute('hidden');
  if(willOpen) box.removeAttribute('hidden'); else box.setAttribute('hidden', '');
  const mark = document.querySelector('.help-mark[onclick*="' + id + '"]');
  if(mark) mark.classList.toggle('open', willOpen);
}

// 悬停气泡（全局单例）。用自定义 DOM 而不是原生 title：原生 tooltip 由浏览器
// 自己绘制，既截不进图、也没法控制样式与换行。元素只要带 data-tip 就生效，
// 事件走委托，动态重渲染出来的节点不必重新绑定。
let _hoverTip = null;
function moveHoverTip(e){
  if(!_hoverTip) return;
  const pad = 14;
  const w = _hoverTip.offsetWidth, h = _hoverTip.offsetHeight;
  let x = e.clientX + pad, y = e.clientY + pad;
  if(x + w > window.innerWidth - 8) x = Math.max(8, e.clientX - w - pad);
  if(y + h > window.innerHeight - 8) y = Math.max(8, e.clientY - h - pad);
  _hoverTip.style.left = x + 'px';
  _hoverTip.style.top = y + 'px';
}
function ensureHoverTip(){
  if(_hoverTip) return _hoverTip;
  const el = document.createElement('div');
  el.id = 'hoverTip';
  el.style.cssText = 'position:fixed;z-index:9999;display:none;max-width:560px;'
    + 'padding:8px 10px;border-radius:8px;background:var(--panel);border:1px solid var(--line);'
    + 'box-shadow:var(--shadow-sm);font-size:12px;line-height:1.55;color:var(--fg);'
    + 'white-space:pre-wrap;word-break:break-word;pointer-events:none';
  document.body.appendChild(el);
  _hoverTip = el;
  document.addEventListener('mouseover', e => {
    const host = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if(!host) return;
    el.textContent = host.getAttribute('data-tip');
    el.style.display = 'block';
    moveHoverTip(e);
  });
  document.addEventListener('mousemove', e => {
    if(el.style.display === 'block') moveHoverTip(e);
  });
  document.addEventListener('mouseout', e => {
    const host = e.target && e.target.closest ? e.target.closest('[data-tip]') : null;
    if(host) el.style.display = 'none';
  });
  return el;
}

// 当前视图的账号：realm 为空的账号两侧都可见，与账号卡片一直以来的口径一致。
// 全页只留这一处 realm 过滤表达式 —— 账号卡片与「当前禁用账号与模型」都走它，
// 两处不会各写一份、然后各自漂移。视图的真源是 window.VIEW_REALM。
function accountsInView(){
  const view = window.VIEW_REALM || "intl";
  return (window.ACCOUNTS || []).filter(a => !a.realm || a.realm === view);
}

// 纯展示筛选：账号池、禁用汇总和批量操作的输入仍使用 accountsInView()。
function accountIsHealthy(a){
  return !!a.enabled && !a.accountBanned && !(a.tokenExpired || a.expiresIn === 'expired')
    && !a.inCooldown && !a.breakerFor && !a.degradeFor
    && !a.reserveBlocked && !a.dailyLimitBlocked && !a.creditLimitReached;
}
const ACCOUNT_FILTERS = {query: '', status: '', group: '', errorCode: ''};
function accountErrorText(a){
  return String((a && (a.lastErrorDetail || a.lastError)) || '');
}
function accountErrorCode(a){
  if(a && a.accountBanned) return '11140';
  const text = accountErrorText(a);
  const bodyCode = text.match(/"code"\s*:\s*"?(\d+)"?/i);
  if(bodyCode) return bodyCode[1];
  const labelCode = text.match(/\bcode\s*[:=]\s*"?(\d+)"?/i);
  if(labelCode) return labelCode[1];
  const httpCode = text.match(/\bHTTP\s+(\d{3})\b/i);
  return httpCode ? httpCode[1] : '';
}
function accountMatchesFilters(a){
  const q = ACCOUNT_FILTERS.query.trim().toLowerCase();
  if(q && ![a.nickname, a.note, a.uid].some(v => String(v || '').toLowerCase().includes(q))) return false;
  if(ACCOUNT_FILTERS.group && String(a.group || '') !== ACCOUNT_FILTERS.group) return false;
  if(ACCOUNT_FILTERS.errorCode && accountErrorCode(a) !== ACCOUNT_FILTERS.errorCode) return false;
  if(ACCOUNT_FILTERS.status === 'disabled') return !a.enabled || !!a.accountBanned;
  const attention = !accountIsHealthy(a);
  if(ACCOUNT_FILTERS.status === 'healthy') return !attention;
  if(ACCOUNT_FILTERS.status === 'attention') return !!attention;
  return true;
}
/* 只清筛选状态与控件，不重画。会话丢失时页面正要被闸门盖住，此时重画既没
   意义也会在还没重新登录时读一遍旧数据。 */
function resetAccountFilters(){
  ACCOUNT_FILTERS.query = '';
  ACCOUNT_FILTERS.status = '';
  ACCOUNT_FILTERS.group = '';
  ACCOUNT_FILTERS.errorCode = '';
  const q = document.getElementById('accountSearchFilter');
  const s = document.getElementById('accountStatusFilter');
  const g = document.getElementById('accountGroupFilter');
  const e = document.getElementById('accountErrorFilter');
  if(q) q.value = '';
  if(s) s.value = '';
  if(g) g.value = '';
  if(e) e.value = '';
}
function clearAccountFilters(){
  resetAccountFilters();
  clearAccountSelection();
  renderAccounts();
}

const ACCOUNT_SELECTED = new Set();

function clearAccountSelection(){
  ACCOUNT_SELECTED.clear();
}

function filteredAccountsForBulk(){
  // Keep this in lockstep with renderAccounts(): current realm, pool scope,
  // and every display filter. Selecting a filtered result must never reach
  // accounts the operator cannot currently see.
  let list = accountsInView();
  if(POOL_FILTER !== 'all'){
    list = list.filter(a => String(a.poolScope || 'text') === POOL_FILTER);
  }
  return list.filter(accountMatchesFilters);
}

function selectFilteredAccounts(btn){
  const list = filteredAccountsForBulk();
  if(!list.length){ toast('当前筛选结果没有账号', 'warn'); return; }
  ACCOUNT_SELECTED.clear();
  list.forEach(a => ACCOUNT_SELECTED.add(String(a.uid || '')));
  renderAccounts();
  toast('已选中筛选结果中的 ' + list.length + ' 个账号', 'ok');
}

function setAccountErrorFilter(code){
  ACCOUNT_FILTERS.errorCode = String(code || '');
  clearAccountSelection();
  if(ACCOUNT_FILTERS.errorCode){
    filteredAccountsForBulk().forEach(a =>
      ACCOUNT_SELECTED.add(String(a.uid || '')));
  }
  renderAccounts();
  if(ACCOUNT_FILTERS.errorCode){
    toast('错误码 ' + ACCOUNT_FILTERS.errorCode + ' 已勾选 '
          + ACCOUNT_SELECTED.size + ' 个账号',
          ACCOUNT_SELECTED.size ? 'ok' : 'warn');
  }
}

function toggleAccountSelection(box){
  const uid = box && box.dataset ? String(box.dataset.uid || '') : '';
  if(!uid) return;
  if(box.checked) ACCOUNT_SELECTED.add(uid);
  else ACCOUNT_SELECTED.delete(uid);
  const row = box.closest ? box.closest('tr') : null;
  const name = row && row.querySelector ? row.querySelector('.acct-name') : null;
  toast((box.checked ? '已勾选 ' : '已取消 ') + (name ? name.textContent : uid.slice(0, 8)),
        box.checked ? 'ok' : 'warn');
  updateBatchPoolBar();
}

function selectedAccountsForBulk(){
  const visible = new Set(accountsInView().map(a => String(a.uid || '')));
  return (window.ACCOUNTS || []).filter(a =>
    visible.has(String(a.uid || '')) && ACCOUNT_SELECTED.has(String(a.uid || '')));
}

// 删除与启用 / 停用 / 导出同一套作用域：有勾选就是勾选的号，没有勾选就是
// 当前筛选结果。没有勾选时删的是「整屏筛选结果」，所以确认框里把范围写清楚，
// 并把数量与预览列出来。
async function deleteAccounts(btn){
  const scope = acctScopeUids();
  const picked = new Set(scope.uids);
  const targets = (window.ACCOUNTS || []).filter(a => picked.has(String(a.uid || '')));
  if(!targets.length){ toast('当前没有可删除的账号', 'warn'); return; }
  const preview = targets.slice(0, 8)
    .map(a => (a.nickname || String(a.uid || '').slice(0, 8)))
    .join('、');
  const more = targets.length > 8 ? ' 等' : '';
  const scopeText = scope.selected
    ? '已勾选的 ' + targets.length + ' 个账号'
    : '当前筛选结果的全部 ' + targets.length + ' 个账号';
  if(!confirm('确定删除' + scopeText + '？\n\n'
      + preview + more + '\n\n此操作不可撤销。')) return;
  if(btn) btn.disabled = true;
  const failures = [];
  let deleted = 0;
  try{
    for(const a of targets){
      try{
        const r = await postJSON('/accounts/delete', {uid: a.uid});
        if(r && r.deleted) deleted += 1;
        else failures.push(a.nickname || String(a.uid || '').slice(0, 8));
      }catch(e){
        failures.push((a.nickname || String(a.uid || '').slice(0, 8))
          + '：' + (e && e.message ? e.message : String(e)));
      }
    }
    targets.forEach(a => ACCOUNT_SELECTED.delete(String(a.uid || '')));
    if(typeof CURRENT_GROWTH_UID !== 'undefined'
        && targets.some(a => a.uid === CURRENT_GROWTH_UID)){
      CURRENT_GROWTH_UID = 'all';
    }
    await loadAccounts();
    if(typeof loadGrowthTasks === 'function'){
      await loadGrowthTasks();
    }
    if(failures.length){
      toast('已删除 ' + deleted + ' 个，失败 ' + failures.length + ' 个：'
        + failures.slice(0, 5).join('；'), 'warn');
    }else{
      toast('已删除 ' + deleted + ' 个账号', 'ok');
    }
  }finally{
    if(btn){
      btn.disabled = false;
      renderAccounts();
    }
  }
}

// 当前禁用总览：把散落在账号卡片上的停用/限流状态汇总成一张表。
// 四类来源：①面板手动停用 ②上游账号封禁 ③上游模型级冷却 ④本地日限额/积分护栏。
// 全部读 window.ACCOUNTS，不额外发请求；数据与账号卡片同源，不会互相矛盾。
// 只描述当前视图（accountsInView）：计数、分组与空状态都从这同一份过滤后的数据
// 算出来，否则切到国内版时会看到国际版的停用状态（issue #31）。
