import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { currentTasks, progressOf, slowAfterMs, subscribeTasks, wasAnswered } from '../progress.js';

const seconds = (ms) => (ms >= 60000 ? `${Math.floor(ms / 60000)} 分 ${Math.round((ms % 60000) / 1000)} 秒` : `${Math.round(ms / 1000)} 秒`);
const count = (value) => value.toLocaleString('zh-CN');
const megabytes = (value) => (value / 1048576).toFixed(1);

function amounts(task, step) {
  if (!task.total) return '';
  if (step.unit) return `${count(task.done)} / ${count(task.total)} ${step.unit}`;
  return `${megabytes(task.done)} / ${megabytes(task.total)} MB`;
}

// What takes longer than a few seconds, with how far it is. One at a time: an import before
// anything that is merely being read.
export default function ProgressCard() {
  const tasks = useSyncExternalStore(subscribeTasks, currentTasks);
  const [now, setNow] = useState(() => Date.now());
  // The card that just finished, for the moment it takes to fill up and go.
  const [done, setDone] = useState(null);
  const waiting = tasks.length > 0;
  useEffect(() => {
    if (!waiting) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [waiting]);

  const slow = tasks.filter((task) => now - task.startedAt >= slowAfterMs);
  const task = slow.find((item) => item.size > 0) || slow[0] || null;
  const [shown, setShown] = useState(null);
  useEffect(() => {
    if (task) { setShown(task); setDone(null); return undefined; }
    if (!shown) return undefined;
    if (wasAnswered(shown.id)) setDone(shown);
    setShown(null);
    return undefined;
  }, [task, shown]);
  useEffect(() => {
    if (!done) return undefined;
    const timer = setTimeout(() => setDone(null), 450);
    return () => clearTimeout(timer);
  }, [done]);

  const item = task || done;
  if (!item) return null;
  const { step, fraction, estimated, elapsedMs, lastMs } = progressOf(item, now);
  const share = done && !task ? 1 : fraction;
  const percent = share === null ? null : Math.round(share * 100);
  const detail = [step.label, amounts(item, step)].filter(Boolean).join(' ');
  return (
    <div className={`progress-card${task ? '' : ' done'}`} role="status">
      <div className="progress-head">
        <strong>正在{item.label}</strong>
        {item.name && <span title={item.name}>{item.name}</span>}
        {percent !== null && <b>{estimated && percent < 100 ? '约 ' : ''}{percent}%</b>}
      </div>
      <div className={`progress-bar${share === null ? ' unknown' : ''}`} role="progressbar" aria-label={`正在${item.label}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent ?? undefined}>
        <i style={share === null ? undefined : { transform: `scaleX(${share})` }} />
      </div>
      <div className="progress-foot">
        <span>{detail}</span>
        <span>已用 {seconds(elapsedMs)}{lastMs ? `，上次约 ${seconds(lastMs)}` : ''}</span>
      </div>
    </div>
  );
}
