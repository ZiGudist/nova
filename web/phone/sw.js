// Nova's notifications on the phone. Every push is shown at once (Safari takes push away from a page that doesn't),
// and a tap opens the control center where it is about: Talk, Needs you, or one of its pages. Nothing is cached: the
// app always comes fresh from the Mac, so no page of it works offline.
const VIEWS = ['talk', 'needs', 'home', 'board', 'tasks', 'pulls', 'projects', 'map', 'news', 'activity', 'settings'];
const viewOf = v => (VIEWS.includes(v) ? v : 'talk');
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('push', e => {
  let n = {};
  try { n = e.data ? e.data.json() : {}; } catch {}
  const shown = self.registration.showNotification(String(n.title || 'Nova'), {
    body: String(n.body || ''), tag: n.tag ? String(n.tag) : undefined, icon: '/icon-180.png', data: { view: viewOf(n.view) },
  });
  // the Home Screen icon counts what waits on the owner
  const badge = typeof n.badge === 'number' && self.navigator.setAppBadge ? (n.badge > 0 ? self.navigator.setAppBadge(n.badge) : self.navigator.clearAppBadge()).catch(() => {}) : null;
  e.waitUntil(Promise.all([shown, badge]));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const view = viewOf(e.notification.data?.view);
  e.waitUntil((async () => {
    for (const c of await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) {
      c.postMessage({ go: view });
      if ('focus' in c) return c.focus();
    }
    return self.clients.openWindow(`/#${view}`);
  })());
});
