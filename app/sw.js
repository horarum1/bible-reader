/* Service worker.
   - Install: caches the app shell (small, all-or-nothing).
   - Then downloads every data file in data/index.json one by one (resumable: files already
     cached are skipped, so an interrupted download continues on the next visit).
   - Serves everything cache-first, so the reader works fully offline.
   Bump VERSION whenever the app changes. Data files are re-downloaded only if VERSION changes. */
const VERSION = 'rc-2026-11-30-4';
const SHELL = [
  './', 'index.html', 'about.html', 'styles.css', 'app.js', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png',
  'fonts/SILEOT.ttf', 'fonts/GentiumPlus-Regular.woff2', 'fonts/GentiumPlus-Bold.woff2', 'fonts/GentiumPlus-Italic.woff2',
  'data/index.json', 'data/lemmas.json',
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(VERSION);
    await cache.addAll(SHELL);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

let downloading = null;
async function downloadAll() {
  const cache = await caches.open(VERSION);
  const index = await (await fetch('data/index.json', { cache: 'no-store' })).json();
  const files = index.files.map(f => 'data/' + f);
  let done = 0, failed = 0;
  const report = async () => {
    for (const c of await self.clients.matchAll()) c.postMessage({ type: 'progress', done, failed, total: files.length });
  };
  for (const f of files) {
    if (!(await cache.match(f))) {
      try { const r = await fetch(f); if (r.ok) await cache.put(f, r); else failed++; } catch (e) { failed++; }
    }
    done++;
    if (done % 5 === 0 || done === files.length) await report();
  }
  try { const r = await fetch('fonts/SBL_Hbrw.ttf'); if (r.ok) await cache.put('fonts/SBL_Hbrw.ttf', r); } catch (e) { /* optional */ }
  return { done, failed, total: files.length };
}

self.addEventListener('message', event => {
  if (event.data === 'download') {
    downloading = downloading || downloadAll().finally(() => { downloading = null; });
    event.waitUntil(downloading);
  }
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cache = await caches.open(VERSION);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      const res = await fetch(req);
      if (res.ok) cache.put(req, res.clone());
      return res;
    } catch (e) {
      if (req.mode === 'navigate') return (await cache.match('index.html')) || Response.error();
      return Response.error();
    }
  })());
});
