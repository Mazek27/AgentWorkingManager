import { useEffect } from 'react';
import { useLocation } from 'react-router';

/** The element id of a location hash (`#webhooks` -> `webhooks`, decoded), or null for none. Pure. */
export function hashTarget(hash: string): string | null {
  const raw = hash.startsWith('#') ? hash.slice(1) : hash;
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Scrolls the element named by `location.hash` into view once `ready` (the data that renders it has loaded) and
 * again on every navigation to a hash (also a repeated click on the same anchor link: Overview group anchors,
 * Settings sections).
 */
export function useScrollToHash(ready = true): void {
  const { hash, key } = useLocation();
  useEffect(() => {
    if (!ready) return;
    const id = hashTarget(hash);
    if (id) document.getElementById(id)?.scrollIntoView({ block: 'start' });
  }, [hash, key, ready]);
}
