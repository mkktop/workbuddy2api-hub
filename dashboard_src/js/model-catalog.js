async function refreshModelCatalog(btn){
  // 手动刷新模型清单：强制走一次上游 /v3/config（服务端执行，绕过 300s 缓存），
  // 只刷当前视图版本——这张表显示的是哪个版本，刷新按钮就只拉哪个版本，绝
  // 不跨区（服务端会挑该版本自己的账号发请求）。完成后立即重载表格。
  const view = window.VIEW_REALM;
  if(channelDefinition(view)?.api_catalog){
    const prevText = btn ? btn.textContent : '';
    if(btn){ btn.disabled = true; btn.textContent = '刷新中…'; }
    try{
      const data = await loadModels(true);
      if(data?.catalog && !data.catalog.stale && data.data?.length){
        toast(realmLabel(view) + ' 模型清单已更新', 'ok');
      }else{
        toast(realmLabel(view) + ' 官方目录暂不可用', 'warn');
      }
    }finally{
      if(btn){ btn.disabled = false; btn.textContent = prevText; }
    }
    return;
  }
  if(window.VIEW_REALM === 'codearts'){
    if(btn) btn.disabled = true;
    const prevText = btn ? btn.textContent : '';
    if(btn) btn.textContent = '刷新中...';
    try{
      const r = await postJSON('/codearts/models/refresh', {});
      toast('CodeArts 模型目录：' + ((r && r.models) || 0) + ' 个模型', 'ok');
      await loadModels();
    }catch(e){
      toast('CodeArts 模型目录刷新失败：' + e.message, 'bad');
    }finally{
      if(btn){ btn.disabled = false; btn.textContent = prevText; }
    }
    return;
  }
  const realm = window.VIEW_REALM === 'cn' ? 'cn' : 'intl';
  const label = realm === 'cn' ? '国内版' : '国际版';
  if(btn) btn.disabled = true;
  const prevText = btn ? btn.textContent : '';
  if(btn) btn.textContent = '刷新中...';
  try{
    const r = await postJSON('/catalog/refresh', {realm: realm});
    if(r && r.ok){
      toast(label + '模型清单：' + (r.msg || '已更新'), 'ok');
      await loadModels();
    } else if(r && r.cooldown){
      // 冷却不是失败：清单还在、只是这次没到窗口，按提示语气说。
      toast(label + '模型清单：' + (r.msg || '刷新太频繁'), 'warn');
    } else {
      toast(label + '模型清单刷新失败：' + ((r && r.msg) || '未知原因'), 'warn');
    }
  }catch(e){
    toast(label + '模型清单刷新失败：' + e.message, 'bad');
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = prevText; }
  }
}

async function loadModels(forceRefresh = false){
  const realm = window.VIEW_REALM;
  const visible = !window.CHANNEL_STATES || channelEnabled(realm);
  for(const id of ['modelPickActions', 'btnRefreshModels']){
    const control = document.getElementById(id);
    if(control) control.hidden = !visible;
  }
  if(!visible){
    window.MODELS_DATA = [];
    renderAvailableModels();
    const source = document.getElementById('modelsSourceLine');
    if(source){
      source.className = 'source-line is-unknown';
      source.textContent = '可在设置页开启文本渠道。';
    }
    return;
  }
  const isApiCatalog = channelDefinition(realm)?.api_catalog;
  const unified = isApiCatalog ? null
    : getJSON('/v1/models').then(catalogue => catalogue.data || []).catch(() => []);
  try{
    const r = await getJSON('/panel/model-catalog?realm=' + encodeURIComponent(realm)
      + (forceRefresh && isApiCatalog ? '&refresh=1' : ''));
    if(window.VIEW_REALM !== realm) return;
    const list = r.data || [];
    window.MODELS_DATA = list;
    if(typeof globalThis !== 'undefined') globalThis.MODELS_DATA = list;
    mergeUnseenModelsForCurrentRealm();
    renderModelsSourceLine(r.catalog || null);
    renderAvailableModels();
    // The client catalogue provides the IDs accepted by /v1. Regional IDs
    // continue to identify models in the account and one-click settings.
    if(unified && list.length) unified.then(models => {
      if(window.VIEW_REALM !== realm || window.MODELS_DATA !== list) return;
      const ids = new Map(models
        .filter(m => m.route_realm === realm)
        .map(m => [m.upstream_model, m.id]));
      list.forEach(model => { model.client_model_id = ids.get(model.id); });
      renderAvailableModels();
    }).catch(() => {});
    return r;
  }catch(e){
    console.error('loadModels error:', e);
  }
}

/* ---- 「网关模型清单」勾选（一键配置用，全局一份） ----
   这张表每行前面的复选框只决定「一键配置」把哪些模型写进 DSH 等客户端，不改
   网关路由：未勾选的模型在网关侧照常可以调用。选择是全局的（不按版本视图划
   分），后端存一份 id 列表，见 /agents/model-selection。
   默认态是「全部勾选」：服务端还没存过时（configured=false）空集合表示
   「全都要」，所以升级后第一次打开面板看到的就是全勾，一键配置写出的清单与
   升级前逐字相同。只有用户改过（含表头的批量动作）才会落一份显式列表。 */
let AGENT_MODEL_SELECTION = new Set();
// 服务端是否存过勾选。false = 从未保存 = 视作全部勾选（与「明确全不选」区分开，
// 后端的 agent_models 也是这个三态：None / [] / 非空）。
let MODEL_SELECTION_CONFIGURED = false;
// 上一次确认写进服务端的那份选择：失败回滚与「没变化就不重发」都靠它。
// null = 还没保存过（与空集合语义不同）。
let MODEL_SELECTION_SAVED = null;
let MODEL_SELECTION_SAVING = false;
let MODEL_SELECTION_LOADING = false;
let MODEL_SELECTION_DIRTY = false;
let MODEL_SELECTION_REV = 0;
let MODEL_SELECTION_MERGED_REALMS = new Set();
let MODEL_SELECTION_SEEN_IDS = new Set();

function modelSelectionKey(list){
  return (list || []).map(String).sort().join('\n');
}
function currentModelSelection(){
  return Array.from(AGENT_MODEL_SELECTION);
}
function catalogModelsData(){
  if(typeof MODELS_DATA !== 'undefined' && Array.isArray(MODELS_DATA)) return MODELS_DATA;
  return Array.isArray(window.MODELS_DATA) ? window.MODELS_DATA : [];
}
function accountIsPaid(a){
  if(!a || a.enabled === false) return false;
  if(a.tier && a.tier.paid !== undefined && a.tier.paid !== null) return a.tier.paid === true;
  return !!(a.credits && a.credits.is_paid_user === true);
}
// 某个模型当前算不算被勾选。所有「读勾选」的地方都走这里，别直接看集合，
// 否则「从未保存」的全选态会被读成「全都不要」。
function defaultModelPicked(id, realm, models){
  const r = realm || window.VIEW_REALM;
  if(r !== 'intl') return true;
  const model = (models || catalogModelsData()).find(m => m && m.id === id);
  if(!model || !model.entitlement) return true;
  return (window.ACCOUNTS || []).some(a => a.realm === 'intl' && accountIsPaid(a));
}
function isModelPicked(id){
  return MODEL_SELECTION_CONFIGURED ? AGENT_MODEL_SELECTION.has(id) : defaultModelPicked(id);
}
function isSavedModelPicked(id){
  return MODEL_SELECTION_SAVED ? MODEL_SELECTION_SAVED.has(id) : defaultModelPicked(id, agentRequestRealm(), AGENT_MODELS);
}
function updateModelSelectionStatus(){
  const status = document.getElementById('modelSelectionStatus');
  if(status) status.textContent = MODEL_SELECTION_DIRTY ? '未保存' : '';
  const btn = document.getElementById('btnSaveModelSelection');
  if(btn && btn.classList && btn.classList.toggle){
    btn.classList.toggle('primary', MODEL_SELECTION_DIRTY);
    btn.classList.toggle('sec', !MODEL_SELECTION_DIRTY);
  }
}
function materializeModelSelection(){
  if(MODEL_SELECTION_CONFIGURED) return;
  const ids = allModelPickIds();
  AGENT_MODEL_SELECTION = new Set(ids.filter(isModelPicked));
  MODEL_SELECTION_CONFIGURED = true;
  ids.forEach(id => MODEL_SELECTION_SEEN_IDS.add(id));
  if(Object.hasOwn(CHANNEL_INPUTS, window.VIEW_REALM)){
    MODEL_SELECTION_MERGED_REALMS.add(window.VIEW_REALM);
  }
}
function mergeUnseenModelsForCurrentRealm(){
  if(!MODEL_SELECTION_CONFIGURED || MODEL_SELECTION_SAVED) return;
  const r = window.VIEW_REALM;
  if(!Object.hasOwn(CHANNEL_INPUTS, r)) return;
  if(MODEL_SELECTION_MERGED_REALMS.has(r)) return;
  allModelPickIds().forEach(id => {
    if(!MODEL_SELECTION_SEEN_IDS.has(id)){
      MODEL_SELECTION_SEEN_IDS.add(id);
      if(defaultModelPicked(id, r, catalogModelsData())) AGENT_MODEL_SELECTION.add(id);
    }
  });
  MODEL_SELECTION_MERGED_REALMS.add(r);
}
// 批量动作始终针对当前目录全量 id，不受纯展示筛选隐藏的行影响。
function allModelPickIds(){
  const list = (typeof MODELS_DATA !== 'undefined' && Array.isArray(MODELS_DATA))
    ? MODELS_DATA
    : catalogModelsData();
  return list.filter(m => m && !m.catalog_only).map(m => String(m.id || '')).filter(Boolean);
}
let MODEL_CATALOG_FILTER = '';
function clearModelCatalogFilter(){
  MODEL_CATALOG_FILTER = '';
  const input = document.getElementById('modelCatalogFilter');
  if(input) input.value = '';
  renderAvailableModels();
}

// 计数挂在「网关模型清单」标题后面：共几个 + 已勾选几个。勾选数放在这里而
// 不是每行旁边，是因为「一个都没勾」在第一眼看不出来（所有框都是空的）。
function updateAvailModelCount(){
  const em = document.getElementById('availModelCount');
  if(!em) return;
  const total = catalogModelsData().length;
  const ids = allModelPickIds();
  const picked = ids.filter(isModelPicked).length;
  em.textContent = '(共 ' + total + ' 个)'
    + (window.VIEW_REALM === 'minimax' ? ' · 已启用 ' + ids.length : '')
    + ' · 已选 ' + picked;
}

// 只改复选框的勾选状态与计数，不重建行——避免把滚动位置、排序和焦点抖掉。
// 选择在别处变化（GET 回来、POST 失败回滚、批量动作）时用这个同步。
function syncModelPickBoxes(){
  Array.from(document.querySelectorAll('#modelsTable input.model-pick')).forEach(box => {
    box.checked = !box.disabled && isModelPicked(box.dataset.modelId);
  });
  updateAvailModelCount();
}

async function loadAgentModelSelection(){
  if(MODEL_SELECTION_LOADING || MODEL_SELECTION_DIRTY || MODEL_SELECTION_SAVING) return;
  MODEL_SELECTION_LOADING = true;
  const startRev = MODEL_SELECTION_REV;
  try{
    const r = await getJSON('/agents/model-selection');
    if(MODEL_SELECTION_DIRTY || MODEL_SELECTION_REV !== startRev || MODEL_SELECTION_SAVING) return;
    const list = (r && (r.selected_models || r.models)) || [];
    // configured=false 表示服务端还没存过：这时维持「全部勾选」的默认态，
    // 空集合在这里读作「全都要」。存过之后才按存的那份画。
    MODEL_SELECTION_CONFIGURED = !!(r && r.configured);
    AGENT_MODEL_SELECTION = new Set(MODEL_SELECTION_CONFIGURED ? list.map(String) : []);
    MODEL_SELECTION_SAVED = MODEL_SELECTION_CONFIGURED ? new Set(AGENT_MODEL_SELECTION) : null;
    MODEL_SELECTION_MERGED_REALMS = new Set();
    MODEL_SELECTION_SEEN_IDS = new Set();
    updateModelSelectionStatus();
    syncModelPickBoxes();
  }catch(e){
    // 读不到就维持「全部勾选」的默认态（等价于升级前的行为：整份目录都写进客户端），
    // 不打断页面其它加载；授权失效由面板登录门统一处理，这里不重复弹提示。
    if(!isAuthError(e)) console.error('loadAgentModelSelection error:', e);
  }finally{
    MODEL_SELECTION_LOADING = false;
  }
}

// 显式保存勾选：点击「保存勾选」后把当前选中的模型清单写入服务端；首次从未保存状态
// 落盘时，顺带把另一出口的默认勾选（不含未解锁的国际版 Pro Only 模型）一起合并进去。
async function saveModelSelection(){
  if(MODEL_SELECTION_SAVING) return;
  MODEL_SELECTION_SAVING = true;
  const btn = document.getElementById('btnSaveModelSelection');
  if(btn){ btn.disabled = true; btn.textContent = '保存中...'; }
  const startRev = MODEL_SELECTION_REV;
  try{
    const ids = allModelPickIds();
    const draft = MODEL_SELECTION_CONFIGURED
      ? new Set(AGENT_MODEL_SELECTION)
      : new Set(ids.filter(isModelPicked));
    const seen = new Set(MODEL_SELECTION_SEEN_IDS);
    const merged = new Set(MODEL_SELECTION_MERGED_REALMS);
    ids.forEach(id => seen.add(id));
    if(Object.hasOwn(CHANNEL_INPUTS, window.VIEW_REALM)){
      merged.add(window.VIEW_REALM);
    }
    if(!MODEL_SELECTION_SAVED){
      const realms = ['intl', 'cn'];
      realms.push(...(window.REALM_OPTIONS || []).filter(realm => !realms.includes(realm)));
      for(const realm of realms){
        if(merged.has(realm)) continue;
        let catalog;
        try{
          catalog = await getJSON('/panel/model-catalog?realm=' + realm);
        }catch(e){
          if(!isAuthError(e)) toast('读取另一出口模型失败，未保存：' + e.message, 'bad');
          return;
        }
        (catalog && catalog.data ? catalog.data : []).forEach(model => {
          if(model && !model.catalog_only && model.id && !seen.has(model.id)){
            seen.add(model.id);
            if(defaultModelPicked(model.id, realm, catalog.data)) draft.add(model.id);
          }
        });
        merged.add(realm);
      }
    }
    const payload = Array.from(draft);
    const key = modelSelectionKey(payload);
    // 还没存过时（SAVED=null）不能拿空集合当"上次保存的结果"比，否则用户从全选态
    // 里取消一个模型，会被误判成"没变化"而永远发不出去。
    if(MODEL_SELECTION_SAVED && key === modelSelectionKey(Array.from(MODEL_SELECTION_SAVED))){
      if(MODEL_SELECTION_REV === startRev) MODEL_SELECTION_DIRTY = false;
      updateModelSelectionStatus();
      toast('模型勾选已是最新', 'ok');
      return;
    }
    const r = await postJSON('/agents/model-selection', {models: payload});
    const saved = r && (r.selected_models || r.models);
    const committed = Array.isArray(saved) ? saved.map(String) : payload;
    MODEL_SELECTION_SAVED = new Set(committed);
    MODEL_SELECTION_CONFIGURED = true;
    MODEL_SELECTION_MERGED_REALMS = merged;
    MODEL_SELECTION_SEEN_IDS = seen;
    if(MODEL_SELECTION_REV === startRev){
      AGENT_MODEL_SELECTION = new Set(committed);
      MODEL_SELECTION_DIRTY = false;
      syncModelPickBoxes();
    } else {
      MODEL_SELECTION_DIRTY = modelSelectionKey(currentModelSelection()) !== modelSelectionKey(committed);
    }
    updateModelSelectionStatus();
    if(typeof AGENT_MODELS !== 'undefined' && AGENT_MODELS.length && typeof renderAgentConnForm === 'function') renderAgentConnForm();
    toast('模型勾选已保存', 'ok');
  }catch(e){
    if(!isAuthError(e)) toast('模型勾选保存失败：' + e.message, 'bad');
  }finally{
    MODEL_SELECTION_SAVING = false;
    if(btn){ btn.disabled = false; btn.textContent = '保存勾选'; }
  }
}

// 复选框走事件委托：表格每次重画都会换掉整批 input，逐行挂监听会跟着丢。
// 排序的点击委托只认表头（sortHeaderAt），勾选不会触发表格排序。
document.addEventListener('change', function(ev){
  const box = ev.target;
  if(!box || box.disabled || !box.classList || !box.classList.contains('model-pick')) return;
  const id = box.dataset ? box.dataset.modelId : '';
  if(!id) return;
  materializeModelSelection();
  if(box.checked) AGENT_MODEL_SELECTION.add(id);
  else AGENT_MODEL_SELECTION.delete(id);
  MODEL_SELECTION_REV++;
  updateAvailModelCount();
  MODEL_SELECTION_DIRTY = !MODEL_SELECTION_SAVED
    || modelSelectionKey(currentModelSelection()) !== modelSelectionKey(Array.from(MODEL_SELECTION_SAVED));
  updateModelSelectionStatus();
});

// 「对外名称」列同样走事件委托：表格每次重画都换掉整批 input。
// 用 change（失焦 / 回车）而不是 input —— 每次按键都发一次整表覆盖的写请求，
// 会把服务端那份映射反复覆盖成半截名字。
document.addEventListener('change', function(ev){
  const box = ev.target;
  if(!box || !box.classList || !box.classList.contains('model-map-input')) return;
  saveModelMapFromCell(box);
});

// 表头三个批量动作：全选 / 全不选 / 反选。
// 做成按钮而不是「反选」复选框：反选是动作、不是状态。复选框形态要么得额外记一份
// 「反选之前的集合」（否则两次开关回不到原状），要么让「界面显示的勾选」和
// 「实际保存的清单」分家——两者都是最难查的那类双状态 bug。
function applyModelPickAction(kind){
  const all = allModelPickIds();
  if(!['all', 'none', 'invert'].includes(kind)) return;
  materializeModelSelection();
  const next = new Set(AGENT_MODEL_SELECTION);
  all.forEach(id => {
    const picked = kind === 'all' || (kind === 'invert' && !isModelPicked(id));
    if(picked) next.add(id); else next.delete(id);
  });
  AGENT_MODEL_SELECTION = next;
  MODEL_SELECTION_REV++;
  syncModelPickBoxes();
  MODEL_SELECTION_DIRTY = !MODEL_SELECTION_SAVED
    || modelSelectionKey(currentModelSelection()) !== modelSelectionKey(Array.from(MODEL_SELECTION_SAVED));
  updateModelSelectionStatus();
}

// 清单来源横幅：把「通过 API 获取的最新数据」和「项目默认/缓存文件数据」在
// 视觉上分清楚——非 API 来源给黄色警示（模型、倍率数据可能不一致），API 来源
// 给绿色状态条并附刷新时间。数据由 /panel/model-catalog 响应的 catalog 字段驱动（见
// wb_proxy.catalog_meta）；旧版服务端没有该字段时如实提示。
const CATALOG_SOURCE_ORIGIN = {
  remote:   '上游 API · /v3/config',
  endpoint: '上游 API · /v1/models 端点',
  cache:    '本地配置文件（桌面客户端缓存）',
  legacy:   '本地配置文件（桌面客户端缓存）',
  bundled:  '内置快照'
};
function fmtCatalogStamp(sec){
  const n = Number(sec);
  if(!n || n <= 0) return '';
  const d = new Date(n * 1000);
  if(isNaN(d.getTime())) return '';
  const p = v => String(v).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

function renderModelsSourceLine(meta){
  // 色调由 #workbenchStyles 的 .source-line.is-ok / .is-warn 决定；这里只挂类。
  const el = document.getElementById('modelsSourceLine');
  if(!el) return;
  const tip = '清单构建顺序：先请求上游 API（/v3/config，用当前视图版本的账号）→ 失败则读取本机桌面客户端缓存文件 → 都拿不到才用内置快照。'
    + '清单在 5 分钟缓存期内复用，过期自动重取；网关后台每天也会兜底获取一次；点「刷新模型清单」可立即从上游更新。';
  el.className = 'source-line';
  if(!meta || !meta.source){
    el.classList.add('is-unknown');
    el.title = tip;
    el.innerHTML = '数据来源：未知（当前网关进程版本较旧未提供来源信息，重启网关后可见）';
    return;
  }
  const isApi = (meta.source === 'remote' || meta.source === 'endpoint');
  const at = fmtCatalogStamp(meta.fetched_at);
  el.title = tip;
  if(meta.source === 'minimax'){
    el.classList.add(meta.stale ? 'is-warn' : 'is-ok');
    el.title = '';
    const status = meta.stale
      ? (at ? 'MiniMax 官方目录暂不可用 · 上次同步 ' + at : 'MiniMax 官方目录暂不可用 · 显示已配置模型')
      : (at ? 'MiniMax 官方目录 · 已同步 ' + at : 'MiniMax 套餐配置');
    el.innerHTML = '<b>' + esc(status) + '</b>'
      + (meta.docs_url ? ' <a href="' + esc(meta.docs_url) + '" target="_blank" rel="noopener noreferrer">官方模型规格</a>' : '');
    return;
  }
  if(API_TEXT_CHANNELS.includes(meta.source)){
    el.classList.add(meta.stale ? 'is-warn' : 'is-ok');
    el.title = '';
    const provider = channelDefinition(meta.source);
    const origin = provider.label + ' · 官方模型清单';
    const status = meta.stale ? (at ? ' · 使用上次同步目录 ' + at : ' · 暂不可用') : (at ? ' · 已同步 ' + at : '');
    el.innerHTML = '<b>' + esc(origin + status) + '</b>' + (meta.docs_url
      ? ' <a href="' + esc(meta.docs_url) + '" target="_blank" rel="noopener noreferrer">官方模型规格</a>' : '');
    return;
  }
  if(meta.source === 'codearts'){
    el.classList.add('is-ok');
    el.title = 'CodeArts 模型目录来自本进程的 agent-center / builtin / 福利三路发现；缓存过期后自动重取，失败时回退到上次成功的目录。';
    el.innerHTML = '<b>✓ 当前为 CodeArts 模型目录</b>'
      + '<span>刷新时间 ' + esc(at || '—')
      + (meta.stale ? ' · 上游暂时不可达，显示上次成功的目录' : '')
      + '</span>';
    return;
  }
  if(isApi){
    el.classList.add('is-ok');
    el.innerHTML = '<b>✓ 当前为通过 API 获取的最新数据</b>'
      + '<span>刷新时间 ' + esc(at || '—')
      + ' · 来源 ' + esc(CATALOG_SOURCE_ORIGIN[meta.source] || meta.source) + '</span>';
    return;
  }
  // 非 API（缓存文件 / 内置快照）：警示横幅 + 真实出处做小字。
  let origin = CATALOG_SOURCE_ORIGIN[meta.source] || meta.source;
  if(meta.source === 'cache' || meta.source === 'legacy'){
    const fm = fmtCatalogStamp(meta.file_mtime);
    if(fm) origin += ' · 文件写入于 ' + fm;
    if(at) origin += ' · 网关读取于 ' + at;
  } else if(at){
    origin += ' · 生成于 ' + at;
  }
  el.classList.add('is-warn');
  el.innerHTML = '<b>⚠ 当前为项目默认模型信息（未经 API 刷新）：模型、倍率数据可能不一致</b>'
    + '<span>数据出处：' + esc(origin)
    + ' · 建议点击「刷新模型清单」获取最新数据</span>';
}

/* 指向某个模型 ID 的全部对外名称（别名表是「对外名称 → 上游模型名」，键已被
   wb_settings._clean_model_aliases 归一成小写，所以这里按小写比较目标）。 */
function externalNamesFor(id){
  const target = String(id || '').toLowerCase();
  const out = [];
  const table = window.MODEL_ALIASES || {};
  for(const name of Object.keys(table)){
    if(String(table[name] || '').toLowerCase() === target) out.push(name);
  }
  out.sort();
  return out;
}

/* 「对外名称」列：这一行的模型对外叫什么——客户端用这个名字调用，网关收到后
   按本行的模型 ID 实际调用。存进 model_aliases 的方向是 `对外名称 → 模型 ID`。
   纯输入框、不给候选：对外名称本来就可以是清单里没有的名字（claude-* 这类），
   把本清单塞进 datalist 只会诱导用户误选成「另一个真实模型」。
   提交时机是 change（失焦/回车），不是每次按键：每敲一个字就整表写一次会把服务端
   那份表反复覆盖成半截名字。 */
function modelMapCell(m){
  const id = String((m && m.id) || '');
  // 别名开关关着时整列不出现（表头也一起隐藏），单元格本身不再单独兜底。
  if(window.MODEL_ALIASES_ENABLED !== true || channelDefinition(window.VIEW_REALM)?.api_catalog){
    return '<td style="text-align:left" class="model-map-cell" data-label="对外名称" hidden></td>';
  }
  const names = externalNamesFor(id);
  const cur = names[0] || '';
  const extra = names.slice(1);
  const title = '客户端用这个名字调用时，网关按本行的模型 ID 实际调用；留空 = 对外名称就是模型 ID 本身。可以填清单里没有的名字。'
    + (extra.length ? ' 也对外提供：' + extra.join('、') : '');
  return '<td style="text-align:left" class="model-map-cell" data-label="对外名称">'
    + '<input class="model-map-input" data-model-id="' + esc(id) + '"'
    + ' data-external="' + esc(cur) + '"'
    + ' value="' + esc(cur) + '" placeholder="留空 = 用模型 ID"'
    + ' aria-label="「' + esc(id) + '」的对外名称"'
    + ' title="' + esc(title) + '"'
    + ' style="background:var(--panel2);border:1px solid var(--line);'
    + 'border-radius:6px;padding:3px 7px;font:inherit;font-size:12px;color:var(--fg)">'
    + '</td>';
}

/* 保存一条行内「对外名称」。整表覆盖（接口没有单条写入），失败时把输入框恢复成旧值。 */
async function saveModelMapFromCell(input){
  if(!input) return;
  const id = String(input.getAttribute('data-model-id') || '');
  if(!id) return;
  const prevName = String(input.getAttribute('data-external') || '');
  const name = String(input.value || '').trim();
  if(name === prevName) return;
  const table = Object.assign({}, window.MODEL_ALIASES || {});
  if(prevName) delete table[prevName.toLowerCase()];
  // 对外名称与模型 ID 相同 = 没有别名，清洗器也会丢掉这条，这里直接不写。
  if(name && name.toLowerCase() !== id.toLowerCase()) table[name.toLowerCase()] = id;
  input.disabled = true;
  try{
    const res = await postJSON('/settings/save', {model_aliases: table});
    const cleaned = (res && res.model_aliases) || table;
    window.MODEL_ALIASES = cleaned;
    input.setAttribute('data-external', name);
    input.value = name;
    toast(name ? (id + ' 的对外名称为 ' + name) : (id + ' 的对外名称已清空'), 'ok');
  }catch(e){
    input.value = prevName;
    toast('保存对外名称失败: ' + e.message, 'bad');
  }finally{
    input.disabled = false;
  }
}

async function copyCatalogModelId(button){
  try{
    await writeClipboard(button.dataset.copyModelId);
    toast('已复制', 'ok');
  }catch(e){
    toast('模型 ID 复制失败', 'bad');
  }
}

function renderAvailableModels(){
  const tb = document.querySelector('#modelsTable tbody');
  if(!tb) return;
  const realm = window.VIEW_REALM;
  const globalHint = document.getElementById('modelPickGlobalHint');
  const miniMaxHint = document.getElementById('modelPickMiniMaxHint');
  if(globalHint) globalHint.hidden = realm !== 'intl';
  if(miniMaxHint) miniMaxHint.hidden = realm !== 'minimax';
  // 「对外名称」列只在模型别名开关打开时出现：开关关着时别名既不进 /models
  // 也不改写请求，留着这一列只会让人以为填了没生效。表头与每行单元格一起显隐。
  const aliasOn = window.MODEL_ALIASES_ENABLED === true && !channelDefinition(realm)?.api_catalog;
  const columns = aliasOn ? 9 : 8;
  const aliasTh = document.getElementById('modelAliasTh');
  if(aliasTh) aliasTh.style.display = aliasOn ? '' : 'none';
  updateAvailModelCount();
  const query = MODEL_CATALOG_FILTER.trim().toLowerCase();
  const modelsList = catalogModelsData();
  const visibleModels = modelsList.filter(m => !query || [
    m.client_model_id, m.id, m.name, m.description, m.credits,
    m.supports_vision ? '视觉 vision' : '文本 text',
    m.supports_tool_calls ? '工具 tools' : '',
    m.supports_reasoning ? '推理 reasoning' : ''
  ].some(v => String(v || '').toLowerCase().includes(query)));
  const count = document.getElementById('modelCatalogFilterCount');
  if(count) count.textContent = query ? ('显示 ' + visibleModels.length + ' / ' + modelsList.length + ' 个模型') : '';
  if(!modelsList.length){
    tb.innerHTML = '<tr><td colspan="' + columns + '" class="empty">暂无可用模型</td></tr>';
    return;
  }
  if(!visibleModels.length){
    tb.innerHTML = '<tr><td colspan="' + columns + '"><div class="console-filter-empty"><span>没有符合当前条件的模型</span><button type="button" class="sec mini" onclick="clearModelCatalogFilter()">清除筛选</button></div></td></tr>';
    return;
  }
  tb.innerHTML = visibleModels.map(m => {
    // 1. 倍率与折扣 —— 一律以 /panel/model-catalog 取回的 credits 为准（活目录优先、
    //    内置快照兜底）。以前这里还按模型 id 写死了 hy3 / hy4-preview-f /
    //    国际版 deepseek-v4.1-flash 三个"限时免费"，与 credits 值是 OR 关系，
    //    上游一旦调价面板会继续宣传免费；cn 的夜间注记在 credits 缺失时还会
    //    兜底显示写死的 0.79x。现在取不到就不显示数字。
    const isMiniMax = m.route_id === 'minimax';
    const billing = m.route_realm === 'trae' ? '订阅积分'
      : {subscription: '官方套餐', metered: '按量计费'}[CHANNEL_BY_ROUTE.get(m.route_id)?.billing];
    let credBadge = billing ? '<span class="badge">' + billing + '</span>' : '-';
    const credText = (m.credits == null ? '' : String(m.credits)).trim();

    const c = credText.toLowerCase().replace('x', '');
    if(c === '0.00' || c === '0'){
      credBadge = '<span class="badge ok">限时免费 0.00x</span>';
    } else if(credText){
      // 统一成倍率写法：'x0.79' / '0.79' / 数字 0.5 都显示成 '0.79x' / '0.5x'。
      const raw = credText.replace(/^x/i, '') + 'x';
      const night = ((m.id === 'glm-5.2' || m.id === 'deepseek-v4-pro') && window.VIEW_REALM === 'cn')
        ? ' <span class="price-night">(夜间0.5x)</span>' : '';
      credBadge = '<span class="badge mono">' + esc(raw) + night + '</span>';
    }
    
    // #505: 只标「Pro Only」（与上游徽章同名），不标「可用」。没有 entitlement 就什么都不显示。
    // 标注由 /panel/model-catalog 给出：source=catalog 是上游目录 modelTiers 的声明（与
    // 调度器拦人用的是同一份数据），source=runtime 是历史上真撞到过 11158。
    const ent = m.entitlement;
    if(ent){
      const stamp = ent.checked_at || ent.at;
      const when = stamp ? new Date(Number(stamp) * 1000).toLocaleString() : '';
      const tip = (ent.source === 'catalog')
        ? ('上游目录声明：该模型仅限 PRO 账号（requiredUserType=standard）'
           + (when ? (' · 目录刷新于 ' + when) : '')
           + ' · 免费账号的请求会被本地拦下，不发往上游 · 仅标记不可用，未标记不代表可用')
        : ('上游 ' + ent.code + ' · ' + (ent.userType ? ('user type ' + ent.userType) : '免费账号')
           + (when ? (' · ' + when) : '') + ' · 仅标记不可用，未标记不代表可用');
      credBadge += ' <span class="badge warn" title="' + esc(tip) + '">Pro Only</span>';
    }

    // 2. 模型能力 (Vision, Tool calls)
    const caps = [];
    const hasVis = m.supports_vision || m.vision || m.multimodal || (m.input_modalities && m.input_modalities.includes('image'));
    const hasTool = m.supports_tool_calls || (m.capabilities && m.capabilities.tool_calls);
    const hasReasoning = m.supports_reasoning || m.reasoning_fixed_effort || (m.reasoning_efforts && m.reasoning_efforts.length);
    if(hasVis){
      caps.push('<span class="badge">视觉</span>');
    } else if(m.id === 'glm-5.3-flash' || m.vision_note){
      const tip = m.vision_note || '上游配置宣告支持多模态，但实际后端未接入视觉通道，已强制修正为纯文本';
      caps.push('<span class="badge warn" title="' + esc(tip) + '">文本 (实测无视觉)</span>');
    } else if(!isMiniMax || m.input_modalities?.includes('text')){
      caps.push('<span class="badge off">文本</span>');
    }
    if(hasTool){
      caps.push('<span class="badge">工具</span>');
    }
    if(hasReasoning){
      caps.push('<span class="badge think">推理</span>');
    }
    const capHtml = caps.join(' ') || '<span class="muted">—</span>';

    const fmtK = v => {
      if(!v) return '-';
      const k = Math.round(v / 1000);
      return k >= 1000 ? (k / 1000) + 'M' : k + 'K';
    };

    // 3. 上下文窗口
    let ctx = '-';
    if(m.context_length){
      ctx = '<b>' + fmtK(m.context_length) + '</b>';
    } else if(m.context_windows && m.context_windows.length){
      ctx = '<b>' + m.context_windows.map(fmtK).join(' / ') + '</b>';
    }

    // 4. 最大输出（有实测钳制时标注「钳制 N×」，数据来自 output_probes.json）
    let maxOut = m.max_output_tokens
      ? ('<b title="' + esc(fmt(m.max_output_tokens)) + '">' + fmtK(m.max_output_tokens) + '</b>') : '-';
    const clamp = Number(m.output_clamp || 0);
    if(clamp > 0){
      const claimed = Number(m.max_output_tokens || 0);
      const tip = '声称 ' + (claimed ? fmtK(claimed) : '?') + ' · 实测 ' + fmtK(clamp);
      if(!claimed){
        maxOut = '<b class="v-warn">' + fmtK(clamp) + ' ⚠</b>'
          + '<span class="sub-note warn" title="' + esc(tip) + '">实测上限</span>';
      }else if(clamp < claimed){
        const ratio = claimed / clamp;
        const xs = (ratio >= 10 ? Math.round(ratio) : Math.round(ratio * 10) / 10) + '×';
        maxOut = '<b class="v-warn">' + fmtK(clamp) + ' ⚠</b>'
          + '<span class="sub-note warn" title="' + esc(tip) + '">钳制 ' + xs + '</span>';
      }else{
        maxOut = '<b>' + fmtK(clamp) + '</b> <span class="v-ok">✓</span>';
      }
    }

    // 5. 思考档位（档位徽章 + 默认档位 / 能否关闭思考两行注记）
    let effort = '<span class="muted">—</span>';
    const renderEffortBadge = e => {
      const lvl = String(e || '').toLowerCase();
      return '<span class="badge-effort">' + esc(lvl) + '</span>';
    };
    if(m.reasoning_fixed_effort){
      effort = renderEffortBadge(m.reasoning_fixed_effort);
    } else if(m.reasoning_efforts && m.reasoning_efforts.length === 1){
      effort = renderEffortBadge(m.reasoning_efforts[0]);
    } else if(m.reasoning_efforts && m.reasoning_efforts.length){
      effort = m.reasoning_efforts.map(renderEffortBadge).join(' ');
    } else if(m.supports_reasoning){
      effort = '<span class="badge-effort">原生</span>';
    }
    const effortNotes = [];
    if(m.reasoning_default_effort){
      effortNotes.push('默认 ' + esc(String(m.reasoning_default_effort)));
    }
    if(m.reasoning_can_disable === true){
      effortNotes.push('可关闭思考');
    } else if(m.reasoning_can_disable === false){
      effortNotes.push('不可关闭思考');
    }
    if(effortNotes.length){
      effort += '<span class="sub-note">' + effortNotes.join(' · ') + '</span>';
    }

    // 6. 名称（默认模型带星标；描述挂在名称的悬浮提示上）
    const nm = String(m.name || '').trim();
    const nmDesc = String(m.description || '').trim();
    const name = '<span>'
      + (m.is_default ? '<span class="star" title="默认模型">★</span> ' : '')
      + (nm
          ? '<span' + (nmDesc ? ' title="' + esc(nmDesc) + '"' : '') + '>' + esc(nm) + '</span>'
          : '<span class="muted">—</span>')
      + '</span>';
    const routeAction = isMiniMax ? '<button type="button" class="sec mini model-route-action"'
      + ' data-minimax-model="' + esc(m.upstream_model || m.id.slice('minimax/'.length)) + '"'
      + ' data-enable-model="' + Boolean(m.catalog_only) + '" onclick="toggleMiniMaxModel(this)"'
      + ' title="' + (m.catalog_only ? '启用网关调用' : '停用网关调用') + '">'
      + (m.catalog_only ? '启用' : '停用') + '</button>' : '';
    const nameCell = '<td class="t" data-label="名称">'
      + (routeAction ? '<div class="model-name-actions">' + name + routeAction + '</div>' : name)
      + '</td>';

    // 7. 默认采样参数（上游对缺省请求生效的采样值；有的模型只给部分字段）
    const samples = [];
    if(m.temperature != null) samples.push('温度 ' + esc(String(m.temperature)));
    if(m.top_p != null) samples.push('top_p ' + esc(String(m.top_p)));
    const sampleCell = '<td class="t" data-label="默认采样参数">'
      + (samples.length
          ? '<span class="param-list">' + samples.map(s => '<span class="param">' + s + '</span>').join('') + '</span>'
          : '<span class="muted">—</span>')
      + '</td>';

    // 8. 模型 ID 前的「一键配置」复选框：勾上才会被写进 DSH 等客户端的模型
    //    清单（选择全局一份，见 AGENT_MODEL_SELECTION）。服务端还没存过勾选时
    //    isModelPicked() 一律返回 true——默认全部勾选，首屏不必等 GET 回来。
    const displayId = m.client_model_id || m.id;
    const modelLabel = m.catalog_only ? '启用模型后可勾选'
      : (m.client_model_id ? displayId : '上游模型 ID');
    const idText = '<b title="' + esc(modelLabel) + '">' + esc(displayId) + '</b>';
    const pick = '<label' + (m.catalog_only ? ' class="model-pick-unavailable" title="启用模型后可勾选"' : '')
      + '><input type="checkbox" class="model-pick" data-model-id="' + esc(m.id) + '"'
      + (m.catalog_only ? ' disabled' : (isModelPicked(m.id) ? ' checked' : ''))
      + ' title="' + (m.catalog_only ? '启用模型后可勾选' : '勾选后该模型才会写入 DSH 等客户端的一键配置')
      + '">' + idText + '</label>';
    const copy = m.client_model_id ? '<button type="button" class="sec mini model-id-copy" aria-label="复制模型 ID" title="复制模型 ID"'
      + ' data-copy-model-id="' + esc(displayId) + '" onclick="copyCatalogModelId(this)">'
      + '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg></button>' : '';
    return '<tr>'
      + '<td class="t mono model-id-cell" data-label="模型 ID"><div class="model-id-wrap">'
      + pick + copy + '</div></td>'
      + nameCell
      + '<td class="c rate-cell" data-label="计费 / 优惠">' + credBadge + '</td>'
      + '<td class="c" data-label="能力">' + capHtml + '</td>'
      + '<td class="c num" data-label="上下文">' + ctx + '</td>'
      + '<td class="c num" data-label="最大输出">' + maxOut + '</td>'
      + '<td class="t" data-label="思考档位">' + effort + '</td>'
      + sampleCell
      + modelMapCell(m)
      + '</tr>';
  }).join('');
  applyTableSort('modelsTable');
}

let CURRENT_GROWTH_UID = 'all';
try {
  const _autoClaim = document.getElementById('growthAutoClaim');
  if(_autoClaim && localStorage.getItem('wb-growth-auto-claim') === '0') _autoClaim.checked = false;
} catch(e) {}

