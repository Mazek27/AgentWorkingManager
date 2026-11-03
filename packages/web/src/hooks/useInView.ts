import { useEffect, useRef, useState } from 'react';

/**
 * True once the element has been in view (first time only). Guarded: without `IntersectionObserver` (old browsers,
 * tests) it reports true after mount, and `immediate` (reduced motion) skips the wait. False on the server.
 */
export function useInView<T extends Element>(immediate = false) {
  const ref = useRef<T | null>(null);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (seen) return;
    const el = ref.current;
    if (immediate || !el || typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return;
    }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        setSeen(true);
        io.disconnect();
      }
    });
    io.observe(el);
    return () => io.disconnect();
  }, [immediate, seen]);
  return { ref, seen };
}
