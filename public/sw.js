const CACHE_NAME = 'hospitality-os-shell-v4';
const STATIC_CACHE = 'hospitality-os-static-v4';
const APP_SHELL_URLS = [
  '/',
  '/offline',
  '/explore',
  '/login',
  '/staff/login',
  '/staff',
  '/manager',
  '/accountant',
  '/customer',
  '/brand/hospitality-os-wide.png',
  '/brand/hospitality-os-mark.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => Promise.allSettled(APP_SHELL_URLS.map((u) => cache.add(u))))
      .catch(() => undefined)
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  const allowed = new Set([CACHE_NAME, STATIC_CACHE]);
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => !allowed.has(k)).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (data.type === 'CLEAR_SENSITIVE_CACHE') {
    // Clear cached dynamic page shells on logout/session revocation while preserving static icons
    caches.delete(CACHE_NAME).catch(() => undefined);
  }
});

self.addEventListener('sync', (event) => {
  if (event.tag === 'hos-sync-queue') {
    event.waitUntil(
      self.clients.matchAll({ includeUncontrolled: true, type: 'window' }).then((clients) => {
        for (const client of clients) {
          client.postMessage({ type: 'HOS_BG_SYNC' });
        }
      })
    );
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Never cache unhashed Next.js dev chunks or local QA traffic on localhost
  if (url.hostname === '127.0.0.1' || url.hostname === 'localhost') return;

  // Never cache API responses in the service worker (authorized IndexedDB cache stores scoped non-secret snapshots only)
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(
      fetch(request).catch(
        () =>
          new Response(
            JSON.stringify({
              offline: true,
              error: 'No internet connection. Authorized local cache and offline queue remain available.',
            }),
            {
              status: 503,
              headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
            }
          )
      )
    );
    return;
  }

  // Static Next.js bundles & SVG images/icons: stale-while-revalidate for fast mobile transitions
  if (
    url.pathname.startsWith('/_next/static/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname.startsWith('/images/')
  ) {
    event.respondWith(
      caches.match(request).then((cached) => {
        const network = fetch(request)
          .then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches.open(STATIC_CACHE).then((c) => c.put(request, copy));
            }
            return res;
          })
          .catch(() => cached);
        return cached || network;
      })
    );
    return;
  }

  // Document & route navigations: network-first, fallback to matching cached route or /offline
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() =>
          caches
            .match(request)
            .then((cached) => cached || caches.match(url.pathname))
            .then((routeCached) => routeCached || caches.match('/offline'))
            .then((fallback) => fallback || caches.match('/'))
        )
    );
    return;
  }

  // Default GET assets
  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});
