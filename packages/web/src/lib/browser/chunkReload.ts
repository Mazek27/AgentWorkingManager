const KEY = 'awm.chunkReloadAt';
const WINDOW_MS = 10_000;

/** Reloads once when a lazy chunk fails to load (stale hashes after a deploy); a second failure within WINDOW_MS is left to the ErrorBoundary. */
export function handlePreloadError(
  event: Event,
  now = Date.now(),
  reload = () => window.location.reload(),
  store: Pick<Storage, 'getItem' | 'setItem'> = sessionStorage,
) {
  const last = Number(store.getItem(KEY) ?? 0);
  if (now - last < WINDOW_MS) return;
  store.setItem(KEY, String(now));
  event.preventDefault();
  reload();
}

export function installChunkReload() {
  window.addEventListener('vite:preloadError', (e) => handlePreloadError(e));
}
