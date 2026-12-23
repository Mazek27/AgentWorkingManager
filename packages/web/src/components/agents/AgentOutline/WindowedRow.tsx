import { type ReactNode, useEffect, useRef, useState } from 'react';

/** A row never drawn yet: about one card without a WorkingPill. */
const ESTIMATE_PX = 72;

/**
 * Draws `children` only while the row is near the viewport; off screen it is an empty box of the last measured height,
 * so the page keeps its length (thousands of agents with "Show removed" on). A row holding the focus stays drawn.
 * Without an IntersectionObserver (tests, old browsers) it is always drawn.
 * shortcut: browser find-in-page sees only the drawn rows; add a name filter if people need to search the outline.
 */
export function WindowedRow({ children }: { children: ReactNode }) {
  const observable = typeof IntersectionObserver !== 'undefined';
  const [near, setNear] = useState(!observable);
  const height = useRef(ESTIMATE_PX);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!observable || !node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        if (!entry.isIntersecting) {
          if (node.contains(document.activeElement)) return;
          height.current = entry.boundingClientRect.height || height.current;
        }
        setNear(entry.isIntersecting);
      },
      { rootMargin: '1000px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [observable]);
  return (
    <div ref={ref} style={near ? undefined : { height: height.current }}>
      {near && children}
    </div>
  );
}
