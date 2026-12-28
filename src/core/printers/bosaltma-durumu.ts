/** Filament boşaltma işinin ekrana giden hâli (sunucu ve arayüz ortak kullanır). */

export type KafaAsamasi =
  | { asama: "bekliyor" }
  | { asama: "isiniyor"; sicaklik: number | null; hedef: number | null; basladi: number }
  | { asama: "cekiliyor"; basladi: number }
  | { asama: "bitti" }
  | { asama: "atlandi" };

export interface BosaltmaGorunumu {
  kafalar: { kafa: number; durum: KafaAsamasi }[];
  durum: "suruyor" | "tamam" | "hata";
  /** Kullanıcı kalan kafalardan vazgeçti; süren kafa bitince iş kapanır. */
  durduruluyor: boolean;
  mesaj: string | null;
  yuzde: number;
}

/** Bir kafada ısınmanın payı (%); kalanı geri çekme. */
const ISINMA_PAYI = 45;
/** Geri çekme süresi (ölçüldü, 28 Ara 2026: ort. 34 sn). */
const CEKME_MS = 34_000;

export function kafaYuzdesi(d: KafaAsamasi, simdi: number): number {
  if (d.asama === "bitti") return 100;
  if (d.asama === "isiniyor") {
    if (d.sicaklik == null || !d.hedef) return 0;
    return Math.round(Math.min(1, Math.max(0, (d.sicaklik - 25) / (d.hedef - 25))) * ISINMA_PAYI);
  }
  if (d.asama === "cekiliyor") {
    const oran = Math.min(1, Math.max(0, (simdi - d.basladi) / CEKME_MS));
    return Math.min(98, Math.round(ISINMA_PAYI + oran * (100 - ISINMA_PAYI)));
  }
  return 0;
}

/** Vazgeçilen kafalar hesaba katılmaz; iş onlarsız da %100 olur. */
export function bosaltmaYuzdesi(kafalar: BosaltmaGorunumu["kafalar"], simdi: number): number {
  const sayilan = kafalar.filter((k) => k.durum.asama !== "atlandi");
  if (!sayilan.length) return 100;
  return Math.round(sayilan.reduce((t, k) => t + kafaYuzdesi(k.durum, simdi), 0) / sayilan.length);
}
