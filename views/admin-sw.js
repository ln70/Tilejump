/* Service worker do painel admin: recebe Web Push e mostra a notificação no celular */
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener('push', function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Tile Jumper', {
    body: d.body || '', icon: '/admin-icon-192.png', badge: '/admin-icon-192.png', data: { url: d.url || '/admin' }
  }));
});
self.addEventListener('notificationclick', function (e) {
  e.notification.close();
  var url = (e.notification.data && e.notification.data.url) || '/admin';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) if ((list[i].url.indexOf('/admin') !== -1 || list[i].url.indexOf('/gerente') !== -1) && 'focus' in list[i]) return list[i].focus();
    return self.clients.openWindow(url);
  }));
});
