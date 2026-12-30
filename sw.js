/* SK Infoworks CRM PWA shell cache. Financials page uses workspace-scoped Supabase records. */
const CACHE_NAME = 'skcrm-shell-v36-client-subscription-state-fix';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './supabase-config.js',
  './supabase-auth.js',
  './supabase-clients.js',
  './supabase-masters.js','./supabase-renewals.js','./supabase-partners.js','./supabase-finance.js','./supabase-sales.js','./supabase-expenses.js','./supabase-backup.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE_NAME).then(cache => cache.addAll(APP_SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('skcrm-shell-') && key !== CACHE_NAME).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith(caches.match(request).then(cached => cached || fetch(request).then(response => {
    if (response && response.ok && (request.destination === 'script' || request.destination === 'style' || request.destination === 'image')) {
      const copy = response.clone();
      caches.open(CACHE_NAME).then(cache => cache.put(request, copy));
    }
    return response;
  }).catch(() => {
    if (request.mode === 'navigate') return caches.match('./index.html');
    throw new Error('This resource is unavailable offline.');
  })));
});
