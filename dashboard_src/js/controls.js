/* ── 自定义下拉：运行时渐进增强 ────────────────────────────────────
   把页面里所有原生 <select> 换成同尺寸的自绘下拉，展开层不再由浏览器
   绘制（原生 option 列表无法用 CSS 控制，深色模式下尤其突兀）。
   原生 select 元素保留：value / selectedIndex / change 事件 / 表单提交 /
   无障碍语义全部不变，只是视觉被隐藏。JS 未执行时页面照常可用。 */
(function(){
  'use strict';
  if (window.__csEnhanced) return;
  window.__csEnhanced = true;

  var openWrap = null;

  function labelOf(sel){
    var o = sel.options[sel.selectedIndex];
    return o ? (o.textContent || o.text || '') : '';
  }

  function closeWrap(wrap){
    if (!wrap) return;
    wrap.classList.remove('cs-open');
    var trg = wrap.querySelector('.cs-trigger');
    if (trg) trg.setAttribute('aria-expanded','false');
    if (openWrap === wrap) openWrap = null;
  }

  function closeAll(except){
    if (openWrap && openWrap !== except) closeWrap(openWrap);
  }

  function syncLabel(sel, wrap){
    var v = wrap.querySelector('.cs-value');
    if (!v) return;
    var txt = labelOf(sel);
    v.textContent = txt;
    v.classList.toggle('cs-placeholder', !txt);
    var opts = wrap.querySelectorAll('.cs-opt');
    for (var i = 0; i < opts.length; i++){
      opts[i].classList.toggle('cs-selected', i === sel.selectedIndex);
      opts[i].setAttribute('aria-selected', i === sel.selectedIndex ? 'true' : 'false');
    }
  }

  /* 选项一多（账号列表动辄几十条），逐项翻找比打字慢得多。超过 SEARCH_MIN 个
     选项时给面板加一个搜索框；单个控件也能显式开关：
     data-cs-search="on" 强制加（账号菜单哪怕只有两三个账号也照样可搜），
     data-cs-search="off" 强制不加。 */
  var SEARCH_MIN = 8;

  function wantsSearch(sel){
    var flag = sel.getAttribute('data-cs-search');
    if (flag === 'off' || flag === '0') return false;
    if (flag === 'on' || flag === '1') return true;
    return sel.options.length >= SEARCH_MIN;
  }

  /* 过滤只打隐藏标记，data-idx 始终指向真实的 sel.options 下标，所以选中逻辑
     不必区分有没有搜索。键盘导航只走可见行。 */
  function visibleRows(panel){
    var rows = panel.querySelectorAll('.cs-opt');
    var out = [];
    for (var i = 0; i < rows.length; i++){
      if (!rows[i].classList.contains('cs-hidden')) out.push(rows[i]);
    }
    return out;
  }

  function applyFilter(wrap, query){
    var panel = wrap.querySelector('.cs-panel');
    if (!panel) return;
    var q = String(query == null ? '' : query).trim().toLowerCase();
    var rows = panel.querySelectorAll('.cs-opt');
    var shown = 0;
    for (var i = 0; i < rows.length; i++){
      var label = String(rows[i].getAttribute('data-label') || '').toLowerCase();
      var hit = !q || label.indexOf(q) >= 0;
      rows[i].classList.toggle('cs-hidden', !hit);
      if (!hit) rows[i].classList.remove('cs-hover');
      if (hit) shown++;
    }
    var empty = panel.querySelector('.cs-filter-empty');
    if (rows.length && !shown){
      if (!empty){
        empty = document.createElement('div');
        empty.className = 'cs-empty cs-filter-empty';
        empty.textContent = '没有匹配项';
        panel.appendChild(empty);
      }
      empty.style.display = '';
    } else if (empty){
      empty.style.display = 'none';
    }
  }

  function buildSearch(sel, wrap, panel){
    var box = document.createElement('div');
    box.className = 'cs-search';
    var input = document.createElement('input');
    input.type = 'text';
    input.className = 'cs-search-input';
    input.setAttribute('placeholder', '搜索…');
    input.setAttribute('aria-label', '搜索选项');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    input.addEventListener('input', function(){ applyFilter(wrap, input.value); });
    input.addEventListener('keydown', function(e){
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp'){
        e.preventDefault();
        var rows = visibleRows(panel);
        if (!rows.length) return;
        var cur = -1;
        for (var i = 0; i < rows.length; i++){
          if (rows[i].classList.contains('cs-hover')){ cur = i; break; }
        }
        var next = e.key === 'ArrowDown'
          ? Math.min(rows.length - 1, cur + 1)
          : Math.max(0, cur < 0 ? rows.length - 1 : cur - 1);
        hoverRow(rows, next);
      } else if (e.key === 'Enter'){
        e.preventDefault();
        var list = visibleRows(panel);
        var target = null;
        for (var j = 0; j < list.length; j++){
          if (list[j].classList.contains('cs-hover')){ target = list[j]; break; }
        }
        target = target || list[0];
        if (target) pick(sel, wrap, parseInt(target.getAttribute('data-idx'), 10));
      } else if (e.key === 'Escape'){
        // 第一下 Esc 先清空输入，第二下才关面板。
        e.preventDefault();
        e.stopPropagation();
        if (input.value){ input.value = ''; applyFilter(wrap, ''); }
        else {
          closeWrap(wrap);
          var trg = wrap.querySelector('.cs-trigger');
          if (trg) trg.focus();
        }
      } else if (e.key === 'Tab'){
        closeWrap(wrap);
      }
    });
    box.appendChild(input);
    return box;
  }

  function buildPanel(sel, wrap){
    var panel = wrap.querySelector('.cs-panel');
    if (!panel){
      panel = document.createElement('div');
      panel.className = 'cs-panel';
      panel.setAttribute('role','listbox');
      wrap.appendChild(panel);
    }
    panel.textContent = '';
    if (wantsSearch(sel)) panel.appendChild(buildSearch(sel, wrap, panel));
    var n = sel.options.length;
    for (var i = 0; i < n; i++){
      var o = sel.options[i];
      var row = document.createElement('div');
      row.className = 'cs-opt' + (o.disabled ? ' cs-disabled' : '');
      row.setAttribute('role','option');
      row.setAttribute('data-idx', i);
      row.setAttribute('data-label', o.textContent || o.text || '');
      if (o.disabled) row.setAttribute('aria-disabled','true');
      var tick = document.createElement('span');
      tick.className = 'cs-tick';
      tick.textContent = '\u2713';
      var lab = document.createElement('span');
      lab.textContent = o.textContent || o.text || '';
      row.appendChild(tick);
      row.appendChild(lab);
      panel.appendChild(row);
    }
    if (!n){
      var em = document.createElement('div');
      em.className = 'cs-empty';
      em.textContent = '\u2014';
      panel.appendChild(em);
    }
    applyFilter(wrap, '');
    syncLabel(sel, wrap);
  }

  function positionPanel(wrap){
    var r = wrap.getBoundingClientRect();
    var below = window.innerHeight - r.bottom;
    var need = Math.min(320, window.innerHeight * 0.52);
    var up = below < need && r.top > below;
    wrap.classList.toggle('cs-drop-up', up);
    var panel = wrap.querySelector('.cs-panel');
    if (panel){
      var avail = up ? (r.top - 12) : (below - 12);
      var maxH = Math.max(100, Math.floor(Math.min(320, avail)));
      panel.style.maxHeight = maxH + 'px';
    }
  }

  /* 面板用 position:fixed（见 CSS 的 .cs-panel）脱离祖先的 overflow 裁剪：
     账号卡所在 section 在 win-capped 下有 overflow-y:auto，原来 absolute
     的下拉一向上展开就被裁掉首项（手机端截图：第一行只剩半截）。fixed 的
     坐标基于视口，所以每次打开/滚动/缩放都要把触发器位置写进内联样式。 */
  function placePanel(wrap){
    var panel = wrap.querySelector('.cs-panel');
    if (!panel) return;
    var r = wrap.getBoundingClientRect();
    var up = wrap.classList.contains('cs-drop-up');
    /* 宽度：至少与触发器等宽，长选项（账号名/节点名）允许面板自己长到内容宽，
       上限由 CSS 的 max-width（320px / 视口宽-24px）兜住。 */
    panel.style.width = 'auto';
    panel.style.minWidth = Math.round(r.width) + 'px';
    var pw = panel.getBoundingClientRect().width || r.width;
    var left = Math.min(Math.round(r.left), window.innerWidth - Math.round(pw) - 12);
    panel.style.left = Math.max(12, left) + 'px';
    if (up){
      panel.style.top = 'auto';
      panel.style.bottom = Math.round(window.innerHeight - r.top + 4) + 'px';
    } else {
      panel.style.bottom = 'auto';
      panel.style.top = Math.round(r.bottom + 4) + 'px';
    }
  }

  function openWrap_(wrap){
    closeAll(wrap);
    // 每次打开都从空查询开始：上一次的过滤条件留着，下次点开就是一份空列表。
    var input = wrap.querySelector('.cs-search-input');
    if (input){ input.value = ''; applyFilter(wrap, ''); }
    positionPanel(wrap);
    placePanel(wrap);
    wrap.classList.add('cs-open');
    openWrap = wrap;
    var trg = wrap.querySelector('.cs-trigger');
    if (trg) trg.setAttribute('aria-expanded','true');
    var sel = wrap.querySelector('select');
    var panel = wrap.querySelector('.cs-panel');
    if (panel && sel){
      // 面板首个子节点现在是搜索框，不能再按 children[selectedIndex] 取行。
      var rows = panel.querySelectorAll('.cs-opt');
      var cur = rows[sel.selectedIndex];
      if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
    }
    if (input) setTimeout(function(){ try { input.focus(); } catch(e){} }, 0);
  }

  function pick(sel, wrap, idx){
    var o = sel.options[idx];
    if (!o || o.disabled) return;
    if (sel.selectedIndex !== idx){
      sel.selectedIndex = idx;
      sel.dispatchEvent(new Event('change', { bubbles: true }));
    }
    syncLabel(sel, wrap);
    closeWrap(wrap);
    var trg = wrap.querySelector('.cs-trigger');
    if (trg) trg.focus();
  }

  function hoverRow(rows, idx){
    for (var i = 0; i < rows.length; i++){
      rows[i].classList.toggle('cs-hover', i === idx);
    }
    if (rows[idx] && rows[idx].scrollIntoView) rows[idx].scrollIntoView({ block: 'nearest' });
  }

  function enhance(sel){
    if (!sel || sel.dataset.csDone === '1' || sel.dataset.nativeSelect !== undefined) return;
    if (sel.closest('.cs-wrap')) return;
    sel.dataset.csDone = '1';

    var wrap = document.createElement('span');
    wrap.className = 'cs-wrap';
    /* 只认控件自己的显式 width:100%：computed display 不可信——flex 容器的
       子项、以及还藏在 display:none 页签里的 select，计算值都会被规范化成
       block，曾经因此把工具栏里并排的下拉全部误判成「独占一行」顶成竖排
       （账号页筛选条、任务页、设置页、历史弹窗、积分包排序都中招）。 */
    if (sel.style.width === '100%'){
      wrap.classList.add('cs-block');
    }
    /* 原生控件上的 max-width（.slot-select 的 140px 等）要跟着搬：增强后
       可见的是触发器而不是 select，不搬的话「全部账号」里一条长昵称就能把
       工具栏撑歪——上限本来就是给控件定的，不该因为增强而消失。 */
    var mw = window.getComputedStyle(sel).maxWidth;
    if (mw && mw !== 'none' && mw !== '0px') wrap.style.maxWidth = mw;
    if (sel.id) wrap.setAttribute('data-for', sel.id);
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    sel.classList.add('cs-native');
    sel.setAttribute('tabindex','-1');

    var trg = document.createElement('button');
    trg.type = 'button';
    trg.className = 'cs-trigger';
    trg.setAttribute('aria-haspopup','listbox');
    trg.setAttribute('aria-expanded','false');
    var val = document.createElement('span');
    val.className = 'cs-value';
    var arrow = document.createElement('span');
    arrow.className = 'cs-arrow';
    trg.appendChild(val);
    trg.appendChild(arrow);
    wrap.insertBefore(trg, sel);

    buildPanel(sel, wrap);

    trg.addEventListener('click', function(e){
      e.preventDefault();
      e.stopPropagation();
      if (wrap.classList.contains('cs-open')) closeWrap(wrap);
      else openWrap_(wrap);
    });

    trg.addEventListener('keydown', function(e){
      var panel = wrap.querySelector('.cs-panel');
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp'){
        e.preventDefault();
        if (!wrap.classList.contains('cs-open')) openWrap_(wrap);
        // 只走可见行：搜索过滤过的面板里，隐藏项不该被方向键选中。
        var rows = visibleRows(panel);
        var cur = -1;
        for (var i = 0; i < rows.length; i++) if (rows[i].classList.contains('cs-hover')) { cur = i; break; }
        var next = e.key === 'ArrowDown'
          ? Math.min(rows.length - 1, cur + 1)
          : Math.max(0, cur < 0 ? rows.length - 1 : cur - 1);
        hoverRow(rows, next);
      } else if (e.key === 'Enter' || e.key === ' '){
        e.preventDefault();
        if (!wrap.classList.contains('cs-open')) { openWrap_(wrap); return; }
        var rows2 = visibleRows(panel);
        for (var j = 0; j < rows2.length; j++){
          if (rows2[j].classList.contains('cs-hover')){
            // 可见行下标与 options 下标不一定相同（过滤过的面板），统一读 data-idx。
            pick(sel, wrap, parseInt(rows2[j].getAttribute('data-idx'), 10));
            return;
          }
        }
      } else if (e.key === 'Escape'){
        closeWrap(wrap);
      } else if (e.key === 'Tab'){
        closeWrap(wrap);
      }
    });

    wrap.addEventListener('click', function(e){
      var row = e.target.closest ? e.target.closest('.cs-opt') : null;
      if (row && !row.classList.contains('cs-disabled')){
        pick(sel, wrap, parseInt(row.getAttribute('data-idx'), 10));
      }
    });

    wrap.addEventListener('mousemove', function(e){
      var row = e.target.closest ? e.target.closest('.cs-opt') : null;
      if (!row) return;
      var panel = wrap.querySelector('.cs-panel');
      var rows = panel.querySelectorAll('.cs-opt');
      for (var i = 0; i < rows.length; i++) rows[i].classList.toggle('cs-hover', rows[i] === row);
    });

    /* 外部数据改了 options（例如账号列表刷新）时重建面板 */
    if (typeof MutationObserver !== 'undefined'){
      new MutationObserver(function(){
        buildPanel(sel, wrap);
      }).observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled','selected'] });
    }
    /* 程序直接改 value 时同步显示 */
    var desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    if (desc && desc.set && !sel.__csPatched){
      sel.__csPatched = true;
      try {
        Object.defineProperty(sel, 'value', {
          configurable: true,
          get: function(){ return desc.get.call(sel); },
          set: function(v){ desc.set.call(sel, v); syncLabel(sel, wrap); }
        });
      } catch (err) { /* 老浏览器忽略 */ }
    }

    sel.addEventListener('change', function(){ syncLabel(sel, wrap); });
  }

  function scan(root){
    var list = (root || document).querySelectorAll('select');
    for (var i = 0; i < list.length; i++) enhance(list[i]);
  }

  document.addEventListener('click', function(e){
    if (openWrap && !openWrap.contains(e.target)) closeWrap(openWrap);
  }, true);

  document.addEventListener('keydown', function(e){
    if (e.key === 'Escape' && openWrap) closeWrap(openWrap);
  });

  window.addEventListener('resize', function(){ if (openWrap) { positionPanel(openWrap); placePanel(openWrap); } });
  /* 滚动时只重算方向，不关闭：scrollIntoView / 容器滚动都会派发 scroll，
     直接关闭会让"点开就消失"。面板用 fixed 定位，滚动后必须重写坐标才跟得上。 */
  window.addEventListener('scroll', function(){
    if (openWrap) { positionPanel(openWrap); placePanel(openWrap); }
  }, true);

  function boot(){
    scan(document);
    if (typeof MutationObserver !== 'undefined'){
      new MutationObserver(function(muts){
        for (var i = 0; i < muts.length; i++){
          var added = muts[i].addedNodes;
          for (var j = 0; j < added.length; j++){
            var n = added[j];
            if (n.nodeType !== 1) continue;
            if (n.tagName === 'SELECT') enhance(n);
            else if (n.querySelectorAll) scan(n);
          }
        }
      }).observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
