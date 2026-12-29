import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, requestJson } from '../client/src/api.js';
import { displayDate, inRange, isValidValue, monthDays, parseTyped, shiftDay, shiftMonth } from '../client/src/dates.js';
import { currentTasks, describeRequest, progressOf, trackRequest, wasAnswered } from '../client/src/progress.js';
import { forecastState, kpiManagerRows } from '../client/src/kpiRows.js';
import { changeSummaryText, dataFreshness } from '../client/src/ledgerChanges.js';
import { describeSource, isAlertEvent } from '../client/src/securityLog.js';
import { formatRoute, historyStep, parseRoute, routeTitle } from '../client/src/route.js';
import { defaultManagersLabel, operationsSections, orderSections, readPreferences } from '../client/src/preferences.js';
import { advancedFilterKeys, defaultManagers, defaultVisibleColumns, emptyFilters, statusTone, tableColumns } from '../client/src/ledger/config.js';
import {
  moveColumn,
  normalizeColumnOrder,
  normalizeVisibleColumns,
  readStoredJson,
  toggleKey,
  writeStoredJson
} from '../client/src/ledger/columnSettings.js';
import {
  countActiveFilters,
  filtersForStat,
  followStatMonth,
  ledgerExportQuery,
  ledgerPeriodExportQuery,
  ledgerListQuery
} from '../client/src/ledger/query.js';
import { beijingDate, beijingMonth, beijingTime, displayMoney, displayValue, inputValue } from '../client/src/utils.js';

const sort = { key: 'group_code', direction: 'asc' };

test('ledger list and export queries carry the same filters, sort and KPI scope; export has no paging', () => {
  const filters = { ...emptyFilters, keyword: '0270', region: ['江岸一区', '江岸二区'], statFilter: 'addedInMonth', statMonth: '2026-10' };
  const list = new URLSearchParams(ledgerListQuery(filters, { page: 3, pageSize: 20, sort, kpiMode: false }));
  const exported = new URLSearchParams(ledgerExportQuery(filters, { sort, kpiMode: false }));

  assert.equal(list.get('page'), '3');
  assert.equal(list.get('pageSize'), '20');
  assert.equal(exported.has('page'), false);
  assert.equal(exported.has('pageSize'), false);
  for (const params of [list, exported]) {
    assert.equal(params.get('keyword'), '0270');
    assert.equal(params.get('region'), '江岸一区|江岸二区');
    assert.equal(params.get('statFilter'), 'addedInMonth');
    assert.equal(params.get('statMonth'), '2026-10');
    assert.equal(params.get('sortBy'), 'group_code');
    assert.equal(params.get('sortDirection'), 'asc');
    assert.equal(params.get('kpiMode'), '0');
  }
  assert.equal(new URLSearchParams(ledgerExportQuery(emptyFilters, { sort, kpiMode: true })).get('kpiMode'), '1');
});

test('KPI manager rows keep every chosen manager with zeros and skip landed forecasts', () => {
  const managers = [{ manager_name: '张凯', added: 5, cancelled: 1 }, { manager_name: 'Other', added: 2, cancelled: 0 }];
  const forecasts = [
    { manager_name: '张凯', kind: 'added', remaining: 3 },
    { manager_name: '张凯', kind: 'cancelled', remaining: 2 },
    { manager_name: '张凯', kind: 'added', remaining: 0 },
    { manager_name: 'Newcomer', kind: 'added', remaining: 1 }
  ];
  const defaults = kpiManagerRows(managers, forecasts, defaultManagers);
  assert.equal(defaults.length, defaultManagers.length);
  assert.deepEqual(defaults[0], {
    manager_name: '张凯', added: 5, cancelled: 1, net: 4, forecastAdded: 3, forecastCancelled: 2, expectedNet: 5
  });
  assert.ok(defaults.slice(1).every((row) => row.added === 0 && row.net === 0));
  assert.ok(!defaults.some((row) => row.manager_name === 'Other'));

  const all = kpiManagerRows(managers, forecasts);
  assert.deepEqual(all.map((row) => row.manager_name), ['张凯', 'Other', 'Newcomer']);
  assert.equal(all[2].expectedNet, 1);
});

test('the 运营中心 menu keeps the saved order, adds what is new at the end and never ends up empty', () => {
  const initial = operationsSections.map((item) => item.key);
  assert.deepEqual(orderSections(null).map((item) => [item.key, item.visible]), initial.map((key) => [key, true]));
  const saved = orderSections([{ key: 'kpi', visible: true }, { key: 'gone', visible: true }, { key: 'warnings', visible: false }, { key: 'kpi', visible: false }]);
  assert.deepEqual(saved.slice(0, 2).map((item) => [item.key, item.label, item.visible]), [['kpi', 'KPI达成', true], ['warnings', '欠费销户预警', false]]);
  assert.deepEqual(saved.slice(2).map((item) => item.key), initial.filter((key) => !['kpi', 'warnings'].includes(key)));
  assert.ok(saved.slice(2).every((item) => item.visible));
  assert.ok(orderSections(initial.map((key) => ({ key, visible: false }))).every((item) => item.visible));

  assert.deepEqual(readPreferences(null).defaultManagers, defaultManagers);
  assert.deepEqual(readPreferences({ defaultManagers: ['甲', '乙'] }).defaultManagers, ['甲', '乙']);
  assert.equal(defaultManagersLabel(['甲', '乙']), '指定2位客户经理');
  assert.deepEqual(kpiManagerRows([], [], ['甲']).map((row) => [row.manager_name, row.net]), [['甲', 0]]);
});

test('an address names the page, its sub-page and what is open over it, and reads back the same', () => {
  const plain = { view: 'ledger', section: null, group: null, line: null, top: 'line' };
  assert.deepEqual(parseRoute(''), plain);
  assert.deepEqual(parseRoute('#/nowhere/else?line=abc'), plain);
  assert.deepEqual(parseRoute('#/constructor'), plain);
  assert.deepEqual(parseRoute('#/revenue/groups?group=0012'), { view: 'revenue', section: 'groups', group: '0012', line: null, top: 'group' });
  assert.equal(parseRoute('#/operations/unknown').section, null);
  for (const route of ['#/ledger', '#/groups/prospects?group=8800000010', '#/operations/kpi?group=1&line=7', '#/ledger?line=7&group=1', '#/settings/backup']) assert.equal(formatRoute(parseRoute(route)), route);
  assert.equal(parseRoute('#/ledger?line=7&group=1').top, 'group');
  assert.equal(routeTitle(parseRoute('#/operations/kpi')), 'KPI达成 · 运营中心 · 专线台账管理系统');
  assert.equal(routeTitle(parseRoute('#/ledger')), '台账明细 · 专线台账管理系统');
});

test('后退 leaves a panel closed once it was closed, and pages stay one step each', () => {
  const list = '#/groups', open = '#/groups?group=1';
  assert.equal(historyStep(list, list), 'stay');
  assert.equal(historyStep(list, '#/ledger'), 'push');
  assert.equal(historyStep(list, open), 'push');
  assert.equal(historyStep(open, list, list), 'back');
  assert.equal(historyStep(open, list, undefined), 'replace');
  assert.equal(historyStep(open, '#/groups?group=2', list), 'replace');
  assert.equal(historyStep(open, '#/groups?group=1&line=5', list), 'push');
  assert.equal(historyStep('#/groups?group=1&line=5', open, open), 'back');
  assert.equal(historyStep(open, '#/ledger?group=1', list), 'push');
});

test('the import notice names only what changed, and pages say how current the data is', () => {
  const summary = (counts, netBefore = 83, netAfter = 80) => ({ year: 2026, netBefore, netAfter, baseline: false, counts });
  assert.equal(changeSummaryText(summary({ added: 3, cancelled: 5, manager: 2 })), '转销户 5 条，换客户经理 2 条，2026 年净增 83 → 80');
  assert.equal(changeSummaryText(summary({}, 83, 83)), '2026 年净增不变（83）');
  assert.equal(changeSummaryText({ baseline: true, counts: {} }), '');
  assert.equal(changeSummaryText(null), '');

  const now = new Date('2026-11-02T12:00:00+08:00');
  assert.equal(dataFreshness('2026-09-11T07:07:00.000Z', now), '数据截至 2026-09-11 导入（52 天前）');
  assert.equal(dataFreshness('2026-11-02T01:00:00.000Z', now), '数据截至 2026-11-02 导入（今天）');
  assert.equal(dataFreshness(null, now), '还没有导入过台账');
});

test('a forecast state follows how much of it has landed', () => {
  assert.equal(forecastState({ kind: 'added', landed_count: 0, remaining: 5 }), '预计');
  assert.equal(forecastState({ kind: 'added', landed_count: 2, remaining: 3 }), '部分落地');
  assert.equal(forecastState({ kind: 'added', landed_count: 5, remaining: 0 }), '已落地');
  assert.equal(forecastState({ kind: 'cancelled', landed_count: 1, remaining: 1 }), '部分销户');
  assert.equal(forecastState({ kind: 'cancelled', landed_count: 2, remaining: 0 }), '已销户');
});

test('security log sources read as devices or addresses, times in Beijing time', () => {
  const certificates = [{ serial: '75AB4489', name: '张凯手机' }];
  assert.equal(describeSource('cert:75AB4489', certificates), '设备 张凯手机');
  assert.equal(describeSource('cert:FFEEDDCCBBAA', certificates), '设备证书 FFEEDDCC');
  assert.equal(describeSource('ip:::ffff:203.0.113.5'), '203.0.113.5');
  assert.equal(describeSource('ip:203.0.113.5'), '203.0.113.5');
  assert.equal(describeSource(''), '—');
  assert.equal(beijingTime('2026-11-02T16:30:05.000Z'), '2026-11-03 00:30:05');
  assert.equal(beijingTime(null), '—');
  assert.equal(isAlertEvent('login_failed'), true);
  assert.equal(isAlertEvent('login_success'), false);
});

test('year and quarter export queries carry only the period and the KPI scope', () => {
  assert.equal(ledgerPeriodExportQuery('quarter', true), 'period=quarter&kpiMode=1');
  assert.equal(ledgerPeriodExportQuery('year', false), 'period=year&kpiMode=0');
  assert.equal(new URLSearchParams(ledgerPeriodExportQuery('anything', true)).get('period'), 'year');
});

test('statistic filters replace other filters and only month-scoped ones follow the month', () => {
  assert.deepEqual(filtersForStat(emptyFilters, '', '2026-10'), emptyFilters);
  const stat = filtersForStat(emptyFilters, 'cancelledInMonth', '2026-10');
  assert.equal(stat.statFilter, 'cancelledInMonth');
  assert.equal(stat.statMonth, '2026-10');
  assert.equal(stat.keyword, '');

  assert.equal(followStatMonth(stat, '2026-11').statMonth, '2026-11');
  const keywordOnly = { ...emptyFilters, keyword: 'x' };
  assert.equal(followStatMonth(keywordOnly, '2026-11'), keywordOnly);
  const active = filtersForStat(emptyFilters, 'active', '2026-10');
  assert.equal(followStatMonth(active, '2026-11'), active);

  assert.equal(countActiveFilters({ ...emptyFilters, groupCode: '001', statFilter: 'active' }, advancedFilterKeys), 2);
});

test('column settings survive damaged storage and keep new columns', () => {
  const keys = tableColumns.map((column) => column.key);
  const broken = { getItem: () => '{not json', setItem() { throw new Error('quota'); } };
  assert.equal(readStoredJson(broken, 'k'), null);
  assert.doesNotThrow(() => writeStoredJson(broken, 'k', [1]));

  assert.deepEqual(normalizeVisibleColumns(null, keys, defaultVisibleColumns), defaultVisibleColumns);
  assert.deepEqual(normalizeVisibleColumns({}, keys, defaultVisibleColumns), defaultVisibleColumns);
  assert.deepEqual(normalizeVisibleColumns([], keys, defaultVisibleColumns), []);
  assert.deepEqual(normalizeVisibleColumns(['group_name', 'removed_column'], keys, defaultVisibleColumns), ['group_name']);

  const order = normalizeColumnOrder(['remark', 'group_code', 'gone'], keys);
  assert.deepEqual(order.slice(0, 2), ['remark', 'group_code']);
  assert.equal(order.length, keys.length);
  assert.deepEqual(new Set(order), new Set(keys));

  assert.deepEqual(moveColumn(['a', 'b', 'c'], 'c', 'a', false), ['c', 'a', 'b']);
  assert.deepEqual(moveColumn(['a', 'b', 'c'], 'a', 'c', true), ['b', 'c', 'a']);
  assert.deepEqual(moveColumn(['a', 'b', 'c'], 'a', 'a', true), ['a', 'b', 'c']);
  assert.deepEqual(toggleKey(['a'], 'b'), ['a', 'b']);
  assert.deepEqual(toggleKey(['a', 'b'], 'a'), ['b']);
});

test('codes stay text columns and amounts are the only money columns', () => {
  const money = tableColumns.filter((column) => column.money).map((column) => column.key).sort();
  assert.deepEqual(money, ['actual_monthly_fee', 'actual_yearly_fee', 'one_time_fee', 'package_fee', 'total_arrears']);
  for (const key of ['group_code', 'group_product_code', 'manager_job_no', 'one_time_fee_name']) {
    assert.equal(tableColumns.find((column) => column.key === key).money, undefined);
  }
  // The lettered product code (pg.dt.zx…) is kept in the data but never offered as a column.
  assert.equal(tableColumns.some((column) => column.key === 'product_code'), false);
});

test('the status dot tells in service, stopped and cancelled lines apart', () => {
  assert.equal(statusTone('正常在用'), 'active');
  for (const status of ['停机', '停机执行中']) assert.equal(statusTone(status), 'stopped');
  for (const status of ['欠费销户', '正式销户', '销户(订单处理中)', '销户（订单处理中）']) assert.equal(statusTone(status), 'cancelled');
  for (const status of ['临时生成资料', '', null, undefined]) assert.equal(statusTone(status), 'other');
});

test('dates are read however they are typed, and only real ones count', () => {
  for (const text of ['2026-12-05', '2026-12-5', '2026/12/05', '2026.12.5', '2026年12月5日', ' 20261205 ']) assert.equal(parseTyped('date', text), '2026-12-05', text);
  for (const text of ['2026-12', '202612', '2026年12月', '2026/12']) assert.equal(parseTyped('month', text), '2026-12', text);
  for (const text of ['', '2026-02-30', '2026-13-01', '12-05', '20261', 'abc', '0026-01-01']) assert.equal(parseTyped('date', text), null, text);
  assert.deepEqual([isValidValue('date', '2028-02-29'), isValidValue('date', '2027-02-29'), isValidValue('month', '2026-00')], [true, false, false]);
  assert.deepEqual([displayDate('month', '2026-03'), displayDate('date', '2026-03-09'), displayDate('date', '待定'), displayDate('month', '')], ['2026年3月', '2026-03-09', '待定', '']);

  assert.deepEqual([shiftDay('2026-12-31', 1), shiftDay('2026-03-01', -1), shiftMonth('2026-12', 1), shiftMonth('2027-01-31', 1), shiftMonth('2026-03-15', -12)], ['2027-01-01', '2026-02-28', '2027-01', '2027-02-28', '2025-03-15']);
  const days = monthDays('2026-12'); // begins on a Tuesday
  assert.deepEqual([days.length, days[0], days[1], days.filter((item) => !item.outside).length], [42, { value: '2026-11-30', day: 30, outside: true }, { value: '2026-12-01', day: 1, outside: false }, 31]);
  assert.equal(monthDays('2027-02')[0].value, '2027-02-01', 'a month that begins on a Monday begins the panel');
  assert.deepEqual([inRange('2026-12', '', '2026-11'), inRange('2026-12', '2026-12', '')], [false, true]);
});

test('progress is counted where it can be, otherwise judged by the last time, and never says done early', (t) => {
  const store = new Map();
  const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) } });
  t.after(() => { if (before) Object.defineProperty(globalThis, 'localStorage', before); else delete globalThis.localStorage; });

  assert.deepEqual(describeRequest('/groups/8800000010?kpiMode=1'), { label: '读取集团', key: 'GET /groups/:id' });
  assert.equal(describeRequest('/import', 'POST').label, '导入台账');
  assert.equal(describeRequest('/something', 'PUT').label, '保存');

  // A plain request: nothing to go by the first time, the last time after that.
  let task = trackRequest('/groups?page=1', {}, 0);
  assert.equal(progressOf(currentTasks()[0], 6000).fraction, null);
  task.end(true, 10000);
  assert.deepEqual([currentTasks().length, wasAnswered(task.id)], [0, true]);
  task = trackRequest('/groups?page=2', {}, 0);
  const at = (ms) => progressOf(currentTasks()[0], ms);
  assert.deepEqual([at(5000).fraction, at(5000).estimated, at(5000).lastMs], [0.5, true, 10000]);
  assert.ok(at(60000).fraction > 0.9 && at(600000).fraction < 1);
  task.end(false, 20000);
  assert.equal(wasAnswered(task.id), false);

  // The import: each step has its place, and rows written are counted.
  const body = new FormData();
  body.append('file', new Blob(['x'.repeat(2000)]), '日清单.xlsx');
  task = trackRequest('/import', { method: 'POST', body }, 0);
  assert.deepEqual([currentTasks()[0].name, currentTasks()[0].step], ['日清单.xlsx', 'upload']);
  task.update({ done: 1000, total: 2000 }, 500);
  assert.deepEqual([at(500).fraction, at(500).estimated], [0.025, false]);
  let highest = 0;
  for (const [step, ms] of [['backup', 1000], ['reading', 3000], ['writing', 10000], ['finishing', 15000]]) {
    task.update({ step }, ms);
    assert.ok(at(ms).fraction >= highest, step);
    highest = at(ms + 900).fraction;
  }
  task.update({ step: 'writing', done: 40000, total: 80000 }, 15000);
  assert.deepEqual([at(15000).step.label, at(15000).estimated, Math.round(at(15000).fraction * 100)], ['写入台账', false, 80]);
  task.update({ step: 'finishing' }, 19000);
  task.end(true, 20000);
  // Next time the steps take the room they really took: writing ended four fifths of the way.
  task = trackRequest('/import', { method: 'POST', body }, 0);
  task.update({ step: 'writing', done: 1, total: 1 }, 100);
  assert.equal(at(100).lastMs, 20000);
  assert.ok(at(100).fraction > 0.9 && at(100).fraction < 1);
  task.end();
});

test('display helpers print zero, dash missing values and keep codes untouched', () => {
  assert.equal(displayValue(0), 0);
  assert.equal(displayValue('0027'), '0027');
  assert.equal(displayValue(null), '—');
  assert.equal(displayValue('  '), '—');
  assert.equal(displayMoney(0), '0.00');
  assert.equal(displayMoney('2350'), '2,350.00');
  assert.equal(displayMoney(-12.5), '-12.50');
  assert.equal(displayMoney(undefined), '—');
  assert.equal(displayMoney('待定'), '待定');
  assert.equal(inputValue(0), 0);
  assert.equal(inputValue(null), '');
  assert.equal(beijingDate(new Date('2026-10-31T16:30:00Z')), '2026-11-01');
  assert.equal(beijingMonth(new Date('2026-10-31T16:30:00Z')), '2026-11');
});

test('requestJson explains network, format and status failures', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const respond = (status, body) => async () => new Response(body, { status });

  globalThis.fetch = respond(200, '{"ok":true}');
  assert.deepEqual(await requestJson('/x'), { ok: true });

  globalThis.fetch = respond(200, '');
  assert.equal(await requestJson('/x'), null);

  globalThis.fetch = respond(401, '{"error":"账号、密码或验证码错误"}');
  await assert.rejects(requestJson('/auth/login'), { message: '账号、密码或验证码错误', status: 401 });

  globalThis.fetch = respond(401, '{"error":"未登录"}');
  await assert.rejects(requestJson('/ledger'), { message: '登录已过期，请重新登录', status: 401 });

  globalThis.fetch = respond(400, '{"error":"没有可更新字段"}');
  await assert.rejects(requestJson('/ledger/1'), { message: '没有可更新字段' });

  globalThis.fetch = respond(502, '<html>Bad gateway</html>');
  await assert.rejects(requestJson('/ledger'), { message: '请求失败（502）' });

  globalThis.fetch = respond(200, '<!doctype html>');
  await assert.rejects(requestJson('/ledger'), /接口返回格式异常/);

  globalThis.fetch = async () => { throw new TypeError('fetch failed'); };
  await assert.rejects(requestJson('/ledger'), (error) => error instanceof ApiError && error.status === 0);

  globalThis.fetch = async () => { throw new DOMException('aborted', 'AbortError'); };
  await assert.rejects(requestJson('/ledger'), { name: 'AbortError' });
});
