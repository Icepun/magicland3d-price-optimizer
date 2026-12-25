/**
 * HEPSİBURADA İLANLARINDAN HANGİLERİ KULLANILIR?
 *
 * Satışta + tükenen (stok 0) ilanlar kullanılır; satıcının tek tek kapattığı (deactivationReasons
 * "ByMerchant"), kilitli ve dondurulmuş ilanlar atlanır. Tek tek askıya alınan (isSuspended) ilan da atlanır —
 *
 * AMA MAĞAZA KAPALIYSA HEPSİ ASKIDA GELİR. Ölçüldü 25 Ara 2026: mağaza satışa kapalıyken 319 ilanın
 * 319'u `isSuspended: true` (312'si "ByMerchantSuspension"). Askı bayrağına bakan eski kural hepsini
 * eledi: eşleştirme listesi resimsiz ve bir aylık fiyatla kaldı, fiyat yenileme de hiçbir şey
 * kontrol etmeden "güncel" dedi. Mağaza genelindeki askı ilanın kendisi hakkında bilgi vermez → sayılmaz.
 */
export interface HbHamIlan {
  isLocked?: unknown;
  isSuspended?: unknown;
  isFrozen?: unknown;
  deactivationReasons?: unknown;
}

/** İlanların çoğu birden askıdaysa bu tek tek ilan kararı değil, mağazanın kapalı olmasıdır. */
export function hbMagazaKapaliMi(ilanlar: readonly HbHamIlan[]): boolean {
  return ilanlar.length > 0 && ilanlar.filter((i) => i?.isSuspended === true).length > ilanlar.length / 2;
}

export function hbKullanilirIlanlar<T extends HbHamIlan>(ilanlar: readonly T[]): T[] {
  const magazaKapali = hbMagazaKapaliMi(ilanlar);
  return ilanlar.filter((i) => {
    if (i?.isLocked === true || i?.isFrozen === true) return false;
    if (i?.isSuspended === true && !magazaKapali) return false;
    return !(Array.isArray(i?.deactivationReasons) && i.deactivationReasons.includes("ByMerchant"));
  });
}
