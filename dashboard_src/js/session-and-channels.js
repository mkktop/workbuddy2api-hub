let loginState = null, loginTimer = null;

function openLogin(){
  const m = document.getElementById("loginModal");
  if(m) m.classList.add("show");
}

function closeLogin(){
  const m = document.getElementById("loginModal");
  if(m) m.classList.remove("show");
  if(loginTimer){ clearInterval(loginTimer); loginTimer = null; }
  if(loginState){ postJSON("/accounts/login/cancel", {state: loginState}).catch(()=>{}); loginState = null; }
}

// 登录出口代理下拉：没有启用的代理槽时整块隐藏，登录与以前一样直连。
// 默认选「直连」；「自动」(value=auto) 由后端随机挑一个没绑定、没被其他登录占着的槽。
async function loadLoginProxyOptions(){
  const sel = document.getElementById("loginProxySlot");
  const box = document.getElementById("loginProxyBox");
  if(!sel) return;
  const keep = sel.value || "";
  try{
    const r = await getJSON("/proxy/slots");
    const slots = ((r && r.slots) || []).filter(s => s.enabled !== false);
    const opts = ['<option value="">直连（不走代理槽）</option>'];
    if(slots.length) opts.push('<option value="auto">自动（随机挑选未使用的代理槽）</option>');
    for(const s of slots){
      const label = (s.label || s.name || s.id) + (s.ip ? " · " + s.ip : "") + (s.bound ? " · 已绑定 " + s.bound + " 个账号" : "");
      opts.push('<option value="' + esc(s.id) + '">' + esc(label) + '</option>');
    }
    sel.innerHTML = opts.join("");
    if(keep === "auto" && slots.length) sel.value = "auto";
    else if(keep && slots.some(x => x.id === keep)) sel.value = keep;
    if(box) box.style.display = slots.length ? "" : "none";
  }catch(e){
    console.warn("loadLoginProxyOptions failed", e);
  }
}

async function openLoginModal(targetRealm){
  openLogin();
  // 先刷新下拉再发起登录：上次选的槽若已删除/停用，这里会回落到「直连」。
  await loadLoginProxyOptions();
  const realm = targetRealm || window.VIEW_REALM || "intl";
  const isCn = (realm === "cn");
  const rCn = document.getElementById("radioCn");
  const rIntl = document.getElementById("radioIntl");
  if(rCn) rCn.checked = isCn;
  if(rIntl) rIntl.checked = !isCn;
  triggerLoginForSelectedRealm();
}

function switchLoginRealm(realm){
  triggerLoginForSelectedRealm();
}

function restartLogin(){
  triggerLoginForSelectedRealm();
}

async function triggerLoginForSelectedRealm(){
  const checkedRadio = document.querySelector('input[name="loginRealm"]:checked');
  const realm = checkedRadio ? checkedRadio.value : (window.VIEW_REALM || "intl");
  const isCn = (realm === "cn");

  if(loginTimer){ clearInterval(loginTimer); loginTimer = null; }
  if(loginState){ postJSON("/accounts/login/cancel", {state: loginState}).catch(()=>{}); loginState = null; }

  const linkBox = document.getElementById("loginLinkBox");
  const statusBox = document.getElementById("loginStatus");
  if(linkBox) linkBox.innerHTML = "";
  if(statusBox) statusBox.textContent = "";

  const s1 = document.getElementById("step1");
  const s2 = document.getElementById("step2");
  const s3 = document.getElementById("step3");
  if(s1) s1.className = "step active";
  if(s2) s2.className = "step";
  if(s3) s3.className = "step";

  const s1Text = document.getElementById("step1Text");
  if(s1Text) s1Text.textContent = isCn ? "正在向 copilot.tencent.com (国内版) 申请授权..." : "正在向 www.workbuddy.ai (国际版) 申请授权...";

  try{
    const proxySel = document.getElementById("loginProxySlot");
    const proxySlot = proxySel ? proxySel.value : "";
    const r = await postJSON("/accounts/login/start", {platform: "CLI", realm: realm, proxySlot: proxySlot});
    loginState = r.state;
    const ph = document.getElementById("loginProxyHint");
    // r.proxy 只有 host:port（后端已去掉用户名密码）。
    if(ph) ph.textContent = r.proxy ? ("本次登录出口：" + (r.proxySlot ? r.proxySlot + " · " : "") + r.proxy)
      : (proxySlot === "auto" ? "没有空闲的代理槽，本次登录直连" : "本次登录直连");
    if(s1) s1.className = "step done";
    if(s2) s2.className = "step active";
    if(linkBox) linkBox.innerHTML =
      '<a class="login-link" id="loginLink" href="' + esc(r.authUrl) + '" target="_blank" rel="noopener">' + esc(r.authUrl) + '</a>'
      + '<button class="sec mini" onclick="copyLoginLink()">复制登录链接</button>'
      + '<div class="hint">点击上方链接在浏览器里完成登录授权。登录完成后本窗口会自动检测并完成入池。</div>';
    pollLogin();
    loginTimer = setInterval(pollLogin, 2500);
  }catch(e){
    if(statusBox) statusBox.textContent = "发起失败: " + e.message;
    if(s1) s1.className = "step";
  }
}

async function copyLoginLink(){
  const link = document.getElementById("loginLink");
  if(!link) return;
  try{
    await writeClipboard(link.getAttribute("href"));
    toast('已复制到剪贴板', 'ok');
  }catch(e){
    toast('复制失败: ' + e.message, 'bad');
  }
}

async function pollLogin(){
  if(!loginState) return;
  try{
    const r = await getJSON("/accounts/login/poll?state=" + encodeURIComponent(loginState));
    const s3 = document.getElementById("step3");
    const statusBox = document.getElementById("loginStatus");
    if(s3) s3.className = "step active";
    if(statusBox) statusBox.textContent = r.message || r.status;
    if(r.status === "ok"){
      if(s3) s3.className = "step done";
      if(statusBox) statusBox.textContent = "登录成功：" + (r.account && r.account.nickname) + " 已加入账号池";
      if(loginTimer){ clearInterval(loginTimer); loginTimer = null; }
      loginState = null;
      await loadAccounts();
      setTimeout(closeLogin, 1200);
      if(r.account && r.account.uid && r.account.realm === 'cn' && taskActive(r.account)){
        await offerCnTasksAfterImport([r.account.uid]);
      }
    }else if(r.status === "error" || r.status === "expired" || r.status === "unknown"){
      if(loginTimer){ clearInterval(loginTimer); loginTimer = null; }
    }
  }catch(e){}
}


window.ACTIVE_GATEWAY_REALM = "intl";
window.VIEW_REALM = "intl";
window.MODELS_DATA = [];
window.ACCOUNTS = [];
/* 对外名称表（模型 ID → 对外名称），来自 /settings 的 model_aliases。
   面板的「对外名称」列直接编辑它：写回走 /settings/save。 */
window.MODEL_ALIASES = {};
/* 别名开关（model_aliases_enabled）。关闭时别名既不进 /models 也不改写
   请求；默认关，与后端缺省口径一致。 */
window.MODEL_ALIASES_ENABLED = false;

function updateUI(){
  const view = preferredChannel(window.VIEW_REALM);
  if(view && view !== window.VIEW_REALM){
    window.VIEW_REALM = view;
    if(PANEL_READY) renderAccounts(true);
  }
  const isWorkBuddyView = channelDefinition(view)?.adapter === 'workbuddy';
  CHANNEL_DEFINITIONS.forEach(({realm, control}) => {
    const tab = document.getElementById('accountsRealm' + control);
    if(!tab) return;
    tab.hidden = !channelEnabled(realm);
    tab.classList.toggle('active', view === realm);
    tab.setAttribute('aria-pressed', String(view === realm));
  });

  const modelTag = document.getElementById('modelsRealmTag');
  if(modelTag) modelTag.textContent = view ? '（' + realmLabel(view) + '）' : '';
  const accountHeader = document.getElementById('accountsHeader');
  if(accountHeader) accountHeader.hidden = !view;
  const emptyAccounts = document.getElementById('accountsNoChannels');
  if(emptyAccounts) emptyAccounts.hidden = !!view;
  const workbuddyKey = document.getElementById('workbuddyAddApiKey');
  if(workbuddyKey) workbuddyKey.hidden = !isWorkBuddyView;
  syncRuntimeScope();

  // 工具栏上「一键切换所有出站身份」的当前值：它作用于全部账号（含另一个
  // 版本），所以不看视图、只看 window.ACCOUNTS。
  updateProductAllButton();

  const btnCheckin = document.getElementById("btnCheckin");
  if(btnCheckin) btnCheckin.style.display = (window.VIEW_REALM === "cn" ? "inline-block" : "none");
  const btnDailyChat = document.getElementById("btnDailyChat");
  if(btnDailyChat) btnDailyChat.style.display = (window.VIEW_REALM === "intl" ? "inline-block" : "none");

  // 左侧卡片账号数与积分统计：大数字是「总剩余」（含停用账号），副行的
  // 「可用」只算 isAcctActive（启用且未触发保留/限额护栏）的账号——与旁边
  // 的 N/M 账号计数同一个口径，两个数字才有可比性。
  const allAccts = window.ACCOUNTS || [];
  const intlAccts = allAccts.filter(a => a.realm === 'intl' || !a.realm);
  const cnAccts = allAccts.filter(a => a.realm === 'cn');

  const isAcctActive = a => a.enabled && !a.reserveBlocked && !a.dailyLimitBlocked && !a.creditLimitReached;

  let intlCred = 0, hasIntlCred = false, intlAvailCred = 0, hasIntlAvail = false;
  intlAccts.forEach(a => {
    if(a.credits && a.credits.remain != null){
      intlCred += a.credits.remain; hasIntlCred = true;
      if(isAcctActive(a)){ intlAvailCred += a.credits.remain; hasIntlAvail = true; }
    }
  });
  let cnCred = 0, hasCnCred = false, cnAvailCred = 0, hasCnAvail = false;
  cnAccts.forEach(a => {
    if(a.credits && a.credits.remain != null){
      cnCred += a.credits.remain; hasCnCred = true;
      if(isAcctActive(a)){ cnAvailCred += a.credits.remain; hasCnAvail = true; }
    }
  });

  const intlActive = intlAccts.filter(isAcctActive).length;
  const cnActive = cnAccts.filter(isAcctActive).length;

  // 区域卡片：大字 = 可用积分（只算 isAcctActive——启用且未触发保留/限额
  // 护栏的账号，与旁边的 N/M 账号计数同一口径）；小字 = 总积分（全部账号
  // 含停用）。数字各挂各的节点，样式（大字/小字）由 HTML 决定。
  const elIntlCred = document.getElementById("tabIntlCredits");
  if(elIntlCred) elIntlCred.textContent = hasIntlCred ? fmt(intlCred) : "—";
  const elIntlAvail = document.getElementById("tabIntlAvailCred");
  if(elIntlAvail) elIntlAvail.innerHTML = '<span class="credit-kind">可用</span> ' + (hasIntlAvail ? fmt(intlAvailCred) : "—");
  const elIntlAcct = document.getElementById("tabIntlAccts");
  if(elIntlAcct) elIntlAcct.innerHTML = '<b style="color:var(--accent)">' + intlActive + '</b>/' + intlAccts.length + ' 账号';

  const elCnCred = document.getElementById("tabCnCredits");
  if(elCnCred) elCnCred.textContent = hasCnCred ? fmt(cnCred) : "—";
  const elCnAvail = document.getElementById("tabCnAvailCred");
  if(elCnAvail) elCnAvail.innerHTML = '<span class="credit-kind">可用</span> ' + (hasCnAvail ? fmt(cnAvailCred) : "—");
  const elCnAcct = document.getElementById("tabCnAccts");
  if(elCnAcct) elCnAcct.innerHTML = '<b style="color:var(--accent)">' + cnActive + '</b>/' + cnAccts.length + ' 账号';

  // CodeArts 卡片：健康/总数、模型数、离线标记。没有积分——codearts2api 的
  // stats.credits 实际是健康账号数，不是余额。
  const ca = window.CODEARTS_OVERVIEW || {};
  const caStats = ca.stats || {};
  const caHealthy = (caStats.healthy != null) ? caStats.healthy : "—";
  const caTotal = (caStats.total != null) ? caStats.total : 0;
  const caModels = (ca.models || []).length;
  const elCaHealthy = document.getElementById("tabCodeartsHealthy");
  if(elCaHealthy) elCaHealthy.textContent = caHealthy;
  const elCaTotal = document.getElementById("tabCodeartsTotal");
  if(elCaTotal) elCaTotal.textContent = caTotal;
  const elCaModels = document.getElementById("tabCodeartsModels");
  if(elCaModels) elCaModels.textContent = caModels;
  const elCaCredits = document.getElementById("tabCodeartsCredits");
  if(elCaCredits) elCaCredits.textContent = fmtCredits(caStats.credits);
  const elCaOffline = document.getElementById("tabCodeartsOffline");
  if(elCaOffline) elCaOffline.style.display = (ca.online === false) ? "inline-block" : "none";
  const wbSection = document.getElementById('workbuddyAccountsSection');
  if(wbSection) wbSection.style.display = isWorkBuddyView ? '' : 'none';
  const miniMaxAccounts = document.getElementById('minimaxAccountsSection');
  if(miniMaxAccounts) miniMaxAccounts.hidden = view !== 'minimax';
  renderApiChannelAccounts(view);
  refreshVisibleAccountResources(view);
  const caSection = document.getElementById("codeartsAccountsSection");
  if(caSection) caSection.style.display = view === 'codearts' ? '' : 'none';
  const traeSection = document.getElementById('traeAccountsSection');
  if(traeSection) traeSection.hidden = view !== 'trae';
  renderTraeAccounts(view);
};

// 切换视图的唯一入口：改完 VIEW_REALM 立刻用**已经加载好的**全量 window.ACCOUNTS
// 重画一次「当前禁用账号与模型」，不等后面的异步账号重载 —— 否则在重载返回之前那
// 段间隙里，DOM 里还留着上一个 realm 的停用行，重载失败时它们会一直留着（issue
// #31 要求切换立即生效、不留旧行）。启动时的赋值不走这里：那时还没有任何行被画
// 出来，第一次 loadAccounts() 会画。
function setViewRealm(r){
  window.VIEW_REALM = r;
  if(currentMainTab === 'accounts' && channelDefinition(r)?.adapter === 'workbuddy') renderAccounts();
  else renderDisabled();
}

async function switchViewRealm(r){
  if(window.VIEW_REALM === r || !channelEnabled(r)) return;
  setViewRealm(r);
  window.updateUI();
  if(currentMainTab === 'agents') return loadAgents();
  if(currentMainTab === 'gateway') return loadModels();
  // WorkBuddy 的两个地区共用已加载的账号列表。CodeArts 使用独立账号池。
  if(currentMainTab === 'accounts' && channelDefinition(r)?.adapter === 'codearts'){
    return loadCodeartsOverview();
  }
};

function realmLabel(r){
  return r === 'all' ? '全部请求' : (channelDefinition(r)?.short_label || '国际版');
}

<!-- @channels manifest -->
const CHANNEL_BY_REALM = new Map(CHANNEL_DEFINITIONS.map(channel => [channel.realm, channel]));
const CHANNEL_BY_ROUTE = new Map(CHANNEL_DEFINITIONS.map(channel => [channel.route_id, channel]));
const API_TEXT_CHANNELS = CHANNEL_DEFINITIONS.filter(channel => channel.adapter === 'api_key').map(channel => channel.realm);
const CHANNEL_INPUTS = Object.fromEntries(CHANNEL_DEFINITIONS.map(channel => [channel.realm, 'channel' + channel.control]));
const DEFAULT_TEXT_CHANNELS = CHANNEL_DEFINITIONS.filter(channel => channel.settings_default).map(channel => channel.realm);

function channelDefinition(realm){
  return CHANNEL_BY_REALM.get(realm);
}

function channelEnabled(realm){
  return window.CHANNEL_STATES
    ? window.CHANNEL_STATES[realm] === true
    : (window.REALM_OPTIONS || DEFAULT_TEXT_CHANNELS).includes(realm);
}

function renderChannelSettings(channels){
  if(!channels) return;
  window.CHANNEL_STATES = channels;
  Object.entries(CHANNEL_INPUTS).forEach(([realm, id]) => {
    const input = document.getElementById(id);
    if(input) input.checked = channels[realm] === true;
  });
  const save = document.getElementById('saveChannelsBtn');
  if(save) save.disabled = false;
}

async function saveChannels(button){
  const channels = Object.fromEntries(Object.entries(CHANNEL_INPUTS).map(([realm, id]) =>
    [realm, document.getElementById(id).checked]));
  button.disabled = true;
  try{
    const result = await postJSON('/settings/save', {channels});
    renderChannelSettings(result.channels);
    renderMiniMaxPlan(result.minimax, result.minimax_accounts);
    renderCodeartsSettings(result.codearts);
    await refreshActiveRealm();
    window.updateUI();
    toast(result.warning || '渠道设置已保存', result.warning ? 'warn' : 'ok');
  }catch(error){
    toast('保存失败: ' + error.message, 'bad');
  }finally{
    button.disabled = false;
  }
}

function addChannelAccount(){
  const realm = window.VIEW_REALM;
  if(!channelEnabled(realm)) return;
  switch(channelDefinition(realm)?.adapter){
    case 'minimax': return editMiniMaxAccount();
    case 'trae': return editTraeAccount();
    case 'api_key': return editApiChannelAccount();
    case 'codearts': return openCodeartsOauthModal();
    case 'workbuddy': return openLoginModal(realm);
  }
}

function preferredChannel(realm){
  if(channelEnabled(realm)) return realm;
  const fallback = window.ACTIVE_GATEWAY_REALM;
  return (channelEnabled(fallback) ? fallback : Object.keys(CHANNEL_INPUTS).find(channelEnabled)) || '';
}

let RUNTIME_REALM = 'all';

function runtimeRealmAvailable(realm){
  return realm === 'all' || channelEnabled(realm);
}

function syncRuntimeScope(){
  if(!runtimeRealmAvailable(RUNTIME_REALM)) RUNTIME_REALM = 'all';
  const controls = [['all', 'runtimeAll']].concat(CHANNEL_DEFINITIONS.map(({realm, control}) => [realm, 'tab' + control]));
  controls.forEach(([realm, id]) => {
    const button = document.getElementById(id);
    if(!button) return;
    const selected = RUNTIME_REALM === realm;
    button.hidden = !runtimeRealmAvailable(realm);
    if(realm === 'codearts') button.style.display = button.hidden ? 'none' : '';
    button.classList.toggle('active', selected);
    button.setAttribute('aria-pressed', String(selected));
  });
  const label = realmLabel(RUNTIME_REALM);
  const ledger = document.getElementById('loomyLedger');
  if(ledger){
    ledger.hidden = RUNTIME_REALM !== 'loomy';
    if(ledger.hidden) ledger.open = false;
  }
  const scope = document.getElementById('runtimeScopeNote');
  if(scope) scope.textContent = label + ' · 累计用量';
  const recentTag = document.getElementById('recentRealmTag');
  if(recentTag) recentTag.textContent = '（' + label + '）';
}

async function switchRuntimeRealm(realm){
  if(RUNTIME_REALM === realm || !runtimeRealmAvailable(realm)) return;
  stopRuntimeRefresh();
  RUNTIME_REALM = realm;
  RECENT_PAGE = 1;
  resetRecentHistory();
  Object.assign(RECENT_FILTERS, {account: '', model: '', key: ''});
  Object.values(RECENT_OPTIONS).forEach(options => options.clear());
  RECENT_RENDER = null;
  lastRecentFp = '';
  closeRecentFailDetail();
  const recent = document.getElementById('recent');
  if(recent) recent.innerHTML = '<div class="empty">加载中…</div>';
  const cards = document.getElementById('cards');
  if(cards) cards.innerHTML = '';
  const count = document.getElementById('recentCount');
  if(count) count.textContent = '';
  syncRuntimeScope();
  renderConsoleInsights([], window.ACCOUNTS || []);
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('scope', realm);
    history.replaceState(null, '', url.toString());
  } catch(e){}
  await refresh();
}

function renderLegacyRoutingSetting(){
  const select = document.getElementById('legacyRealmSelect');
  const save = document.getElementById('saveLegacyRealmBtn');
  if(!select || !save) return;
  select.innerHTML = (window.REALM_OPTIONS || []).map(realm =>
    '<option value="' + esc(realm) + '">' + realmLabel(realm) + '</option>').join('');
  select.value = window.ACTIVE_GATEWAY_REALM || '';
  select.disabled = save.disabled = !select.value;
}

async function saveLegacyRealm(button){
  const select = document.getElementById('legacyRealmSelect');
  if(!select?.value) return;
  select.disabled = button.disabled = true;
  try{
    const result = await postJSON('/realm', {realm: select.value});
    window.ACTIVE_GATEWAY_REALM = result.current;
    renderLegacyRoutingSetting();
    toast('旧路径默认上游已保存', 'ok');
  }catch(error){
    select.disabled = button.disabled = false;
    toast('保存失败: ' + error.message, 'bad');
  }
}

/* ---- CodeArts 第三出口 ---- */
window.CODEARTS_OVERVIEW = null;
window.REALM_OPTIONS = ["intl", "cn"];

async function loadCodeartsOverview(force){
  const box = document.getElementById("codeartsAccounts");
  try{
    const r = await getJSON("/codearts/overview");
    window.CODEARTS_OVERVIEW = r;
    await loadProxySlots();
    renderConsoleAccountHealth(window.ACCOUNTS || []);
    renderCodeartsAccounts(r);
    window.updateUI();
  }catch(e){
    if(box){
      box.innerHTML = '<div style="padding:24px;text-align:center;color:var(--bad)">'
        + escapeHtml(e.message || "读取 CodeArts 失败")
        + '<div style="margin-top:8px;color:var(--dim);font-size:12px">请检查 CodeArts 账号或重新授权。</div></div>';
    }
    window.updateUI();
  }
}

function fmtCredits(value){
  if(value == null || value === "" || isNaN(Number(value))) return "—";
  return Number(value).toLocaleString(undefined, {maximumFractionDigits: 2});
}

function codeartsSlotSelectHtml(a){
  const current = a.proxy_slot || '';
  const opts = ['<option value=""' + (current ? '' : ' selected') + '>直连</option>'];
  const known = PROXY_SLOTS.some(s => s.id === current);
  if(current && !known){
    opts.push('<option value="" selected>已删除的槽位（直连）</option>');
  }
  opts.push.apply(opts, PROXY_SLOTS.map(s =>
    '<option value="' + esc(s.id) + '"' + (s.id === current ? ' selected' : '') + '>'
    + esc(s.label || s.name || s.id) + (s.enabled === false ? '（停用）' : '') + '</option>'));
  const uidAttr = esc(String(a.uid || '').replace(/[^\w.@-]/g, ''));
  return '<select class="slot-select" onchange="codeartsSetProxy(&quot;' + uidAttr + '&quot;, this.value, this)">'
    + opts.join('') + '</select>';
}

async function codeartsSetProxy(uid, slotId, el){
  if(el) el.disabled = true;
  try{
    await postJSON('/codearts/accounts/proxy', {uid: uid, slot_id: slotId});
    toast('出口已更新', 'ok');
    await loadCodeartsOverview(true);
  }catch(e){
    toast('出口更新失败: ' + e.message, 'bad');
  }finally{
    if(el) el.disabled = false;
  }
}

function renderCodeartsAccounts(r){
  const box = document.getElementById("codeartsAccounts");
  const count = document.getElementById("codeartsAcctCount");
  const accounts = r.accounts || [];
  if(count) count.textContent = accounts.length ? (" · " + accounts.length) : "";
  if(!box) return;
  if(!accounts.length){
    box.innerHTML = '<div style="padding:24px;text-align:center;color:var(--dim)">还没有 CodeArts 账号。点「+ 添加账号 (OAuth)」开始。</div>';
    return;
  }
  let html = '<div class="table-wrap"><table><thead><tr>'
    + '<th>账号</th><th>状态</th><th>Token</th><th>出口</th><th>积分</th><th>并发</th><th>签到</th><th>操作</th>'
    + '</tr></thead><tbody>';
  accounts.forEach(function(a){
    const uid = escapeHtml(a.uid || "");
    const uidSafe = esc(String(a.uid || "").replace(/[^\w.@-]/g, ""));
    const name = escapeHtml(a.nickname || a.user_name || a.uid || "");
    const note = a.note
      ? '<div style="font-size:11px;color:var(--dim)">' + escapeHtml(a.note) + '</div>'
      : '';
    let status = '<span class="badge ok mini">正常</span>';
    if(a.disabled) status = '<span class="badge bad mini">已停用</span>';
    else if(a.cooling) status = '<span class="badge warn mini">冷却中</span>';
    const token = escapeHtml((a.token_remaining || "—") + (a.expires_at ? " · " + a.expires_at : ""));
    const credits = (a.credits && a.credits.remain != null)
      ? (fmtCredits(a.credits.remain)
         + (a.credits.used ? '<div style="font-size:11px;color:var(--dim)">已用 ' + fmtCredits(a.credits.used) + '</div>' : ''))
      : "—";
    const conc = (a.active_concurrent != null ? a.active_concurrent : 0)
      + "/" + (a.max_concurrent != null ? a.max_concurrent : "—");
    let checkin = "—";
    if(a.checkin && a.checkin.ok) checkin = "已签到";
    else if(a.checkin && a.checkin.message) checkin = escapeHtml(a.checkin.message);
    const actions = [];
    if(a.disabled){
      actions.push('<button class="sec mini" onclick="codeartsAccountAction(\'enable\',\'' + uidSafe + '\')">启用</button>');
    }else{
      actions.push('<button class="sec mini" onclick="codeartsAccountAction(\'disable\',\'' + uidSafe + '\')">停用</button>');
    }
    actions.push('<button class="sec mini" onclick="codeartsRelogin(\'' + uidSafe + '\')">重新登录</button>');
    actions.push('<button class="sec mini" onclick="codeartsAccountAction(\'clear-cooldown\',\'' + uidSafe + '\')">清冷却</button>');
    actions.push('<button class="sec mini" onclick="codeartsAccountAction(\'test\',\'' + uidSafe + '\')">测试</button>');
    actions.push('<button class="sec mini" onclick="codeartsAccountAction(\'tasks\',\'' + uidSafe + '\',' + (!a.tasks_enabled) + ')">' + (a.tasks_enabled ? '停任务' : '开任务') + '</button>');
    actions.push('<button class="sec mini" onclick="codeartsEditNote(\'' + uidSafe + '\')">备注</button>');
    actions.push('<button class="sec mini" onclick="codeartsAccountAction(\'checkin\',\'' + uidSafe + '\')">签到</button>');
    actions.push('<button class="sec mini" onclick="codeartsAccountAction(\'delete\',\'' + uidSafe + '\')">删除</button>');
    html += '<tr><td><b>' + name + '</b>' + note + '<div class="mono" style="color:var(--dim);font-size:11px">' + uid + '</div></td>'
      + '<td>' + status + (a.reason ? '<div style="font-size:11px;color:var(--dim)">' + escapeHtml(a.reason) + '</div>' : '') + '</td>'
      + '<td class="mono" style="font-size:11px">' + token + '</td>'
      + '<td>' + codeartsSlotSelectHtml(a) + '</td>'
      + '<td>' + credits + '</td>'
      + '<td>' + conc + '</td><td>' + checkin + '</td>'
      + '<td style="white-space:nowrap">' + actions.join(" ") + '</td></tr>';
  });
  html += '</tbody></table></div>';
  box.innerHTML = html;
}

async function codeartsAccountAction(action, uid, extra){
  if(action === "delete"){
    if(!confirm("删除 CodeArts 账号 " + uid + "？\n\n会删除凭据并移出账号池，不可恢复。")) return;
  }
  const payload = {uid: uid};
  if(action === "tasks") payload.enabled = !!extra;
  if(action === "note") payload.note = String(extra == null ? "" : extra);
  try{
    const r = await postJSON("/codearts/accounts/" + action, payload);
    if(action === "test" && r && r.ok === false){
      toast("测试失败: " + (r.message || "未知错误"), "bad");
      return;
    }
    toast((r && r.message) || "操作成功", "ok");
    await loadCodeartsOverview(true);
  }catch(e){
    toast("操作失败: " + e.message, "bad");
  }
}

function codeartsRelogin(uid){
  openCodeartsOauthModal();
  setTimeout(function(){
    setCodeartsOauthStatus("请用账号 " + uid + " 完成授权；同 UID 会更新现有账号。", null);
  }, 50);
}

function codeartsEditNote(uid){
  const acct = ((window.CODEARTS_OVERVIEW || {}).accounts || [])
    .find(a => a.uid === uid) || {};
  const note = prompt("备注", acct.note || "");
  if(note === null) return;
  codeartsAccountAction("note", uid, note);
}

async function refreshCodeartsCredits(btn){
  if(btn) btn.disabled = true;
  try{
    const r = await postJSON("/codearts/credits/refresh", {});
    toast((r && r.message) || "已刷新积分", "ok");
    await loadCodeartsOverview(true);
  }catch(e){
    toast("刷新积分失败: " + e.message, "bad");
  }finally{
    if(btn) btn.disabled = false;
  }
}

async function codeartsCheckinAll(btn){
  if(btn) btn.disabled = true;
  try{
    const r = await postJSON("/codearts/accounts/checkin", {});
    toast((r && r.message) || "已发起签到", "ok");
    await loadCodeartsOverview(true);
  }catch(e){
    toast("签到失败: " + e.message, "bad");
  }finally{
    if(btn) btn.disabled = false;
  }
}

async function codeartsKeepalive(btn){
  if(btn) btn.disabled = true;
  try{
    const r = await postJSON("/codearts/keepalive", {});
    toast((r && r.message) || "已发起保活", "ok");
    await loadCodeartsOverview(true);
  }catch(e){
    toast("保活失败: " + e.message, "bad");
  }finally{
    if(btn) btn.disabled = false;
  }
}

function openCodeartsConsole(){
  const base = (window.CODEARTS_OVERVIEW || {}).base_url || "";
  if(!base){ toast("CodeArts 还没有配置 Base URL", "warn"); return; }
  window.open(base, "_blank", "noopener,noreferrer");
}

let CODEARTS_OAUTH_SESSION = "";
let CODEARTS_OAUTH_TIMER = null;

function setCodeartsOauthStatus(msg, ok){
  const el = document.getElementById("codeartsOauthStatus");
  if(!el) return;
  el.textContent = msg || "";
  el.style.color = (ok === true) ? "var(--accent2)" : (ok === false ? "var(--bad)" : "var(--dim)");
}

function openCodeartsOauthModal(){
  const modal = document.getElementById("codeartsOauthModal");
  if(modal) modal.classList.add("show");
  const url = document.getElementById("codeartsOauthUrl");
  if(url) url.textContent = "";
  const cb = document.getElementById("codeartsOauthCallback");
  if(cb) cb.value = "";
  startCodeartsOAuth();
}

function closeCodeartsOauthModal(){
  if(CODEARTS_OAUTH_TIMER){ clearInterval(CODEARTS_OAUTH_TIMER); CODEARTS_OAUTH_TIMER = null; }
  CODEARTS_OAUTH_SESSION = "";
  const modal = document.getElementById("codeartsOauthModal");
  if(modal) modal.classList.remove("show");
}

async function startCodeartsOAuth(){
  try{
    const r = await postJSON("/codearts/accounts/oauth/start", {});
    CODEARTS_OAUTH_SESSION = r.session_id || "";
    const url = document.getElementById("codeartsOauthUrl");
    if(url) url.textContent = r.auth_url || "";
    setCodeartsOauthStatus("已生成链接，正在等待授权…", null);
    if(r.auth_url) window.open(r.auth_url, "_blank", "noopener,noreferrer");
    if(CODEARTS_OAUTH_TIMER) clearInterval(CODEARTS_OAUTH_TIMER);
    CODEARTS_OAUTH_TIMER = setInterval(function(){ pollCodeartsOAuth(true); }, 2500);
  }catch(e){
    setCodeartsOauthStatus("发起失败: " + e.message, false);
  }
}

async function pollCodeartsOAuth(silent){
  if(!CODEARTS_OAUTH_SESSION) return;
  try{
    const r = await postJSON("/codearts/accounts/oauth/poll",
                             {session_id: CODEARTS_OAUTH_SESSION});
    if(r.status === "pending"){
      setCodeartsOauthStatus(r.message || "等待浏览器完成授权…", null);
      return;
    }
    if(r.status === "done" && r.ok){
      setCodeartsOauthStatus("✓ " + (r.message || "登录成功"), true);
      if(CODEARTS_OAUTH_TIMER){ clearInterval(CODEARTS_OAUTH_TIMER); CODEARTS_OAUTH_TIMER = null; }
      CODEARTS_OAUTH_SESSION = "";
      await loadCodeartsOverview(true);
      setTimeout(closeCodeartsOauthModal, 900);
      return;
    }
    setCodeartsOauthStatus("✗ " + (r.message || "授权失败"), false);
    if(CODEARTS_OAUTH_TIMER){ clearInterval(CODEARTS_OAUTH_TIMER); CODEARTS_OAUTH_TIMER = null; }
  }catch(e){
    if(!silent) setCodeartsOauthStatus("查询失败: " + e.message, false);
  }
}

async function importCodeartsCallback(btn){
  const input = document.getElementById("codeartsOauthCallback");
  const callbackUrl = input ? input.value.trim() : "";
  if(!CODEARTS_OAUTH_SESSION || !callbackUrl){
    setCodeartsOauthStatus("请先发起授权，再粘贴完整回调地址", false);
    return;
  }
  if(btn) btn.disabled = true;
  try{
    const r = await postJSON("/codearts/accounts/oauth/callback", {
      session_id: CODEARTS_OAUTH_SESSION,
      callback_url: callbackUrl,
    });
    if(input) input.value = "";
    setCodeartsOauthStatus(r.message || "回调已接收，继续等待授权…", null);
    if(r.next_url){
      const url = document.getElementById("codeartsOauthUrl");
      if(url) url.textContent = r.next_url;
      window.open(r.next_url, "_blank", "noopener,noreferrer");
    }
    setTimeout(function(){ pollCodeartsOAuth(true); }, 500);
  }catch(e){
    setCodeartsOauthStatus("中转失败: " + e.message, false);
  }finally{
    if(btn) btn.disabled = false;
  }
}

function openCodeartsAuthUrl(){
  const el = document.getElementById("codeartsOauthUrl");
  const url = el ? el.textContent.trim() : "";
  if(url) window.open(url, "_blank", "noopener,noreferrer");
}

const ACCOUNT_RESOURCE_CACHE = new Map();
const ACCOUNT_RESOURCE_TTL = 5 * 60 * 1000;
const accountResourceRefreshing = new Set();
let providerAccountUsageReady = false;

function providerAccounts(realm){
  if(realm === 'trae') return window.TRAE_ACCOUNTS || [];
  return (realm === 'minimax' ? window.MINIMAX_ACCOUNTS : window.API_CHANNEL_ACCOUNTS?.[realm]) || [];
}

function providerAccountResource(realm){
  if(realm === 'minimax' || realm === 'zhipu') return 'quota';
  return channelDefinition(realm)?.balance ? 'balance' : '';
}

function renderMiniMaxPlan(config, accounts){
  const rows = document.getElementById('miniMaxAccountRows');
  if(!config || !rows) return;
  window.MINIMAX_PLAN = config;
  window.MINIMAX_ACCOUNTS = accounts || [];
  const active = window.MINIMAX_ACCOUNTS.filter(a => a.enabled).length;
  const poolStatus = document.getElementById('tabMiniMaxAccounts');
  if(poolStatus) poolStatus.textContent = (config.enabled ? active : 0) + ' / ' + window.MINIMAX_ACCOUNTS.length;
  const disabled = document.getElementById('tabMiniMaxDisabled');
  if(disabled) disabled.hidden = config.enabled;
  if(disabled) disabled.textContent = channelEnabled('minimax') ? '待添加有效账号' : '已停用';
  document.getElementById('tabMiniMaxModels').textContent = config.models.length;
  document.getElementById('miniMaxAccountStatus').textContent =
    window.MINIMAX_ACCOUNTS.length + ' 个套餐账号 · ' + active + ' 个已启用 · '
    + config.models.length + ' 个已启用模型';
  renderProviderAccountCards(rows, 'minimax', window.MINIMAX_ACCOUNTS);
  window.updateUI();
}

function renderProviderAccountCards(rows, realm, accounts){
  const regions = new Map(accounts.map(account => [account.uid, account.region]));
  for(const [id, cached] of ACCOUNT_RESOURCE_CACHE){
    if(cached.realm === realm && (!regions.has(cached.uid) || regions.get(cached.uid) !== cached.region)){
      ACCOUNT_RESOURCE_CACHE.delete(id);
    }
  }
  const fingerprint = JSON.stringify([realm, accounts]);
  const resource = providerAccountResource(realm);
  const quotaUrl = channelDefinition(realm)?.quota_url;
  if(rows.dataset.accounts !== fingerprint){
    rows.dataset.accounts = fingerprint;
    rows.innerHTML = accounts.map(account =>
      '<article class="provider-account-card" data-provider-account="' + esc(account.uid) + '" data-account-realm="' + esc(realm) + '">'
      + '<div class="provider-account-head"><div class="provider-account-name"><h3>' + esc(account.name) + '</h3>'
      + (account.region ? '<span class="badge">' + (account.region === 'cn' ? '中国站' : '国际站') + '</span>' : '')
      + (account.expires_at ? '<span class="badge ' + (account.expires_at * 1000 > Date.now() ? 'ok">凭证有效' : 'off">凭证已过期') + '</span>' : '')
      + (realm === 'loomy' ? loomyAccountBadges(account) : '')
      + (account.credits ? '<span class="badge" title="官方积分余额（剩余 / 总额）"><b>' + esc(account.credits.remaining || '—')
        + '</b> / ' + esc(account.credits.total || '—') + ' 积分</span>' : '')
      + '<span class="badge st ' + (account.enabled ? 'ok">已启用' : 'off">已停用') + '</span></div>'
      + '<div class="sec-tools">'
      + (realm === 'loomy' && account.auto_renew && account.enabled
        ? '<button type="button" class="sec mini" onclick="renewLoomy(this)">立即续期</button>' : '')
      + '<button type="button" class="sec mini" onclick="editProviderAccount(this)">编辑</button>'
      + '<button type="button" class="sec mini" onclick="changeProviderAccount(this, false)">' + (account.enabled ? '停用' : '启用') + '</button>'
      + '<button type="button" class="sec mini" onclick="changeProviderAccount(this, true)">删除</button></div></div>'
      + '<div class="provider-account-body"><div class="provider-account-usage"><h4>网关累计用量</h4>'
      + '<dl><div><dt>请求</dt><dd data-account-metric="requests">—</dd></div>'
      + '<div><dt>Token</dt><dd data-account-metric="total_tokens">—</dd></div>'
      + '<div><dt>缓存命中率</dt><dd data-account-metric="cache">—</dd></div></dl></div>'
      + (resource ? '<div class="provider-account-resource"><div class="provider-resource-head"><h4>'
        + (resource === 'balance' ? '官方账户余额' : '官方套餐额度') + '</h4><div class="sec-tools">'
        + (quotaUrl ? '<a class="sec mini" href="' + esc(quotaUrl) + '" target="_blank" rel="noopener noreferrer">官方用量页</a>' : '')
        + '<button type="button" class="sec mini" data-account-refresh onclick="refreshProviderAccount(this)">'
        + (resource === 'balance' ? '刷新余额' : '刷新额度') + '</button></div></div>'
        + '<p class="set-desc" role="status"></p><div data-account-resource></div></div>' : '')
      + '</div></article>'
    ).join('') || '<div class="empty">尚未添加账号</div>';
  }
  for(const card of rows.querySelectorAll('[data-provider-account]')){
    renderProviderAccountResource(card);
  }
  renderProviderAccountUsage();
}

function renderProviderAccountUsage(ready = false){
  providerAccountUsageReady ||= ready;
  if(!providerAccountUsageReady) return;
  document.querySelectorAll('[data-provider-account]').forEach(card => {
    const usage = USAGE_BY_ACCOUNT[card.dataset.providerAccount] || {};
    card.querySelectorAll('[data-account-metric]').forEach(metric => {
      const key = metric.dataset.accountMetric;
      const value = key === 'cache'
        ? pct(usage.prompt_tokens > 0 ? (usage.cached_tokens || 0) / usage.prompt_tokens * 100 : null)
        : fmt(usage[key] || 0);
      if(metric.textContent !== value) metric.textContent = value;
    });
  });
}

async function applyMiniMaxSettings(patch){
  const result = await postJSON('/settings/save', {minimax: patch});
  if(patch.account?.api_key) ACCOUNT_RESOURCE_CACHE.delete('minimax:' + patch.account.uid);
  await refreshActiveRealm();
  renderMiniMaxPlan(result.minimax, result.minimax_accounts);
  if(window.VIEW_REALM === 'minimax') await loadModels();
  return result;
}

function editMiniMaxAccount(uid = ''){
  const account = (window.MINIMAX_ACCOUNTS || []).find(a => a.uid === uid);
  const form = document.getElementById('miniMaxAccountForm');
  form.dataset.uid = account?.uid || '';
  document.getElementById('miniMaxAccountName').value = account?.name || '';
  document.getElementById('miniMaxRegion').value = account?.region || 'cn';
  const key = document.getElementById('miniMaxPlanKey');
  key.value = '';
  key.required = !account;
  key.placeholder = account ? '留空保留已保存的 Key' : 'sk-cp-…';
  form.hidden = false;
  document.getElementById('miniMaxAccountName').focus();
}

async function saveMiniMaxAccount(event){
  event.preventDefault();
  const form = event.currentTarget;
  const button = event.submitter;
  const key = document.getElementById('miniMaxPlanKey');
  if(button) button.disabled = true;
  try{
    await applyMiniMaxSettings({account: {
      uid: form.dataset.uid, name: document.getElementById('miniMaxAccountName').value.trim(),
      region: document.getElementById('miniMaxRegion').value, api_key: key.value.trim(),
    }});
    key.value = '';
    form.hidden = true;
    toast('MiniMax 账号已保存', 'ok');
  }catch(error){
    toast('保存失败: ' + error.message, 'bad');
  }finally{
    if(button) button.disabled = false;
  }
}

function editProviderAccount(button){
  const {providerAccount, accountRealm} = button.closest('[data-provider-account]').dataset;
  if(accountRealm === 'minimax') editMiniMaxAccount(providerAccount);
  else if(accountRealm === 'trae') editTraeAccount(providerAccount);
  else editApiChannelAccount(providerAccount, accountRealm);
}

async function changeProviderAccount(button, remove){
  const {providerAccount: uid, accountRealm: realm} = button.closest('[data-provider-account]').dataset;
  const account = providerAccounts(realm).find(a => a.uid === uid);
  if(!account || (remove && !confirm('删除账号「' + account.name + '」？'))) return;
  button.disabled = true;
  try{
    const patch = remove ? {uid, action: 'delete'} : {uid, enabled: !account.enabled};
    if(realm === 'minimax') await applyMiniMaxSettings({account: patch});
    else if(realm === 'trae') await applyTraeAccount(patch);
    else await updateApiChannelAccount(realm, patch);
  }catch(error){
    toast('保存失败: ' + error.message, 'bad');
  }finally{
    button.disabled = false;
  }
}

// ---- Trae：Cloud-IDE-JWT + refresh token，JWT 由网关自动续期 ----

function traeAccounts(){
  return window.TRAE_ACCOUNTS || [];
}

// 出口与权重：绑定代理槽后，这个账号的所有上游请求（会话/事件/续期/目录）
// 都走该出口；权重决定加权轮询的接单比例（1-100）。
function traeSlotSelectHtml(a){
  const current = a.proxy_slot || '';
  const opts = ['<option value=""' + (current ? '' : ' selected') + '>直连</option>'];
  const known = PROXY_SLOTS.some(s => s.id === current);
  if(current && !known){
    opts.push('<option value="" selected>已删除的槽位（直连）</option>');
  }
  opts.push.apply(opts, PROXY_SLOTS.map(s =>
    '<option value="' + esc(s.id) + '"' + (s.id === current ? ' selected' : '') + '>'
    + esc(s.label || s.name || s.id) + (s.enabled === false ? '（停用）' : '') + '</option>'));
  const uidAttr = esc(String(a.uid || '').replace(/[^\w.@-]/g, ''));
  return '<select class="slot-select" onchange="traeSetProxy(&quot;' + uidAttr
    + '&quot;, this.value, this)">' + opts.join('') + '</select>';
}

async function traeSetProxy(uid, slotId, el){
  if(el) el.disabled = true;
  try{
    await applyTraeAccount({uid: uid, proxy_slot: slotId});
    toast('出口已更新', 'ok');
  }catch(error){
    toast('出口更新失败: ' + error.message, 'bad');
  }finally{
    if(el) el.disabled = false;
  }
}

async function traeSetWeight(el, uid){
  const weight = Math.max(1, Math.min(100, Math.round(Number(el.value) || 1)));
  el.value = String(weight);
  const button = el;
  button.disabled = true;
  try{
    await applyTraeAccount({uid: uid, weight: weight});
    toast('权重已更新', 'ok');
  }catch(error){
    toast('权重更新失败: ' + error.message, 'bad');
  }finally{
    button.disabled = false;
  }
}

// Trae 账号表：与 WB 账号表同构（状态/账号/出口/权重/积分/请求/Token/缓存/操作）。
// 数据源是 settings 里的 trae 账号行（trae_accounts），用量与积分分别来自
// USAGE_BY_ACCOUNT 与 ACCOUNT_RESOURCE_CACHE —— 和 WB 表吃同一份聚合。
const TRAE_CREDITS_AUTO = new Set();

function traeCreditData(uid){
  const state = ACCOUNT_RESOURCE_CACHE.get('trae:' + uid);
  if(state?.data && (state.data.remaining != null || state.data.unlimited)) return state.data;
  return traeAccounts().find(a => a.uid === uid)?.credits || null;
}

function traeCreditCellHtml(account){
  const uidAttr = esc(String(account.uid || '').replace(/[^\w.@-]/g, ''));
  const data = traeCreditData(account.uid);
  const main = data
    ? '<b>' + esc(data.remaining || '—') + '</b><span class="credit-total">/ '
      + esc(data.total || '—') + '</span>'
    : '<span class="dim-text">未查询</span>';
  const button = '<button type="button" class="acct-link"'
    + ' onclick="traeRefreshCredits(&quot;' + uidAttr + '&quot;, this)" title="'
    + (data ? '点击刷新官方积分余额' : '点击查询官方积分余额') + '">'
    + (data ? '刷新' : '查询') + '</button>';
  return '<div class="credit-stack"><div class="credit-main">' + main
    + '</div><div class="credit-meta">' + button + '</div></div>';
}

function traeUpdateCreditCell(uid){
  const account = traeAccounts().find(a => a.uid === uid);
  const cell = document.querySelector('[data-trae-credit="' + uid + '"]');
  if(account && cell) cell.innerHTML = traeCreditCellHtml(account);
}

async function traeRefreshCredits(uid, button){
  const account = traeAccounts().find(a => a.uid === uid);
  if(!account) return;
  if(button) button.disabled = true;
  try{
    await fetchProviderAccountResource('trae', account, true);
    traeUpdateCreditCell(uid);
  }catch(error){
    toast('积分查询失败: ' + error.message, 'bad');
  }finally{
    if(button) button.disabled = false;
  }
}

function traeAccountRow(a, now){
  const uidAttr = esc(String(a.uid || '').replace(/[^\w.@-]/g, ''));
  const usage = USAGE_BY_ACCOUNT[a.uid] || {};
  const expired = !!(a.expires_at && a.expires_at * 1000 <= now);
  const state = !a.enabled
    ? '<span class="badge off st">已停用</span>'
    : expired ? '<span class="badge bad st" title="JWT 已过期；有 refresh token 时会在下次请求前自动续期">凭证已过期</span>'
    : '<span class="badge ok st">可用</span>';
  const expDays = a.expires_at
    ? Math.max(0, Math.ceil((a.expires_at * 1000 - now) / 86400000)) : null;
  const expText = expDays == null ? '' : '到期：' + expDays + 'd';
  const edition = a.edition === 'sg'
    ? '<span class="badge mini">国际站</span>'
    : '<span class="badge mini">中国站</span>';
  const weight = Math.max(1, Math.min(100, Number(a.weight || 1) || 1));
  let weightOpts = '';
  for(let i = 1; i <= 10; i++){
    weightOpts += '<option value="' + i + '"' + (weight === i ? ' selected' : '') + '>' + i + '</option>';
  }
  if(weight > 10) weightOpts += '<option value="' + weight + '" selected>' + weight + '</option>';
  const cachePct = usage.prompt_tokens > 0
    ? pct((usage.cached_tokens || 0) / usage.prompt_tokens * 100) : '—';
  return '<tr data-provider-account="' + uidAttr + '" data-account-realm="trae">'
    + '<td class="acct-state">' + state + '</td>'
    + '<td class="acct-main"><div class="provider-account-name"><h3>' + esc(a.name) + '</h3>'
    + edition + '</div>'
    + '<div class="set-desc">' + esc(String(a.uid || '').slice(0, 18))
    + (expText ? ' · ' + expText : '') + '</div></td>'
    + '<td class="acct-slot">' + traeSlotSelectHtml(a) + '</td>'
    + '<td class="acct-weight"><select class="mini-select"'
    + ' onchange="traeSetWeight(this, \'' + uidAttr + '\')">' + weightOpts + '</select></td>'
    + '<td class="acct-credit" data-trae-credit="' + uidAttr + '">'
    + traeCreditCellHtml(a) + '</td>'
    + '<td class="num">' + esc(fmt(usage.requests || 0)) + '</td>'
    + '<td class="num">' + esc(fmt(usage.total_tokens || 0)) + '</td>'
    + '<td class="num">' + esc(cachePct) + '</td>'
    + '<td class="acct-actions"><div class="sec-tools">'
    + '<button type="button" class="sec mini" onclick="editTraeAccount(\'' + uidAttr + '\')">编辑</button>'
    + '<button type="button" class="sec mini" onclick="changeProviderAccount(this, false)">'
    + (a.enabled ? '停用' : '启用') + '</button>'
    + '<button type="button" class="sec mini" onclick="changeProviderAccount(this, true)">删除</button>'
    + '</div></td></tr>';
}

function renderTraeAccounts(realm){
  const accounts = traeAccounts();
  const count = document.getElementById('tabTraeAccounts');
  if(count) count.textContent = accounts.filter(a => a.enabled).length + ' / ' + accounts.length;
  const status = document.getElementById('traeAccountStatus');
  if(status){
    const active = accounts.filter(a => a.enabled).length;
    const live = accounts.filter(a => a.enabled && a.expires_at
      && a.expires_at * 1000 > Date.now()).length;
    status.textContent = accounts.length + ' 个账号 · ' + active + ' 个已启用 · '
      + live + ' 个凭证有效';
  }
  const box = document.getElementById('traeAccountTable');
  if(!box || realm !== 'trae') return;
  if(!accounts.length){
    box.innerHTML = '<div class="empty-state"><div class="empty-title">还没有 Trae 账号</div>'
      + '<div class="empty-text">用「浏览器授权登录」或「手工填写凭证」添加一个，'
      + '之后 trae/ 前缀模型的请求都会走它</div></div>';
    return;
  }
  const now = Date.now();
  const tableHtml = body => '<div class="table-wrap"><table class="data-cards account-cards trae-accounts"><thead><tr>'
    + '<th class="acct-state">状态</th>'
    + '<th class="acct-main">账号</th>'
    + '<th class="acct-slot">出口</th>'
    + '<th class="acct-weight">权重</th>'
    + '<th class="acct-credit">积分</th>'
    + '<th class="num">请求</th>'
    + '<th class="num">Token</th>'
    + '<th class="num">缓存</th>'
    + '<th class="acct-actions">操作</th>'
    + '</tr></thead><tbody>' + body + '</tbody></table></div>';
  box.innerHTML = tableHtml(accounts.map(a => traeAccountRow(a, now)).join(''));
  // 没查过积分的账号自动补一次（TTL 门控在 fetchProviderAccountResource 里），
  // 结果回来后只更新对应单元格，不整表重画。
  accounts.forEach(a => {
    if(traeCreditData(a.uid) || TRAE_CREDITS_AUTO.has(a.uid)) return;
    TRAE_CREDITS_AUTO.add(a.uid);
    fetchProviderAccountResource('trae', a, false).then(() => {
      traeUpdateCreditCell(a.uid);
    }).catch(() => {});
  });
}

function editTraeAccount(uid = ''){
  const account = traeAccounts().find(row => row.uid === uid);
  const form = document.getElementById('traeAccountForm');
  form.dataset.uid = account?.uid || '';
  document.getElementById('traeAccountName').value = account?.name || '';
  document.getElementById('traeAccountEdition').value = account?.edition || 'cn';
  document.getElementById('traeAccountUser').value = '';
  const jwt = document.getElementById('traeAccountJwt');
  jwt.value = '';
  jwt.required = !account;
  jwt.placeholder = account ? '留空保留已保存的 JWT' : '';
  const refresh = document.getElementById('traeAccountRefresh');
  refresh.value = '';
  refresh.placeholder = account ? '留空保留已保存的 refresh token' : '可选；有它才能自动续期';
  form.hidden = false;
  document.getElementById('traeAccountName').focus();
}

async function applyTraeAccount(patch){
  const result = await postJSON('/settings/save', {trae_account: patch});
  if(result.trae) window.TRAE_CONFIG = result.trae;
  if(result.trae_accounts) window.TRAE_ACCOUNTS = result.trae_accounts;
  renderTraeAccounts(window.VIEW_REALM);
  window.updateUI();
  await refreshActiveRealm();
  if(window.VIEW_REALM === 'trae' && typeof loadModels === 'function') await loadModels();
  return result;
}

async function saveTraeAccount(event){
  event.preventDefault();
  const form = event.currentTarget;
  const button = event.submitter || form.querySelector('button[type="submit"]');
  if(button) button.disabled = true;
  try{
    await applyTraeAccount({
      uid: form.dataset.uid,
      name: document.getElementById('traeAccountName').value.trim(),
      edition: document.getElementById('traeAccountEdition').value,
      jwt: document.getElementById('traeAccountJwt').value.trim(),
      refresh_token: document.getElementById('traeAccountRefresh').value.trim(),
      user_id: document.getElementById('traeAccountUser').value.trim(),
    });
    form.reset();
    form.hidden = true;
    toast('Trae 账号已保存', 'ok');
  }catch(error){
    toast('保存失败: ' + error.message, 'bad');
  }finally{
    if(button) button.disabled = false;
  }
}

// 浏览器授权：Trae 回调固定到 127.0.0.1:<网关端口>/authorize，面板轮询授权结果。
let TRAE_OAUTH_TIMER = null;

function setTraeOAuthStatus(text){
  const el = document.getElementById('traeOAuthStatus');
  if(el) el.textContent = text || '';
}

async function traeBrowserLogin(button){
  clearInterval(TRAE_OAUTH_TIMER);
  if(button) button.disabled = true;
  try{
    const started = await postJSON('/trae/oauth/start', {});
    const win = window.open(started.url, 'trae-oauth', 'width=560,height=760');
    if(!win){
      toast('浏览器拦截了授权窗口，请允许弹窗后重试', 'bad');
      if(button) button.disabled = false;
      return;
    }
    setTraeOAuthStatus('等待浏览器授权…');
    pollTraeOAuth(started.trace, button);
  }catch(error){
    toast('发起授权失败: ' + error.message, 'bad');
    setTraeOAuthStatus('');
    if(button) button.disabled = false;
  }
}

function pollTraeOAuth(trace, button){
  const deadline = Date.now() + 5 * 60 * 1000;
  TRAE_OAUTH_TIMER = setInterval(async function(){
    if(Date.now() > deadline){
      clearInterval(TRAE_OAUTH_TIMER);
      setTraeOAuthStatus('授权超时，请重新发起');
      if(button) button.disabled = false;
      return;
    }
    try{
      const row = await getJSON('/panel/trae/oauth/status?trace=' + encodeURIComponent(trace));
      if(row.status === 'done'){
        clearInterval(TRAE_OAUTH_TIMER);
        setTraeOAuthStatus('授权成功：' + (row.account || ''));
        toast('Trae 授权成功：' + (row.account || ''), 'ok');
        if(button) button.disabled = false;
        await loadSettings();
        renderTraeAccounts(window.VIEW_REALM);
      }else if(row.status === 'error'){
        clearInterval(TRAE_OAUTH_TIMER);
        setTraeOAuthStatus('');
        toast('授权失败: ' + (row.message || '未知原因'), 'bad');
        if(button) button.disabled = false;
      }
    }catch(error){
      // 404 表示会话已过期，其余错误继续轮询到截止时间。
      if(/404/.test(error.message || '')){
        clearInterval(TRAE_OAUTH_TIMER);
        setTraeOAuthStatus('授权会话已过期，请重新发起');
        if(button) button.disabled = false;
      }
    }
  }, 1500);
}

window.addEventListener('message', function(event){
  const data = event.data;
  if(!data || data.type !== 'trae-oauth') return;
  if(!data.success) return;
  setTraeOAuthStatus('授权成功：' + (data.account || ''));
  if(typeof loadSettings === 'function'){
    loadSettings().then(function(){ renderTraeAccounts(window.VIEW_REALM); });
  }
});

function accountResourceMeter(label, value, detail = ''){
  const known = Number.isFinite(value) && value >= 0 && value <= 100;
  const title = esc(label);
  return '<div class="provider-resource-meter"><span>' + title + '</span><strong>'
    + (known ? value + '%' : '—') + '</strong>' + (known
      ? '<progress aria-label="' + title + '" max="100" value="' + value + '"></progress>' : '')
    + (detail ? '<small>' + esc(detail) + '</small>' : '') + '</div>';
}

function providerResourceMarkup(realm, data){
  if(!data) return '';
  if(realm === 'loomy'){
    return '<div class="provider-resource-window"><div>'
      + '<div><span class="set-desc">剩余可用积分</span><br><b>' + esc(data.remaining ?? '—') + '</b></div>'
      + '<div><span class="set-desc">积分余额</span><br><b>' + esc(data.balance ?? '—') + '</b></div>'
      + '<div><span class="set-desc">每日赠送余额</span><br><b>' + esc(data.daily_balance ?? '—') + '</b></div>'
      + '</div></div>';
  }
  if(realm === 'trae'){
    return '<div class="provider-resource-window"><div>'
      + '<div><span class="set-desc">套餐档位</span><br><b>' + esc(data.account_tier || '—') + '</b></div>'
      + '<div><span class="set-desc">剩余积分</span><br><b>' + esc(data.remaining || '—') + '</b></div>'
      + '<div><span class="set-desc">本期已用 / 总额</span><br><b>' + esc(data.used || '—')
      + ' / ' + esc(data.total || '—') + '</b></div></div></div>';
  }
  if(realm === 'minimax') return (data.windows || []).map(row =>
    '<div class="provider-resource-window"><b>' + esc(row.model === 'general' ? '通用额度' : row.model)
    + '</b><div>' + accountResourceMeter('当前窗口剩余', row.interval_percent)
    + accountResourceMeter('本周剩余', row.weekly_percent) + '</div></div>').join('');
  if(realm === 'zhipu'){
    const labels = {five_hours: '5 小时窗口剩余', week: '本周剩余', month: '本月剩余'};
    return '<div class="provider-resource-window"><div>' + (data.windows || []).map(row => {
      const label = Object.hasOwn(labels, row.period) ? labels[row.period] : '剩余额度';
      const name = row.kind === 'TIME_LIMIT' ? 'MCP · ' + label : label;
      const detail = row.reset_at_ms ? '重置于 ' + new Date(row.reset_at_ms).toLocaleString() : '';
      return accountResourceMeter(name, row.remaining_percent, detail);
    }).join('') + '</div></div>';
  }
  return (data.balances || []).map(row =>
    '<div class="provider-resource-window"><div><div><span class="set-desc">可用余额</span><br><b>'
    + esc(row.total_balance) + ' ' + esc(row.currency) + '</b></div>'
    + (row.granted_balance == null ? '' : '<div><span class="set-desc">赠金余额</span><br><b>' + esc(row.granted_balance) + '</b></div>')
    + (row.topped_up_balance == null ? '' : '<div><span class="set-desc">充值余额</span><br><b>' + esc(row.topped_up_balance) + '</b></div>')
    + '</div></div>').join('');
}

function renderProviderAccountResource(card){
  const status = card.querySelector('[role="status"]');
  if(!status) return;
  const {providerAccount, accountRealm} = card.dataset;
  const state = ACCOUNT_RESOURCE_CACHE.get(accountRealm + ':' + providerAccount);
  const button = card.querySelector('[data-account-refresh]');
  const body = card.querySelector('[data-account-resource]');
  button.disabled = !!state?.pending;
  const updated = state?.updatedAt ? new Date(state.updatedAt).toLocaleTimeString() : '';
  const data = state?.data;
  const hasValues = !!(data?.windows?.length || data?.balances?.length
    || data?.remaining != null || data?.unlimited);
  status.textContent = state?.pending ? '正在查询…'
    : state?.failed ? (updated ? '刷新失败 · 上次更新 ' + updated : '查询暂未成功，可手动刷新。')
    : updated ? (hasValues || data?.is_available === false
      ? '更新于 ' + updated + (data.is_available === false ? ' · 余额不足' : '') : '官方接口未返回数据。')
    : '尚未查询。';
  const markup = providerResourceMarkup(accountRealm, data);
  if(body.dataset.markup !== markup){
    body.dataset.markup = markup;
    body.innerHTML = markup;
  }
}

function updateProviderResourceCard(realm, uid){
  const cards = document.querySelectorAll('[data-provider-account]');
  for(const card of cards){
    if(card.dataset.accountRealm === realm && card.dataset.providerAccount === uid){
      renderProviderAccountResource(card);
      break;
    }
  }
}

async function fetchProviderAccountResource(realm, account, force = false){
  const {uid, region} = account;
  const id = realm + ':' + uid;
  const previous = ACCOUNT_RESOURCE_CACHE.get(id);
  if(previous?.pending || (!force && previous && Date.now() - previous.at < ACCOUNT_RESOURCE_TTL)) return;
  const state = {...previous, uid, region, realm, pending: true, at: Date.now()};
  ACCOUNT_RESOURCE_CACHE.set(id, state);
  updateProviderResourceCard(realm, uid);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);
  try{
    const url = realm === 'minimax' ? '/panel/minimax/quota?uid=' + encodeURIComponent(uid)
      : '/panel/channel-balance?' + new URLSearchParams({channel: realm, uid});
    state.data = await getJSON(url, {signal: controller.signal});
    state.updatedAt = Date.now();
    state.failed = false;
  }catch(error){
    state.failed = true;
  }finally{
    clearTimeout(timeout);
    state.pending = false;
    if(ACCOUNT_RESOURCE_CACHE.get(id) === state) updateProviderResourceCard(realm, uid);
  }
}

function refreshProviderAccount(button){
  const {providerAccount: uid, accountRealm: realm} = button.closest('[data-provider-account]').dataset;
  const account = providerAccounts(realm).find(a => a.uid === uid);
  if(account) return fetchProviderAccountResource(realm, account, true);
}

async function refreshVisibleAccountResources(realm){
  const visible = () => PANEL_READY && !document.hidden && currentMainTab === 'accounts'
    && window.VIEW_REALM === realm && channelEnabled(realm);
  if(!providerAccountResource(realm) || !visible() || accountResourceRefreshing.has(realm)) return;
  accountResourceRefreshing.add(realm);
  try{
    for(const account of providerAccounts(realm)){
      if(!visible()) break;
      if(account.enabled && providerAccounts(realm).includes(account)) await fetchProviderAccountResource(realm, account);
    }
  }finally{
    accountResourceRefreshing.delete(realm);
  }
}

async function toggleMiniMaxModel(button){
  const enabled = button.dataset.enableModel === 'true';
  const controls = document.querySelectorAll('#modelsTable .model-route-action');
  controls.forEach(control => { control.disabled = true; });
  try{
    await applyMiniMaxSettings({model_toggle: {id: button.dataset.minimaxModel, enabled}});
    toast(enabled ? 'MiniMax 模型已启用' : 'MiniMax 模型已停用', 'ok');
  }catch(error){
    toast('保存失败: ' + error.message, 'bad');
  }finally{
    controls.forEach(control => { control.disabled = false; });
  }
}

function renderApiChannelAccounts(realm){
  for(const channel of API_TEXT_CHANNELS){
    const accounts = window.API_CHANNEL_ACCOUNTS?.[channel] || [];
    const count = document.getElementById('tab' + channelDefinition(channel).control + 'Accounts');
    if(count) count.textContent = accounts.filter(account => account.enabled).length + ' / ' + accounts.length;
  }
  const section = document.getElementById('apiChannelAccountsSection');
  if(!section) return;
  const channel = channelDefinition(realm);
  section.hidden = channel?.adapter !== 'api_key';
  if(section.dataset.channel === 'loomy' && realm !== 'loomy') closeLoomyLogin();
  section.dataset.channel = realm;
  const form = document.getElementById('apiChannelAccountForm');
  if(form?.dataset.channel && form.dataset.channel !== realm){
    form.reset();
    form.hidden = true;
  }
  if(section.hidden) return;
  document.getElementById('apiChannelAccountTitle').textContent = realmLabel(realm) + ' 账号';
  document.getElementById('apiChannelAccountHelp').textContent = channel.account_help;
  const accounts = window.API_CHANNEL_ACCOUNTS?.[realm] || [];
  document.getElementById('apiChannelAccountStatus').textContent =
    accounts.length + ' 个账号 · ' + accounts.filter(a => a.enabled).length + ' 个已启用';
  renderProviderAccountCards(document.getElementById('apiChannelAccountRows'), realm, accounts);
}

function editApiChannelAccount(uid = '', channel = window.VIEW_REALM){
  if(channel === 'loomy') return openLoomyLogin(uid);
  const account = (window.API_CHANNEL_ACCOUNTS?.[channel] || []).find(row => row.uid === uid);
  const form = document.getElementById('apiChannelAccountForm');
  form.dataset.channel = channel;
  form.dataset.uid = uid;
  document.getElementById('apiChannelAccountName').value = account?.name || '';
  const key = document.getElementById('apiChannelAccountKey');
  key.value = '';
  key.placeholder = account ? '留空保留原 Key' : '';
  key.required = !account;
  form.hidden = false;
  document.getElementById('apiChannelAccountName').focus();
}

async function updateApiChannelAccount(channel, account){
  const data = await postJSON('/settings/save', {api_channel_account: {channel, account}});
  if(account.api_key || account.action === 'delete') ACCOUNT_RESOURCE_CACHE.delete(channel + ':' + account.uid);
  return applyApiAccountResult(channel, data);
}

async function applyApiAccountResult(channel, data){
  window.API_CHANNEL_ACCOUNTS = {...window.API_CHANNEL_ACCOUNTS, ...data.api_channel_accounts};
  window.updateUI();
  await refreshActiveRealm();
  if(window.VIEW_REALM === channel) await loadModels();
  if(typeof loadAgents === 'function') loadAgents();
}

async function saveApiChannelAccount(event){
  event.preventDefault();
  const form = event.currentTarget;
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try{
    await updateApiChannelAccount(form.dataset.channel, {uid: form.dataset.uid,
      name: document.getElementById('apiChannelAccountName').value.trim(),
      api_key: document.getElementById('apiChannelAccountKey').value.trim()});
    form.reset();
    form.hidden = true;
    toast('账号已保存', 'ok');
  }catch(error){
    toast('保存失败: ' + error.message, 'bad');
  }finally{
    button.disabled = false;
  }
}

function renderCodeartsSettings(cfg){
  if(!cfg) return;
  const auto = document.getElementById("setCodeartsAutoCheckin");
  if(auto) auto.checked = cfg.credits_auto_claim === true;
  const conc = document.getElementById("setCodeartsMaxConcurrent");
  if(conc) conc.value = cfg.max_concurrent || 1;
  const timeout = document.getElementById("setCodeartsTimeout");
  if(timeout) timeout.value = cfg.timeout_seconds || 30;
  const stream = document.getElementById("setCodeartsStreamTimeout");
  if(stream) stream.value = cfg.stream_timeout_seconds || 600;
  const ttl = document.getElementById("setCodeartsModelsTtl");
  if(ttl) ttl.value = cfg.models_ttl_seconds || 300;
  const state = document.getElementById("setCodeartsState");
  if(state){
    state.textContent = cfg.configured ? "(已启用)" : "(未启用)";
    state.style.color = cfg.configured ? "var(--accent2)" : "var(--dim)";
  }
  const hint = document.getElementById("setCodeartsHint");
  if(hint){
    hint.textContent = (cfg.accounts || 0) + " 个账号，"
      + (cfg.healthy || 0) + " 个健康；账号在「账号」页的 CodeArts 视图管理。";
  }
}

async function saveCodeartsSettings(btn){
  const val = id => { const el = document.getElementById(id); return el ? el.value : ""; };
  const payload = {
    credits_auto_claim: !!(document.getElementById("setCodeartsAutoCheckin") || {}).checked,
    max_concurrent: parseInt(val("setCodeartsMaxConcurrent"), 10) || 1,
    timeout_seconds: parseFloat(val("setCodeartsTimeout")) || 30,
    stream_timeout_seconds: parseFloat(val("setCodeartsStreamTimeout")) || 600,
    models_ttl_seconds: parseFloat(val("setCodeartsModelsTtl")) || 300,
  };
  if(btn) btn.disabled = true;
  try{
    const r = await postJSON("/settings/save", {codearts: payload});
    if(r && r.warning) toast(r.warning, "warn");
    else toast("CodeArts 设置已保存", "ok");
    if(r && r.codearts) renderCodeartsSettings(r.codearts);
    await refreshActiveRealm();
    window.updateUI();
  }catch(e){
    toast("保存失败: " + e.message, "bad");
  }finally{
    if(btn) btn.disabled = false;
  }
}

async function testCodeartsConnection(btn){
  if(btn) btn.disabled = true;
  try{
    const r = await postJSON("/codearts/test", {});
    toast("CodeArts 连接正常（" + ((r.models != null) ? r.models : 0) + " 个模型）", "ok");
  }catch(e){
    toast("CodeArts 连接失败: " + e.message, "bad");
  }finally{
    if(btn) btn.disabled = false;
  }
}

async function refreshActiveRealm(){
  // Refresh which exit the gateway is switched to. Deliberately does NOT touch
  // VIEW_REALM: the view is the user's choice, and an account action taken from
  // one realm's view must not throw them into the other one. Boot-time view
  // selection (including the ?view= parameter) lives in initRealm().
  try {
    const r = await getJSON("/realm");
    if(r && typeof r.current === "string") window.ACTIVE_GATEWAY_REALM = r.current;
    if(r && Array.isArray(r.options)) window.REALM_OPTIONS = r.options;
    renderLegacyRoutingSetting();
  } catch(e){}
}

async function initRealm(){
  // Boot only - the initial view follows the active exit unless the URL pins it.
  // Account actions call refreshActiveRealm() instead: reading ?view= here was
  // what moved the panel back to the other realm after 签到 / 活跃打卡, because
  // the view buttons do not rewrite the URL.
  await refreshActiveRealm();
  const query = new URLSearchParams(window.location.search);
  const viewFromUrl = query.get('view');
  window.VIEW_REALM = preferredChannel(viewFromUrl || window.ACTIVE_GATEWAY_REALM) || 'intl';
  const scope = query.get('scope') || (query.get('tab') === 'runtime' ? viewFromUrl : null);
  RUNTIME_REALM = scope && runtimeRealmAvailable(scope) ? scope : 'all';
  const limitFromUrl = query.get('limit');
  if(limitFromUrl && [10, 20, 50, 100].includes(parseInt(limitFromUrl, 10))) RECENT_LIMIT = parseInt(limitFromUrl, 10);
  window.updateUI();
}

