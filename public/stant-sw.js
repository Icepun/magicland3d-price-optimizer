/**
 * STANT — telefonda çevrimdışı açılış. Yalnız /stant sayfasını yönetir (scope: /stant).
 * Önce ağ; yanıt gelmezse son saklanan kopya. Satış yazma istekleri buraya UĞRAMAZ: onları sayfanın
 * kendi sırası saklar ve bağlantı gelince gönderir.
 */
const DEPO = "stant-v1";
const AG_BEKLEME_MS = 6000;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys()
      .then((adlar) => Promise.all(adlar.filter((a) => a.startsWith("stant-") && a !== DEPO).map((a) => caches.delete(a))))
      .then(() => self.clients.claim())
  );
});

async function agdan(istek) {
  const dur = new AbortController();
  const t = setTimeout(() => dur.abort(), AG_BEKLEME_MS);
  try {
    return await fetch(istek, { signal: dur.signal });
  } finally {
    clearTimeout(t);
  }
}

async function onceAg(istek, anahtar, canliDurum) {
  const depo = await caches.open(DEPO);
  try {
    const yanit = await agdan(istek);
    if (yanit.ok) await depo.put(anahtar, yanit.clone());
    // Ev bilgisayarı kapalıysa Tailscale 5xx döner → saklı kopya daha yararlı.
    if (yanit.status < 500) return yanit;
    return (await sakli(depo, anahtar, canliDurum)) || yanit;
  } catch (hata) {
    const kopya = await sakli(depo, anahtar, canliDurum);
    if (kopya) return kopya;
    throw hata;
  }
}

async function sakli(depo, anahtar, canliDurum) {
  const kopya = await depo.match(anahtar);
  if (!kopya || !canliDurum) return kopya;
  // Satış durumu eski: sayfa "internet yok" diyebilsin.
  return Response.json({ ...(await kopya.json()), cevrimdisi: true });
}

self.addEventListener("fetch", (e) => {
  const istek = e.request;
  const url = new URL(istek.url);
  if (istek.method !== "GET" || url.origin !== self.location.origin) return;
  if (istek.mode === "navigate") return e.respondWith(onceAg(istek, "/stant", false));
  if (url.pathname.startsWith("/api/planner/hazirlik")) {
    return e.respondWith(onceAg(istek, url.pathname, url.pathname.endsWith("/satis")));
  }
  // İçeriği hiç değişmeyen (adı özetli) dosyalar.
  if (url.pathname.startsWith("/_next/static/") || /\.(png|ico|svg)$/.test(url.pathname)) {
    e.respondWith(
      caches.open(DEPO).then(async (depo) => {
        const kopya = await depo.match(istek);
        if (kopya) return kopya;
        const yanit = await fetch(istek);
        if (yanit.ok) await depo.put(istek, yanit.clone());
        return yanit;
      })
    );
  }
});
