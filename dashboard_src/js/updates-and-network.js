function updateCheckFailure(data){
  if(!data) return '响应为空';
  if(data.ok === false) return data.msg || '更新检查未运行';
  return data.last_error || '';
}

function updateStateLabel(data){
  if(!data) return '未知';
  if(updateCheckFailure(data)) return '检查失败';
  if(data.update_available) return '发现新版本';
  if(data.latest_version) return '已是最新';
  return '尚未检查';
}

/* 更新/回退进行中的状态：安装按钮与回退按钮共用同一份，避免两处列表漂移。 */
const INSTALL_BUSY_STATES = ['queued','downloading','verifying','backing_up','stopping',
  'applying','restoring','restarting','checking','rolling_back'];
let LAST_INSTALL_STATE = 'idle';

function applyUpdateStatus(data){
  data = data || {};
  const failure = updateCheckFailure(data);
  const set = (id, value) => { const el = document.getElementById(id); if(el) el.textContent = value || '-'; };
  set('setUpdateCurrent', data.current_version);
  set('setUpdateLatest', data.latest_version);
  set('setUpdateLastCheck', data.last_attempt);
  const state = document.getElementById('setUpdateState');
  if(state){
    state.textContent = '(' + updateStateLabel(data) + ')';
    state.style.color = failure ? 'var(--warn)'
      : data.update_available ? 'var(--accent2)' : 'var(--dim)';
  }
  const enabled = document.getElementById('setUpdateCheckEnabled');
  if(enabled) enabled.checked = data.enabled === true;
  const err = document.getElementById('setUpdateError');
  if(err) err.textContent = failure ? ('上次检查失败：' + failure) : '';
  const installation = data.installation || {};
  const installState = String(installation.state || 'idle');
  LAST_INSTALL_STATE = installState;
  const installLabels = {
    idle: '尚未开始', queued: '等待安装', downloading: '正在下载更新包',
    verifying: '正在校验更新包', backing_up: '正在备份程序文件',
    stopping: '正在停止网关', applying: '正在安装程序',
    restoring: '正在回退到历史版本',
    restarting: '正在重启网关', checking: '正在检查网关',
    succeeded: '更新完成', restored: '回退完成',
    rolling_back: '更新失败，正在回滚',
    rolled_back: '更新已回滚', failed: '更新失败', unavailable: '更新服务未安装'
  };
  const installStatus = document.getElementById('setUpdateInstallStatus');
  if(installStatus){
    const label = installLabels[installState] || '更新状态暂时无法读取';
    installStatus.textContent = label;
  }
  if(err && !failure && (installState === 'failed' || installState === 'rolled_back')){
    const prefix = installState === 'rolled_back' ? '更新已回滚：' : '更新失败：';
    err.textContent = prefix + String(installation.message || '');
  }
  const install = document.getElementById('setUpdateInstallBtn');
  if(install){
    const busy = INSTALL_BUSY_STATES.includes(installState);
    const canInstall = data.install_enabled === true && data.update_available === true
      && !!data.latest_tag && !!data.release_url && !data.checking && !busy
      && installState !== 'unavailable';
    install.disabled = !canInstall;
    install.title = !data.install_enabled ? '更新服务未安装'
      : busy ? '已有更新任务正在运行'
      : data.checking ? '正在检查更新，请稍候'
      : !data.update_available ? '当前没有可安装的新版本'
      : (!data.latest_tag || !data.release_url) ? '请先点击立即检查更新' : '';
    const hint = document.getElementById('setUpdateInstallHint');
    if(hint) hint.textContent = canInstall ? '发现新版本，点击“安装更新”开始安装。' : install.title;
  }
}

async function loadUpdateStatus(){
  try {
    applyUpdateStatus(await getJSON('/updates'));
  } catch(e) {
    // 读不到更新状态不该影响设置页的其它区块，也不该谎报「已是最新」。
    const state = document.getElementById('setUpdateState');
    if(state){ state.textContent = '(读取失败)'; state.style.color = 'var(--warn)'; }
  }
}

async function checkUpdateNow(btn){
  if(btn) btn.disabled = true;
  try {
    const data = await postJSON('/updates/check', {});
    applyUpdateStatus(data);
    const failure = updateCheckFailure(data);
    if(failure){ toast('检查更新失败: ' + failure, 'bad'); return; }
    toast(data.update_available ? ('发现新版本 ' + data.latest_version) : '已是最新版本', 'ok');
  } catch(e) {
    toast('检查更新失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function installUpdateNow(btn){
  if(btn) btn.disabled = true;
  try {
    const current = await getJSON('/updates');
    applyUpdateStatus(current);
    if(current.install_enabled !== true){
      toast('安装更新服务尚未配置', 'bad');
      return;
    }
    if(!current.update_available || !current.latest_tag || !current.release_url){
      toast('请先点击立即检查更新', 'warn');
      return;
    }
    if(btn) btn.disabled = true;
    if(!confirm('安装更新会短暂重启网关。账号与用量数据会保留。继续吗？')) return;
    const accepted = await postJSON('/updates/install', {});
    if(accepted && accepted.ok === false) throw new Error(accepted.msg || '提交更新任务失败');
    toast('已开始安装更新', 'ok');
    await pollUpdateInstall();
  } catch(e) {
    toast('安装更新失败: ' + e.message, 'bad');
    loadUpdateStatus();
  } finally {
    if(btn) btn.disabled = false;
    loadUpdateStatus();
  }
}

async function pollUpdateInstall(){
  for(let i = 0; i < 120; i++){
    await new Promise(resolve => setTimeout(resolve, 2000));
    try {
      const data = await getJSON('/updates');
      applyUpdateStatus(data);
      const state = String((data.installation || {}).state || '');
      if(state === 'succeeded'){
        toast('更新已完成，正在刷新页面', 'ok');
        setTimeout(() => window.location.reload(), 1200);
        return;
      }
      if(state === 'failed' || state === 'rolled_back'){
        const detail = (data.installation || {}).message || '';
        toast((state === 'rolled_back' ? '更新已回滚：' : '更新失败：') + detail, 'bad');
        return;
      }
    } catch(e) {
      // The gateway briefly stops while the root updater replaces its files.
    }
  }
  toast('更新仍在执行，请稍后刷新', 'warn');
}

async function saveUpdateCheckEnabled(btn){
  const el = document.getElementById('setUpdateCheckEnabled');
  const value = !!(el && el.checked);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {update_check_enabled: value});
    toast(value ? '已启用：每天自动检查更新' : '已关闭：不再自动检查更新', 'ok');
    loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

async function saveUpdateProxySlot(btn){
  const el = document.getElementById('setUpdateProxySlot');
  const value = String((el && el.value) || '');
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {update_check_proxy_slot: value});
    toast(value === '__system__' ? '已保存：更新检查跟随系统代理'
                : value ? '已保存：更新检查走所选代理槽'
                        : '已保存：更新检查直连', 'ok');
    await loadSettings();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

/* ---- 版本回退：列出本机保留的备份，回退到其中一版 ---- */
async function saveKeepBackups(btn){
  const el = document.getElementById('setKeepBackups');
  const value = parseInt((el && el.value) || '1', 10);
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {keep_backups: value});
    toast(value === 0 ? '已保存：不再保留历史版本备份（回退不可用）'
                      : ('已保存：保留 ' + value + ' 份历史版本备份'), 'ok');
    await loadUpdateBackups();
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
  }
}

function renderRollbackRows(data){
  data = data || {};
  const body = document.getElementById('setRollbackRows');
  const hint = document.getElementById('setRollbackHint');
  const state = document.getElementById('setRollbackState');
  const current = String(data.current_version || '');
  const rows = Array.isArray(data.backups) ? data.backups : [];
  const keep = (typeof data.keep_backups === 'number') ? data.keep_backups : 1;
  const enabled = data.rollback_enabled === true;
  const busy = INSTALL_BUSY_STATES.includes(LAST_INSTALL_STATE);
  if(state) state.textContent = current ? ('(当前 ' + current + ')') : '';
  if(body){
    if(!rows.length){
      body.innerHTML = '<tr><td colspan="5" style="color:var(--dim)">没有可回退的本地备份</td></tr>';
    } else {
      body.innerHTML = rows.map(row => {
        const version = String(row.version || '');
        // The onclick argument is built from backend data: keep it to the
        // characters a version can contain, so an odd backup name cannot break
        // out of the attribute.
        const arg = version.replace(/[^0-9.]/g, '');
        const complete = row.complete === true;
        const same = !!version && version === current;
        const reason = !complete ? (row.reason || '备份不完整')
          : same ? '这就是当前版本'
          : !enabled ? '更新服务未安装'
          : busy ? '已有更新任务正在运行' : '';
        const disabled = !!reason;
        // Backup ids become inline onclick arguments too; keep the same
        // conservative charset used for account ids, not just HTML escaping.
        const argAttr = esc(String(arg || '').replace(/[^\w.@-]/g, ''));
        const integrity = complete ? '完整'
          : ('<span style="color:var(--warn)">不完整</span>'
             + (row.reason ? '<div style="font-size:11px;color:var(--dim)">' + esc(row.reason) + '</div>' : ''));
        return '<tr>'
          + '<td class="mono">' + esc(version || '-') + '</td>'
          + '<td class="mono">' + esc(row.created_at || '-') + '</td>'
          + '<td>' + esc(String(row.files || 0)) + '</td>'
          + '<td>' + integrity + '</td>'
          + '<td><button class="sec" ' + (disabled ? 'disabled ' : '')
          +   'title="' + esc(reason) + '" '
          +   'onclick="rollbackToVersion(this, \'' + argAttr + '\')">回退到此版本</button></td>'
          + '</tr>';
      }).join('');
    }
  }
  if(hint){
    if(keep === 0){
      hint.textContent = '当前设置为不保留备份，回退不可用';
    } else if(!rows.length){
      hint.textContent = '更新成功后才会留下可回退的备份';
    } else {
      hint.textContent = '';
    }
  }
}

async function loadUpdateBackups(showToast){
  const body = document.getElementById('setRollbackRows');
  try {
    const data = await getJSON('/updates/backups');
    renderRollbackRows(data);
  } catch(e) {
    // 老版本后端没有这个接口（404），或者读取本身失败：只让这张卡片降级，
    // 上面的「更新」卡片照旧。
    if(body) body.innerHTML = '<tr><td colspan="5" style="color:var(--warn)">读取备份列表失败</td></tr>';
    if(showToast) toast('读取备份列表失败: ' + e.message, 'bad');
  }
}

async function rollbackToVersion(btn, version){
  if(btn) btn.disabled = true;
  try {
    if(!confirm('回退到 ' + version + ' 会重启网关并中断当前请求，账号与用量数据不受影响。继续吗？')) return;
    const accepted = await postJSON('/updates/rollback', {version: version});
    if(accepted && accepted.ok === false) throw new Error(accepted.msg || '提交回退任务失败');
    toast('已开始回退到 ' + version, 'ok');
    await pollUpdateRollback(version);
  } catch(e) {
    toast('回退失败: ' + e.message, 'bad');
  } finally {
    if(btn) btn.disabled = false;
    loadUpdateBackups();
  }
}

async function pollUpdateRollback(version){
  for(let i = 0; i < 120; i++){
    await new Promise(resolve => setTimeout(resolve, 2000));
    try {
      const data = await getJSON('/updates');
      applyUpdateStatus(data);
      const installation = data.installation || {};
      const state = String(installation.state || '');
      if(state === 'restored'){
        toast('已回退到 ' + version + '，正在刷新页面', 'ok');
        setTimeout(() => window.location.reload(), 1200);
        return;
      }
      if(state === 'failed' || state === 'rolled_back'){
        toast('回退失败：' + (installation.message || ''), 'bad');
        return;
      }
    } catch(e) {
      // 回退过程中网关会短暂停止，这里的读取失败是预期的。
    }
  }
  toast('回退仍在执行，请稍后刷新', 'warn');
}

/* ---- Model quota scan: watch a chosen set of models on a fixed timer ---- */
let SAVED_QUOTA_SCAN_MODELS = [];
let QUOTA_SCAN_SELECTED = [];

let QUOTA_MODEL_CATALOG = [];

async function loadQuotaScanCatalog(){
  // Only the "all realms" listing can offer every model to watch: MODELS_DATA
  // follows whichever realm tab is open, so half the catalogue would be
  // missing when the panel is showing the other one.
  if(QUOTA_MODEL_CATALOG.length) return QUOTA_MODEL_CATALOG;
  try{
    const r = await getJSON('/panel/model-catalog?realm=all');
    QUOTA_MODEL_CATALOG = (r.data || []).filter(m => m && m.id);
  }catch(e){
    QUOTA_MODEL_CATALOG = [];
  }
  // Fall back to whatever the models tab already cached rather than showing
  // an empty box when the listing call fails. Go through window so a test
  // stub that never defined MODELS_DATA reads undefined instead of throwing.
  if(!QUOTA_MODEL_CATALOG.length && Array.isArray(window.MODELS_DATA)){
    QUOTA_MODEL_CATALOG = window.MODELS_DATA.filter(m => m && m.id);
  }
  return QUOTA_MODEL_CATALOG;
}

function renderQuotaScanModels(){
  const box = document.getElementById('quotaScanModels');
  const hint = document.getElementById('quotaScanHint');
  if(!box) return;
  const models = QUOTA_MODEL_CATALOG || [];
  if(!models.length){
    box.innerHTML = '<span style="font-size:12px;color:var(--dim)">暂无可用模型目录</span>';
    if(hint) hint.textContent = '';
    return;
  }
  const selected = {};
  (QUOTA_SCAN_SELECTED || []).forEach(m => { selected[m] = true; });
  box.innerHTML = models.map(m => {
    const id = String(m.id || '');
    if(!id) return '';
    return '<label style="display:flex;align-items:center;gap:5px;font-size:12px;cursor:pointer">'
         + '<input type="checkbox" data-model="' + esc(id) + '"'
         + (selected[id] ? ' checked' : '') + ' style="width:14px;height:14px">'
         + '<span class="mono">' + esc(id) + '</span></label>';
  }).join('');
  // A model that was saved earlier but is no longer published upstream cannot
  // be unchecked through the catalogue; say so rather than silently dropping it.
  const missing = SAVED_QUOTA_SCAN_MODELS.filter(
    m => !models.some(x => String((x && x.id) || '') === m));
  if(hint){
    hint.textContent = missing.length
      ? ('已有 ' + missing.length + ' 个勾选模型不在当前目录中（' + missing.join(', ') + '），保存时保留')
      : ('共 ' + models.length + ' 个模型可选');
  }
}

function toggleAllQuotaScanModels(on){
  const box = document.getElementById('quotaScanModels');
  if(!box) return;
  box.querySelectorAll('input[type=checkbox]').forEach(el => { el.checked = !!on; });
}

async function saveQuotaScanModels(btn){
  const box = document.getElementById('quotaScanModels');
  if(btn){ btn.disabled = true; btn.textContent = '保存中...'; }
  try{
    const checked = [];
    if(box){
      box.querySelectorAll('input[type=checkbox]').forEach(el => {
        if(el.checked && el.dataset.model) checked.push(el.dataset.model);
      });
    }
    const catalogued = {};
    (QUOTA_MODEL_CATALOG || []).forEach(m => { catalogued[String(m.id)] = true; });
    // Keep watch entries the catalogue no longer publishes: they were chosen
    // deliberately and would otherwise vanish on the next save.
    (SAVED_QUOTA_SCAN_MODELS || []).forEach(m => {
      if(m && !catalogued[m] && checked.indexOf(m) < 0) checked.push(m);
    });
    await postJSON('/settings/save', {quota_scan_models: checked});
    toast(checked.length ? ('已保存：定时查询 ' + checked.length + ' 个模型') : '已清空：不再定时查询任何模型', 'ok');
    loadSettings();
  }catch(e){
    toast('保存失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '保存勾选'; }
  }
}

async function runQuotaScan(btn){
  if(btn){ btn.disabled = true; btn.textContent = '查询中...'; }
  try{
    const r = await postJSON('/quota-scan/run', {});
    toast(r.msg || '查询完成', r.ok ? 'ok' : 'bad');
    loadSettings();
  }catch(e){
    toast('查询失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '立即查询'; }
  }
}

function fmtDueSec(sec){
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if(s < 60) return s + ' 秒';
  const m = Math.floor(s / 60);
  if(m < 60) return m + ' 分钟';
  const h = Math.floor(m / 60);
  return h + ' 小时' + (m % 60 ? (m % 60) + ' 分' : '');
}

function renderQuotaScanState(data){
  const stateEm = document.getElementById('setQuotaScanState');
  const box = document.getElementById('quotaScanState');
  const watched = Array.isArray(data.quota_scan_models) ? data.quota_scan_models.length : 0;
  const hours = Number(data.quota_scan_interval_hours || 6);
  if(stateEm){
    stateEm.textContent = watched ? ('(已监视 ' + watched + ' 个模型)') : '(未启用)';
    stateEm.style.color = watched ? 'var(--accent2)' : 'var(--dim)';
  }
  if(!box) return;
  const rows = Array.isArray(data.quota_scans) ? data.quota_scans : [];
  if(!rows.length){
    box.innerHTML = '<div style="font-size:12px;color:var(--dim)">'
      + (watched ? '尚无查询记录，第一条记录会在首次查询后写入。' : '勾选上方模型并保存后开始定时查询。')
      + '</div>';
    return;
  }
  const label = {ok: '正常 (未达限额)', throttled: '已达限额', error: '查询失败'};
  box.innerHTML = '<table><thead><tr><th>模型</th><th>账号</th><th>最近结果</th>'
    + '<th>上次查询</th><th>下次查询</th></tr></thead><tbody>'
    + rows.map(r => {
        const status = r.pending
          ? '<span class="badge s">已登记 429，交给窗口探针</span>'
          : '<span class="badge ' + (r.last_result === 'ok' ? 'ok' : 'warn') + '">'
            + esc(label[r.last_result] || r.last_result || '等待首次查询') + '</span>';
        const last = Number(r.last_scan) || 0
          ? (fmtDueSec((Date.now() / 1000) - Number(r.last_scan)) + ' 前')
          : '尚未查询';
        return '<tr><td class="mono">' + esc(r.model || '-') + '</td>'
             + '<td class="mono">' + esc(r.uid8 || '-') + '</td>'
             + '<td>' + status + '</td><td>' + last + '</td>'
             + '<td>' + (r.pending ? '-' : fmtDueSec(r.due_in) + ' 后') + '</td></tr>';
      }).join('')
    + '</tbody></table>'
    + '<div style="font-size:12px;color:var(--dim);margin-top:8px">查询周期：每 '
    + hours + ' 小时；已登记 429 窗口的配额线不再轮询。</div>';
}

/* ---- API key list: several keys, each bound to an upstream exit ---- */
let API_KEY_ROWS = [];
let DELETED_KEY_ROWS = [];
/* Ids the user removed but that are still stored server-side, pending the
   next save. Deletion is sent explicitly (rather than by leaving the row out
   of the list) so a submission that is stale or incomplete - a second tab, a
   save that raced the post-save reload - can never retire a key nobody
   removed. */
let DELETED_KEY_IDS = [];

function randomKeyValue(){
  const bytes = new Uint8Array(18);
  if(window.crypto && crypto.getRandomValues) crypto.getRandomValues(bytes);
  const raw = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  // crypto.getRandomValues is present in every supported browser; the
  // timestamp fallback only exists so the field is never left empty.
  return raw || ('wb-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
}

const REALM_CHOICES = [
  ['', '按模型前缀路由'],
  ['intl', '固定国际版出口'],
  ['cn', '固定国内版出口'],
];

/* Model allow-list per key. Patterns are matched case-insensitively with `*`
   wildcards ("deepseek*", "gpt-6-astra"). An empty list means no limit, which
   is how every key saved before this field existed comes back. */
function parseModelPatterns(text){
  const out = [];
  String(text || '').split(/[,;\n]/).forEach(part => {
    const pattern = part.trim().toLowerCase();
    if(pattern && out.indexOf(pattern) === -1) out.push(pattern);
  });
  return out;
}
function modelPatternsText(patterns){
  return Array.isArray(patterns) ? patterns.join(', ') : '';
}

/* 允许账号按精确 uid 匹配（不做通配），所以这里只做去空白与去重。 */
function parseAccountRefs(text){
  const out = [];
  String(text || '').split(/[,;\n]/).forEach(part => {
    const ref = part.trim();
    if(ref && out.indexOf(ref) === -1) out.push(ref);
  });
  return out;
}
function accountRefsText(refs){
  return Array.isArray(refs) ? refs.join(', ') : '';
}

/* 已删除的 Key 是只读历史：密钥已被抹掉，所以这里不提供复制，也不提供恢复。 */
function renderDeletedKeyRows(){
  const box = document.getElementById('deletedKeySection');
  if(!box) return;
  if(!DELETED_KEY_ROWS.length){ box.innerHTML = ''; return; }
  const rows = DELETED_KEY_ROWS.map(k => {
    const realmLbl = k.realm ? '固定 ' + realmLabel(k.realm) + '出口' : '按模型前缀路由';
    return '<div style="font-size:12px;color:var(--dim);display:flex;gap:14px;flex-wrap:wrap;padding:7px 0;border-top:1px solid var(--line)">'
      + '<span style="color:var(--fg);font-weight:600">' + esc(k.name || '未命名') + '</span>'
      + '<span>' + esc(realmLbl) + '</span>'
      + (k.created_at ? '<span>创建 ' + esc(k.created_at) + '</span>' : '')
      + (k.deleted_at ? '<span>删除 ' + esc(k.deleted_at) + '</span>' : '')
      + '<span class="mono">' + esc(k.id) + '</span>'
      + '</div>';
  }).join('');
  box.innerHTML = '<details style="margin-top:14px">'
    + '<summary style="cursor:pointer;font-size:12px;color:var(--dim);font-weight:600">已删除的 API Key（'
    + DELETED_KEY_ROWS.length + '）· 只读</summary>'
    + '<div style="margin-top:4px">' + rows + '</div>'
    + '<div style="font-size:11px;color:var(--dim);margin-top:8px">'
    + '删除时密钥已被抹掉，无法恢复、也无法再用于请求。保留这条记录是为了让「按 API Key 的消耗归属」里这些 Key 的历史用量仍然显示名字。'
    + '</div></details>';
}

/* 出口徽章的单一来源：Key 卡片与编辑态提示都走这里。以前卡片自己写三目，
   只认 intl / cn，codearts 落进兜底分支被画成「跟随面板切换」（#801）。 */
function keyRealmBadge(realm, px){
  const size = 'font-size:' + (px || 11) + 'px';
  if(realm === 'intl') return '<span class="realm-badge-intl" style="' + size + '">固定国际版出口</span>';
  if(realm === 'cn') return '<span class="realm-badge-cn" style="' + size + '">固定国内版出口</span>';
  if(realm === 'codearts') return '<span class="realm-badge-codearts" style="' + size + '">固定 CodeArts 出口</span>';
  if(realm === 'minimax') return '<span class="realm-badge-minimax" style="' + size + '">固定 MiniMax 出口</span>';
  if(API_TEXT_CHANNELS.includes(realm)) return '<span class="badge s" style="' + size + '">' + esc(realmLabel(realm)) + '</span>';
  return '<span class="badge s" style="' + size + '">按模型前缀路由</span>';
}

function renderKeyRows(){
  renderDeletedKeyRows();
  renderApiKeyExamples();
  const box = document.getElementById('keyList');
  if(!box) return;
  if(!API_KEY_ROWS.length){
    box.innerHTML = '<div class="empty" style="padding:24px 0">还没有配置 API Key，点击右上角「+ 添加 API Key」创建。</div>';
    return;
  }
  box.innerHTML = API_KEY_ROWS.map((row, i) => {
    if(row._editing){
      const realmChoices = REALM_CHOICES.concat(CHANNEL_DEFINITIONS
        .filter(channel => !channel.settings_default && (row.realm === channel.realm || channelEnabled(channel.realm)))
        .map(channel => [channel.realm, '固定 ' + channel.short_label + ' 出口']));
      const options = realmChoices.map(([val, lbl]) =>
        '<option value="' + val + '"' + ((row.realm || '') === val ? ' selected' : '') + '>' + lbl + '</option>'
      ).join('');
      return '<div class="key-card" style="border-color:var(--accent);background:var(--panel);box-shadow:0 0 0 1px var(--accent), var(--shadow-md)">'
        + '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:12px">'
        +   '<div style="font-size:14px;font-weight:700;color:var(--fg)">' + (row.id ? '编辑 API Key' : '新建 API Key') + '</div>'
        +   '<span class="badge s mini">设置出口</span>'
        + '</div>'
        + '<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px;margin-bottom:14px">'
        +   '<div>'
        +     '<div style="font-size:12px;color:var(--dim);margin-bottom:4px;font-weight:500">备注名称</div>'
        +     '<input type="text" id="editKeyName_' + i + '" value="' + esc(row.name || '') + '" placeholder="如: Cursor / DSH / 本地测试" '
        +       'style="width:100%;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit;color:var(--fg)">'
        +   '</div>'
        +   '<div>'
        +     '<div style="font-size:12px;color:var(--dim);margin-bottom:4px;font-weight:500">出口绑定</div>'
        +     '<select id="editKeyRealm_' + i + '" onchange="renderKeyPickers(' + i + ')" style="width:100%;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit;color:var(--fg)">'
        +       options
        +       '</select>'
        +   '</div>'
        +   '<div>'
        +     '<div style="font-size:12px;color:var(--dim);margin-bottom:4px;font-weight:500">最大并发限制 <span style="color:var(--dim-light)">(选填，0 = 不限)</span></div>'
        +     '<input type="number" min="0" max="1000" id="editKeyConc_' + i + '" value="' + (row.concurrency_limit || '') + '" placeholder="0 代表不限制" '
        +       'style="width:100%;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit;color:var(--fg)">'
        +   '</div>'
        +   '<div>'
        +     '<div style="font-size:12px;color:var(--dim);margin-bottom:4px;font-weight:500">日 token 限量 (M) <span style="color:var(--dim-light)">(0 = 不限)</span></div>'
        +     '<input type="number" min="0" step="1" id="editKeyDaily_' + i + '" value="' + (row.daily_token_limit || '') + '" placeholder="0 代表不限制" '
        +       'style="width:100%;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit;color:var(--fg)">'
        +   '</div>'
        +   '<div style="grid-column:1 / -1">'
        +     '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">'
        +       '<div style="font-size:12px;color:var(--dim);font-weight:500">模型准入 <span id="editKeyModelsSummary_' + i + '" style="color:var(--dim-light)"></span></div>'
        +       '<button class="sec mini" style="border-radius:8px;padding:4px 12px" onclick="toggleKeyPicker(\'model\',' + i + ')">选择模型</button>'
        +     '</div>'
        +     '<div id="editKeyModelPicker_' + i + '" style="display:none;border:1px solid var(--line);border-radius:8px;padding:8px;margin-top:4px">'
        +       '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">'
        +         '<input id="editKeyModelSearch_' + i + '" placeholder="搜索模型" oninput="filterKeyModelPicker(' + i + ')" style="flex:1;min-width:160px;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:6px 9px;font:inherit;color:var(--fg)">'
        +         '<button class="sec mini" onclick="setKeyModelsAll(' + i + ',true)">全选</button>'
        +         '<button class="sec mini" onclick="setKeyModelsAll(' + i + ',false)">全不选</button>'
        +       '</div>'
        +       '<div id="editKeyModelList_' + i + '" style="max-height:220px;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:2px 8px"></div>'
        +     '</div>'
        +     '<label style="display:block;margin-top:6px;font-size:12px;color:var(--dim)">模型 ID 或通配符'
        +       '<input type="text" id="editKeyModelPatterns_' + i + '" value="' + esc((row.models || []).join(', ')) + '"'
        +         ' placeholder="wb-cn/*, codearts/*" oninput="editKeyModelPatterns(' + i + ',this.value)"'
        +         ' style="display:block;width:100%;margin-top:4px;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit;color:var(--fg)">'
        +     '</label>'
        +   '</div>'
        +   '<div style="grid-column:1 / -1">'
        +     '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px">'
        +       '<div style="font-size:12px;color:var(--dim);font-weight:500">允许账号 <span id="editKeyAccountsSummary_' + i + '" style="color:var(--dim-light)"></span></div>'
        +       '<button class="sec mini" style="border-radius:8px;padding:4px 12px" onclick="toggleKeyPicker(\'account\',' + i + ')">选择账号</button>'
        +     '</div>'
        +     '<div id="editKeyAccountPicker_' + i + '" style="display:none;border:1px solid var(--line);border-radius:8px;padding:8px;margin-top:4px">'
        +       '<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:6px">'
        +         '<input id="editKeyAccountSearch_' + i + '" placeholder="搜索昵称或 UID" oninput="filterKeyAccountPicker(' + i + ')" style="flex:1;min-width:160px;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:6px 9px;font:inherit;color:var(--fg)">'
        +         '<select id="editKeyAccountGroup_' + i + '" onchange="filterKeyAccountPicker(' + i + ')" style="background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:6px 9px;font:inherit;color:var(--fg)"><option value="">全部分组</option></select>'
        +         '<button class="sec mini" onclick="addKeyAccountsFromGroup(' + i + ',true)">按组选入</button>'
        +         '<button class="sec mini" onclick="addKeyAccountsFromGroup(' + i + ',false)">按组移除</button>'
        +         '<button class="sec mini" onclick="setKeyAccountsAll(' + i + ',true)">全选</button>'
        +         '<button class="sec mini" onclick="setKeyAccountsAll(' + i + ',false)">全不选</button>'
        +       '</div>'
        +       '<div id="editKeyAccountList_' + i + '" style="max-height:220px;overflow:auto;display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:2px 8px"></div>'
        +     '</div>'
        +   '</div>'
        +   '<div style="grid-column:1 / -1">'
        +     '<div style="font-size:12px;color:var(--dim);margin-bottom:4px;font-weight:500">API Key 内容 ' + (row.masked ? '<span style="color:var(--dim-light)">(已保存: ' + esc(row.masked) + '，留空表示不改)</span>' : '') + '</div>'
        +     '<div style="display:flex;gap:8px">'
        +       '<input type="text" id="editKeyValue_' + i + '" value="' + esc(row.key || '') + '" placeholder="' + (row.masked ? '留空表示保持原 Key 不变' : '输入自定义密钥，或点击右侧生成') + '" '
        +         'style="flex:1;background:var(--panel2);border:1px solid var(--line);border-radius:8px;padding:7px 10px;font:inherit;color:var(--fg)">'
        +       '<button class="sec mini" style="white-space:nowrap;border-radius:8px;padding:7px 14px" onclick="generateKeyForEdit(' + i + ')">随机生成</button>'
        +     '</div>'
        +   '</div>'
        + '</div>'
        + '<div style="display:flex;gap:8px;justify-content:flex-end">'
        +   '<button class="sec mini" style="border-radius:8px;padding:6px 16px" onclick="cancelEditKey(' + i + ')">取消</button>'
        +   '<button class="mini" style="border-radius:8px;padding:6px 18px" onclick="saveSingleKey(' + i + ', this)">保存</button>'
        + '</div>'
        + '</div>';
    }

    const statusBadge = row.enabled
      ? '<span class="badge ok" style="font-size:11px;font-weight:600;padding:2px 10px">已启用</span>'
      : '<span class="badge off" style="font-size:11px;font-weight:600;padding:2px 10px">已禁用</span>';

    // 出口徽章要覆盖所有可绑定的出口：codearts 落进最后的兜底分支时会被画成
    // 「跟随面板切换」，与实际绑定（settings.json 里 realm:"codearts"）不一致，
    // 看起来像没绑上（#801）。统一走 keyRealmBadge()，与已删除 Key 列表的口径
    // 一致，并复用已有的 .realm-badge-codearts 样式。
    const realmBadge = keyRealmBadge(row.realm);

    const concBadge = (row.concurrency_limit && row.concurrency_limit > 0)
      ? '<span class="badge s mini" style="font-size:11px">并发上限 ' + row.concurrency_limit + '</span>'
      : '';
    const dailyBadge = (row.daily_token_limit && row.daily_token_limit > 0)
      ? '<span class="badge s mini" style="font-size:11px">日限 ' + row.daily_token_limit + 'M</span>'
      : '';
    const modelBadge = (Array.isArray(row.models) && row.models.length)
      ? '<span class="badge s" style="font-size:11px">限 ' + esc(modelPatternsText(row.models)) + '</span>'
      : '';
    const accountBadge = (Array.isArray(row.accounts) && row.accounts.length)
      ? '<span class="badge s" style="font-size:11px">限 ' + row.accounts.length + ' 个账号</span>'
      : '';

    const displayKey = row.masked || (row.key ? (row.key.slice(0, 4) + '******' + row.key.slice(-4)) : '未设置');
    const createdStr = row.created_at ? ('创建时间 ' + esc(row.created_at)) : '';

    return '<div class="key-card' + (row.enabled ? '' : ' disabled') + '">'
      + '<div class="key-card-main">'
      +   '<div>'
      +     '<div style="display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap">'
      +       '<span style="font-size:15px;font-weight:700;color:var(--fg)">' + esc(row.name || '未命名') + '</span>'
      +       statusBadge
      +       realmBadge
      +       modelBadge
        +       accountBadge
        +       concBadge
        +       dailyBadge
      +     '</div>'
      +     '<div style="font-size:12px;color:var(--dim);display:flex;align-items:center;gap:16px;flex-wrap:wrap">'
      +       '<span>Key: <span class="mono" style="color:var(--fg);font-weight:500">' + esc(displayKey) + '</span></span>'
      +       (createdStr ? ('<span>' + createdStr + '</span>') : '')
      +     '</div>'
      +   '</div>'
      +   '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">'
      +     '<button class="key-action-btn" id="copyBtn' + i + '" onclick="copyKeyRow(' + i + ')">复制</button>'
      +     '<button class="key-action-btn" onclick="openEditKey(' + i + ')">编辑</button>'
      +     '<button class="key-action-btn" onclick="toggleKeyRow(' + i + ')">' + (row.enabled ? '禁用' : '启用') + '</button>'
      +     '<button class="key-action-btn danger" onclick="removeKeyRow(' + i + ')">删除</button>'
      +   '</div>'
      + '</div>'
      + '</div>';
  }).join('');
  API_KEY_ROWS.forEach((row, i) => { if(row._editing) renderKeyPickers(i); });
}

function apiKeyExampleText(kind){
  const base = String(location.origin || '').replace(/\/+$/, '') + '/v1';
  if(kind === 'base') return base;
  const enabled = API_KEY_ROWS.find(row => row.enabled !== false && row.key);
  const key = (enabled && enabled.key) || API_KEY_ROWS[0] && API_KEY_ROWS[0].key || '<API_KEY>';
  return 'curl ' + base + '/chat/completions \\\n'
    + '  -H "Authorization: Bearer ' + key + '" \\\n'
    + '  -H "Content-Type: application/json" \\\n'
    + '  -d \'{"model":"wb-intl/deepseek-v4.1-flash","messages":[{"role":"user","content":"hi"}]}\'';
}

function renderApiKeyExamples(){
  const base = document.getElementById('apiKeyExampleBase');
  if(base) base.textContent = apiKeyExampleText('base');
  const curl = document.getElementById('apiKeyExampleCurl');
  if(curl) curl.textContent = apiKeyExampleText('curl');
}

async function copyApiKeyExample(kind, btn){
  try{
    await writeClipboard(apiKeyExampleText(kind));
    toast(kind === 'base' ? 'Base URL 已复制' : 'cURL 示例已复制', 'ok');
  }catch(e){
    toast('复制失败: ' + e.message, 'bad');
  }
}

function keyModelWildcards(row){
  return (row.models || []).filter(p => String(p).indexOf('*') >= 0);
}
function keyModelExact(row){
  return (row.models || []).filter(p => String(p).indexOf('*') < 0);
}
function updateKeyModelSummary(i, syncInput){
  const row = API_KEY_ROWS[i];
  if(!row) return;
  const exact = keyModelExact(row).length;
  const wild = keyModelWildcards(row).length;
  const el = document.getElementById('editKeyModelsSummary_' + i);
  if(el){
    el.textContent = (exact || wild)
      ? ('（已选 ' + exact + ' 个' + (wild ? ' + ' + wild + ' 个通配符' : '') + '）')
      : '（不限制）';
  }
  const input = document.getElementById('editKeyModelPatterns_' + i);
  if(syncInput && input) input.value = (row.models || []).join(', ');
}
function editKeyModelPatterns(i, value){
  const row = API_KEY_ROWS[i];
  if(!row) return;
  row.models = parseModelPatterns(value);
  const list = document.getElementById('editKeyModelList_' + i);
  if(list){
    const exact = new Set(keyModelExact(row));
    list.querySelectorAll('input[type=checkbox]').forEach(el => {
      el.checked = exact.has(el.value.toLowerCase());
    });
  }
  updateKeyModelSummary(i);
}
function updateKeyAccountSummary(i){
  const row = API_KEY_ROWS[i];
  if(!row) return;
  const n = (row.accounts || []).length;
  const el = document.getElementById('editKeyAccountsSummary_' + i);
  if(el) el.textContent = n ? ('（已选 ' + n + ' 个账号）') : '（不限制）';
}
function toggleKeyPicker(kind, i){
  const id = kind === 'model' ? 'editKeyModelPicker_' + i : 'editKeyAccountPicker_' + i;
  const el = document.getElementById(id);
  if(!el) return;
  const opening = el.style.display === 'none';
  el.style.display = opening ? 'block' : 'none';
  const loadedRealm = el.dataset.realm;
  const realm = document.getElementById('editKeyRealm_' + i)?.value || '';
  if(opening && kind === 'model' && loadedRealm !== realm) renderKeyPickers(i);
}
/* 使用客户端目录中的完整 ID 保存 Key 的模型权限。 */
async function loadKeyModelCatalog(row){
  const bound = row && row.realm;
  const catalogue = await getJSON('/v1/models');
  return (catalogue.data || []).filter(model => !bound || model.route_realm === bound);
}
async function renderKeyPickers(i){
  const row = API_KEY_ROWS[i];
  if(!row) return;
  const realm = document.getElementById('editKeyRealm_' + i)?.value ?? row.realm;
  const modelList = document.getElementById('editKeyModelList_' + i);
  if(modelList){
    modelList.innerHTML = '<div style="font-size:12px;color:var(--dim);padding:4px">正在加载模型清单…</div>';
    let models = [];
    try { models = await loadKeyModelCatalog({realm}); } catch(e) { models = []; }
    const picker = document.getElementById('editKeyModelPicker_' + i);
    if(picker) picker.dataset.realm = realm || '';
    if(!(models || []).length){
      modelList.innerHTML = '<div style="font-size:12px;color:var(--warn);padding:4px">模型清单为空或加载失败，<a href="javascript:void(0)" onclick="renderKeyPickers(' + i + ')">重试</a></div>';
    } else {
      // 绑定了出口的 Key 只列该出口的目录：用已有的出口徽章说明范围，不新增
      // 需要翻译的句子（词典按整句匹配，新句在英文 / 正體界面会回落中文）。
      const boundHint = realm
        ? '<div style="padding:2px 4px 6px">' + keyRealmBadge(realm, 10) + '</div>'
        : '';
      modelList.innerHTML = boundHint + models.map(m => {
        const id = String((m && m.id) || '');
        if(!id) return '';
        const checked = keyModelExact(row).indexOf(id.toLowerCase()) >= 0 ? ' checked' : '';
        const tag = (m && m.route_realm === 'codearts')
          ? '<span class="realm-badge-codearts" style="font-size:10px;padding:0 5px;margin-left:4px">CodeArts</span>'
          : '';
        return '<label class="key-pick-row" data-search="' + esc(id.toLowerCase()) + '" style="display:flex;align-items:center;gap:6px;font-size:12px;padding:3px 4px"><input type="checkbox" value="' + esc(id) + '"' + checked + ' onchange="toggleKeyModel(' + i + ',this)">' + esc(id) + tag + '</label>';
      }).join('');
    }
    updateKeyModelSummary(i);
  }
  const accountList = document.getElementById('editKeyAccountList_' + i);
  if(accountList){
    if(!(window.ACCOUNTS || []).length && typeof loadAccounts === 'function'){
      try { await loadAccounts(); } catch(e) { /* keep the empty hint */ }
    }
    // CodeArts accounts live in a separate pool and endpoint. The key allow-list
    // is just a set of UIDs, so the picker must merge both sources or a Key that
    // follows / is bound to the CodeArts exit can never select its accounts.
    const codeartsOn = row.realm === 'codearts'
      || (window.REALM_OPTIONS || []).indexOf('codearts') >= 0;
    if(codeartsOn && !window.CODEARTS_OVERVIEW && typeof getJSON === 'function'){
      try { window.CODEARTS_OVERVIEW = await getJSON('/codearts/overview'); }
      catch(e) { /* a CodeArts read failure must not blank the WorkBuddy list */ }
    }
    const accts = [];
    const seenUids = new Set();
    (window.ACCOUNTS || []).forEach(a => {
      const uid = String((a && a.uid) || '');
      if(!uid || seenUids.has(uid)) return;
      seenUids.add(uid);
      accts.push(a);
    });
    if(codeartsOn){
      (((window.CODEARTS_OVERVIEW || {}).accounts) || []).forEach(a => {
        const uid = String((a && a.uid) || '');
        if(!uid || seenUids.has(uid)) return;
        seenUids.add(uid);
        accts.push({
          uid: uid,
          nickname: a.nickname || a.user_name || uid,
          note: a.note || '',
          realm: 'codearts',
          group: 'CodeArts'
        });
      });
    }
    for(const a of window.MINIMAX_ACCOUNTS || []){
      if(!seenUids.has(a.uid)) accts.push({uid: a.uid, nickname: a.name, realm: 'minimax', group: 'MiniMax'});
    }
    for(const channel of API_TEXT_CHANNELS){
      for(const account of window.API_CHANNEL_ACCOUNTS?.[channel] || []){
        accts.push({uid: account.uid, nickname: account.name, realm: channel, group: realmLabel(channel)});
      }
    }
    if(realm === 'minimax' || API_TEXT_CHANNELS.includes(realm)){
      for(let index = accts.length - 1; index >= 0; index--){
        if(accts[index].realm !== realm) accts.splice(index, 1);
      }
    }
    const groupSelect = document.getElementById('editKeyAccountGroup_' + i);
    if(groupSelect){
      const groups = Array.from(new Set(accts.map(a => String((a && a.group) || '').trim()).filter(Boolean))).sort();
      const current = String(groupSelect.value || '');
      groupSelect.innerHTML = '<option value="">全部分组</option>' + groups.map(g =>
        '<option value="' + esc(g) + '">' + esc(g) + '</option>').join('');
      groupSelect.value = groups.indexOf(current) >= 0 ? current : '';
    }
    accountList.innerHTML = accts.map(a => {
      const uid = String((a && a.uid) || '');
      if(!uid) return '';
      const note = String(a.note || '').trim();
      const group = String(a.group || '').trim();
      const realm = String(a.realm || '').trim();
      const realmText = realm && realm.toLowerCase() !== group.toLowerCase()
        ? ' · ' + realm : '';
      const label = (a.nickname || uid.slice(0, 8)) + (note ? ' · ' + note : '') + ' · ' + uid.slice(0, 8) + realmText + (group ? ' · ' + group : '');
      const checked = (row.accounts || []).indexOf(uid) >= 0 ? ' checked' : '';
      return '<label class="key-pick-row" data-group="' + esc(group) + '" data-search="' + esc((label + ' ' + uid).toLowerCase()) + '" style="display:flex;align-items:center;gap:6px;font-size:12px;padding:3px 4px"><input type="checkbox" value="' + esc(uid) + '"' + checked + ' onchange="toggleKeyAccount(' + i + ',this)">' + esc(label) + '</label>';
    }).join('') || '<div style="font-size:12px;color:var(--warn);padding:4px">账号列表为空或加载失败，<a href="javascript:void(0)" onclick="renderKeyPickers(' + i + ')">重试</a></div>';
    updateKeyAccountSummary(i);
  }
}
function toggleKeyModel(i, el){
  const row = API_KEY_ROWS[i];
  if(!row) return;
  const exact = new Set(keyModelExact(row));
  const model = el.value.toLowerCase();
  if(el.checked) exact.add(model); else exact.delete(model);
  row.models = keyModelWildcards(row).concat(Array.from(exact).sort());
  updateKeyModelSummary(i, true);
}
function toggleKeyAccount(i, el){
  const row = API_KEY_ROWS[i];
  if(!row) return;
  const set = new Set(row.accounts || []);
  if(el.checked) set.add(el.value); else set.delete(el.value);
  row.accounts = Array.from(set).sort();
  updateKeyAccountSummary(i);
}
function setKeyModelsAll(i, on){
  const list = document.getElementById('editKeyModelList_' + i);
  const row = API_KEY_ROWS[i];
  if(!list || !row) return;
  const exact = new Set(keyModelExact(row));
  list.querySelectorAll('input[type=checkbox]').forEach(el => {
    el.checked = on;
    const model = el.value.toLowerCase();
    if(on) exact.add(model); else exact.delete(model);
  });
  row.models = keyModelWildcards(row).concat(Array.from(exact).sort());
  updateKeyModelSummary(i, true);
}
function setKeyAccountsAll(i, on){
  const list = document.getElementById('editKeyAccountList_' + i);
  const row = API_KEY_ROWS[i];
  if(!list || !row) return;
  list.querySelectorAll('input[type=checkbox]').forEach(el => { el.checked = on; });
  row.accounts = on
    ? Array.from(list.querySelectorAll('input[type=checkbox]')).map(el => el.value).sort()
    : [];
  updateKeyAccountSummary(i);
}
function addKeyAccountsFromGroup(i, on){
  const row = API_KEY_ROWS[i];
  const list = document.getElementById('editKeyAccountList_' + i);
  const picker = document.getElementById('editKeyAccountGroup_' + i);
  if(!row || !list || !picker || !picker.value) return;
  const group = picker.value;
  const set = new Set(row.accounts || []);
  list.querySelectorAll('input[type=checkbox]').forEach(el => {
    const item = el.closest('.key-pick-row');
    if(!item || item.getAttribute('data-group') !== group) return;
    el.checked = on;
    if(on) set.add(el.value); else set.delete(el.value);
  });
  row.accounts = Array.from(set).sort();
  updateKeyAccountSummary(i);
}
function filterKeyModelPicker(i){
  const input = document.getElementById('editKeyModelSearch_' + i);
  const list = document.getElementById('editKeyModelList_' + i);
  if(!list) return;
  const q = String((input && input.value) || '').trim().toLowerCase();
  list.querySelectorAll('.key-pick-row').forEach(el => {
    el.style.display = !q || (el.getAttribute('data-search') || '').indexOf(q) >= 0 ? 'flex' : 'none';
  });
}
function filterKeyAccountPicker(i){
  const input = document.getElementById('editKeyAccountSearch_' + i);
  const picker = document.getElementById('editKeyAccountGroup_' + i);
  const list = document.getElementById('editKeyAccountList_' + i);
  if(!list) return;
  const q = String((input && input.value) || '').trim().toLowerCase();
  const group = String((picker && picker.value) || '');
  list.querySelectorAll('.key-pick-row').forEach(el => {
    const searchHit = !q || (el.getAttribute('data-search') || '').indexOf(q) >= 0;
    const groupHit = !group || el.getAttribute('data-group') === group;
    el.style.display = searchHit && groupHit ? 'flex' : 'none';
  });
}

function openEditKey(index){
  if(!API_KEY_ROWS[index]) return;
  API_KEY_ROWS[index]._editing = true;
  renderKeyRows();
}

function cancelEditKey(index){
  if(!API_KEY_ROWS[index]) return;
  if(!API_KEY_ROWS[index].id && !API_KEY_ROWS[index].masked){
    API_KEY_ROWS.splice(index, 1);
  } else {
    API_KEY_ROWS[index]._editing = false;
  }
  renderKeyRows();
}

function generateKeyForEdit(index){
  const el = document.getElementById('editKeyValue_' + index);
  if(el){
    el.value = randomKeyValue();
  }
}

async function saveSingleKey(index, btn){
  const row = API_KEY_ROWS[index];
  if(!row) return;
  const nameInput = document.getElementById('editKeyName_' + index);
  const realmSelect = document.getElementById('editKeyRealm_' + index);
  const keyInput = document.getElementById('editKeyValue_' + index);
    const concInput = document.getElementById('editKeyConc_' + index);

  const name = nameInput ? nameInput.value.trim() : (row.name || '');
  const realm = realmSelect ? realmSelect.value : (row.realm || '');
  const keyVal = keyInput ? keyInput.value.trim() : (row.key || '');

  if(!keyVal && !row.masked){
    toast('API Key 不能为空', 'warn');
    return;
  }

  row.name = name || '未命名';
  row.realm = realm;
  row.models = Array.isArray(row.models) ? row.models.slice() : [];
  row.accounts = Array.isArray(row.accounts) ? row.accounts.slice() : [];
    row.concurrency_limit = Math.max(0, parseInt((concInput ? concInput.value : row.concurrency_limit) || 0, 10) || 0);
  const dailyInput = document.getElementById('editKeyDaily_' + index);
  row.daily_token_limit = Math.max(0, parseInt((dailyInput ? dailyInput.value : row.daily_token_limit) || 0, 10) || 0);
  if(keyVal) row.key = keyVal;
  row._editing = false;

  if(btn) btn.disabled = true;
  try {
    if(!await saveApiKeys()) return;
    toast('API Key [' + row.name + '] 已保存', 'ok');
  } catch(e){
    toast('保存失败: ' + e.message, 'bad');
  }
}

async function toggleKeyRow(index){
  const row = API_KEY_ROWS[index];
  if(!row) return;
  row.enabled = !row.enabled;
  try {
    if(!await saveApiKeys()){
      // The save was rejected; put the switch back so the row does not lie.
      row.enabled = !row.enabled;
      renderKeyRows();
      return;
    }
    toast(row.enabled ? 'Key [' + row.name + '] 已启用' : 'Key [' + row.name + '] 已禁用', 'ok');
  } catch(e){
    row.enabled = !row.enabled;
    renderKeyRows();
    toast('操作失败: ' + e.message, 'bad');
  }
}

async function removeKeyRow(index){
  const row = API_KEY_ROWS[index];
  if(!row) return;
  if(!confirm('确定删除 API Key [' + (row.name || '未命名') + '] 吗？密钥会被抹掉且无法恢复；看板里它已经产生的历史用量仍会保留这个名字。')) return;
  if(row.id && DELETED_KEY_IDS.indexOf(row.id) === -1) DELETED_KEY_IDS.push(row.id);
  API_KEY_ROWS.splice(index, 1);
  try {
    if(!await saveApiKeys()){
      // The server kept the key; drop the pending delete and resync the list
      // so the row comes back instead of lingering as a phantom.
      DELETED_KEY_IDS = DELETED_KEY_IDS.filter(id => id !== row.id);
      await loadSettings();
      return;
    }
    toast('已删除 API Key', 'ok');
  } catch(e){
    toast('删除失败: ' + e.message, 'bad');
  }
}

function addApiKeyRow(){
  API_KEY_ROWS.push({
    id: '',
    name: '',
    key: randomKeyValue(),
    realm: '',
    models: [],
      concurrency_limit: 0,
    daily_token_limit: 0,
    enabled: true,
    masked: '',
    _editing: true
  });
  renderKeyRows();
  setTimeout(() => {
    const el = document.getElementById('editKeyName_' + (API_KEY_ROWS.length - 1));
    if(el) el.focus();
  }, 50);
}
/* Copy the key in a row, fetching the stored value when the field is blank
   (the panel only ever displays a masked key).

   Safari ties navigator.clipboard to the click's transient activation: an
   `await` before the write drops it and the promise rejects with
   NotAllowedError ("... not allowed by the user agent ..."). Chrome is looser
   about "recent activation", which is why only Safari fails here. So copy
   synchronously when the value is already in hand, and when it has to be
   fetched hand the plaintext to the clipboard as a promise inside a
   ClipboardItem -- the one asynchronous copy form Safari accepts. */
async function copyKeyRow(index){
  const row = API_KEY_ROWS[index];
  if(!row) return;
  const btn = document.getElementById('copyBtn' + index);
  const markCopied = () => {
    if(!btn) return;
    const old = btn.textContent;
    btn.textContent = '已复制';
    setTimeout(() => { btn.textContent = old; }, 1600);
  };
  const value = (row.key || '').trim();
  try {
    if(value){
      // Already in hand: copy without yielding, keeping the click activation.
      await writeClipboard(value);
      markCopied();
      toast('已复制到剪贴板', 'ok');
      return;
    }
    if(!row.id){
      toast('这一行还没有 Key，点「随机生成」或直接填写', 'warn');
      return;
    }
    const reveal = () => getJSON('/settings/reveal?id=' + encodeURIComponent(row.id))
      .then(d => (d.key || '').trim());
    if(window.ClipboardItem && navigator.clipboard && window.isSecureContext){
      // write() is called synchronously inside the click handler; the plaintext
      // arrives later through the item's promise.
      const item = new ClipboardItem({
        'text/plain': reveal().then(k => {
          if(!k) throw new Error('这一行还没有 Key');
          return new Blob([k], { type: 'text/plain' });
        }),
      });
      await navigator.clipboard.write([item]);
    } else {
      // Older engines / insecure context: fetch first, then the textarea path.
      const k = await reveal();
      if(!k){
        toast('这一行还没有 Key，点「随机生成」或直接填写', 'warn');
        return;
      }
      await writeClipboard(k);
    }
    markCopied();
    toast('已复制到剪贴板', 'ok');
  } catch(e) {
    toast('复制失败: ' + e.message, 'bad');
  }
}

async function writeClipboard(text){
  // navigator.clipboard needs a secure context; plain http on a LAN address
  // does not qualify, so fall back to a temporary textarea.
  if(navigator.clipboard && window.isSecureContext){
    await navigator.clipboard.writeText(text);
    return;
  }
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position:fixed;top:-1000px;opacity:0';
  document.body.appendChild(area);
  area.select();
  area.setSelectionRange(0, area.value.length);
  const ok = document.execCommand('copy');
  document.body.removeChild(area);
  if(!ok) throw new Error('浏览器拒绝了复制操作');
}

/* Save the whole visible list, plus the ids the user explicitly removed.
   Returns true when the server accepted the save.

   The submit is an upsert: the server retires only the ids named in
   `deleted_api_key_ids` and leaves every other stored key alone. That is what
   keeps a stale or incomplete list from wiping keys the user never removed,
   which is how "adding a new key" used to lose the old ones. */
async function saveApiKeys(btn){
  const payload = API_KEY_ROWS
    .filter(row => !row.id || DELETED_KEY_IDS.indexOf(row.id) === -1)
    .map(row => ({
      id: row.id || '',
      name: row.name || '',
      realm: row.realm || '',
      models: row.models || [],
      accounts: row.accounts || [],
        concurrency_limit: parseInt(row.concurrency_limit || 0, 10) || 0,
        daily_token_limit: parseInt(row.daily_token_limit || 0, 10) || 0,
      enabled: row.enabled !== false,
      // Blank means "keep the stored key", which the server honours per row.
      key: (row.key || '').trim(),
    }));
  if(API_KEY_ROWS.some(row => !row.masked && !row.id && !(row.key || '').trim())){
    toast('新增的行还没有填写 Key', 'warn');
    return false;
  }
  // Several callers save without going through a button (saveSingleKey,
  // toggleKeyRow, removeKeyRow), so a missing button must not abort the save.
  if(btn) btn.disabled = true;
  try {
    await postJSON('/settings/save', {
      api_keys: payload,
      deleted_api_key_ids: DELETED_KEY_IDS.slice(),
    });
    DELETED_KEY_IDS = [];
    toast('已保存 ' + payload.length + ' 个 Key', 'ok');
    // Reload before returning: the next edit must start from the ids the
    // server just minted, or a quick second save would resubmit the rows with
    // empty ids and duplicate them.
    await loadSettings();
    return true;
  } catch(e) {
    toast('保存失败: ' + e.message, 'bad');
    return false;
  } finally {
    if(btn) btn.disabled = false;
  }
}

let PROXY_SLOTS = [];
/* 编辑器里有未保存改动时为 true（issue #79）。
 *
 * 刷新槽位是「拉服务端列表 → 整体替换 → 重绘整张表」，而「+ 添加槽位」只是把
 * 一行 push 进本地列表、服务端并不知道它存在；loadAccounts() 每 15 秒会顺带
 * 刷新一次槽位，于是刚加的那行（以及改了一半的已有行）会被服务端的旧列表顶掉。
 * 置位期间跳过刷新，保存成功后清零。 */
let SLOTS_DIRTY = false;
let SLOT_DISCOVER = [];

function slotSelectHtml(a){
  const current = a.proxySlot || '';
  // A legacy per-account proxy URL still routes traffic while no slot is
  // bound. Surface it instead of pretending the account is direct.
  const legacy = (!current && a.proxy) ? String(a.proxy) : '';
  const legacyLabel = legacy.length > 28 ? legacy.slice(0, 25) + '...' : legacy;
  const opts = [];
  if(legacy){
    opts.push('<option value="__legacy__" selected>旧代理：' + esc(legacyLabel) + '</option>');
    opts.push('<option value="">直连（清除旧代理）</option>');
  } else {
    opts.push('<option value=""' + (current ? '' : ' selected') + '>直连</option>');
  }
  opts.push.apply(opts, PROXY_SLOTS.map(s =>
    '<option value="' + esc(s.id) + '"' + (s.id === current ? ' selected' : '') + '>'
    + esc(s.label || s.name || s.id) + (s.enabled === false ? '（停用）' : '') + '</option>'));
  const uidAttr = esc(String(a.uid || '').replace(/[^\w.@-]/g, ''));
  return '<select class="slot-select" onchange="setAccountSlot(&quot;' + uidAttr + '&quot;, this.value, this)">'
    + opts.join('') + '</select>';
}

async function setAccountSlot(uid, slotId, el){
  if(slotId === '__legacy__') return;
  if(el) el.disabled = true;
  try{
    await postJSON('/accounts/set', {uid: uid, proxySlot: slotId});
    toast('出口已更新', 'ok');
    await loadAccounts();
    await loadProxySlots();
  }catch(e){
    toast('出口更新失败: ' + e.message, 'bad');
  }finally{
    if(el) el.disabled = false;
  }
}

async function loadProxySlots(force){
  // 编辑器有未保存改动时不动它：轮询与「切到设置页」都不该覆盖正在填的内容。
  if(SLOTS_DIRTY && !force) return;
  try{
    const r = await getJSON('/proxy/slots');
    PROXY_SLOTS = r.slots || [];
    renderProxySlots();
  }catch(e){
    // Panel not logged in yet; actions on the settings page surface errors.
  }
}

/* 标题旁的状态提示。单独抽出来，是因为标记「未保存」时只能更新这段文字，
 * 不能重绘表格——重绘会让正在输入的那个框失焦。 */
function renderSlotState(){
  const stateEl = document.getElementById('slotState');
  if(!stateEl) return;
  const parts = [];
  if(PROXY_SLOTS.length) parts.push(PROXY_SLOTS.length + ' 个');
  if(SLOTS_DIRTY) parts.push('未保存');
  stateEl.textContent = parts.length ? ('（' + parts.join(' · ') + '）') : '';
  stateEl.style.color = SLOTS_DIRTY ? 'var(--warn)' : '';
}

function markSlotsDirty(){
  if(SLOTS_DIRTY) return;
  SLOTS_DIRTY = true;
  renderSlotState();
}

/* 出口信息的展示口径，与服务端 wb_ipintel 保持一致：hosting 地址算机房，
   其余算住宅；国家名由查询服务直接给中文。 */
const IP_TYPE_LABELS = {residential: '住宅', datacenter: '机房'};

function ipTypeLabel(t){ return IP_TYPE_LABELS[t] || ''; }

/* 默认名称：国家 + 类型（如「美国 住宅」）。没有国家就不自动命名——只有
   「住宅」两个字区分不了不同槽位，此时回退显示槽位 id。 */
function autoSlotName(c){
  const where = String((c && c.country) || '').trim();
  if(!where) return '';
  const kind = ipTypeLabel(c && c.ip_type);
  return kind ? (where + ' ' + kind) : where;
}

/* 保存时要把探测到的出口字段一起送回，否则一次保存就把它们抹掉了。 */
function slotPayload(){
  return PROXY_SLOTS.map(s => ({
    id: s.id || '', name: s.name || '', url: (s.url || '').trim(),
    enabled: s.enabled !== false,
    ip: s.ip || '', country: s.country || '', country_code: s.country_code || '',
    ip_type: s.ip_type || '', isp: s.isp || '', asn: s.asn || '',
    probed_at: s.probed_at || 0,
  }));
}

function slotExitHtml(s){
  if(!s.ip) return '<span style="color:var(--dim-light)">未探测</span>';
  const kind = ipTypeLabel(s.ip_type);
  const badge = kind
    ? '<span class="badge ' + (kind === '住宅' ? 's' : '') + '" style="font-size:11px">' + kind + '</span>'
    : '';
  const where = [s.country ? esc(s.country) : '', badge].filter(Boolean).join(' ');
  const tip = [s.isp, s.asn].filter(Boolean).join(' · ');
  return '<div class="mono" style="font-size:12px">' + esc(s.ip) + '</div>'
    + '<div style="font-size:12px;color:var(--dim);margin-top:2px"'
    + (tip ? ' title="' + esc(tip) + '"' : '') + '>'
    + (where || '<span style="color:var(--dim-light)">国家未知</span>') + '</div>';
}

function renderProxySlots(){
  const box = document.getElementById('slotList');
  if(!box) return;
  renderSlotState();
  if(!PROXY_SLOTS.length){
    box.innerHTML = '<div class="hint" style="color:var(--dim)">还没有代理槽。点击「自动发现 mihomo 端口」或「+ 添加槽位」。</div>';
    return;
  }
  box.innerHTML = '<div class="table-wrap"><table class="data-cards"><thead><tr>'
    + '<th style="width:150px">名称</th>'
    + '<th>代理地址</th>'
    + '<th style="width:150px">出口</th>'
    + '<th style="width:90px;text-align:center">启用</th>'
    + '<th style="width:90px;text-align:center">绑定账号</th>'
    + '<th style="width:190px;text-align:center">操作</th>'
    + '</tr></thead><tbody>'
    + PROXY_SLOTS.map((s, i) =>
        '<tr>'
        + '<td data-label="名称"><input value="' + esc(s.name || '') + '" placeholder="' + esc(s.label || '') + '" oninput="PROXY_SLOTS[' + i + '].name=this.value; markSlotsDirty()" class="slot-input"></td>'
        + '<td data-label="代理地址"><input value="' + esc(s.url || '') + '" oninput="PROXY_SLOTS[' + i + '].url=this.value; markSlotsDirty()" class="slot-input mono"></td>'
        + '<td data-label="出口">' + slotExitHtml(s) + '</td>'
        + '<td style="text-align:center" data-label="启用"><input type="checkbox" ' + (s.enabled === false ? '' : 'checked')
        +   ' onchange="PROXY_SLOTS[' + i + '].enabled=this.checked; markSlotsDirty()"></td>'
        + '<td style="text-align:center" data-label="绑定账号">' + (s.bound || 0) + '</td>'
        + '<td style="text-align:center;white-space:nowrap" data-label="">'
        +   '<button class="sec mini" onclick="testProxySlot(' + i + ', this)">测试</button> '
        +   '<button class="danger mini" onclick="removeProxySlot(' + i + ')">删除</button>'
        + '</td></tr>'
      ).join('')
    + '</tbody></table></div>'
    + '<div class="legend"><span>「绑定账号」只统计已启用账号；停用账号会自动释放槽位，重新启用后需重新绑定。在网关页账号表的「出口」下拉中调整绑定。名称留空时按出口自动显示「国家 类型」，点「测试」会补全出口信息并据此命名。</span></div>';
  applyTableSort('slotList');
}

function addProxySlotRow(){
  SLOTS_DIRTY = true;
  // 名称留空：探测到出口后按「国家 类型」自动命名，填过就按填的显示。
  PROXY_SLOTS.push({id: '', name: '', url: '', enabled: true, bound: 0});
  renderProxySlots();
}

function removeProxySlot(index){
  const s = PROXY_SLOTS[index];
  if(!s) return;
  if((s.bound || 0) > 0 && !confirm('该槽位被 ' + s.bound + ' 个账号绑定，删除后它们将回退直连。继续？')) return;
  SLOTS_DIRTY = true;
  PROXY_SLOTS.splice(index, 1);
  renderProxySlots();
}

async function saveProxySlots(btn){
  if(btn) btn.disabled = true;
  try{
      const r = await postJSON('/proxy/slots/save', {slots: slotPayload()});
      PROXY_SLOTS = r.slots || [];
      SLOTS_DIRTY = false;
      renderProxySlots();
      await loadAccounts();
      toast('已保存 ' + PROXY_SLOTS.length + ' 个代理槽', 'ok');
  }catch(e){
    toast('保存失败: ' + e.message, 'bad');
  }finally{
    if(btn) btn.disabled = false;
  }
}

async function testProxySlot(index, btn){
  const s = PROXY_SLOTS[index];
  if(!s || !s.url){ toast('槽位还没有填写代理地址', 'warn'); return; }
  if(btn){ btn.disabled = true; btn.textContent = '测试中...'; }
  try{
    let id = s.id;
    if(!id){
      const r = await postJSON('/proxy/slots/save', {slots: slotPayload()});
      PROXY_SLOTS = r.slots || [];
      SLOTS_DIRTY = false;
      renderProxySlots();
      id = (PROXY_SLOTS[index] || {}).id;
    }
    const r = await postJSON('/proxy/slots/test', {id: id});
    if(r.ok){
      // 服务端已把出口信息写进槽位，这里只把这一行同步过来，不整表重载——
      // 其他行里还没保存的输入都还在 PROXY_SLOTS 里，重绘不会丢。
      const row = PROXY_SLOTS[index];
      if(row && r.slot){
        ['ip', 'country', 'country_code', 'ip_type', 'isp', 'asn', 'probed_at'].forEach(k => {
          if(r.slot[k] !== undefined) row[k] = r.slot[k];
        });
        if(r.slot.name) row.name = r.slot.name;
        row.label = row.name || autoSlotName(row) || row.id;
        renderProxySlots();
      }
      const where = [r.country, ipTypeLabel(r.ip_type)].filter(Boolean).join(' ');
      toast('出口 ' + r.exit_ip + (where ? ' · ' + where : '') + '（' + r.latency_ms + 'ms）', 'ok');
    }else{
      toast('测试失败: ' + (r.error || 'unknown'), 'bad');
    }
  }catch(e){
    toast('测试失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '测试'; }
  }
}

function renderSubBridgeCatalog(r){
  const box = document.getElementById('slotDiscover');
  if(!box) return;
  const list = r.nodes || [];
  if(!list.length){
    box.innerHTML = '<div style="margin-top:14px"><div style="font-size:12px;color:var(--dim)">订阅解析成功，但没有可用节点</div></div>';
    return;
  }
  box.innerHTML = '<div style="margin-top:14px"><div style="font-size:12px;color:var(--dim);margin-bottom:8px">'
    + '勾选要开启的节点（只勾选真正要用的，避免开太多端口）：'
    + '<button class="sec mini" style="margin-left:8px" onclick="subBridgeSelectAll(true)">全选</button>'
    + '<button class="sec mini" style="margin-left:6px" onclick="subBridgeSelectAll(false)">全不选</button>'
    + '</div>'
    + list.map(x =>
        '<label style="display:flex;align-items:center;gap:8px;padding:4px 0;font-size:13px">'
        + '<input type="checkbox" class="fx-import" data-node="' + esc(x.id || x.name) + '" data-kind="' + esc(x.type) + '">'
        + '<span class="mono" style="max-width:340px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(x.name) + '</span>'
        + '<span style="color:var(--dim)">' + esc(x.type) + (x.server ? (' · ' + esc(x.server) + ':' + x.port) : '') + '</span>'
        + '</label>').join('')
    + '<div style="margin-top:8px">'
    + '<button class="sec" onclick="subBridgeApplyPicked(this)">保存选择并开槽</button>'
    + '</div></div>';
}

function subBridgeSelectAll(on){
  document.querySelectorAll('#slotDiscover input.fx-import').forEach(el => { el.checked = on; });
}

async function subBridgeApplyPicked(btn){
  const nodes = Array.from(document.querySelectorAll('#slotDiscover input.fx-import:checked'))
    .map(el => el.dataset.node);
  if(!nodes.length){ toast('没有勾选任何节点', 'warn'); return; }
  if(btn){ btn.disabled = true; btn.textContent = '保存并开槽中...'; }
  try{
    const r = await postJSON('/proxy/subbridge', {action: 'apply', nodes, import: true});
    if(r && r.ok){
      const total = r.slots_total || (r.reachable || []).length;
      const ready = r.slots_ready || (r.reachable || []).filter(x => x.ok).length;
      const down = Math.max(0, total - ready);
      toast('已更新 ' + total + ' 个槽位：' + ready + ' 个可用' +
        (down ? '，' + down + ' 个暂不可用（已保留为关闭状态）' : '') +
        '；旧订阅槽位已替换', down ? 'warn' : 'ok');
      await loadProxySlots(true);
      await loadAccounts();
    }else{
      toast('开槽失败: ' + ((r && r.error) || 'unknown'), 'bad');
    }
  }catch(e){
    toast('开槽失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '保存选择并开槽'; }
  }
}

function updateSubBridgeTextarea(subs){
  const box = document.getElementById('subBridgeSubs');
  if(box && Array.isArray(subs)) box.value = subs.join('\n');
}

function subBridgeLinesFromTextarea(){
  const box = document.getElementById('subBridgeSubs');
  if(!box) return [];
  return (box.value || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

async function loadSubBridgeSubs(btn){
  if(btn){ btn.disabled = true; btn.textContent = '读取中...'; }
  try{
    const r = await postJSON('/proxy/subbridge', {action: 'list'});
    if(r && r.ok){
      updateSubBridgeTextarea(r.subs);
      renderSubBridgeCatalog(r);
      toast('解析到 ' + ((r.nodes || []).length) + ' 个节点，请勾选', 'ok');
    }else{
      toast('解析失败: ' + ((r && r.error) || 'unknown'), 'bad');
    }
  }catch(e){
    toast('解析失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '读取当前订阅'; }
  }
}

async function saveSubBridgeSubs(btn, listAfter){
  const subs = subBridgeLinesFromTextarea();
  if(!subs.length){ toast('请至少填写一条订阅或代理链接', 'warn'); return; }
  if(btn){ btn.disabled = true; btn.textContent = listAfter ? '保存并解析中...' : '保存中...'; }
  try{
    const r = await postJSON('/proxy/subbridge', {action: 'list', subs});
    if(r && r.ok){
      updateSubBridgeTextarea(r.subs);
      if(listAfter){ renderSubBridgeCatalog(r); toast('已解析 ' + ((r.nodes || []).length) + ' 个节点，请勾选', 'ok'); }
      else { toast('订阅已保存', 'ok'); }
    }else{
      toast('保存失败: ' + ((r && r.error) || 'unknown'), 'bad');
    }
  }catch(e){
    toast('保存失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = listAfter ? '保存并转换' : '保存订阅'; }
  }
}

async function subBridgeRequest(btn, action, busyText){
  if(btn){ btn.disabled = true; btn.textContent = busyText; }
  try{
    const r = await postJSON('/proxy/subbridge', {action});
    if(r && r.ok && action === 'list'){
      updateSubBridgeTextarea(r.subs);
      renderSubBridgeCatalog(r);
    } else if(r && r.ok && action === 'test'){
      const box = document.getElementById('slotDiscover');
      if(box) box.innerHTML = '<div style="margin-top:14px"><div style="font-size:12px;color:var(--dim)">'
        + '桥接正常，版本 ' + esc(r.version || '') + '</div></div>';
    }
    if(r && r.ok && action === 'test'){ toast('桥接正常', 'ok'); }
    else if(!(r && r.ok)){ toast('操作失败: ' + (r.error || 'unknown'), 'bad'); }
  }catch(e){
    toast('操作失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = action === 'refresh' ? '订阅转换并导入' : '测试订阅转换'; }
  }
}

async function runSubBridgeTest(btn){ await subBridgeRequest(btn, 'test', '测试中...'); }
async function runSubBridgeImport(btn){ await subBridgeRequest(btn, 'list', '解析中...'); }

async function discoverProxySlots(btn){
  if(btn){ btn.disabled = true; btn.textContent = '探测中...'; }
  try{
    const r = await postJSON('/proxy/discover', {});
    SLOT_DISCOVER = r.candidates || [];
    renderDiscover();
    const ok = SLOT_DISCOVER.filter(c => c.reachable).length;
    toast('发现 ' + ok + ' 个可用出口', ok ? 'ok' : 'warn');
  }catch(e){
    toast('自动发现失败: ' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '自动发现 mihomo 端口'; }
  }
}

function renderDiscover(){
  const box = document.getElementById('slotDiscover');
  if(!box) return;
  if(!SLOT_DISCOVER.length){ box.innerHTML = ''; return; }
  box.innerHTML = '<div style="margin-top:14px"><div style="font-size:12px;color:var(--dim);margin-bottom:8px">'
    + '勾选要导入为槽位的出口：</div>'
    + SLOT_DISCOVER.map((c, i) =>
        '<label style="display:flex;align-items:center;gap:8px;padding:6px 0;font-size:13px">'
        + '<input type="checkbox" ' + (c.reachable ? 'checked' : 'disabled') + ' data-idx="' + i + '">'
        + '<span class="mono">' + esc(c.url) + '</span>'
        + '<span style="color:' + (c.reachable ? 'var(--accent2)' : 'var(--bad)') + '">'
        + (c.reachable
            ? ('出口 ' + esc(c.exit_ip)
               + (autoSlotName(c) ? ' · ' + esc(autoSlotName(c)) : '')
               + ' · ' + c.latency_ms + 'ms')
            : '不可达') + '</span>'
        + '</label>').join('')
    + '<button class="sec" onclick="importDiscovered()" style="margin-top:8px">导入勾选的出口</button></div>';
}

function importDiscovered(){
  const box = document.getElementById('slotDiscover');
  if(!box) return;
  const picked = Array.from(box.querySelectorAll('input[type=checkbox]:checked')).map(el => SLOT_DISCOVER[+el.dataset.idx]);
  if(!picked.length){ toast('没有勾选任何出口', 'warn'); return; }
  picked.forEach(c => {
    if(PROXY_SLOTS.some(s => s.url === c.url)) return;
    // 导入时就把探测到的出口信息一起带上。名称留空：空名称 = 「按出口自动命名」，
    // 标签由 country/ip_type 每次现算，所以出口换了名字跟着换；写进 name 就成了
    // 用户名称，会被 slot_label() 永久优先，出口变了也还显示旧的国家。
    PROXY_SLOTS.push({
      id: '', name: '', url: c.url, enabled: true, bound: 0,
      ip: c.exit_ip || '', country: c.country || '', country_code: c.country_code || '',
      ip_type: c.ip_type || '', isp: c.isp || '', asn: c.asn || '',
      probed_at: Math.floor(Date.now() / 1000),
    });
  });
  renderProxySlots();
  toast('已加入 ' + picked.length + ' 个槽位，记得点「保存槽位」', 'ok');
}

async function autoAssignSlots(btn){
  // Only fills in accounts that have no exit yet: an account that is already
  // bound keeps its slot, so this is not a rebalancer.
  const button = btn;
  const originalText = button ? button.textContent : '';
  if(button){ button.disabled = true; button.textContent = '正在读取账号...'; }
  try{
    const fresh = await getJSON('/accounts?realm=all');
    window.ACCOUNTS = fresh.accounts || [];
    // 作用范围与其它批量按钮一致：有勾选只处理勾选的号，没有勾选处理当前筛选
    // 结果。already-bound 的账号仍然跳过，这里不是重分配器。
    const scope = acctScopeUids();
    const want = new Set(scope.uids);
    if(!scope.uids.length){ toast('当前没有可分配代理的账号', 'warn'); return; }
    const unbound = (window.ACCOUNTS || [])
      .filter(a => want.has(String(a.uid || '')) && a.enabled && !a.proxySlot);
    if(!unbound.length){ toast('这批账号都已绑定代理出口', 'ok'); return; }
    const slots = PROXY_SLOTS.filter(s => s.enabled !== false);
    if(!slots.length){ toast('没有启用的代理槽，请先在「设置 → 账号代理槽」添加并保存', 'warn'); return; }
    toast('开始为 ' + unbound.length + ' 个未绑定账号分配代理出口', 'ok');
    let ok = 0, failed = 0;
    for(let i = 0; i < unbound.length; i++){
      const a = unbound[i];
      const slot = slots[i % slots.length];
      if(button) button.textContent = '分配中 ' + (i + 1) + '/' + unbound.length;
      try{
        await postJSON('/accounts/set', {uid: a.uid, proxySlot: slot.id});
        ok++;
      }catch(e){
        failed++;
        console.warn('auto assign proxy failed', a.uid, e);
      }
    }
    await loadAccounts();
    await loadProxySlots();
    if(failed) toast('代理分配完成：成功 ' + ok + ' 个，失败 ' + failed + ' 个', failed === unbound.length ? 'bad' : 'warn');
    else toast('已为 ' + ok + ' 个未绑定账号分配代理出口', 'ok');
  }catch(e){
    toast('分配代理失败: ' + e.message, 'bad');
  }finally{
    if(button){ button.disabled = false; button.textContent = originalText || '分配代理'; }
  }
}

/* 智能体配置只在「浏览器和网关进程同一台机器」时成立（issue #246）：服务端 /
   Docker / OpenWrt 部署下看板是远程打开的，一键配置改的是容器或路由器里的
   配置目录，到不了用户自己的电脑。服务端据此回 enabled:false，这里把入口整个
   撤掉；判定失败（网络抖动等）保持可见——本机用户不该因此丢掉这个入口。 */
let AGENTS_AVAILABLE = true;
async function loadAgentsAvailability(){
  try {
    const r = await getJSON('/agents/available');
    if(r && r.enabled === false){
      AGENTS_AVAILABLE = false;
    }
  } catch(e){}
}

function switchMainTab(tab, {initial = false} = {}){
  // 入口被撤掉后（?tab=agents 的书签、上次停留的页签）退回网关页
  if(tab === 'agents' && !AGENTS_AVAILABLE) tab = 'gateway';
  // 被「顶部页签显示」收起来的页面同理：书签与上次停留的页签都不能把内容调出来，
  // 否则页面容器带着 hidden 被点亮，屏幕上一片空白。
  tab = mainTabForLayout(tab);
  if(!MAIN_TABS.includes(tab) || pageHidden(tab)) tab = firstVisiblePage();
  const prevTab = currentMainTab;
  if(!initial && prevTab === tab && document.getElementById('page' + tab[0].toUpperCase() + tab.slice(1))?.classList.contains('active')) return;
  currentMainTab = tab;
  document.documentElement.setAttribute('data-main-tab', tab);
  if(prevTab === 'runtime' && tab !== 'runtime'){
    stopRuntimeRefresh();
    cancelPendingRecentSearch();
  }
  if(prevTab !== tab) closeRecentFailDetail();
  if(prevTab === 'settings' && tab !== 'settings') toggleIdentityVersionEditor(false);
  // 从不轮询账号的页签切过来：立刻拉一次，不等下一轮 15 秒。
  if(!initial && PANEL_READY && accountsTabActive(tab) && !accountsTabActive(prevTab)) loadAccounts(true);
  // Remember the page across reloads. The URL is updated so the address bar
  // matches what is on screen and a copied link reopens the same page;
  // storage covers a plain reload and the ?key= link, which strips the
  // query string on load.
  try {
    const url = new URL(window.location.href);
    url.searchParams.set('tab', tab);
    history.replaceState(null, '', url.toString());
  } catch(e){}
  try { localStorage.setItem(MAIN_TAB_STORE, tab); } catch(e){}
  const pageByKey = {
    overview: document.getElementById('pageOverview'),
    chat: document.getElementById('pageChat'),
    runtime: document.getElementById('pageRuntime'),
    gateway: document.getElementById('pageGateway'),
    accounts: document.getElementById('pageAccounts'),
    api: document.getElementById('pageApi'),
    analytics: document.getElementById('pageAnalytics'),
    tasks: document.getElementById('pageTasks'),
    agents: document.getElementById('pageAgents'),
    media: document.getElementById('pageMedia'),
    settings: document.getElementById('pageSettings'),
    logs: document.getElementById('pageLogs')
  };
  Object.keys(pageByKey).forEach(name => {
    const page = pageByKey[name];
    if(!page) return;
    const on = (name === tab);
    page.classList.toggle('active', on);
    // 每个页面各自按自己的区块重建侧栏；非当前页的区块变化在切过来时补上
    if(on) initPageNav(page);
  });
  if(tab === 'runtime'){
    renderConsoleUsageChart(CONSOLE_INSIGHT_ROWS);
    refresh();
  }
  if(tab === 'chat' && typeof loadChatPage === 'function') loadChatPage();
  if(tab === 'accounts' || tab === 'gateway' || tab === 'agents') updateUI();
  if(tab === 'gateway'){ loadModels(); loadAgentModelSelection(); }
  if(channelEnabled('codearts') && (tab === 'overview' || tab === 'runtime'
    || (tab === 'accounts' && window.VIEW_REALM === 'codearts'))) loadCodeartsOverview();
  if(tab === 'tasks'){ loadGrowthTasks(); loadActivityBoard(); loadSchedulerStatus(); }
  if(tab === 'analytics'){ loadAnalytics(); loadAnalyticsMatrix(); }
  if(tab === 'settings'){ loadSettings(); loadProxySlots(); }
  if(tab === 'agents'){ loadAgents(); }
  if(tab === 'api'){ loadExternalApiPage(); }
  if(tab === 'media'){ loadMediaPage(); }
  if(tab === 'logs'){
    startLogPolling();
    fetchNewLogs(true);
  } else {
    stopLogPolling();
  }
  applyAllTableSorts(pageByKey[tab]);
  restorePageNavHash();
}

const EXTERNAL_API_SCOPE_LABELS = {
  'account:auth': '账号授权',
  'account:read': '读取账号',
};
const EXTERNAL_API_DOCS = {
  authorize: {
    title: '创建账号授权请求', method: 'POST', path: '/v1/accounts/authorize',
    scope: 'account:auth',
    contract: '传入 cn 或 intl。服务端生成一次性授权链接；浏览器完成登录后，用返回的 request_id 查询结果。',
    params: [
      ['realm', 'string', '是', 'cn / intl；决定本次授权使用的版本。'],
    ],
    request: {method: 'POST', path: '/v1/accounts/authorize', headers: {Authorization: 'Bearer sk-ext-your-key', 'Content-Type': 'application/json'}, body: {realm: 'intl'}},
    response: {request_id: 'ar_demo_7mQp2x', status: 'pending', realm: 'intl', auth_url: 'https://example.com/login?...'},
    curl: function(){
      return [
        "curl -X POST '" + location.origin + "/v1/accounts/authorize' \\",
        "  -H 'Authorization: Bearer sk-ext-your-key' \\",
        "  -H 'Content-Type: application/json' \\",
        "  -d '{\"realm\":\"intl\"}'"
      ].join("\n");
    },
  },
  'authorize-status': {
    title: '查询账号授权状态', method: 'GET', path: '/v1/accounts/authorize/{request_id}',
    scope: 'account:auth',
    contract: '浏览器登录完成前返回 pending；成功后返回脱敏账号资料。终态会短暂保留，重复查询仍可读取。',
    params: [
      ['request_id', 'string', '是', '创建授权请求时返回的请求标识。'],
    ],
    request: {method: 'GET', path: '/v1/accounts/authorize/ar_demo_7mQp2x', headers: {Authorization: 'Bearer sk-ext-your-key'}},
    response: {request_id: 'ar_demo_7mQp2x', status: 'ok', realm: 'intl', account: {uid: 'uid_demo', nickname: '账号昵称', realm: 'intl', enabled: true, health: 'healthy', health_summary: 'healthy'}},
    curl: function(){
      return [
        "curl '" + location.origin + "/v1/accounts/authorize/ar_demo_7mQp2x' \\",
        "  -H 'Authorization: Bearer sk-ext-your-key'"
      ].join("\n");
    },
  },
  accounts: {
    title: '读取账号列表', method: 'GET', path: '/v1/accounts?realm=intl',
    scope: 'account:read',
    contract: 'realm 是必填查询参数，只能取 cn 或 intl。返回指定版本的账号脱敏信息，不返回任何 token 或代理凭据。',
    params: [
      ['realm', 'query string', '是', 'cn / intl；筛选账号版本。'],
    ],
    request: {method: 'GET', path: '/v1/accounts?realm=intl', headers: {Authorization: 'Bearer sk-ext-your-key'}, query: {realm: 'intl'}},
    response: {object: 'list', realm: 'intl', accounts: [{uid: 'uid_demo', nickname: '账号昵称', realm: 'intl', enabled: true, health: 'healthy', health_summary: 'healthy'}]},
    curl: function(){
      return [
        "curl '" + location.origin + "/v1/accounts?realm=intl' \\",
        "  -H 'Authorization: Bearer sk-ext-your-key'"
      ].join("\n");
    },
  },
};

function selectExternalApiPanel(panel, button){
  const isDocs = panel === 'docs';
  const keyPane = document.getElementById('apiPaneKeys');
  const docsPane = document.getElementById('apiPaneDocs');
  const keyTab = document.getElementById('apiKeyTab');
  const docsTab = document.getElementById('apiDocsTab');
  if(keyPane) keyPane.hidden = isDocs;
  if(docsPane) docsPane.hidden = !isDocs;
  [keyTab, docsTab].forEach(function(tab){
    if(!tab) return;
    const active = tab === (button || (isDocs ? docsTab : keyTab));
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  if(isDocs) renderExternalApiDoc(window.EXTERNAL_API_DOC_SELECTED || 'authorize');
  else { loadExternalApiKeys(); loadExternalApiRecords(); }
}

function toggleExternalApiKeyForm(force){
  const form = document.getElementById('externalApiKeyForm');
  if(!form) return;
  form.hidden = force === undefined ? !form.hidden : !force;
  if(!form.hidden){
    const name = document.getElementById('externalApiKeyName');
    if(name) name.focus();
  }
}

function externalScopeLabels(scopes){
  return (scopes || []).map(function(scope){
    return '<span class="api-scope-chip">' + esc(scope) + ' · ' + esc(EXTERNAL_API_SCOPE_LABELS[scope] || scope) + '</span>';
  }).join('');
}

function renderExternalApiKeys(data){
  const box = document.getElementById('externalApiKeys');
  if(!box) return;
  const keys = (data && data.keys) || [];
  if(!keys.length){
    box.innerHTML = '<div class="empty">还没有外部 API Key，点击右上角「+ 新建 API Key」创建。</div>';
    return;
  }
  box.innerHTML = '<div class="table-wrap"><table class="api-table"><thead><tr>'
    + '<th>名称</th><th>密钥</th><th>权限</th><th>状态</th><th>创建时间</th><th class="num">操作</th>'
    + '</tr></thead><tbody>' + keys.map(function(row){
      const enabled = row.enabled !== false;
      return '<tr>'
        + '<td><span class="api-key-name">' + esc(row.name || '未命名') + '</span><span class="api-key-meta">ID ' + esc(row.id || '—') + '</span></td>'
        + '<td class="mono">' + esc(row.masked || '—') + '</td>'
        + '<td>' + (externalScopeLabels(row.scopes) || '—') + '</td>'
        + '<td><span class="api-status-dot' + (enabled ? '' : ' off') + '">' + (enabled ? '启用' : '停用') + '</span></td>'
        + '<td>' + esc(row.created_at || '—') + '</td>'
        + '<td class="num api-row-actions">'
        + '<button class="sec mini" onclick="toggleExternalApiKey(\'' + esc(row.id) + '\',' + (!enabled) + ')">' + (enabled ? '停用' : '启用') + '</button> '
        + '<button class="sec mini" onclick="deleteExternalApiKey(\'' + esc(row.id) + '\')">删除</button>'
        + '</td></tr>';
    }).join('') + '</tbody></table></div>';
}

async function loadExternalApiKeys(){
  try { renderExternalApiKeys(await getJSON('/api/external/keys')); }
  catch(e){ const box = document.getElementById('externalApiKeys'); if(box) box.innerHTML = '<div class="empty is-error">加载 API Key 失败：' + esc(e.message) + '</div>'; }
}

async function createExternalApiKey(btn){
  const name = (document.getElementById('externalApiKeyName') || {}).value || '';
  const scopes = [];
  if(document.getElementById('externalScopeAuth')?.checked) scopes.push('account:auth');
  if(document.getElementById('externalScopeRead')?.checked) scopes.push('account:read');
  if(!scopes.length){ toast('至少选择一个权限', 'warn'); return; }
  if(btn) btn.disabled = true;
  try {
    const data = await postJSON('/api/external/keys', {action:'create', name:name.trim(), scopes:scopes});
    const reveal = document.getElementById('externalApiSecretReveal');
    if(reveal){ reveal.hidden = false; reveal.innerHTML = '<b>新 Key 只在这里完整显示一次，请立即复制保存。</b><code id="externalApiSecretValue">' + esc(data.key || '') + '</code><button class="sec mini api-secret-copy" onclick="copyExternalApiSecret()">复制 Key</button>'; }
    toggleExternalApiKeyForm(false);
    const input = document.getElementById('externalApiKeyName'); if(input) input.value = '';
    await loadExternalApiKeys();
    toast('外部 API Key 已创建', 'ok');
  } catch(e){ toast('创建失败：' + e.message, 'bad'); }
  finally { if(btn) btn.disabled = false; }
}

async function toggleExternalApiKey(id, enabled){
  try { await postJSON('/api/external/keys', {action:'update', id:id, enabled:enabled}); await loadExternalApiKeys(); toast(enabled ? 'API Key 已启用' : 'API Key 已停用', 'ok'); }
  catch(e){ toast('更新失败：' + e.message, 'bad'); }
}

async function deleteExternalApiKey(id){
  if(!confirm('删除后这个 Key 将立即失效，历史调用记录仍会保留。确定删除吗？')) return;
  try { await postJSON('/api/external/keys', {action:'delete', id:id}); await loadExternalApiKeys(); await loadExternalApiRecords(); toast('API Key 已删除', 'ok'); }
  catch(e){ toast('删除失败：' + e.message, 'bad'); }
}

async function copyExternalApiSecret(){
  const el = document.getElementById('externalApiSecretValue');
  if(!el) return;
  try { await writeClipboard(el.textContent || ''); toast('Key 已复制', 'ok'); }
  catch(e){ toast('复制失败：' + e.message, 'bad'); }
}

const EXTERNAL_API_RECORD_PAGE_SIZE = 20;
let externalApiRecordPage = 1;
let externalApiRecordRequestSeq = 0;

function externalApiRecordPagerHtml(page, pages, total){
  if(pages <= 1) return '';
  const pageList = typeof generatePageList === 'function'
    ? generatePageList(page, pages)
    : Array.from({length: pages}, function(_, index){ return index + 1; });
  return '<div class="pager" id="externalApiRecordPagination">'
    + '<div id="externalApiRecordPageInfo">第 ' + page + ' / ' + pages + ' 页 · 共 ' + fmt(total) + ' 条记录</div>'
    + '<div class="pager-btns">'
    + '<button class="sec mini" id="btnExternalApiRecordPrev" onclick="gotoExternalApiRecordPage(' + (page - 1) + ')"' + (page <= 1 ? ' disabled' : '') + '>上一页</button>'
    + '<div class="pager-btns" id="externalApiRecordPageButtons">'
    + pageList.map(function(item){
        if(item === '...') return '<span class="pager-ellipsis">…</span>';
        return '<button class="range-btn pg' + (item === page ? ' active' : '') + '" onclick="gotoExternalApiRecordPage(' + item + ')">' + item + '</button>';
      }).join('')
    + '</div>'
    + '<button class="sec mini" id="btnExternalApiRecordNext" onclick="gotoExternalApiRecordPage(' + (page + 1) + ')"' + (page >= pages ? ' disabled' : '') + '>下一页</button>'
    + '</div></div>';
}

function renderExternalApiRecords(data){
  const box = document.getElementById('externalApiRecords');
  if(!box) return;
  const rows = (data && data.records) || [];
  const page = Math.max(1, Number(data && data.page) || externalApiRecordPage || 1);
  const pages = Math.max(1, Number(data && data.pages) || 1);
  const total = Math.max(0, Number(data && data.total) || rows.length);
  externalApiRecordPage = Math.min(page, pages);
  if(!rows.length){ box.innerHTML = '<div class="empty">暂无外部 API 调用记录</div>'; return; }
  box.innerHTML = '<div class="table-wrap"><table class="api-table"><thead><tr><th>时间</th><th>调用方</th><th>请求</th><th>版本</th><th>结果</th><th>耗时</th></tr></thead><tbody>'
    + rows.map(function(row){
      const ok = Number(row.status || 0) >= 200 && Number(row.status || 0) < 400;
      return '<tr><td class="mono">' + esc(String(row.iso || '—').replace('T', ' ')) + '</td><td>' + esc(row.key_name || '—') + '</td><td class="mono">' + esc((row.method || '') + ' ' + (row.path || '')) + '</td><td>' + esc(row.realm || '—') + '</td><td><span class="api-status-dot' + (ok ? '' : ' bad') + '">' + esc(String(row.status || '—')) + '</span></td><td class="num">' + esc(row.elapsed_ms == null ? '—' : row.elapsed_ms + ' ms') + '</td></tr>';
    }).join('') + '</tbody></table></div>' + externalApiRecordPagerHtml(externalApiRecordPage, pages, total);
}

async function loadExternalApiRecords(page){
  if(page !== undefined) externalApiRecordPage = Math.max(1, Number(page) || 1);
  const requestedPage = externalApiRecordPage;
  const requestSeq = ++externalApiRecordRequestSeq;
  try {
    const data = await getJSON('/api/external/call-records?page=' + requestedPage + '&page_size=' + EXTERNAL_API_RECORD_PAGE_SIZE);
    if(requestSeq !== externalApiRecordRequestSeq) return;
    renderExternalApiRecords(data);
  } catch(e){
    if(requestSeq !== externalApiRecordRequestSeq) return;
    const box = document.getElementById('externalApiRecords');
    if(box) box.innerHTML = '<div class="empty is-error">加载调用记录失败：' + esc(e.message) + '</div>';
  }
}

function gotoExternalApiRecordPage(page){
  const target = Math.max(1, Number(page) || 1);
  if(target === externalApiRecordPage) return;
  loadExternalApiRecords(target);
}

function renderExternalApiDoc(id){
  const doc = EXTERNAL_API_DOCS[id] || EXTERNAL_API_DOCS.authorize;
  window.EXTERNAL_API_DOC_SELECTED = id in EXTERNAL_API_DOCS ? id : 'authorize';
  const detail = document.getElementById('apiDocDetail');
  if(!detail) return;
  document.querySelectorAll('#apiDocList .api-doc-item').forEach(function(item){ item.classList.toggle('active', item.getAttribute('data-doc') === window.EXTERNAL_API_DOC_SELECTED); });
  const rows = (doc.params || []).map(function(row){ return '<tr><td class="mono">' + esc(row[0]) + '</td><td>' + esc(row[1]) + '</td><td>' + esc(row[2]) + '</td><td>' + esc(row[3]) + '</td></tr>'; }).join('');
  detail.innerHTML = '<div class="api-section-head"><div><h3>' + esc(doc.title) + '</h3><p><span class="api-doc-method" data-method="' + esc(doc.method) + '">' + esc(doc.method) + '</span> <span class="mono">' + esc(doc.path) + '</span></p></div><span class="api-scope-chip">需要 ' + esc(doc.scope) + '</span></div>'
    + '<section><h3>接口约定</h3><div class="api-doc-contract">' + esc(doc.contract) + '</div></section>'
    + '<section><h3>请求参数</h3><table class="api-param-table"><thead><tr><th>参数</th><th>类型</th><th>必填</th><th>说明</th></tr></thead><tbody>' + rows + '</tbody></table></section>'
    + '<section><h3>完整 cURL 示例</h3><pre class="api-doc-pre">' + esc(doc.curl()) + '</pre></section>'
    + '<div class="api-doc-examples"><section><h3>请求实例</h3><pre class="api-doc-pre">' + esc(JSON.stringify(doc.request, null, 2)) + '</pre></section>'
    + '<section><h3>响应示例</h3><pre class="api-doc-pre">' + esc(JSON.stringify(doc.response, null, 2)) + '</pre></section></div>';
}

function selectExternalApiDoc(id, button){
  window.EXTERNAL_API_DOC_SELECTED = id;
  document.querySelectorAll('#apiDocList .api-doc-item').forEach(function(item){ item.classList.toggle('active', item === button || item.getAttribute('data-doc') === id); });
  renderExternalApiDoc(id);
}

function loadExternalApiPage(){
  loadExternalApiKeys();
  loadExternalApiRecords();
  renderExternalApiDoc(window.EXTERNAL_API_DOC_SELECTED || 'authorize');
}

/* ---- 智能体一键配置模块 ----
   后端接口（wb_agents.py / wb_proxy.py）：
     GET  /agents          → {clients:[...], keys:[...], models:[...], gateway:{base_url}}
     POST /agents/apply    {client, client_id, base_url, key_id, model, models} → {client, label, applied_at, base_url, model, files, warnings}
     POST /agents/restore  {client, client_id}                                 → {client, label, restored, deleted}
   每个 client: {id, label, desc, protocol('anthropic'|'openai'), config_paths:[...],
                 installed, configured, applied:{at, base_url, model, files, external_change}}
   这里只用 getJSON/postJSON/toast/esc，接口字段缺省时尽量降级展示而不是报错。 */
let AGENTS_DATA = null;
let AGENT_MODELS = [];
let AGENT_KEYS = [];

