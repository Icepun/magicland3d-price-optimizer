/** Yazıcıdan toplu dosya silmenin sonucu. `kalan`: silinemeyenler (arayüz bunları seçili bırakır). */
export interface SilmeSonucu { silinen: number; kalan: string[] }
export type SilmeIlerlemesi = (biten: number, toplam: number) => void;
/** Tek istekte silinebilecek en çok dosya. Yazıcıda 700 dosya görüldü (28 Ara 2026); eski 200 sınırı "Sil"i tekrar tekrar bastırıyordu. */
export const EN_COK_SILME = 10_000;
