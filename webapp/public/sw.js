// Service Worker: 画面の部品だけをキャッシュし、電波が無いときでも画面は開けるようにする。
// 常にネットワーク優先（公開した新しい版をすぐ使う）。つながらないときだけキャッシュを使う。
// API（OpenAI・Deepgram）は別オリジンなので触らない。
const CACHE = "translator-shell-v3";
const SHELL = [
  "./",
  "./index.html",
  "./app.js",
  "./styles.css",
  "./worklet.js",
  "./resampler.js",
  "./manifest.webmanifest",
  "./icons/icon-192.png",
  "./icons/icon-512.png",
];

self.addEventListener("install", (e) => {
  // 新しい版はすぐ有効にする（古い版のタブが残っていても待たない）
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((ks) => Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  e.respondWith(
    fetch(e.request, { cache: "no-cache" })
      .then((r) => {
        if (r.ok) {
          const copy = r.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return r;
      })
      .catch(() =>
        caches.match(e.request).then((m) => m || caches.match("./index.html")),
      ),
  );
});
