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

/**
 * HIZLI ÇEKME (deneme) — yalnız PLA + 0,4 standart nozul. Yazıcının çekmesi 34 sn: İKİ kez itip çekiyor, 5 sn
 * soğutuyor. Burada tek tur var (~23 sn). İlk iki denemede (28 Ara 2026) 6 kafanın 3'ü çıkmadı: sayaca göre
 * filament ilk 35 mm'lik çekişten sonra durmuştu. En olası neden 1. ve 2. madde; yazıcıdaki gibi KALIR:
 *   • Önce 30 mm itiş: nozülün üstünde yumuşayıp şişen kısım dışarı atılmazsa geri çekerken sıkışır.
 *   • Son 5 mm 12 sn'de (`F25`): uç yavaşça ilerlerken katılaşır; yumuşakken hızlı çekilirse tıkar.
 *   • Uç nozülden 70 mm uzaklaşır; itilen kısım dışarı aktığı için hesaba katılmaz.
 * Çekiş ölçülür; filament yeterince yürümediyse kafa hemen yazıcının kendi yöntemiyle yeniden çekilir.
 */
export const UC_MESAFESI = 70;
/**
 * Çekişte besleyici sayacı en az bu kadar yürümeli. Ölçüldü (28 Ara 2026, iki U1): çıkan kafalar 42, 45, 47 mm;
 * takılanlar itiş hariç ~27 mm. 70 mm'lik çekiş sayaçta kısa görünür çünkü yön değişince ~25 mm'yi hortum boşluğu yer.
 * Eşik 45'ken 42 mm gelen kafalar boşuna yeniden çekiliyordu. Sayaç adımı 2,6 mm.
 */
export const EN_AZ_CEKIS_MM = 40;
/** Hareketlerden sonra filament ucunun nozüle uzaklığı (mm). */
export function ucMesafesi(komut: string): number {
  let uc = 0;
  for (const m of komut.matchAll(/^G1 E(-?[\d.]+)/gm)) uc = Math.min(0, uc + Number(m[1]));
  return -uc;
}
const HIZLI_ISI = STANDART.PLA;
const HIZLI_ITIS = ["M83", "G1 E20 F400", "G1 E10 F1500"];
const HIZLI_CEKIS = ["G1 E-35 F3300", "G1 E-5 F25", "G1 E-30 F1500"];
const HIZLI_TEMIZLIK = [
  "M104 S0", "M106 S255", "G4 P2000",
  "INNER_CUTOFF_BASE_DISCARD", "INNER_ROUGHLY_CLEAN_NOZZLE_BASE_DISCARD ACTION=2", "INNER_DISCARD_FILAMENT_BASE_DISCARD", "M107", "M400",
];
export function hizliCekilebilir(k: BosaltilacakKafa): boolean {
  return (k.tur ?? "").trim().toUpperCase() === "PLA" && k.nozulHacmi === "standard" && k.nozulCapi === 0.4;
}
/** Besleyicideki filament sayacını yazdıran komut (salt okunur). */
export function sayacKomutu(kafa: number): string {
  const [modul, kanal] = ([["left", 1], ["left", 0], ["right", 0], ["right", 1]] as const)[kafa];
  return `FEED_WHEEL_TACH MODULE=${modul} CHANNEL=${kanal}`;
}
/** Üç adım: kafayı alıp ısıt → it, çek ve çekişi ölç → (filament geldiyse) temizle. */
export function hizliBosaltmaKomutlari(sira: readonly BosaltilacakKafa[], i: number, evde: boolean): { isit: string; cek: string; bitir: string } {
  const { kafa } = sira[i];
  const isit = [`M104 S${HIZLI_ISI} T${kafa} A0`];
  if (sira[i + 1] && hizliCekilebilir(sira[i + 1])) isit.push(`M104 S${HIZLI_ISI} T${sira[i + 1].kafa} A0`);
  if (!evde) isit.push("G28 X Y");
  isit.push(`T${kafa} A0`, "MOVE_TO_DISCARD_FILAMENT_POSITION", `M109 S${HIZLI_ISI}`);
  // Sayaç yazıcının içinde, hareketle aynı komutta okunur: ağ gecikmesi çekişi bekletmez.
  const olc = ["G4 P300", "M400", sayacKomutu(kafa)];
  return {
    isit: isit.join("\n"),
    cek: [...HIZLI_ITIS, ...olc, ...HIZLI_CEKIS, ...olc].join("\n"),
    // Kanal durumunu yazıcının kendi "iptal" adımı tazeler: kafa artık yüklü sayılmaz, sonraki baskı yükler.
    bitir: [...HIZLI_TEMIZLIK, `AUTO_FEEDING EXTRUDER=${kafa} UNLOAD=1 STAGE=cancel`].join("\n"),
  };
}

/** Yükleme ısısı boşaltmayla aynı tablodan (yazıcıda `load_temp` = `unload_temp`, PLA 250). */
export function yuklemeKomutu(kafa: number): string {
  return `AUTO_FEEDING EXTRUDER=${kafa} LOAD=1`;
}

export interface BosaltilacakKafa {
  kafa: number;
  sicaklik: number | null;
  tur: string | null;
  nozulHacmi?: string | null;
  nozulCapi?: number | null;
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
