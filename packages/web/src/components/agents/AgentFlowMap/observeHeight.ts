/**
 * Reports the height of `el` now and on every resize, rounded up to whole pixels. The first report is synchronous: from
 * a ref callback it lands before the paint. Returns the cleanup. Without `ResizeObserver` only that first report.
 */
export function observeHeight(el: Element, onHeight: (height: number) => void): () => void {
  const report = () => onHeight(Math.ceil(el.getBoundingClientRect().height));
  report();
  if (typeof ResizeObserver === 'undefined') return () => {};
  const observer = new ResizeObserver(report);
  observer.observe(el);
  return () => observer.disconnect();
}
