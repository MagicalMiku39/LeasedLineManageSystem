import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { GripVertical, Plus, Search } from 'lucide-react';
import { isAbort, jsonBody, requestJson } from './api.js';
import { InlineError } from './components/Feedback.jsx';
import { prefersReducedMotion } from './components/motion.js';
import { operationsSections, orderSections } from './preferences.js';
import { beijingTime } from './utils.js';

const layoutOf = (sections) => sections.map((item) => `${item.key}:${item.visible}`).join(' ');
const sameNames = (left, right) => left.length === right.length && left.every((name) => right.includes(name));

// Saves one setting and says how it went, beside the button that did it.
function useSaving(key, onSaved) {
  const [state, setState] = useState({ busy: false, saved: false, error: '' });
  async function save(value) {
    setState({ busy: true, saved: false, error: '' });
    try {
      const data = await requestJson(`/settings/preferences/${key}`, jsonBody('PUT', { value }));
      setState({ busy: false, saved: true, error: '' });
      onSaved(data);
    } catch (error) {
      setState({ busy: false, saved: false, error: `保存失败：${error.message}` });
    }
  }
  return { ...state, save, touch: () => setState((current) => (current.saved || current.error ? { ...current, saved: false, error: '' } : current)) };
}

function SaveRow({ saving, changed, updated, onSave, disabled, children }) {
  return (
    <>
      <InlineError message={saving.error} />
      <div className="settings-actions">
        <span className="subtle settings-updated" role="status">
          {changed ? '有未保存的修改' : saving.saved ? '已保存' : updated ? `最近修改 ${beijingTime(updated.at)}${updated.by ? ` · ${updated.by}` : ''}` : ''}
        </span>
        {children}
        <button type="button" className="primary" disabled={!changed || disabled || saving.busy} onClick={onSave}>{saving.busy ? '保存中…' : '保存'}</button>
      </div>
    </>
  );
}

/** 运营中心's sub-menu: which entries it shows, and in what order. */
export function SectionsSetting({ sections, updated, onSaved }) {
  const [draft, setDraft] = useState(sections);
  const [dragged, setDragged] = useState(null);
  const saving = useSaving('operationsSections', onSaved);
  const list = useRef(null);
  // Where each row was last seen, so it can slide from there to its new place.
  const places = useRef(new Map());
  const stopDrag = useRef(null);
  const refocus = useRef(null);
  const shownCount = draft.filter((item) => item.visible).length;
  const changed = layoutOf(draft) !== layoutOf(sections);

  function slide(row, distance) {
    if (!distance || prefersReducedMotion()) return;
    row.animate([{ transform: `translateY(${distance}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.2, 0, 0, 1)' });
  }

  useLayoutEffect(() => {
    for (const row of list.current.children) {
      const before = places.current.get(row.dataset.key);
      if (before !== undefined) slide(row, before - row.offsetTop);
      places.current.set(row.dataset.key, row.offsetTop);
      if (refocus.current === row.dataset.key) row.querySelector('.section-grip').focus();
    }
    refocus.current = null;
  }, [draft]);

  useEffect(() => () => stopDrag.current?.(), []);

  function change(next) {
    saving.touch();
    setDraft(next);
  }

  function move(from, to) {
    if (to < 0 || to >= draft.length || from === to) return false;
    const next = [...draft];
    next.splice(to, 0, ...next.splice(from, 1));
    change(next);
    return true;
  }

  // The row follows the pointer and the others make room; the order changes on letting go. A
  // mouse may take the row anywhere, a finger by its grip, so the page still scrolls.
  function startDrag(event, from) {
    const grip = event.target.closest('.section-grip');
    if (stopDrag.current || event.button !== 0 || event.target.closest('label') || (event.pointerType !== 'mouse' && !grip)) return;
    const rows = [...list.current.children];
    const boxes = rows.map((row) => ({ top: row.offsetTop, height: row.offsetHeight, middle: row.offsetTop + row.offsetHeight / 2 }));
    const held = boxes[from];
    const lowest = boxes.at(-1).top + boxes.at(-1).height - held.height;
    const { pointerId, clientY: startY } = event;
    let distance = 0;
    let to = from;

    function onMove(moveEvent) {
      if (moveEvent.pointerId !== pointerId) return;
      distance = Math.min(lowest - held.top, Math.max(boxes[0].top - held.top, moveEvent.clientY - startY));
      // A neighbour gives way once the held row's edge has passed its middle, the first and last too.
      const top = held.top + distance;
      to = from;
      rows.forEach((row, index) => {
        let shift = 0;
        if (index > from && top + held.height > boxes[index].middle) {
          shift = -held.height;
          to = Math.max(to, index);
        } else if (index < from && top < boxes[index].middle) {
          shift = held.height;
          to = Math.min(to, index);
        }
        row.style.transform = index === from ? `translateY(${distance}px)` : shift ? `translateY(${shift}px)` : '';
      });
    }

    function finish(keep) {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKey, true);
      stopDrag.current = null;
      const target = keep ? to : from;
      for (const row of rows) row.style.transform = '';
      setDragged(null);
      // The others already stand where they belong; only the held row still has a way to go.
      if (target === from) {
        slide(rows[from], distance);
        return;
      }
      rows.forEach((row, index) => {
        const shift = index > from && index <= target ? -held.height : index < from && index >= target ? held.height : 0;
        places.current.set(row.dataset.key, boxes[index].top + (index === from ? distance : shift));
      });
      move(from, target);
    }
    const onUp = (upEvent) => { if (upEvent.pointerId === pointerId) finish(true); };
    const onCancel = (cancelEvent) => { if (cancelEvent.pointerId === pointerId) finish(false); };
    const onKey = (keyEvent) => { if (keyEvent.key === 'Escape') { keyEvent.stopPropagation(); finish(false); } };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKey, true);
    stopDrag.current = () => finish(false);
    setDragged(draft[from].key);
  }

  return (
    <>
      <ol className={`section-order${dragged ? ' sorting' : ''}`} ref={list}>
        {draft.map((item, index) => (
          <li
            key={item.key}
            data-key={item.key}
            className={[item.visible ? '' : 'hidden-section', dragged === item.key ? 'dragging' : ''].filter(Boolean).join(' ') || undefined}
            onPointerDown={(event) => startDrag(event, index)}
          >
            <button
              type="button"
              className="section-grip"
              title="拖动排序"
              aria-label={`${item.label}，第 ${index + 1} 位，共 ${draft.length} 位，拖动或按上下方向键排序`}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
                event.preventDefault();
                if (move(index, index + (event.key === 'ArrowUp' ? -1 : 1))) refocus.current = item.key;
              }}
            >
              <GripVertical size={16} aria-hidden="true" />
            </button>
            <span className="section-name">{item.label}</span>
            <label className={`kpi-mode-toggle${item.visible ? ' active' : ''}`} title={item.visible && shownCount === 1 ? '至少保留一个显示的子菜单' : undefined}>
              <span>{item.visible ? '显示' : '隐藏'}</span>
              <input
                type="checkbox"
                role="switch"
                aria-label={`显示 ${item.label}`}
                checked={item.visible}
                disabled={item.visible && shownCount === 1}
                onChange={(event) => change(draft.map((row) => (row.key === item.key ? { ...row, visible: event.target.checked } : row)))}
              />
              <span className="kpi-toggle-track" aria-hidden="true"><span className="kpi-toggle-thumb" /></span>
            </label>
          </li>
        ))}
      </ol>
      <SaveRow saving={saving} changed={changed} updated={updated} onSave={() => saving.save(draft.map(({ key, visible }) => ({ key, visible })))}>
        <button type="button" disabled={layoutOf(draft) === layoutOf(orderSections(null))} onClick={() => change(operationsSections.map((item) => ({ ...item, visible: true })))}>恢复初始顺序</button>
      </SaveRow>
    </>
  );
}

/** The managers every page offers as 指定 N 位客户经理; N is however many are ticked. */
export function ManagersSetting({ names, updated, onSaved }) {
  const [draft, setDraft] = useState(names);
  const [known, setKnown] = useState({ rows: [], loading: true, error: '', revision: 0 });
  const [search, setSearch] = useState('');
  const [onlyPicked, setOnlyPicked] = useState(false);
  const saving = useSaving('defaultManagers', onSaved);
  const changed = !sameNames(draft, names);

  useEffect(() => {
    const controller = new AbortController();
    setKnown((current) => ({ ...current, loading: true, error: '' }));
    requestJson('/settings/preferences/managers', { signal: controller.signal })
      .then((data) => setKnown((current) => ({ ...current, rows: data.managers, loading: false })))
      .catch((error) => { if (!isAbort(error)) setKnown((current) => ({ ...current, loading: false, error: `客户经理名单读取失败：${error.message}` })); });
    return () => controller.abort();
  }, [known.revision]);

  // The saved list first, then everyone else by lines in service; ticking never moves a row.
  const rows = useMemo(() => {
    const lines = new Map(known.rows.map((row) => [row.name, row.activeLines]));
    const order = [...new Set([...names, ...known.rows.map((row) => row.name), ...draft])];
    return order.map((name) => ({ name, activeLines: lines.get(name) }));
  }, [known.rows, names, draft]);
  const typed = search.trim();
  const shown = rows.filter((row) => row.name.includes(typed) && (!onlyPicked || draft.includes(row.name)));
  const canAdd = typed && !known.loading && !rows.some((row) => row.name === typed);

  function change(next) {
    saving.touch();
    setDraft(next);
  }

  return (
    <>
      <div className="manager-setting-tools">
        <div className="scope-actions" role="group" aria-label="显示哪些客户经理">
          <button type="button" aria-pressed={!onlyPicked} onClick={() => setOnlyPicked(false)}>全部 {rows.length}</button>
          <button type="button" aria-pressed={onlyPicked} onClick={() => setOnlyPicked(true)}>已选 {draft.length}</button>
        </div>
        <label className="search-box"><Search size={16} /><input aria-label="搜索客户经理" placeholder="搜索姓名，或输入新姓名添加" maxLength={40} value={search} onChange={(event) => setSearch(event.target.value)} /></label>
        {canAdd && <button type="button" onClick={() => { change([...draft, typed]); setSearch(''); }}><Plus size={15} />添加“{typed}”</button>}
      </div>
      <InlineError message={known.error} onRetry={() => setKnown((current) => ({ ...current, revision: current.revision + 1 }))} />
      <div className="manager-setting-list" role="group" aria-label="默认客户经理">
        {shown.map((row) => (
          <label key={row.name}>
            <input type="checkbox" checked={draft.includes(row.name)} onChange={(event) => change(event.target.checked ? [...draft, row.name] : draft.filter((name) => name !== row.name))} />
            <span>{row.name}<small>{known.loading ? '' : row.activeLines === undefined ? (known.error ? '' : '台账和集团清单中没有') : `在用专线 ${row.activeLines} 条`}</small></span>
          </label>
        ))}
        {shown.length === 0 && <p className="subtle">{known.loading ? '正在读取客户经理…' : typed ? '没有匹配的客户经理' : '还没有选择客户经理'}</p>}
      </div>
      <SaveRow saving={saving} changed={changed} updated={updated} disabled={draft.length === 0} onSave={() => saving.save(draft)}>
        {changed && <button type="button" onClick={() => change(names)}>撤销修改</button>}
      </SaveRow>
      {draft.length === 0 && <p className="subtle">至少选择一位客户经理才能保存</p>}
    </>
  );
}
