function taskUidForRequest(uidOverride){
  const uid = uidOverride === undefined ? CURRENT_GROWTH_UID : uidOverride;
  return (uid && uid !== 'all') ? uid : '';
}

async function switchGrowthAccount(uid){
  CURRENT_GROWTH_UID = uid;
  closeGrowthPickers();
  renderGrowthTriggerLabels();
  await loadGrowthTasks();
}

/* Task participation: `tasksEnabled` is authoritative; older gateways do
 * not send it, so fall back to `enabled`. */
function taskActive(a){
  return !!a && (a.tasksEnabled !== undefined ? !!a.tasksEnabled : !!a.enabled);
}

/* ── 自动化页的账号选择器 ─────────────────────────────────────────────
 * 原生 <select> 的弹层宽度跟着输入框走，昵称 + uid 一长就被截断；也看不出账号
 * 今天有没有领 Buddy 加油站的 100 积分签到奖励、成长任务做到第几个了。这里换成
 * 自绘面板，四列对齐：账号 / 剩余积分 / 任务 / 今日签到。
 *
 * 三份数据都来自 /tasks 的 accounts[]（服务端读账号本地缓存，零上游请求）；
 * 缺任务进度的账号由 fillGrowthProgress() 分批向 /tasks/progress 补，回来原地
 * 改写对应行的进度格，不重建面板（保住滚动位置）。
 *
 * 两处账号选择器（每日任务 / 一次性任务）共用同一份选中状态和同一份数据，
 * 只是 DOM 不同，所以集中写在这份清单里，渲染与定位都按它循环。 */
const GROWTH_PROGRESS = new Map();   // uid -> {done, total}
const GROWTH_CREDITS = new Map();    // uid -> 剩余积分
const GROWTH_ACCOUNTS = new Map();   // uid -> 账号
let GROWTH_FILL_GEN = 0;

const GROWTH_PICKERS = [
  { key: 'growth', wrap: 'growthAcctPicker', trigger: 'growthAcctTrigger',
    current: 'growthAcctCurrent', menu: 'growthAcctMenu', list: 'growthAcctList' },
  { key: 'daily', wrap: 'cnCheckinAcctPicker', trigger: 'cnCheckinAcctTrigger',
    current: 'cnCheckinAcctCurrent', menu: 'cnCheckinAcctMenu', list: 'cnCheckinAcctList' }
];
let GROWTH_PICKER_OPEN = '';

function growthPickerOf(key){
  return GROWTH_PICKERS.find(function(picker){ return picker.key === key; }) || null;
}

function growthCreditOf(a){
  const raw = GROWTH_CREDITS.has(a.uid) ? GROWTH_CREDITS.get(a.uid) : a.credits_remain;
  if(raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return isFinite(value) ? value : null;
}

function growthCheckinOf(a){
  if(a.checkin_today === true) return true;
  if(a.checkin_today === false) return false;
  return null;   // 企业号 / 老数据：签到不适用或未知
}

function growthCheckinBadge(a){
  const state = growthCheckinOf(a);
  if(state === true) return '<span class="badge ok mini">已签</span>';
  if(state === false) return '<span class="badge warn mini">未签</span>';
  return '<span class="badge mini">—</span>';
}

function growthProgressText(uid){
  const prog = GROWTH_PROGRESS.get(uid);
  return (prog && prog.total) ? (prog.done + '/' + prog.total) : '—';
}

function growthAccountRow(a){
  const credit = growthCreditOf(a);
  const nickname = String(a.nickname || a.uid || '');
  return '<div class="acct-row' + (CURRENT_GROWTH_UID === a.uid ? ' active' : '') + '" data-uid="' + esc(a.uid) + '" role="option" onclick="pickGrowthAccount(this.dataset.uid)">'
    + '<span class="nm" title="' + esc(nickname) + '">' + esc(nickname) + ' <span style="color:var(--dim)">(' + esc(String(a.uid).slice(0, 6)) + ')</span></span>'
    + '<span class="num">' + (credit === null ? '—' : fmt(credit)) + '</span>'
    + '<span class="num t-progress">' + growthProgressText(a.uid) + '</span>'
    + '<span style="justify-self:end">' + growthCheckinBadge(a) + '</span>'
    + '</div>';
}

function growthAllRow(accts){
  let total = 0, hasCredit = false, checked = 0, known = 0;
  accts.forEach(a => {
    const credit = growthCreditOf(a);
    if(credit !== null){ total += credit; hasCredit = true; }
    const state = growthCheckinOf(a);
    if(state !== null){ known += 1; if(state) checked += 1; }
  });
  const badge = known
    ? '<span class="badge ' + (checked >= known ? 'ok' : 'warn') + ' mini">签到 ' + checked + '/' + known + '</span>'
    : '<span class="badge mini">—</span>';
  return '<div class="acct-row' + (CURRENT_GROWTH_UID === 'all' ? ' active' : '') + '" data-uid="all" role="option" onclick="pickGrowthAccount(\'all\')">'
    + '<span class="nm"><b>全部国内账号</b> <span style="color:var(--dim)">(批量)</span></span>'
    + '<span class="num">' + (hasCredit ? fmt(total) : '—') + '</span>'
    + '<span class="num t-progress">—</span>'
    + '<span style="justify-self:end">' + badge + '</span>'
    + '</div>';
}

function growthCurrentLabel(){
  /* 触发器只放「号码 (uid6)」：积分 / 任务 / 签到只在下拉列表里看。
     带上这些信息会把控件撑宽，一选具体账号就把整行工具挤坏。 */
  if(CURRENT_GROWTH_UID === 'all') return '全部国内账号 (批量)';
  const account = GROWTH_ACCOUNTS.get(CURRENT_GROWTH_UID);
  if(!account) return '选择账号';
  return String(account.nickname || account.uid) + ' (' + String(account.uid).slice(0, 6) + ')';
}

function renderGrowthTriggerLabels(){
  const label = growthCurrentLabel();
  GROWTH_PICKERS.forEach(function(picker){
    const el = document.getElementById(picker.current);
    if(el) el.textContent = label;
  });
}

function renderGrowthAccounts(accts){
  GROWTH_ACCOUNTS.clear();
  accts.forEach(a => {
    GROWTH_ACCOUNTS.set(a.uid, a);
    if(a.tasks_total) GROWTH_PROGRESS.set(a.uid, {done: a.tasks_done || 0, total: a.tasks_total});
    const credit = growthCreditOf(a);
    if(credit !== null) GROWTH_CREDITS.set(a.uid, credit);
  });
  const body = accts.length
    ? growthAllRow(accts) + accts.map(growthAccountRow).join('')
    : '<div class="acct-row" style="cursor:default"><span class="nm" style="color:var(--dim)">无国内版账号</span></div>';
  GROWTH_PICKERS.forEach(function(picker){
    const list = document.getElementById(picker.list);
    if(list) list.innerHTML = body;
  });
  renderGrowthTriggerLabels();
}

/* 进度补齐后只改那一行的进度格，不重建整个面板（保住滚动位置）。 */
function updateGrowthOption(uid){
  GROWTH_PICKERS.forEach(function(picker){
    const list = document.getElementById(picker.list);
    if(!list) return;
    const row = Array.prototype.find.call(
      list.querySelectorAll('.acct-row'),
      el => el.dataset.uid === uid
    );
    if(!row) return;
    const cell = row.querySelector('.t-progress');
    if(cell) cell.textContent = growthProgressText(uid);
  });
  if(CURRENT_GROWTH_UID === uid) renderGrowthTriggerLabels();
}

/* 面板本身是 position:fixed（坐标按视口算），但只要它还留在内容区里，z-index
   就只在内容区自己的层叠上下文里生效：左侧导航是 position:sticky + z-index:40
   的独立层叠上下文，会直接盖住面板左半边的「账号」列。打开时把它挂到 body 上，
   彻底脱离内容区，z-index 才算全局有效。 */
function mountGrowthMenu(menu){
  if(!menu) return null;
  if(menu.parentElement !== document.body) document.body.appendChild(menu);
  return menu;
}

/* 内容区左边界：面板永远不许压到左侧导航底下（那是最常见的「账号列被遮挡」）。 */
function growthMenuMinLeft(){
  const side = document.getElementById('nextSidebar');
  if(side && side.offsetParent !== null){
    const r = side.getBoundingClientRect();
    if(r.width > 0 && r.right > 0) return r.right + 8;
  }
  return 12;
}

/* 面板坐标现算：四边都夹在视口内（且不越过左侧导航），纵向只挑空间更大的一侧，
   高度取该侧真实可用值，超出的部分在面板内部滚动，保证「完整展示」不被裁。 */
function placeGrowthMenu(picker){
  const menu = document.getElementById(picker.menu);
  const trigger = document.getElementById(picker.trigger);
  if(!menu || !trigger) return;
  const rect = trigger.getBoundingClientRect();
  const vw = window.innerWidth, vh = window.innerHeight;
  const margin = 12, gap = 6;
  const minLeft = Math.max(margin, growthMenuMinLeft());
  const maxRight = vw - margin;
  // 宽度：四列排开优先 560，可用宽度不够就压缩，不出现横向滚出屏幕
  const width = Math.min(560, Math.max(240, maxRight - minLeft));
  // 横向：默认右对齐触发器，再夹进 [minLeft, maxRight - width]
  const left = Math.max(minLeft, Math.min(rect.right - width, maxRight - width));
  // 纵向：只挑空间更大的一侧；maxHeight 取该侧真实可用值（不再强撑 160px 顶穿视口）
  const below = vh - rect.bottom - gap - margin;
  const above = rect.top - gap - margin;
  const openUp = below < 240 && above > below;
  const maxHeight = Math.max(120, Math.floor(openUp ? above : below));
  menu.style.width = Math.round(width) + 'px';
  menu.style.maxHeight = maxHeight + 'px';
  menu.style.left = Math.round(left) + 'px';
  if(openUp){
    menu.style.top = 'auto';
    menu.style.bottom = Math.round(vh - rect.top + gap) + 'px';
  } else {
    menu.style.bottom = 'auto';
    menu.style.top = Math.round(rect.bottom + gap) + 'px';
  }
}

/* 面板高度受限、列表又长时，把当前选中行滚进可视区（表头是 sticky 的，要扣掉它）。 */
function scrollGrowthMenuToActive(menu){
  if(!menu) return;
  const active = menu.querySelector('.acct-row.active');
  if(!active) return;
  const head = menu.querySelector('.acct-menu-head');
  const headH = (head && getComputedStyle(head).display !== 'none') ? head.offsetHeight : 0;
  const mr = menu.getBoundingClientRect();
  const ar = active.getBoundingClientRect();
  if(ar.top < mr.top + headH) menu.scrollTop -= (mr.top + headH - ar.top) + 4;
  else if(ar.bottom > mr.bottom) menu.scrollTop += (ar.bottom - mr.bottom) + 4;
}

function toggleGrowthPicker(key, evt){
  if(evt) evt.stopPropagation();
  const picker = growthPickerOf(key);
  if(!picker) return;
  const menu = document.getElementById(picker.menu);
  const trigger = document.getElementById(picker.trigger);
  if(!menu) return;
  const willOpen = GROWTH_PICKER_OPEN !== key;
  closeGrowthPickers();
  if(!willOpen) return;
  GROWTH_PICKER_OPEN = key;
  mountGrowthMenu(menu);
  menu.classList.add('open');      // 先显示再量，offsetHeight 才是真实值
  placeGrowthMenu(picker);
  scrollGrowthMenuToActive(menu);
  if(trigger) trigger.setAttribute('aria-expanded', 'true');
}

function closeGrowthPickers(){
  GROWTH_PICKERS.forEach(function(picker){
    const menu = document.getElementById(picker.menu);
    const trigger = document.getElementById(picker.trigger);
    if(menu) menu.classList.remove('open');
    if(trigger) trigger.setAttribute('aria-expanded', 'false');
  });
  GROWTH_PICKER_OPEN = '';
}

function pickGrowthAccount(uid){
  closeGrowthPickers();
  if(!uid || uid === CURRENT_GROWTH_UID) return;
  switchGrowthAccount(uid);
}

document.addEventListener('click', function(evt){
  const picker = growthPickerOf(GROWTH_PICKER_OPEN);
  if(!picker) return;
  const menu = document.getElementById(picker.menu);
  if(menu && menu.contains(evt.target)) return;   // 点击面板内部（表头/空白）不关闭
  const wrap = document.getElementById(picker.wrap);
  if(wrap && wrap.contains(evt.target)) return;   // 触发器自己会切换
  closeGrowthPickers();
});
document.addEventListener('keydown', function(evt){
  if(evt.key === 'Escape') closeGrowthPickers();
});
window.addEventListener('resize', function(){
  const picker = growthPickerOf(GROWTH_PICKER_OPEN);
  if(picker) placeGrowthMenu(picker);
});
window.addEventListener('scroll', function(evt){
  const picker = growthPickerOf(GROWTH_PICKER_OPEN);
  if(!picker) return;
  const menu = document.getElementById(picker.menu);
  // 面板内部滚动（长列表）不重算坐标，否则会把用户正滚的列表拉回去
  const t = evt.target;
  if(menu && t && t !== document && t !== window && t.nodeType === 1 && menu.contains(t)) return;
  placeGrowthMenu(picker);
}, true);

/* 只补没有进度的账号：每批 6 个，批间让 120ms，服务端 3 并发问上游。
 * 换账号/离开页面会重建下拉并递增代次号，旧批次回来直接丢弃。 */
async function fillGrowthProgress(accts){
  const gen = ++GROWTH_FILL_GEN;
  const missing = accts.filter(a => {
    const prog = GROWTH_PROGRESS.get(a.uid);
    return !(prog && prog.total);
  }).map(a => a.uid);
  for(let i = 0; i < missing.length; i += 6){
    let r = null;
    try{
      r = await getJSON('/tasks/progress?uids=' + encodeURIComponent(missing.slice(i, i + 6).join(',')));
    }catch(e){
      // 单批失败不阻塞后面的批次，下次进页面再补。
    }
    if(gen !== GROWTH_FILL_GEN) return;
    ((r && r.items) || []).forEach(item => {
      if(!item || !item.uid || !item.total) return;
      GROWTH_PROGRESS.set(item.uid, {done: item.done || 0, total: item.total});
      updateGrowthOption(item.uid);
    });
    if(i + 6 < missing.length) await new Promise(res => setTimeout(res, 120));
  }
}

async function loadIntlTasks(){
  try{
    const [r, g] = await Promise.all([
      getJSON('/accounts?realm=all'),
      getJSON('/accounts/credits/grants').catch(() => ({}))
    ]);
    const accts = (r.accounts || []).filter(a => a.realm === 'intl' && taskActive(a));
    const countEl = document.getElementById("intlAcctCount");
    if(countEl) countEl.textContent = accts.length + ' 个';
    const bonusEl = document.getElementById("intlBonusCredits");
    if(bonusEl) bonusEl.textContent = '30 / 50 积分';

    const intlTotalEl = document.getElementById("intlTotalGranted");
    if(intlTotalEl){
      const gRows = (g.rows || []).filter(x => x.realm === 'intl' && (x.name === 'Bonus Pack' || (x.source_inferred && x.source_inferred.includes('活跃'))));
      const totalAmt = gRows.reduce((acc, x) => acc + (Number(x.size || x.amount) || 0), 0);
      intlTotalEl.textContent = '+' + fmt(totalAmt) + ' 积分';
    }

    if(typeof updateTaskPageCheckinCards === 'function') updateTaskPageCheckinCards();
  }catch(e){
    console.error('loadIntlTasks error:', e);
  }
}

function applyDailyChatPreferFlash(enabled){
  const input = document.getElementById('taskDailyChatPreferFlash');
  if(input) input.checked = !!enabled;
  const state = document.getElementById('taskDailyChatPreferFlashState');
  if(state){
    state.textContent = enabled
      ? '(已启用 · 先 Flash 后免费)' : '(关闭 · 直接使用免费模型)';
    state.style.color = enabled ? 'var(--accent2)' : 'var(--dim)';
  }
}

async function saveDailyChatPreferFlash(input){
  const enabled = !!(input && input.checked);
  applyDailyChatPreferFlash(enabled);
  if(input) input.disabled = true;
  try{
    await postJSON('/settings/save', {
      daily_chat_prefer_flash: enabled,
    });
    if(window.CURRENT_SETTINGS){
      window.CURRENT_SETTINGS.daily_chat_prefer_flash = enabled;
    }
    toast(enabled
      ? '已启用：先试 DeepSeek Flash，失败切免费模型'
      : '已关闭：直接使用免费模型', 'ok');
  }catch(e){
    applyDailyChatPreferFlash(!enabled);
    toast('保存优先 Flash 设置失败: ' + e.message, 'bad');
  }finally{
    if(input) input.disabled = false;
  }
}

async function loadGrowthTasks(){
  loadIntlTasks();
  const sec = document.getElementById("sectionGrowthTasks");
  if(!sec) return;
  sec.style.display = 'block';
  try{
    const q = (CURRENT_GROWTH_UID && CURRENT_GROWTH_UID !== 'all') ? ('?uid=' + encodeURIComponent(CURRENT_GROWTH_UID)) : '';
    const r = await getJSON('/tasks' + q);
    // black_cat 是每日任务，有独立按钮；不放进一次性任务表，避免表内动作
    // 被误解为会顺带消耗每日额度。
    const tasks = (r.tasks || []).filter(t => String(t.task_code || '') !== 'black_cat');
    const sum = r.summary || {};
    const accts = r.accounts || [];
    const streak = sum.streak_days || 0;
    const energy = sum.energy || 0;
    const tr = sum.travel || {};

    renderGrowthAccounts(accts);
    if(accts.length) fillGrowthProgress(accts);
    if(!accts.length){
      if(typeof updateTaskPageCheckinCards === 'function') updateTaskPageCheckinCards();
      const elStk = document.getElementById("stkDays"); if(elStk) elStk.textContent = '-';
      const elNrg = document.getElementById("nrgBalance"); if(elNrg) elNrg.textContent = '-';
      const elCards = document.getElementById("makeupCards"); if(elCards) elCards.textContent = '-';
      const elLottery = document.getElementById("lotteryChances"); if(elLottery) elLottery.textContent = '-';
      const elCat = document.getElementById("catState"); if(elCat) elCat.textContent = '-';
      const elCatDesc = document.getElementById("catDesc"); if(elCatDesc) elCatDesc.textContent = '-';
      const tb = document.querySelector("#growthTable tbody");
      if(tb) tb.innerHTML = '<tr><td colspan="5" style="text-align:center;color:var(--dim);padding:24px">暂无任务或未登录国内版账号</td></tr>';
      return;
    }

    if(typeof updateTaskPageCheckinCards === 'function') updateTaskPageCheckinCards();

    const elStk = document.getElementById("stkDays");
    if(elStk) elStk.textContent = streak + ' 天';
    const elNrg = document.getElementById("nrgBalance");
    if(elNrg) elNrg.textContent = energy;
    const elCards = document.getElementById("makeupCards");
    if(elCards) elCards.textContent = (sum.makeup_cards != null ? sum.makeup_cards : '-') + ' 张';
    const elLottery = document.getElementById("lotteryChances");
    if(elLottery) elLottery.textContent = (sum.lottery_chances != null ? sum.lottery_chances : '-') + ' 次';

    const cnTotalEl = document.getElementById("cnTotalGranted");
    if(cnTotalEl){
      try{
        const g = await getJSON('/accounts/credits/grants');
        let gRows = (g.rows || []).filter(x => x.realm === 'cn');
        if(CURRENT_GROWTH_UID && CURRENT_GROWTH_UID !== 'all'){
          gRows = gRows.filter(x => x.uid === CURRENT_GROWTH_UID);
        }
        // 排除掉不带任务/活动属性的纯体验包，统计签到、成长、活动等福利
        const perksRows = gRows.filter(x => {
          const r = String(x.grant_reason || '');
          const n = String(x.name || '');
          return r.includes('签到') || r.includes('成长') || r.includes('活动') || r.includes('裂变') || n.includes('裂变');
        });
        const totalAmt = perksRows.reduce((acc, x) => acc + (Number(x.size || x.amount) || 0), 0);
        cnTotalEl.textContent = '+' + fmt(totalAmt) + ' 积分';
      }catch(e){
        cnTotalEl.textContent = '-';
      }
    }

    const elCat = document.getElementById("catState");
    const elCatDesc = document.getElementById("catDesc");
    if(elCat){
      if(tr.state === 'arrived') {
        elCat.innerHTML = '<span style="color:var(--accent2)">待领奖</span>';
        if(elCatDesc) elCatDesc.textContent = '猫猫旅行 (奖励 +' + (tr.reward_credit || 0) + ' 积分)';
      } else if(tr.state === 'traveling') {
        elCat.innerHTML = '<span style="color:var(--accent)">旅行中</span>';
        if(elCatDesc) elCatDesc.textContent = '猫猫旅行 (预计稍后归来)';
      } else if(tr.daily_limit_reached) {
        elCat.innerHTML = '<span style="color:var(--dim)">今日已完成</span>';
        if(elCatDesc) elCatDesc.textContent = '次日 00:00 刷新';
      } else {
        elCat.innerHTML = '<span style="color:var(--accent2)">在家待命</span>';
        if(elCatDesc) elCatDesc.textContent = '随时可出发旅行';
      }
    }

    const tb = document.querySelector("#growthTable tbody");
    if(!tb) return;
    if(!tasks.length){
      tb.innerHTML = '<tr><td colspan="5" class="empty">暂无任务或未登录国内版账号</td></tr>';
      return;
    }
    tb.innerHTML = tasks.map(t => {
      let stBadge = '<span class="badge">' + esc(t.status) + '</span>';
      if(t.status === 'claimed'){
        stBadge = '<span class="badge off">已领取</span>';
      } else if(t.status === 'completed' || t.current >= t.target){
        stBadge = '<span class="badge ok">待领奖</span>';
      } else if(t.status === 'accepted' || t.status === 'in_progress'){
        stBadge = '<span class="badge s">进行中</span>';
      } else if(t.status === 'not_accepted'){
        stBadge = '<span class="badge">未接取</span>';
      }
      const prog = (t.status === 'claimed' || t.status === 'completed') ? '已达成' : (t.current + ' / ' + t.target);
      const rwd = (t.reward_credit ? ('<b style="color:var(--accent2)">+' + t.reward_credit + '</b> 积分') : '') +
                  (t.reward_energy ? (' <span style="color:var(--accent)">+' + t.reward_energy + ' 能量</span>') : '');
      return '<tr>'
        + '<td data-label="任务"><b>' + esc(t.name) + '</b><br><span class="mono" style="font-size:11px;color:var(--dim)">' + esc(t.task_code) + '</span></td>'
        + '<td style="font-size:12px;color:var(--dim);max-width:300px" data-label="说明">' + esc(t.description || '-') + '</td>'
        + '<td data-label="进度">' + prog + '</td>'
        + '<td data-label="奖励">' + (rwd || '-') + '</td>'
        + '<td data-label="状态">' + stBadge
        + ((t.status !== 'claimed' && (t.status === 'completed' || (Number(t.current) || 0) >= (Number(t.target) || 0)))
           ? ' <button class="sec mini" data-code="' + esc(t.task_code) + '" onclick="claimGrowthTask(this)">领取</button>' : '')
        + '</td>'
        + '</tr>';
    }).join('');
    applyTableSort('growthTable');
  }catch(e){
    console.error('loadGrowthTasks error:', e);
  }
}

async function runGrowthTasks(btn, uidOverride){
  if(btn){ btn.disabled = true; }
  const oldText = btn ? btn.textContent : '';
  if(btn) btn.textContent = '任务执行中...';
  const logBox = document.getElementById("taskLogBox");
  if(logBox){
    logBox.style.display = 'block';
    logBox.innerHTML = '<div style="color:var(--accent)">[task_runner] 正在启动全自动任务接取、事件上报与奖励领取流水...</div>';
  }
  try{
    const payload = {};
    const uid = taskUidForRequest(uidOverride);
    if(uid) payload.uid = uid;
    const autoClaim = document.getElementById('growthAutoClaim');
    payload.claim = !autoClaim || autoClaim.checked;
    const r = await postJSON("/tasks/run", payload);
    const logs = r.logs || [];
    if(logBox){
      logBox.innerHTML = logs.map(l => '<div>' + esc(l) + '</div>').join('');
      logBox.scrollTop = logBox.scrollHeight;
    }
    await loadAccounts();
    await loadGrowthTasks();
    if(r.ok === false){
      const msg = r.msg || '成长任务未完成';
      if(logBox) logBox.innerHTML += '<div style="color:var(--warn)">' + esc(msg) + '</div>';
      toast('成长任务执行失败: ' + msg, 'bad');
      return false;
    }
    const sumC = r.credit_added != null ? ('，共增加 +' + r.credit_added + ' 积分') : '';
    toast("成长任务流水执行完成" + sumC + "！");
    return true;
  }catch(e){
    if(logBox) logBox.innerHTML += '<div style="color:var(--warn)">执行出错: ' + esc(e.message) + '</div>';
    toast('成长任务执行失败: ' + e.message, 'bad');
    return false;
  }finally{
    if(btn){
      btn.disabled = false;
      btn.textContent = oldText;
    }
  }
}

async function runOneTimeTasksForUids(btn, uids){
  const targets = Array.isArray(uids) ? uids.filter(Boolean) : [uids].filter(Boolean);
  if(!targets.length) return true;
  const failures = [];
  let allOk = true;
  for(const uid of targets){
    const ok = await runGrowthTasks(btn, uid);
    if(ok === false){
      allOk = false;
      failures.push(String(uid).slice(0, 8));
    }
  }
  if(failures.length){
    toast('一次性任务未完成：' + failures.join('、'), 'warn');
  }
  return allOk;
}

async function runAllDailyTasks(btn, uidOverride, opts){
  opts = opts || {};
  if(btn){ btn.disabled = true; btn.textContent = '每日任务执行中...'; }
  const results = [];
  const failures = [];
  const step = async (name, fn, button, uid) => {
    try {
      const ok = await fn(button, uid);
      if(ok === false){
        failures.push(name + '：未完成');
      } else {
        results.push(name + '：完成');
      }
    } catch (e) {
      failures.push(name + '：' + (e && e.message ? e.message : String(e)));
    }
  };
  const catBtn = document.getElementById('btnCatTravel');
  const streakBtn = document.getElementById('btnRunStreakBonus');
  const nightBtn = document.getElementById('btnRunNightTask');
  const checkinBtn = document.getElementById('btnPageCheckin');
  const targets = Array.isArray(uidOverride)
    ? uidOverride.filter(Boolean)
    : [uidOverride];
  try {
    if(Array.isArray(uidOverride) && !targets.length) return;
    if(!opts.skipIntl){
      await step('国际版签到', doDailyChatPending,
        document.getElementById('btnPageDailyChatPending'), null);
    }
    for(const uid of targets){
      const suffix = (targets.length > 1 && uid)
        ? '（' + String(uid).slice(0, 8) + '）'
        : '';
      await step('国内版签到' + suffix, triggerBuddyCheckin, checkinBtn, uid);
      await step('猫猫旅行' + suffix, triggerCatTravel, catBtn, uid);
      await step('连登管家与抽奖' + suffix, triggerStreakBonus, streakBtn, uid);
      await step('夜猫子任务' + suffix, triggerNightTask, nightBtn, uid);
    }
    if (failures.length) {
      const done = results.length ? results.join('；') : '没有步骤完成';
      toast('每日任务执行：' + done + '。失败：' + failures.join('；'), 'warn');
    } else {
      toast('每日任务已执行：' + results.join('；'), 'ok');
    }
    return failures.length === 0;
  } finally {
    if(btn){ btn.disabled = false; btn.textContent = '一键执行每日任务'; }
  }
}

function saveGrowthAutoClaim(checked){
  try { localStorage.setItem('wb-growth-auto-claim', checked ? '1' : '0'); } catch(e) {}
}

async function claimGrowthTask(btn){
  const code = (btn && btn.dataset && btn.dataset.code) || '';
  const uid = (CURRENT_GROWTH_UID && CURRENT_GROWTH_UID !== 'all') ? CURRENT_GROWTH_UID : '';
  if(!code) return;
  if(!uid){ toast('请先在右上角选择一个国内版账号', 'warn'); return; }
  if(btn) btn.disabled = true;
  try{
    const r = await postJSON('/tasks/claim', {uid, code});
    if(r.ok){
      toast('领取成功' + (r.credit ? ('，+' + r.credit + ' 积分') : ''), 'ok');
    } else {
      toast('领取失败: ' + (r.msg || '未知原因'), 'bad');
    }
    await loadGrowthTasks();
    await loadAccounts();
  }catch(e){
    toast('领取失败: ' + e.message, 'bad');
  }finally{
    if(btn) btn.disabled = false;
  }
}

async function triggerCatTravel(btn, uidOverride){
  if(btn){ btn.disabled = true; btn.textContent = '旅行中...'; }
  try{
    const payload = {};
    const uid = taskUidForRequest(uidOverride);
    if(uid) payload.uid = uid;
    const r = await postJSON("/tasks/travel", payload);
    const ok = r.ok !== false;
    toast(r.msg || (ok ? "猫猫旅行结算完成" : "操作失败"), ok ? "ok" : "warn");
    await loadAccounts();
    await loadGrowthTasks();
    return ok;
  }catch(e){
    toast("猫猫旅行失败: " + e.message, "bad");
    return false;
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '猫猫旅行'; }
  }
}

/* 切在自动化页执行完单次签到/打卡后，顺手刷新下方签到与活跃记录（若未展开加载更多）。 */
function refreshActivityBoardOnTasks(){
  if(typeof currentMainTab !== 'undefined' && currentMainTab === 'tasks'
     && typeof ACTIVITY_LIMIT !== 'undefined' && typeof ACTIVITY_PAGE !== 'undefined'
     && ACTIVITY_LIMIT === ACTIVITY_PAGE && typeof loadActivityBoard === 'function'){
    loadActivityBoard();
  }
}

/* 签到回执的展示文案。后端 state：checked = 本次真签成；already = 今天早就签过
 * 了，上游原话是「今天已签到，请明天再来」——这时候一个积分都没加，绝不能再说
 * 「签到成功 (+100积分)」，否则重复点击看起来像是"还能再签一次"。
 * 两个签到入口（页面上的 / 账号区旧按钮）共用这一份文案。 */
function checkinResultText(x){
  const who = x.nickname || String(x.uid || '').slice(0, 6);
  if(!x.ok) return who + ': ' + (x.error || x.msg || '签到失败');
  if(x.state === 'already') return who + ': 今天已签到，无需重复';
  const credit = checkinCreditOf(x);
  return who + ': 签到成功' + (credit ? ' (+' + credit + ' 积分)' : '');
}

/* 只认上游真回来的积分数字；取不到就不显示，绝不硬编码 100。 */
function checkinCreditOf(x){
  const data = x && x.data;
  if(!data || typeof data !== 'object') return null;
  const keys = ['credit', 'today_credit', 'todayCredit', 'addCredit', 'reward'];
  for(let i = 0; i < keys.length; i++){
    const n = Number(data[keys[i]]);
    if(Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

async function triggerBuddyCheckin(btn, uidOverride){
  if(btn){ btn.disabled = true; }
  const ot = btn ? btn.textContent : '';
  if(btn) btn.textContent = "签到中...";
  try {
    const payload = {};
    const uid = taskUidForRequest(uidOverride);
    if(uid) payload.uid = uid;
    const r = await postJSON("/accounts/checkin", payload);
    const res = r.results || [];
    let ok = false;
    if(!res.length) toast("未发现国内版账号", "warn");
    else {
      const fresh = res.some(x => x.ok && x.state !== 'already');
      ok = res.some(x => x.ok);
      toast("Buddy 加油站签到: " + res.map(checkinResultText).join("；"),
            fresh ? "ok" : (ok ? "info" : "warn"));
    }
    await loadAccounts(); await loadGrowthTasks();
    refreshActivityBoardOnTasks();
    return ok;
  }catch(e){
    toast("签到失败: " + e.message, "bad");
    return false;
  }
  finally { if(btn){ btn.disabled = false; btn.textContent = ot; } }
}

async function triggerStreakBonus(btn, uidOverride){
  if(btn){ btn.disabled = true; btn.textContent = '执行中...'; }
  try{
    const payload = {};
    const uid = taskUidForRequest(uidOverride);
    if(uid) payload.uid = uid;
    const r = await postJSON("/tasks/streak-bonus", payload);
    const ok = r.ok !== false;
    const msg = r.msg || (ok ? "连登管家与抽奖执行完成" : "操作未完成");
    toast(msg, ok ? "ok" : "warn");
    await loadAccounts();
    await loadGrowthTasks();
    return ok;
  }catch(e){
    toast("连登管家执行失败: " + e.message, "bad");
    return false;
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '连登管家与抽奖'; }
  }
}

async function triggerNightTask(btn, uidOverride){
  if(btn){ btn.disabled = true; btn.textContent = '执行中...'; }
  try{
    const payload = {};
    const uid = taskUidForRequest(uidOverride);
    if(uid) payload.uid = uid;
    const r = await postJSON("/tasks/night", payload);
    const ok = r.ok !== false;
    toast(r.msg || (ok ? "夜猫子任务执行完成" : "夜猫子任务未完成"),
      ok ? "ok" : "warn");
    await loadAccounts();
    await loadGrowthTasks();
    return ok;
  }catch(e){
    toast("夜猫子任务失败: " + e.message, "bad");
    return false;
  }finally{
    if(btn){ btn.disabled = false; btn.textContent = '夜猫子任务'; }
  }
}

