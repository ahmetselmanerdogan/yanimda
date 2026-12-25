/* global self, caches */
/* Yanımda konsol service worker (PWA): yalnız uygulama kabuğu (HTML/JS/CSS/yazı tipi/simge) önbelleğe alınır.
 * API (/v1), kimlik (/realms), WebSocket ve ses kayıtları ASLA önbelleğe alınmaz — operatör her zaman canlı veri görür.
 * Ağ öncelikli: çevrimiçiyken her zaman ağdan; ağ yoksa son kabuk açılır (bağlantı yok uyarısıyla). */
const CACHE = 'yanimda-shell-v1';
const SHELL = ['/', '/manifest.webmanifest', '/icon.svg'];
const NEVER = [/^\/v1\//, /\/realms\//, /\/recording/];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches
      .open(CACHE)
      .then((c) => c.addAll(SHELL))
      .then(() => self.skipWaiting()),
  );
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || NEVER.some((r) => r.test(url.pathname)))
    return;
  const shell = e.request.mode === 'navigate';
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        // /config.json (ortam yapılandırması) da: çevrimdışı kabuk doğru Keycloak/API adresiyle açılır.
        if (
          res.ok &&
          (shell || url.pathname === '/config.json' || /\.(js|css|svg|woff2|webmanifest)$/.test(url.pathname))
        ) {
          const copy = res.clone();
          void caches.open(CACHE).then((c) => c.put(shell ? '/' : e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(shell ? '/' : e.request).then((r) => r || Response.error())),
  );
});

/* Amir uyarıları (web push): yük yalnız kod + olay kimliği; metin katalogdan istemcide çözülür. */
self.addEventListener('push', (e) => {
  let d = {};
  try {
    d = e.data ? e.data.json() : {};
  } catch {
    d = {};
  }
  const title = d.title || 'Yanımda';
  e.waitUntil(
    self.registration.showNotification(title, {
      body: d.body || '',
      tag: d.tag || 'yanimda',
      icon: '/icon.svg',
      badge: '/icon.svg',
      // Acil: operatör kapatana dek ekranda kalır, aynı etiketle gelen yeni uyarı yeniden ses çıkarır.
      requireInteraction: !!d.urgent,
      renotify: !!d.urgent,
      data: { url: d.url || '/supervisor' },
    }),
  );
});
/** Yalnız kendi adresimiz; yoksa pano. */
const ownUrl = (raw) => {
  try {
    const u = new URL(raw || '/', self.location.origin);
    return u.origin === self.location.origin ? u.pathname + u.search : '/';
  } catch {
    return '/';
  }
};
/** Açık sekme adresi kendisi açar (yenileme süren görüşmeyi koparır); 1 sn'de yanıt yoksa sekme yönlendirilir. */
const openIn = (w, url) =>
  new Promise((done) => {
    const ch = new MessageChannel();
    const timer = setTimeout(() => done(w.navigate(url).then((x) => x && x.focus())), 1000);
    ch.port1.onmessage = () => {
      clearTimeout(timer);
      done(w.focus());
    };
    w.postMessage({ type: 'open', url }, [ch.port2]);
  });
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = ownUrl(e.notification.data && e.notification.data.url);
  e.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => {
      const w = ws.find((x) => x.focused) || ws.find((x) => 'focus' in x);
      return w ? openIn(w, url) : self.clients.openWindow(url);
    }),
  );
});
