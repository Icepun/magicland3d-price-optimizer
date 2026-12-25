/** Eşleşmemiş ilan listesi bu kadar eskiyse pencere açılınca yeniden çekilir. */
export const HAVUZ_BAYAT_MS = 60 * 60_000;
/** Otomatik denemeler arası en az süre. */
export const HAVUZ_DENEME_ARASI_MS = 30 * 60_000;

/** Listenin EN YENİ kaydı eskiyse (ya da liste boşsa / tarihi okunamıyorsa) bayattır. */
export function havuzBayatMi(liste: readonly { lastSeenAt?: string | Date | null }[], simdi: number): boolean {
  let enYeni = Number.NEGATIVE_INFINITY;
  for (const k of liste) {
    const t = k.lastSeenAt ? new Date(k.lastSeenAt).getTime() : Number.NaN;
    if (Number.isFinite(t) && t > enYeni) enYeni = t;
  }
  return simdi - enYeni > HAVUZ_BAYAT_MS;
}
