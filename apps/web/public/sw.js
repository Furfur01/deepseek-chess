const CACHE = "ds-companion-shell-v1";
const SHELL = ["/", "/manifest.webmanifest", "/whale-mark.svg", "/assets/ds-companion-sprite.png"];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key)))),
  );
  self.clients.claim();
});

self.addEventListener("fetch", (event) => {
  const pathname = new URL(event.request.url).pathname;
  if (
    event.request.method !== "GET" ||
    pathname.startsWith("/api/") ||
    pathname === "/health" ||
    pathname === "/ws"
  ) return;
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        const clone = response.clone();
        caches.open(CACHE).then((cache) => cache.put(event.request, clone));
        return response;
      })
      .catch(() => caches.match(event.request).then((response) => response ?? caches.match("/"))),
  );
});
