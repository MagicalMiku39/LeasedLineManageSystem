import { useLayoutEffect, useRef } from 'react';

// When a side panel closes, the keyboard goes back to what opened it, unless it has moved on by
// then. The opener is read before the panel takes the focus for its close button.
export function useReturnFocus(open) {
  const opener = useRef(null);
  useLayoutEffect(() => {
    if (!open) return undefined;
    opener.current = document.activeElement;
    return () => {
      if (document.activeElement !== document.body && !document.activeElement?.closest('.drawer')) return;
      // The opener may sit in a panel underneath, which only answers again once this one is gone.
      setTimeout(() => {
        if (opener.current?.isConnected) opener.current.focus({ preventScroll: true });
      });
    };
  }, [open]);
}
