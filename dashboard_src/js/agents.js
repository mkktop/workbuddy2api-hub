function agentClients(){
  const d = AGENTS_DATA || {};
  return d.clients || d.agents || [];
}

/* Which exit the one-click config should read its model list from.

   The picked key wins: a key bound to an exit is a hard runtime constraint
   (`_request_realm` puts the key above the global switch), so the models
   written into the client have to be the ones that key can actually call -
   otherwise the first request comes back 400 from `_cross_realm_error`.

   Only when the key has no binding do we fall back to the current view.
   `codearts` has no agent catalogue, so it maps to `intl`.

   The realm has to come from here rather than from the server: the panel
   calls /agents with its session token, and that path never resolves an API
   key, so `_key_realm()` is always empty on the server side. */
function agentRequestRealm(){
  const keySel = document.getElementById('agentKeySelect');
  const keyId = keySel ? keySel.value : '';
  if(keyId){
    const k = (AGENT_KEYS || []).find(x => String(x.id) === String(keyId));
    const kr = k && k.realm;
    if(Object.hasOwn(CHANNEL_INPUTS, kr)) return kr;
  }
  const v = window.VIEW_REALM || 'intl';
  return Object.hasOwn(CHANNEL_INPUTS, v) ? v : 'intl';
}

let agentLoadGeneration = 0;
let agentLoadedQuery = '';

function agentCatalogQuery(){
  const keyId = document.getElementById('agentKeySelect')?.value;
  const query = new URLSearchParams({realm: agentRequestRealm()});
  if(keyId) query.set('key_id', keyId);
  return query.toString();
}

async function loadAgents(showToast){
  const generation = ++agentLoadGeneration;
  const query = agentCatalogQuery();
  const modelSelect = document.getElementById('agentModelSelect');
  if(agentLoadedQuery !== query){
    agentLoadedQuery = '';
    if(modelSelect){
      modelSelect.disabled = true;
      modelSelect.innerHTML = '<option value="">正在加载模型…</option>';
    }
  }
  const state = document.getElementById('agentDetectState');
  if(state){ state.textContent = '(检测中...)'; state.style.color = 'var(--dim)'; }
  try {
    // 带上出口：后端据此挑目录，否则下拉框永远跟着「默认出口」走，切到国际版
    // 视图、或把 Key 绑成国际版，都拿不到国际版模型。
    const data = await getJSON('/agents?' + query);
    if(generation !== agentLoadGeneration) return;
    AGENTS_DATA = data || {};
    AGENT_MODELS = AGENTS_DATA.models || [];
    AGENT_KEYS = AGENTS_DATA.keys || AGENTS_DATA.api_keys || [];
    renderAgentConnForm();
    if(agentCatalogQuery() !== query) return loadAgents(showToast);
    agentLoadedQuery = query;
    if(modelSelect) modelSelect.disabled = false;
    renderAgentCards();
    renderAgentManualUrls();
    if(state){
      // 计数必须按卡片自己的判定来数（agentStatusBadge 认 installed / detected），
      // 否则会出现「5 张卡片、标题 4 个」的错位（issue #250）：卡片列表是全部
      // 支持的客户端，检测到的只是其中一部分，两个数字都写出来。
      const clients = agentClients();
      const found = clients.filter(c => c.installed || c.detected).length;
      state.textContent = clients.length > found
        ? '(已检测到 ' + found + ' / 共 ' + clients.length + ' 个)'
        : '(已检测到 ' + found + ' 个)';
      state.style.color = found ? 'var(--accent2)' : 'var(--dim)';
    }
    if(showToast) toast('客户端检测完成', 'ok');
  } catch(e) {
    if(generation !== agentLoadGeneration) return;
    if(modelSelect && !agentLoadedQuery) modelSelect.innerHTML = '<option value="">模型清单加载失败</option>';
    if(state){ state.textContent = '(加载失败)'; state.style.color = 'var(--bad)'; }
    if(!isAuthError(e)) toast('智能体列表加载失败: ' + e.message, 'bad');
  }
}

function renderAgentConnForm(){
  // 网关地址：只在用户还没改过时填默认值，避免刷新把用户编辑冲掉。
  const baseInput = document.getElementById('agentBaseUrl');
  if(baseInput && !baseInput.dataset.touched){
    const def = (AGENTS_DATA && AGENTS_DATA.gateway && AGENTS_DATA.gateway.base_url)
      || (location.origin + '/v1');
    baseInput.value = def;
  }
  const keySel = document.getElementById('agentKeySelect');
  if(keySel){
    const prev = keySel.value;
    let html = '<option value="">全局 API Key</option>';
    AGENT_KEYS.forEach(k => {
      const id = k.id != null ? String(k.id) : '';
      const name = k.name || id || 'Key';
      html += '<option value="' + esc(id) + '"' + (k.enabled === false ? ' disabled' : '')
        + '>' + esc(name) + (k.realm ? ' (' + esc(realmLabel(k.realm)) + ')' : '') + '</option>';
    });
    keySel.innerHTML = html;
    if(prev && keySel.querySelector('option[value="' + prev.replace(/"/g, '\\"') + '"]')) keySel.value = prev;
  }
  // 目录跟着出口走，标题旁标一下当前取的是哪个版本的目录，避免「以为在配
  // 国际版、实际拿的是国内版清单」这种看不见的错位。
  const realmHint = document.getElementById('agentModelRealmHint');
  if(realmHint){
    const r = (AGENTS_DATA && AGENTS_DATA.realm) || agentRequestRealm();
    const extra = [...new Set(AGENT_MODELS.map(m => m?.route_realm).filter(channel => channel && channel !== r))];
    realmHint.textContent = '（' + [realmLabel(r) + '目录', ...extra.map(realmLabel)].join(' · ') + '）';
  }
  const modelSel = document.getElementById('agentModelSelect');
  if(modelSel){
    const prev = modelSel.value;
    let html = '<option value="">(不指定模型)</option>';
    AGENT_MODELS.forEach(m => {
      const id = String((typeof m === 'string' ? m : (m.id || m.model || '')) || '');
      if(!id) return;
      // 只列「网关模型清单」里勾选的模型：一键配置只写这份清单，下拉里出现
      // 没勾选的模型会让用户以为它也会被写进去。
      if(!isSavedModelPicked(id)) return;
      const cw = (typeof m === 'object' && m) ? (m.context_window || m.contextWindow || 0) : 0;
      const label = id + (cw ? ' (' + fmt(cw) + ' ctx)' : '');
      html += '<option value="' + esc(id) + '">' + esc(label) + '</option>';
    });
    modelSel.innerHTML = html;
    if(prev && modelSel.querySelector('option[value="' + prev.replace(/"/g, '\\"') + '"]')) modelSel.value = prev;
  }
}

function renderAgentManualUrls(){
  const origin = location.origin;
  const openAIEl = document.getElementById('agentOpenAIUrl');
  const anthEl = document.getElementById('agentAnthropicUrl');
  if(openAIEl) openAIEl.textContent = origin + '/v1';
  if(anthEl) anthEl.textContent = origin; // Anthropic 客户端的 Base URL 不带 /v1 前缀
}

async function copyAgentUrl(elId, btn){
  const el = document.getElementById(elId);
  const text = el ? el.textContent : '';
  if(!text){ toast('没有可复制的内容', 'warn'); return; }
  try {
    await writeClipboard(text);
    if(btn){
      const old = btn.textContent;
      btn.textContent = '已复制';
      setTimeout(() => { btn.textContent = old; }, 1600);
    }
    toast('已复制到剪贴板', 'ok');
  } catch(e) {
    toast('复制失败: ' + e.message, 'bad');
  }
}

function agentProtocolLabel(p){
  return p === 'anthropic' ? 'Anthropic Messages' : 'OpenAI 兼容';
}

function agentStatusBadge(c){
  if(c.applied) return '<span class="badge ok">已配置</span>';
  if(c.installed || c.detected) return '<span class="badge s">已检测到</span>';
  return '<span class="badge off">未检测到</span>';
}

function renderAgentCards(){
  const grid = document.getElementById('agentCardGrid');
  if(!grid) return;
  const clients = agentClients();
  if(!clients.length){
    grid.innerHTML = '<div class="agent-empty">暂未获取到客户端列表，点右上角「刷新」重新检测。</div>';
    return;
  }
  const cards = clients.map(c => {
    const id = c.id || '';
    const idAttr = esc(id);
    const name = esc(c.label || c.name || id);
    const desc = c.desc ? '<div class="agent-desc">' + esc(c.desc) + '</div>' : '';
    const paths = (c.config_paths || (c.config_path ? [c.config_path] : []));
    const pathsHtml = paths.length
      ? '<div class="agent-paths mono">' + paths.map(p => esc(p)).join('<br>') + '</div>'
      : '';
    const applied = c.applied || null;
    let appliedHtml = '';
    let warnHtml = '';
    if(applied){
      let at = '-';
      if(applied.at){
        if(typeof applied.at === 'number'){
          const d = new Date(applied.at > 1e11 ? applied.at : applied.at * 1000);
          at = isNaN(d.getTime()) ? String(applied.at) : (d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0') + ' ' + String(d.getHours()).padStart(2,'0') + ':' + String(d.getMinutes()).padStart(2,'0') + ':' + String(d.getSeconds()).padStart(2,'0'));
        } else {
          at = esc(String(applied.at).replace('T', ' ').slice(0, 19));
        }
      }
      appliedHtml = '<div class="agent-applied">'
        + '<div>应用时间: <span class="mono">' + at + '</span></div>'
        + '<div>base_url: <span class="mono">' + esc(applied.base_url || '-') + '</span></div>'
        + '<div>模型: <span class="mono">' + esc(applied.model || '(未指定)') + '</span></div>'
        + '</div>';
      if(applied.external_change){
        warnHtml = '<div class="badge warn agent-warn" title="配置文件在应用之后被外部修改过">'
          + '检测到外部修改：还原将覆盖外部改动</div>';
      }
    }
    const applyLabel = applied ? '重新应用' : '一键配置';
    const notDetected = !(c.installed || c.detected);
    const btns = '<div class="agent-actions">'
      + '<button class="mini" onclick="applyAgent(&quot;' + idAttr + '&quot;, this)"' + (notDetected ? ' disabled title="未检测到该客户端"' : '') + '>' + applyLabel + '</button>'
      + (applied ? '<button class="danger mini" onclick="restoreAgent(&quot;' + idAttr + '&quot;, this)">还原原始配置</button>' : '')
      + '</div>';
    return '<div class="agent-card' + (notDetected ? ' is-off' : '') + '">'
      + '<div class="agent-card-head">'
      + '<div class="agent-name">' + name + '</div>'
      + agentStatusBadge(c) + '</div>'
      + '<div class="agent-proto">' + agentProtocolLabel(c.protocol) + '</div>'
      + desc
      + pathsHtml
      + appliedHtml
      + warnHtml
      + btns
      + '</div>';
  });
  grid.innerHTML = cards.join('');
}

function agentFindClient(id){
  return agentClients().find(c => String(c.id) === String(id)) || null;
}

async function applyAgent(id, btn){
  if(agentLoadedQuery !== agentCatalogQuery()){
    toast('请先刷新并等待当前渠道的模型清单加载完成', 'warn');
    return;
  }
  const client = agentFindClient(id);
  if(!client){ toast('未找到客户端: ' + id, 'bad'); return; }
  const baseInput = document.getElementById('agentBaseUrl');
  const keySel = document.getElementById('agentKeySelect');
  const modelSel = document.getElementById('agentModelSelect');
  const baseUrl = baseInput ? baseInput.value.trim() : '';
  if(!baseUrl){ toast('请先填写网关地址', 'warn'); return; }
  // 只把「网关模型清单」里勾选的模型写进客户端（与 AGENT_MODELS 取交集，避免
  // 把不在当前模型目录里的 id 也发上去）。一个都没勾就先别发请求：后端对 DSH
  // 这类客户端收到空列表会返回 400，这里给一句更明确的下一步提示。
  const pickedModels = (AGENT_MODELS || [])
    .map(m => String((typeof m === 'object' ? (m.id || m.model || '') : m) || ''))
    .filter(id => id && isSavedModelPicked(id));
  // 只有把模型清单写进自身配置的客户端（DSH / OpenCode / Crush / ZCode，
  // 后端 /agents 的 model_embedding_clients 声明）才需要「至少勾一个」；
  // Claude Code / Codex 不读这份清单，别因为没勾模型就把它们的一键配置也挡掉。
  const embeddingClients = (AGENTS_DATA && AGENTS_DATA.model_embedding_clients) || [];
  const embedsModels = embeddingClients.map(String).indexOf(String(id)) !== -1;
  if(!pickedModels.length && embedsModels){
    toast('请先在「网关模型清单」勾选至少一个模型', 'warn');
    return;
  }
  if(client.applied && client.applied.external_change){
    if(!confirm('「' + (client.label || id) + '」的配置文件在应用后被外部修改过，重新应用将覆盖这些改动。确定继续吗？')) return;
  }
  if(btn){ btn.disabled = true; }
  try {
    const r = await postJSON('/agents/apply', {
      client: id,
      client_id: id,
      base_url: baseUrl,
      key_id: keySel ? keySel.value : '',
      model: modelSel ? modelSel.value : '',
      models: pickedModels,
      // 让后端按同一个出口补模型规格（上下文窗口 / 输出上限 / 思考档位）：
      // 不带的话它会退到默认出口的目录，国际版模型补不上规格。
      realm: agentRequestRealm()
    });
    if(r && (r.ok === false || r.error)){
      toast('配置失败: ' + (r.message || (r.error && r.error.message) || '未知错误'), 'bad');
    } else {
      toast('已配置「' + (client.label || id) + '」，原配置已备份', 'ok');
    }
  } catch(e) {
    if(!isAuthError(e)) toast('配置失败: ' + e.message, 'bad');
  } finally {
    if(btn){ btn.disabled = false; }
    await loadAgents();
  }
}

async function restoreAgent(id, btn){
  const client = agentFindClient(id);
  const label = (client && (client.label || client.name)) || id;
  if(!confirm('确定还原「' + label + '」的原始配置吗？将恢复成一键配置之前的备份文件。')) return;
  if(btn){ btn.disabled = true; }
  try {
    const r = await postJSON('/agents/restore', {client: id, client_id: id});
    if(r && (r.ok === false || r.error)){
      toast('还原失败: ' + (r.message || (r.error && r.error.message) || '未知错误'), 'bad');
    } else {
      toast('已还原「' + label + '」的原始配置', 'ok');
    }
  } catch(e) {
    if(!isAuthError(e)) toast('还原失败: ' + e.message, 'bad');
  } finally {
    if(btn){ btn.disabled = false; }
    await loadAgents();
  }
}

// 网关地址输入框：用户改过后打标，刷新检测不再覆盖。
// API Key 下拉：换 Key 就重取一次目录——Key 绑了出口时目录要跟着它走
// （见 agentRequestRealm），否则切到「claude code (intl)」下拉框里还是国内版模型。
(function(){
  const bind = () => {
    const baseInput = document.getElementById('agentBaseUrl');
    if(baseInput) baseInput.addEventListener('input', () => { baseInput.dataset.touched = '1'; });
    const keySel = document.getElementById('agentKeySelect');
    if(keySel) keySel.addEventListener('change', () => {
      if(typeof AGENTS_DATA !== 'undefined' && AGENTS_DATA) loadAgents();
    });
  };
  if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
  else bind();
})();

window.loadAgents = loadAgents;
window.loadAgentModelSelection = loadAgentModelSelection;
window.renderAgentCards = renderAgentCards;
window.applyAgent = applyAgent;
window.restoreAgent = restoreAgent;
window.copyAgentUrl = copyAgentUrl;

/* ---- 系统运行日志模块 ---- */
let logEntries = [];
let lastLogId = 0;
let logFilterLevel = '';
let logFilterTag = '';
let logSearchText = '';
let logAutoRefresh = true;
let logAutoScroll = true;
let logPollTimer = null;
let logFetching = false;
let logUserScrolledUp = false;
// 增量渲染的簿记：DOM 里此刻画着的是"哪个过滤条件下的多少行"。轮询带回新行时
// 只 append 新增的几行；过滤/搜索变化或状态对不上时才整表重画。
let logDomKey = null;     // 上次渲染时的过滤条件指纹（logFilterKey()）
let logDomCount = 0;      // DOM 中当前的 .log-line 行数
const LOG_DOM_MAX = 2000; // 与 logEntries 的缓冲上限一致，超出就从头部裁

// 过滤谓词抽出来共用：整表渲染与增量 append 必须用同一套判据，否则会出现
// "新行画上去了、但按当前过滤条件它本不该显示"这类两套逻辑漂移出来的脏数据。
function logMatchesFilter(item){
  if(logFilterLevel && item.level !== logFilterLevel) return false;
  if(logFilterTag && item.tag !== logFilterTag) return false;
  if(logSearchText){
    const haystack = ((item.msg || '') + ' ' + (item.tag || '') + ' ' + (item.time || '')).toLowerCase();
    if(!haystack.includes(logSearchText)) return false;
  }
  return true;
}
function logFilterKey(){ return logFilterLevel + '|' + logFilterTag + '|' + logSearchText; }
/* 顶部文案跟着模式走：落库时报告库里累计多少条历史、并指向设置页的上限；纯内存
   时保持上游原话。data.mode 由 /logs 带回（后端按当前开关判定）。 */
function updateLogPageHint(data){
  const hint = document.getElementById('logPageHint');
  if(!hint) return;
  if(data && data.mode === 'db'){
    const stored = (typeof data.stored === 'number') ? data.stored : null;
    hint.textContent = '实时捕获反向代理请求、流式转发、调度巡检、任务打卡与异常告警'
      + ' (已落库' + (stored === null ? '' : '，共 ' + stored + ' 条历史')
      + '，可在设置页调整保留上限)';
  } else {
    hint.textContent = '实时捕获反向代理请求、流式转发、调度巡检、任务打卡与异常告警 (内存保留最新 2000 条)';
  }
}
// 单行 HTML 只有这一处定义，整表渲染和增量 append 都用它。
function logLineHtml(item){
  const lvlCls = 'lvl-' + (item.level || 'INFO');
  const tagCls = 'tag-' + (item.tag || 'system');
  return '<div class="log-line">' +
    '<span class="log-ts">' + escapeHtml(item.time || '') + '</span>' +
    '<span class="log-lvl ' + lvlCls + '">' + escapeHtml(item.level || 'INFO') + '</span>' +
    '<span class="log-tag ' + tagCls + '">[' + escapeHtml(item.tag || 'system') + ']</span>' +
    '<span class="log-msg">' + escapeHtml(item.msg || '') + '</span>' +
  '</div>';
}

function startLogPolling(){
  if(logPollTimer) clearInterval(logPollTimer);
  logPollTimer = setInterval(() => {
    if(logAutoRefresh && currentMainTab === 'logs' && !document.hidden){
      fetchNewLogs(false);
    }
  }, 2000);
}

function stopLogPolling(){
  if(logPollTimer){
    clearInterval(logPollTimer);
    logPollTimer = null;
  }
}

async function fetchNewLogs(forceReset){
  if(logFetching) return;
  logFetching = true;
  const statusEl = document.getElementById('logTerminalStatus');
  if(statusEl && forceReset) statusEl.textContent = '正在拉取...';
  try {
    const since = forceReset ? 0 : lastLogId;
    const limit = forceReset ? 500 : 200;
    const data = await getJSON('/logs?since_id=' + since + '&limit=' + limit);
    if(data && data.logs){
      updateLogPageHint(data);
      let fresh = null;     // 本轮真正新增的条目（去重后）
      let dropped = null;   // 因超上限被挤出缓冲的最旧条目
      if(forceReset){
        logEntries = data.logs;
      } else if(data.logs.length > 0){
        const existingIds = new Set(logEntries.map(x => x.id));
        fresh = data.logs.filter(item => !existingIds.has(item.id));
        fresh.forEach(item => logEntries.push(item));
        if(logEntries.length > 2000){
          dropped = logEntries.slice(0, logEntries.length - 2000);
          logEntries = logEntries.slice(-2000);
        }
      }
      if(data.max_id){
        lastLogId = Math.max(lastLogId, data.max_id);
      } else if(logEntries.length > 0){
        lastLogId = logEntries[logEntries.length - 1].id;
      }
      // 渲染策略：只有真的带着新行回来才碰 DOM。
      //  - 首次进入 / 手动刷新（forceReset）、过滤条件与上次渲染不一致、或 DOM
      //    里现在是空态：整表重画，顺带把簿记校正回来；
      //  - 有新增行且条件一致：只把新增的几行 append 上去，被挤出的旧行从头部
      //    等量删掉；
      //  - 没有任何新行：直接跳过——旧实现里 `data.logs` 为空数组也真，于是每
      //    2 秒把整个终端重写一遍，2000 行时每次约 700KB 的 HTML 解析 + 布局
      //    （实测 layout 254~324ms）全白烧，忙碌时"每 2 秒卡 0.3 秒"就是它。
      if(forceReset || logDomKey !== logFilterKey() || logDomCount === 0){
        renderLogs();
      } else {
        if(dropped && dropped.length) dropLogDomHead(dropped);
        if(fresh && fresh.length) appendLogLines(fresh);
      }
      // 统计徽章的数字只由 logEntries 决定，缓冲没变就不用重写（少一次 DOM 写）。
      if(forceReset || (fresh && fresh.length)) updateLogStats();
    }
    if(statusEl) statusEl.textContent = '就绪 · ' + new Date().toLocaleTimeString();
  } catch(e) {
    if(statusEl) statusEl.textContent = '连接中断: ' + e.message;
  } finally {
    logFetching = false;
  }
}

function updateLogStats(){
  const badge = document.getElementById('logStatsBadge');
  if(!badge) return;
  let errors = 0, warns = 0;
  logEntries.forEach(x => {
    if(x.level === 'ERROR') errors++;
    else if(x.level === 'WARN') warns++;
  });
  let txt = '共 ' + logEntries.length + ' 条';
  if(errors > 0) txt += ' · <span style="color:var(--bad)">' + errors + ' 错误</span>';
  if(warns > 0) txt += ' · <span style="color:var(--warn)">' + warns + ' 警告</span>';
  badge.innerHTML = txt;
}

function setLogFilterLevel(lvl){
  logFilterLevel = lvl;
  ['All', 'Info', 'Warn', 'Error'].forEach(name => {
    const btn = document.getElementById('btnLogLvl' + name);
    if(btn){
      const match = (lvl === '' && name === 'All') || (lvl.toUpperCase() === name.toUpperCase());
      btn.classList.toggle('active', match);
    }
  });
  renderLogs();
}

/* 模块筛选按钮的固定顺序与中文名。顺序按「排查时最常先看哪个模块」排，未列出
   的 tag 排到最后并按字母序补上——后端新增 tag 时这里不改也能用。 */
const LOG_TAG_ORDER = ['chat', 'tasks', 'scheduler', 'accounts', 'agents', 'pricing',
                       'egress', 'upstream', 'webtools', 'catalog', 'auth', 'settings',
                       'update', 'usage', 'system'];
const LOG_TAG_LABELS = {
  chat: '对话', tasks: '任务福利', scheduler: '调度器', accounts: '账号',
  agents: '智能体', pricing: '定价', egress: '出口', upstream: '上游',
  webtools: '网络工具', catalog: '模型', auth: '鉴权', settings: '设置',
  update: '更新', usage: '用量', system: '系统'
};
let logTagBtnKey = null;
/* 按当前缓冲里真正出现过的 tag 重建按钮组。集合没变就不动 DOM——这个函数每
   次渲染都会调，重建本身会让正在点的按钮闪一下。 */
function renderLogTagFilters(){
  const bar = document.getElementById('logTagBar');
  if(!bar) return;
  const seen = new Set();
  logEntries.forEach(x => { if(x.tag) seen.add(x.tag); });
  // 当前筛选的 tag 即使暂时没有日志也留在栏里，否则按钮一消失就不知道自己在
  // 筛什么，也没法一眼切回去。
  if(logFilterTag) seen.add(logFilterTag);
  const ordered = LOG_TAG_ORDER.filter(t => seen.has(t))
    .concat(Array.from(seen).filter(t => LOG_TAG_ORDER.indexOf(t) < 0).sort());
  const key = ordered.join(',');
  if(key !== logTagBtnKey){
    logTagBtnKey = key;
    bar.innerHTML = '';
    [{tag: '', label: '全部模块'}]
      .concat(ordered.map(t => ({tag: t, label: LOG_TAG_LABELS[t] || t})))
      .forEach(item => {
        const btn = document.createElement('button');
        btn.className = 'range-btn';
        btn.dataset.tag = item.tag;
        btn.textContent = item.label;
        btn.onclick = () => setLogFilterTag(item.tag);
        bar.appendChild(btn);
      });
  }
  bar.querySelectorAll('button').forEach(b => {
    b.classList.toggle('active', (b.dataset.tag || '') === logFilterTag);
  });
}

