// Version is injected from package.json by scripts/build.mjs so every
// production deploy gets a fresh cache name automatically.
const VERSION = '1.0.0';
const CACHE_NAME = `clearledger-v${VERSION}`;

// Everything the app shell needs to boot offline. Every entry here must
// exist in both src/ (dev server) and dist/ (production build).
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './styles/tokens.css',
  './styles/base.css',
  './styles/layout.css',
  './styles/components.css',
  './js/ui/app.js',
  './js/ui/charts.js',
  './js/ui/formatters.js',
  './js/ui/icons.js',
  './js/ui/views.js',
  './js/core/analytics.js',
  './js/core/bank-mapper.js',
  './js/core/categorizer.js',
  './js/core/csv-parser.js',
  './js/core/recurring-detector.js',
  './js/core/storage.js',
  './js/data/sample-dataset.js',
];

// Static art (logo, favicon, PWA icons, OG card) lives in public/, which the
// dev server does not serve. Cache it best-effort so a missing asset can
// never reject install and silently disable offline mode.
const OPTIONAL_ASSETS = [
  './assets/logo.svg',
  './assets/favicon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/og-card.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then(async (cache) => {
        await cache.addAll(CORE_ASSETS);
        await Promise.allSettled(OPTIONAL_ASSETS.map((asset) => cache.add(asset)));
      })
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Network-first for page navigations so a new deploy reaches users
  // immediately; the cached app shell is the offline fallback.
  if (event.request.mode === 'navigate') {
    event.respondWith(
      fetch(event.request)
        .then((response) => {
          if (response && response.status === 200) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put('./index.html', copy));
          }
          return response;
        })
        .catch(async () => (await caches.match(event.request)) || caches.match('./index.html'))
    );
    return;
  }

  // Stale-while-revalidate for static assets: serve cache instantly and
  // refresh it in the background so updates land on the next load.
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request)
        .then((response) => {
          if (response && response.status === 200 && response.type === 'basic') {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return response;
        })
        .catch((err) => {
          if (cached) return cached;
          throw err;
        });
      return cached || network;
    })
  );
});
