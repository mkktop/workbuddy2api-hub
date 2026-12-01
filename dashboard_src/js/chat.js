/* 对话页：会话侧栏、流式回复、思维链折叠与附件。
 *
 * 交互参考 deepseek-ai/chat-demo（MIT）：左侧会话列表、流式输出、思考过程折叠。
 * 这里用面板自己的原生 JS 重写，请求走网关的 /v1/chat/completions，和面板共用
 * 登录态（X-Panel-Token）、渠道清单与主题令牌，不引入 React / 构建链。
 *
 * 纯函数挂在 window.WB_CHAT 上供测试直接调用；DOM 初始化只在页面存在时执行，
 * 由 switchMainTab 在切到「对话」页时调用 loadChatPage() 懒加载。
 */
(function(){
  'use strict';

  var DB_NAME = 'wb-chat';
  var DB_VERSION = 1;
  var DB_STORE = 'conversations';
  var LS_FALLBACK = 'wb-chat-fallback-v1';
  var LS_MODEL = 'wb-chat-model';
  var LS_CURRENT = 'wb-chat-current';
  var MAX_CONVERSATIONS = 60;
  var MAX_MESSAGES = 200;
  var MAX_IMAGES = 6;
  var MAX_IMAGE_DIM = 1600;
  var MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
  var MAX_TOTAL_IMAGE_BYTES = 6 * 1024 * 1024;
  var MAX_IMAGE_SOURCE_BYTES = 20 * 1024 * 1024;
  var MAX_TEXT_FILE_BYTES = 256 * 1024;
  var TEXT_EXT = {
    txt: 1, md: 1, markdown: 1, json: 1, csv: 1, log: 1, xml: 1,
    html: 1, htm: 1, yaml: 1, yml: 1, js: 1, mjs: 1, ts: 1, tsx: 1,
    py: 1, css: 1, sh: 1, sql: 1
  };

  /* ==================================================================
     纯函数：转义、Markdown、SSE、请求消息、存储裁剪
     ================================================================== */

  function escapeHtml(value){
    return String(value == null ? '' : value).replace(/[&<>"']/g, function(ch){
      return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[ch];
    });
  }

  function renderInline(raw){
    var stashed = [];
    function stash(html){
      stashed.push(html);
      return '\u0000' + (stashed.length - 1) + '\u0000';
    }
    var text = String(raw == null ? '' : raw);
    // 行内代码先摘出来，避免里面的 * / _ / 链接语法被继续解析。
    text = text.replace(/`([^`\n]+)`/g, function(_all, code){
      return stash('<code>' + escapeHtml(code) + '</code>');
    });
    text = text.replace(/\[([^\]]+)\]\(([^()\s]+)\)/g, function(all, label, url){
      if(!/^(https?:\/\/|mailto:)/i.test(url)) return all;
      return stash('<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">'
        + escapeHtml(label) + '</a>');
    });
    text = escapeHtml(text);
    text = text.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    text = text.replace(/~~([^~\n]+)~~/g, '<del>$1</del>');
    text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    return text.replace(/\u0000(\d+)\u0000/g, function(_all, index){
      return stashed[Number(index)] || '';
    });
  }

  function splitTableRow(line){
    var text = String(line || '').trim();
    if(text.charAt(0) === '|') text = text.slice(1);
    if(text.charAt(text.length - 1) === '|') text = text.slice(0, -1);
    return text.split('|').map(function(cell){ return cell.trim(); });
  }

  function renderMarkdown(text){
    var lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
    var out = [];
    var paragraph = [];
    var listTag = '';

    function flushParagraph(){
      if(!paragraph.length) return;
      out.push('<p>' + paragraph.map(renderInline).join('<br>') + '</p>');
      paragraph = [];
    }
    function closeList(){
      if(!listTag) return;
      out.push('</' + listTag + '>');
      listTag = '';
    }
    function closeBlocks(){
      flushParagraph();
      closeList();
    }

    var i = 0;
    while(i < lines.length){
      var line = lines[i];

      var fence = line.match(/^\s*```\s*([\w.+-]*)\s*$/);
      if(fence){
        closeBlocks();
        var lang = fence[1] || '';
        var code = [];
        i += 1;
        while(i < lines.length && !/^\s*```\s*$/.test(lines[i])){
          code.push(lines[i]);
          i += 1;
        }
        if(i < lines.length) i += 1;
        out.push('<div class="chat-code"><div class="chat-code-head">'
          + escapeHtml(lang || 'text') + '</div><pre><code>'
          + escapeHtml(code.join('\n')) + '</code></pre></div>');
        continue;
      }

      if(!line.trim()){
        closeBlocks();
        i += 1;
        continue;
      }

      var heading = line.match(/^(#{1,6})\s+(.*)$/);
      if(heading){
        closeBlocks();
        var level = Math.min(6, heading[1].length + 2);
        out.push('<h' + level + '>' + renderInline(heading[2]) + '</h' + level + '>');
        i += 1;
        continue;
      }

      if(/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)){
        closeBlocks();
        out.push('<hr>');
        i += 1;
        continue;
      }

      if(/^\s*>/.test(line)){
        closeBlocks();
        var quote = [];
        while(i < lines.length && /^\s*>/.test(lines[i])){
          quote.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        out.push('<blockquote>' + quote.map(renderInline).join('<br>') + '</blockquote>');
        continue;
      }

      var bullet = line.match(/^\s*([-*+])\s+(.*)$/);
      var ordered = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
      if(bullet || ordered){
        flushParagraph();
        var tag = bullet ? 'ul' : 'ol';
        if(listTag !== tag){
          closeList();
          out.push('<' + tag + '>');
          listTag = tag;
        }
        out.push('<li>' + renderInline(bullet ? bullet[2] : ordered[2]) + '</li>');
        i += 1;
        continue;
      }

      if(line.indexOf('|') >= 0 && i + 1 < lines.length
          && lines[i + 1].indexOf('|') >= 0
          && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])){
        closeBlocks();
        var header = splitTableRow(line);
        i += 2;
        var rows = [];
        while(i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0){
          rows.push(splitTableRow(lines[i]));
          i += 1;
        }
        out.push('<div class="chat-table"><table><thead><tr>'
          + header.map(function(cell){ return '<th>' + renderInline(cell) + '</th>'; }).join('')
          + '</tr></thead><tbody>'
          + rows.map(function(row){
              return '<tr>' + row.map(function(cell){
                return '<td>' + renderInline(cell) + '</td>';
              }).join('') + '</tr>';
            }).join('')
          + '</tbody></table></div>');
        continue;
      }

      closeList();
      paragraph.push(line);
      i += 1;
    }
    closeBlocks();
    return out.join('');
  }

  function parseSSE(buffer){
    var text = String(buffer == null ? '' : buffer).replace(/\r\n/g, '\n');
    var frames = [];
    var cut = text.indexOf('\n\n');
    while(cut >= 0){
      var raw = text.slice(0, cut);
      text = text.slice(cut + 2);
      var data = [];
      var event = '';
      raw.split('\n').forEach(function(line){
        if(!line || line.charAt(0) === ':') return;
        var colon = line.indexOf(':');
        var name = colon < 0 ? line : line.slice(0, colon);
        var value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
        if(name === 'data') data.push(value);
        else if(name === 'event') event = value;
      });
      if(data.length) frames.push({event: event, data: data.join('\n')});
      cut = text.indexOf('\n\n');
    }
    return {frames: frames, rest: text};
  }

  function filterChatModels(data){
    var seen = {};
    var out = [];
    (Array.isArray(data) ? data : []).forEach(function(entry){
      if(!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !entry.id) return;
      if(!entry.route_id) return;
      var ops = entry.gateway_operations;
      if(Array.isArray(ops) && ops.indexOf('chat') < 0) return;
      if(seen[entry.id]) return;
      seen[entry.id] = 1;
      out.push(entry);
    });
    return out;
  }

  function titleFromText(text){
    var clean = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    var chars = Array.from(clean);
    if(!chars.length) return '';
    return chars.length > 24 ? chars.slice(0, 24).join('') + '…' : chars.join('');
  }

  function trimConversation(conv){
    if(!conv || typeof conv !== 'object') return conv;
    if(!Array.isArray(conv.messages)) conv.messages = [];
    if(conv.messages.length > MAX_MESSAGES){
      conv.messages = conv.messages.slice(conv.messages.length - MAX_MESSAGES);
    }
    while(conv.messages.length && (!conv.messages[0]
        || conv.messages[0].role !== 'user')){
      conv.messages.shift();
    }
    return conv;
  }

  function buildRequestMessages(messages){
    var list = Array.isArray(messages) ? messages : [];
    var lastUser = -1;
    list.forEach(function(msg, index){
      if(msg && msg.role === 'user' && !msg.error) lastUser = index;
    });
    var out = [];
    list.forEach(function(msg, index){
      if(!msg || (msg.role !== 'user' && msg.role !== 'assistant') || msg.error) return;
      if(msg.role === 'assistant'){
        if(msg.text) out.push({role: 'assistant', content: String(msg.text)});
        return;
      }
      var text = String(msg.text || '');
      var attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
      attachments.forEach(function(attachment){
        if(!attachment || attachment.kind !== 'text') return;
        text += '\n\n[附件：' + (attachment.name || 'file') + ']\n```\n'
          + String(attachment.text || '') + '\n```';
      });
      var images = attachments.filter(function(attachment){
        return attachment && attachment.kind === 'image' && attachment.dataUrl;
      });
      if(images.length && index === lastUser){
        var parts = [];
        if(text) parts.push({type: 'text', text: text});
        images.forEach(function(image){
          parts.push({type: 'image_url', image_url: {url: image.dataUrl}});
        });
        out.push({role: 'user', content: parts});
        return;
      }
      if(images.length){
        text += images.map(function(image){
          return '\n[图片：' + (image.name || 'image') + ']';
        }).join('');
      }
      out.push({role: 'user', content: text});
    });
    return out;
  }

  function stripMarkdown(text){
    return String(text == null ? '' : text)
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/^\s*>\s?/gm, '')
      .replace(/^\s*([-*+]|\d+[.)])\s+/gm, '')
      .replace(/[*_~]{1,3}/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function attachmentKind(file){
    if(!file) return '';
    var type = String(file.type || '').toLowerCase();
    if(type.indexOf('image/') === 0) return 'image';
    var name = String(file.name || '').toLowerCase();
    var ext = name.indexOf('.') >= 0 ? name.split('.').pop() : '';
    return TEXT_EXT[ext] ? 'text' : '';
  }

  function formatBytes(bytes){
    var value = Number(bytes) || 0;
    if(value < 1024) return value + ' B';
    if(value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB';
    return (value / 1024 / 1024).toFixed(1) + ' MB';
  }

  function newId(prefix){
    return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
  }

  window.WB_CHAT = {
    renderMarkdown: renderMarkdown,
    parseSSE: parseSSE,
    buildRequestMessages: buildRequestMessages,
    filterChatModels: filterChatModels,
    modelOptionLabel: modelOptionLabel,
    titleFromText: titleFromText,
    trimConversation: trimConversation,
    stripMarkdown: stripMarkdown,
    attachmentKind: attachmentKind,
    formatBytes: formatBytes,
    escapeHtml: escapeHtml
  };

  /* 页面不存在（测试沙箱只装页面脚本）时不碰 DOM。 */
  if(!document.getElementById('pageChat')) return;

  /* ==================================================================
     页面状态
     ================================================================== */

  var state = {
    booted: false,
    store: null,
    conversations: [],
    currentId: '',
    models: [],
    model: '',
    modelsAt: 0,
    pending: [],
    stream: null,
    streamEls: null,
    renderTimer: 0,
    lastSaveAt: 0,
    renamingId: '',
    speakingId: '',
    recognition: null,
    listening: false
  };

  function byId(id){ return document.getElementById(id); }

  function readLocal(key){
    try{ return localStorage.getItem(key) || ''; }catch(e){ return ''; }
  }
  function writeLocal(key, value){
    try{
      if(value) localStorage.setItem(key, String(value));
      else localStorage.removeItem(key);
    }catch(e){}
  }

  /* ==================================================================
     存储：IndexedDB 优先；不可用时退回 localStorage（图片不持久化）
     ================================================================== */

  function openDatabase(){
    return new Promise(function(resolve, reject){
      if(typeof indexedDB === 'undefined'){ reject(new Error('indexeddb-unavailable')); return; }
      var request;
      try{ request = indexedDB.open(DB_NAME, DB_VERSION); }
      catch(err){ reject(err); return; }
      request.onupgradeneeded = function(){
        var db = request.result;
        if(!db.objectStoreNames.contains(DB_STORE)){
          db.createObjectStore(DB_STORE, {keyPath: 'id'});
        }
      };
      request.onsuccess = function(){ resolve(request.result); };
      request.onerror = function(){ reject(request.error || new Error('indexeddb-open-failed')); };
    });
  }

  function indexedStore(db){
    function objectStore(mode){
      return db.transaction(DB_STORE, mode).objectStore(DB_STORE);
    }
    return {
      list: function(){
        return new Promise(function(resolve, reject){
          var request = objectStore('readonly').getAll();
          request.onsuccess = function(){ resolve(request.result || []); };
          request.onerror = function(){ reject(request.error); };
        });
      },
      put: function(conv){
        return new Promise(function(resolve, reject){
          var request = objectStore('readwrite').put(conv);
          request.onsuccess = function(){ resolve(); };
          request.onerror = function(){ reject(request.error); };
        });
      },
      remove: function(id){
        return new Promise(function(resolve, reject){
          var request = objectStore('readwrite').delete(id);
          request.onsuccess = function(){ resolve(); };
          request.onerror = function(){ reject(request.error); };
        });
      },
      clear: function(){
        return new Promise(function(resolve, reject){
          var request = objectStore('readwrite').clear();
          request.onsuccess = function(){ resolve(); };
          request.onerror = function(){ reject(request.error); };
        });
      }
    };
  }

  function slimForLocal(conv){
    var copy = JSON.parse(JSON.stringify(conv));
    (copy.messages || []).forEach(function(msg){
      msg.attachments = (msg.attachments || []).filter(function(attachment){
        return attachment && attachment.kind === 'text';
      });
    });
    return copy;
  }

  function localStore(){
    function read(){
      try{
        var raw = localStorage.getItem(LS_FALLBACK);
        var parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed : [];
      }catch(e){ return []; }
    }
    function write(list){
      try{ localStorage.setItem(LS_FALLBACK, JSON.stringify(list)); }catch(e){}
    }
    return {
      list: function(){ return Promise.resolve(read()); },
      put: function(conv){
        var list = read().filter(function(item){ return item && item.id !== conv.id; });
        list.push(slimForLocal(conv));
        write(list.slice(-MAX_CONVERSATIONS));
        return Promise.resolve();
      },
      remove: function(id){
        write(read().filter(function(item){ return item && item.id !== id; }));
        return Promise.resolve();
      },
      clear: function(){ write([]); return Promise.resolve(); }
    };
  }

  function initStore(){
    return openDatabase().then(function(db){
      state.store = indexedStore(db);
    }).catch(function(){
      state.store = localStore();
    });
  }

  /* ==================================================================
     会话数据
     ================================================================== */

  function normalizeAttachment(raw){
    if(!raw || typeof raw !== 'object') return null;
    if(raw.kind === 'image' && typeof raw.dataUrl === 'string'
        && /^data:image\//.test(raw.dataUrl)){
      return {
        kind: 'image',
        name: String(raw.name || 'image'),
        mime: String(raw.mime || 'image/jpeg'),
        dataUrl: raw.dataUrl
      };
    }
    if(raw.kind === 'text' && typeof raw.text === 'string'){
      return {
        kind: 'text',
        name: String(raw.name || 'file'),
        text: raw.text,
        size: Number(raw.size) || raw.text.length
      };
    }
    return null;
  }

  function normalizeMessage(raw){
    if(!raw || (raw.role !== 'user' && raw.role !== 'assistant')) return null;
    var msg = {
      id: String(raw.id || newId('m_')),
      role: raw.role,
      text: String(raw.text || ''),
      reasoning: String(raw.reasoning || ''),
      at: Number(raw.at) || Date.now(),
      attachments: []
    };
    if(raw.error) msg.error = true;
    if(raw.stopped) msg.stopped = true;
    if(raw.usage && typeof raw.usage === 'object') msg.usage = raw.usage;
    if(Array.isArray(raw.attachments)){
      msg.attachments = raw.attachments.map(normalizeAttachment).filter(Boolean);
    }
    return msg;
  }

  function normalizeConversation(raw){
    if(!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id) return null;
    var conv = {
      id: raw.id,
      title: String(raw.title || ''),
      model: String(raw.model || ''),
      createdAt: Number(raw.createdAt) || Date.now(),
      updatedAt: Number(raw.updatedAt) || Date.now(),
      messages: []
    };
    if(Array.isArray(raw.messages)){
      conv.messages = raw.messages.map(normalizeMessage).filter(Boolean);
    }
    return trimConversation(conv);
  }

  function currentConversation(){
    for(var i = 0; i < state.conversations.length; i++){
      if(state.conversations[i].id === state.currentId) return state.conversations[i];
    }
    return null;
  }

  function ensureConversation(){
    var conv = currentConversation();
    if(conv) return conv;
    conv = {
      id: newId('c_'),
      title: '',
      model: state.model || '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      messages: []
    };
    state.conversations.unshift(conv);
    state.currentId = conv.id;
    writeLocal(LS_CURRENT, conv.id);
    renderRail();
    return conv;
  }

  function persistConversation(conv){
    if(!conv || !state.store) return;
    trimConversation(conv);
    conv.updatedAt = Date.now();
    state.store.put(conv).catch(function(){});
  }

  function touchConversation(conv){
    state.conversations = [conv].concat(state.conversations.filter(function(item){
      return item.id !== conv.id;
    }));
    state.currentId = conv.id;
    writeLocal(LS_CURRENT, conv.id);
  }

  function loadConversations(){
    return state.store.list().then(function(list){
      var out = [];
      (list || []).forEach(function(raw){
        var conv = normalizeConversation(raw);
        if(conv) out.push(conv);
      });
      out.sort(function(a, b){ return b.updatedAt - a.updatedAt; });
      state.conversations = out.slice(0, MAX_CONVERSATIONS);
      var saved = readLocal(LS_CURRENT);
      var exists = state.conversations.some(function(conv){ return conv.id === saved; });
      state.currentId = exists ? saved : (state.conversations[0] ? state.conversations[0].id : '');
      var conv = currentConversation();
      if(conv && conv.model) state.model = conv.model;
      renderRail();
      renderConversation();
      syncModelSelect();
    }).catch(function(){
      state.conversations = [];
      renderRail();
      renderConversation();
    });
  }

  /* ==================================================================
     渲染：会话栏
     ================================================================== */

  function formatTime(timestamp){
    var date = new Date(Number(timestamp) || Date.now());
    function pad(value){ return value < 10 ? '0' + value : String(value); }
    return pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' '
      + pad(date.getHours()) + ':' + pad(date.getMinutes());
  }

  function renderRail(){
    var list = byId('chatConversationList');
    if(!list) return;
    list.replaceChildren();
    var conversations = state.conversations.slice().sort(function(a, b){
      return b.updatedAt - a.updatedAt;
    });
    if(!conversations.length){
      var empty = document.createElement('div');
      empty.className = 'chat-rail-empty';
      empty.textContent = '还没有对话';
      list.appendChild(empty);
      return;
    }
    conversations.forEach(function(conv){
      var row = document.createElement('div');
      row.className = 'chat-conv' + (conv.id === state.currentId ? ' active' : '');
      row.dataset.convRow = conv.id;

      if(state.renamingId === conv.id){
        var input = document.createElement('input');
        input.type = 'text';
        input.className = 'chat-conv-rename';
        input.maxLength = 80;
        input.value = conv.title || '';
        input.setAttribute('aria-label', '重命名对话');
        var settled = false;
        function commit(){
          if(settled) return;
          settled = true;
          commitRename(conv.id, input.value);
        }
        function cancel(){
          if(settled) return;
          settled = true;
          state.renamingId = '';
          renderRail();
        }
        input.addEventListener('keydown', function(event){
          if(event.key === 'Enter'){ event.preventDefault(); commit(); }
          else if(event.key === 'Escape'){ event.preventDefault(); cancel(); }
        });
        input.addEventListener('blur', commit);
        row.appendChild(input);
        list.appendChild(row);
        setTimeout(function(){ try{ input.focus(); input.select(); }catch(e){} }, 0);
        return;
      }

      var main = document.createElement('button');
      main.type = 'button';
      main.className = 'chat-conv-main';
      main.dataset.chatOpen = conv.id;
      var title = document.createElement('span');
      title.className = 'chat-conv-title';
      title.textContent = conv.title || '新对话';
      if(conv.title) title.setAttribute('data-no-i18n', '');
      var time = document.createElement('span');
      time.className = 'chat-conv-time';
      time.textContent = formatTime(conv.updatedAt);
      main.appendChild(title);
      main.appendChild(time);

      var actions = document.createElement('span');
      actions.className = 'chat-conv-actions';
      actions.appendChild(iconButton('chatRename', conv.id, '重命名', '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>'));
      actions.appendChild(iconButton('chatDelete', conv.id, '删除', '<path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/>'));

      row.appendChild(main);
      row.appendChild(actions);
      list.appendChild(row);
    });
  }

  function iconButton(action, convId, label, path){
    var button = document.createElement('button');
    button.type = 'button';
    button.dataset[action] = convId;
    button.title = label;
    button.setAttribute('aria-label', label);
    button.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">'
      + path + '</svg>';
    return button;
  }

  function commitRename(convId, value){
    var conv = state.conversations.find(function(item){ return item.id === convId; });
    state.renamingId = '';
    if(conv){
      conv.title = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      persistConversation(conv);
    }
    renderRail();
  }

  /* ==================================================================
     渲染：消息
     ================================================================== */

  function setStatus(text, kind){
    var status = byId('chatStatus');
    if(!status) return;
    status.textContent = text || '';
    status.className = 'chat-status'
      + (kind === 'busy' ? ' is-busy' : '') + (kind === 'bad' ? ' is-bad' : '');
  }

  function attachmentList(attachments){
    var wrap = document.createElement('div');
    wrap.className = 'chat-attach-grid';
    (attachments || []).forEach(function(attachment){
      if(!attachment) return;
      if(attachment.kind === 'image' && attachment.dataUrl){
        var img = document.createElement('img');
        img.className = 'chat-attach-thumb';
        img.src = attachment.dataUrl;
        img.alt = attachment.name || '';
        img.loading = 'lazy';
        wrap.appendChild(img);
      }else{
        var chip = document.createElement('span');
        chip.className = 'chat-attach-file';
        var name = document.createElement('b');
        name.setAttribute('data-no-i18n', '');
        name.textContent = attachment.name || 'file';
        chip.appendChild(name);
        if(attachment.kind === 'text' && attachment.size){
          var size = document.createElement('span');
          size.textContent = formatBytes(attachment.size);
          chip.appendChild(size);
        }
        wrap.appendChild(chip);
      }
    });
    return wrap;
  }

  function makeAction(label, action, messageId){
    var button = document.createElement('button');
    button.type = 'button';
    button.textContent = label;
    button.dataset.chatAct = action;
    button.dataset.chatMsg = messageId;
    return button;
  }

  function lastAssistantId(conv){
    if(!conv) return '';
    for(var i = conv.messages.length - 1; i >= 0; i--){
      if(conv.messages[i].role === 'assistant') return conv.messages[i].id;
    }
    return '';
  }

  function renderMessage(conv, msg){
    var article = document.createElement('article');
    article.className = 'chat-msg chat-msg-' + msg.role;
    article.dataset.messageId = msg.id;
    if(msg.pending) article.classList.add('chat-pending');
    if(msg.error) article.classList.add('chat-msg-error');
    if(msg.stopped) article.classList.add('chat-msg-stopped');

    var head = document.createElement('div');
    head.className = 'chat-msg-head';
    var who = document.createElement('span');
    who.textContent = msg.role === 'user' ? '用户' : '助手';
    var when = document.createElement('span');
    when.textContent = formatTime(msg.at);
    head.appendChild(who);
    head.appendChild(when);

    var bubble = document.createElement('div');
    bubble.className = 'chat-bubble';

    if(msg.role === 'user'){
      if(msg.attachments && msg.attachments.length) bubble.appendChild(attachmentList(msg.attachments));
      if(msg.text){
        var userText = document.createElement('div');
        userText.className = 'chat-user-text';
        userText.setAttribute('data-no-i18n', '');
        userText.textContent = msg.text;
        bubble.appendChild(userText);
      }
      article.appendChild(head);
      article.appendChild(bubble);
      var userActions = document.createElement('div');
      userActions.className = 'chat-msg-actions';
      var copy = makeAction('复制', 'copy', msg.id);
      if(!msg.text) copy.disabled = true;
      userActions.appendChild(copy);
      article.appendChild(userActions);
      return article;
    }

    var refs = {article: article, bubble: bubble, think: null, thinkBody: null, thinkSummary: null, md: null};
    if(msg.reasoning){
      attachThinking(refs, msg);
    }
    var md = document.createElement('div');
    md.className = 'chat-md';
    md.setAttribute('data-no-i18n', '');
    if(msg.error) md.textContent = msg.text || '发送失败';
    else md.innerHTML = renderMarkdown(msg.text || '');
    refs.md = md;
    bubble.appendChild(md);

    article.appendChild(head);
    article.appendChild(bubble);

    var actions = document.createElement('div');
    actions.className = 'chat-msg-actions';
    var copyButton = makeAction('复制', 'copy', msg.id);
    if(!msg.text) copyButton.disabled = true;
    actions.appendChild(copyButton);
    if(msg.text && canSpeak()){
      actions.appendChild(makeAction(state.speakingId === msg.id ? '停止朗读' : '朗读', 'speak', msg.id));
    }
    if(msg.error){
      actions.appendChild(makeAction('重试', 'retry', msg.id));
    }else if(lastAssistantId(conv) === msg.id && !state.stream && !msg.pending){
      actions.appendChild(makeAction('重新生成', 'regenerate', msg.id));
    }
    if(msg.stopped){
      var stopped = document.createElement('span');
      stopped.className = 'chat-msg-note';
      stopped.textContent = '已停止生成';
      actions.appendChild(stopped);
    }
    article.appendChild(actions);

    if(msg.pending) state.streamEls = refs;
    return article;
  }

  function attachThinking(refs, msg){
    var details = document.createElement('details');
    details.className = 'chat-think';
    if(!msg.text) details.open = true;
    var summary = document.createElement('summary');
    summary.textContent = (!msg.pending || msg.text) ? '思考过程' : '正在思考…';
    var body = document.createElement('div');
    body.className = 'chat-think-body';
    body.setAttribute('data-no-i18n', '');
    body.textContent = msg.reasoning || '';
    details.appendChild(summary);
    details.appendChild(body);
    if(refs.md) refs.bubble.insertBefore(details, refs.md);
    else refs.bubble.appendChild(details);
    refs.think = details;
    refs.thinkBody = body;
    refs.thinkSummary = summary;
    refs.autoCollapsed = false;
  }

  function renderConversation(options){
    var opts = options || {};
    var conv = currentConversation();
    var empty = byId('chatEmpty');
    var list = byId('chatMessages');
    if(!empty || !list) return;
    var thread = byId('chatThread');
    var wasNear = thread ? isNearBottom() : true;
    list.replaceChildren();
    state.streamEls = null;
    var hasMessages = !!(conv && conv.messages.length);
    empty.hidden = hasMessages;
    var page = byId('pageChat');
    if(page) page.classList.toggle('chat-is-empty', !hasMessages);
    if(conv){
      conv.messages.forEach(function(msg){
        list.appendChild(renderMessage(conv, msg));
      });
    }
    if(opts.scroll !== false && (wasNear || opts.forceScroll)){
      scrollToBottom();
      setTimeout(scrollToBottom, 30);
    }
    updateJump();
    updateComposer();
  }

  function updateStreamView(msg){
    var refs = state.streamEls;
    if(!refs || !refs.md) return;
    if(!msg.reasoning && refs.think){
      refs.think.hidden = true;
    }
    if(msg.reasoning){
      if(!refs.think) attachThinking(refs, msg);
      refs.think.hidden = false;
      refs.thinkBody.textContent = msg.reasoning;
      refs.thinkSummary.textContent = (!msg.pending || msg.text) ? '思考过程' : '正在思考…';
      if(msg.text && !refs.autoCollapsed && refs.think.open){
        refs.think.open = false;
        refs.autoCollapsed = true;
      }
    }
    refs.md.innerHTML = msg.error ? escapeHtml(msg.text || '') : renderMarkdown(msg.text || '');
    refs.article.classList.toggle('chat-pending', !!msg.pending && !msg.error);
    if(isNearBottom()) scrollToBottom();
    updateJump();
  }

  function scheduleStreamView(){
    if(state.renderTimer) return;
    state.renderTimer = setTimeout(function(){
      state.renderTimer = 0;
      var stream = state.stream;
      if(stream) updateStreamView(stream.msg);
    }, 40);
  }

  function isNearBottom(){
    var thread = byId('chatThread');
    if(!thread) return true;
    return thread.scrollHeight - thread.scrollTop - thread.clientHeight < 90;
  }

  function scrollToBottom(){
    var thread = byId('chatThread');
    if(!thread) return;
    thread.scrollTop = thread.scrollHeight;
    updateJump();
  }

  function updateJump(){
    var jump = byId('chatJumpLatest');
    if(!jump) return;
    jump.hidden = isNearBottom();
  }

  /* ==================================================================
     模型清单
     ================================================================== */

  function channelLabel(route){
    try{
      if(typeof CHANNEL_BY_ROUTE !== 'undefined' && CHANNEL_BY_ROUTE.get(route)){
        var channel = CHANNEL_BY_ROUTE.get(route);
        return channel.label || channel.short_label || route;
      }
    }catch(e){}
    return route;
  }

  /* 选项里直接带上渠道前缀：下拉框收起时也看得出模型属于哪个渠道。 */
  function modelOptionLabel(entry){
    if(!entry || typeof entry !== 'object') return '';
    var name = entry.name || entry.upstream_model || entry.id || '';
    var route = entry.route_id || '';
    return route ? route + ' · ' + name : String(name);
  }

  function translateUi(text){
    try{
      var lang = WB_I18N.current();
      if(lang === 'en') return WB_I18N.translate(text);
      if(lang === 'zh-Hant') return WB_I18N.translateHant(text);
    }catch(e){}
    return text;
  }

  function syncChatLocale(){
    var input = byId('chatInput');
    var lang = 'zh';
    try{ lang = WB_I18N.current(); }catch(e){}
    if(input){
      input.placeholder = lang === 'en' ? 'Type a message…'
        : (lang === 'zh-Hant' ? '請輸入訊息' : '请输入消息');
      input.setAttribute('aria-label', lang === 'en' ? 'Message'
        : (lang === 'zh-Hant' ? '訊息內容' : '消息内容'));
    }
    if(state.models && state.models.length) renderModelOptions();
  }

  function modelSupportsVision(entry){
    if(!entry) return false;
    if(entry.supports_vision === true || entry.supports_images === true
        || entry.vision === true || entry.multimodal === true) return true;
    return !!(entry.capabilities && entry.capabilities.vision);
  }

  function selectedModelEntry(){
    for(var i = 0; i < state.models.length; i++){
      if(state.models[i].id === state.model) return state.models[i];
    }
    return null;
  }

  function renderModelFailure(){
    var select = byId('chatModelSelect');
    if(!select) return;
    select.replaceChildren();
    var option = document.createElement('option');
    option.value = state.model || '';
    option.textContent = state.model || '模型清单读取失败';
    select.appendChild(option);
    select.disabled = !state.model;
    updateModelHints();
    updateComposer();
  }

  function renderModelOptions(){
    var select = byId('chatModelSelect');
    if(!select) return;
    select.replaceChildren();
    var models = state.models || [];
    if(!models.length){
      var option = document.createElement('option');
      option.value = '';
      option.textContent = '没有可用的对话模型';
      select.appendChild(option);
      select.disabled = true;
      updateModelHints();
      updateComposer();
      return;
    }
    var groups = {};
    var order = [];
    models.forEach(function(entry){
      var route = entry.route_id || 'other';
      if(!groups[route]){ groups[route] = []; order.push(route); }
      groups[route].push(entry);
    });
    var preferred = [];
    try{
      if(typeof CHANNEL_DEFINITIONS !== 'undefined'){
        CHANNEL_DEFINITIONS.forEach(function(channel){
          if(groups[channel.route_id]) preferred.push(channel.route_id);
        });
      }
    }catch(e){}
    order.forEach(function(route){
      if(preferred.indexOf(route) < 0) preferred.push(route);
    });
    preferred.forEach(function(route){
      var group = document.createElement('optgroup');
      group.label = translateUi(channelLabel(route));
      groups[route].sort(function(a, b){
        return String(a.name || a.upstream_model || a.id)
          .localeCompare(String(b.name || b.upstream_model || b.id));
      });
      groups[route].forEach(function(entry){
        var option = document.createElement('option');
        option.value = entry.id;
        option.textContent = modelOptionLabel(entry);
        option.title = entry.id + (entry.description ? '\n' + entry.description : '');
        group.appendChild(option);
      });
      select.appendChild(group);
    });
    var conv = currentConversation();
    var desired = state.model || (conv && conv.model) || '';
    if(!desired || !models.some(function(entry){ return entry.id === desired; })){
      desired = models[0].id;
    }
    state.model = desired;
    if(conv && conv.model !== desired){
      conv.model = desired;
      persistConversation(conv);
    }
    select.disabled = false;
    select.value = desired;
    writeLocal(LS_MODEL, desired);
    updateModelHints();
    updateComposer();
  }

  function syncModelSelect(){
    var select = byId('chatModelSelect');
    var conv = currentConversation();
    if(conv && conv.model) state.model = conv.model;
    if(select && state.model){
      var found = Array.prototype.some.call(select.options, function(option){
        return option.value === state.model;
      });
      if(found) select.value = state.model;
    }
    updateModelHints();
    updateComposer();
  }

  function loadChatModels(force){
    var button = byId('chatRefreshModels');
    if(button) button.disabled = true;
    setStatus('正在读取模型…', 'busy');
    var request = (typeof getJSON === 'function')
      ? getJSON('/v1/models')
      : fetch('/v1/models', {cache: 'no-store', headers: chatHeaders('')}).then(function(response){
          if(!response.ok) throw new Error('HTTP ' + response.status);
          return response.json();
        });
    request.then(function(payload){
      state.models = filterChatModels(payload && payload.data);
      state.modelsAt = Date.now();
      renderModelOptions();
      if(!state.models.length){
        setStatus('没有可用的对话模型', 'bad');
      }else{
        setStatus('');
      }
    }).catch(function(error){
      if(String(error && error.message) === 'unauthorized'){
        setStatus('');
        return;
      }
      renderModelFailure();
      setStatus('模型清单读取失败', 'bad');
      toast('模型清单读取失败：' + (error && error.message ? error.message : '未知原因'), 'bad');
    }).then(function(){
      if(button) button.disabled = false;
    });
  }

  function updateModelHints(){
    var hint = byId('chatContextHint');
    if(!hint) return;
    hint.className = 'chat-context-hint';
    var images = state.pending.filter(function(attachment){ return attachment.kind === 'image'; });
    var texts = state.pending.filter(function(attachment){ return attachment.kind === 'text'; });
    var entry = selectedModelEntry();
    if(images.length && entry && !modelSupportsVision(entry)){
      hint.textContent = '当前模型不支持图片，请换用支持视觉的模型';
      hint.classList.add('is-bad');
    }else if(images.length){
      hint.textContent = '图片会随本轮发送';
    }else if(texts.length){
      hint.textContent = '文本附件会并入本轮消息';
    }else{
      hint.textContent = '';
    }
  }

  /* ==================================================================
     附件
     ================================================================== */

  function renderAttachments(){
    var box = byId('chatAttachments');
    if(!box) return;
    box.replaceChildren();
    box.hidden = !state.pending.length;
    state.pending.forEach(function(attachment, index){
      var chip = document.createElement('div');
      chip.className = 'chat-attach-chip';
      if(attachment.kind === 'image' && attachment.dataUrl){
        var img = document.createElement('img');
        img.src = attachment.dataUrl;
        img.alt = '';
        chip.appendChild(img);
      }
      var name = document.createElement('span');
      name.setAttribute('data-no-i18n', '');
      name.textContent = attachment.name || (attachment.kind === 'image' ? '图片' : '文件');
      chip.appendChild(name);
      if(attachment.kind === 'text' && attachment.size){
        var size = document.createElement('span');
        size.textContent = formatBytes(attachment.size);
        chip.appendChild(size);
      }
      var remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'chat-attach-remove';
      remove.dataset.chatRemoveAttachment = String(index);
      remove.title = '删除附件';
      remove.setAttribute('aria-label', '删除附件');
      remove.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>';
      chip.appendChild(remove);
      box.appendChild(chip);
    });
    updateModelHints();
    updateComposer();
  }

  function readTextFile(file){
    return new Promise(function(resolve, reject){
      var reader = new FileReader();
      reader.onload = function(){ resolve(String(reader.result || '')); };
      reader.onerror = function(){ reject(reader.error || new Error('read-failed')); };
      reader.readAsText(file, 'utf-8');
    });
  }

  function loadImage(file){
    return new Promise(function(resolve, reject){
      var url = URL.createObjectURL(file);
      var image = new Image();
      image.onload = function(){ resolve({image: image, url: url}); };
      image.onerror = function(){
        URL.revokeObjectURL(url);
        reject(new Error('decode-failed'));
      };
      image.src = url;
    });
  }

  function compressImage(file){
    return loadImage(file).then(function(loaded){
      try{
        var image = loaded.image;
        var width = image.naturalWidth || image.width;
        var height = image.naturalHeight || image.height;
        var attempts = [
          {side: MAX_IMAGE_DIM, quality: 0.9},
          {side: 1280, quality: 0.82},
          {side: 1024, quality: 0.75}
        ];
        var data = '';
        for(var i = 0; i < attempts.length; i++){
          var side = attempts[i].side;
          var scale = Math.min(1, side / Math.max(width, height));
          var w = Math.max(1, Math.round(width * scale));
          var h = Math.max(1, Math.round(height * scale));
          var canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          var context = canvas.getContext('2d');
          if(!context) throw new Error('canvas-unavailable');
          context.fillStyle = '#ffffff';
          context.fillRect(0, 0, w, h);
          context.drawImage(image, 0, 0, w, h);
          data = canvas.toDataURL('image/jpeg', attempts[i].quality);
          if(data.length * 0.75 <= MAX_IMAGE_BYTES) break;
        }
        if(!data || data.length * 0.75 > MAX_IMAGE_BYTES) throw new Error('too-large');
        var base = String(file.name || 'image').replace(/\.[^.]+$/, '');
        return {
          kind: 'image',
          name: (base || 'image') + '.jpg',
          mime: 'image/jpeg',
          dataUrl: data
        };
      }finally{
        URL.revokeObjectURL(loaded.url);
      }
    });
  }

  function addFiles(files){
    var list = Array.prototype.slice.call(files || []);
    if(!list.length) return;
    var jobs = list.map(function(file){
      var kind = attachmentKind(file);
      if(!kind){
        toast('不支持这种文件类型：' + (file.name || ''), 'warn');
        return Promise.resolve();
      }
      if(kind === 'image'){
        var count = state.pending.filter(function(item){ return item.kind === 'image'; }).length;
        if(count >= MAX_IMAGES){
          toast('最多添加 ' + MAX_IMAGES + ' 张图片', 'warn');
          return Promise.resolve();
        }
        if(file.size > MAX_IMAGE_SOURCE_BYTES){
          toast('图片过大：' + (file.name || ''), 'warn');
          return Promise.resolve();
        }
        return compressImage(file).then(function(attachment){
          var used = state.pending.reduce(function(total, item){
            return total + (item.kind === 'image' ? item.dataUrl.length * 0.75 : 0);
          }, 0);
          if(used + attachment.dataUrl.length * 0.75 > MAX_TOTAL_IMAGE_BYTES){
            toast('图片总量超过 ' + formatBytes(MAX_TOTAL_IMAGE_BYTES), 'warn');
            return;
          }
          state.pending.push(attachment);
        }).catch(function(error){
          toast('图片处理失败：' + (file.name || '') + '（' + (error && error.message || '未知原因') + '）', 'warn');
        });
      }
      if(file.size > MAX_TEXT_FILE_BYTES){
        toast('文件超过大小上限：' + (file.name || ''), 'warn');
        return Promise.resolve();
      }
      return readTextFile(file).then(function(text){
        state.pending.push({
          kind: 'text',
          name: file.name || 'file',
          text: text,
          size: file.size
        });
      }).catch(function(){
        toast('读取文件失败：' + (file.name || ''), 'warn');
      });
    });
    Promise.all(jobs).then(function(){ renderAttachments(); });
  }

  /* ==================================================================
     语音：输入用 Web Speech，朗读用 speechSynthesis
     ================================================================== */

  function speechCtor(){
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }

  function canSpeak(){
    return typeof window.speechSynthesis !== 'undefined'
      && typeof window.SpeechSynthesisUtterance !== 'undefined';
  }

  function currentLangCode(){
    try{
      if(typeof WB_I18N !== 'undefined' && WB_I18N.current() === 'en') return 'en-US';
    }catch(e){}
    return 'zh-CN';
  }

  function toggleMic(){
    var Ctor = speechCtor();
    var button = byId('chatMicBtn');
    if(!Ctor){
      toast('当前浏览器不支持语音输入', 'warn');
      return;
    }
    if(state.listening){
      try{ state.recognition.stop(); }catch(e){}
      return;
    }
    var recognition = new Ctor();
    recognition.lang = currentLangCode();
    recognition.interimResults = false;
    recognition.continuous = false;
    recognition.onresult = function(event){
      var text = '';
      for(var i = event.resultIndex; i < event.results.length; i++){
        if(event.results[i].isFinal) text += event.results[i][0].transcript;
      }
      if(!text) return;
      var input = byId('chatInput');
      if(input){
        input.value = (input.value ? input.value.replace(/\s+$/, '') + ' ' : '') + text;
        autoResize();
        updateComposer();
        input.focus();
      }
    };
    recognition.onerror = function(event){
      if(event && event.error === 'not-allowed'){
        toast('没有麦克风权限', 'warn');
      }else if(event && event.error !== 'aborted'){
        toast('语音输入失败', 'warn');
      }
    };
    recognition.onend = function(){
      state.listening = false;
      state.recognition = null;
      if(button){
        button.classList.remove('is-recording');
        button.setAttribute('aria-pressed', 'false');
      }
    };
    state.recognition = recognition;
    state.listening = true;
    if(button){
      button.classList.add('is-recording');
      button.setAttribute('aria-pressed', 'true');
    }
    try{ recognition.start(); }
    catch(error){
      state.listening = false;
      state.recognition = null;
      if(button) button.classList.remove('is-recording');
      toast('语音输入启动失败', 'warn');
    }
  }

  function toggleSpeak(msg, button){
    if(!canSpeak()){
      toast('当前浏览器不支持语音朗读', 'warn');
      return;
    }
    if(state.speakingId === msg.id){
      window.speechSynthesis.cancel();
      state.speakingId = '';
      button.textContent = '朗读';
      return;
    }
    window.speechSynthesis.cancel();
    var text = stripMarkdown(msg.text).slice(0, 6000);
    if(!text) return;
    var utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = currentLangCode();
    utterance.rate = 1;
    utterance.onend = function(){
      if(state.speakingId === msg.id){
        state.speakingId = '';
        button.textContent = '朗读';
      }
    };
    utterance.onerror = function(){
      state.speakingId = '';
      button.textContent = '朗读';
    };
    state.speakingId = msg.id;
    button.textContent = '停止朗读';
    window.speechSynthesis.speak(utterance);
  }

  /* ==================================================================
     流式发送
     ================================================================== */

  function chatHeaders(conversationId){
    var base = {'Content-Type': 'application/json'};
    if(conversationId){
      base['X-Conversation-Id'] = conversationId;
      base['X-Session-Id'] = conversationId;
    }
    if(typeof authHeaders === 'function') return authHeaders(base);
    if(typeof PANEL_TOKEN !== 'undefined' && PANEL_TOKEN) base['X-Panel-Token'] = PANEL_TOKEN;
    return base;
  }

  function readError(error){
    if(!error || typeof error !== 'object') return '发送失败';
    var message = error.error && error.error.message ? error.error.message : error.message;
    return String(message || ('HTTP ' + (error.status || 'error'))).slice(0, 1200);
  }

  function responseError(response){
    return response.text().then(function(text){
      if(!text) return 'HTTP ' + response.status;
      try{
        var parsed = JSON.parse(text);
        return readError(parsed);
      }catch(error){
        return text.slice(0, 1200);
      }
    }).catch(function(){ return 'HTTP ' + response.status; });
  }

  function finishStream(kind, errorMessage){
    var stream = state.stream;
    if(!stream || stream.finished) return;
    stream.finished = true;
    var msg = stream.msg;
    msg.pending = false;
    if(kind === 'stopped'){
      msg.stopped = true;
      if(!msg.text && !msg.reasoning) msg.text = '已停止生成';
      setStatus('已停止', '');
    }else if(kind === 'error'){
      msg.error = true;
      msg.text = errorMessage || msg.text || '发送失败';
      setStatus('生成失败', 'bad');
    }else{
      if(!msg.text && !msg.reasoning) msg.text = '模型没有返回文本内容';
      setStatus('完成', '');
    }
    var conv = stream.conv;
    conv.updatedAt = Date.now();
    persistConversation(conv);
    state.stream = null;
    state.streamEls = null;
    var wasNear = isNearBottom();
    renderRail();
    renderConversation({scroll: false});
    if(wasNear){
      scrollToBottom();
      setTimeout(scrollToBottom, 30);
    }
    updateComposer();
  }

  function stopStreaming(){
    var stream = state.stream;
    if(!stream) return;
    try{ stream.controller.abort(); }catch(e){}
    finishStream('stopped');
  }

  function streamReply(conv, assistant){
    var controller = typeof AbortController === 'function' ? new AbortController() : null;
    state.stream = {
      conv: conv,
      msg: assistant,
      controller: controller,
      finished: false,
      lastSave: Date.now()
    };
    setStatus('生成中…', 'busy');
    updateComposer();

    var body = {
      model: conv.model || state.model,
      messages: buildRequestMessages(conv.messages.filter(function(msg){
        return msg.id !== assistant.id;
      })),
      stream: true
    };
    var init = {
      method: 'POST',
      headers: chatHeaders(conv.id),
      body: JSON.stringify(body),
      cache: 'no-store'
    };
    if(controller) init.signal = controller.signal;

    fetch('/v1/chat/completions', init).then(function(response){
      if(response.status === 401 || response.status === 403){
        var error = new Error('面板会话已失效，请重新登录');
        error.unauthorized = true;
        throw error;
      }
      if(!response.ok){
        return responseError(response).then(function(message){
          return Promise.reject(new Error(message));
        });
      }
      if(!response.body || typeof response.body.getReader !== 'function'){
        return Promise.reject(new Error('当前浏览器不支持流式读取'));
      }
      return consumeStream(response, conv, assistant);
    }).catch(function(error){
      if(!state.stream || state.stream.finished) return;
      if(controller && controller.signal && controller.signal.aborted){
        finishStream('stopped');
        return;
      }
      if(error && error.unauthorized && typeof panelSessionLost === 'function'){
        panelSessionLost();
      }
      var message = error && error.message ? error.message : '发送失败';
      toast(message, 'bad');
      finishStream('error', message);
    });
  }

  function consumeStream(response, conv, assistant){
    var reader = response.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    var done = false;

    function handleFrame(frame){
      if(frame.data === '[DONE]'){ done = true; return; }
      var payload;
      try{ payload = JSON.parse(frame.data); }
      catch(error){ return; }
      if(payload && payload.error){
        throw new Error(readError(payload));
      }
      if(payload && payload.usage) assistant.usage = payload.usage;
      var choice = payload && payload.choices && payload.choices[0];
      if(!choice) return;
      var delta = choice.delta || {};
      if(delta.reasoning_content){
        assistant.reasoning += String(delta.reasoning_content);
      }
      if(delta.content){
        assistant.text += String(delta.content);
      }
      if(choice.finish_reason) assistant.finishReason = choice.finish_reason;
    }

    function pump(){
      return reader.read().then(function(part){
        if(done) return;
        if(part.done) return;
        buffer += decoder.decode(part.value, {stream: true});
        var parsed = parseSSE(buffer);
        buffer = parsed.rest;
        for(var i = 0; i < parsed.frames.length && !done; i++){
          handleFrame(parsed.frames[i]);
        }
        scheduleStreamView();
        var stream = state.stream;
        if(stream && Date.now() - stream.lastSave > 1000){
          stream.lastSave = Date.now();
          persistConversation(conv);
        }
        if(done) return;
        return pump();
      });
    }

    return pump().then(function(){
      try{ reader.cancel(); }catch(e){}
      if(state.stream && !state.stream.finished) finishStream('done');
    });
  }

  function submitComposer(){
    if(state.stream) return;
    var input = byId('chatInput');
    var text = input ? input.value.trim() : '';
    var attachments = state.pending.slice();
    if(!text && !attachments.length) return;
    var entry = selectedModelEntry();
    if(attachments.some(function(item){ return item.kind === 'image'; })
        && entry && !modelSupportsVision(entry)){
      toast('当前模型不支持图片，请换用支持视觉的模型', 'warn');
      return;
    }
    var conv = ensureConversation();
    var user = {
      id: newId('m_'),
      role: 'user',
      text: text,
      attachments: attachments,
      at: Date.now()
    };
    conv.messages.push(user);
    if(!conv.title){
      conv.title = titleFromText(text || (attachments[0] && attachments[0].name) || '')
        || '新对话';
    }
    if(!conv.model) conv.model = state.model;
    state.pending = [];
    if(input) input.value = '';
    autoResize();
    renderAttachments();
    touchConversation(conv);
    persistConversation(conv);

    var assistant = {
      id: newId('m_'),
      role: 'assistant',
      text: '',
      reasoning: '',
      attachments: [],
      at: Date.now(),
      pending: true
    };
    conv.messages.push(assistant);
    renderRail();
    renderConversation({forceScroll: true});
    scrollToBottom();
    streamReply(conv, assistant);
  }

  function regenerate(){
    if(state.stream) return;
    var conv = currentConversation();
    if(!conv) return;
    var lastAssistant = -1;
    for(var i = conv.messages.length - 1; i >= 0; i--){
      if(conv.messages[i].role === 'assistant'){ lastAssistant = i; break; }
    }
    if(lastAssistant < 0){
      toast('没有可以重新生成的回复', 'warn');
      return;
    }
    conv.messages = conv.messages.slice(0, lastAssistant);
    if(!conv.messages.length || conv.messages[conv.messages.length - 1].role !== 'user'){
      toast('没有可以重新生成的提问', 'warn');
      return;
    }
    var assistant = {
      id: newId('m_'),
      role: 'assistant',
      text: '',
      reasoning: '',
      attachments: [],
      at: Date.now(),
      pending: true
    };
    conv.messages.push(assistant);
    renderConversation({forceScroll: true});
    scrollToBottom();
    streamReply(conv, assistant);
  }

  /* ==================================================================
     页面交互
     ================================================================== */

  function autoResize(){
    var input = byId('chatInput');
    if(!input) return;
    input.style.height = 'auto';
    var height = Math.min(180, Math.max(34, input.scrollHeight));
    input.style.height = height + 'px';
  }

  function updateComposer(){
    var input = byId('chatInput');
    var send = byId('chatSendBtn');
    var stop = byId('chatStopBtn');
    var select = byId('chatModelSelect');
    if(!send || !stop) return;
    var streaming = !!state.stream;
    send.hidden = streaming;
    stop.hidden = !streaming;
    if(select) select.disabled = streaming || !state.models.length;
    var text = input ? input.value.trim() : '';
    var attachments = state.pending.length > 0;
    var entry = selectedModelEntry();
    var images = state.pending.some(function(item){ return item.kind === 'image'; });
    send.disabled = streaming || !state.model || (!text && !attachments)
      || (images && entry && !modelSupportsVision(entry));
  }

  function openRail(open){
    var rail = byId('chatRail');
    var backdrop = byId('chatRailBackdrop');
    if(!rail) return;
    rail.classList.toggle('open', !!open);
    if(backdrop) backdrop.hidden = !open;
  }

  function selectConversation(id){
    if(state.stream && state.stream.conv.id !== id){
      toast('请先停止当前生成', 'warn');
      return;
    }
    state.currentId = id;
    writeLocal(LS_CURRENT, id);
    var conv = currentConversation();
    if(conv && conv.model) state.model = conv.model;
    renderRail();
    renderConversation({forceScroll: true});
    syncModelSelect();
    openRail(false);
    var input = byId('chatInput');
    if(input) input.focus();
  }

  function deleteConversation(id){
    var conv = state.conversations.find(function(item){ return item.id === id; });
    if(!conv) return;
    if(!confirm('删除这个对话？')) return;
    if(state.stream && state.stream.conv.id === id) stopStreaming();
    if(state.speakingId) { try{ window.speechSynthesis.cancel(); }catch(e){} state.speakingId = ''; }
    state.conversations = state.conversations.filter(function(item){ return item.id !== id; });
    if(state.currentId === id){
      state.currentId = state.conversations[0] ? state.conversations[0].id : '';
      writeLocal(LS_CURRENT, state.currentId);
    }
    if(state.store) state.store.remove(id).catch(function(){});
    var current = currentConversation();
    if(current && current.model) state.model = current.model;
    renderRail();
    renderConversation();
    syncModelSelect();
    toast('对话已删除', 'ok');
  }

  function clearConversations(){
    if(!state.conversations.length) return;
    if(!confirm('清空全部对话？此操作不可撤销。')) return;
    if(state.stream) stopStreaming();
    if(state.speakingId){ try{ window.speechSynthesis.cancel(); }catch(e){} state.speakingId = ''; }
    state.conversations = [];
    state.currentId = '';
    writeLocal(LS_CURRENT, '');
    if(state.store) state.store.clear().catch(function(){});
    renderRail();
    renderConversation();
    toast('对话已清空', 'ok');
  }

  function startNewConversation(){
    if(state.stream) stopStreaming();
    state.currentId = '';
    writeLocal(LS_CURRENT, '');
    state.pending = [];
    renderAttachments();
    renderRail();
    renderConversation({forceScroll: true});
    openRail(false);
    var input = byId('chatInput');
    if(input) input.focus();
  }

  function findMessage(messageId){
    var conv = currentConversation();
    if(!conv) return null;
    for(var i = 0; i < conv.messages.length; i++){
      if(conv.messages[i].id === messageId) return conv.messages[i];
    }
    return null;
  }

  function copyText(text){
    var value = String(text || '');
    function fallback(){
      return new Promise(function(resolve, reject){
        try{
          var area = document.createElement('textarea');
          area.value = value;
          area.style.position = 'fixed';
          area.style.opacity = '0';
          document.body.appendChild(area);
          area.select();
          var ok = document.execCommand('copy');
          document.body.removeChild(area);
          if(ok) resolve();
          else reject(new Error('copy-failed'));
        }catch(error){ reject(error); }
      });
    }
    if(navigator.clipboard && navigator.clipboard.writeText){
      // 某些内嵌浏览器 / 未授权的剪贴板会一直挂着 promise，超时后退回 execCommand。
      return Promise.race([
        navigator.clipboard.writeText(value),
        new Promise(function(resolve, reject){
          setTimeout(function(){ fallback().then(resolve, reject); }, 500);
        })
      ]);
    }
    return fallback();
  }

  function bindEvents(){
    var newButton = byId('chatNewBtn');
    var clearButton = byId('chatClearBtn');
    var railToggle = byId('chatRailToggle');
    var railCollapse = byId('chatRailCollapse');
    var backButton = byId('chatBackBtn');
    var settingsButton = byId('chatSettingsBtn');
    var backdrop = byId('chatRailBackdrop');
    var refresh = byId('chatRefreshModels');
    var modelSelect = byId('chatModelSelect');
    var composer = byId('chatComposer');
    var input = byId('chatInput');
    var attachButton = byId('chatAttachBtn');
    var fileInput = byId('chatFileInput');
    var micButton = byId('chatMicBtn');
    var stopButton = byId('chatStopBtn');
    var jump = byId('chatJumpLatest');
    var thread = byId('chatThread');
    var pane = byId('chatPane');
    var dropHint = byId('chatDropHint');
    var messages = byId('chatMessages');
    var attachments = byId('chatAttachments');
    var railList = byId('chatConversationList');

    function mobileLayout(){
      try{ return window.matchMedia('(max-width:860px)').matches; }
      catch(e){ return false; }
    }
    function goGateway(){
      if(typeof nextGo === 'function') nextGo('gateway');
      else if(typeof switchMainTab === 'function') switchMainTab('gateway');
    }

    if(newButton) newButton.addEventListener('click', startNewConversation);
    if(clearButton) clearButton.addEventListener('click', clearConversations);
    if(backButton) backButton.addEventListener('click', goGateway);
    if(settingsButton) settingsButton.addEventListener('click', function(){
      if(typeof nextGo === 'function') nextGo('settings');
      else if(typeof switchMainTab === 'function') switchMainTab('settings');
    });
    if(railToggle) railToggle.addEventListener('click', function(){
      if(mobileLayout()){
        openRail(!byId('chatRail').classList.contains('open'));
      }else{
        byId('pageChat').classList.remove('chat-rail-collapsed');
      }
    });
    if(railCollapse) railCollapse.addEventListener('click', function(){
      if(mobileLayout()) openRail(false);
      else byId('pageChat').classList.add('chat-rail-collapsed');
    });
    if(backdrop) backdrop.addEventListener('click', function(){ openRail(false); });
    if(refresh) refresh.addEventListener('click', function(){ loadChatModels(true); });

    if(typeof MutationObserver !== 'undefined'){
      new MutationObserver(syncChatLocale).observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-lang']
      });
    }

    if(modelSelect){
      modelSelect.addEventListener('change', function(){
        state.model = modelSelect.value;
        writeLocal(LS_MODEL, state.model);
        var conv = currentConversation();
        if(conv){
          conv.model = state.model;
          persistConversation(conv);
        }
        updateModelHints();
        updateComposer();
      });
    }

    if(composer){
      composer.addEventListener('submit', function(event){
        event.preventDefault();
        submitComposer();
      });
    }

    if(input){
      input.addEventListener('input', function(){
        autoResize();
        updateComposer();
      });
      input.addEventListener('keydown', function(event){
        if(event.key === 'Enter' && !event.shiftKey && !event.isComposing
            && event.keyCode !== 229){
          event.preventDefault();
          submitComposer();
        }
      });
    }

    if(attachButton && fileInput){
      attachButton.addEventListener('click', function(){ fileInput.click(); });
      fileInput.addEventListener('change', function(){
        addFiles(fileInput.files);
        fileInput.value = '';
      });
    }

    if(micButton) micButton.addEventListener('click', toggleMic);
    if(stopButton) stopButton.addEventListener('click', stopStreaming);
    if(jump) jump.addEventListener('click', scrollToBottom);
    if(thread) thread.addEventListener('scroll', updateJump);

    if(messages){
      messages.addEventListener('click', function(event){
        var button = event.target.closest('[data-chat-act]');
        if(!button) return;
        var msg = findMessage(button.dataset.chatMsg);
        if(!msg) return;
        var action = button.dataset.chatAct;
        if(action === 'copy'){
          copyText(msg.text).then(function(){ toast('已复制', 'ok'); })
            .catch(function(){ toast('复制失败', 'bad'); });
        }else if(action === 'speak'){
          toggleSpeak(msg, button);
        }else if(action === 'regenerate' || action === 'retry'){
          regenerate();
        }
      });
    }

    if(attachments){
      attachments.addEventListener('click', function(event){
        var button = event.target.closest('[data-chat-remove-attachment]');
        if(!button) return;
        var index = Number(button.dataset.chatRemoveAttachment);
        if(index >= 0 && index < state.pending.length){
          state.pending.splice(index, 1);
          renderAttachments();
        }
      });
    }

    if(railList){
      railList.addEventListener('click', function(event){
        var rename = event.target.closest('[data-chat-rename]');
        if(rename){ event.preventDefault(); state.renamingId = rename.dataset.chatRename; renderRail(); return; }
        var remove = event.target.closest('[data-chat-delete]');
        if(remove){ event.preventDefault(); deleteConversation(remove.dataset.chatDelete); return; }
        var open = event.target.closest('[data-chat-open]');
        if(open) selectConversation(open.dataset.chatOpen);
      });
    }

    if(pane){
      function setDrag(on){
        pane.classList.toggle('is-dragover', on);
        if(dropHint) dropHint.hidden = !on;
      }
      ['dragenter', 'dragover'].forEach(function(name){
        pane.addEventListener(name, function(event){
          if(!event.dataTransfer) return;
          event.preventDefault();
          setDrag(true);
        });
      });
      pane.addEventListener('dragleave', function(event){
        if(!event.relatedTarget || !pane.contains(event.relatedTarget)) setDrag(false);
      });
      pane.addEventListener('drop', function(event){
        if(!event.dataTransfer) return;
        event.preventDefault();
        setDrag(false);
        addFiles(event.dataTransfer.files);
      });
      window.addEventListener('dragend', function(){ setDrag(false); });
    }

    document.addEventListener('paste', function(event){
      if(!isChatActive()) return;
      var items = event.clipboardData && event.clipboardData.items;
      if(!items) return;
      var files = [];
      for(var i = 0; i < items.length; i++){
        if(items[i].kind === 'file'){
          var file = items[i].getAsFile();
          if(file) files.push(file);
        }
      }
      if(files.length){
        event.preventDefault();
        addFiles(files);
      }
    });

    document.addEventListener('keydown', function(event){
      if(event.key === 'Escape') openRail(false);
    });

    window.addEventListener('beforeunload', function(){
      if(state.stream) persistConversation(state.stream.conv);
    });

    autoResize();
    updateComposer();
  }

  function isChatActive(){
    var page = byId('pageChat');
    return !!(page && page.classList.contains('active'));
  }

  /* ==================================================================
     入口
     ================================================================== */

  window.loadChatPage = function(){
    if(state.booted){
      if(Date.now() - state.modelsAt > 10 * 60 * 1000) loadChatModels();
      return;
    }
    state.booted = true;
    var mic = byId('chatMicBtn');
    if(mic && !speechCtor()){
      mic.hidden = true;
      mic.title = '当前浏览器不支持语音输入';
    }
    state.model = readLocal(LS_MODEL) || '';
    bindEvents();
    syncChatLocale();
    renderAttachments();
    updateComposer();
    initStore().then(function(){
      return loadConversations();
    }).then(function(){
      loadChatModels();
    }).catch(function(){
      state.store = localStore();
      loadConversations();
      loadChatModels();
    });
  };
})();
