/* ---- 圣轮（Sanctum）：圣轮皮肤下的首页舞台 ----
   把每一次模型调用画成一颗星：进来时在外圈刻度上出生，分配到账号时飞向那只
   眼，在途时绕行拖尾，成功被中心吸收、失败碎裂。七重环的转速是七项实时指标的
   「角速谱」。三层各管各的：
     · 场景模型——纯函数，不碰 DOM：事件怎么变成在途调用、调用序列和指标。
     · 渲染器——Canvas 2D + 自写三维投影，零依赖（本页不走 CDN）。
     · 流客户端——fetch 流式读取 /usage/events 并手解 SSE。面板令牌只认请求头，
       原生 EventSource 发不了自定义头，所以不能用它。
   整块只在「圣轮皮肤 + 总览页 + 已登录 + 窗口可见」时运行，切走即停。
   测试夹具里的假 DOM 没有 canvas：碰画布的代码全在启动之后才执行。 */

(function(){
  'use strict';

  var SKIN = 'sanctum';
  var TAU = Math.PI * 2;
  var LEDGER_MAX = 60;       // finished calls kept in the list
  var SEEN_MAX = 5000;       // ids / rows remembered for de-duplication
  var DIAL_SECONDS = 60;     // the outer dial is one minute wide
  var ORBIT_JOIN_MIN_MS = 3400;
  var ORBIT_JOIN_MS_PER_RADIUS = 2400;
  var ORBIT_RETURN_MS = 4000;
  var RATE_WINDOW = 15;      // seconds behind tokens/sec and credits/sec
  var OK_WINDOW = 50;        // finishes behind the success rate
  var TTFT_WINDOW = 20;      // finishes behind the first-token figure
  var STALE_MS = 30 * 60 * 1000;   // an in-flight call nobody closed for this long is dropped
  var ACCOUNT_STAR_MAX = 24;
  var RING_COUNT = 7;

  /* ---------- 文案：圣轮自己的小词典，跟着页面语言走 ----------
     舞台整块标了 data-no-i18n（见 #sanctumStage 的注释），所以这里的字不会
     被上面的大词典碰到；词典和代码放在一起，加一句话不用翻两处。 */
  var STRINGS = {
    stage: {zh: '网关实时调用', 'zh-Hant': '閘道即時呼叫', en: 'Gateway calls, live'},
    canvas: {zh: '网关实时调用图，每个账号是一颗恒星，结束的请求绕行一分钟后飞入中心', 'zh-Hant': '閘道即時呼叫圖，每個帳號是一顆恆星，結束的請求繞行一分鐘後飛入中心', en: 'Live gateway orrery with a star for each account. Finished calls orbit for a minute before returning to the center.'},
    pause: {zh: '暂停动画', 'zh-Hant': '暫停動畫', en: 'Pause animation'},
    resume: {zh: '继续动画', 'zh-Hant': '繼續動畫', en: 'Resume animation'},
    resetView: {zh: '复位视角', 'zh-Hant': '重置視角', en: 'Reset view'},
    hint: {zh: '拖拽旋转 · 滚轮缩放 · 双击复位', 'zh-Hant': '拖曳旋轉 · 滾輪縮放 · 雙擊重置', en: 'Drag to orbit · Scroll to zoom · Double-click to reset'},
    ledger: {zh: '实时请求流', 'zh-Hant': '即時請求流', en: 'Live request flow'},
    fullscreen: {zh: '全屏', 'zh-Hant': '全螢幕', en: 'Full screen'},
    exitFullscreen: {zh: '退出全屏', 'zh-Hant': '退出全螢幕', en: 'Exit full screen'},
    active_label: {zh: '正在进行的请求', 'zh-Hant': '進行中的請求', en: 'Requests in progress'},
    active_unnamed: {zh: '接收请求', 'zh-Hant': '接收請求', en: 'Receiving request'},
    active_queued: {zh: '分配中', 'zh-Hant': '分配中', en: 'Routing'},
    active_upstream: {zh: '等待响应', 'zh-Hant': '等待回應', en: 'Awaiting response'},
    active_streaming: {zh: '流式输出', 'zh-Hant': '串流輸出', en: 'Streaming'},
    active_more: {zh: '另有 {n} 个在途请求', 'zh-Hant': '另有 {n} 個進行中的請求', en: '{n} more requests in progress'},
    foot: {zh: '点失败的调用可看上游原话', 'zh-Hant': '點失敗的呼叫可看上游原話', en: 'Click a failed call for the upstream message'},
    empty1: {zh: '还没有调用', 'zh-Hant': '還沒有呼叫', en: 'No calls yet'},
    empty2: {zh: '调用结束后会出现在这里', 'zh-Hant': '呼叫結束後會出現在這裡', en: 'Requests appear here once they end'},
    starting: {zh: '正在启动实时视图', 'zh-Hant': '正在啟動即時視圖', en: 'Starting the live view'},
    unsupported: {zh: '这个浏览器不支持画布，动画无法显示；右侧的调用序列仍然可用', 'zh-Hant': '這個瀏覽器不支援畫布，動畫無法顯示；右側的呼叫序列仍然可用', en: 'This browser cannot draw the animation; the call ledger still works'},
    feed_live: {zh: '实时', 'zh-Hant': '即時', en: 'Live'},
    feed_poll: {zh: '轮询', 'zh-Hant': '輪詢', en: 'Polling'},
    feed_retry: {zh: '重连中', 'zh-Hant': '重連中', en: 'Reconnecting'},
    feed_connecting: {zh: '连接中', 'zh-Hant': '連線中', en: 'Connecting'},
    feed_paused: {zh: '已暂停', 'zh-Hant': '已暫停', en: 'Paused'},
    out_completed: {zh: '完成', 'zh-Hant': '完成', en: 'Done'},
    out_failed: {zh: '失败', 'zh-Hant': '失敗', en: 'Failed'},
    out_rejected: {zh: '已拒绝', 'zh-Hant': '已拒絕', en: 'Rejected'},
    out_client_aborted: {zh: '客户端取消', 'zh-Hant': '用戶端取消', en: 'Client cancel'},
    out_upstream_aborted: {zh: '上游中断', 'zh-Hant': '上游中斷', en: 'Upstream abort'},
    stream: {zh: '流式', 'zh-Hant': '串流', en: 'stream'},
    kind_chat: {zh: '对话', 'zh-Hant': '對話', en: 'chat'},
    kind_image: {zh: '图片', 'zh-Hant': '圖片', en: 'image'},
    kind_video: {zh: '视频', 'zh-Hant': '影片', en: 'video'},
    kind_tts: {zh: '语音合成', 'zh-Hant': '語音合成', en: 'tts'},
    kind_asr: {zh: '语音识别', 'zh-Hant': '語音辨識', en: 'asr'},
    kind_web: {zh: '工具', 'zh-Hant': '工具', en: 'tool'},
    leg0: {zh: '调用 / 分钟', 'zh-Hant': '呼叫 / 分鐘', en: 'Calls / min'},
    leg1: {zh: '在途', 'zh-Hant': '執行中', en: 'In flight'},
    leg2: {zh: '输入 token / 秒', 'zh-Hant': '輸入 token / 秒', en: 'Input tokens / s'},
    leg3: {zh: '输出 token / 秒', 'zh-Hant': '輸出 token / 秒', en: 'Output tokens / s'},
    leg4: {zh: '成功率', 'zh-Hant': '成功率', en: 'Success'},
    leg5: {zh: '首字时延 P50', 'zh-Hant': '首字延遲 P50', en: 'First-token latency P50'},
    leg6: {zh: '积分 / 秒', 'zh-Hant': '積分 / 秒', en: 'Credits / s'},
    leg0_hint: {zh: '最近 {dial} 秒内结束的调用数，含失败和取消', 'zh-Hant': '最近 {dial} 秒內結束的呼叫數，含失敗和取消', en: 'Calls that ended in the last {dial} seconds, including failures and cancellations'},
    leg1_hint: {zh: '已开始但尚未结束的调用数，需要实时连接', 'zh-Hant': '已開始但尚未結束的呼叫數，需要即時連線', en: 'Calls currently in progress. Requires a live connection.'},
    leg2_hint: {zh: '最近 {rate} 秒结束的调用已上报的输入 token ÷ {rate}', 'zh-Hant': '最近 {rate} 秒結束的呼叫已回報的輸入 token ÷ {rate}', en: 'Reported input tokens from calls that ended in the last {rate} seconds, divided by {rate}'},
    leg3_hint: {zh: '最近 {rate} 秒结束的调用已上报的输出 token ÷ {rate}', 'zh-Hant': '最近 {rate} 秒結束的呼叫已回報的輸出 token ÷ {rate}', en: 'Reported output tokens from calls that ended in the last {rate} seconds, divided by {rate}'},
    leg4_hint: {zh: '最近 {dial} 秒内最多 {ok} 条结束记录中的成功比例', 'zh-Hant': '最近 {dial} 秒內最多 {ok} 筆結束記錄中的成功比例', en: 'Success share among up to {ok} calls that ended in the last {dial} seconds'},
    leg5_hint: {zh: '最近 {dial} 秒内最多 {ttft} 条成功调用的有效首字时延中位数', 'zh-Hant': '最近 {dial} 秒內最多 {ttft} 筆成功呼叫的有效首字延遲中位數', en: 'Median of up to {ttft} recorded first-token latencies from successful calls in the last {dial} seconds'},
    leg6_hint: {zh: '最近 {rate} 秒结束的调用已上报的积分 ÷ {rate}', 'zh-Hant': '最近 {rate} 秒結束的呼叫已回報的積分 ÷ {rate}', en: 'Reported credits from calls that ended in the last {rate} seconds, divided by {rate}'},
    star_ok: {zh: '空闲', 'zh-Hant': '閒置', en: 'Idle'},
    star_cool: {zh: '冷却中', 'zh-Hant': '冷卻中', en: 'Cooling down'},
    star_err: {zh: '已熔断', 'zh-Hant': '已熔斷', en: 'Tripped'},
    star_off: {zh: '已停用', 'zh-Hant': '已停用', en: 'Off'},
    star_busy_n: {zh: '忙碌 · {n} 次调用在途', 'zh-Hant': '忙碌 · {n} 次呼叫執行中', en: 'Busy · {n} in flight'},
    star_overflow: {zh: '另有 {n} 个账号未画出', 'zh-Hant': '另有 {n} 個帳號未畫出', en: '{n} more accounts not drawn'},
    spark_elapsed: {zh: '已用 {s} 秒', 'zh-Hant': '已用 {s} 秒', en: '{s} s in'},
    spark_chunks: {zh: '{n} 段', 'zh-Hant': '{n} 段', en: '{n} chunks'},
    orbit_remaining: {zh: '{s} 秒后飞入中心', 'zh-Hant': '{s} 秒後飛入中心', en: 'Returns to the center in {s}s'},
    orbit_returning: {zh: '正在飞入中心', 'zh-Hant': '正在飛入中心', en: 'Returning to the center'},
    ttft: {zh: '首字 {ms}', 'zh-Hant': '首字 {ms}', en: 'First token {ms}'}
  };
  var GLYPH = {completed: '✓', failed: '✕', rejected: '✕', client_aborted: '◌', upstream_aborted: '⇡'};
  var MARK = {completed: 'ok', failed: 'bad', rejected: 'bad', client_aborted: 'mute', upstream_aborted: 'mute'};
  var LEGEND = ['leg0', 'leg1', 'leg2', 'leg3', 'leg4', 'leg5', 'leg6'];
  var NUMERAL = ['Ⅰ', 'Ⅱ', 'Ⅲ', 'Ⅳ', 'Ⅴ', 'Ⅵ', 'Ⅶ'];

  function langNow(){
    try {
      if(window.WB_I18N && window.WB_I18N.current) return window.WB_I18N.current();
      return document.documentElement.getAttribute('data-lang') || 'zh';
    } catch(e){
      return 'zh';
    }
  }
  function textOf(lang, key){
    var row = STRINGS[key];
    return row ? (row[lang] || row.zh) : key;
  }
  function fill(lang, key, vars){
    return textOf(lang, key).replace(/\{(\w+)\}/g, function(_, name){
      return vars && vars[name] != null ? String(vars[name]) : '';
    });
  }
  function compact(n){
    n = Number(n) || 0;
    var sign = n < 0 ? '-' : '';
    n = Math.abs(n);
    if(n >= 1e6) return sign + (n / 1e6).toFixed(n >= 1e7 ? 0 : 1) + 'M';
    if(n >= 1e4) return sign + (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'k';
    if(n >= 100) return sign + String(Math.round(n));
    if(n >= 10) return sign + n.toFixed(1).replace(/\.0$/, '');
    return n ? sign + n.toFixed(1).replace(/\.0$/, '') : '0';
  }
  function clock(ms){
    if(!(Number(ms) >= 0)) return '—';           // a row without a usable time
    var d = new Date(Number(ms));
    var p = function(n){ return (n < 10 ? '0' : '') + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
  }
  function duration(ms){
    if(!(Number(ms) >= 0)) return '—';            // missing or not a number: never print "NaN"
    ms = Number(ms);
    return ms < 1000 ? Math.round(ms) + 'ms' : (ms / 1000).toFixed(ms < 10000 ? 1 : 0) + 's';
  }
  function clamp(x, lo, hi){
    return x < lo ? lo : (x > hi ? hi : x);
  }

  /* ==================================================================
     场景模型：纯函数，不碰 DOM
     ================================================================== */
  function num(v){
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }
  function opt(v){
    if(v == null || v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : null;
  }
  function clamp01(x){
    return x < 0 ? 0 : (x > 1 ? 1 : x);
  }
  // 对数刻度：lo 处为 0，hi 处为 1。指标跨好几个数量级，线性映射会让
  // 低流量时纹丝不动、高流量时一上来就顶满。
  // lo 为 0 时对数没有定义（除以 0 会得到无穷大，画到画布上就是「静默跳过」），
  // 这种情况退成线性；无论怎样都只返回 0 到 1 之间的有限值。
  function taper(x, lo, hi){
    x = Number(x) || 0;
    if(!(lo > 0) || !(hi > lo)) return clamp01(x / hi);
    if(x <= lo) return 0;
    if(x >= hi) return 1;
    return Math.log(x / lo) / Math.log(hi / lo);
  }

  // 调用的终态。早于 outcome 字段的行只有 error/status，据此回推。
  function outcomeOf(row){
    var o = (row && row.outcome) || (row && row.error ? 'failed' : 'completed');
    if(o === 'completed' || o === 'client_aborted' || o === 'upstream_aborted' || o === 'rejected') return o;
    return 'failed';
  }
  // 用量行没有调用编号（只有实时流里的帧有），轮询回来的行靠内容认领。
  function rowKey(row){
    if(!row) return '';
    return [row.at, row.model, row.account || '', row.outcome || '', row.elapsed_ms, row.total_tokens, row.status].join('|');
  }
  // 调用在外圈刻度上的出生点：按编号散列，同一次调用总在同一处出现。
  function hashAngle(id){
    var h = 2166136261;
    for(var i = 0; i < id.length; i++){ h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
    return ((h >>> 0) % 3600) / 3600 * TAU;
  }

  function createModel(){
    return {
      live: new Map(),      // call id -> in-flight call
      ledger: [],           // finished calls, newest first
      seen: new Map(),      // call id / row key -> true
      dial: [],             // one bucket per second of the minute
      recent: [],           // finished calls still orbiting or returning to the center
      skew: 0,              // browser clock minus server clock, in ms
      skewKnown: false,
      seq: null             // newest event number applied
    };
  }
  function remember(model, key){
    if(!key || model.seen.has(key)) return false;
    model.seen.set(key, true);
    if(model.seen.size > SEEN_MAX) model.seen.delete(model.seen.keys().next().value);
    return true;
  }
  // 快照里可能是几小时前的调用，不能当成「刚刚」：拿服务器时间把行上的时刻
  // 换算回浏览器时钟。只从「此刻」的帧学——进度帧和快照永远是现在时，
  // 而断线续传重放的是旧帧。
  function learnClock(model, frame, tms){
    if(frame.type !== 'live' && frame.type !== 'snapshot') return;
    var server = num(frame.t) * 1000;
    if(!server) return;
    var skew = tms - server;
    model.skew = model.skewKnown ? model.skew * 0.8 + skew * 0.2 : skew;
    model.skewKnown = true;
  }
  function localTime(model, row, tms){
    var at = num(row && row.at) * 1000;
    return at ? at + model.skew : tms;
  }
  function dialBucket(model, sec){
    var i = ((sec % DIAL_SECONDS) + DIAL_SECONDS) % DIAL_SECONDS;
    var b = model.dial[i];
    if(!b || b.sec !== sec){
      b = {sec: sec, n: 0, fail: 0, size: 0};
      model.dial[i] = b;
    }
    return b;
  }
  function dialAt(model, sec){
    var i = ((sec % DIAL_SECONDS) + DIAL_SECONDS) % DIAL_SECONDS;
    var b = model.dial[i];
    return b && b.sec === sec ? b : null;
  }
  function callFrom(model, c, tms){
    var t0 = num(c.t0) * 1000;
    return {
      id: c.id,
      t0: t0 ? t0 + model.skew : tms,
      route: c.route || '', kind: c.kind || 'chat', key: c.key || '',
      model: c.model || '', stream: !!c.stream, account: c.account || null,
      boundAt: 0,
      chunks: num(c.chunks), len: c.len, phi: hashAngle(String(c.id)), misses: 0
    };
  }
  function entryOf(model, id, row, tms, call){
    row = row || {};
    call = call || {};
    var o = outcomeOf(row);
    return {
      id: id || '',
      uid: id ? 'i:' + id : 'r:' + rowKey(row),    // stable key for the ledger DOM
      t: tms,                                  // when this entry arrived here
      at: localTime(model, row, tms),          // when the call finished, on the browser clock
      rawAt: num(row.at) * 1000,               // the same moment as the usage row wrote it
      outcome: o,
      ok: o === 'completed',
      model: row.model || call.model || '',
      account: row.account || call.account || '',
      key: row.key_name || row.key || call.key || '',
      kind: row.kind || call.kind || 'chat',
      route: row.route || call.route || '',
      prompt: num(row.prompt_tokens),
      completion: num(row.completion_tokens),
      total: num(row.total_tokens),
      elapsedMs: opt(row.elapsed_ms),
      ttftMs: opt(row.ttft_ms),
      status: opt(row.status),
      stream: !!row.stream,
      credit: num(row.credit),
      message: String(row.message == null ? '' : row.message)
    };
  }
  // 结束一次调用。实时流和轮询都会送来同一批调用：帧按编号认，行按内容认，
  // 任一见过就不再重复——否则一次调用会在序列里出现两次。
  function pushFinish(model, id, row, tms, call){
    var key = 'k:' + rowKey(row);
    if((id && model.seen.has(id)) || model.seen.has(key)) return null;
    if(id) remember(model, id);
    remember(model, key);
    var e = entryOf(model, id, row, tms, call);
    // 新的在前。快照和续传重放是按时间顺序送来的，一律放到最前会把较老的调用
    // 排到较新的上面，所以按完成时刻找位置。
    var at = e.rawAt || e.at;
    var index = 0;
    while(index < model.ledger.length && ((model.ledger[index].rawAt || model.ledger[index].at) >= at)) index++;
    model.ledger.splice(index, 0, e);
    if(model.ledger.length > LEDGER_MAX) model.ledger.length = LEDGER_MAX;
    // 「最近记录」同样按时刻放。「最近一分钟」的裁剪是从最旧的一头开始的，
    // 重放和轮询垫底送来的旧调用却是后到的：直接追加到末尾就裁不掉了。
    var phi = hashAngle(key);
    var item = {
      t: e.at, ok: e.ok, ttft: e.ttftMs || 0, prompt: e.prompt, completion: e.completion, credit: e.credit,
      model: e.model || e.route, outcome: e.outcome, phi: phi, lane: 3 + Math.round(phi * 3600 / TAU) % 4,
      arrival: call || null
    };
    var k = model.recent.length;
    while(k > 0 && model.recent[k - 1].t > item.t) k--;
    model.recent.splice(k, 0, item);
    var b = dialBucket(model, Math.floor(e.at / 1000));
    b.n++;
    if(!e.ok) b.fail++;
    b.size = Math.max(b.size, e.elapsedMs || 0);
    return e;
  }

  // 一帧事件落到模型上。返回这帧是什么（'ignore' 表示不认识）。
  function apply(model, frame, tms){
    if(!frame || typeof frame.type !== 'string') return 'ignore';
    learnClock(model, frame, tms);
    var type = frame.type;
    if(frame.seq != null) model.seq = frame.seq;      // newest event number applied
    if(type === 'snapshot'){
      if(frame.reset){
        model.ledger.length = 0;
        model.dial.length = 0;
        model.recent.length = 0;
        model.seen.clear();
      }
      model.live.clear();
      (Array.isArray(frame.live) ? frame.live : []).forEach(function(c){
        if(c && c.id) model.live.set(c.id, callFrom(model, c, tms));
      });
      (Array.isArray(frame.recent) ? frame.recent : []).forEach(function(f){
        if(f && f.row) pushFinish(model, f.id, f.row, tms, null);
      });
      return 'snapshot';
    }
    if(type === 'start'){
      // 重连时补发的开始帧可能比快照晚到：已经在途的不重复建。
      if(frame.id && !model.live.has(frame.id)){
        model.live.set(frame.id, callFrom(model, frame, tms));
      }
      return 'start';
    }
    if(type === 'meta' || type === 'bind'){
      var c = frame.id ? model.live.get(frame.id) : null;
      if(!c) return type;
      if(type === 'meta'){
        if(frame.model) c.model = String(frame.model);
        c.stream = !!frame.stream;
      } else if(frame.account && c.account !== String(frame.account)){
        c.account = String(frame.account);
        c.boundAt = tms;
      }
      return type;
    }
    if(type === 'live'){
      var list = Array.isArray(frame.live) ? frame.live : [];
      model.live.forEach(function(call){ call.misses++; });
      list.forEach(function(p){
        if(!p || !p.id) return;
        var call = model.live.get(p.id);
        if(!call){
          call = callFrom(model, p, tms);
          model.live.set(p.id, call);
        }
        if(num(p.chunks) > call.chunks) call.flash = 1;
        call.chunks = Math.max(call.chunks, num(p.chunks));
        call.misses = 0;
      });
      // 连续三帧进度里都没有它，说明结束帧丢了：别让这颗星永远悬着。
      model.live.forEach(function(call, id){
        if(call.misses >= 3 || tms - call.t0 > STALE_MS) model.live.delete(id);
      });
      return 'live';
    }
    if(type === 'finish'){
      var done = frame.id ? model.live.get(frame.id) : null;
      if(frame.id) model.live.delete(frame.id);
      pushFinish(model, frame.id, frame.row, tms, done);
      return 'finish';
    }
    return type === 'reset' ? 'reset' : 'ignore';
  }

  // 轮询兜底：/usage/recent 的行（新的在前）。返回新认下的条数。
  function ingestRecent(model, rows, tms){
    var added = 0;
    (Array.isArray(rows) ? rows : []).slice().reverse().forEach(function(row){
      if(row && pushFinish(model, '', row, tms, null)) added++;
    });
    return added;
  }

  function orbitReturnProgress(finishedAt, now){
    return clamp01((now - finishedAt - DIAL_SECONDS * 1000) / ORBIT_RETURN_MS);
  }

  function metrics(model, tms){
    var floor = tms - DIAL_SECONDS * 1000;
    while(model.recent.length && orbitReturnProgress(model.recent[0].t, tms) >= 1) model.recent.shift();
    var rateFloor = tms - RATE_WINDOW * 1000;
    var minute = 0, tokIn = 0, tokOut = 0, credit = 0, okN = 0, okD = 0, ttfts = [];
    for(var i = model.recent.length - 1; i >= 0; i--){
      var r = model.recent[i];
      if(r.t < floor) break;
      minute++;
      if(r.t >= rateFloor){ tokIn += r.prompt; tokOut += r.completion; credit += r.credit; }
      if(okD < OK_WINDOW){ okD++; if(r.ok) okN++; }
      if(r.ok && r.ttft > 0 && ttfts.length < TTFT_WINDOW) ttfts.push(r.ttft);
    }
    ttfts.sort(function(a, b){ return a - b; });
    var middle = Math.floor(ttfts.length / 2);
    return {
      perMin: minute,
      live: model.live.size,
      tokIn: tokIn / RATE_WINDOW,
      tokOut: tokOut / RATE_WINDOW,
      okRate: okD ? okN / okD : 1,
      okN: okN, okD: okD,
      ttft: ttfts.length ? (ttfts[middle] + ttfts[Math.floor((ttfts.length - 1) / 2)]) / 2 : 0,
      creditPerSec: credit / RATE_WINDOW
    };
  }

  // 七重环各看一项指标：值决定亮弧有多长，也决定转得多快。
  function ringSignals(m){
    var values = [
      taper(m.perMin, 1, 600),
      taper(m.live, 0.5, 32),
      taper(m.tokIn, 20, 20000),
      taper(m.tokOut, 10, 8000),
      m.okD ? clamp01((m.okRate - 0.5) * 2) : 0,        // 没有样本就没有信号：空载时别常亮一段弧
      m.ttft ? 1 - taper(Math.max(m.ttft, 1), 200, 8000) : 0,
      taper(m.creditPerSec, 0.005, 5)
    ];
    // 每一环有自己的空转速度，有信号时再叠加；奇偶环反向，像一组咬合的轮。
    var idle = [0.22, 0.16, 0.12, 0.14, 0.08, 0.10, 0.06];
    var gain = [1.6, 1.4, 1.8, 1.8, 1.2, 1.6, 1.6];
    return values.map(function(v, i){
      return {value: v, speed: (idle[i] + gain[i] * v) * (i % 2 ? -1 : 1)};
    });
  }

  var STAR_RANK = {busy: 0, ok: 1, cool: 2, err: 3, off: 4};
  function starState(account, busy){
    if(!account || account.enabled === false) return 'off';
    if(account.breakerFor) return 'err';
    if(account.inCooldown || account.reserveBlocked || account.dailyLimitBlocked || account.creditLimitReached) return 'cool';
    return busy > 0 ? 'busy' : 'ok';
  }
  function sanctumAccounts(){
    var workbuddy = Array.isArray(window.ACCOUNTS) ? window.ACCOUNTS : [];
    return CHANNEL_DEFINITIONS.flatMap(function(channel){
      var realm = channel.realm;
      if(!channelEnabled(realm)) return [];
      var accounts;
      if(channel.adapter === 'workbuddy'){
        accounts = workbuddy.filter(function(a){ return a && (a.realm || 'intl') === realm; });
      } else if(channel.adapter === 'codearts'){
        accounts = window.CODEARTS_OVERVIEW?.accounts;
      } else if(channel.adapter === 'minimax'){
        accounts = window.MINIMAX_ACCOUNTS;
      } else {
        accounts = window.API_CHANNEL_ACCOUNTS?.[realm];
      }
      return (Array.isArray(accounts) ? accounts : []).map(function(a){
        return {...a, realm: realm, channelLabel: channel.label, nickname: a.nickname || a.user_name || a.name,
          enabled: a.enabled !== false && !a.disabled, inCooldown: a.inCooldown || a.cooling};
      });
    });
  }
  function accountStarsOf(accounts, model){
    var busy = new Map();
    model.live.forEach(function(c){
      if(c.account) busy.set(c.account, (busy.get(c.account) || 0) + 1);
    });
    var list = (Array.isArray(accounts) ? accounts : []).map(function(a){
      var uid = String((a && (a.uid || a.id)) || '');
      var n = busy.get(uid) || 0;
      var label = String((a && (a.nickname || a.name)) || uid.slice(0, 8) || '?');
      return {uid: uid, label: label, realm: a?.realm, channelLabel: a?.channelLabel, state: starState(a, n), busy: n};
    });
    list.sort(function(p, q){
      return STAR_RANK[p.state] - STAR_RANK[q.state] || p.label.localeCompare(q.label) || p.uid.localeCompare(q.uid);
    });
    // 轨位有限时，每个已接入的渠道先留一个位置，再按状态补齐。
    var visible = list;
    if(list.length > ACCOUNT_STAR_MAX){
      var channels = new Set();
      var representatives = new Set(list.filter(function(star){
        if(!star.realm || channels.has(star.realm)) return false;
        channels.add(star.realm);
        return true;
      }));
      visible = Array.from(representatives).concat(list.filter(function(star){
        return !representatives.has(star);
      })).slice(0, ACCOUNT_STAR_MAX);
    }
    // 账号编号决定轨位，忙闲切换时同一批恒星各自留在原轨位。
    visible.sort(function(p, q){ return p.uid.localeCompare(q.uid); });
    return {stars: visible, overflow: Math.max(0, list.length - ACCOUNT_STAR_MAX)};
  }

  // 调用序列里的一行该写什么。和渲染分开，方便单独核对。
  function ledgerLine(lang, e, nameOf){
    var o = outcomeOf(e);
    var ok = o === 'completed';                     // 结论只从终态推，不依赖条目上有没有带 ok
    var detail = [];
    if(e.account) detail.push((nameOf && nameOf(e.account)) || String(e.account).slice(0, 8));
    if(e.key) detail.push(e.key);
    if(e.kind && e.kind !== 'chat') detail.push(STRINGS['kind_' + e.kind] ? textOf(lang, 'kind_' + e.kind) : e.kind);
    if(e.stream) detail.push(textOf(lang, 'stream'));
    if(e.status != null && !ok) detail.push('HTTP ' + e.status);
    if(e.elapsedMs != null) detail.push(duration(e.elapsedMs));
    if(ok && e.ttftMs != null) detail.push(fill(lang, 'ttft', {ms: duration(e.ttftMs)}));
    var tokens = e.total || (e.completion + e.prompt);
    return {
      id: e.id,
      ok: ok,
      fail: !ok,
      glyph: GLYPH[o],
      mark: MARK[o],
      title: textOf(lang, 'out_' + o),
      time: clock(e.at),
      model: e.model || '—',
      meta: tokens ? compact(tokens) + ' tok' : (ok ? '' : textOf(lang, 'out_' + o)),
      detail: detail
    };
  }

  /* ==================================================================
     流客户端：fetch 流式读取，手解 SSE
     ================================================================== */
  function parseFrame(raw){
    var seq = null, event = '', data = [];
    raw.split('\n').forEach(function(line){
      if(line.charAt(0) === ':') return;                 // keepalive comment
      var i = line.indexOf(':');
      var name = i < 0 ? line : line.slice(0, i);
      var value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
      if(name === 'id'){ if(/^\d+$/.test(value)) seq = Number(value); }
      else if(name === 'event') event = value;
      else if(name === 'data') data.push(value);
    });
    if(!data.length) return null;
    var frame = null;
    try { frame = JSON.parse(data.join('\n')); } catch(e){ return null; }
    if(!frame || typeof frame !== 'object') return null;
    if(seq != null) frame.seq = seq;
    if(event && !frame.type) frame.type = event;
    return frame;
  }

  // A stream only counts as a recovery once it has stayed up this long.
  var STABLE_STREAM_MS = 10000;
  function backoffMs(retries){
    return Math.min(15000, 500 * Math.pow(2, retries));
  }
  // opts: {url, headers(), onFrame(frame), onState(name), onError(err), fetch, window, now(), setTimeout, clearTimeout}
  // 状态：connecting → live ／ retry（按退避重连）；unauthorized 后不再重连。
  function createFeed(opts){
    var win = opts.window || window;
    var fetchImpl = opts.fetch || function(url, init){ return win.fetch(url, init); };
    var now = opts.now || function(){ return Date.now(); };
    var lastSeq = null, retries = 0, timer = null, ctrl = null, liveAt = 0;
    var closed = false;
    function state(name){ if(opts.onState) opts.onState(name); }
    function schedule(ms){
      if(closed || timer) return;
      timer = (opts.setTimeout || setTimeout)(function(){ timer = null; connect(); }, ms);
    }
    function stop(){
      closed = true;
      if(timer){ (opts.clearTimeout || clearTimeout)(timer); timer = null; }
      if(ctrl){ try { ctrl.abort(); } catch(e){} }
    }
    function decodeChunk(decoder, value){
      return typeof value === 'string' ? value : decoder.decode(value, {stream: true});
    }
    async function connect(){
      if(closed) return;
      state('connecting');
      try { ctrl = typeof win.AbortController === 'function' ? new win.AbortController() : null; } catch(e){ ctrl = null; }
      try {
        var headers = Object.assign({}, opts.headers ? opts.headers() : {});
        if(lastSeq != null) headers['Last-Event-ID'] = String(lastSeq);
        var init = {cache: 'no-store', headers: headers};
        if(ctrl) init.signal = ctrl.signal;
        var res = await fetchImpl(opts.url, init);
        if(res.status === 401 || res.status === 403){ state('unauthorized'); stop(); return; }
        if(!res.ok || !res.body || typeof res.body.getReader !== 'function') throw new Error('HTTP ' + res.status);
        liveAt = now();
        state('live');
        var reader = res.body.getReader();
        var decoder = new win.TextDecoder();
        var buf = '';
        for(;;){
          var part = await reader.read();
          if(part.done) break;
          buf += decodeChunk(decoder, part.value);
          var cut;
          while((cut = buf.indexOf('\n\n')) >= 0){
            var frame = parseFrame(buf.slice(0, cut));
            buf = buf.slice(cut + 2);
            if(!frame) continue;
            if(frame.seq != null) lastSeq = frame.seq;
            if(frame.type === 'reset'){
              // 落后太多：服务端让重置。丢掉旧序号，重连后拿一份新快照从头来。
              lastSeq = null;
              state('reset');
              try { reader.cancel(); } catch(e){}
              schedule(400);
              return;
            }
            if(opts.onFrame) opts.onFrame(frame);
          }
        }
        throw new Error('stream ended');
      } catch(err){
        if(closed || (ctrl && ctrl.signal && ctrl.signal.aborted)) return;
        if(opts.onError) opts.onError(err);
        // 只有稳稳连过一阵的流断了才算「恢复过」、退避从头来。连上就被掐的流要
        // 继续加倍：否则一个接受连接又立刻关闭的代理会让页面每半秒空转一次。
        if(liveAt && now() - liveAt >= STABLE_STREAM_MS) retries = 0;
        state('retry');
        schedule(backoffMs(retries++));
      }
    }
    return {start: connect, stop: stop, lastSeq: function(){ return lastSeq; }, isClosed: function(){ return closed; }};
  }

  /* ==================================================================
     渲染器：Canvas 2D + 自写三维投影
     轮子躺在水平面上，相机绕着它转（yaw）并俯视（pitch）。
     ================================================================== */
  function createRenderer(canvas, makeCanvas){
    var ctx = canvas.getContext('2d');
    var glow = makeCanvas(), photosphere = makeCanvas();
    var gctx = glow.getContext('2d');
    // ox / oy is where the wheel's centre lands on the canvas.
    var W = 1, H = 1, ox = 0, oy = 0, dpr = 1, scale = 200, tier = 2;
    var pal = {ink: '242,242,242', dark: true, mono: 'monospace'};
    // 画质档：帧时间吃紧就降一档，富余很久再升回来。
    var TIERS = [
      {seg: 72, glow: false, trail: 5, stars: 90, orbitTrails: 12},
      {seg: 96, glow: true, trail: 8, stars: 150, orbitTrails: 28},
      {seg: 144, glow: true, trail: 12, stars: 220, orbitTrails: 42}
    ];
    var LEVELS = [0.06, 0.17, 0.28, 0.39, 0.5, 0.61, 0.72, 0.83];
    var RING_R = [0.30, 0.395, 0.49, 0.585, 0.68, 0.775, 0.87];
    var RING_TILT = [0, 0.16, 0.26, 0.2, 0.34, 0.28, 0.46];
    var ACCOUNT_ORBIT = {r: 1.10, tilt: 0.40, azimuth: 1.54};
    var HOLD_RING = 4, STAR_TEXTURE_RADIUS = 112, STAR_SURFACE_RADIUS = 25;
    var NO_DASH = [];
    var GUIDE_DASH = [2, 7];
    var COOL_DASH = [2, 3];
    var NOFX = {route: 0, flare: 0};
    var buckets = LEVELS.map(function(){ return []; });
    var hits = [], glowList = [], stars = [];
    var activeLabels = [], orbitLabels = [];
    var epoch = Date.now();
    var S0 = {x: 0, y: 0, z: 0, q: 0}, S1 = {x: 0, y: 0, z: 0, q: 0};
    var TRAIL_STEP_MS = 45, ACCOUNT_TRANSFER_MS = 3600;
    var accountSample = {x: 0, y: 0, z: 0, q: 0, radius: 0};
    (function(){
      // 均匀的远星里夹一条斜向星带，转动相机时只做轻微视差。
      var seed = 11;
      function sample(){
        seed = (seed * 48271) % 2147483647;
        return seed / 2147483647;
      }
      for(var i = 0; i < TIERS[2].stars; i++){
        var x = sample(), y = sample(), depth = sample();
        if(i % 2) y = 0.23 + x * 0.5 + (y + sample() - 1) * 0.35;
        stars.push({x: x, y: y, depth: depth, a: 0.08 + sample() * 0.32, r: 0.55 + sample() * 0.92});
      }
    })();

    function ink(a){ return 'rgba(' + pal.ink + ',' + a + ')'; }
    function depth(z){ return clamp01((z + 1.1) / 2.2); }        // nearer is brighter
    function artTime(v, now){ return v.reduceMotion ? 0 : (now - epoch) / 1000; }
    function precOf(i, t){ return i * 1.7 + t * 0.02 * (i + 1); }

    function resize(w, h, ratio){
      w = Math.max(1, w); h = Math.max(1, h);
      if(W === w && H === h && dpr === ratio && canvas.width === Math.round(w * ratio)) return;
      W = w; H = h; dpr = ratio;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      scale = Math.min(W * 0.69, H * 0.73);
      ox = W / 2;
      oy = H / 2;
      glow.width = Math.max(1, Math.round(canvas.width / 4));
      glow.height = Math.max(1, Math.round(canvas.height / 4));
    }
    function setPalette(p){
      if(!p) return;
      pal = p;
      var c = STAR_TEXTURE_RADIUS, r = STAR_SURFACE_RADIUS;
      photosphere.width = photosphere.height = c * 2;
      var surface = photosphere.getContext('2d');
      var corona = surface.createRadialGradient(c, c, r * 0.7, c, c, c);
      corona.addColorStop(0, ink(0.68));
      corona.addColorStop(0.14, ink(pal.dark ? 0.33 : 0.18));
      corona.addColorStop(0.42, ink(pal.dark ? 0.12 : 0.06));
      corona.addColorStop(1, ink(0));
      surface.fillStyle = corona;
      surface.fillRect(0, 0, c * 2, c * 2);

      var disk = surface.createRadialGradient(c - r * 0.23, c - r * 0.28, r * 0.08, c, c, r);
      disk.addColorStop(0, pal.dark ? '#ffffff' : '#151515');
      disk.addColorStop(0.67, pal.dark ? '#f0f0f0' : '#3e3e3e');
      disk.addColorStop(0.92, pal.dark ? '#b9b9b9' : '#686868');
      disk.addColorStop(1, pal.dark ? '#f4f4f4' : '#292929');
      surface.beginPath();
      surface.arc(c, c, r, 0, TAU);
      surface.fillStyle = disk;
      surface.fill();
      // 纹理随贴图一起缓存，中心星核放大时才会看出明暗颗粒。
      for(var i = 0; i < 128; i++){
        var a = i * 2.39996323;
        var d = Math.sqrt((i + 0.5) / 128) * (r - 2);
        surface.fillStyle = i % 3 ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.08)';
        surface.fillRect(c + Math.cos(a) * d, c + Math.sin(a) * d, 0.65 + i % 4 * 0.16, 0.5);
      }
    }
    function setTier(n){ tier = clamp(Math.round(n), 0, TIERS.length - 1); }

    function project(cam, x, y, z, out){
      var cosY = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
      var x1 = x * cosY - z * sy, z1 = x * sy + z * cosY;
      var cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
      var y2 = y * cp - z1 * sp, z2 = y * sp + z1 * cp;
      var q = cam.focal / Math.max(0.2, cam.dist - z2) * scale;
      out.x = ox + x1 * q;
      out.y = oy - y2 * q;
      out.z = z2;
      out.q = q;
      return out;
    }
    // 环上的一个点：先按环自己的倾角抬起，再绕竖轴进动，最后过相机。
    function ringPoint(cam, r, a, tilt, prec, out){
      var x = r * Math.cos(a), y = 0, z = r * Math.sin(a);
      if(tilt){
        var ct = Math.cos(tilt), st = Math.sin(tilt);
        y = -z * st;
        z = z * ct;
      }
      if(prec){
        var cp = Math.cos(prec), sp = Math.sin(prec);
        var x1 = x * cp - z * sp;
        z = x * sp + z * cp;
        x = x1;
      }
      return project(cam, x, y, z, out);
    }
    // 线段按明暗分桶：同一桶攒成一条路径一次描完，省掉上千次 stroke。
    function seg(x1, y1, x2, y2, alpha){
      var k = clamp(Math.round((alpha - LEVELS[0]) / (LEVELS[1] - LEVELS[0])), 0, LEVELS.length - 1);
      buckets[k].push(x1, y1, x2, y2);
    }
    function flush(){
      ctx.lineWidth = 1;
      for(var k = 0; k < buckets.length; k++){
        var list = buckets[k];
        if(!list.length) continue;
        ctx.strokeStyle = ink(LEVELS[k]);
        ctx.beginPath();
        for(var i = 0; i < list.length; i += 4){
          ctx.moveTo(list[i], list[i + 1]);
          ctx.lineTo(list[i + 2], list[i + 3]);
        }
        ctx.stroke();
        list.length = 0;
      }
    }
    function circle(cam, r, tilt, prec, n, base, gain){
      var step = TAU / n, p0 = S0, p1 = S1;
      ringPoint(cam, r, 0, tilt, prec, p0);
      for(var i = 1; i <= n; i++){
        ringPoint(cam, r, i * step, tilt, prec, p1);
        seg(p0.x, p0.y, p1.x, p1.y, base + gain * depth((p0.z + p1.z) / 2));
        var swap = p0; p0 = p1; p1 = swap;
      }
    }
    function ticks(cam, r, len, count, phase, tilt, prec, base, gain){
      var step = TAU / count;
      for(var i = 0; i < count; i++){
        var a = phase + i * step;
        ringPoint(cam, r - len, a, tilt, prec, S0);
        ringPoint(cam, r, a, tilt, prec, S1);
        seg(S0.x, S0.y, S1.x, S1.y, base + gain * depth(S1.z));
      }
    }
    // 一条亮弧：指标越高弧越长。发光的弧另外进辉光层。
    function arc(cam, r, a0, a1, tilt, prec, n, width, alpha, bloom){
      ringPoint(cam, r, a0, tilt, prec, S0);
      ctx.strokeStyle = ink(alpha);
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(S0.x, S0.y);
      var pts = bloom ? [S0.x, S0.y] : null;
      for(var k = 1; k <= n; k++){
        ringPoint(cam, r, a0 + (a1 - a0) * k / n, tilt, prec, S1);
        ctx.lineTo(S1.x, S1.y);
        if(pts) pts.push(S1.x, S1.y);
      }
      ctx.stroke();
      ctx.lineWidth = 1;
      if(pts) glowList.push({type: 'poly', pts: pts, w: width * 2.2});
    }
    // 轮子平面上的一圈，直接描（不进分桶）：给光晕和完成时的光环用。
    function ring(cam, r, n, width, alpha){
      var step = TAU / n;
      ctx.strokeStyle = ink(alpha);
      ctx.lineWidth = width;
      ctx.beginPath();
      ringPoint(cam, r, 0, 0, 0, S0);
      ctx.moveTo(S0.x, S0.y);
      for(var i = 1; i <= n; i++){
        ringPoint(cam, r, i * step, 0, 0, S1);
        ctx.lineTo(S1.x, S1.y);
      }
      ctx.stroke();
      ctx.lineWidth = 1;
    }
    function line(x1, y1, x2, y2, width, alpha){
      ctx.strokeStyle = ink(alpha);
      ctx.lineWidth = width;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.lineWidth = 1;
    }
    function dot(x, y, r, alpha){
      ctx.beginPath();
      ctx.arc(x, y, r, 0, TAU);
      ctx.fillStyle = ink(alpha);
      ctx.fill();
    }
    function stellarDisk(x, y, radius, alpha){
      var size = radius * STAR_TEXTURE_RADIUS / STAR_SURFACE_RADIUS;
      ctx.globalAlpha = alpha;
      ctx.drawImage(photosphere, x - size, y - size, size * 2, size * 2);
      ctx.globalAlpha = 1;
    }

    function drawGuides(){
      var radius = Math.min(W * 0.41, H * 0.36);
      ctx.setLineDash(GUIDE_DASH);
      line(W * 0.085, oy, W * 0.915, oy, 1, 0.17);
      line(ox, H * 0.075, ox, H * 0.92, 1, 0.17);
      ctx.beginPath();
      ctx.arc(ox, oy, radius, 0, TAU);
      ctx.strokeStyle = ink(0.14);
      ctx.stroke();
      ctx.setLineDash(NO_DASH);
      for(var i = 0; i < 4; i++){
        var a = i * TAU / 4, x = Math.cos(a), y = Math.sin(a);
        line(ox + x * (radius - 4), oy + y * (radius - 4), ox + x * (radius + 5), oy + y * (radius + 5), 1, 0.42);
      }
    }

    /* ---- 外圈刻度：一分钟一圈，调用在它结束的那一秒留下刻痕 ---- */
    function drawDial(v, now, spec){
      var cam = v.cam, model = v.model;
      circle(cam, 1.027, 0, 0, spec.seg, 0.09, 0.30);
      circle(cam, 1, 0, 0, spec.seg, 0.28, 0.62);
      circle(cam, 0.91, 0, 0, spec.seg, 0.10, 0.30);
      ticks(cam, 1, 0.038, 60, 0, 0, 0, 0.18, 0.52);
      ticks(cam, 1, 0.077, 12, 0, 0, 0, 0.42, 0.45);
      flush();
      // 四个秒数读数
      ctx.font = '10px ' + pal.mono;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = ink(0.77);
      for(var s = 0; s < 4; s++){
        ringPoint(cam, 1.095, -Math.PI / 2 + s * TAU / 4, 0, 0, S0);
        ctx.fillText(s === 0 ? '00' : String(s * 15), S0.x, S0.y);
      }
      // 刻痕
      var nowSec = Math.floor(now / 1000);
      for(var i = 0; i < DIAL_SECONDS; i++){
        var sec = nowSec - i;
        var b = dialAt(model, sec);
        if(!b || !b.n) continue;
        var a = -Math.PI / 2 + ((sec % DIAL_SECONDS + DIAL_SECONDS) % DIAL_SECONDS) / DIAL_SECONDS * TAU;
        var fade = 1 - i / DIAL_SECONDS;
        var len = 0.05 + 0.13 * taper(b.size, 100, 30000);
        var focused = v.focusAt && Math.floor(v.focusAt / 1000) === sec;
        ringPoint(cam, 1.0, a, 0, 0, S0);
        ringPoint(cam, 1.0 + len, a, 0, 0, S1);
        if(focused){
          line(S0.x, S0.y, S1.x, S1.y, 2.4, 1);
          glowList.push({type: 'line', x1: S0.x, y1: S0.y, x2: S1.x, y2: S1.y, w: 5});
        } else {
          // 失败的刻痕画成双线：和成功的单线一眼分得开。
          if(b.fail && b.fail >= b.n){
            var dx = -(S1.y - S0.y), dy = S1.x - S0.x;
            var offset = 3 / Math.max(1, Math.hypot(dx, dy));
            line(S0.x + dx * offset, S0.y + dy * offset, S1.x + dx * offset, S1.y + dy * offset, 1, 0.25 + 0.65 * fade);
          }
          line(S0.x, S0.y, S1.x, S1.y, 1.6, 0.3 + 0.7 * fade);
        }
      }
      // 指针：此刻在 这一分钟 的哪里
      var secNow = (v.reduceMotion ? nowSec : now / 1000) % DIAL_SECONDS;
      var ang = -Math.PI / 2 + secNow / DIAL_SECONDS * TAU;
      arc(cam, 1.0, ang - 0.42, ang, 0, 0, 18, 3, 0.28, false);
      arc(cam, 1.0, ang - 0.09, ang, 0, 0, 6, 2, 0.95, spec.glow);
      ringPoint(cam, 0.88, ang, 0, 0, S0);
      ringPoint(cam, 1.027, ang, 0, 0, S1);
      line(S0.x, S0.y, S1.x, S1.y, 1.8, 0.98);
      dot(S1.x, S1.y, 2.8, 1);
      glowList.push({type: 'dot', x: S1.x, y: S1.y, r: 19});
    }

    function accountOrbitPoint(v, i, t, point){
      var n = v.accountStars.length, orbit = ACCOUNT_ORBIT;
      var angle = -1.12 + i * TAU / n + t * 0.05;
      ringPoint(v.cam, orbit.r, angle, orbit.tilt, orbit.azimuth, point);
      var slot = TAU * orbit.r * point.q / n;
      point.radius = Math.max(3, Math.min(point.q * 0.052, slot * 0.2, 16));
    }
    function layOutAccountOrbit(v, t, segments){
      var n = v.accountStars.length, orbit = ACCOUNT_ORBIT;
      v.accountStarScreen.length = n;
      if(!n) return;
      circle(v.cam, orbit.r, orbit.tilt, orbit.azimuth, segments, 0.09, 0.29);
      flush();
      for(var i = 0; i < n; i++){
        var point = v.accountStarScreen[i] || {};
        accountOrbitPoint(v, i, t, point);
        v.accountStarScreen[i] = point;
      }
    }

    function drawRoutes(v){
      for(var i = 0; i < v.accountStars.length; i++){
        var fx = v.starFx.get(v.accountStars[i].uid);
        if(!fx || !fx.route) continue;
        var p = v.accountStarScreen[i], dx = p.x - ox, dy = p.y - oy;
        var cx = ox + dx * 0.53 - dy * 0.17, cy = oy + dy * 0.53 + dx * 0.17;
        var fade = ctx.createLinearGradient(ox, oy, p.x, p.y);
        fade.addColorStop(0, ink(0.05));
        fade.addColorStop(0.55, ink(0.32 + 0.25 * fx.route));
        fade.addColorStop(1, ink(0.08));
        ctx.strokeStyle = fade;
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(ox, oy);
        ctx.quadraticCurveTo(cx, cy, p.x, p.y);
        ctx.stroke();
        ctx.lineWidth = 1;
        var progress = 1 - fx.route, remaining = fx.route;
        var x = remaining * remaining * ox + 2 * remaining * progress * cx + progress * progress * p.x;
        var y = remaining * remaining * oy + 2 * remaining * progress * cy + progress * progress * p.y;
        dot(x, y, 2.4, 0.92);
        glowList.push({type: 'dot', x: x, y: y, r: 11});
      }
    }

    function drawAccountStars(v){
      for(var i = 0; i < v.accountStars.length; i++){
        var star = v.accountStars[i], p = v.accountStarScreen[i];
        var fx = v.starFx.get(star.uid) || NOFX;
        var r = p.radius, x = p.x, y = p.y;
        var busy = star.state === 'busy';
        var lit = busy || star.state === 'ok' || star.state === 'cool';
        if(lit){
          var light = busy ? 1 : star.state === 'ok' ? 0.84 : 0.35;
          stellarDisk(x, y, r * (busy ? 1.06 : 1), light);
        }
        if(busy || star.state === 'cool' || !lit || fx.flare){
          var alpha = star.state === 'ok' ? 0.62 * fx.flare : busy ? 0.52 : star.state === 'off' ? 0.26 : 0.62;
          var ringRadius = r * (1.34 + 0.68 * (fx.flare ? 1 - fx.flare : 0));
          if(star.state === 'cool') ctx.setLineDash(COOL_DASH);
          ctx.beginPath();
          ctx.arc(x, y, ringRadius, 0, star.state === 'err' ? TAU * 0.81 : TAU);
          ctx.strokeStyle = ink(alpha);
          ctx.stroke();
          ctx.setLineDash(NO_DASH);
        }
        if(!lit){
          ctx.beginPath();
          ctx.arc(x, y, r * 0.74, 0, TAU);
          ctx.strokeStyle = ink(star.state === 'err' ? 0.48 : 0.21);
          ctx.stroke();
        }
        hits.push({x: x, y: y, r: r + 6, kind: 'account-star', ref: star});
      }
    }

    /* ---- 调用星 ---- */
    // 星点从外圈进入等待轨道，绑定账号后再转向恒星。拖尾由同一条轨迹回算。
    function smoothPhase(t){
      t = clamp01(t);
      return t * t * (3 - 2 * t);
    }
    // 两端都在运动。偏移沿连线的法向展开，又在交接处收回，保留两侧的切向速度。
    function blendFlight(out, from, toX, toY, progress, bend){
      var u = smoothPhase(progress), arc = bend * 4 * u * (1 - u);
      var dx = toX - from.x, dy = toY - from.y;
      out.x = from.x + dx * u - dy * arc;
      out.y = from.y + dy * u + dx * arc;
    }
    // 保存一小段世界坐标轨迹。即使转场中再次换绑，也无需保留更早的请求对象。
    function captureFlight(v, call, now){
      var points = [], cam = v.cam, screen = {};
      var cy = Math.cos(cam.yaw), sy = Math.sin(cam.yaw);
      var cp = Math.cos(cam.pitch), sp = Math.sin(cam.pitch);
      for(var i = 0; i < TIERS[2].trail; i++){
        sparkScreen(v, call, now - i * TRAIL_STEP_MS, screen);
        var q = cam.focal * scale / Math.max(0.2, cam.dist - screen.z);
        var x1 = (screen.x - ox) / q, y2 = (oy - screen.y) / q;
        var z1 = screen.z * cp - y2 * sp;
        points.push({x: x1 * cy + z1 * sy, y: y2 * cp + screen.z * sp, z: z1 * cy - x1 * sy});
      }
      return {at: now, points: points};
    }
    function departurePoint(cam, flight, sample, out){
      var points = flight.points, elapsed = sample - flight.at;
      var index = clamp(-elapsed / TRAIL_STEP_MS, 0, points.length - 1);
      var i = Math.min(Math.floor(index), points.length - 2);
      var a = points[i], b = points[i + 1];
      // 事件前重放拖尾；事件后沿入射切线短暂滑行，速度逐渐衰减。
      var u = elapsed <= 0 ? index - i : Math.expm1(-elapsed / 350) * 350 / TRAIL_STEP_MS;
      project(cam, a.x + (b.x - a.x) * u, a.y + (b.y - a.y) * u, a.z + (b.z - a.z) * u, out);
      return out;
    }
    function sparkScreen(v, call, tms, out){
      tms = Math.max(tms, call.t0);
      var age = v.reduceMotion ? 0 : (tms - call.t0) / 1000;
      var phase = v.reduceMotion ? 1 : clamp01(age / 2.8);
      var entered = smoothPhase(phase);
      var radius = 1 + (RING_R[HOLD_RING] - 1) * entered;
      var prec = precOf(HOLD_RING, artTime(v, tms));
      var angle = call.phi - precOf(HOLD_RING, artTime(v, call.t0)) + age * 0.42;
      ringPoint(v.cam, radius, angle, RING_TILT[HOLD_RING] * entered, prec, out);
      var j = call.account != null ? v.accountStarIndex.get(call.account) : undefined;
      var transfer = v.reduceMotion ? 1 : (tms - (call.boundAt || call.t0)) / ACCOUNT_TRANSFER_MS;
      var targetX = out.x, targetY = out.y, targetZ = out.z;
      if(j !== undefined){
        var star = accountSample;
        accountOrbitPoint(v, j, artTime(v, tms), star);
        var theta = call.phi + age * 0.9, orbit = star.radius + 11;
        targetX = star.x + Math.cos(theta) * orbit;
        targetY = star.y + Math.sin(theta) * orbit * 0.78;
        targetZ = star.z;
      }
      if(call.departure && transfer < 1){
        departurePoint(v.cam, call.departure, tms, out);
        if(transfer <= 0) return out;
      }
      blendFlight(out, out, targetX, targetY, transfer, 0.18);
      out.z += (targetZ - out.z) * smoothPhase(transfer);
      return out;
    }

    function drawSparkLabel(label){
      var name = String(label.model || '').replace(/^.*\//, '');
      if(name.length > 22) name = name.slice(0, 21) + '…';
      if(!name) return;
      ctx.font = (W < 540 ? '9px ' : '10px ') + pal.mono;
      var width = ctx.measureText(name).width;
      // 每个名称以自己的星点为锚，只在画布边缘限制位置。
      var x = clamp(label.x + 19, 8, Math.max(8, W - width - 8));
      var y = clamp(label.y - 16, 10, H - 10);
      line(label.x, label.y, clamp(label.x, x - 4, x + width + 4), y, 0.9, 0.36);
      ctx.save();
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      ctx.lineWidth = 3;
      ctx.strokeStyle = pal.dark ? 'rgba(5,5,5,.92)' : 'rgba(238,238,238,.92)';
      ctx.strokeText(name, x, y);
      ctx.fillStyle = ink(label.alpha);
      ctx.fillText(name, x, y);
      ctx.restore();
    }

    function beginSparkTrail(from, to, flash){
      var trail = ctx.createLinearGradient(from.x, from.y, to.x, to.y);
      trail.addColorStop(0, ink(0));
      trail.addColorStop(0.55, ink(0.24 + 0.2 * flash));
      trail.addColorStop(1, ink(0.78 + 0.19 * flash));
      ctx.strokeStyle = trail;
      ctx.lineWidth = 1.5 + 0.65 * flash;
      ctx.beginPath();
      ctx.moveTo(from.x, from.y);
    }

    function drawSparks(v, now, spec){
      var calls = [];
      v.model.live.forEach(function(c){ calls.push(c); });
      if(!calls.length) return;
      calls.sort(function(p, q){ return q.t0 - p.t0; });      // newest first: they get the labels
      var p0 = {x: 0, y: 0}, p1 = {x: 0, y: 0};
      for(var i = 0; i < calls.length; i++){
        var call = calls[i];
        var flash = call.flash || 0;
        var size = 2.1 + 1.7 * taper(call.chunks, 3, 120);
        sparkScreen(v, call, now, p1);
        // 拖尾从旧位置渐亮到星尖。
        if(!v.reduceMotion){
          sparkScreen(v, call, now - (spec.trail - 1) * TRAIL_STEP_MS, p0);
          beginSparkTrail(p0, p1, flash);
          for(var k = spec.trail - 2; k > 0; k--){
            sparkScreen(v, call, now - k * TRAIL_STEP_MS, p0);
            ctx.lineTo(p0.x, p0.y);
          }
          ctx.lineTo(p1.x, p1.y);
          ctx.stroke();
        }
        dot(p1.x, p1.y, size + flash * 0.7, 1);
        glowList.push({type: 'dot', x: p1.x, y: p1.y, r: 10 + flash * 9});
        hits.push({x: p1.x, y: p1.y, r: size + 6, kind: 'spark', ref: call});
        // 最新的请求留在画面上，其余可在右栏或悬停查看。
        if(i < (W < 540 ? 2 : 4) && (v.reduceMotion || now - call.t0 >= 1150)){
          activeLabels.push({model: call.model || call.route, x: p1.x, y: p1.y, alpha: 0.96});
        }
      }
    }
    // 星尖和拖尾共用轨迹。用当前环速回推短暂的采样窗口，转入环轨时保留原来的速度。
    function finishedPoint(v, call, now, sample, out, origin){
      var flight = call.arrival && call.arrival.finishFlight;
      var lane = call.lane, age = sample - (flight ? flight.at : call.t);
      if(call.arrival && age < 0){
        if(flight) departurePoint(v.cam, flight, sample, out);
        else sparkScreen(v, call.arrival, sample, out);
        return;
      }
      var inward = smoothPhase(orbitReturnProgress(call.t, sample));
      var speed = v.signals[lane] ? v.signals[lane].speed : 0;
      var phase = call.phi + v.spin[lane] + (sample - now) * speed / 1000;
      phase += (lane % 2 ? -1 : 1) * 1.8 * inward;
      ringPoint(v.cam, RING_R[lane] * (1 - inward), phase, RING_TILT[lane],
                precOf(lane, artTime(v, sample)), out);
      if(!call.arrival || v.reduceMotion || (call.joinMs && age >= call.joinMs)) return;
      if(flight) departurePoint(v.cam, flight, sample, origin);
      else sparkScreen(v, call.arrival, call.t, origin);
      if(!call.joinMs){
        var refRadius = scale * v.cam.focal / v.cam.dist;
        var radii = Math.hypot(out.x - origin.x, out.y - origin.y) / refRadius;
        call.joinMs = Math.max(ORBIT_JOIN_MIN_MS, radii * ORBIT_JOIN_MS_PER_RADIUS);
      }
      blendFlight(out, origin, out.x, out.y, age / call.joinMs, lane % 2 ? -0.15 : 0.15);
    }

    function drawFinishedOrbits(v, now, spec){
      var finished = v.model.recent;
      var point = {}, tail = {}, origin = {}, pulse = 0;
      var orbitLabelLimit = W < 540 ? 4 : 10;
      var trailMs = (spec.trail - 1) * TRAIL_STEP_MS;
      for(var i = finished.length - 1; i >= 0; i--){
        var call = finished[i], flight = call.arrival && call.arrival.finishFlight;
        var age = Math.max(0, now - (flight ? flight.at : call.t));
        var progress = orbitReturnProgress(call.t, now);
        if(progress >= 1 || (progress > 0 && v.reduceMotion)) continue;
        finishedPoint(v, call, now, now, point, origin);
        var joining = call.arrival && !v.reduceMotion && age < call.joinMs + trailMs;
        var flash = joining ? (call.arrival.flash || 0) * clamp01(1 - age / 330) : 0;
        if(!joining) call.arrival = null;
        if(!v.reduceMotion && (joining || progress > 0 || finished.length - i <= spec.orbitTrails)){
          finishedPoint(v, call, now, now - trailMs, tail, origin);
          beginSparkTrail(tail, point, flash);
          for(var j = 1; j < 5; j++){
            finishedPoint(v, call, now, now - trailMs * (1 - j / 5), tail, origin);
            ctx.lineTo(tail.x, tail.y);
          }
          ctx.lineTo(point.x, point.y);
          ctx.stroke();
          ctx.lineWidth = 1;
        }

        var light = 0.52 + 0.34 * depth(point.z);
        if(call.ok || progress > 0){
          dot(point.x, point.y, progress > 0 ? 2.6 : 1.75, light);
        } else {
          ctx.beginPath();
          ctx.arc(point.x, point.y, 2.55, 0, TAU);
          ctx.strokeStyle = ink(light);
          ctx.stroke();
        }
        if(progress > 0.65) pulse = Math.max(pulse, (progress - 0.65) / 0.35);
        if(progress < 0.9 && orbitLabels.length < orbitLabelLimit && call.model){
          orbitLabels.push({model: call.model, x: point.x, y: point.y, alpha: 0.84 - progress * 0.24});
        }
        if(v.mouse.over && Math.abs(v.mouse.x - point.x) <= 7 && Math.abs(v.mouse.y - point.y) <= 7){
          hits.push({x: point.x, y: point.y, r: 7, kind: 'finished-spark', ref: call});
        }
      }
      return pulse;
    }
    function drawCore(v, t){
      var activity = taper(v.model.live.size, 0.5, 16);
      var q = scale * v.cam.focal / v.cam.dist;
      var r = q * (0.113 + 0.022 * activity) * (1 + 0.15 * v.pulse);
      ring(v.cam, 0.175 + 0.031 * activity, 64, 1.2, 0.53);
      ring(v.cam, 0.193 + 0.031 * activity, 64, 1, 0.21);
      var turn = t * 0.16;
      arc(v.cam, 0.239, turn, turn + TAU * 0.27, 0.42, 0.85, 32, 1.2, 0.61, false);
      arc(v.cam, 0.239, turn + Math.PI, turn + TAU * 0.77, 0.42, 0.85, 32, 1.2, 0.61, false);
      var flare = ctx.createLinearGradient(ox - r * 4.9, oy, ox + r * 4.9, oy);
      flare.addColorStop(0, ink(0));
      flare.addColorStop(0.38, ink(pal.dark ? 0.38 : 0.22));
      flare.addColorStop(0.5, ink(0.86));
      flare.addColorStop(0.62, ink(pal.dark ? 0.38 : 0.22));
      flare.addColorStop(1, ink(0));
      ctx.fillStyle = flare;
      ctx.fillRect(ox - r * 4.9, oy - 0.6, r * 9.8, 1.2);
      stellarDisk(ox, oy, r, 1);
    }
    function renderGlow(){
      if(!glow.width || !glow.height) return;
      gctx.setTransform(1, 0, 0, 1, 0, 0);
      gctx.clearRect(0, 0, glow.width, glow.height);
      gctx.setTransform(dpr / 4, 0, 0, dpr / 4, 0, 0);
      var paint = pal.dark ? '#ffffff' : '#000000';
      var rgb = pal.dark ? '255,255,255' : '0,0,0';
      gctx.strokeStyle = paint;
      gctx.fillStyle = paint;
      gctx.lineCap = 'round';
      for(var i = 0; i < glowList.length; i++){
        var g = glowList[i];
        if(g.type === 'dot'){
          // 低分辨率画布放大只带来几个像素的过渡，光晕会像一块灰盘。用径向
          // 渐变让亮度从中心真正渐隐到边缘。
          var grad = gctx.createRadialGradient(g.x, g.y, 0, g.x, g.y, Math.max(1, g.r));
          grad.addColorStop(0, 'rgba(' + rgb + ',0.9)');
          grad.addColorStop(0.3, 'rgba(' + rgb + ',0.38)');
          grad.addColorStop(1, 'rgba(' + rgb + ',0)');
          gctx.fillStyle = grad;
          gctx.beginPath();
          gctx.arc(g.x, g.y, Math.max(1, g.r), 0, TAU);
          gctx.fill();
          gctx.fillStyle = paint;
        } else if(g.type === 'line'){
          gctx.lineWidth = g.w;
          gctx.beginPath();
          gctx.moveTo(g.x1, g.y1);
          gctx.lineTo(g.x2, g.y2);
          gctx.stroke();
        } else {
          gctx.lineWidth = g.w;
          gctx.beginPath();
          gctx.moveTo(g.pts[0], g.pts[1]);
          for(var k = 2; k < g.pts.length; k += 2) gctx.lineTo(g.pts[k], g.pts[k + 1]);
          gctx.stroke();
        }
      }
      // 暗底上用「叠加」把亮处晕开；纸底上没有更亮的白，改用「正片叠底」把墨晕开。
      ctx.save();
      ctx.globalCompositeOperation = pal.dark ? 'lighter' : 'multiply';
      ctx.globalAlpha = pal.dark ? 0.5 : 0.32;
      ctx.drawImage(glow, 0, 0, W, H);
      ctx.restore();
    }

    function draw(v, now){
      var spec = TIERS[tier], t = artTime(v, now), cam = v.cam;
      hits.length = 0;
      glowList.length = 0;
      activeLabels.length = orbitLabels.length = 0;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      ctx.lineCap = 'butt';
      drawGuides();
      // 背景远星比实时星点更小、更暗。
      for(var i = 0; i < spec.stars && i < stars.length; i++){
        var s = stars[i];
        var parallax = 6 + 17 * s.depth;
        ctx.fillStyle = ink(s.a * (pal.dark ? 1 : 0.62));
        ctx.fillRect(s.x * W + Math.sin(cam.yaw) * parallax,
                     s.y * H + Math.sin(cam.pitch) * parallax, s.r, s.r);
      }
      // 从远到近分层描环架，轮廓留出中心和恒星的视觉焦点。
      var mountSeg = Math.round(spec.seg * 0.75);
      var axis = t * 0.014 + 0.82;
      circle(cam, 1.14, 0.91, axis, mountSeg, 0.04, 0.39);
      circle(cam, 1.17, 0.91, axis, mountSeg, 0.03, 0.22);
      circle(cam, 1.14, 1.17, -t * 0.009 + 2.48, mountSeg, 0.04, 0.28);
      ticks(cam, 1.14, 0.032, 48, 0, 0.91, axis, 0.03, 0.25);
      flush();
      drawDial(v, now, spec);
      // 七重环
      var signals = v.signals || [];
      for(var j = 0; j < RING_COUNT; j++){
        var prec = precOf(j, t);
        circle(cam, RING_R[j], RING_TILT[j], prec, spec.seg, 0.075, j % 2 ? 0.32 : 0.44);
        ticks(cam, RING_R[j], 0.022, 26 + j * 8, v.spin[j], RING_TILT[j], prec, 0.05, 0.27);
      }
      flush();
      for(var k = 0; k < RING_COUNT; k++){
        var value = signals[k] ? signals[k].value : 0;
        if(value > 0.02){
          arc(cam, RING_R[k], v.spin[k], v.spin[k] + value * TAU * 0.7, RING_TILT[k], precOf(k, t), 28, 1.7, 0.78, spec.glow);
        }
      }
      layOutAccountOrbit(v, t, mountSeg);
      drawRoutes(v);
      v.pulse = Math.max(v.pulse, drawFinishedOrbits(v, now, spec));
      drawCore(v, t);
      drawAccountStars(v);
      drawSparks(v, now, spec);
      if(spec.glow) renderGlow();
      activeLabels.forEach(drawSparkLabel);
      orbitLabels.forEach(drawSparkLabel);
    }
    function pick(x, y){
      for(var i = hits.length - 1; i >= 0; i--){
        var h = hits[i];
        if(Math.abs(x - h.x) <= h.r && Math.abs(y - h.y) <= h.r) return h;
      }
      return null;
    }
    return {resize: resize, draw: draw, pick: pick, captureFlight: captureFlight, setPalette: setPalette, setTier: setTier, tier: function(){ return tier; }};
  }

  /* ==================================================================
     控制器：把模型、渲染器和流接到页面上（只在浏览器里运行）
     ================================================================== */
  var view = null, renderer = null, feed = null, rafId = 0, pollTimer = null;
  var running = false, paused = false, seeded = false, wired = false, observer = null;
  var lastFrame = 0, drawAt = 0, hudAt = 0, ledgerAt = 0, ledgerDirty = true, tipAt = 0;
  var feedState = 'paused', snapshotReady = false, legendKey = '';
  var tier = 2, tierMax = 2, slow = 0, fast = 0;
  var dragging = false, dragX = 0, dragY = 0, focusRow = null, ledgerPress = 0;
  var activeMarkup = '';
  var CANVAS_OK = null, REDUCE = null;
  var REST_VIEW = {yaw: -0.62, pitch: 0.78, dist: 3.32};

  function byId(id){ return document.getElementById(id); }
  function escapeHtml(s){ return typeof esc === 'function' ? esc(String(s == null ? '' : s)) : String(s == null ? '' : s); }
  function setText(id, value){ var el = byId(id); if(el && el.textContent !== value) el.textContent = value; }
  function skinOn(){ try { return document.documentElement.getAttribute('data-skin') === SKIN; } catch(e){ return false; } }
  function onOverview(){
    try {
      if(typeof window.nextCurrentTab === 'function') return window.nextCurrentTab() === 'overview';
      return typeof currentMainTab !== 'undefined' && currentMainTab === 'overview';
    } catch(e){
      return false;
    }
  }
  function panelReady(){
    try { return typeof PANEL_READY === 'undefined' || !!PANEL_READY; } catch(e){ return false; }
  }
  function canvasWorks(){
    if(CANVAS_OK === null){
      try {
        var c = document.createElement('canvas');
        CANVAS_OK = !!(c && typeof c.getContext === 'function' && c.getContext('2d')
                       && typeof window.requestAnimationFrame === 'function');
      } catch(e){
        CANVAS_OK = false;       // 测试夹具里的假 canvas 没有 getContext：读一下就抛
      }
    }
    return CANVAS_OK;
  }
  function reduceMotion(){
    if(REDUCE === null){
      try { REDUCE = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch(e){ REDUCE = false; }
    }
    return REDUCE;
  }
  function makeView(){
    return {
      model: createModel(), cam: Object.assign({focal: 1.9}, REST_VIEW), target: Object.assign({}, REST_VIEW),
      spin: [0, 0.6, 1.1, 1.7, 2.3, 2.9, 3.5], pulse: 0, idleFor: 0,
      accountStars: [], accountStarIndex: new Map(), accountStarScreen: [], starFx: new Map(), overflow: 0,
      focusAt: 0, mouse: {x: 0, y: 0, over: false},
      reduceMotion: reduceMotion(), signals: [], metrics: null
    };
  }
  function readPalette(){
    var out = {ink: '242,242,242', dark: true, mono: 'monospace'};
    try {
      var cs = window.getComputedStyle(byId('sanctumStage'));
      out.ink = (cs.getPropertyValue('--sct-ink-rgb') || '').trim() || out.ink;
      out.mono = (cs.getPropertyValue('--sct-mono') || '').trim() || out.mono;
      out.dark = document.documentElement.getAttribute('data-theme') !== 'light';
    } catch(e){}
    return out;
  }
  function sync(){
    var home = skinOn() && onOverview() && panelReady();
    if(!home && isFullscreen()) leaveFullscreen();
    var want = home && !document.hidden;
    if(want && !running) start();
    else if(!want && running) stop();
  }
  function isFullscreen(){
    return (document.fullscreenElement != null && document.fullscreenElement === byId('pageOverview'))
      || document.documentElement.classList.contains('sanctum-expanded');
  }
  function syncFullscreenButton(){
    var button = byId('sanctumFullscreenBtn');
    if(!button) return;
    var expanded = isFullscreen();
    button.setAttribute('aria-pressed', expanded ? 'true' : 'false');
    setText('sanctumFullscreenLabel', textOf(langNow(), expanded ? 'exitFullscreen' : 'fullscreen'));
  }
  function leaveFullscreen(){
    document.documentElement.classList.remove('sanctum-expanded');
    if(document.fullscreenElement != null && document.fullscreenElement === byId('pageOverview')){
      document.exitFullscreen().catch(function(){});
    }
    syncFullscreenButton();
  }
  async function toggleFullscreen(){
    if(isFullscreen()){ leaveFullscreen(); return; }
    var overview = byId('pageOverview');
    if(!overview || !skinOn() || !onOverview() || !panelReady() || document.fullscreenElement) return;
    if(typeof overview.requestFullscreen === 'function'){
      try {
        await overview.requestFullscreen();
        if(!onOverview() || !panelReady()) leaveFullscreen();
        return;
      } catch(e){}   // 内嵌或浏览器禁止原生全屏时，扩展到当前视口。
    }
    if(onOverview() && panelReady()){
      document.documentElement.classList.add('sanctum-expanded');
      syncFullscreenButton();
    }
  }
  function resize(){
    if(!renderer) return;
    var viewport = byId('sanctumViewport');
    if(!viewport) return;
    var rect = viewport.getBoundingClientRect();
    renderer.resize(Math.round(rect.width), Math.round(rect.height),
                    Math.min([1.25, 1.5, 2][tier], window.devicePixelRatio || 1));
    redrawPaused();
  }
  function redrawPaused(){
    if(running && paused && renderer && drawAt) renderer.draw(view, drawAt);
  }
  function start(){
    var scene = byId('sanctumScene'), canvas = byId('sanctumCanvas');
    if(!scene || !canvas) return;
    running = true;
    feedState = 'connecting';
    snapshotReady = false;
    ledgerDirty = true;
    if(!view) view = makeView();
    view.reduceMotion = reduceMotion();
    var draw = canvasWorks();
    if(draw && !renderer){
      try { renderer = createRenderer(canvas, function(){ return document.createElement('canvas'); }); }
      catch(e){ renderer = null; draw = false; }
    }
    scene.setAttribute('data-live', draw ? '1' : '0');
    var lang = langNow();
    setText('sanctumFallback', textOf(lang, draw ? 'starting' : 'unsupported'));
    if(renderer){
      tierMax = Math.min(window.innerWidth || 1280, window.innerHeight || 720) < 700 ? 1 : 2;
      tier = tierMax;
      // 停着的时候换过明暗，观察者会跳过：每次启动都重新取一次墨 / 纸。
      renderer.setPalette(readPalette());
      applyTier();
      wireCanvas(canvas);
      resize();
    }
    renderTexts();
    seed();
    if(!wired){ wired = true; wirePanels(); watchRoot(); }
    connectFeed();
    if(pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(fallbackPoll, 5000);
    lastFrame = 0;
    hudAt = 0;
    if(!rafId) rafId = requestAnimationFrame(frame);
  }
  function stop(){
    running = false;
    dragging = false;
    if(rafId){ cancelAnimationFrame(rafId); rafId = 0; }
    if(feed){ feed.stop(); feed = null; }
    if(pollTimer){ clearInterval(pollTimer); pollTimer = null; }
    feedState = 'paused';
    renderFeed();
    hideTip();
  }
  function connectFeed(){
    feed = createFeed({
      url: '/usage/events',
      headers: function(){ return typeof authHeaders === 'function' ? authHeaders() : {}; },
      onFrame: onFrame,
      onState: onFeedState,
      onError: function(err){ console.warn('[sanctum] live stream:', err); }
    });
    feed.start();
  }
  function applyTier(){
    if(!renderer) return;
    renderer.setTier(tier);
    resize();
  }
  // 画质自调：连着 90 帧吃紧就降一档；富余很久再升回去，顶到这台设备的起点。
  function govern(rawMs){
    if(rawMs > 26) slow = Math.min(120, slow + 1); else slow = Math.max(0, slow - 1);
    if(rawMs < 13) fast++; else fast = 0;
    if(slow > 90 && tier > 0){ tier--; slow = 0; fast = 0; applyTier(); }
    else if(fast > 900 && tier < tierMax){ tier++; fast = 0; applyTier(); }
  }
  function frame(){
    if(!running){ rafId = 0; return; }        // stop() cancels the loop; this covers the race
    rafId = requestAnimationFrame(frame);
    var now = Date.now();
    var raw = lastFrame ? now - lastFrame : 16;
    lastFrame = now;
    govern(raw);
    var dt = Math.min(0.1, raw / 1000);
    stepView(dt, now);
    if(renderer && !paused){
      drawAt = now;
      renderer.draw(view, now);
    }
    if(now - hudAt > 250){ hudAt = now; renderHud(now); }
    if(ledgerDirty && now - ledgerAt > 120){ ledgerAt = now; ledgerDirty = false; renderLedger(now); }
    if(renderer && !paused && view.mouse.over && now - tipAt > 80){ tipAt = now; renderTip(); }
  }
  function stepView(dt, now){
    var v = view, cam = v.cam, tg = v.target;
    v.metrics = metrics(v.model, now);
    if(paused) return;
    if(!dragging && !v.reduceMotion){
      v.idleFor += dt;
      if(v.idleFor > 4) tg.yaw += 0.03 * dt;        // 没人动的时候慢慢自转
    }
    var ease = v.reduceMotion ? 1 : Math.min(1, dt * 9);
    cam.yaw += (tg.yaw - cam.yaw) * ease;
    cam.pitch += (tg.pitch - cam.pitch) * ease;
    cam.dist += (tg.dist - cam.dist) * ease;
    var targets = ringSignals(v.metrics);
    // 读数即时更新，环速用约一秒的时间常数跟上负载变化。
    var blend = 1 - Math.exp(-Math.max(0, dt));
    for(var i = 0; i < RING_COUNT; i++){
      var target = targets[i], previous = v.signals[i];
      target.speed *= 0.55;
      if(previous) target.speed = previous.speed + (target.speed - previous.speed) * blend;
      if(!v.reduceMotion) v.spin[i] += target.speed * dt;
    }
    v.signals = targets;
    v.pulse = Math.max(0, v.pulse - dt * 2.2);
    v.model.live.forEach(function(c){ c.flash = Math.max(0, (c.flash || 0) - dt * 3); });
    v.starFx.forEach(function(fx, uid){
      fx.route = Math.max(0, fx.route - dt * 1.4);
      fx.flare = Math.max(0, fx.flare - dt * 1.8);
      if(!fx.route && !fx.flare) v.starFx.delete(uid);
    });
  }
  function onFrame(f){
    var now = Date.now();
    var call = f && f.id ? view.model.live.get(f.id) : null;
    // 在模型覆盖账号或移除在途对象之前，取到旧轨迹的最后一段。
    if(call && renderer && !view.reduceMotion && !paused){
      if(f.type === 'bind' && f.account && String(f.account) !== call.account){
        call.departure = renderer.captureFlight(view, call, now);
      } else if(f.type === 'finish'){
        call.finishFlight = renderer.captureFlight(view, call, now);
      }
    }
    var liveBefore = view.model.live.size;
    var kind = apply(view.model, f, now);
    if(kind === 'snapshot') snapshotReady = true;
    // 列表只在内容真的变了的时候重画。进度帧半秒一帧，跟着它重画会把鼠标
    // 正指着的那一行换掉。
    if(kind === 'snapshot' || kind === 'start' || kind === 'finish'
       || (kind === 'live' && view.model.live.size > liveBefore)) ledgerDirty = true;
    if(kind === 'finish'){
      var ok = outcomeOf(f.row) === 'completed';
      if(call && call.account && !ok && !view.reduceMotion && !paused){
        var fx = view.starFx.get(call.account) || {route: 0, flare: 0};
        fx.flare = 1;
        view.starFx.set(call.account, fx);
      }
      ledgerDirty = true;
    } else if(kind === 'bind' && f.account && !view.reduceMotion && !paused){
      if(call && call.boundAt === now){
        view.starFx.set(f.account, {route: 1, flare: 0});
      }
    }
  }
  function onFeedState(name){
    if(name === 'unauthorized'){
      // 会话真失效：闸门已经出来了，这里只收摊。
      if(feed){ feed.stop(); feed = null; }
      stop();
      if(typeof panelSessionLost === 'function') panelSessionLost();
      return;
    }
    if(name === 'reset') snapshotReady = false;
    feedState = name === 'reset' ? 'retry' : name;
    renderFeed();
  }
  async function fallbackPoll(){
    // 流没连上时每 5 秒读一次请求列表顶上那几行，画面不至于停摆。
    if(!running || feedState === 'live' || typeof getJSON !== 'function') return;
    try {
      var data = await getJSON('/usage/recent?limit=40&realm=all');
      if(!running || !data || !Array.isArray(data.rows)) return;
      if(ingestRecent(view.model, data.rows, Date.now())) ledgerDirty = true;
      if(feedState !== 'live'){ feedState = 'poll'; renderFeed(); }
    } catch(e){ /* 这一轮读不到就算了：流客户端自己会重连 */ }
  }
  function seed(){
    // 画面一开始不该是空的：先用现有请求列表刚取到的那批行垫底，不多发请求。
    if(seeded || !view) return;
    if(typeof RECENT_RENDER === 'undefined' || !RECENT_RENDER || !Array.isArray(RECENT_RENDER.rows)) return;
    seeded = true;
    if(ingestRecent(view.model, RECENT_RENDER.rows, Date.now())) ledgerDirty = true;
  }
  function renderTexts(){
    var lang = langNow();
    setText('sanctumLedgerTitle', textOf(lang, 'ledger'));
    setText('sanctumFoot', textOf(lang, 'foot'));
    setText('sanctumHint', textOf(lang, 'hint'));
    setText('sanctumPauseBtn', textOf(lang, paused ? 'resume' : 'pause'));
    setText('sanctumResetBtn', textOf(lang, 'resetView'));
    syncFullscreenButton();
    var stage = byId('sanctumStage'), canvas = byId('sanctumCanvas'), list = byId('sanctumLedger');
    var active = byId('sanctumActiveFlow');
    if(stage) stage.setAttribute('aria-label', textOf(lang, 'stage'));
    if(canvas) canvas.setAttribute('aria-label', textOf(lang, 'canvas'));
    if(active) active.setAttribute('aria-label', textOf(lang, 'active_label'));
    if(list) list.setAttribute('role', 'list');
    ledgerDirty = true;
    renderFeed();
  }
  function renderFeed(){
    var el = byId('sanctumFeed');
    if(!el) return;
    var lang = langNow();
    var key = feedState === 'live' ? 'feed_live'
      : (feedState === 'poll' ? 'feed_poll'
      : (feedState === 'paused' ? 'feed_paused'
      : (feedState === 'connecting' ? 'feed_connecting' : 'feed_retry')));
    el.textContent = textOf(lang, key).toUpperCase();
    el.className = 'sct-feed' + (feedState === 'live' ? ' is-live' : '');
  }
  function renderHud(now){
    if(!view) return;
    seed();
    var lang = langNow();
    var m = view.metrics || metrics(view.model, now);
    var liveReady = feedState === 'live' && snapshotReady;
    var recentReady = liveReady || feedState === 'poll';
    var credits = m.creditPerSec > 0 ? m.creditPerSec.toFixed(2) : '0';
    if(m.creditPerSec > 0 && m.creditPerSec < 0.01) credits = '<0.01';
    var vals = [
      recentReady ? compact(m.perMin) : '—',
      liveReady ? String(m.live) : '—',
      recentReady ? compact(m.tokIn) : '—',
      recentReady ? compact(m.tokOut) : '—',
      recentReady && m.okD ? Math.round(m.okRate * 1000) / 10 + '%' : '—',
      recentReady && m.ttft ? Math.round(m.ttft) + 'ms' : '—',
      recentReady ? credits : '—'
    ];
    var legend = byId('sanctumLegend');
    var metricKey = lang + '|' + vals.join('|');
    if(legend && legendKey !== metricKey){
      legendKey = metricKey;
      legend.innerHTML = LEGEND.map(function(key, i){
        var hint = fill(lang, key + '_hint', {dial: DIAL_SECONDS, rate: RATE_WINDOW, ok: OK_WINDOW, ttft: TTFT_WINDOW});
        return '<div class="sct-legend-item" title="' + escapeHtml(hint) + '"><dt class="sct-legend-label"><span class="sct-legend-numeral" aria-hidden="true">'
          + NUMERAL[i] + '</span>' + escapeHtml(textOf(lang, key))
          + '</dt><dd class="sct-legend-value">' + escapeHtml(vals[i]) + '</dd></div>';
      }).join('');
    }
    renderActiveFlow(lang);
    var pack = accountStarsOf(sanctumAccounts(), view.model);
    view.accountStars = pack.stars;
    view.overflow = pack.overflow;
    view.accountStarIndex = new Map(pack.stars.map(function(star, index){ return [star.uid, index]; }));
  }
  function renderActiveFlow(lang){
    var box = byId('sanctumActiveFlow');
    if(!box) return;
    var calls = Array.from(view.model.live.values());
    var markup = calls.slice(-4).reverse().map(function(call){
      var streaming = call.chunks > 0;
      var model = call.model || textOf(lang, 'active_unnamed');
      var label = textOf(lang, streaming ? 'active_streaming' : call.account ? 'active_upstream' : 'active_queued');
      return '<div class="sct-active-row' + (streaming ? ' is-streaming' : '') + '" role="listitem">'
        + '<span class="sct-active-model" title="' + escapeHtml(model) + '">' + escapeHtml(model) + '</span>'
        + '<span class="sct-active-state">' + escapeHtml(label) + '</span></div>';
    }).join('');
    if(calls.length > 4){
      markup += '<div class="sct-active-state" role="listitem">'
        + escapeHtml(fill(lang, 'active_more', {n: calls.length - 4})) + '</div>';
    }
    if(markup !== activeMarkup){
      activeMarkup = markup;
      box.innerHTML = markup;
      box.hidden = !markup;
    }
  }
  // 调用序列：新的在前。多数时候只是顶上多了几行，所以已经画出来的行原地保留，
  // 只把新行插到最前——整块重建会把鼠标正指着的行换掉，按下和抬起就落在不同的
  // 行上。行和条目靠 data-key 对应，不靠下标：下标会在两次重画之间漂移。
  // 对不上（换了语言、重置过）才整块重画。
  function renderLedger(now){
    var box = byId('sanctumLedger');
    if(!box || !view) return;
    var lang = langNow();
    var list = view.model.ledger;
    if(!list.length){
      box.innerHTML = '<div class="sct-empty"><strong>' + escapeHtml(textOf(lang, 'empty1')) + '</strong><span>'
        + escapeHtml(textOf(lang, 'empty2')) + '</span></div>';
      return;
    }
    // 正按着的时候不动列表，等松开以后再补上。
    if(now - ledgerPress < 700){ ledgerDirty = true; return; }
    var names = (typeof RECENT_RENDER !== 'undefined' && RECENT_RENDER && typeof RECENT_RENDER.acctName === 'function')
      ? RECENT_RENDER.acctName : null;
    var fresh = 0;
    while(fresh < list.length && !list[fresh].shown) fresh++;
    var kept = list.length - fresh, rows = box.children;
    var same = fresh > 0 && rows.length === kept;
    for(var i = 0; same && i < kept; i++){
      if(rows[i].getAttribute('data-key') !== list[fresh + i].uid) same = false;
    }
    var html = function(from, to){
      var out = [];
      for(var j = from; j < to; j++) out.push(rowHtml(list[j], lang, names));
      return out.join('');
    };
    if(same) box.insertAdjacentHTML('afterbegin', html(0, fresh));
    else box.innerHTML = html(0, list.length);
  }
  function rowHtml(e, lang, names){
    var line = ledgerLine(lang, e, names);
    var fresh = !e.shown;
    e.shown = true;
    return '<div class="sct-row' + (line.fail ? ' is-fail' : '') + (fresh ? ' is-new' : '') + '" role="listitem" tabindex="0" data-key="' + escapeHtml(e.uid) + '" data-at="' + Math.floor(e.at / 1000) + '">'
      + '<span class="sct-row-mark ' + line.mark + '" title="' + escapeHtml(line.title) + '">' + line.glyph + '</span>'
      + '<span class="sct-row-model" title="' + escapeHtml(e.route || e.model) + '">' + escapeHtml(line.model) + '</span>'
      + '<span class="sct-row-meta">' + escapeHtml(line.meta) + '</span>'
      + '<span class="sct-row-detail">' + [line.time].concat(line.detail).map(function(item){
        return '<span>' + escapeHtml(item) + '</span>';
      }).join('<span aria-hidden="true">·</span>') + '</span>'
      + '</div>';
  }
  function setFocus(row){
    if(focusRow && focusRow !== row) focusRow.classList.remove('is-focus');
    focusRow = row;
    view.focusAt = row ? Number(row.getAttribute('data-at')) * 1000 : 0;
    if(row) row.classList.add('is-focus');
  }
  function rowOf(ev){
    var el = ev && ev.target;
    while(el && el !== ev.currentTarget){
      if(el.classList && el.classList.contains('sct-row')) return el;
      el = el.parentNode;
    }
    return null;
  }
  function openFailure(row){
    var key = row.getAttribute('data-key');
    var e = view.model.ledger.find(function(x){ return x.uid === key; });
    if(!e || e.ok || typeof showRecentFailDetail !== 'function') return;
    var d = new Date(e.rawAt || e.at), p = function(n){ return (n < 10 ? '0' : '') + n; };
    showRecentFailDetail({
      iso: d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
        + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()),
      model: e.model, realm: e.realm, account: e.account, key: e.key, key_name: e.key, status: e.status,
      elapsed_ms: e.elapsedMs, stream: e.stream, prompt_tokens: e.prompt,
      completion_tokens: e.completion, total_tokens: e.total, kind: e.kind,
      outcome: e.outcome, message: e.message
    });
  }
  function hideTip(){ var tip = byId('sanctumTooltip'); if(tip) tip.hidden = true; }
  function renderTip(){
    var tip = byId('sanctumTooltip');
    if(!tip || !renderer) return;
    var hit = renderer.pick(view.mouse.x, view.mouse.y);
    var lang = langNow(), lines = null;
    if(hit && hit.kind === 'account-star'){
      var star = hit.ref;
      var status = star.state === 'busy' ? fill(lang, 'star_busy_n', {n: star.busy}) : textOf(lang, 'star_' + star.state);
      lines = [star.label, [star.channelLabel, status].filter(Boolean).join(' · ')];
      var last = view.accountStars[view.accountStars.length - 1];
      if(view.overflow && last && star.uid === last.uid){
        lines.push(fill(lang, 'star_overflow', {n: view.overflow}));
      }
    } else if(hit && hit.kind === 'finished-spark'){
      var done = hit.ref;
      var remaining = DIAL_SECONDS - (Date.now() - done.t) / 1000;
      var orbit = remaining > 0
        ? fill(lang, 'orbit_remaining', {s: Math.min(DIAL_SECONDS, Math.ceil(remaining))})
        : textOf(lang, 'orbit_returning');
      lines = [done.model || '—', textOf(lang, 'out_' + done.outcome) + ' · ' + orbit];
    } else if(hit && hit.kind === 'spark'){
      var c = hit.ref;
      var bits = [fill(lang, 'spark_elapsed', {s: ((Date.now() - c.t0) / 1000).toFixed(1)})];
      if(c.chunks) bits.push(fill(lang, 'spark_chunks', {n: c.chunks}));
      var j = c.account != null ? view.accountStarIndex.get(c.account) : undefined;
      if(j !== undefined) bits.push(view.accountStars[j].label);
      lines = [c.model || c.route || '…', bits.join(' · ')];
    }
    if(!lines){ hideTip(); return; }
    tip.textContent = lines.join('\n');
    tip.hidden = false;
    var viewport = byId('sanctumViewport');
    tip.style.left = '8px';
    tip.style.left = clamp(view.mouse.x + 14, 8, Math.max(8, viewport.clientWidth - tip.offsetWidth - 8)) + 'px';
    tip.style.top = clamp(view.mouse.y - tip.offsetHeight - 12, 8, Math.max(8, viewport.clientHeight - tip.offsetHeight - 8)) + 'px';
  }
  function resetView(){
    var v = view;
    Object.assign(v.target, REST_VIEW);
    v.idleFor = 0;
    if(paused){
      Object.assign(v.cam, REST_VIEW);
      redrawPaused();
    }
  }
  function wireCanvas(canvas){
    if(canvas.__sctWired) return;
    canvas.__sctWired = true;
    canvas.addEventListener('pointerdown', function(ev){
      if(paused) return;
      dragging = true;
      dragX = ev.clientX;
      dragY = ev.clientY;
      view.idleFor = 0;
      try { canvas.setPointerCapture(ev.pointerId); } catch(e){}
    });
    canvas.addEventListener('pointermove', function(ev){
      var rect = canvas.getBoundingClientRect();
      view.mouse.x = ev.clientX - rect.left;
      view.mouse.y = ev.clientY - rect.top;
      view.mouse.over = true;
      if(dragging){
        view.target.yaw += (ev.clientX - dragX) * 0.006;
        view.target.pitch = clamp(view.target.pitch + (ev.clientY - dragY) * 0.006, 0.14, 1.5);
        dragX = ev.clientX;
        dragY = ev.clientY;
        view.idleFor = 0;
      }
    });
    var end = function(){ dragging = false; };
    canvas.addEventListener('pointerup', end);
    canvas.addEventListener('pointercancel', end);
    canvas.addEventListener('pointerleave', function(){ view.mouse.over = false; hideTip(); });
    canvas.addEventListener('wheel', function(ev){
      if(paused) return;
      ev.preventDefault();
      view.target.dist = clamp(view.target.dist * (1 + (ev.deltaY || 0) * 0.0012), 1.9, 5.2);
      view.idleFor = 0;
    }, {passive: false});
    canvas.addEventListener('dblclick', resetView);
  }
  function wirePanels(){
    var box = byId('sanctumLedger');
    if(box){
      box.addEventListener('pointerdown', function(){ ledgerPress = Date.now(); });
      box.addEventListener('mouseover', function(ev){ setFocus(rowOf(ev)); });
      box.addEventListener('mouseleave', function(){ setFocus(null); });
      box.addEventListener('click', function(ev){ var row = rowOf(ev); if(row) openFailure(row); });
      box.addEventListener('keydown', function(ev){
        if(ev.key !== 'Enter' && ev.key !== ' ') return;
        var row = rowOf(ev);
        if(row){ ev.preventDefault(); openFailure(row); }
      });
    }
    var pause = byId('sanctumPauseBtn');
    if(pause) pause.addEventListener('click', function(){
      paused = !paused;
      if(paused){ dragging = false; hideTip(); }
      setText('sanctumPauseBtn', textOf(langNow(), paused ? 'resume' : 'pause'));
    });
    var reset = byId('sanctumResetBtn');
    if(reset) reset.addEventListener('click', resetView);
    window.addEventListener('resize', resize);
    if(typeof ResizeObserver === 'function') new ResizeObserver(resize).observe(byId('sanctumViewport'));
    document.addEventListener('visibilitychange', sync);
  }
  function watchRoot(){
    if(typeof MutationObserver !== 'function') return;
    // 换语言、换明暗：文字层重写，画布换墨 / 纸。
    observer = new MutationObserver(function(){
      if(!running) return;
      REDUCE = null;
      view.reduceMotion = reduceMotion();
      renderTexts();
      if(renderer){
        renderer.setPalette(readPalette());
        redrawPaused();
      }
    });
    observer.observe(document.documentElement, {attributes: true, attributeFilter: ['data-lang', 'data-theme']});
  }
  /* ---- 接进页面：跟着页签切换起停 ---- */
  try {
    if(typeof window.switchMainTab === 'function' && !window.__SANCTUM_SWITCH_WRAPPED__){
      window.__SANCTUM_SWITCH_WRAPPED__ = true;
      var originalSwitch = window.switchMainTab;
      window.switchMainTab = function(){
        var out = originalSwitch.apply(this, arguments);
        sync();
        return out;
      };
    }
  } catch(e){}
  try {
    if(document.readyState === 'loading') document.addEventListener('DOMContentLoaded', sync);
    else sync();
  } catch(e){}
  var full = byId('sanctumFullscreenBtn');
  if(full) full.addEventListener('click', toggleFullscreen);
  document.addEventListener('fullscreenchange', syncFullscreenButton);
  document.addEventListener('keydown', function(ev){
    if(ev.key === 'Escape' && document.documentElement.classList.contains('sanctum-expanded')) leaveFullscreen();
  });
  if(renderer && running) renderer.setPalette(readPalette());

  window.WB_SANCTUM = {
    STRINGS: STRINGS,
    sync: sync,
    // 只读访问口：当前舞台模型的快照（没启动时为 null）。排查和测试用。
    model: function(){ return view && view.model ? view.model : null; },
    feedState: function(){ return feedState; },
    text: function(lang, key){ return textOf(lang, key); },
    fill: fill,
    compact: compact,
    taper: taper,
    outcomeOf: outcomeOf,
    rowKey: rowKey,
    hashAngle: hashAngle,
    createModel: createModel,
    apply: apply,
    ingestRecent: ingestRecent,
    metrics: metrics,
    orbitReturnProgress: orbitReturnProgress,
    ringSignals: ringSignals,
    dialAt: dialAt,
    sanctumAccounts: sanctumAccounts,
    accountStarsOf: accountStarsOf,
    ledgerLine: ledgerLine,
    parseFrame: parseFrame,
    createFeed: createFeed,
    backoffMs: backoffMs
  };
})();
