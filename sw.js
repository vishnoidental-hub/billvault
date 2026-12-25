// BillVault Service Worker — Instant Stale-While-Revalidate App Shell + Background Web Push
// Safely handles Vercel cleanUrls (308 /index.html -> /) so navigation NEVER serves a redirected Response.
const CACHE_NAME = 'billvault-shell-v13';
const APP_SHELL = [
  './',
  './manifest.json',
  './css/styles.css',
  './js/config.js',
  './js/bill-scanner.js',
  './js/storage.js',
  './js/ui-charts.js',
  './js/app.js',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

// Ensures a cached Response never carries `redirected: true` (Chrome rejects redirected SW navigation responses with ERR_FAILED)
async function toCleanResponse(res) {
  if (!res || !res.redirected) return res;
  const body = await res.blob();
  const headers = new Headers(res.headers);
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers
  });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// Stale-While-Revalidate for app shell assets: 0ms instant boot from cache + silent background update
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (event.request.method !== 'GET') return;

  // Navigation requests (/, /index.html from installed PWAs, /?alert=due): always serve clean non-redirected './' shell
  if (event.request.mode === 'navigate') {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cachedShell = await cache.match('./');
        const revalidate = fetch('./', { cache: 'no-cache' })
          .then(async (netRes) => {
            if (netRes && netRes.status === 200) {
              const clean = await toCleanResponse(netRes.clone());
              await cache.put('./', clean);
              return netRes;
            }
            return null;
          })
          .catch(() => null);

        if (cachedShell) {
          event.waitUntil(revalidate);
          return toCleanResponse(cachedShell);
        }

        const fresh = await revalidate;
        if (fresh) return toCleanResponse(fresh);
        return new Response('Offline', { status: 503, statusText: 'Offline' });
      })
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(event.request);
      const networkPromise = fetch(event.request)
        .then(async (networkRes) => {
          if (networkRes && networkRes.status === 200 && !networkRes.redirected) {
            await cache.put(event.request, networkRes.clone());
          }
          return networkRes;
        })
        .catch(() => null);

      if (cached && !cached.redirected) {
        event.waitUntil(networkPromise);
        return cached;
      }

      const fresh = await networkPromise;
      if (fresh) return toCleanResponse(fresh);
      if (cached) return toCleanResponse(cached);
      return new Response('Offline', { status: 503, statusText: 'Offline' });
    })
  );
});

// Background Web Push Notification Listener (fires even when app/browser is closed!)
self.addEventListener('push', (event) => {
  let payload = {
    title: '🚨 BillVault Due Alert',
    body: 'You have upcoming or due bills requiring payment.',
    tag: 'billvault-due-alert',
    urgent: true,
    url: '/?alert=due'
  };

  if (event.data) {
    try {
      payload = { ...payload, ...event.data.json() };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  const options = {
    body: payload.body,
    icon: './icons/icon-192.png',
    badge: './icons/icon-192.png',
    tag: payload.tag || 'billvault-due-alert',
    renotify: true,
    requireInteraction: Boolean(payload.urgent),
    vibrate: payload.urgent ? [350, 120, 350, 120, 500] : [200, 100, 200],
    data: {
      url: payload.url || '/?alert=due'
    },
    actions: [
      { action: 'open', title: 'Open Due Bills' }
    ]
  };

  event.waitUntil(self.registration.showNotification(payload.title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = new URL(event.notification.data?.url || '/', self.location.origin).href;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windowClients) => {
      for (const client of windowClients) {
        if (client.url.startsWith(self.location.origin) && 'focus' in client) {
          client.navigate(targetUrl).catch(() => {});
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
