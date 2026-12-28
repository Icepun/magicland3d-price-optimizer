/**
 * U1 FİLAMENT BOŞALTMA — sıra ve ısıtma planı (saf mantık).
 *
 * NEDEN (ölçüldü 20–28 Ara 2026, iki U1, ~45 boşaltma): kafa başına alma 4 + ısınma 24 + çekme 34 sn,
 * başta bir kez eve gitme 25 sn → 3 kafa 3 dk 31 sn. Isınma iki yerde boşuna bekletiyordu:
 *   • İlk kafa ancak alındıktan SONRA boşaltma ısısına (PLA 250) çıkarılıyordu; eve giderken 25 sn boş geçiyordu.
 *   • `AUTO_FEEDING_BATCH … NEXT_EXTRUDER=n` sıradakini yalnız baskı ısısı − 90 °C'ye (PLA 130) ısıtıyor.
 *
 * Artık ısıtmayı biz öne alıyoruz ve kafayı `AUTO_FEEDING … UNLOAD=1` ile doğrudan boşaltıyoruz
 * (BATCH'in DOING'i aynı komutu çağırıyor ama önce kafaları 130'a GERİ çekiyor). Hareketler, çekme
 * makrosu ve sıcaklıklar yazıcının kendisininki; yalnız ısıtmanın zamanı değişti.
 *
 * Yazıcı aynı anda en çok İKİ kafayı ısıtır (`MAX_HEATING_EXTRUDERS`), fazlası sıraya girer. Üçüncü
 * kafa bu yüzden ara ısıya kadar hazırlanır: boşaltma ısısında uzun beklerse uç damlatır.
 *
 * Kaynak: github.com/Snapmaker/u1-klipper 2.2.0 — filament_feed.py, filament_parameters.py, lava/fluidd.cfg.
 */

/** Yazıcının boşaltma ısıları (`filament_parameters.py … unload_temp`); yüksek akışlı nozulda daha düşük. */
const STANDART: Record<string, number> = {
  PLA: 250, "PLA-CF": 250, TPU: 250, PVA: 250, PEBA: 250,
  PETG: 270, "PETG-CF": 270,
  ABS: 280, ASA: 280, PA: 280, "PA-CF": 280, "PA-GF": 280, "PA6-CF": 280, "PA6-GF": 280, "PAHT-CF": 280,
  PC: 300, "PC-ABS": 300,
};
const YUKSEK_AKIS: Record<string, number> = {
  PLA: 220, "PLA-CF": 220, TPU: 220, PVA: 220, PEBA: 220, PETG: 220, "PETG-CF": 220,
  ABS: 260, ASA: 260, PA: 260, "PA-CF": 260, "PA-GF": 260, "PA6-CF": 260, "PA6-GF": 260, "PAHT-CF": 260,
  PC: 260, "PC-ABS": 260,
};
/** Sırası henüz uzak olan kafanın bekleme ısısı. */
const ARA_ISI = 180;

/** Tür tanınmıyorsa null: o kafa yazıcının kendi akışıyla (ön ısıtmasız) boşaltılır. */
export function bosaltmaIsisi(tur: string | null | undefined, nozulHacmi?: string | null): number | null {
  const t = (tur ?? "").trim().toUpperCase();
  return (nozulHacmi === "high_flow" ? YUKSEK_AKIS : STANDART)[t] ?? null;
}

export interface BosaltilacakKafa {
  kafa: number;
  sicaklik: number | null;
  tur: string | null;
  nozulHacmi?: string | null;
}

/** Sıcak kafa önce: baskı yeni bittiyse ısınma beklenmez. Fark yoksa numara sırası. */
export function bosaltmaSirasi<T extends BosaltilacakKafa>(kafalar: readonly T[]): T[] {
  const s = (k: T) => (k.sicaklik != null && k.sicaklik >= 60 ? Math.round(k.sicaklik / 10) : 0);
  return [...kafalar].sort((a, b) => s(b) - s(a) || a.kafa - b.kafa);
}

/** `sira[i]` kafasını boşaltan komut metni (tek istekte gider). */
export function bosaltmaKomutu(sira: readonly BosaltilacakKafa[], i: number): string {
  const isi = (n: number) => (sira[n] ? bosaltmaIsisi(sira[n].tur, sira[n].nozulHacmi) : null);
  const { kafa } = sira[i];
  if (isi(i) == null) {
    const sonraki = sira[i + 1];
    return `AUTO_FEEDING_BATCH ACTION=DOING EXTRUDER=${kafa}${sonraki ? ` NEXT_EXTRUDER=${sonraki.kafa}` : ""} UNLOAD=1`;
  }
  const satirlar = [`M104 S${isi(i)} T${kafa} A0`];
  if (isi(i + 1) != null) satirlar.push(`M104 S${isi(i + 1)} T${sira[i + 1].kafa} A0`);
  if (isi(i + 2) != null) satirlar.push(`M104 S${ARA_ISI} T${sira[i + 2].kafa} A0`);
  satirlar.push(`AUTO_FEEDING EXTRUDER=${kafa} UNLOAD=1`);
  return satirlar.join("\n");
}
