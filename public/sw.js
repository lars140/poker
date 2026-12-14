// PrimePoker service worker: shows notifications for friend requests and table invitations.
// A push from the server carries no text. The worker asks the API what is pending, using the key of its own
// push subscription (stored in IndexedDB by the page) — so no login or personal data passes through push services.

const DB = "primepoker-push";

function readKey() {
  return new Promise((resolve) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore("kv");
    req.onerror = () => resolve(null);
    req.onsuccess = () => {
      const get = req.result.transaction("kv").objectStore("kv").get("pushKey");
      get.onsuccess = () => resolve(get.result || null);
      get.onerror = () => resolve(null);
    };
  });
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("push", (event) => {
  event.waitUntil(
    (async () => {
      let items = [];
      try {
        const key = await readKey();
        if (key) {
          const res = await fetch("/api/training/push/pending", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ key }),
          });
          if (res.ok) items = (await res.json()).items || [];
        }
      } catch {
        /* fall through to the generic message */
      }
      // Browsers require every push to show something.
      if (!items.length) items = [{ tag: "primepoker", title: "PrimePoker", body: "Something is waiting for you.", url: "/#/training" }];
      await Promise.all(
        items.map((i) =>
          self.registration.showNotification(i.title, { body: i.body, tag: i.tag, icon: "/icon.png", data: { url: i.url } }),
        ),
      );
    })(),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || "/#/training", self.location.origin).href;
  event.waitUntil(
    (async () => {
      const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      for (const client of windows) {
        if (new URL(client.url).origin === self.location.origin) {
          await client.focus();
          if ("navigate" in client) await client.navigate(target).catch(() => undefined);
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
