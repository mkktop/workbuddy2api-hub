function isAuthError(err){
  // Every 401/403 from the JSON helpers carries this message; the gate is
  // the single place that explains it, so callers stay quiet instead of
  // stacking an identical toast on top of it.
  return !!err && String(err.message) === 'unauthorized';
}

function panelStoreToken(token, remember){
  PANEL_TOKEN = token || '';
  PANEL_REMEMBER = !!remember;
  try {
    if(PANEL_REMEMBER){
      localStorage.setItem(PANEL_STORE, PANEL_TOKEN);
      sessionStorage.removeItem(PANEL_STORE);
    } else {
      sessionStorage.setItem(PANEL_STORE, PANEL_TOKEN);
      localStorage.removeItem(PANEL_STORE);
    }
    localStorage.setItem(PANEL_REMEMBER_KEY, PANEL_REMEMBER ? '1' : '0');
  } catch(e){}
}

function panelClearToken(){
  PANEL_TOKEN = '';
  try { localStorage.removeItem(PANEL_STORE); } catch(e){}
  try { sessionStorage.removeItem(PANEL_STORE); } catch(e){}
}

document.addEventListener('DOMContentLoaded',function(){
 if(location.protocol === 'http:' || location.protocol === 'https:'){
   document.querySelectorAll('#panelGate [data-login-path]').forEach(row => {
     row.querySelector('code').textContent = location.origin + row.dataset.loginPath;
     row.querySelector('button').disabled = false;
   });
 }
});
async function copyPanelEndpoint(id){
  const address = document.getElementById(id);
  const status = document.getElementById('panelEndpointCopyStatus');
  if(!address || !status) return;
  try{
    await writeClipboard(address.textContent);
    status.textContent = '已复制到剪贴板';
  } catch(e){
    status.textContent = '复制失败，请手动复制地址';
  }
}

function panelSyncRemember(){
  const el = document.getElementById('panelRemember');
  if(el) el.checked = PANEL_REMEMBER;
}

function panelRememberChanged(el){
  PANEL_REMEMBER = !!(el && el.checked);
  try { localStorage.setItem(PANEL_REMEMBER_KEY, PANEL_REMEMBER ? '1' : '0'); } catch(e){}
}

function panelNeedsLogin(){
  // 闸门的可见性有两处来源：markup 上的 display:flex，和 <head> 首帧判定加的
  // html.wb-panel-session（!important）。必须先摘掉那个类，否则闸门永远出不来
  // ——会话过期、登录失败都靠这个函数把登录框放回屏幕。
  const gate = document.getElementById('panelGate');
  document.documentElement.classList.remove('wb-panel-session');
  if(gate) gate.style.display = 'flex';
  panelSyncRemember();
  const input = document.getElementById('panelPwdInput');
  if(input){
    input.disabled = false;
    input.focus({preventScroll: true});
  }
  const submit = document.getElementById('panelLoginSubmit');
  if(submit) submit.disabled = document.getElementById('panelLoginForm')?.getAttribute('aria-busy') === 'true';
}

function panelSessionLost(){
  // The session this tab holds is no longer valid - the gateway restarted,
  // or the token expired. Drop it and stop every poller: leaving them
  // running means each tick fails, re-opens the gate and logs another 401
  // server-side, which is how a stale tab ends up filling the log.
  PANEL_READY = false;
  ACCOUNT_RESOURCE_CACHE.clear();
  stopRuntimeRefresh();
  if(window.WB_SANCTUM) window.WB_SANCTUM.sync();
  PANEL_TIMERS.forEach(t => clearInterval(t));
  PANEL_TIMERS = [];
  if(typeof stopLogPolling === 'function') stopLogPolling();
  // 「+ 添加账号 (OAuth)」弹窗里的登录轮询不在 PANEL_TIMERS 里，是它自己的一条
  // 2.5s 定时器。不清它的话：网关重启/会话过期时弹窗还开着，pollLogin 每 2.5 秒
  // 打一次 /accounts/login/poll，每次 401 又回到这里开闸门，这个标签页就会永远
  // 每 2.5 秒刷一次 401（实测 9 秒内又发 3 次，永不停止）。
  if(loginTimer){ clearInterval(loginTimer); loginTimer = null; }
  panelClearToken();
  // 账号筛选是内存态，重新登录不会刷新页面：网关重启前设的搜索词 / 状态 / 分组
  // 会原样留着，于是登录后账号列表被旧条件过滤成空（「当前禁用」区用的是未筛选
  // 名单，反而还显示账号），看起来像账号全丢了，得手动点「清除筛选」才恢复。
  // 重启后以「显示全部账号」为安全默认，清掉筛选状态与控件。
  resetAccountFilters();
  const msg = document.getElementById('panelLoginMsg');
  if(msg) msg.textContent = '会话已失效，请重新输入密码';
  panelNeedsLogin();
}

function panelHideGate(){
  // 首帧判定的类只在「复核还没回来」时有用；一旦确认已登录就清掉，
  // 让「有类 ⇔ 闸门被首帧判定隐藏」这条不变式只作用于启动阶段。
  const gate = document.getElementById('panelGate');
  document.documentElement.classList.remove('wb-panel-session');
  if(gate) gate.style.display = 'none';
  const input = document.getElementById('panelPwdInput');
  if(input){
    input.disabled = true;
    input.value = '';
  }
  const submit = document.getElementById('panelLoginSubmit');
  if(submit) submit.disabled = true;
}

async function submitPanelLogin(){
  const form = document.getElementById('panelLoginForm');
  if(form?.getAttribute('aria-busy') === 'true') return;
  const input = document.getElementById('panelPwdInput');
  const msg = document.getElementById('panelLoginMsg');
  const password = (input && input.value) || '';
  if(!password){ if(msg) msg.textContent = '请输入面板密码'; return; }
  if(msg) msg.textContent = '';
  if(location.protocol === 'file:'){
    if(msg) msg.textContent = '请通过 http://127.0.0.1:8788/ 打开面板，不要直接双击 dashboard.html';
    panelNeedsLogin();
    return;
  }
  const submit = document.getElementById('panelLoginSubmit');
  form?.setAttribute('aria-busy', 'true');
  if(submit){
    submit.disabled = true;
    submit.textContent = '登录中…';
  }
  try {
    const r = await fetch('/panel/login', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({password: password})
    });
    const data = await r.json().catch(() => ({}));
    if(!r.ok){
      if(msg) msg.textContent = (data.error && data.error.message) || '密码错误';
      // 登录失败必须保证闸门在屏幕上：带 ?pwd= 自动登录时页面不会走 bootPanel 的
      // 未认证分支，闸门若停在首帧判定的隐藏态，用户看到的是「看着已登录、其实
      // 进不去」的空看板，连重输的框都没有。
      panelNeedsLogin();
      return;
    }
    const rememberEl = document.getElementById('panelRemember');
    const remember = rememberEl ? !!rememberEl.checked : PANEL_REMEMBER;
    panelStoreToken(data.token || '', remember);
    if(input) input.value = '';
    panelHideGate();
    toast('已进入面板', 'ok');
    if(data.using_default_password){
      toast('当前是默认密码 admin，建议到「设置」里修改', 'warn');
    }
    await startDashboard();
  } catch(e) {
    if(msg) msg.textContent = '登录失败: ' + e.message;
    // 网络层失败（网关没起来、反代 502）同样要把闸门留在屏幕上。
    panelNeedsLogin();
  } finally {
    form?.removeAttribute('aria-busy');
    if(submit){
      submit.disabled = !!input?.disabled;
      submit.textContent = '进入面板';
    }
  }
}

async function panelLogout(){
  try { await postJSON('/panel/logout', {}); } catch(e) {}
  PANEL_READY = false;
  stopRuntimeRefresh();
  PANEL_TIMERS.forEach(t => clearInterval(t));
  PANEL_TIMERS = [];
  panelClearToken();
  location.reload();
}

async function bootPanel(){
  try {
    const r = await fetch('/panel/status', {cache: 'no-store', headers: authHeaders()});
    PANEL_STATUS = await r.json().catch(() => ({}));
    const label = document.getElementById('panelGatewayVersion');
    // Older backends report their running version only in the Server header.
    const server = r.headers?.get('Server') || '';
    const version = PANEL_STATUS.version || /\bwb-proxy\/([0-9][\w.+-]*)/.exec(server)?.[1];
    if(label && typeof version === 'string' && version) label.textContent = 'v' + version;
  } catch(e) { PANEL_STATUS = {}; }
  const hint = document.getElementById('panelDefaultHint');
  if(hint && PANEL_STATUS.panel_password_is_default) hint.style.display = 'block';
  const cryptoWarn = document.getElementById('panelCryptoWarning');
  if(cryptoWarn && PANEL_STATUS.crypto_ok === false) cryptoWarn.style.display = 'block';
  if(PANEL_STATUS.authenticated){
    panelHideGate();
    await startDashboard();
  } else {
    const pwdFromUrl = new URLSearchParams(window.location.search).get('pwd');
    if(pwdFromUrl){
      const input = document.getElementById('panelPwdInput');
      if(input) input.value = pwdFromUrl;
      await submitPanelLogin();
    } else {
      panelNeedsLogin();
    }
  }
}

let PANEL_READY = false;
let PANEL_TIMERS = [];
// 显示账号数据（window.ACCOUNTS）、需要 15 秒轮询跟着刷的页签：网关页（出口卡片
// 的账号数 / Key 数）、账号页、任务页（签到 / 每日活跃卡片与未完成名单）。
// 数据看板（积分历史的昵称）与设置页（Key 绑定、一键分配代理）只用名单本身，
// 启动时那一次加载与操作后的回读就够了。
function accountsTabActive(tab){
  const t = tab || currentMainTab;
  // 圣轮读取账号状态绘制节点，运行详情读取账号健康与出口余额。
  return t === 'gateway' || t === 'accounts' || t === 'tasks'
    || t === 'overview' || t === 'runtime';
}
let visHookInstalled = false;

function pollActiveDashboardPage(){
  if(!PANEL_READY || document.hidden) return;
  if(currentMainTab === 'runtime') refresh(true);
  if(currentMainTab === 'analytics'){
    loadAnalytics();
    loadAnalyticsMatrix();
  }
  applyAllTableSorts(document.querySelector('.main-page.active'));
}

async function refreshDashboardHealth(){
  const token = PANEL_TOKEN;
  let status;
  try {
    status = await getJSON('/panel/status');
  } catch(e) {}
  if(!PANEL_READY || PANEL_TOKEN !== token) return;
  if(status?.authenticated === false){ panelSessionLost(); return; }
  if(currentMainTab !== 'runtime') setGatewayStatus(!status);
}

function pollDashboardStatus(){
  if(!PANEL_READY || document.hidden) return;
  if(currentMainTab !== 'runtime') refreshDashboardHealth();
  if(currentMainTab === 'tasks') loadSchedulerStatus();
}

async function startDashboard(){
  if(PANEL_READY) return;
  PANEL_READY = true;
  // 每次进入面板都从「显示全部账号」开始。网关重启后会话丢失、重新登录并不刷新
  // 页面，内存里的旧筛选会留着把账号列表过滤成空；普通刷新时浏览器还可能把
  // <select> 的旧值恢复回 DOM。两边都清掉，状态与控件才一致。
  resetAccountFilters();
  await loadSettings(false, {deferSecondary: true});
  await initRealm();
  const initialTab = mainTabForLayout(MAIN_TABS.includes(window.__MAIN_TAB__) ? window.__MAIN_TAB__ : 'overview');
  if(initialTab === 'agents') await loadAgentsAvailability();
  else loadAgentsAvailability().then(() => window.nextSyncChrome?.());
  if(!PANEL_READY) return;
  updateRecentLimitButtons();
  switchMainTab(initialTab, {initial: true});
  // 设置和统计也需要账号昵称、Key 绑定和代理槽分配所用的名单。
  loadAccounts(false, {deferActivity: true});
  if(currentMainTab !== 'runtime') refreshDashboardHealth();
  PANEL_TIMERS.forEach(t => clearInterval(t));
  PANEL_TIMERS = [
    setInterval(pollActiveDashboardPage, 5000),
    setInterval(pollDashboardStatus, 30000),
    setInterval(() => { if(PANEL_READY && !document.hidden && accountsTabActive()) loadAccounts(true); }, 15000),
  ];
  if(!visHookInstalled){
    visHookInstalled = true;
    // 回到前台补一次：按当前所在页刷新，复用 refresh 自身的并发合并（撞上在飞
    // 的那一轮会排队补跑），所以不会与刚跑完的一轮重复。
    document.addEventListener('visibilitychange', () => {
      if(document.hidden || !PANEL_READY) return;
      pollActiveDashboardPage();
      pollDashboardStatus();
      if(accountsTabActive()) loadAccounts(true);
      if(currentMainTab === 'logs' && logAutoRefresh) fetchNewLogs(false);
    });
  }
}

/* ---- 页面区块导航 ----
   导航项完全由页面内的 section 现场生成：标题取该 section 首个 h2 的文本
   （忽略用于显示状态的 <em>），锚点 id 由标题内容哈希得到。对所有
   .main-page 生效，所以新增页面、增删区块或调整顺序都不需要改这里。 */
const PAGE_NAV_TOP_VAR = '--page-nav-top';
/* 侧栏收起状态跨页面、跨刷新共用一份 */
const PAGE_NAV_COLLAPSE_KEY = 'wb-page-nav-collapsed';
/* 只有一项的页面不给侧栏：白占一列宽度，也没什么可跳的 */
const PAGE_NAV_MIN_SECTIONS = 2;
let pageNavLock = 0;
let pageNavTimer = 0;

/* 参与导航的区块：页面内最外层的 section（嵌套的 section 属于父区块的内容，
   不单独成项），自身没被 display:none 隐藏，且带 h2 标题。判据用 computed
   display 而不是 offsetParent —— 后者在整页隐藏（切到其它标签页）时会把所有
   区块都判成不可见，导航会整个空掉。 */
function pageNavSections(page){
  if(!page || page.id === 'pageAccounts') return [];
  return Array.from(page.querySelectorAll('section')).filter(function(sec){
    if(getComputedStyle(sec).display === 'none') return false;
    if(!sec.querySelector('h2')) return false;
    for(let p = sec.parentElement; p && p !== page; p = p.parentElement){
      if(p.tagName === 'SECTION') return false;
    }
    return true;
  });
}

function pageNavLabel(section, index){
  const h2 = section.querySelector('h2');
  if(h2){
    const clone = h2.cloneNode(true);
    // em 是计数/版本这类附属标注；.page-nav-exclude 是标题里那些不该进导航的
    // 控件（例如「网关模型清单」标题里的 全选 / 全不选 / 反选 按钮）——它们
    // 只是摆在同一行，不是标题文本，混进来会让导航项和锚点 id 都带上按钮名。
    clone.querySelectorAll('em, .page-nav-exclude').forEach(el => el.remove());
    const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
    if(text) return text;
  }
  return '未命名区块 ' + (index + 1);
}

/* 由标题内容导出稳定 id：与区块顺序无关，链接可长期复用 */
function pageNavAnchorId(label, taken){
  let hash = 5381;
  for(let i = 0; i < label.length; i++) hash = ((hash << 5) + hash + label.charCodeAt(i)) >>> 0;
  const base = 'page-sec-' + hash.toString(36);
  let id = base, n = 2;
  while(taken.has(id)) id = base + '-' + (n++);
  return id;
}

/* 区块清单的指纹：只有它变了才重建导航，免得轮询重建表格时把高亮抖掉 */
function pageNavSignature(page){
  return pageNavSections(page).map(function(sec, i){ return pageNavLabel(sec, i); }).join('\u0001');
}

/* 跳转时要让开的距离：吸顶的壳顶栏，窄屏下再加上同样吸顶的导航条本身 */
function pageNavHeaderOffset(page){
  const topbar = document.getElementById('nextTopbar');
  const narrow = window.matchMedia('(max-width:860px)').matches;
  // 窄屏下二级导航条紧贴顶栏底边（见 syncPageNavOffset），不再留 14px 缝，
  // 否则内容会从两条吸顶栏之间的缝隙里穿过去。
  const base = (topbar ? topbar.offsetHeight : 68) + (narrow ? 0 : 14);
  const sidebar = page ? page.querySelector('.page-sidebar') : null;
  if(sidebar && narrow){
    return base + sidebar.offsetHeight + 10;
  }
  return base;
}

function syncPageNavOffset(){
  const topbar = document.getElementById('nextTopbar');
  const narrow = window.matchMedia('(max-width:860px)').matches;
  const top = (topbar ? topbar.offsetHeight : 68) + (narrow ? 0 : 14);
  document.documentElement.style.setProperty(PAGE_NAV_TOP_VAR, top + 'px');
}

function setActivePageNav(page, id){
  const nav = page ? page.querySelector('.page-nav') : null;
  if(!nav) return;
  nav.querySelectorAll('.page-nav-item').forEach(function(item){
    item.classList.toggle('active', !!id && item.dataset.target === id);
  });
}

function scrollToPageSection(page, id, smooth){
  const section = document.getElementById(id);
  if(!section) return;
  const top = section.getBoundingClientRect().top + window.pageYOffset - pageNavHeaderOffset(page);
  window.scrollTo({ top: Math.max(0, top), behavior: smooth === false ? 'auto' : 'smooth' });
  setActivePageNav(page, id);
  // 平滑滚动期间抑制滚动高亮，避免中途掠过其它区块把高亮抢走
  pageNavLock = Date.now() + 700;
  section.classList.add('page-nav-flash');
  setTimeout(() => section.classList.remove('page-nav-flash'), 900);
  try {
    const url = new URL(window.location.href);
    url.hash = id;
    history.replaceState(null, '', url.toString());
  } catch(e){}
}

/* 回到顶部：和区块跳转一样在平滑滚动期间抑制滚动高亮，免得中途掠过其它区块
   把高亮抢走；顺便清掉锚点，免得刷新后又落回刚才那个区块。滚完不会再触发滚动
   事件，所以高亮得自己收尾到第一项。 */
function scrollPageToTop(page){
  window.scrollTo({ top: 0, behavior: 'smooth' });
  pageNavLock = Date.now() + 700;
  const first = page ? page.querySelector('.page-nav-item') : null;
  if(first) setActivePageNav(page, first.dataset.target);
  try {
    const url = new URL(window.location.href);
    history.replaceState(null, '', url.pathname + url.search);
  } catch(e){}
}

function pageNavSpy(){
  if(Date.now() < pageNavLock) return;
  const page = document.querySelector('.main-page.active.page-nav-on');
  if(!page) return;
  const nav = page.querySelector('.page-nav');
  if(!nav) return;
  const items = Array.from(nav.querySelectorAll('.page-nav-item'));
  if(!items.length) return;
  const threshold = pageNavHeaderOffset(page) + 8;
  let activeId = items[0].dataset.target;
  for(const item of items){
    const section = document.getElementById(item.dataset.target);
    if(!section) continue;
    if(section.getBoundingClientRect().top - threshold <= 0) activeId = item.dataset.target;
    else break;
  }
  // 滚到底时高亮最后一项，否则末尾区块永远点不亮
  if(window.innerHeight + window.pageYOffset >= document.documentElement.scrollHeight - 4){
    activeId = items[items.length - 1].dataset.target;
  }
  setActivePageNav(page, activeId);
}

/* 滚动高亮：滚动事件本身已按帧节流，这里不再叠一层 requestAnimationFrame
   （后台标签页会挂起 rAF，反而让高亮停在旧位置）。 */
function onPageNavScroll(){
  pageNavSpy();
}

function pageNavCollapsedPref(){
  try { return localStorage.getItem(PAGE_NAV_COLLAPSE_KEY) === '1'; } catch(e){ return false; }
}

/* 收起与否只体现为页面上的一个类，样式和窄屏回退都由 CSS 决定；按钮的
   文字/标题跟着状态走，收起后它就是唯一的入口。 */
function applyPageNavCollapse(page, collapsed){
  if(!page) return;
  page.classList.toggle('page-nav-collapsed', !!collapsed);
  const btn = page.querySelector('.page-sidebar-toggle');
  if(!btn) return;
  const label = collapsed ? '展开本页导航' : '收起本页导航';
  btn.textContent = collapsed ? '»' : '«';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
}

function togglePageNavCollapse(page){
  const collapsed = !page.classList.contains('page-nav-collapsed');
  try { localStorage.setItem(PAGE_NAV_COLLAPSE_KEY, collapsed ? '1' : '0'); } catch(e){}
  applyPageNavCollapse(page, collapsed);
}

function initPageNav(page){
  if(!page || page.id === 'pageSettings') return;
  syncPageNavOffset();
  const sections = pageNavSections(page);
  const signature = pageNavSignature(page);
  let sidebar = page.querySelector('.page-sidebar');

  // 区块不足两项（例如日志页只有一个视图）就不给侧栏，页面保持单栏
  if(sections.length < PAGE_NAV_MIN_SECTIONS){
    if(sidebar) sidebar.remove();
    page.classList.remove('page-nav-on', 'page-nav-collapsed');
    delete page.dataset.pageNavSignature;
    return;
  }
  // 清单没变就不动 DOM，保留现有高亮
  if(sidebar && page.dataset.pageNavSignature === signature) return;

  const taken = new Set(Array.from(document.querySelectorAll('[id]')).map(el => el.id));
  const anchors = [];
  sections.forEach(function(section, i){
    const label = pageNavLabel(section, i);
    let id = section.id;
    if(!id){
      id = pageNavAnchorId(label, taken);
      section.id = id;
    }
    taken.add(id);
    anchors.push({ id: id, label: label });
  });

  // 重建时保留原来的高亮，别因为一次重建就闪回第一项
  const prevActive = sidebar ? sidebar.querySelector('.page-nav-item.active') : null;
  const prevTarget = prevActive ? prevActive.dataset.target : null;

  // 内容整体包一层：grid 里只剩「侧栏 + 内容」两项，侧栏才跨得满整个内容区，
  // 区块之间的间距也不会被网格行间距再叠一次。
  let body = page.querySelector('.page-nav-body');
  if(!body){
    body = document.createElement('div');
    body.className = 'page-nav-body';
    Array.from(page.children).forEach(function(el){ if(el !== sidebar) body.appendChild(el); });
    page.appendChild(body);
  }

  if(!sidebar){
    sidebar = document.createElement('aside');
    sidebar.className = 'page-sidebar';
    sidebar.setAttribute('aria-label', '本页区块导航');
    page.insertBefore(sidebar, page.firstChild);
  }
  sidebar.textContent = '';
  const head = document.createElement('div');
  head.className = 'page-sidebar-head';
  const title = document.createElement('div');
  title.className = 'page-sidebar-title';
  title.textContent = '本页导航';
  head.appendChild(title);
  const collapseBtn = document.createElement('button');
  collapseBtn.type = 'button';
  collapseBtn.className = 'page-sidebar-toggle';
  collapseBtn.addEventListener('click', function(){ togglePageNavCollapse(page); });
  head.appendChild(collapseBtn);
  sidebar.appendChild(head);
  applyPageNavCollapse(page, pageNavCollapsedPref());

  // 排在区块清单之外：它不是一个区块，不参与高亮与滚动侦测；窄屏下也就能
  // 留在横向胶囊行的左端，不跟着一起滚走。
  const toTop = document.createElement('button');
  toTop.type = 'button';
  toTop.className = 'page-nav-top';
  toTop.textContent = '↑ 回到顶部';
  toTop.title = '回到顶部';
  toTop.addEventListener('click', function(){ scrollPageToTop(page); });
  sidebar.appendChild(toTop);

  const nav = document.createElement('nav');
  nav.className = 'page-nav';
  anchors.forEach(function(a){
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'page-nav-item';
    btn.dataset.target = a.id;
    btn.textContent = a.label;
    btn.title = a.label;
    btn.addEventListener('click', function(){ scrollToPageSection(page, a.id); });
    nav.appendChild(btn);
  });
  sidebar.appendChild(nav);

  page.classList.add('page-nav-on');
  page.dataset.pageNavSignature = signature;

  if(!window.__pageNavBound){
    window.__pageNavBound = true;
    window.addEventListener('scroll', onPageNavScroll, { passive: true });
    window.addEventListener('resize', function(){
      syncPageNavOffset();
      initPageNav(document.querySelector('.main-page.active'));
      onPageNavScroll();
    });
  }
  observePageNav();
  const keep = prevTarget && anchors.some(function(a){ return a.id === prevTarget; });
  setActivePageNav(page, keep ? prevTarget : anchors[0].id);
  onPageNavScroll();
}

/* 区块在运行时可能增删或整块显隐（例如国内版的成长任务区块），让导航跟上，
   免得侧栏停在旧清单上。只盯当前页：非当前页的变化在切过去时由 initPageNav()
   重算，没必要在后台一直扫。 */
function refreshPageNav(){
  pageNavTimer = 0;
  initPageNav(document.querySelector('.main-page.active'));
}

function observePageNav(){
  if(window.__pageNavObserved || typeof MutationObserver === 'undefined') return;
  window.__pageNavObserved = true;
  const schedule = function(records){
    // 导航自身重建/改高亮引起的变更不必再算一遍，否则滚动时会自激
    if(records && records.every(function(r){
      const el = r.target;
      return el && el.closest && el.closest('.page-sidebar');
    })) return;
    if(pageNavTimer) clearTimeout(pageNavTimer);
    pageNavTimer = setTimeout(refreshPageNav, 200);
  };
  new MutationObserver(schedule).observe(document.body, {
    childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class'],
  });
}

/* 带 #锚点 打开时直接落到对应区块 */
function restorePageNavHash(){
  const page = document.querySelector('.main-page.active.page-nav-on') || document.querySelector('#pageSettings.active');
  if(!page) return;
  const id = (window.location.hash || '').slice(1);
  if(!id) return;
  // 被隐藏的区块不进导航，也不该作为锚点落点（否则会滚到一个不可见的位置）
  const navigable = pageNavSections(page).some(function(s){ return s.id === id; });
  if(navigable) scrollToPageSection(page, id, false);
}

// ==== 账号区折叠开始 ====
// 折叠纯粹是呈现：账号轮询（loadAccounts）、realm 切换、签到/启用停用等逻辑
// 都不碰这里，所以收起之后它们照常跑，也不会把区域顶开。偏好存在服务端的
// accounts/settings.json（accounts_collapsed），不用 localStorage。
let _accountsCollapsed = false;

function accountsSectionBody(){
  return document.getElementById('accountsBody');
}

// 唯一的写入口：aria-expanded、正文的 collapsed 类与内存状态一起改，
// 三者不可能不同步。
function applyAccountsCollapsed(collapsed){
  _accountsCollapsed = collapsed === true;
  const body = accountsSectionBody();
  const btn = document.getElementById('accountsToggle');
  if(body) body.classList.toggle('collapsed', _accountsCollapsed);
  if(btn) btn.setAttribute('aria-expanded', _accountsCollapsed ? 'false' : 'true');
  return _accountsCollapsed;
}

function accountsCollapsed(){
  return _accountsCollapsed;
}

// 显式选择走既有的 settings save 通道（一个键的 patch，不动别的设置）。
async function toggleAccountsSection(evt){
  if(evt && evt.preventDefault) evt.preventDefault();
  const next = !_accountsCollapsed;
  applyAccountsCollapsed(next);
  try {
    await postJSON('/settings/save', {accounts_collapsed: next});
  } catch(e) {
    toast('折叠状态保存失败: ' + e.message, 'bad');
  }
}
// ==== 账号区折叠结束 ====

// ==== 顶部页签显示开始 ====
// 顶部页签的显隐偏好。清单不写死：按侧栏导航（#nextNav）里现有的入口现场生成，上游以后
// 增删页面这里自动跟上，不必同步改这份代码。
// 偏好存在服务端（accounts/settings.json 的 hidden_pages），与账号区折叠、
// 「(切换前)」行是同一套通道，换浏览器、重启服务都记得，不用 localStorage。

/* 「设置」固定保留：它是这个开关自己的入口，收起来之后面板里再没有别的地方能把它
   放回来。其余页面都能自由选择。 */
const PAGE_KEEP_VISIBLE = 'settings';
/* 页签 key 直接取侧栏按钮的 data-next-tab，与 nextGo() 和启动脚本是同一套命名。 */
/* 页面 key 的合法形状，与 wb_settings.PAGE_KEY_RE 一致 */
const PAGE_KEY_SHAPE = /^[a-z][a-z0-9_-]{0,31}$/;

let _hiddenPages = [];

function navPageRows(){
  const nav = document.querySelector('#nextNav');
  if(!nav) return [];
  const rows = [];
  Array.from(nav.querySelectorAll('[data-next-tab]')).forEach(function(btn){
    const key = btn.getAttribute('data-next-tab');
    if(!key) return;
    if(!key) return;
    rows.push({
      key: key,
      btn: btn,
      page: document.getElementById('page' + key.charAt(0).toUpperCase() + key.slice(1)),
    });
  });
  return rows;
}

/* 清单上的标签按页签 key 查表：侧栏按钮的第一个子节点是 SVG 前的换行空白，
   读按钮文案拿不到东西。写的是中文原文，插进设置页后由面板自己的 i18n 观察者
   翻译，切语言时也跟着 restore/walk 走，不用在这里额外重建一次。 */
const NAV_PAGE_LABELS = {
  overview: '总览', chat: '对话', runtime: '运行详情', gateway: '网关', accounts: '账号', api: '接口', analytics: '用量',
  tasks: '自动化任务', agents: '智能体', media: '媒体', settings: '设置', logs: '日志'
};

function navPageLabel(row){
  return NAV_PAGE_LABELS[row.key] || row.key;
}

function hiddenPages(){
  return _hiddenPages.slice();
}

/* 「设置」固定可见，所以一定有结果；真到了没有可见页面那一步，退回网关页。 */
function firstVisiblePage(){
  const rows = navPageRows();
  for(let i = 0; i < rows.length; i++){
    const key = rows[i].key;
    if(mainTabForLayout(key) === key && !pageHidden(key)) return key;
  }
  return 'gateway';
}

/* 这一页是否被收起。判断散在六个地方，两个方向写反一次就是「点一下收起来、
   再点一下还是收起来」，收进这里只留一处。 */
function pageHidden(key){
  return _hiddenPages.indexOf(key) >= 0;
}

/* 服务端下发的清单照单收下，但仍过一遍归一化：手改过的文件、将来的客户端或上游
   新增的页面都可能带来这里不认识的 key，不认识的忽略即可。「设置」无论从哪个来源
   来都不收起——不这样兜底，手改 settings.json 就能把面板唯一的入口关掉。
   归一化口径与 wb_settings._clean_page_keys 对齐（形状、去重、丢掉「设置」），
   免得两边记的清单不是一回事；条数上限只在服务端，面板一次最多提交自己那几个页签。 */
function normaliseHiddenPages(hidden){
  if(!Array.isArray(hidden)) return [];
  const out = [];
  hidden.forEach(function(key){
    if(typeof key !== 'string') return;
    const page = key.trim();
    if(!PAGE_KEY_SHAPE.test(page) || page === PAGE_KEEP_VISIBLE) return;
    if(out.indexOf(page) >= 0) return;
    out.push(page);
  });
  return out;
}

/* 唯一写内存状态的入口：页签按钮、页面容器与设置页的勾选框一起改，三者不可能不同步。 */
function applyHiddenPages(hidden){
  _hiddenPages = normaliseHiddenPages(hidden);
  navPageRows().forEach(function(row){
    const off = pageHidden(row.key);
    // 用 hidden 属性而不是内联 display：「智能体配置」不可用时也是自己改 display
    // 收起来的，两套机制各管各的，谁都不会把对方放出来。
    row.btn.hidden = off;
    if(row.page) row.page.hidden = off;
  });
  // 当前所在页被收起来了（书签、上次停留的页签）就退到第一个还看得见的页面，
  // 免得停在一个顶部没有任何入口的页面上。「设置」固定可见，所以一定有落点。
  if(pageHidden(currentMainTab)) switchMainTab(firstVisiblePage());
  renderPageVisibility();
  return _hiddenPages;
}

function pageVisibilityBox(list, key){
  const items = Array.from(list.children);
  for(let i = 0; i < items.length; i++){
    const box = items[i].firstElementChild;
    if(box && box.dataset && box.dataset.pageKey === key) return box;
  }
  return null;
}

function pageVisibilityItem(row){
  const item = document.createElement('label');
  item.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:13px;min-height:32px;cursor:pointer';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.style.cssText = 'width:16px;height:16px';
  box.dataset.pageKey = row.key;
  box.disabled = (row.key === PAGE_KEEP_VISIBLE);
  if(box.disabled) item.title = '「设置」是页面显示开关自己的入口，收起来就放不回去了，固定保留。';
  box.addEventListener('change', function(){ togglePageVisibility(row.key); });
  const text = document.createElement('span');
  text.textContent = navPageLabel(row);
  item.appendChild(box);
  item.appendChild(text);
  return item;
}

/* 重建只在清单变了的时候做：其余情况只同步勾选状态，免得每次 loadSettings 都把
   焦点和滚动位置抖掉。指纹的写法与侧栏导航的 pageNavSignature 一致。 */
function renderPageVisibility(){
  const list = document.getElementById('setPagesList');
  if(!list) return;
  const rows = navPageRows();
  const stamp = rows.map(function(row){ return row.key + '\u0001' + navPageLabel(row); }).join('\u0002');
  if(list.dataset.pagesStamp !== stamp){
    while(list.firstChild) list.removeChild(list.firstChild);
    rows.forEach(function(row){ list.appendChild(pageVisibilityItem(row)); });
    list.dataset.pagesStamp = stamp;
  }
  rows.forEach(function(row){
    const box = pageVisibilityBox(list, row.key);
    if(box) box.checked = !pageHidden(row.key);
  });
  const state = document.getElementById('setPagesState');
  if(state){
    const shown = rows.length - _hiddenPages.length;
    state.textContent = _hiddenPages.length ? ('(显示 ' + shown + '/' + rows.length + ')') : '(全部显示)';
    state.style.color = _hiddenPages.length ? 'var(--warn)' : 'var(--dim)';
  }
}

/* 显式选择走既有的 settings save 通道（一个键的 patch，不动别的设置）。 */
async function togglePageVisibility(key){
  const before = _hiddenPages.slice();
  const next = before.filter(function(k){ return k !== key; });
  if(before.indexOf(key) < 0) next.push(key);
  applyHiddenPages(next);
  try {
    const res = await postJSON('/settings/save', {hidden_pages: next});
    // 服务端会丢掉不合法的 key，以它存的为准，免得两边记的不是一回事
    if(res && Array.isArray(res.hidden_pages)) applyHiddenPages(res.hidden_pages);
  } catch(e) {
    applyHiddenPages(before);
    toast('页面显示设置保存失败: ' + e.message, 'bad');
  }
}
// ==== 顶部页签显示结束 ====

// ==== 媒体能力（生图 / 生视频）开始 ====
// 说明：这里只做两件事——把设置回填/提交，以及在「媒体」页画两张只读表。
// 生图与生视频的**花钱判断全在服务端**（开关、每分钟次数、每日积分、余额、日限额、
// 队列上限），前端不做任何预估，避免"面板说可以、服务端拒了"这种自相矛盾。
const MEDIA_STATUS_LABEL = {
  queued: '排队中', in_progress: '生成中', running: '生成中',
  completed: '已完成', failed: '失败'
};
const MEDIA_STATUS_BADGE = {
  queued: 's', in_progress: 'warn', running: 'warn',
  completed: 'ok', failed: 'bad'
};

function applyMediaSettings(media, settings){
  const cfg = media || {};
  const all = settings || {};
  const rate = document.getElementById('setMediaImageRate');
  if(rate && cfg.image_max_per_minute != null) rate.value = cfg.image_max_per_minute;
  const seconds = document.getElementById('setMediaVideoSeconds');
  if(seconds && cfg.video_max_seconds != null) seconds.value = cfg.video_max_seconds;
  const credits = document.getElementById('setMediaDailyCredits');
  if(credits && cfg.daily_credits_per_key != null) credits.value = cfg.daily_credits_per_key;
  const conc = document.getElementById('setMediaVideoConcurrency');
  if(conc && cfg.video_concurrency != null) conc.value = cfg.video_concurrency;
  const tts = document.getElementById('setTtsEnabled');
  if(tts && all.tts_enabled != null) tts.checked = all.tts_enabled === true;
  const asr = document.getElementById('setAsrEnabled');
  if(asr && all.asr_enabled != null) asr.checked = all.asr_enabled === true;
  const state = document.getElementById('setMediaState');
  if(state){
    state.textContent = '(始终开启)';
    state.style.color = 'var(--accent2)';
  }
}

async function saveMediaConfig(btn){
  const num = (id, fallback) => {
    const el = document.getElementById(id);
    const value = el ? Number(el.value) : NaN;
    return Number.isFinite(value) ? value : fallback;
  };
  const payload = {
    media: {
      image_max_per_minute: num('setMediaImageRate', 6),
      video_max_seconds: num('setMediaVideoSeconds', 15),
      daily_credits_per_key: num('setMediaDailyCredits', 0),
      video_concurrency: num('setMediaVideoConcurrency', 3)
    },
    tts_enabled: !!(document.getElementById('setTtsEnabled') || {}).checked,
    asr_enabled: !!(document.getElementById('setAsrEnabled') || {}).checked
  };
  if(btn) btn.disabled = true;
  try{
    const res = await postJSON('/settings/save', payload);
    if(res) applyMediaSettings(res.media, res);
    toast('媒体设置已保存');
    loadSettings();
  }catch(e){
    toast('保存失败: ' + e.message, 'bad');
  }finally{
    if(btn) btn.disabled = false;
  }
}

async function loadMediaPage(){
  loadMediaModels();
  loadMediaTasks();
}

// 读取状态的小字（读取中 / 已开启 / 失败）：只换类，不写内联颜色。
function setMediaState(el, text, tone){
  if(!el) return;
  el.textContent = text;
  el.classList.remove('state-ok', 'state-warn', 'state-bad', 'state-dim');
  if(tone) el.classList.add('state-' + tone);
}

async function loadMediaModels(force){
  const box = document.getElementById('mediaModelsList');
  const state = document.getElementById('mediaModelsState');
  if(!box) return;
  setMediaState(state, '(读取中…)', 'dim');
  try{
    const data = await getJSON('/v1/media/models');
    const models = (data && data.models) || [];
    setMediaState(state, '(' + models.length + ' 个 · ' + (data.realm || '-')
      + (data.enabled ? ' · 已开启' : ' · 未开启') + ')', data.enabled ? 'ok' : 'warn');
    if(!models.length){
      box.innerHTML = '<div class="empty">该区目录里没有媒体模型——账号可能没有生图 / 生视频权限。</div>';
      return;
    }
    box.innerHTML = '<table><thead><tr><th>模型</th><th>能力</th><th>时长</th>'
      + '<th>分辨率</th><th>比例</th><th>prompt 上限</th></tr></thead><tbody>'
      + models.map(m => {
          const g = m.videoGeneration || {};
          const tags = (m.tags || []).map(t => {
            const label = {'text-to-image': '文生图', 'image-to-image': '改图',
                           'text-to-video': '文生视频', 'image-to-video': '图生视频'}[t];
            return '<span class="badge s mini">' + esc(label || t) + '</span>';
          }).join(' ');
          const span = (g.minSeconds != null && g.maxSeconds != null)
            ? (g.minSeconds + '–' + g.maxSeconds + ' 秒') : '-';
          const res = (g.resolutions || []).length ? g.resolutions.join(' / ') : '-';
          const ratios = (g.aspectRatios || []).length ? g.aspectRatios.join(' / ') : '-';
          const prompt = g.maxPromptLength != null ? (g.maxPromptLength + ' 字符') : '-';
          return '<tr><td class="mono">' + esc(m.id) + '</td>'
               + '<td>' + tags + '</td><td>' + esc(span) + '</td>'
               + '<td class="mono">' + esc(res) + '</td>'
               + '<td class="mono">' + esc(ratios) + '</td>'
               + '<td>' + esc(prompt) + '</td></tr>';
        }).join('')
      + '</tbody></table>';
  }catch(e){
    setMediaState(state, '(读取失败)', 'bad');
    box.innerHTML = '<div class="empty is-error">' + esc(e.message) + '</div>';
  }
}

async function loadMediaTasks(force){
  const box = document.getElementById('mediaTasksList');
  const state = document.getElementById('mediaTasksState');
  if(!box) return;
  setMediaState(state, '(读取中…)', 'dim');
  try{
    const data = await getJSON('/v1/media/tasks?limit=50');
    const tasks = (data && data.tasks) || [];
    const stats = (data && data.stats) || {};
    {
      const pending = stats.pending || 0;
      setMediaState(state, '(' + tasks.length + ' 条' + (pending ? ' · ' + pending + ' 条进行中' : '') + ')', 'dim');
    }
    if(!tasks.length){
      box.innerHTML = '<div class="empty">还没有任务。生视频提交成功后会出现在这里。</div>';
      return;
    }
    box.innerHTML = '<table><thead><tr><th>任务</th><th>状态</th><th>模型</th>'
      + '<th>时长</th><th>花费</th><th>提交时间</th><th>操作</th></tr></thead><tbody>'
      + tasks.map(t => {
          const label = MEDIA_STATUS_LABEL[t.status] || t.status;
          const badge = MEDIA_STATUS_BADGE[t.status] || 's';
          const when = t.created_at ? new Date(t.created_at * 1000).toLocaleString() : '-';
          const credit = (t.credit != null) ? (t.credit + ' 积分') : '-';
          const span = t.seconds ? (t.seconds + ' 秒') : '-';
          let action = '-';
          if(t.url){
            action = '<a href="' + esc(t.url) + '" target="_blank" rel="noopener">下载</a>';
          }else if(t.status === 'queued'){
            action = '<a href="#" data-media-task="' + esc(t.id)
              + '" onclick="cancelMediaTask(this);return false">取消</a>';
          }
          let tip = '';
          if(t.error && (t.error.code || t.error.message)){
            // 一行省略 + title 看全文：失败原因可能有整段上游原文，
            // 直接铺开会把整行撑得很高，后面的表格就对不齐了。
            const full = t.error.message || '';
            tip = '<div class="media-task-error" title="' + esc(full) + '">' + esc(full) + '</div>';
          }
          return '<tr><td class="mono">' + esc(t.id) + '</td>'
               + '<td><span class="badge ' + badge + '">' + esc(label) + '</span>' + tip + '</td>'
               + '<td class="mono">' + esc(t.model || '-') + '</td>'
               + '<td>' + esc(span) + '</td><td>' + esc(credit) + '</td>'
               + '<td>' + esc(when) + '</td><td>' + action + '</td></tr>';
        }).join('')
      + '</tbody></table>'
      + '<div class="media-stats">'
      + '排队 ' + (stats.queue_depth || 0) + ' 条 · 进行中 ' + (stats.pending || 0)
      + ' 条 · 共持有 ' + (stats.total || 0) + ' 条。失败的任务请展开看原因：'
      + '「invalid_request」没扣积分可以改参数重试，「upstream_error / task_lost」可能已经扣过费。</div>';
  }catch(e){
    setMediaState(state, '(读取失败)', 'bad');
    box.innerHTML = '<div class="empty is-error">' + esc(e.message) + '</div>';
  }
}

async function cancelMediaTask(trigger){
  const taskId = (trigger && trigger.getAttribute)
    ? trigger.getAttribute('data-media-task') : trigger;
  if(!taskId){ toast('缺少任务 id', 'bad'); return; }
  try{
    const res = await postJSON('/v1/videos/' + encodeURIComponent(taskId) + '/cancel', {});
    if(res && res.status) toast('已取消（本地轮询已停止）');
    else toast('取消请求已发送');
    loadMediaTasks();
  }catch(e){
    toast('取消失败: ' + e.message, 'bad');
  }
}
// ==== 媒体能力结束 ====


/* 内容入口（模型目录 / 请求记录）各自成页：直接切过去，不再在同一页里切视图。 */
function shellGo(tab){
  // nextGo 还负责收起手机端的抽屉与「更多」面板；没有壳节点（测试沙箱）时只切页。
  if(document.querySelector('#nextShell') && typeof window.nextGo === 'function') window.nextGo(tab);
  else switchMainTab(tab);
}
function openModelCatalog(){
  shellGo('gateway');
  window.scrollTo({top: 0, behavior: 'smooth'});
}
function openRecentRequests(){
  shellGo('runtime');
  window.scrollTo({top: 0, behavior: 'smooth'});
}

// ==== 面板窗口限高开始 ====
// 每个窗口（区块 + 日志终端）超过限高时在窗口内部滚动、标题行吸顶，整页不再被
// 单个窗口拉长。限高存在服务端（accounts/settings.json 的 section_max_height，
// 0 = 不限），这里只负责把它落到 CSS 变量与 body 类上：CSS 那三条规则全部挂在
// body.win-capped 之下，没挂类时版式与从前逐像素一致。loadSettings 每次都按服务端
// 存的值重放一遍，所以多个标签页之间不会各说各话。
function applyWinMaxHeight(px){
  const value = Number(px);
  const on = Number.isFinite(value) && value > 0;
  const root = document.documentElement;
  if(on) root.style.setProperty('--win-max-h', Math.round(value) + 'px');
  else root.style.removeProperty('--win-max-h');
  document.body.classList.toggle('win-capped', on);
  const state = document.getElementById('setWinMaxHeightState');
  if(state) state.textContent = on ? ('(当前 ' + Math.round(value) + 'px)') : '(不限)';
  return on;
}

async function saveWinMaxHeight(btn){
  const el = document.getElementById('setWinMaxHeight');
  // 空值必须显式拦下：Number('') 是 0，放过去就是「清空输入框」静默把限高关掉。
  const raw = el ? String(el.value) : '';
  const value = Number(raw);
  if(raw.trim() === '' || !Number.isFinite(value) || value < 0){
    toast('请填写 0 或正数（像素）', 'warn'); return;
  }
  if(btn) btn.disabled = true;
  try {
    const res = await postJSON('/settings/save', {section_max_height: Math.round(value)});
    // 回包里的才是服务端最终存下的（超上限会被夹到 4000），按它重放。
    const stored = res && res.section_max_height !== undefined
      ? Number(res.section_max_height) : Math.round(value);
    applyWinMaxHeight(stored);
    toast(stored > 0 ? ('已限高：窗口最高 ' + stored + 'px') : '已取消窗口限高（不限）', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}
// ==== 面板窗口限高结束 ====

function applyOutboundTlsStatus(tls){
  const info = (tls && typeof tls === 'object') ? tls : {};
  const put = (id, value) => {
    const node = document.getElementById(id);
    if(node) node.textContent = (value === undefined || value === null || value === '') ? '-' : String(value);
  };
  const state = document.getElementById('setOutboundTlsState');
  if(state) state.textContent = tls ? '(只读)' : '(不可用)';
  put('setOutboundTlsMode', info.requested_mode || '-');
  put('setOutboundTlsBridge', info.bridge_state || '-');
  put('setOutboundTlsRoute', info.last_route || '-');
  const reason = info.last_fallback_reason || '';
  put('setOutboundTlsFallback', reason || '-');
  put('setOutboundTlsRetry', info.auto_retry_available ? '可用' : '不可用');
  const when = document.getElementById('setOutboundTlsWhen');
  if(when) when.textContent = info.last_fallback_at
    ? ('最近回退时间：' + info.last_fallback_at) : '';
}

