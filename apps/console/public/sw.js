// Push notifications only. No fetch handler: this worker never sees a request
// and caches nothing.

/** The console's own address for a pushed path, home when it isn't one. */
function ownUrl(path) {
  const home = `${self.location.origin}/`;
  if (typeof path !== "string" || !URL.canParse(path, home)) return home;
  const url = new URL(path, home);
  return url.origin === self.location.origin ? url.href : home;
}

// An installed app may never close its last window, which is what an update
// would otherwise wait for.
self.addEventListener("install", () => self.skipWaiting());

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data?.json() ?? {};
  } catch {
    // Every push must show something, or the browser drops the permission.
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || "Atelier", {
      tag: payload.tag,
      data: { path: payload.path },
      icon: "/icons/icon-192.png",
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = ownUrl(event.notification.data?.path);
  event.waitUntil(
    (async () => {
      const [open] = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      if (!open) return self.clients.openWindow(url);
      // The page navigates itself, so a half-written answer elsewhere in the
      // app isn't lost to a reload.
      open.postMessage({
        type: "open",
        path: url.slice(self.location.origin.length),
      });
      return open.focus();
    })(),
  );
});
