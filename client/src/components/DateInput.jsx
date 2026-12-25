import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, ChevronLeft, ChevronRight } from 'lucide-react';
import { displayDate, inRange, isValidValue, monthDays, parseTyped, shiftDay, shiftMonth } from '../dates.js';
import { beijingDate } from '../utils.js';

const weekdays = ['一', '二', '三', '四', '五', '六', '日'];

// The panel under the field: a month of days, or a year of months. For a day the title switches
// to the months, to get further away quickly.
function Calendar({ type, value, min, max, clearable, takeFocus, onPick }) {
  const today = beijingDate();
  const start = isValidValue(type, value) ? value : type === 'date' ? today : today.slice(0, 7);
  const [cursor, setCursor] = useState(start);
  const [months, setMonths] = useState(type === 'month');
  const [step, setStep] = useState('');
  const follow = useRef(takeFocus);
  const grid = useRef(null);
  const month = cursor.slice(0, 7);
  const year = cursor.slice(0, 4);

  useEffect(() => {
    if (follow.current) grid.current?.querySelector('[tabindex="0"]')?.focus();
  }, [cursor, months]);

  function turn(by) {
    setStep(by > 0 ? 'on' : 'back');
    follow.current = false;
    setCursor(shiftMonth(cursor, months ? by * 12 : by));
  }
  function move(next) {
    if (next.slice(0, months ? 4 : 7) !== cursor.slice(0, months ? 4 : 7)) setStep(next > cursor ? 'on' : 'back');
    follow.current = true;
    setCursor(next);
  }
  function onKeyDown(event) {
    const by = months
      ? { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -4, ArrowDown: 4, PageUp: -12, PageDown: 12 }[event.key]
      : { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
    const byMonth = !months && { PageUp: -1, PageDown: 1 }[event.key];
    if (!by && !byMonth) return;
    event.preventDefault();
    move(byMonth ? shiftMonth(cursor, byMonth) : months ? shiftMonth(cursor, by) : shiftDay(cursor, by));
  }
  function pickMonth(next) {
    if (type === 'month') { onPick(next); return; }
    follow.current = true;
    const at = (item) => Number(item.slice(0, 4)) * 12 + Number(item.slice(5, 7));
    setCursor(shiftMonth(cursor, at(next) - at(cursor)));
    setMonths(false);
    setStep('');
  }
  const allowed = (item) => inRange(item, min.slice(0, item.length), max.slice(0, item.length));
  const now = type === 'date' ? today : today.slice(0, 7);

  return (
    <>
      <div className="calendar-head">
        <button type="button" aria-label={months ? '上一年' : '上个月'} onClick={() => turn(-1)}><ChevronLeft size={16} /></button>
        {type === 'date'
          ? <button type="button" className="calendar-title" aria-expanded={months} title={months ? '回到日期' : '选择月份'} onClick={() => { follow.current = false; setStep(''); setMonths(!months); }}>{months ? `${year}年` : `${year}年${Number(month.slice(5))}月`}</button>
          : <strong className="calendar-title">{year}年</strong>}
        <button type="button" aria-label={months ? '下一年' : '下个月'} onClick={() => turn(1)}><ChevronRight size={16} /></button>
      </div>
      <div className="calendar-window" onKeyDown={onKeyDown}>
        {months ? (
          <div className={`calendar-months ${step}`} key={`y${year}`} ref={grid} role="group" aria-label={`${year}年`}>
            {Array.from({ length: 12 }, (_, index) => {
              const item = `${year}-${String(index + 1).padStart(2, '0')}`;
              return (
                <button key={item} type="button" tabIndex={item === month ? 0 : -1} disabled={!allowed(item)} aria-pressed={item === (value || '').slice(0, 7)} aria-current={item === today.slice(0, 7) ? 'date' : undefined} onClick={() => pickMonth(item)}>
                  {index + 1}月
                </button>
              );
            })}
          </div>
        ) : (
          <div className={`calendar-days ${step}`} key={month} ref={grid} role="group" aria-label={`${year}年${Number(month.slice(5))}月`}>
            {weekdays.map((name) => <span key={name} aria-hidden="true">{name}</span>)}
            {monthDays(month).map((item) => (
              <button
                key={item.value}
                type="button"
                className={item.outside ? 'outside' : undefined}
                tabIndex={item.value === cursor ? 0 : -1}
                disabled={!allowed(item.value)}
                aria-label={`${Number(item.value.slice(0, 4))}年${Number(item.value.slice(5, 7))}月${item.day}日`}
                aria-pressed={item.value === value}
                aria-current={item.value === today ? 'date' : undefined}
                onClick={() => onPick(item.value)}
              >
                {item.day}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="calendar-foot">
        {clearable && <button type="button" disabled={!value} onClick={() => onPick('')}>清除</button>}
        <button type="button" disabled={!allowed(now)} onClick={() => onPick(now)}>{type === 'date' ? '今天' : '本月'}</button>
      </div>
    </>
  );
}

/**
 * A day or a month: typed, or picked from a panel in the system's own look. Takes the place of
 * <input type="date"> and <input type="month">, with the same values and the same onChange.
 */
export default function DateInput({ type = 'date', value, onChange, min = '', max = '', required = false, disabled = false, clearable = !required, ...input }) {
  const current = value ?? '';
  const [typed, setTyped] = useState(null);
  const [open, setOpen] = useState('');
  const field = useRef(null);
  const text = useRef(null);
  const panel = useRef(null);

  function commit(next) {
    setTyped(null);
    if (next !== current) onChange({ target: { value: next } });
  }
  // What was typed counts once it is finished; what is no date gives way to the date before.
  function settle() {
    if (typed === null) return;
    const next = typed.trim() ? parseTyped(type, typed) : '';
    if (next ? inRange(next, min, max) : next === '' && clearable) commit(next);
    else setTyped(null);
  }
  function close(refocus) {
    setOpen('');
    if (refocus) text.current?.focus();
  }

  // Under the field, or above it where there is no room; it follows when something scrolls.
  useLayoutEffect(() => {
    if (!open) return undefined;
    const element = panel.current;
    element.showPopover?.();
    function place() {
      const at = field.current.getBoundingClientRect();
      const below = at.bottom + 6;
      const above = at.top - 6 - element.offsetHeight;
      const up = below + element.offsetHeight > window.innerHeight - 8 && above > 8;
      element.style.top = `${up ? above : below}px`;
      // From the field's left edge, or back from its right one near the edge of the window.
      const room = document.documentElement.clientWidth - 8;
      element.style.left = `${Math.max(8, at.left + element.offsetWidth <= room ? at.left : Math.min(at.right, room) - element.offsetWidth)}px`;
      element.classList.toggle('up', up);
    }
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    const outside = (event) => { if (!field.current?.contains(event.target) && !panel.current?.contains(event.target)) setOpen(''); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  function onKeyDown(event) {
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      close(true);
    } else if (event.key === 'ArrowDown' && event.currentTarget === text.current) {
      event.preventDefault();
      setOpen('keys');
    } else if (event.key === 'Enter' && event.currentTarget === text.current) {
      settle();
      if (open) { event.preventDefault(); setOpen(''); }
    }
  }
  const leaving = (event) => {
    if (open && !field.current?.contains(event.relatedTarget) && !panel.current?.contains(event.relatedTarget) && event.relatedTarget) setOpen('');
  };

  return (
    <span className="date-field" ref={field}>
      <input
        {...input}
        ref={text}
        type="text"
        // A touch screen picks from the panel; its keyboard would only cover it.
        inputMode={window.matchMedia?.('(pointer: coarse)').matches ? 'none' : 'text'}
        autoComplete="off"
        required={required}
        disabled={disabled}
        placeholder={type === 'date' ? '年-月-日' : '年-月'}
        aria-haspopup="dialog"
        aria-expanded={Boolean(open)}
        value={typed ?? displayDate(type, current)}
        onChange={(event) => setTyped(event.target.value)}
        onClick={() => setOpen(open || 'pointer')}
        onBlur={(event) => { settle(); leaving(event); }}
        onKeyDown={onKeyDown}
      />
      <button type="button" tabIndex={-1} aria-label="打开日历" disabled={disabled} onClick={() => { setOpen(open ? '' : 'pointer'); text.current?.focus(); }}><CalendarDays size={15} /></button>
      {open && createPortal(
        <div className="calendar" popover="manual" role="dialog" aria-label={type === 'date' ? '选择日期' : '选择月份'} ref={panel} onKeyDown={onKeyDown} onBlur={leaving} onMouseDown={(event) => event.stopPropagation()}>
          <Calendar type={type} value={current} min={min} max={max} clearable={clearable} takeFocus={open === 'keys'} onPick={(next) => { commit(next); close(true); }} />
        </div>,
        field.current?.closest('dialog') ?? document.body
      )}
    </span>
  );
}
