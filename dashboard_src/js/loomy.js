// Fractional charges on short replies can be smaller than 0.01 points.
function loomyPoints(value){
  if(value == null || !Number.isFinite(Number(value))) return '—';
  const points = Number(value);
  if(points > 0 && points < 0.000001) return String(points);
  return points.toLocaleString('en-US', {useGrouping:false, minimumFractionDigits:2, maximumFractionDigits:6});
}

let loomyLedgerVersion = 0;
async function loadLoomyLedger(){
  const version = ++loomyLedgerVersion;
  const select = document.getElementById('loomyLedgerAccount');
  const body = document.getElementById('loomyLedgerRows');
  const status = document.getElementById('loomyLedgerStatus');
  const selected = select.value;
  const accounts = providerAccounts('loomy').filter(a => a.enabled && (!a.expires_at || a.expires_at * 1000 > Date.now()));
  select.replaceChildren(...accounts.map(a => new Option(a.name, a.uid, false, a.uid === selected)));
  body.replaceChildren();
  if(!select.value){
    status.textContent = '没有可用的 Loomy 账号';
    return;
  }
  status.textContent = '正在查询…';
  try{
    const data = await getJSON('/panel/loomy/debits?' + new URLSearchParams({uid:select.value}));
    if(version !== loomyLedgerVersion) return;
    body.innerHTML = data.rows.map(row => '<tr><td data-label="时间">' + esc(new Date(row.at * 1000).toLocaleString())
      + '</td><td data-label="模型">' + esc(row.model || '—') + '</td><td class="num" data-label="实扣积分">'
      + loomyPoints(row.credit) + '</td></tr>').join('');
    status.textContent = data.rows.length ? '' : '没有积分扣减记录';
  }catch(error){
    if(version === loomyLedgerVersion) status.textContent = error.message;
  }
}

// Keep the short-lived SMS challenge in this page only.
let loomySms = null;
let loomyTimer = null;

function loomyAccountBadges(account){
  const labels = {sms:'短信验证码', password:'密码登录', desktop:'导入桌面会话', session:'手填 Session'};
  const expiry = account.expires_at ? new Date(account.expires_at * 1000).toLocaleString() : '';
  return '<span class="badge">' + esc(labels[account.login_mode] || labels.session) + '</span>'
    + (expiry ? '<span class="badge"><span>到期时间</span> ' + esc(expiry) + '</span>'
      : '<span class="badge">有效期未知</span>')
    + (account.auto_renew ? '<span class="badge ok">自动续期</span>' : '')
    + (account.renew_failed ? '<span class="badge off">续期失败，请重新登录</span>' : '');
}

function loomyStatus(message, error = false){
  const status = document.getElementById('loomyLoginStatus');
  status.dataset.error = String(error);
  status.textContent = message;
}

function closeLoomyLogin(){
  clearInterval(loomyTimer);
  loomySms = null;
  const form = document.getElementById('loomyLoginForm');
  form.reset();
  form.hidden = true;
  delete form.dataset.uid;
  loomyStatus('');
}

function openLoomyLogin(uid){
  closeLoomyLogin();
  const form = document.getElementById('loomyLoginForm');
  const account = providerAccounts('loomy').find(a => a.uid === uid);
  form.dataset.uid = uid;
  form.dataset.renewable = String(!!account?.auto_renew);
  form.elements.alias.value = account?.name || '';
  form.elements.session.required = !uid;
  form.elements.session.placeholder = uid ? '留空保留原会话' : '';
  form.hidden = false;
  setLoomyMethod(uid ? 'session' : 'sms');
  form.scrollIntoView({block:'nearest'});
}

function setLoomyMethod(mode){
  const form = document.getElementById('loomyLoginForm');
  form.dataset.mode = mode;
  for(const button of form.querySelectorAll('[data-method]')){
    button.setAttribute('aria-pressed', String(button.dataset.method === mode));
  }
  for(const item of form.querySelectorAll('[data-modes]')){
    item.hidden = !item.dataset.modes.split(' ').includes(mode)
      || (item.id === 'loomyForget' && form.dataset.renewable !== 'true');
    const control = item.querySelector('input');
    if(control) control.disabled = item.hidden;
  }
  form.elements.password.value = '';
  form.elements.session.value = '';
  form.elements.desktop.value = '';
  form.elements.remember.checked = false;
  form.elements.forget.checked = false;
  loomyStatus('');
  const submit = form.querySelector('button[type=submit]');
  submit.textContent = mode === 'sms' || mode === 'password' ? '登录并保存' : '保存账号';
  updateLoomySmsButton();
}

function updateLoomySmsButton(){
  const button = document.getElementById('loomySend');
  const left = Math.ceil(((loomySms?.until || 0) - Date.now()) / 1000);
  button.disabled = !!loomySms?.pending || left > 0;
  button.textContent = left > 0 ? left + ' s' : '发送验证码';
  if(!button.disabled) clearInterval(loomyTimer);
}

async function sendLoomySms(button){
  const form = button.form;
  if(!form.elements.phone.reportValidity()) return;
  const phone = form.elements.phone.value;
  const state = loomySms = {phone, pending:true};
  updateLoomySmsButton();
  loomyStatus('');
  try{
    const result = await postJSON('/panel/loomy/sms', {phone});
    if(loomySms !== state) return;
    state.challenge = result.challenge;
    state.until = Date.now() + 60000;
    loomyTimer = setInterval(updateLoomySmsButton, 1000);
    if(form.dataset.mode === 'sms'){
      loomyStatus('验证码已发送');
      form.elements.code.focus();
    }
  }catch(error){
    if(loomySms === state) loomyStatus(error.message, true);
  }finally{
    state.pending = false;
    updateLoomySmsButton();
  }
}

async function applyLoomyResult(data){
  ACCOUNT_RESOURCE_CACHE.delete('loomy:' + data.uid);
  await applyApiAccountResult('loomy', data);
}

async function renewLoomy(button){
  const uid = button.closest('[data-provider-account]').dataset.providerAccount;
  button.disabled = true;
  try{
    await applyLoomyResult(await postJSON('/panel/loomy/renew', {uid}));
    toast('会话已续期', 'ok');
  }catch(error){
    toast(error.message, 'bad');
  }finally{
    button.disabled = false;
  }
}

async function saveLoomyLogin(event){
  event.preventDefault();
  const form = event.currentTarget;
  const fields = form.elements;
  const {mode, uid} = form.dataset;
  const name = fields.alias.value.trim();
  const buttons = form.querySelectorAll('button:not(#loomySend)');
  buttons.forEach(b => b.disabled = true);
  loomyStatus('');
  try{
    if(mode === 'session'){
      const account = {uid, name, api_key:fields.session.value.trim()};
      if(fields.forget.checked) account.auto_renew = false;
      await updateApiChannelAccount('loomy', account);
    }else{
      const body = {mode, uid, name};
      if(mode === 'desktop'){
        const file = fields.desktop.files[0];
        if(!file || file.size > 65536) throw Error('请选择有效的 auth-session.json');
        try{
          const data = JSON.parse((await file.text()).replace(/^\uFEFF/, ''));
          if(!data.session) throw Error();
          Object.assign(body, {session:data.session, userid:data.userid, updatedAt:data.updatedAt});
        }catch(e){ throw Error('请选择有效的 auth-session.json'); }
      }else{
        body.phone = fields.phone.value;
        if(mode === 'sms'){
          if(!loomySms?.challenge || loomySms.phone !== body.phone) throw Error('请先为该手机号发送验证码');
          body.challenge = loomySms.challenge;
          body.code = fields.code.value;
        }else{
          body.password = fields.password.value;
          body.auto_renew = fields.remember.checked;
        }
      }
      await applyLoomyResult(await postJSON('/panel/loomy/login', body));
    }
    closeLoomyLogin();
    toast('账号已保存', 'ok');
  }catch(error){
    loomyStatus(error.message, true);
  }finally{
    buttons.forEach(b => b.disabled = false);
  }
}
