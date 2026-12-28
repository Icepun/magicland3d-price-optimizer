/**
 * BAMBU MAKARA İŞİ — kafadaki filamenti boşalt / AMS'ten makara yükle (saf mantık).
 *
 * Komut Bambu Studio'nun gönderdiğinin aynısı (`ams_change_filament`). Normal biten Bambu baskısı
 * makarayı zaten geri çekiyor; iptal edilen baskı çekmiyor, filament kafada kalıyor.
 * İlerleme raporun `ams_status`'ından okunur: üst bayt ana durum (1 = filament değişiyor), alt bayt adım.
 */
import type { BambuSlot } from "./bambu";

export type MakaraAdimi = "bekliyor" | "isiniyor" | "kesiliyor" | "cekiliyor" | "suruluyor" | "temizleniyor" | "konum";

export interface BambuMakaraIsi {
  /** Yüklenecek makara (ekrandaki numara, 0 tabanlı); null = boşalt. */
  hedef: number | null;
  durum: "suruyor" | "tamam" | "hata";
  adim: MakaraAdimi;
  sicaklik: number | null;
  hedefIsi: number | null;
  mesaj: string | null;
}

const ADIMLAR: Record<number, MakaraAdimi> = {
  0x02: "isiniyor", 0x03: "kesiliyor", 0x04: "cekiliyor", 0x05: "suruluyor", 0x06: "suruluyor",
  0x07: "temizleniyor", 0x08: "konum", 0x0b: "konum",
};

export function amsDurumunuCoz(ham: unknown): { degisiyor: boolean; adim: MakaraAdimi | null } {
  const v = Number(ham);
  if (!Number.isFinite(v)) return { degisiyor: false, adim: null };
  const degisiyor = ((v >> 8) & 0xff) === 1;
  return { degisiyor, adim: degisiyor ? ADIMLAR[v & 0xff] ?? null : null };
}

/** Makaranın önerdiği sıcaklık aralığının ortası; bilinmiyorsa PLA. */
export function makaraIsisi(tray: Record<string, unknown> | null | undefined): number {
  const az = Number(tray?.nozzle_temp_min), cok = Number(tray?.nozzle_temp_max);
  return az > 0 && cok > 0 ? Math.round((az + cok) / 2) : 220;
}

/** `aktif`: kafadaki filamentin makarası; "dis" = dış makara. */
export function makaraKomutu(
  hedef: Pick<BambuSlot, "amsId" | "yuva"> | null,
  aktif: Pick<BambuSlot, "amsId" | "yuva"> | "dis",
  isi: number,
): { print: Record<string, unknown> } {
  if (!hedef) {
    return { print: {
      sequence_id: "0", command: "ams_change_filament",
      ams_id: aktif === "dis" ? 255 : aktif.amsId, slot_id: 255, target: 255, curr_temp: isi, tar_temp: isi,
    } };
  }
  // 16 ve üstü birimlerde (A2L'nin AMS Lite'ı, AMS HT) hedef birimin KENDİ numarası; normal AMS'te makara sırası.
  const target = hedef.amsId >= 16 ? hedef.amsId : hedef.amsId * 4 + hedef.yuva;
  return { print: {
    sequence_id: "0", command: "ams_change_filament",
    ams_id: hedef.amsId, slot_id: hedef.yuva, target, curr_temp: -1, tar_temp: -1,
  } };
}
