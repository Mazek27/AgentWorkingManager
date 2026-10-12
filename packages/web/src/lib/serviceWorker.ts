/**
 * Registers the AWM service worker (`public/sw.js`, CONTRACT "Web Push") in production builds, then hands it the asset
 * URLs this page loaded before it took control, so the installed app opens offline right away. Never throws.
 */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js')
      .then(() => navigator.serviceWorker.ready)
      .then((reg) => {
        const urls = performance
          .getEntriesByType('resource')
          .map((e) => e.name)
          .filter((u) => new URL(u).origin === location.origin && new URL(u).pathname.startsWith('/assets/'));
        reg.active?.postMessage({ type: 'awm:cache-assets', urls });
      })
      .catch((err: unknown) => console.warn('[awm] service worker registration failed', err));
  });
}
