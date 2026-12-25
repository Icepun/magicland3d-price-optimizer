/**
 * HEPSİBURADA KOMİSYONU KATEGORİDEN.
 *
 * Hepsiburada ilan ve katalog uçlarında komisyon oranı YOK (yalnız satılmış siparişin kaleminde var). Oran
 * Hepsiburada kategorisine bağlıdır — ölçüldü 25 Ara 2026: elle girilmiş 145 oranda 21 kategorinin her biri TEK
 * orana sahip; tek kalemli 71 siparişin 65'inde kesilen oran ilandakiyle aynı, 5'i geçici kampanya (%4,5).
 * Bu yüzden boş oran, AYNI Hepsiburada kategorisindeki diğer ilanların oranından doldurulur.
 *
 * Sipariş oranı bilerek kaynak DEĞİL: kampanyadaki geçici oran kalıcı orana dönüşürdü.
 * Kategoride farklı oranlar varsa ya da hiç örnek yoksa BOŞ kalır; tahmin yapılmaz.
 */
export interface HbKomisyonIlani {
  externalSku: string | null;
  barcode: string | null;
  commissionRate: number | null;
}
export interface HbKatalogKaydi {
  merchantSku: string;
  barcode: string;
  kategori: string;
}

const kirp = (s: string | null | undefined) => (s ?? "").trim();

export function hbKategoriBulucu(katalog: readonly HbKatalogKaydi[]) {
  const sku = new Map<string, string>();
  const barkod = new Map<string, string>();
  for (const k of katalog) {
    const kategori = kirp(k.kategori);
    if (!kategori) continue;
    if (kirp(k.merchantSku) && !sku.has(kirp(k.merchantSku))) sku.set(kirp(k.merchantSku), kategori);
    if (kirp(k.barcode) && !barkod.has(kirp(k.barcode))) barkod.set(kirp(k.barcode), kategori);
  }
  return (ilan: Pick<HbKomisyonIlani, "externalSku" | "barcode">): string | null =>
    sku.get(kirp(ilan.externalSku)) ?? barkod.get(kirp(ilan.barcode)) ?? null;
}

/** Kategori → oran; yalnız bütün örnekleri aynı olan kategoriler. */
export function hbKategoriOranlari(
  ilanlar: readonly HbKomisyonIlani[],
  kategoriBul: (ilan: HbKomisyonIlani) => string | null
): Map<string, number> {
  const oranlar = new Map<string, number>();
  const karisik = new Set<string>();
  for (const ilan of ilanlar) {
    const oran = ilan.commissionRate;
    if (oran == null || !Number.isFinite(oran) || oran <= 0 || oran >= 1) continue;
    const kategori = kategoriBul(ilan);
    if (!kategori) continue;
    const onceki = oranlar.get(kategori);
    if (onceki === undefined) oranlar.set(kategori, oran);
    else if (Math.abs(onceki - oran) > 0.0001) karisik.add(kategori);
  }
  for (const k of karisik) oranlar.delete(k);
  return oranlar;
}
