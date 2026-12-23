/// <reference lib="webworker" />
// Offline support. The build replaces __MANIFEST__ with the hashed list of
// files: the app shell is cached at install; the page renderer, the Office
// converter and the fonts are cached the first time a tool needs them. OCR
// models are not handled here: the page downloads them on request into their
// own cache (models.ts).

const sw = self as unknown as ServiceWorkerGlobalScope;
declare const __MANIFEST__: { version: string; precache: string[]; lazy: [path: string, integrity: string][] };

const { version, precache, lazy } = __MANIFEST__;
const CACHE = `pdfvault-${version}`;
const scope = new URL(sw.registration.scope);
const abs = (p: string) => new URL(p, scope).href;
const lazyFiles = new Map(lazy.map(([p, integrity]) => [abs(p), integrity]));
// Files shared to the app wait here until the page takes them (scan/session.ts).
const INBOX = "pdfvault-inbox";
// Downloaded OCR models (models.ts MODEL_CACHE): pinned files that outlive
// app updates, deleted only by the user.
const MODELS = "pdfvault-models";
const SHARE_TARGET = abs("./share-target");
// Pages of their own, not the app: move.html copies the data of the site's old address, the about pages
// describe the site. With what search engines and link previews read, they are the network's.
const NETWORK = /^(?:about(?:\/.*)?|move\.html|robots\.txt|sitemap\.xml|og\.png)$/;

// Straight from the network, past the browser's HTTP cache: GitHub Pages
// sends max-age=600, and a version cache filled with the previous deploy's
// index.html (or wasm, whose names carry no hash) keeps users on it.
// `integrity` refuses a lazy file of another version: once a new one is
// published, a page of this one must not get its renderer from it.
const fresh = (url: string, integrity?: string) => new Request(url, { cache: "reload", integrity });

sw.addEventListener("install", (event: ExtendableEvent) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(precache.map((p) => fresh(abs(p))))),
  );
});

// The page asks to start this version (update.ts). It takes over every tab at
// once, so the others have to be closed first.
sw.addEventListener("message", (event: ExtendableMessageEvent) => {
  if (event.data !== "update") return;
  event.waitUntil(
    (async () => {
      const tabs = (await sw.clients.matchAll({ type: "window", includeUncontrolled: true })).filter((c) => c.url.startsWith(scope.href));
      if (tabs.length > 1) event.source?.postMessage("other-tabs");
      else await sw.skipWaiting();
    })(),
  );
});

sw.addEventListener("activate", (event: ExtendableEvent) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith("pdfvault-") && k !== CACHE && k !== INBOX && k !== MODELS).map((k) => caches.delete(k))))
      .then(() => sw.clients.claim()),
  );
});

/**
 * Another app shared files to pdfvault (the manifest's share_target). They
 * never leave the device: they are parked in a cache the scanner page empties
 * as soon as it opens.
 */
async function receiveShared(req: Request): Promise<Response> {
  const form = await req.formData();
  await caches.delete(INBOX);
  const inbox = await caches.open(INBOX);
  const files = form.getAll("files").filter((f): f is File => f instanceof File);
  await Promise.all(
    files.map((f, i) =>
      inbox.put(abs(`./share-inbox/${i}`), new Response(f, { headers: { "content-type": f.type, "x-name": encodeURIComponent(f.name) } })),
    ),
  );
  return Response.redirect(abs("./#/scan?shared"), 303);
}

sw.addEventListener("fetch", (event: FetchEvent) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method === "POST" && url.origin + url.pathname === SHARE_TARGET) {
    event.respondWith(receiveShared(req));
    return;
  }
  if (req.method !== "GET" || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  if (NETWORK.test(url.pathname.slice(scope.pathname.length))) return;
  // Navigations always get the app shell: routing lives in the hash.
  const key = req.mode === "navigate" ? abs("./") : url.origin + url.pathname;
  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(key);
      if (hit) return hit;
      const integrity = lazyFiles.get(key);
      const keep = integrity !== undefined || key === abs("./");
      const res = await fetch(keep && req.mode !== "navigate" ? fresh(key, integrity) : req);
      if (res.ok && keep) await cache.put(key, res.clone());
      return res;
    })(),
  );
});
