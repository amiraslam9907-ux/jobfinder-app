// Bump VERSION on every release (keep in sync with app.js) so phones pick up the update.
const VERSION = '1.1.0';
const CACHE = 'jobfinder-' + VERSION;
const FEED_CACHE = 'jobfinder-feed'; // kept across app updates; holds only the encrypted list
const ASSETS = ['./', './index.html', './styles.css', './app.js', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './icons/apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' })))));
});

self.addEventListener('activate', e => {
  // only touch our own caches: the to-do app lives on the same github.io address
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k.startsWith('jobfinder-') && k !== CACHE && k !== FEED_CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('message', e => { if (e.data === 'skipWaiting') self.skipWaiting(); });

// Job list: newest from the internet, else the last good copy (marked, so the app can say so).
async function feed(request) {
  const cache = await caches.open(FEED_CACHE);
  try {
    const r = await fetch(request, { signal: AbortSignal.timeout(15000) });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    await cache.put('feed', r.clone());
    return r;
  } catch (err) {
    const old = await cache.match('feed');
    if (!old) throw err;
    const headers = new Headers(old.headers);
    headers.set('X-From-Cache', '1');
    return new Response(old.body, { status: 200, headers });
  }
}

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  if (url.pathname.endsWith('/data/feed.json')) { e.respondWith(feed(e.request)); return; }
  e.respondWith(caches.open(CACHE).then(c => c.match(e.request, { ignoreSearch: true })).then(r => r || fetch(e.request)));
});
