self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', (event) => event.waitUntil(clients.claim()))

self.addEventListener('push', (event) => {
    const { title, body, path, tag } = event.data.json()
    event.waitUntil(
        self.registration.showNotification(title, {
            body,
            tag,
            renotify: true,
            icon: '/look/icon-192.png',
            data: path,
        }),
    )
})

self.addEventListener('notificationclick', (event) => {
    event.notification.close()
    const to = new URL(event.notification.data, location.origin).href
    event.waitUntil(
        clients.matchAll({ type: 'window' }).then(([page]) =>
            page ?
                page
                    .focus()
                    .catch(() => page)
                    .then(() => page.navigate(to))
            :   clients.openWindow(to),
        ),
    )
})
