// Cache-first: after the first visit the app runs from the phone.
const CACHE = 'damien-0.2.3';
const FILES = ['./', 'index.html', 'styles.css', 'app.js', 'core.js', 'storage.js', 'voice.js', 'security.js', 'manifest.webmanifest', 'icon-180.png', 'icon-512.png', 'flag.png', 'noise.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== CACHE).map(x => caches.delete(x)))).then(() => self.clients.claim())));
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  e.respondWith(caches.match(e.request).then(r => r || fetch(e.request)));
});
