// ─── Service Worker — handles push notifications when browser is closed ────────

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

// ── Receive push from server ──────────────────────────────────────────────────
self.addEventListener('push', (e) => {
    if (!e.data) return;

    const data = e.data.json();
    const { callerName, callId, callerId, participantCount } = data;

    const subtitle = participantCount > 2
        ? `Group call · ${participantCount} people`
        : 'WhatsApp Voice Call · End-to-end encrypted';

    e.waitUntil(
        self.registration.showNotification(`📞 ${callerName} is calling...`, {
            body: subtitle,
            icon: '/icons/icon-192.png',
            badge: '/icons/badge-72.png',
            tag: `call-${callId}`,          // one notification per call
            renotify: true,                  // re-alert if already shown
            requireInteraction: true,        // stays until user acts — can't swipe away
            vibrate: [500, 300, 500, 300, 500],
            data: { callId, callerId, callerName },
            actions: [
                { action: 'decline', title: '❌ Decline' },
                { action: 'accept',  title: '✅ Accept'  }
            ]
        })
    );
});

// ── User tapped an action button on the notification ─────────────────────────
self.addEventListener('notificationclick', (e) => {
    const { action } = e;
    const { callId, callerId, callerName } = e.notification.data;

    e.notification.close();

    if (action === 'decline') {
        // Tell the app (if open) to decline, or post a message it picks up on focus
        e.waitUntil(
            notifyClients({ type: 'DECLINE_CALL', callId })
        );
        return;
    }

    // 'accept' or tapping the notification body — open/focus the app then answer
    e.waitUntil(
        self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
            // If app tab is already open, focus it
            for (const client of clientList) {
                if ('focus' in client) {
                    client.focus();
                    client.postMessage({ type: 'ACCEPT_CALL', callId, callerId, callerName });
                    return;
                }
            }
            // Otherwise open a new tab
            return self.clients.openWindow('/').then((client) => {
                if (client) {
                    // Slight delay so the page can boot before receiving the message
                    setTimeout(() => {
                        client.postMessage({ type: 'ACCEPT_CALL', callId, callerId, callerName });
                    }, 1500);
                }
            });
        })
    );
});

// ── Helper: send a message to all open app tabs ───────────────────────────────
async function notifyClients(msg) {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    clients.forEach(c => c.postMessage(msg));
}
