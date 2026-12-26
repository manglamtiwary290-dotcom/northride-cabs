self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: 'NorthRide Cabs — New Booking!', body: event.data ? event.data.text() : 'Open Admin Dashboard to confirm.' };
  }

  const title = data.title || '🚕 NorthRide Cabs — New Booking!';
  const options = {
    body: data.body || 'Tap to view booking details and confirm the ride.',
    icon: '/favicon.png',
    badge: '/favicon.png',
    tag: data.tag || 'northride-booking',
    renotify: true,
    requireInteraction: true,
    vibrate: [500, 150, 500, 150, 700, 150, 700],
    data: { url: data.url || '/admin.html' }
  };

  event.waitUntil(
    self.registration.showNotification(title, options).then(async () => {
      const clientList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clientList) {
        if (client.url.includes('/admin')) {
          client.postMessage({ type: 'NEW_BOOKING_PUSH', payload: data });
        }
      }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/admin.html';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if (client.url.includes('/admin') && 'focus' in client) {
          client.postMessage({ type: 'NEW_BOOKING_PUSH' });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
