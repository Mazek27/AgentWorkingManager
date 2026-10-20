import type { ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';

/**
 * Mounts `children` (and so their queries) only once the placeholder is near the viewport, or at once when `force` is
 * set (a location hash names the section) or there is no IntersectionObserver (tests, old browsers). Once mounted it
 * stays mounted. The placeholder keeps the anchor `id` and a `minHeight` so scrolling and anchors still work.
 */
export function LazyMount({
  id,
  force = false,
  minHeight = 160,
  rootMargin = '400px',
  children,
}: {
  id?: string;
  force?: boolean;
  minHeight?: number;
  rootMargin?: string;
  children: ReactNode;
}) {
  const noObserver = typeof IntersectionObserver === 'undefined';
  const [seen, setSeen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const show = seen || force || noObserver;
  useEffect(() => {
    const node = ref.current;
    if (show || !node) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setSeen(true);
      },
      { rootMargin },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [show, rootMargin]);
  if (show) return <>{children}</>;
  return <div ref={ref} id={id} style={{ minHeight }} aria-hidden="true" />;
}
