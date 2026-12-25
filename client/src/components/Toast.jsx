import React, { useEffect, useState } from 'react';
import { CircleCheck } from 'lucide-react';

const shownMs = 1800;

// A short confirmation at the bottom of the screen that goes away by itself. `toast` is
// { text }, a new object each time.
export default function Toast({ toast }) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!toast) return undefined;
    setOpen(true);
    const timer = setTimeout(() => setOpen(false), shownMs);
    return () => clearTimeout(timer);
  }, [toast]);
  return (
    <div className={`toast${open ? ' open' : ''}`} role="status">
      {toast && <><CircleCheck size={16} aria-hidden="true" />{toast.text}</>}
    </div>
  );
}
