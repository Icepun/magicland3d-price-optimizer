"use client";
/**
 * Görselleştirme önbelleği (IndexedDB, cihaz-yerel): kompakt "viz-pack".
 * Anahtar: contentMd5'in ilk 10 hex'i ("md5:xxxxxxxxxx") — baskı dosya adına gömülen ekle AYNI,
 * böylece yazıcı kartındaki canlı iş doğrudan önbelleğe eşlenir. Md5 yoksa "file:<id>:<boyut>".
 *
 * v3'te AÇILMIŞ geometri yerine PAKET saklanır: 178 MB'lık gerçek dosyada açılmış geometri
 * 41 MB yer kaplıyordu, paket ~15 MB. Açma (paket → segment) worker'da milisaniyeler sürer.
 */

const DB_NAME = "mlhub-gcode-viz";
// v3: geometri store'u paket store'una dönüştü (eski satırlar okunamaz) + kareler yeni renk/gövde
// kuralıyla üretiliyor → iki store da sıfırlanır ve yeniden dolar.
// v4: renk kuralı değişti — mutlak parlaklık tabanı yerine zemine karşı KONTRAST kapısı geldi
// (kırmızı artık pembeye kaymıyor). Kayıtlı kareler ve küçük resimler PİŞMİŞ PİKSEL olduğu için
// eski renkleri taşırlar; sürüm artmazsa kullanıcı düzelmeyi kartlarda GÖREMEZ.
// v5: gövde artık IŞIKLANDIRILMIŞ tüp olarak çiziliyor (tube-shading) ve kart küçük resimleri
// de kalın gövdeyi kullanıyor. Kayıtlı kareler/küçük resimler pişmiş piksel — sürüm artmazsa
// kullanıcı yeni görünümü kartlarda GÖREMEZ.
// v6: izleyicide DOLGU da katı gövde olarak çiziliyor (model artık içi boş kabuk değil).
// v7 (23 Eyl 2026): paket biçimi v3 (canlı konum için yol başına bayt + süre). Kart artık canlı
// 3B çiziyor; hazır inşa kareleri (sprites) kaldırıldı, o depo silinir.
// v8 (24 Eyl 2026): paketler parça bilgisi taşıyor — eski (parçasız) paketler silinip yeniden alınır.
// v9: v8 paketleri korunur. Tarih diziniyle yalnız anahtarlar okunur.
const DB_VER = 9;
const KAYIT_TARIHI = "savedAt";
const GEOM = "geom";
const ESKI_KARELER = "sprites";
const MAX_GEOM = 16; // En son kaydedilen paketler (disk şişmesin)

interface PackRow {
  key: string;
  pack: ArrayBuffer;
  savedAt: number;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      if (event.oldVersion < 8) {
        if (db.objectStoreNames.contains(GEOM)) db.deleteObjectStore(GEOM);
        if (db.objectStoreNames.contains(ESKI_KARELER)) db.deleteObjectStore(ESKI_KARELER);
      }
      const store = db.objectStoreNames.contains(GEOM)
        ? req.transaction!.objectStore(GEOM)
        : db.createObjectStore(GEOM, { keyPath: "key" });
      if (!store.indexNames.contains(KAYIT_TARIHI)) store.createIndex(KAYIT_TARIHI, "savedAt");
    };
    // Başka pencerede eski sürüm açıksa önizlemeyi bekletme.
    let engelli = false;
    req.onblocked = () => { engelli = true; reject(new Error("Önbellek kullanımda")); };
    req.onsuccess = () => {
      if (engelli) req.result.close();
      else resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const t = db.transaction(GEOM, mode);
      t.onabort = () => reject(t.error);
      const r = fn(t.objectStore(GEOM));
      t.oncomplete = () => resolve(r.result);
    });
  } finally {
    db.close();
  }
}

/** Önbellekteki kompakt paketi getir (yoksa null). */
export async function getPack(key: string): Promise<ArrayBuffer | null> {
  try {
    const row = await tx<PackRow | undefined>("readonly", (s) => s.get(key) as IDBRequest<PackRow | undefined>);
    return row?.pack ?? null;
  } catch {
    return null;
  }
}

/** Paketi önbelleğe yaz. Kota dolarsa sessizce vazgeçilir (görselleştirme yine çalışır). */
export async function putPack(key: string, pack: ArrayBuffer): Promise<void> {
  try {
    await tx("readwrite", (s) => {
      const yaz = s.put({ key, pack, savedAt: Date.now() } satisfies PackRow);
      // Aynı işlemde, yazımdan SONRA tarihe göre sıralı birincil anahtarları oku.
      // getAll() her kayıtta 16 büyük ArrayBuffer'ı da ana iş parçacığına kopyalıyordu.
      const anahtarlar = s.index(KAYIT_TARIHI).getAllKeys();
      anahtarlar.onsuccess = () => {
        const liste = anahtarlar.result;
        for (let i = 0; i < liste.length - MAX_GEOM; i++) s.delete(liste[i]);
      };
      return yaz;
    });
  } catch { /* kota/db hatası — önbelleksiz devam */ }
}

// Anahtar formülleri saf modülde (sunucu uçları da kullanıyor) — buradan yeniden dışa açılır.
export { vizKeyFromFilename, vizKeyForModel } from "./viz-anahtar";
