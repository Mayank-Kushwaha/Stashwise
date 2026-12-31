// PWA service worker: caches only this app's own files. API calls are never cached.
// Network first, cache as offline fallback: an installed app (and the Share target) always runs the
// latest deployed code instead of a stale cached copy.
const V = 'stashwise-v11';
const SHELL = ['./', 'index.html', 'theme.js', 'app.css', 'app.js', 'reels-view.js', 'badimg.js', 'version.js', 'changelog.json', 'manifest.webmanifest', '../core/util.js', '../core/images.js', '../core/watch.js', '../core/reels.js', '../core/reelread.js', '../core/kv.js', '../core/vec.js', '../core/merge.js', '../core/search.js', '../core/topics.js', '../core/gist.js', '../core/ai.js', '../core/store.js', '../core/save.js', '../icons/icon192.png', '../icons/brand-64.png', '../icons/favicon-32.png', '../icons/favicon-16.png'];

self.addEventListener('install', e => e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k !== V).map(k => caches.delete(k)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin || u.pathname.endsWith('.zip')) return; // never serve a stale extension zip
  e.respondWith(caches.open(V).then(async c => {
    try {
      const r = await fetch(e.request, { cache: 'no-cache' });
      if (r.ok) c.put(u.origin + u.pathname, r.clone()); // drop ?url=… share params from the cache key
      return r;
    } catch {
      return (await c.match(e.request, { ignoreSearch: true })) || Response.error();
    }
  }));
});
