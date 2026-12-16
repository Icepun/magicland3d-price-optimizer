/**
 * SİPARİŞ KALEMİ → ÜRÜN EŞLEŞTİRMESİ — masaüstü Siparişler ucu ve telefon AYNI kural.
 *
 * NEDEN ÇEKİRDEKTE: iki ayrı kopya vardı ve ayrışmıştı. Masaüstü anahtarı türüne göre ayrı
 * kovalarda tutup GÜVEN sırasıyla deniyor, birden çok ürüne düşen (belirsiz) anahtarı hiç
 * kullanmıyor ve anahtarları tek biçime indiriyordu; telefon ise tüm anahtarları tek haritaya
 * "ilk gelen kazanır" diye koyuyordu. Bugünkü veride sonuç aynıydı (24 Eyl 2026 ölçümü), ama
 * belirsiz bir barkod telefonda YANLIŞ ürünün maliyetiyle kâr hesaplatabilirdi.
 *
 * ⚠️ PAYLAŞILIYOR: `npm run sync-core` ile telefona kopyalanır — yalnız saf TS.
 */

/**
 * Eşleştirme anahtarını (barkod/stok kodu/ürün adı) tek biçime indirger.
 *
 * NEDEN: karşılaştırma ham metin üzerindeydi; sondaki tek bir boşluk ya da harf düzeni farkı
 * eşleşmeyi sessizce bozuyor, sipariş "maliyeti bilinmeyen" sayılıyordu. Türkçe I harfi ise ters
 * yönden ısırıyordu: "ISIK" ile "Işık" iki farklı küçük harfe düşüyordu. Dört I biçimi (I/İ/ı/i)
 * burada tek harfe indirgenir; bu yüzden yalnız I farkıyla ayrışan iki ürün "belirsiz" sayılır ve
 * kör eşleşme yerine hiç eşleşmez.
 */
export function normalizeMatchKey(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  // Boşluksuz, yazdırılabilir ASCII kodlarında Türkçe harf veya ayırıcı olamaz.
  if (/^[!-~]+$/.test(raw)) return raw.toUpperCase();
  return raw
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[İıi]/g, "I")
    .toUpperCase();
}

/**
 * Anahtar → kayıt indeksi. Birden çok kayda düşen anahtarlar (belirsiz) indeksten ÇIKARILIR.
 *
 * Trendyol'da stok kodu boşsa `productMainId`'ye düşülüyor ve o değer TÜM varyantlarda aynı —
 * kör eşleştirme yanlış varyantın fiyatını/maliyetini yazardı.
 */
export function uniqueIndex<T>(
  items: Iterable<T>,
  key: (item: T) => string | null | undefined,
): Map<string, T> {
  const index = new Map<string, T>();
  const ambiguous = new Set<string>();
  for (const item of items) {
    const raw = key(item);
    const k = typeof raw === "string" ? raw.trim() : "";
    if (!k) continue;
    if (index.has(k)) ambiguous.add(k);
    else index.set(k, item);
  }
  for (const k of ambiguous) index.delete(k);
  return index;
}

/**
 * Adayları verilen SIRAYLA dener, ilk tutan kaydı döndürür.
 * `[anahtar, indeks]` çiftleri; anahtar boş/null ise o aday atlanır.
 */
export function matchByPriority<T>(
  candidates: readonly (readonly [string | null | undefined, Map<string, T>])[],
): T | null {
  for (const [raw, index] of candidates) {
    const k = typeof raw === "string" ? raw.trim() : "";
    if (!k) continue;
    const hit = index.get(k);
    if (hit) return hit;
  }
  return null;
}

/** Eşleştirmeye giren ürün alanları (Prisma satırı da telefonun ürün kaydı da uyar). */
export interface EslesenUrun {
  id: string;
  name: string;
  barcode?: string | null;
  sku?: string | null;
  listings: readonly {
    barcode?: string | null;
    externalId?: string | null;
    externalSku?: string | null;
  }[];
}

/** Sipariş kaleminin eşleştirme anahtarları — TÜRÜNE göre ayrı (güven sırası türe bağlı). */
export interface EslesenSatir {
  name: string;
  barcodes: readonly string[];
  /** Platform ürün/varyant kimliği (Listing.externalId ile eşleşir). */
  externalIds: readonly string[];
  skus: readonly string[];
}

interface Giris<T> {
  urunId: string;
  product: T;
}

export interface UrunIndeksi<T> {
  productBarcode: Map<string, Giris<T>>;
  listingBarcode: Map<string, Giris<T>>;
  listingExternalId: Map<string, Giris<T>>;
  listingSku: Map<string, Giris<T>>;
  productSku: Map<string, Giris<T>>;
  any: Map<string, Giris<T>>;
  name: Map<string, Giris<T>>;
}

/**
 * Ürünlerden eşleştirme indeksi. `deger`: indekse konacak değer (masaüstü kendi `Matched`
 * nesnesini, telefon ürün kaydını koyar).
 *
 * Her anahtar türü kendi kovasına düşer; aynı ürün aynı anahtarı iki kez verirse (ör. ürün
 * barkodu = ilan barkodu) tekrar sayılmaz, yoksa kendi kendine "belirsiz" görünürdü.
 */
export function urunIndeksiKur<P extends EslesenUrun, T>(
  urunler: Iterable<P>,
  deger: (p: P) => T,
): UrunIndeksi<T> {
  const kova = () => new Map<string, Giris<T>>();
  const ix: UrunIndeksi<T> = {
    productBarcode: kova(), listingBarcode: kova(), listingExternalId: kova(),
    listingSku: kova(), productSku: kova(), any: kova(), name: kova(),
  };
  // İlk kaydı sonuna kadar tut. A, B, C aynı kodu verirse C onu yeniden tekil yapamaz.
  const belirsiz = new Map<Map<string, Giris<T>>, Set<string>>();
  const yaz = (hedef: Map<string, Giris<T>>, key: string, kayit: Giris<T>) => {
    const onceki = hedef.get(key);
    if (!onceki) hedef.set(key, kayit);
    else if (onceki.urunId !== kayit.urunId) {
      let sil = belirsiz.get(hedef);
      if (!sil) belirsiz.set(hedef, sil = new Set());
      sil.add(key);
    }
  };
  const ekle = (hedef: Map<string, Giris<T>>, raw: string | null | undefined, kayit: Giris<T>) => {
    const key = normalizeMatchKey(raw);
    if (!key) return;
    yaz(hedef, key, kayit);
    if (hedef !== ix.name) yaz(ix.any, key, kayit);
  };
  for (const p of urunler) {
    const kayit = { urunId: p.id, product: deger(p) };
    ekle(ix.productBarcode, p.barcode, kayit);
    ekle(ix.productSku, p.sku, kayit);
    for (const l of p.listings) {
      ekle(ix.listingBarcode, l.barcode, kayit);
      ekle(ix.listingExternalId, l.externalId, kayit);
      ekle(ix.listingSku, l.externalSku, kayit);
    }
    ekle(ix.name, p.name, kayit);
  }
  for (const [hedef, sil] of belirsiz) {
    for (const key of sil) hedef.delete(key);
  }
  return ix;
}

/**
 * Sipariş satırını ürünle eşleştir. Sıra = GÜVEN sırası: ürün barkodu > ilan barkodu >
 * platform kimliği > stok kodu. En son çare, anahtarın türü platformda karışmış olabileceği
 * için tür ayrımı olmayan indekstir. Belirsiz (birden çok ürüne düşen) anahtar hiç kullanılmaz.
 * Shopify barkod taşımadığı için orada son çare ürün adıdır.
 */
export function satiriEsle<T>(ix: UrunIndeksi<T>, satir: EslesenSatir, platform: string): T | null {
  const barkodlar = satir.barcodes.map(normalizeMatchKey);
  const barkod = ilkEslesme(ix.productBarcode, barkodlar) ?? ilkEslesme(ix.listingBarcode, barkodlar);
  if (barkod) return barkod.product;
  const kimlikler = satir.externalIds.map(normalizeMatchKey);
  const kimlik = ilkEslesme(ix.listingExternalId, kimlikler);
  if (kimlik) return kimlik.product;
  const kodlar = satir.skus.map(normalizeMatchKey);
  const kayit = ilkEslesme(ix.listingSku, kodlar) ?? ilkEslesme(ix.productSku, kodlar)
    ?? ilkEslesme(ix.any, barkodlar) ?? ilkEslesme(ix.any, kimlikler) ?? ilkEslesme(ix.any, kodlar)
    ?? (platform === "shopify" ? ix.name.get(normalizeMatchKey(satir.name)) : null);
  return kayit?.product ?? null;
}

function ilkEslesme<T>(indeks: Map<string, Giris<T>>, anahtarlar: string[]) {
  for (const key of anahtarlar) {
    const kayit = indeks.get(key);
    if (kayit) return kayit;
  }
}

/** Yalnız dolu metinleri anahtar listesine al (platform alanları boş/sayı gelebiliyor). */
export function anahtarListesi(...degerler: unknown[]): string[] {
  return degerler.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
}
