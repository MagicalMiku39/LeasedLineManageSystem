// Requests that take their time, for the progress card. Everything is followed from the start,
// but only what is still going after a few seconds is shown: a search never gets that far.
export const slowAfterMs = 5000;
const timesKey = 'ledger-request-times:v1';

const names = [
  [/^\/import$/, '导入台账'],
  [/\/preview$/, '读取文件'],
  [/\/commit$/, '导入数据'],
  [/^\/(ledger|extensions|groups|contracts).*\/?export/, '导出 Excel'],
  [/^\/reports/, '生成月度经营报告'],
  [/^\/settings\/backups.*download/, '下载备份'],
  [/^\/settings\/backups/, '处理备份'],
  [/^\/settings\/offsite/, '连接异地备份服务器'],
  [/mail|digest|reminder/, '处理邮件'],
  [/^\/(ledger|stats|options)/, '读取台账'],
  [/^\/imports/, '读取导入记录'],
  [/^\/groups/, '读取集团'],
  [/^\/manager-performance/, '统计客户经理净增'],
  [/^\/revenue/, '读取集团收入'],
  [/^\/kpi/, '读取 KPI'],
  [/^\/(warnings|arrears|zero-billing)/, '读取专线'],
  [/^\/contracts/, '读取合同台账'],
  [/^\/extensions/, '读取延伸台账'],
  [/^\/strategic/, '读取战客专线'],
  [/^\/workbench/, '读取导入概览']
];

/** What a request is, in words, and what the time it took is remembered under. */
export function describeRequest(path, method = 'GET') {
  const bare = path.split('?')[0];
  const name = names.find(([pattern]) => pattern.test(bare))?.[1];
  return { label: name || (method === 'GET' ? '读取数据' : '保存'), key: `${method} ${bare.replace(/\/[^/]*\d[^/]*/g, '/:id')}` };
}

// The steps of the longer jobs, each with its usual part of the whole; after the first time its
// real part is known.
const importSteps = [
  { key: 'upload', label: '上传文件', share: 0.05 },
  { key: 'backup', label: '导入前自动备份', share: 0.1 },
  { key: 'reading', label: '读取表格', share: 0.5 },
  { key: 'writing', label: '写入台账', share: 0.3, unit: '行' },
  { key: 'finishing', label: '核对变化', share: 0.05 }
];
const uploadSteps = [{ key: 'upload', label: '上传文件', share: 0.15 }, { key: 'server', label: '读取表格', share: 0.85 }];
const downloadSteps = [{ key: 'server', label: '生成文件', share: 0.9 }, { key: 'download', label: '下载文件', share: 0.1 }];
const plainSteps = [{ key: 'server', label: '', share: 1 }];

let tasks = [];
let counter = 0;
const listeners = new Set();
function change(next) {
  tasks = next;
  for (const listener of listeners) listener();
}
let endedWell = '';
/** Whether a task that is gone was answered, rather than failed or given up. */
export const wasAnswered = (id) => endedWell === id;
export const currentTasks = () => tasks;
export function subscribeTasks(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function readTimes() {
  try { return JSON.parse(globalThis.localStorage?.getItem(timesKey)) || {}; } catch { return {}; }
}
function rememberTimes(key, value) {
  try {
    const times = readTimes();
    delete times[key];
    globalThis.localStorage?.setItem(timesKey, JSON.stringify(Object.fromEntries([...Object.entries(times), [key, value]].slice(-60))));
  } catch { /* Without storage there is no "last time" to compare with. */ }
}

/** Starts following a request; `end(true)` when it was answered. */
export function trackRequest(path, { method = 'GET', body, download = false } = {}, now = Date.now()) {
  const { label, key } = describeRequest(path, method);
  const file = typeof FormData !== 'undefined' && body instanceof FormData ? body.get('file') : null;
  counter += 1;
  const task = {
    id: globalThis.crypto?.randomUUID?.() ?? `task-${counter}-${now}`,
    label, key, name: file?.name || '', size: file?.size || 0, startedAt: now, stepAt: now, spent: {},
    steps: path === '/import' ? importSteps : file ? uploadSteps : download ? downloadSteps : plainSteps,
    step: file ? 'upload' : 'server', done: 0, total: 0, last: readTimes()[key] || null
  };
  const update = (patch, at = Date.now()) => change(tasks.map((item) => {
    if (item.id !== task.id) return item;
    const next = { ...item, ...patch };
    if (patch.step && patch.step !== item.step) {
      next.spent = { ...item.spent, [item.step]: at - item.stepAt };
      next.stepAt = at;
      next.done = patch.done || 0;
      next.total = patch.total || 0;
    }
    return next;
  }));
  change([...tasks, task]);
  return {
    id: task.id,
    update,
    end(ok = false, at = Date.now()) {
      const item = tasks.find((entry) => entry.id === task.id);
      if (!item) return;
      if (ok && at - item.startedAt >= 1000) rememberTimes(item.key, { total: at - item.startedAt, size: item.size, spent: { ...item.spent, [item.step]: at - item.stepAt } });
      if (ok) endedWell = task.id;
      change(tasks.filter((entry) => entry.id !== task.id));
    }
  };
}

/**
 * How far a task is: counted where something is counted, otherwise from the time the same thing
 * took last time (`estimated`). `fraction` is null when there is nothing to go by.
 */
export function progressOf(task, now = Date.now()) {
  const { steps, last } = task;
  const at = Math.max(0, steps.findIndex((item) => item.key === task.step));
  const scale = last?.size && task.size ? Math.min(4, Math.max(0.25, task.size / last.size)) : 1;
  // A step can be over before it is noticed: it then took next to nothing.
  const took = (item) => last?.spent?.[item.key] ?? 0;
  const known = last && steps.filter((item) => !took(item)).length <= Math.floor(steps.length / 4);
  const whole = known ? steps.reduce((sum, item) => sum + took(item), 0) || 1 : 1;
  const share = (item) => (known ? took(item) / whole : item.share);
  const spent = now - task.stepAt;
  const counted = task.total > 0;
  let inner;
  if (counted) inner = Math.min(1, task.done / task.total);
  else if (known) {
    const ratio = spent / Math.max(1, took(steps[at]) * scale);
    // Slower than last time: it goes on ever more slowly rather than wait at the end.
    inner = ratio < 0.9 ? ratio : 0.9 + 0.09 * (1 - Math.exp(-(ratio - 0.9)));
  } else if (steps.length > 1) inner = 0.95 * (1 - Math.exp(-spent / 12000));
  else inner = null;
  const before = steps.slice(0, at).reduce((sum, item) => sum + share(item), 0);
  return {
    step: steps[at],
    fraction: inner === null ? null : Math.min(0.99, before + share(steps[at]) * inner),
    estimated: !counted,
    elapsedMs: now - task.startedAt,
    lastMs: last ? last.total * scale : null
  };
}
