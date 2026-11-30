/* ---- 面板外壳 ----
   只做导航、布局和状态同步，业务逻辑仍由上面的页面脚本负责。脚本本身是
   幂等的：页面里没有壳节点（测试沙箱只装页面脚本）时直接返回。 */
(function(){
  'use strict';

  var MORE_TABS = ['api', 'tasks', 'agents', 'media', 'settings', 'logs', 'chat'];

  function nextCurrentTab(){
    var page = document.querySelector('.main-page.active');
    if(!page) return '';
    var id = page.id || '';
    if(id === 'pageOverview') return 'overview';
    if(id === 'pageChat') return 'chat';
    if(id === 'pageRuntime') return 'runtime';
    if(id === 'pageGateway') return 'gateway';
    if(id === 'pageAccounts') return 'accounts';
    if(id === 'pageApi') return 'api';
    if(id === 'pageTasks') return 'tasks';
    if(id === 'pageAnalytics') return 'analytics';
    if(id === 'pageAgents') return 'agents';
    if(id === 'pageMedia') return 'media';
    if(id === 'pageSettings') return 'settings';
    if(id === 'pageLogs') return 'logs';
    return '';
  }

  var NEXT_META = {
    overview: { title: '总览', desc: '' },
    chat: { title: '对话', desc: '和网关模型多轮对话，流式回复与思考过程都在这里。' },
    runtime: { title: '运行详情', desc: '按模型 ID 自动选路。查看上游状态、用量和请求记录。' },
    gateway: { title: '网关', desc: '按上游出口查看模型、能力、思考档位和倍率。' },
    accounts: { title: '账号', desc: '按上游出口管理账号、凭证和使用额度。' },
    api: { title: '接口', desc: '管理账号接口的 API Key、调用记录和请求示例。' },
    analytics: { title: '用量', desc: 'Token、请求、缓存、成本和剩余额度。' },
    tasks: { title: '自动化任务', desc: '后台调度器、每日任务、一次性福利与签到活跃记录。' },
    agents: { title: '智能体', desc: '选择接入协议，配置客户端调用网关。' },
    media: { title: '媒体', desc: '图片与视频生成任务、额度、价格和账号分配。' },
    settings: { title: '设置', desc: 'API Key、出口、模型、调度和系统选项。' },
    logs: { title: '日志', desc: '实时运行日志、筛选、导出和落库状态。' }
  };

  function nextHideLegacyHeaders(){
    [['pageSettings', '网关设置'], ['pageTasks', '任务与福利'], ['pageAgents', '智能体配置']].forEach(function(pair){
      var page = document.getElementById(pair[0]);
      if(!page) return;
      var heads = page.querySelectorAll('h2');
      for(var i = 0; i < heads.length; i++){
        if((heads[i].textContent || '').indexOf(pair[1]) >= 0){
          var box = heads[i].closest ? heads[i].closest('div') : null;
          if(box && !(box.classList && box.classList.contains('page-nav-body'))) box.hidden = true;
          break;
        }
      }
    });
  }

  function nextApplyHiddenPages(){
    var hidden = [];
    try {
      if(typeof _hiddenPages !== 'undefined' && Array.isArray(_hiddenPages)) hidden = _hiddenPages;
    } catch(e){}
    MAIN_TABS.forEach(function(key){
      var off = hidden.indexOf(key) >= 0;
      Array.prototype.forEach.call(document.querySelectorAll('[data-next-tab="' + key + '"]'), function(el){
        el.hidden = off;
      });
    });
    var cur = nextCurrentTab();
    if(cur && hidden.indexOf(cur) >= 0){
      switchMainTab(firstVisiblePage());
    }
  }

  function nextSyncChrome(tab){
    tab = tab || nextCurrentTab() || mainTabForLayout('overview');
    var meta = NEXT_META[tab] || NEXT_META.overview;
    var title = document.getElementById('nextPageTitle');
    var desc = document.getElementById('nextPageDesc');
    if(title) title.textContent = meta.title;
    if(desc) desc.textContent = meta.desc;

    Array.prototype.forEach.call(document.querySelectorAll('#nextNav [data-next-tab]'), function(item){
      var on = item.getAttribute('data-next-tab') === tab;
      item.classList.toggle('active', on);
      // active 类只影响颜色，读屏软件不看它；aria-current 才是「当前页」的
      // 语义标记。两者必须在同一处一起更新，否则视觉与语义会分叉。
      if(on) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
    var inMore = MORE_TABS.indexOf(tab) >= 0;
    Array.prototype.forEach.call(document.querySelectorAll('#nextBottomNav [data-next-tab]'), function(item){
      item.classList.toggle('active', item.getAttribute('data-next-tab') === tab);
    });
    var moreBtn = document.getElementById('nextMoreBtn');
    if(moreBtn) moreBtn.classList.toggle('active', inMore);
    Array.prototype.forEach.call(document.querySelectorAll('#nextMoreSheet [data-next-tab]'), function(item){
      item.classList.toggle('active', item.getAttribute('data-next-tab') === tab);
    });

    var realmKey = window.VIEW_REALM || 'intl';
    Array.prototype.forEach.call(document.querySelectorAll('#nextGatewayRealmSwitch [data-realm], #agentsRealmSwitch [data-realm]'), function(btn){
      var route = btn.getAttribute('data-realm');
      var active = route === realmKey;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed', String(active));
      btn.hidden = !channelEnabled(route);
    });
    var agentsOff = false;
    try { agentsOff = (typeof AGENTS_AVAILABLE !== 'undefined' && !AGENTS_AVAILABLE); } catch(e){}
    Array.prototype.forEach.call(document.querySelectorAll('[data-next-tab="agents"]'), function(el){
      el.classList.toggle('next-disabled', agentsOff);
      if(agentsOff){
        el.setAttribute('title', '智能体配置只在网关本机、用 127.0.0.1 打开面板时可用');
        el.setAttribute('data-disabled', '1');
      } else {
        el.removeAttribute('title');
        el.removeAttribute('data-disabled');
      }
    });
    if(tab === 'settings') nextSettingsApplySaved();
    nextHideLegacyHeaders();
    nextApplyHiddenPages();
  }

  function nextGo(tab){
    var agentsOff = false;
    try { agentsOff = (typeof AGENTS_AVAILABLE !== 'undefined' && !AGENTS_AVAILABLE); } catch(e){}
    if(tab === 'agents' && agentsOff){
      nextOpenMore(false);
      nextOpenSidebar(false);
      if(typeof toast === 'function'){
        toast('智能体配置只在网关本机、用 127.0.0.1 打开面板时可用；当前是远程或容器访问。', 'warn');
      }
      return;
    }
    if(typeof switchMainTab === 'function') switchMainTab(tab);
    nextOpenMore(false);
    nextOpenSidebar(false);
  }

  function nextOpenMore(open){
    var sheet = document.getElementById('nextMoreSheet');
    if(!sheet) return;
    var on = !!open;
    sheet.classList.toggle('open', on);
    sheet.setAttribute('aria-hidden', on ? 'false' : 'true');
    document.body.classList.toggle('next-more-open', on);
  }

  function nextOpenSidebar(open){
    var sidebar = document.getElementById('nextSidebar');
    if(!sidebar) return;
    var on = (open === undefined) ? !document.body.classList.contains('next-sidebar-open') : !!open;
    document.body.classList.toggle('next-sidebar-open', on);
  }

  var NEXT_SETTINGS_GROUPS = {
    basic: ['基础', '面板密码、语言和显示偏好。'],
    api: ['API 与出口', '启用渠道、配置调用密钥和出站代理。'],
    model: ['模型与定价', '模型列表、协议适配、思考档位和价格估算。'],
    automation: ['自动化', '签到时间、每日活跃、网页工具和调度。'],
    stability: ['稳定性', '额度探针、退避、超时和并发上限。'],
    system: ['日志与系统', '日志存储、统计时区和版本管理。']
  };

  function renderSettingsSectionJump(sections){
    var pick = document.getElementById('settingsSectionJump');
    if(!pick) return;
    var taken = new Set(Array.from(document.querySelectorAll('[id]')).map(el => el.id));
    var options = [Object.assign(document.createElement('option'), {value: '', textContent: '选择设置项'})];
    sections.forEach(function(sec, i){
      var label = pageNavLabel(sec, i);
      if(!sec.id) sec.id = pageNavAnchorId(label, taken);
      taken.add(sec.id);
      options.push(Object.assign(document.createElement('option'), {value: sec.id, textContent: label}));
    });
    pick.replaceChildren(...options);
    pick.value = '';
  }

  window.jumpToSettingsSection = function(pick){
    if(!pick.value) return;
    scrollToPageSection(document.getElementById('pageSettings'), pick.value);
    pick.value = '';
  };

  function nextSettingsApplySaved(){
    var key = '';
    try {
      var q = new URLSearchParams(location.search).get('group');
      if(Object.hasOwn(NEXT_SETTINGS_GROUPS, q)) key = q;
      if(!key){
        var s = localStorage.getItem('wb-next-settings-group');
        if(Object.hasOwn(NEXT_SETTINGS_GROUPS, s)) key = s;
      }
    } catch(e){}
    if(!key) key = 'basic';
    nextSettingsGroup(key, null, { noScroll: true, noUrl: true });
  }

  function nextSettingsGroup(key, btn, opts){
    opts = opts || {};
    if(!Object.hasOwn(NEXT_SETTINGS_GROUPS, key)) key = 'basic';
    var page = document.getElementById('pageSettings');
    if(!page) return;
    var sections = Array.from(page.querySelectorAll('[data-settings-section]'));
    sections.forEach(function(sec){ sec.hidden = sec.dataset.settingsSection !== key; });
    renderSettingsSectionJump(sections.filter(sec => !sec.hidden));
    Array.prototype.forEach.call(document.querySelectorAll('#nextSettingsGroups .next-settings-group'), function(b){
      var active = b.getAttribute('data-settings-group') === key;
      b.classList.toggle('active', active);
      b.setAttribute('aria-pressed', String(active));
    });
    var def = NEXT_SETTINGS_GROUPS[key];
    var title = document.getElementById('nextSettingsTitle');
    var desc = document.getElementById('nextSettingsDesc');
    if(title) title.textContent = def[0];
    if(desc) desc.textContent = def[1];
    try { localStorage.setItem('wb-next-settings-group', key); } catch(e){}
    if(!opts.noUrl){
      try {
        var url = new URL(window.location.href);
        url.searchParams.set('tab', 'settings');
        url.searchParams.set('group', key);
        url.hash = '';
        history.replaceState(null, '', url.toString());
      } catch(e){}
    }
    if(!opts.noScroll){
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  }

  window.nextCurrentTab = nextCurrentTab;
  window.nextSyncChrome = nextSyncChrome;
  window.nextGo = nextGo;
  window.nextOpenMore = nextOpenMore;
  window.nextOpenSidebar = nextOpenSidebar;
  window.nextSettingsGroup = nextSettingsGroup;

  /* 没有壳节点（测试沙箱只装页面脚本）时，下面的接线没有对象，直接返回。 */
  if(!document.querySelector('#nextShell')) return;

  /* 旧页签的 switchMainTab 是唯一入口：包一层，让新导航始终跟着真实页面走。 */
  if(typeof window.switchMainTab === 'function' && !window.__NEXT_SWITCH_WRAPPED__){
    window.__NEXT_SWITCH_WRAPPED__ = true;
    var originalSwitch = window.switchMainTab;
    window.switchMainTab = function(tab){
      var result = originalSwitch.apply(this, arguments);
      nextSyncChrome(nextCurrentTab() || tab);
      return result;
    };
  }
  if(typeof window.switchViewRealm === 'function' && !window.__NEXT_REALM_WRAPPED__){
    window.__NEXT_REALM_WRAPPED__ = true;
    var originalRealm = window.switchViewRealm;
    window.switchViewRealm = function(){
      var result = originalRealm.apply(this, arguments);
      nextSyncChrome(nextCurrentTab());
      return result;
    };
  }
  if(typeof window.applyHiddenPages === 'function' && !window.__NEXT_HIDDEN_WRAPPED__){
    window.__NEXT_HIDDEN_WRAPPED__ = true;
    var originalHiddenPages = window.applyHiddenPages;
    window.applyHiddenPages = function(){
      var result = originalHiddenPages.apply(this, arguments);
      nextApplyHiddenPages();
      return result;
    };
  }
  document.addEventListener('keydown', function(e){
    if(e.key === 'Escape'){
      nextOpenMore(false);
      nextOpenSidebar(false);
    }
  });

  document.addEventListener('DOMContentLoaded', function(){
    nextSyncChrome();
    /* 旧页头是按 h2 的中文原文找的；语言脚本和页面脚本同在这一帧启动，稍后再对齐一次。 */
    setTimeout(nextHideLegacyHeaders, 800);
  });
  nextSyncChrome();
})();
