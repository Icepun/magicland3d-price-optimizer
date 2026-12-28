/** Filament işinin (boşaltma / renk değiştirme) ekrana giden hâli — sunucu ve arayüz ortak kullanır. */

export type KafaAsamasi =
  | { asama: "bekliyor" }
  | { asama: "isiniyor"; sicaklik: number | null; hedef: number | null; basladi: number }
  | { asama: "cekiliyor"; basladi: number; yeniden?: boolean }
  /** Boşaldı. Yalnız boşaltmada son adım; renk değiştirmede sırada makara var. */
  | { asama: "bitti" }
  /** Eski filament elle çıkarılacak → yeni makara takılacak → yazıcı içeri alıyor → yüklenmeyi bekliyor. */
  | { asama: "cikar" }
  | { asama: "tak"; tekrar?: boolean }
  | { asama: "aliniyor" }
  | { asama: "hazir" }
  | { asama: "yukleniyor"; adim: "besleniyor" | "isiniyor" | "itiliyor" | "temizleniyor"; sicaklik: number | null; hedef: number | null; basladi: number }
  | { asama: "yuklendi" }
  | { asama: "yuklenemedi" }
  | { asama: "atlandi" };

export type FilamentIsTuru = "bosalt" | "degistir";

export interface KafaSatiri {
  kafa: number;
  durum: KafaAsamasi;
  /** Kullanıcının bu kafaya takacağı filament (yazıcı boşalınca kaydedilir). */
  renk?: string;
  tip?: string;
}

export interface BosaltmaGorunumu {
  tur: FilamentIsTuru;
  kafalar: KafaSatiri[];
  /** `bekliyor`: yazıcı duruyor, kullanıcı makarayı değiştirecek. */
  durum: "suruyor" | "bekliyor" | "tamam" | "hata";
  /** Kullanıcı kalan kafalardan vazgeçti; süren kafa bitince iş kapanır. */
  durduruluyor: boolean;
  mesaj: string | null;
  yuzde: number;
}

/** Baskı bitince yapılacak boşaltma (kafalar baskı sürerken de değiştirilebilir). */
export interface BitincePlani { kafalar: number[]; tur: FilamentIsTuru }

const oran = (sicaklik: number | null, hedef: number | null) =>
  sicaklik == null || !hedef ? 0 : Math.min(1, Math.max(0, (sicaklik - 25) / (hedef - 25)));
const sure = (basladi: number, simdi: number, ms: number) => Math.min(1, Math.max(0, (simdi - basladi) / ms));

/** Ölçülen süreler (28 Ara 2026): geri çekme 34 sn; yüklemede temizleme 28 sn. */
const CEKME_MS = 34_000;
const TEMIZLEME_MS = 28_000;

/** Tek başına boşaltmanın ya da tek başına yüklemenin yüzdesi. */
export function kafaYuzdesi(d: KafaAsamasi, simdi: number): number {
  switch (d.asama) {
    case "isiniyor": return Math.round(oran(d.sicaklik, d.hedef) * 45);
    case "cekiliyor": return Math.min(98, Math.round(45 + sure(d.basladi, simdi, CEKME_MS) * 55));
    case "yukleniyor":
      if (d.adim === "besleniyor") return 6;
      if (d.adim === "isiniyor") return Math.round(10 + oran(d.sicaklik, d.hedef) * 30);
      if (d.adim === "itiliyor") return 45;
      return Math.min(98, Math.round(55 + sure(d.basladi, simdi, TEMIZLEME_MS) * 43));
    case "bekliyor": case "hazir": case "cikar": case "tak": case "aliniyor": return 0;
    default: return 100;
  }
}

/** Vazgeçilen kafalar hesaba katılmaz; iş onlarsız da %100 olur. Renk değiştirmede yarısı boşaltma. */
export function bosaltmaYuzdesi(kafalar: readonly KafaSatiri[], simdi: number, tur: FilamentIsTuru = "bosalt"): number {
  const sayilan = kafalar.filter((k) => k.durum.asama !== "atlandi");
  if (!sayilan.length) return 100;
  const yukleme = (a: KafaAsamasi["asama"]) => a === "yukleniyor" || a === "yuklendi" || a === "yuklenemedi";
  const puan = (d: KafaAsamasi) => {
    if (tur === "bosalt") return kafaYuzdesi(d, simdi);
    if (yukleme(d.asama)) return 50 + kafaYuzdesi(d, simdi) / 2;
    return d.asama === "cikar" || d.asama === "tak" || d.asama === "aliniyor" || d.asama === "hazir" ? 50 : kafaYuzdesi(d, simdi) / 2;
  };
  return Math.round(sayilan.reduce((t, k) => t + puan(k.durum), 0) / sayilan.length);
}
