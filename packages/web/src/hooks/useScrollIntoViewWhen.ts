import { useEffect, useRef } from 'react';

/** Scrolls the element into view (nearest edge) when it becomes selected by keyboard navigation. */
export function useScrollIntoViewWhen<T extends HTMLElement>(selected: boolean) {
  const ref = useRef<T>(null);
  useEffect(() => {
    if (selected) ref.current?.scrollIntoView?.({ block: 'nearest' });
  }, [selected]);
  return ref;
}
