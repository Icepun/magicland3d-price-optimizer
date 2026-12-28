/**
 * BAMBU HAFIZA KARTI BOYUTU
 *
 * A1 ve A2L kartın boyutunu bildirmiyor (28 Ara 2026'da canlı doğrulandı). Bambu bu yazıcıları
 * 32 GB kartla satıyor; kullanıcı başka boyut seçmediyse o varsayılır. Kartta 32 GB'tan fazla
 * dosya varsa kart değiştirilmiş demektir: tahmin edilmez, kullanıcıya sorulur.
 */
export const KUTU_KARTI_GB = 32;

export function kartBoyutu(secilenGb: number | null, dolu: number): { gb: number | null; varsayildi: boolean } {
  if (secilenGb) return { gb: secilenGb, varsayildi: false };
  if (dolu > KUTU_KARTI_GB * 1e9) return { gb: null, varsayildi: false };
  return { gb: KUTU_KARTI_GB, varsayildi: true };
}
