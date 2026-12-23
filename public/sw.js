const cacheName = 'krikbuzz-v2';
const snapshotPath = '/api/matches/demo/snapshot';
const shell = ['/', '/style.css', '/app.js', '/stadium.webp', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(shell)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(
    keys.filter(key => key.startsWith('krikbuzz-') && key !== cacheName).map(key => caches.delete(key)),
  )).then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname === snapshotPath) {
    event.respondWith((async () => {
      const cache = await caches.open(cacheName);
      try {
        const response = await fetch(new Request(event.request.url, { cache: 'no-store' }));
        if (response.ok) await cache.put(snapshotPath, response.clone());
        return response;
      } catch {
        const saved = await cache.match(snapshotPath);
        if (!saved) return Response.error();
        return new Response(saved.body, { headers: { 'Content-Type': 'application/json', 'X-Offline-Score': '1' } });
      }
    })());
  } else if (event.request.mode === 'navigate' || shell.includes(url.pathname)) {
    event.respondWith(fetch(event.request).catch(() => caches.match(event.request.mode === 'navigate' ? '/' : url.pathname)));
  }
});

self.addEventListener('message', event => {
  if (event.data?.type !== 'scorecard') return;
  event.waitUntil(caches.open(cacheName).then(cache => cache.put(snapshotPath, new Response(
    JSON.stringify(event.data.snapshot), { headers: { 'Content-Type': 'application/json' } },
  ))));
});
