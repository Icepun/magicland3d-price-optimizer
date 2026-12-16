/**
 * ÖZEL HAZIRLIK (fuar / stant) — yüz yüze satışın maliyet ve kâr hesabı.
 *
 * Üretim → "Özel Hazırlık" sekmesi. Her satır bir ürün: sistemdeki bir ürün (maliyeti ürünün
 * kendi kaydından, `resolveProductCost`) ya da custom bir ürün (filament/gram/süreden, katalogla
 * AYNI motorla `computeFullProductCost`).
 *
 * İki kâr hesaplanır:
 *  - NAKİT: faturasız satış → vergi yok. Satış fiyatı − üretim − paketleme.
 *  - KART : normal sipariş kârıyla AYNI motor (`simulatePrice`), farkları:
 *      · kargo YOK (müşteri ürünü elden alıyor),
 *      · pazaryeri komisyonu ve gider kuralları YOK (Berke'nin kararı, Aralık 2026: gider
 *        kuralları online siparişe özel),
 *      · POS cihazının komisyonu brüt tutardan düşülür. Banka POS komisyonu KDV'ye değil BSMV'ye
 *        tabi → içinde indirilecek KDV YOK; bu yüzden simulatePrice'ın komisyonuna (KDV iadeli)
 *        verilmez, sonuçtan ayrıca düşülür.
 *
 * Paketleme: stantta kutu/poşet YOK. Naylon, bant, kartvizit, sticker, sakız listeden açılıp
 * kapatılır; fiyatları Maliyet Ayarları'ndan (`computePackagingCost`) gelir. Stantta her ürün tek
 * tek satıldığı için hepsi ADET BAŞI sayılır.
 */

import { computeFullProductCost } from "./cost-calculator";
import { computePackagingCost, type NylonLevel, type PackagingSettings } from "./packaging";
import { simulatePrice } from "./pricing-engine";

// ── Paketleme ────────────────────────────────────────────────────────────────

export interface HazirlikPaketleme {
  nylonLevel: NylonLevel;
  bant: boolean;
  kart: boolean;
  sticker: boolean;
  sakiz: boolean;
}

/** Yeni listenin paketlemesi: naylon/bant yok (elden teslim), kartvizit + sticker + sakız var. */
export const VARSAYILAN_HAZIRLIK_PAKETLEME: HazirlikPaketleme = {
  nylonLevel: "none",
  bant: false,
  kart: true,
  sticker: true,
  sakiz: true,
};

export const VARSAYILAN_POS_ORANI = 3;

const NAYLON_SEVIYELERI: readonly NylonLevel[] = ["none", "low", "medium", "high"];

/** `HazirlikListesi.paketlemeJson` → seçim. Bozuk/eksik alan varsayılana düşer. */
export function hazirlikPaketlemeOku(json: string | null | undefined): HazirlikPaketleme {
  if (!json) return { ...VARSAYILAN_HAZIRLIK_PAKETLEME };
  try {
    const ham = JSON.parse(json) as Partial<Record<keyof HazirlikPaketleme, unknown>>;
    const bool = (deger: unknown, varsayilan: boolean) => (typeof deger === "boolean" ? deger : varsayilan);
    const v = VARSAYILAN_HAZIRLIK_PAKETLEME;
    return {
      nylonLevel: NAYLON_SEVIYELERI.includes(ham.nylonLevel as NylonLevel)
        ? (ham.nylonLevel as NylonLevel)
        : v.nylonLevel,
      bant: bool(ham.bant, v.bant),
      kart: bool(ham.kart, v.kart),
      sticker: bool(ham.sticker, v.sticker),
      sakiz: bool(ham.sakiz, v.sakiz),
    };
  } catch {
    return { ...VARSAYILAN_HAZIRLIK_PAKETLEME };
  }
}

export interface HazirlikPaketlemeKalemi {
  key: "nylon" | "tape" | "card" | "sticker" | "sakiz";
  ad: string;
  tutar: number;
}

/** Seçili paketleme bileşenlerinin ADET BAŞI tutarı (kutu/poşet hiçbir zaman girmez). */
export function hazirlikPaketlemeMaliyeti(
  secim: HazirlikPaketleme,
  ayarlar: PackagingSettings
): { toplam: number; kalemler: HazirlikPaketlemeKalemi[] } {
  const dokum = computePackagingCost(
    { packagingOptionId: null, nylonLevel: secim.nylonLevel, tapeUsed: secim.bant },
    ayarlar
  );
  const adaylar: (HazirlikPaketlemeKalemi & { acik: boolean })[] = [
    { key: "nylon", ad: "Naylon", tutar: dokum.nylon, acik: secim.nylonLevel !== "none" },
    { key: "tape", ad: "Bant", tutar: dokum.tape, acik: secim.bant },
    { key: "card", ad: "Kartvizit", tutar: dokum.card, acik: secim.kart },
    { key: "sticker", ad: "Sticker", tutar: dokum.sticker, acik: secim.sticker },
    { key: "sakiz", ad: "Sakız", tutar: dokum.sakiz, acik: secim.sakiz },
  ];
  const kalemler = adaylar.filter((k) => k.acik).map(({ key, ad, tutar }) => ({ key, ad, tutar }));
  return { toplam: kalemler.reduce((t, k) => t + k.tutar, 0), kalemler };
}

// ── Custom ürünün üretim maliyeti ────────────────────────────────────────────

export interface CustomUretimGirdisi {
  filamentWeight: number | null | undefined;
  /** Seçilen filament türünün gram fiyatı; tür seçilmemişse 0. */
  costPerGram: number;
  printTimeHours: number | null | undefined;
  /** 0.1 = %10 */
  wasteRate: number | null | undefined;
  settings: Record<string, string | undefined>;
}

export interface UretimMaliyeti {
  uretimMaliyeti: number;
  filamentMaliyeti: number;
  /** `ResolvedCost.productionCostKnown` ile AYNI ölçüt: malzeme payı 0 ise bilinmiyor. */
  biliniyor: boolean;
}

/**
 * Katalog ürünüyle AYNI motor (manuel siparişin serbest kalemiyle de aynı): elektrik, aşınma ve
 * işçilik Maliyet Ayarları'ndaki saatlik oranlardan gelir.
 */
export function customUretimMaliyeti(g: CustomUretimGirdisi): UretimMaliyeti {
  const sayi = (anahtar: string) => {
    const n = Number(g.settings[anahtar] ?? 0);
    return Number.isFinite(n) ? n : 0;
  };
  const calc = computeFullProductCost({
    filamentWeight: Math.max(0, g.filamentWeight ?? 0),
    costPerGram: Math.max(0, g.costPerGram),
    printTimeHours: Math.max(0, g.printTimeHours ?? 0),
    electricityCostPerHour:
      g.settings.costElectricityIncluded === "true" ? sayi("costElectricityPerHour") : 0,
    machineWearCostPerHour: sayi("costMachineWearPerHour"),
    laborCostPerHour: sayi("costLaborPerHour"),
    wasteRate: Math.max(0, g.wasteRate ?? 0),
    packagingCost: 0,
  });
  return {
    uretimMaliyeti: calc.productionCost,
    filamentMaliyeti: calc.filamentCost,
    biliniyor: calc.productionCost > 0 && calc.filamentCost > 0,
  };
}

// ── Kâr ──────────────────────────────────────────────────────────────────────

export interface HazirlikKarGirdisi {
  /** KDV dahil stant fiyatı. */
  satisFiyati: number;
  uretimMaliyeti: number;
  /** Üretim maliyetinin filament malzeme payı (kartlı satışta KDV indirimi için). */
  filamentMaliyeti: number;
  paketlemeMaliyeti: number;
  /** Yüzde (20 = %20). */
  kdvOrani: number;
  /** Yüzde (3 = %3). */
  posOrani: number;
}

export interface HazirlikKarSonucu {
  toplamMaliyet: number;
  nakitKar: number;
  /** Satış fiyatına oran (0.25 = %25). Fiyat 0 ise 0. */
  nakitMarj: number;
  kartKar: number;
  /** KDV HARİÇ gelire oran — uygulamanın diğer kâr marjlarıyla aynı taban. */
  kartMarj: number;
  /** Kartlı satıştaki hesaplanan (satış) KDV'si. */
  kdv: number;
  /** Paketleme + filament içindeki, satış KDV'sinden düşülen KDV. */
  kdvIadesi: number;
  posKesintisi: number;
}

export function hazirlikKarHesapla(g: HazirlikKarGirdisi): HazirlikKarSonucu {
  const fiyat = Math.max(0, g.satisFiyati);
  const uretim = Math.max(0, g.uretimMaliyeti);
  const paketleme = Math.max(0, g.paketlemeMaliyeti);
  const toplamMaliyet = uretim + paketleme;

  const nakitKar = fiyat - toplamMaliyet;

  const sim = simulatePrice({
    salePrice: fiyat,
    productCost: uretim,
    packagingCost: paketleme,
    categoryName: "",
    commissionRules: [],
    cargoRules: [],
    expenseRules: [],
    vatRate: g.kdvOrani,
    commissionRateOverride: 0,
    cargoCostOverride: 0,
    vatableProductCost: Math.max(0, g.filamentMaliyeti),
  });
  const posKesintisi = fiyat * (Math.max(0, g.posOrani) / 100);
  const kartKar = sim.netProfit - posKesintisi;

  return {
    toplamMaliyet,
    nakitKar,
    nakitMarj: fiyat > 0 ? nakitKar / fiyat : 0,
    kartKar,
    kartMarj: sim.salePriceExVat > 0 ? kartKar / sim.salePriceExVat : 0,
    kdv: sim.vatAmount,
    kdvIadesi: sim.inputVatCredit,
    posKesintisi,
  };
}

// ── Liste özeti ──────────────────────────────────────────────────────────────

export interface HazirlikOzetSatiri {
  gerekenAdet: number;
  hazirAdet: number;
  /** Adet başı gram / saat; bilinmiyorsa null (toplam o kadar EKSİK sayılır). */
  gram: number | null;
  saat: number | null;
  nakitKar: number;
  kartKar: number;
  maliyetBiliniyor: boolean;
}

export interface HazirlikOzeti {
  urunSayisi: number;
  gerekenAdet: number;
  hazirAdet: number;
  eksikAdet: number;
  /** Eksik adetlerin basımı için gereken filament (g) ve yazıcı süresi (saat). */
  basilacakGram: number;
  basilacakSaat: number;
  /** Eksiği olup gram/süresi bilinmeyen satır sayısı — yukarıdaki toplamlar bu kadar eksik. */
  suresiBilinmeyen: number;
  /** Gereken adetlerin tamamı satılırsa. */
  nakitKarToplam: number;
  kartKarToplam: number;
  maliyetiBilinmeyen: number;
}

export function hazirlikOzeti(satirlar: readonly HazirlikOzetSatiri[]): HazirlikOzeti {
  const ozet: HazirlikOzeti = {
    urunSayisi: satirlar.length,
    gerekenAdet: 0,
    hazirAdet: 0,
    eksikAdet: 0,
    basilacakGram: 0,
    basilacakSaat: 0,
    suresiBilinmeyen: 0,
    nakitKarToplam: 0,
    kartKarToplam: 0,
    maliyetiBilinmeyen: 0,
  };
  for (const s of satirlar) {
    const gereken = Math.max(0, s.gerekenAdet);
    const hazir = Math.max(0, s.hazirAdet);
    const eksik = Math.max(0, gereken - hazir);
    ozet.gerekenAdet += gereken;
    ozet.hazirAdet += hazir;
    ozet.eksikAdet += eksik;
    if (eksik > 0) {
      if (s.gram != null && s.gram > 0) ozet.basilacakGram += s.gram * eksik;
      if (s.saat != null && s.saat > 0) ozet.basilacakSaat += s.saat * eksik;
      if (!(s.gram != null && s.gram > 0) || !(s.saat != null && s.saat > 0)) ozet.suresiBilinmeyen++;
    }
    if (!s.maliyetBiliniyor) ozet.maliyetiBilinmeyen++;
    ozet.nakitKarToplam += s.nakitKar * gereken;
    ozet.kartKarToplam += s.kartKar * gereken;
  }
  return ozet;
}
