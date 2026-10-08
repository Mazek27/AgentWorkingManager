import { useEffect, useRef, useState } from 'react';

/**
 * Infinite scroll: returns a callback ref for a sentinel element; `onLoadMore` runs whenever the sentinel comes
 * within `rootMargin` of the viewport while `enabled` (more pages, none loading). A fresh observer per enable also
 * fires for a sentinel that is still visible after a page loaded, so short pages keep loading. Without
 * IntersectionObserver (old browsers, tests) it does nothing; pair it with a "Load more" button.
 */
export function useInfiniteScroll<T extends Element>({
  enabled,
  onLoadMore,
  rootMargin = '300px',
}: {
  enabled: boolean;
  onLoadMore: () => void;
  rootMargin?: string;
}) {
  const [node, setNode] = useState<T | null>(null);
  const load = useRef(onLoadMore);
  load.current = onLoadMore;
  useEffect(() => {
    if (!node || !enabled || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) load.current();
      },
      { rootMargin },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [node, enabled, rootMargin]);
  return setNode;
}
