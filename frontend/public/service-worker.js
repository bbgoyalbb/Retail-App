/**
 * Service Worker for Retail Book App
 *
 * Network-only pass-through. The app requires live API access for all data,
 * so offline caching of the SPA shell / hashed bundles only risks serving
 * stale index.html that references deleted build chunks (white-screen crashes
 * after redeploys). This worker exists solely to replace older caching
 * workers and purge their caches; it performs no caching itself.
 */

const CACHE_NAME = 'retail-book-v2-network-only';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((names) => Promise.all(names.map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

// No fetch handler: every request goes straight to the network.
