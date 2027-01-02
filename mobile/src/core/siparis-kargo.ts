import { gecerliIadeKutusu, type KargoBaglami } from "./kargo-tarife";

/**
 * SİPARİŞİN KARGO BAĞLAMI — pazaryeri siparişinden, tarifenin hangi fiyatı kullanacağını belirleyen
 * bilgiler (`core/kargo-tarife.ts`). Masaüstü ve telefon aynı fonksiyonları çağırır.
 */

/** Trendyol paketinin kargoyla ilgili alanları (Sipariş v2). */
export interface TrendyolKargoPaketi {
  cargoProviderName?: unknown;
  fastDelivery?: unknown;
  /** Söz verilen kargoya verme anı (Trendyol damgası). */
  agreedDeliveryDate?: unknown;
  packageHistories?: unknown;
  status?: unknown;
}

/** Trendyol'un paket geçmişi damgası Türkiye duvar saatini taşır → gerçek UTC için düşülür. */
const TR_FARK_MS = 3 * 3_600_000;
/** Henüz kargoya verilmemiş Trendyol paket durumları. */
export const TRENDYOL_KARGO_BEKLIYOR = /^(Created|Awaiting|Picking|Invoiced|ReadyToShip|Repack|UnPacked)$/i;

const sayi = (v: unknown): number | null => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** Paketin kargoya verildiği an (geçmişteki ilk "Shipped" kaydı); yoksa null. */
export function trendyolKargolanmaAni(paket: TrendyolKargoPaketi): number | null {
  const gecmis = Array.isArray(paket.packageHistories) ? paket.packageHistories : [];
  let ilk: number | null = null;
  for (const g of gecmis) {
    if (!g || typeof g !== "object") continue;
    const kayit = g as Record<string, unknown>;
    if (!/^shipped$/i.test(String(kayit.status ?? ""))) continue;
    const t = sayi(kayit.createdDate);
    if (t != null && (ilk == null || t < ilk)) ilk = t;
  }
  return ilk;
}

/**
 * Trendyol: avantajlı tablo yalnız hızlı teslimat işaretli VE zamanında kargolanan siparişte.
 * Henüz kargolanmamış siparişte "geç" bilinmez → null (zamanında varsayılır).
 * İki damga da Trendyol'un aynı (Türkiye saati) biçiminde; karşılaştırma doğrudan yapılır.
 */
export function trendyolKargoBaglami(paket: TrendyolKargoPaketi): KargoBaglami {
  const kargolandi = trendyolKargolanmaAni(paket);
  const soz = sayi(paket.agreedDeliveryDate);
  return {
    firma: typeof paket.cargoProviderName === "string" ? paket.cargoProviderName : null,
    hizliTeslimat: paket.fastDelivery === true,
    gecKargolandi: kargolandi != null && soz != null ? kargolandi > soz : null,
    ...(kargolandi != null
      ? { kargolanma: kargolandi - TR_FARK_MS }
      : TRENDYOL_KARGO_BEKLIYOR.test(String(paket.status ?? ""))
        ? { kargolanma: null }
        : {}),
  };
}

/**
 * Hepsiburada: barem kalemlerin EN UZUN kargoya verme süresine (≤ 1 gün) ve müşterinin ÖDEDİĞİ
 * tutara bakar. Süresi bilinmeyen kalem varsa süre bilinmiyor sayılır (tedbirli: desi listesi).
 */
export function hepsiburadaKargoBaglami(
  kalemler: readonly { dispatchDays?: number | null; paidUnitPrice?: number | null; quantity?: number | null }[],
  firma: string | null | undefined
): KargoBaglami {
  let enUzun: number | null = null;
  let bilinmeyen = false;
  let odenen = 0;
  let odenenTam = kalemler.length > 0;
  for (const k of kalemler) {
    const gun = k.dispatchDays;
    if (typeof gun === "number" && Number.isFinite(gun) && gun >= 0) enUzun = Math.max(enUzun ?? 0, gun);
    else bilinmeyen = true;
    const adet = typeof k.quantity === "number" && k.quantity > 0 ? k.quantity : 1;
    if (typeof k.paidUnitPrice === "number" && Number.isFinite(k.paidUnitPrice)) odenen += k.paidUnitPrice * adet;
    else odenenTam = false;
  }
  return {
    firma: firma ?? null,
    kargoyaVermeGunu: bilinmeyen ? null : enUzun,
    baremTutari: odenenTam ? Math.round(odenen * 100) / 100 : null,
  };
}

/** Trendyol: kargoya verilip geri dönen (ya da teslim edilemeyen) paket durumları. */
const TRENDYOL_KARGOLU_IADE = new Set(["Returned", "UnDeliveredAndReturned", "UnDelivered"]);
/** Hepsiburada: aynı anlamdaki sipariş durumları. */
const HEPSIBURADA_KARGOLU_IADE = new Set(["Returned", "UnDelivered"]);
/** n11: iade edilen paket (`isReturned`) çekirdekte "Returned" ham durumuna çevrilir (core/n11-siparis). */
const N11_KARGOLU_IADE = new Set(["Returned"]);

/**
 * Sipariş kargoya verildikten sonra mı geri geldi? (Kargo zararı doğar.) Kargolanmadan iptal
 * edilen siparişte kargo yoktur → false.
 */
export function kargoluIadeMi(platform: string, durum: string | null | undefined, tamIade = false): boolean {
  if (tamIade) return true;
  const d = String(durum ?? "");
  if (platform === "trendyol") return TRENDYOL_KARGOLU_IADE.has(d);
  if (platform === "hepsiburada") return HEPSIBURADA_KARGOLU_IADE.has(d);
  if (platform === "n11") return N11_KARGOLU_IADE.has(d);
  return false;
}

/** Kargo bağlamı → saklanacak metin; boş alanlar atılır (aynı bağlam hep aynı metni üretsin). */
export function kargoBaglamiYaz(baglam: KargoBaglami | null | undefined): string | null {
  if (!baglam) return null;
  const temiz: Record<string, unknown> = {};
  for (const anahtar of ["firma", "hizliTeslimat", "gecKargolandi", "kargoyaVermeGunu", "baremTutari", "odeyen", "kargolanma"] as const) {
    const deger = baglam[anahtar];
    if (deger !== undefined && deger !== null && deger !== "") temiz[anahtar] = deger;
  }
  if (gecerliIadeKutusu(baglam.iadeKutusu)) {
    const { adet, desi, bilinmeyenAdet } = baglam.iadeKutusu;
    temiz.iadeKutusu = { adet, desi, bilinmeyenAdet };
  }
  return Object.keys(temiz).length > 0 ? JSON.stringify(temiz) : null;
}

/** Saklanan kargo bağlamı (JSON metin) → nesne; bozuksa null. */
export function kargoBaglamiOku(metin: string | null | undefined): KargoBaglami | null {
  if (!metin) return null;
  try {
    const v = JSON.parse(metin) as unknown;
    return v && typeof v === "object" ? (v as KargoBaglami) : null;
  } catch {
    return null;
  }
}
