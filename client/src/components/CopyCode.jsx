import React, { useEffect, useState } from 'react';
import { Check, Copy } from 'lucide-react';

// The clipboard proper needs https; over plain http an off-screen field does the same.
async function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const field = document.createElement('textarea');
  field.value = text;
  field.style.cssText = 'position:fixed;opacity:0';
  document.body.appendChild(field);
  field.select();
  const done = document.execCommand('copy');
  field.remove();
  if (!done) throw new Error('copy');
}

/**
 * A code with a small button that copies it. In a table the button shows while the pointer is on
 * the row and takes no room; with `always` it stands beside the code.
 */
export default function CopyCode({ value, label, always = false, children }) {
  const [state, setState] = useState('');
  useEffect(() => {
    if (!state) return undefined;
    const timer = setTimeout(() => setState(''), 1400);
    return () => clearTimeout(timer);
  }, [state]);
  if (value === null || value === undefined || value === '') return children ?? '—';
  const text = String(value);
  const said = state === 'done' ? '已复制' : state === 'failed' ? '复制失败，请手动选择' : `复制${label}`;
  return (
    <span className={always ? 'copy-code always' : 'copy-code'}>
      {children ?? text}
      <button
        type="button"
        className={state ? `copy-button ${state}` : 'copy-button'}
        title={said}
        aria-label={state ? said : `复制${label} ${text}`}
        tabIndex={always ? undefined : -1}
        onClick={(event) => {
          event.stopPropagation();
          copyText(text).then(() => setState('done'), () => setState('failed'));
        }}
      >
        {state === 'done' ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
      </button>
      {state && <span className="rev-sr-only" role="status">{said}</span>}
    </span>
  );
}
