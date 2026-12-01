/* 对话页的纯逻辑契约：Markdown 转义、SSE 分帧、历史图片剥离、模型过滤。
 *
 * 页面脚本挂在 window.WB_CHAT 上的函数都不碰 DOM，测试在沙箱里直接调用；
 * 结构部分只查 dashboard.html 里的页签与页面容器，保证入口真的接上了。
 *
 * Run with Node: node tests/_test_chat_page.js
 */
'use strict';
const assert = require('assert');
const {dashboardHtml, dashboardScript} = require('./_dashboard_source.js');
const {loadDashboard} = require('./_dashboard_sandbox.js');

const html = dashboardHtml();
const script = dashboardScript();
const page = loadDashboard({fetch: () => Promise.reject(new Error('offline'))});
const chat = page.WB_CHAT;

let checks = 0;
function check(ok, label, extra) {
  assert.ok(ok, label + (extra === undefined ? '' : '  -> ' + extra));
  checks += 1;
}

check(!!chat, 'dashboard.html 里应导出 window.WB_CHAT');

/* ---- 1. Markdown：先转义，再排版；链接只放行 http(s) / mailto ------ */
{
  const hostile = chat.renderMarkdown('<img src=x onerror=alert(1)>');
  check(!/<img/i.test(hostile), '原始 HTML 必须被转义', hostile);
  check(hostile.includes('&lt;img'), '尖括号应转成实体', hostile);

  const code = chat.renderMarkdown('```js\n<script>alert(1)</script>\n```');
  check(code.includes('<div class="chat-code">'), '代码块应带容器', code);
  check(code.includes('&lt;script&gt;'), '代码块内容必须转义', code);
  check(!code.includes('<script>'), '代码块里不能出现可执行标签', code);

  const inline = chat.renderMarkdown('**粗体** 与 `a<b>` 和 *斜体*');
  check(inline.includes('<strong>粗体</strong>'), '粗体应渲染', inline);
  check(inline.includes('<code>a&lt;b&gt;</code>'), '行内代码应转义', inline);
  check(inline.includes('<em>斜体</em>'), '斜体应渲染', inline);

  const safeLink = chat.renderMarkdown('[文档](https://example.com/a?b=1&c=2)');
  check(safeLink.includes('href="https://example.com/a?b=1&amp;c=2"'),
    'https 链接应保留并转义 &', safeLink);
  check(safeLink.includes('rel="noopener noreferrer"'), '外链应带 rel', safeLink);
  check(safeLink.includes('target="_blank"'), '外链应新窗口打开', safeLink);

  const badLink = chat.renderMarkdown('[点我](javascript:alert(1))');
  check(!/<a [^>]*href="javascript:/i.test(badLink), 'javascript: 链接不放行', badLink);

  const table = chat.renderMarkdown('| 模型 | 分数 |\n| --- | --- |\n| A | 1 |');
  check(table.includes('<table>') && table.includes('<th>模型</th>'),
    '表格应渲染表头', table);
  check(table.includes('<td>A</td>'), '表格应渲染单元格', table);

  const list = chat.renderMarkdown('- 一\n- 二\n\n1. 甲\n2. 乙');
  check(list.includes('<ul><li>一</li><li>二</li></ul>'), '无序列表应渲染', list);
  check(list.includes('<ol><li>甲</li><li>乙</li></ol>'), '有序列表应渲染', list);
}

/* ---- 2. SSE：跨块分帧、CRLF、keepalive、多行 data ------------------ */
{
  const first = chat.parseSSE('data: {"a":');
  check(first.frames.length === 0 && first.rest === 'data: {"a":', '不完整帧应留在 rest');

  const second = chat.parseSSE(first.rest + '1}\n\ndata: [DONE]\n\n');
  check(second.frames.length === 2, '补齐后应解析出两帧', JSON.stringify(second.frames));
  check(second.frames[0].data === '{"a":1}', '帧内容应完整', second.frames[0].data);
  check(second.frames[1].data === '[DONE]', '应识别结束帧');
  check(second.rest === '', '完整帧解析后 rest 应为空');

  const crlf = chat.parseSSE('event: ping\r\ndata: {"b":2}\r\n\r\n');
  check(crlf.frames.length === 1 && crlf.frames[0].data === '{"b":2}',
    'CRLF 帧应解析', JSON.stringify(crlf.frames));
  check(crlf.frames[0].event === 'ping', 'event 字段应保留');

  const keepalive = chat.parseSSE(': keepalive\n\n');
  check(keepalive.frames.length === 0, '注释帧不应产出事件');

  const multi = chat.parseSSE('data: line1\ndata: line2\n\n');
  check(multi.frames[0].data === 'line1\nline2', '多行 data 应以换行拼接');
}

/* ---- 3. 请求消息：图片只随最后一轮，文本附件并入正文 ---------------- */
{
  const image = {kind: 'image', name: 'shot.png', dataUrl: 'data:image/png;base64,AAAA'};
  const messages = chat.buildRequestMessages([
    {role: 'user', text: '旧图片', attachments: [image]},
    {role: 'assistant', text: '收到'},
    {role: 'user', text: '新图片', attachments: [image, {kind: 'text', name: 'a.md', text: '# 标题'}]}
  ]);
  check(messages.length === 3, '应保留三条消息', messages.length);
  check(typeof messages[0].content === 'string' && messages[0].content.includes('[图片：shot.png]'),
    '旧轮图片应退化为文字占位', JSON.stringify(messages[0]));
  check(!JSON.stringify(messages[0]).includes('data:image'),
    '旧轮不应重传 base64');
  check(Array.isArray(messages[2].content), '最后一轮图片应以 parts 发送');
  check(messages[2].content.some(part => part.type === 'image_url'),
    '最后一轮应带 image_url');
  check(messages[2].content[0].text.includes('[附件：a.md]')
        && messages[2].content[0].text.includes('# 标题'),
    '文本附件应并入正文');
  check(messages[1].content === '收到', '助手文本应保留');

  const filtered = chat.buildRequestMessages([
    {role: 'user', text: 'hi', error: true},
    {role: 'assistant', text: 'ignored', error: true}
  ]);
  check(filtered.length === 0, '错误消息不应进入请求');
}

/* ---- 4. 模型清单：只要 chat 能力、去重、丢掉没有路由的条目 -------- */
{
  const models = chat.filterChatModels([
    {id: 'wb-intl/a', route_id: 'wb-intl', gateway_operations: ['chat']},
    {id: 'wb-intl/a', route_id: 'wb-intl', gateway_operations: ['chat']},
    {id: 'wb-intl/b', route_id: 'wb-intl', gateway_operations: ['responses']},
    {id: 'wb-search', gateway_operations: ['chat']},
    {id: 'minimax/c', route_id: 'minimax'}
  ]);
  check(models.length === 2, '应只保留两个可用条目', JSON.stringify(models.map(m => m.id)));
  check(models[0].id === 'wb-intl/a' && models[1].id === 'minimax/c',
    '缺少 gateway_operations 时按可用处理', JSON.stringify(models.map(m => m.id)));
  check(chat.modelOptionLabel({route_id: 'wb-cn', name: 'Hy4 preview'}) === 'wb-cn · Hy4 preview',
    '模型选项应带渠道前缀');
  check(chat.modelOptionLabel({route_id: 'trae', upstream_model: 'glm-5'}) === 'trae · glm-5',
    '没有显示名时用上游模型名');
  check(chat.modelOptionLabel({name: '无路由模型'}) === '无路由模型',
    '没有 route_id 时不加前缀');
}

/* ---- 5. 标题 / 裁剪 / 附件类型 / 朗读文本 -------------------------- */
{
  check(chat.titleFromText('  多行\n\n标题  ') === '多行 标题', '标题应折叠空白');
  const long = chat.titleFromText('一二三四五六七八九十一二三四五六七八九十一二三四五');
  check(long.length === 25 && long.endsWith('…'), '超长标题应截断并加省略号', long);
  check(chat.titleFromText('') === '', '空标题应返回空串');

  const messages = [];
  messages.push({role: 'assistant', text: '孤儿'});
  for(let i = 0; i < 210; i++){
    messages.push({role: i % 2 ? 'assistant' : 'user', text: String(i)});
  }
  const conv = chat.trimConversation({messages});
  check(conv.messages.length === 200, '消息上限应为 200', conv.messages.length);
  check(conv.messages[0].role === 'user', '裁剪后不应以助手消息开头', conv.messages[0].role);

  check(chat.attachmentKind({name: 'a.PNG', type: 'image/png'}) === 'image',
    '图片按 MIME 识别');
  check(chat.attachmentKind({name: 'notes.md', type: ''}) === 'text',
    '文本文件按扩展名识别');
  check(chat.attachmentKind({name: 'book.pdf', type: 'application/pdf'}) === '',
    'PDF 不在支持列表');

  const spoken = chat.stripMarkdown('## 标题\n\n- **重点** [链接](https://x.test)\n\n```js\nlet a=1;\n```');
  check(spoken === '标题 重点 链接', '朗读文本应去掉 Markdown 标记', spoken);
  check(chat.formatBytes(1024) === '1.0 KB', '字节格式化', chat.formatBytes(1024));
}

/* ---- 6. 结构：页签、容器、懒加载钩子都在 --------------------------- */
{
  check(html.includes('id="pageChat"'), '缺少 #pageChat 容器');
  check(/class="next-nav-item" data-next-tab="chat" onclick="nextGo\('chat'\)"/.test(html),
    '侧栏缺少「对话」入口');
  check(/class="next-more-item" data-next-tab="chat" onclick="nextGo\('chat'\)"/.test(html),
    '手机「更多」缺少「对话」入口');
  check(/const MAIN_TABS = \[[^\]]*'chat'/.test(script), 'MAIN_TABS 应包含 chat');
  check(/var TABS = \[[^\]]*'chat'/.test(script), '首屏 TABS 应包含 chat');
  check(/chat: \{ title: '对话'/.test(script), 'NEXT_META 应包含对话页标题');
  check(/if\(tab === 'chat' && typeof loadChatPage === 'function'\) loadChatPage\(\);/.test(script),
    '切到对话页时应懒加载');
  check(/window\.loadChatPage = function\(\)/.test(script), '缺少 loadChatPage 入口');
  check(/#pageChat\.active/.test(html), '缺少对话页的激活样式');
  check(html.includes('id="chatBackBtn"'), '缺少「返回网关」按钮');
  check(/nextGo\('gateway'\)/.test(script), '返回按钮应切回网关页');
  check(/html\[data-main-tab="chat"\] #nextSidebar/.test(html),
    '对话页应隐藏面板侧栏，独占全屏');
  check(html.includes('今天有什么可以帮到你？'), '缺少对话页欢迎语');
  check(html.includes('智能AI对话'), '对话页品牌名应为智能AI对话');
  check(/caret-color:var\(--chat-brand\)/.test(html), '输入框光标应使用品牌蓝');

  const navAt = html.indexOf('<nav class="next-nav"');
  const navBlock = html.slice(navAt, html.indexOf('</nav>', navAt));
  const navEntries = [...navBlock.matchAll(/data-next-tab="([^"]+)"/g)].map(m => m[1]);
  check(navEntries[navEntries.length - 1] === 'chat', '对话页签应位于侧栏最下面',
    navEntries.join(','));
}

console.log(`chat page assertions passed (${checks} checks)`);
