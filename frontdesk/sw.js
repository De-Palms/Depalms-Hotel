const CACHE_NAME = 'dp-frontdesk-shell-v2';
const SHELL_ASSETS = [
  '/frontdesk/',
  '/frontdesk/index.html',
  '/frontdesk/admin.css',
  '/frontdesk/app.js',
  '/frontdesk/manifest.webmanifest',
  '/assets/logo/Logo-icon.png',
  '/assets/logo/android-chrome-192x192.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(SHELL_ASSETS)).catch(() => {})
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

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) return;
  if (event.request.method !== 'GET') return;

  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});

self.addEventListener('push', (event) => {
  let payload = {
    title: 'De Palms Front Desk Alert',
    body: 'New reservation or payment update.',
    tag: `dpb-${Date.now()}`,
    url: '/frontdesk/',
  };

  try {
    if (event.data) {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    }
  } catch {
    if (event.data) {
      payload.body = event.data.text();
    }
  }

  event.waitUntil(
    (async () => {
      await self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: '/assets/logo/android-chrome-192x192.png',
        badge: '/assets/logo/favicon-32x32.png',
        tag: payload.tag,
        renotify: true,
        requireInteraction: true,
        vibrate: [350, 120, 350, 120, 500],
        data: { url: payload.url || '/frontdesk/' },
      });

      const clientsList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clientsList) {
        client.postMessage({ type: 'PLAY_ALERT_TONE', payload });
      }
    })()
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/frontdesk/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if (client.url.includes('/frontdesk') && 'focus' in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
