import { parseDbDate } from "@core/sqlite-date";

/**
 * Masaüstü aktarıcısı satırı en geç 30 sn'de bir tazeler; bundan eski satır "Canlı değil" sayılır
 * (masaüstü kapalı / uyuyor). Atölye, Yazıcılar ve yazıcı ekranı AYNI eşiği ve AYNI tarih okuyucuyu
 * kullanır — bir tur Atölye satırın yaşına hiç bakmıyordu ve 1,5 saat önceki "%45 basıyor"u
 * "az önce" diye gösteriyordu (denetim, 23 Kas 2026).
 */
export const YAZICI_BAYAT_MS = 90_000;

/** Satırın yaşı (ms); tarihi okunamazsa null. */
export function satirYasiMs(updatedAt: string | null | undefined, simdi: number): number | null {
  const t = parseDbDate(updatedAt)?.getTime();
  if (t == null || !Number.isFinite(t) || !Number.isFinite(simdi) || t - simdi > YAZICI_BAYAT_MS) return null;
  return Math.max(0, simdi - t);
}

export function satirBayatMi(updatedAt: string | null | undefined, simdi: number): boolean {
  const yas = satirYasiMs(updatedAt, simdi);
  return yas == null || yas > YAZICI_BAYAT_MS;
}

type YaziciSatiri = {
  updatedAt: string;
  status: string;
  online: number | boolean;
  etaSec: number | null;
};

/** Her cihaz kendi rapor zamanıyla değerlendirilir. Bir komşu kartın güncellenmesi yeterli olmaz. */
export function yaziciCanli(s: YaziciSatiri | undefined, simdi: number): boolean {
  return !!s?.online && s.status !== "offline" && !satirBayatMi(s.updatedAt, simdi);
}

export function kalanBaskiSn(s: YaziciSatiri, simdi: number): number | null {
  const yas = satirYasiMs(s.updatedAt, simdi);
  if (!s.online || yas == null || yas > YAZICI_BAYAT_MS ||
      s.etaSec == null || !Number.isFinite(s.etaSec) || s.etaSec < 0) return null;
  if (s.status === "paused") return s.etaSec;
  return s.status === "printing" ? Math.max(0, s.etaSec - yas / 1000) : null;
}

type Hedef = {
  printerConfigId: string;
  currentFilename?: string | null;
  detay?: { controlJobKey?: string | null; partJobKey?: string | null } | null;
};

/** Sistem onayı açık kalırken cihaz, baskı veya liste değişmiş olabilir. */
export function komutHedefiGuncel(
  secim: Hedef, son: (YaziciSatiri & Hedef) | undefined, eylem: string, simdi: number,
): boolean {
  if (!son || secim.printerConfigId !== son.printerConfigId || !yaziciCanli(son, simdi)) return false;
  if (eylem === "start") return son.status === "idle" || son.status === "finished";
  if (son.status !== "printing" && son.status !== "paused") return false;
  if (eylem === "pause" && son.status !== "printing") return false;
  if (eylem === "resume" && son.status !== "paused") return false;
  if (eylem === "exclude" && secim.detay?.partJobKey !== son.detay?.partJobKey) return false;
  return secim.detay?.controlJobKey === son.detay?.controlJobKey && secim.currentFilename === son.currentFilename;
}
