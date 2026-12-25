import { useEffect, useLayoutEffect, useState } from 'react';

// Someone who asks their system for less motion gets none from scripts either; the style
// sheet covers everything that moves through CSS.
export function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

// New content settles in instead of snapping.
export function fadeIn(element) {
  if (!element?.animate || prefersReducedMotion()) return;
  element.animate([{ opacity: .25 }, { opacity: 1 }], { duration: 180, easing: 'ease' });
}

// A chart draws itself the first time it is seen and simply stands there from then on, however
// often the page is opened again.
const chartsShown = new Set();
export function useFirstShow(chart) {
  const [first] = useState(() => !chartsShown.has(chart));
  useEffect(() => { chartsShown.add(chart); }, [chart]);
  return first;
}

// Where the marker of the selected tab sits, so it can slide to the next one. Null while none
// of the tabs is the current page.
export function useSlidingMarker(row, active) {
  const [box, setBox] = useState(null);
  useLayoutEffect(() => {
    const element = row.current;
    if (!element) return undefined;
    const measure = () => {
      const current = element.querySelector('[aria-current="page"]');
      setBox((before) => {
        if (!current) return null;
        const next = { left: current.offsetLeft, width: current.offsetWidth };
        return before && before.left === next.left && before.width === next.width ? before : next;
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    for (const button of element.querySelectorAll('button')) observer.observe(button);
    return () => observer.disconnect();
  }, [row, active]);
  return box && { transform: `translateX(${box.left}px)`, width: box.width };
}

// Keeps the last value on screen for a moment after it is cleared, so a panel can slide out.
export function useLeaving(value, duration = 200) {
  const [kept, setKept] = useState(value);
  useEffect(() => {
    if (value) {
      setKept(value);
      return undefined;
    }
    const timer = setTimeout(() => setKept(null), prefersReducedMotion() ? 0 : duration);
    return () => clearTimeout(timer);
  }, [value, duration]);
  return { shown: value || kept, leaving: !value && Boolean(kept) };
}
