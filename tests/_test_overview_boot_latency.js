/* 总览首屏的启动顺序：核心数据先画，非首屏请求不能把首屏押后。
 *
 * 回归背景（issue #832）：startDashboard() 原先串行等待 /settings，再等待
 * /realm，随后又用 Promise.all 等模型目录、模型勾选、调度器和智能体可用性。
 * 其中设置页的额度查询目录还会再请求一次 /panel/model-catalog?realm=all；这些接口
 * 对总览首屏都不是必需的，却能把 KPI 和账号区一起拖住。
 *
 * 这里只钉启动链的结构，不重复 DOM 渲染测试：
 *   1. 启动时 loadSettings 必须带 deferSecondary，设置页自己的刷新不能带；
 *   2. 根据当前页取数据，总览不请求运行详情和其他页的列表；
 *   3. 设置与账号的一次性启动请求不能被页面定时器重复执行；
 *   4. 启动时 loadAccounts 必须带 deferActivity，活动记录回来后再重绘。
 *
 * Run with Node: node tests/_test_overview_boot_latency.js
 */
'use strict';
const assert = require('assert');
const {dashboardScript} = require('./_dashboard_source.js');

const script = dashboardScript();

function functionBody(name){
  const start = script.indexOf('async function ' + name + '(');
  assert.ok(start >= 0, '找不到 async function ' + name);
  const next = script.indexOf('\nasync function ', start + 1);
  const end = next < 0 ? script.length : next;
  return script.slice(start, end);
}

const boot = functionBody('startDashboard');

assert.ok(/loadSettings\(false, \{deferSecondary: true\}\)/.test(boot),
  '启动时必须延迟设置页的额度查询目录');
assert.ok(/loadAccounts\(false, \{deferActivity: true\}\)/.test(boot),
  '启动时账号区应先画核心数据，活动记录后台补');

const settingsAt = boot.indexOf('loadSettings(false, {deferSecondary: true})');
const initRealmAt = boot.indexOf('await initRealm()');
const activateAt = boot.indexOf('switchMainTab(initialTab, {initial: true})');
assert.ok(settingsAt >= 0 && initRealmAt > settingsAt && activateAt > initRealmAt,
  '设置和渠道加载后再启动当前页');
for(const name of ['loadModels()', 'loadAgentModelSelection()', 'loadSchedulerStatus()', 'refresh()']){
  assert.ok(!boot.slice(0, boot.indexOf('/* ---- 页面区块导航')).includes(name),
    '启动时由目标页决定是否加载：' + name);
}

const settingsFn = functionBody('loadSettings');
assert.match(settingsFn, /if\(!opts\?\.deferSecondary\) await loadQuotaScanCatalog\(\);/,
  '只在设置页加载额外的额度目录');

const accountsFn = functionBody('loadAccounts');
assert.ok(/const activityPromise = loadActivityToday\(\);/.test(accountsFn),
  '活动记录应和账号请求并行发起');
assert.ok(/if\(!\(opts && opts\.deferActivity\)\) await activityPromise;/.test(accountsFn),
  '默认调用方仍要等待活动记录，保持既有完整性语义');
assert.ok(/activityPromise\.then\(\(\) => \{[\s\S]*?renderAccounts\(true\);/.test(accountsFn),
  '后台活动记录返回后必须补画账号表');

console.log('overview boot latency assertions passed');
