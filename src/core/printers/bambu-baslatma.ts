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
