// OjaGo service worker: makes the site installable, shows phone alerts, and has a small offline page.
const OFFLINE = '/offline.html';
self.addEventListener('install', e => { e.waitUntil(caches.open('ojago-v1').then(c => c.add(OFFLINE))); self.skipWaiting(); });
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  if (e.request.mode === 'navigate') e.respondWith(fetch(e.request).catch(() => caches.match(OFFLINE)));
});
self.addEventListener('push', e => e.waitUntil((async () => {
  let msgs = [];
  try {
    const sub = await self.registration.pushManager.getSubscription();
    if (sub) { const r = await fetch('/api/push/pending', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) }); msgs = (await r.json()).messages || []; }
  } catch {}
  if (!msgs.length) msgs = [{ title: 'OjaGo', body: 'You have an update. Tap to open.', url: '/' }];
  for (const m of msgs) await self.registration.showNotification(m.title, { body: m.body, icon: '/icons/icon-192.png', badge: '/icons/icon-192.png', data: { url: m.url || '/' }, vibrate: [200, 100, 200] });
})()));
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) if (new URL(c.url).pathname === url && 'focus' in c) return c.focus();
    return self.clients.openWindow(url);
  }));
});
