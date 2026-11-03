/* AWM service worker (CONTRACT "Web Push"): Web Push notifications and a read-only offline copy of the board.
 * Plain JS served as-is from `public/` (not bundled); registered by `src/lib/browser/serviceWorker.ts` in production builds.
 *
 * - push: shows the server's PushPayload `{kind, title, body, tag, url}`; the tag dedupes against the in-tab
 *   notification of the same activity.
 * - notificationclick: focuses an open AWM window and navigates it to `url`, else opens a new one.
 * - fetch: GET /api reads are network first; a 200 JSON answer is stored (with the time in `X-AWM-Cached-At`) and served
 *   from the cache when the network fails, marked `X-AWM-Offline: <time>` so the UI shows the offline banner.
 *   Navigations fall back to the cached app shell; hashed `/assets/` files are cache first.
 * - message `awm:cache-api {url, body}`: a read the page got over the WebSocket (CONTRACT "Reads over WebSocket"),
 *   stored like a network answer so the offline copy stays fresh.
 */

const SHELL_CACHE = 'awm-shell-v1';
const API_CACHE = 'awm-api-v1';
const API_CACHE_MAX = 300;
/** Reads that must never come from the cache: the live stream, probes, search, push settings. */
const API_NO_CACHE = /^\/api\/(health|search|push)(\/|$|\?)/;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(['/', '/manifest.webmanifest']))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  const keep = new Set([SHELL_CACHE, API_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(names.filter((n) => n.startsWith('awm-') && !keep.has(n)).map((n) => caches.delete(n))),
      )
      .then(() => self.clients.claim()),
  );
});

/** The page sends the asset URLs it loaded before the worker took control, so the shell works offline at once. */
self.addEventListener('message', (event) => {
  const data = event.data;
  if (data && data.type === 'awm:cache-assets' && Array.isArray(data.urls)) {
    const urls = data.urls.filter(
      (u) => typeof u === 'string' && new URL(u, self.location.origin).pathname.startsWith('/assets/'),
    );
    event.waitUntil(
      caches
        .open(SHELL_CACHE)
        .then((cache) => cache.addAll(urls))
        .catch(() => undefined),
    );
  }
  if (data && data.type === 'awm:cache-api' && typeof data.url === 'string') {
    const url = new URL(data.url, self.location.origin);
    if (url.origin !== self.location.origin || !url.pathname.startsWith('/api/') || API_NO_CACHE.test(url.pathname))
      return;
    let body;
    try {
      body = JSON.stringify(data.body);
    } catch {
      return;
    }
    if (body === undefined) return;
    const headers = new Headers({ 'content-type': 'application/json' });
    event.waitUntil(storeApi(new Request(url.href), body, 'OK', headers).catch(() => undefined));
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Signing out drops the cached board data of that user.
  if (url.pathname === '/api/auth' && req.method === 'DELETE') {
    event.respondWith(fetch(req).then((res) => caches.delete(API_CACHE).then(() => res)));
    return;
  }
  if (req.method !== 'GET') return;

  if (url.pathname.startsWith('/api/')) {
    if (API_NO_CACHE.test(url.pathname)) return;
    event.respondWith(apiNetworkFirst(req));
    return;
  }
  if (req.mode === 'navigate') {
    event.respondWith(navigationNetworkFirst(req));
    return;
  }
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(cacheFirst(req));
  }
});

async function apiNetworkFirst(req) {
  try {
    const res = await fetch(req);
    if (res.ok && res.status === 200 && (res.headers.get('content-type') || '').includes('application/json')) {
      await storeApi(req, await res.clone().arrayBuffer(), res.statusText, new Headers(res.headers));
    }
    return res;
  } catch (err) {
    const cached = await caches.match(req, { cacheName: API_CACHE });
    if (!cached) throw err;
    const headers = new Headers(cached.headers);
    headers.set('X-AWM-Offline', cached.headers.get('X-AWM-Cached-At') || '');
    return new Response(await cached.arrayBuffer(), { status: 200, statusText: cached.statusText, headers });
  }
}

/** Stores a 200 JSON read with the time in `X-AWM-Cached-At`. */
async function storeApi(req, body, statusText, headers) {
  headers.set('X-AWM-Cached-At', new Date().toISOString());
  const cache = await caches.open(API_CACHE);
  await cache.put(req, new Response(body, { status: 200, statusText, headers }));
  trimApiCache(cache);
}

/** Keeps at most API_CACHE_MAX entries (oldest inserted first out). */
async function trimApiCache(cache) {
  const keys = await cache.keys();
  for (let i = 0; i < keys.length - API_CACHE_MAX; i++) await cache.delete(keys[i]);
}

async function navigationNetworkFirst(req) {
  try {
    const res = await fetch(req);
    if (res.ok) {
      const cache = await caches.open(SHELL_CACHE);
      await cache.put('/', res.clone());
    }
    return res;
  } catch (err) {
    const shell = await caches.match('/', { cacheName: SHELL_CACHE });
    if (shell) return shell;
    throw err;
  }
}

async function cacheFirst(req) {
  const cached = await caches.match(req, { cacheName: SHELL_CACHE });
  if (cached) return cached;
  const res = await fetch(req);
  if (res.ok) {
    const cache = await caches.open(SHELL_CACHE);
    await cache.put(req, res.clone());
  }
  return res;
}

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'AWM', body: event.data ? event.data.text() : '' };
  }
  const title = typeof data.title === 'string' && data.title ? data.title : 'AWM';
  event.waitUntil(
    // A visible AWM tab shows the same event as an in-app card (notification stack): no system notification then.
    self.clients
      .matchAll({ type: 'window', includeUncontrolled: true })
      .then((windows) => windows.some((w) => w.visibilityState === 'visible'))
      .catch(() => false)
      .then((visible) => {
        if (visible) return undefined;
        return self.registration.showNotification(title, {
          body: typeof data.body === 'string' ? data.body : '',
          tag: typeof data.tag === 'string' ? data.tag : undefined,
          icon: '/icons/icon-192.png',
          badge: '/icons/icon-192.png',
          data: { url: typeof data.url === 'string' && data.url.startsWith('/') ? data.url : '/' },
        });
      }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const path = (event.notification.data && event.notification.data.url) || '/';
  const target = new URL(path, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (windows) => {
      const win = windows.find((w) => new URL(w.url).origin === self.location.origin);
      if (win) {
        await win.focus();
        if ('navigate' in win) {
          try {
            return await win.navigate(target);
          } catch {
            // not controlled by this worker yet: fall through to a new window
          }
        }
      }
      return self.clients.openWindow(target);
    }),
  );
});
