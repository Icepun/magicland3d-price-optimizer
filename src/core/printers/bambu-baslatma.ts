/**
 * BAMBU — BASKI BAŞLADI MI? Baskı komutundan sonra gelen raporların yorumu (saf mantık).
 *
 * Bambu, DURDURULAN baskıdan sonra yeni iş gelene dek `FAILED` durumunda bekler. Komuttan hemen
 * sonraki birkaç rapor hâlâ bu ESKİ durumu taşır (yazıcı dosyayı henüz açmadı). Bu "red" sayılırsa
 * uygulama baskıyı başarısız gösterir ve başlangıçta seçilmeyen parçaları sıraya koymaz; yazıcı ise
 * birkaç saniye sonra basmaya başlar ve o parçaları da basar (6 Ara 2026, A1 Eski: önceki baskı
 * durdurulmuştu → "Yazıcı baskıyı reddetti (FAILED)" dendi, 4 parçanın 4'ü de basıldı).
 *
 * Kural: komuttan ÖNCEKİ durum zaten FAILED idiyse FAILED tek başına red değildir — iş başlayana
 * (PREPARE/RUNNING) ya da YENİ bir hata kodu gelene dek beklenir. Komuttan önce de duran hata kodu
 * (aynı `print_error`) yeni işin reddi sayılmaz.
 */

export interface BaslatmaOncesi {
  /** Baskı komutu gönderilmeden hemen önceki `gcode_state`. */
  gcodeState: string | null;
  /** Aynı andaki `print_error` (0/null = yok). */
  printError: number | null;
}

export interface BaslatmaRaporu {
  gcodeState: string | null;
  printError: number | null;
}

/** basladi: iş açıldı · red: yazıcı bu işi reddetti · bekle: henüz belli değil. */
export type BaslatmaKarari = "basladi" | "red" | "bekle";

const BASLADI: readonly string[] = ["RUNNING", "PREPARE", "SLICING"];

export function baslatmaKarari(once: BaslatmaOncesi, simdi: BaslatmaRaporu): BaslatmaKarari {
  const hata = simdi.printError ?? 0;
  if (hata !== 0 && hata !== (once.printError ?? 0)) return "red";
  const durum = (simdi.gcodeState ?? "").toUpperCase();
  if (BASLADI.includes(durum)) return "basladi";
  if (durum === "FAILED") return (once.gcodeState ?? "").toUpperCase() === "FAILED" ? "bekle" : "red";
  return "bekle";
}

/**
 * BİTİŞ SONRASI TOPARLANMA — baskı biter bitmez gönderilen yeni iş başlamıyor.
 *
 * 10 Ara 2026, A2L (iki kez, ikisi de önceki baskı biter bitmez): biri komutu hiç almadı (25 sn'de
 * baskıya geçmedi), öteki işi aldı ama PREPARE'de (stg_cur 77) takılı kaldı — hata kodu yok, makara
 * yüklenmedi, tabla hedefi 0, önceki işin %100 / katman 87/100'ü yerinde. Berke: "genelde bir baskı
 * biter bitmez başka bir baskı başlatmak istediğimde oluyor". Aradaki baskılar sorunsuz başladı.
 * Çare: yazıcı bitişten sonra kısa süre toparlansın; o sürede yeni iş gönderilmez.
 */
export const BITIS_SONRASI_BEKLEME_MS = 60_000;

/** Bitişten sonra daha ne kadar beklenmeli (ms). Bitiş görülmediyse 0. */
export function bitisBeklemesiMs(bitisAni: number | null, simdi: number): number {
  if (bitisAni == null || bitisAni <= 0) return 0;
  return Math.max(0, bitisAni + BITIS_SONRASI_BEKLEME_MS - simdi);
}

/** Baskı biten (ya da durdurulan) bir işten sonra yazıcının geçtiği durumlar. */
const BITIS_DURUMLARI: readonly string[] = ["FINISH", "FAILED", "IDLE"];
const IS_DURUMLARI: readonly string[] = ["RUNNING", "PREPARE", "PAUSE", "SLICING"];

/** Durum geçişi bir işin BİTİŞİ mi? (Çalışan / hazırlanan / duraklatılmış → bitti / durdu / boşta.) */
export function isBittiMi(onceki: string | null | undefined, simdi: string | null | undefined): boolean {
  const a = (onceki ?? "").toUpperCase();
  const b = (simdi ?? "").toUpperCase();
  return IS_DURUMLARI.includes(a) && BITIS_DURUMLARI.includes(b);
}

/**
 * HAZIRLIKTA TAKILDI MI — PREPARE "başladı" sayılıyordu; takılan iş de PREPARE'de kaldığı için
 * uygulama "Başlatıldı" diyordu. Gerçek başlangıçta yazıcı saniyeler içinde tablayı ısıtmaya başlar
 * (ya da doğrudan RUNNING'e geçer). Takılı işte tabla hedefi 0 ve nozul hedefi düşük kalır.
 */
export const TAKILMA_SURESI_MS = 75_000;

export function gercektenBasladiMi(s: { gcodeState: string | null; bedTarget: number; nozzleTarget: number }): boolean {
  const d = (s.gcodeState ?? "").toUpperCase();
  if (d === "RUNNING") return true;
  return s.bedTarget > 0 || s.nozzleTarget >= 150;
}
