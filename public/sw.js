// Kisros Super-App – Service Worker nur für Mitteilungen (kein Zwischenspeicher, kein Offline-Betrieb).
"use strict";
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (ev) => ev.waitUntil(self.clients.claim()));

self.addEventListener("push", (ev) => {
  let d = {};
  try { d = ev.data ? ev.data.json() : {}; } catch { d = {}; }
  ev.waitUntil((async () => {
    await self.registration.showNotification(String(d.titel || "Kisros").slice(0, 80), {
      body: String(d.text || "").slice(0, 300),
      icon: "icon-192.png",
      badge: "icon-192.png",
      lang: "de",
    });
    // Empfangsbestätigung an den Pi (klappt nur, wenn das Handy gerade im Tailnet ist).
    try {
      const abo = await self.registration.pushManager.getSubscription();
      if (abo && d.id) {
        await fetch("api/push/quittung", { method: "POST", headers: { "Content-Type": "application/json", "X-Kisros": "1" }, body: JSON.stringify({ endpoint: abo.endpoint, id: d.id }) });
      }
    } catch { /* ohne Bestätigung bleibt sie im Status „nicht bestätigt“ */ }
  })());
});

self.addEventListener("notificationclick", (ev) => {
  ev.notification.close();
  ev.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((fenster) => {
    for (const f of fenster) if ("focus" in f) return f.focus();
    return self.clients.openWindow("./");
  }));
});
