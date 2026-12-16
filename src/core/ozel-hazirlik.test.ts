import { describe, expect, it } from "vitest";
import { parsePackagingSettings } from "./packaging";
import {
  VARSAYILAN_HAZIRLIK_PAKETLEME,
  customUretimMaliyeti,
  hazirlikKarHesapla,
  hazirlikOzeti,
  hazirlikPaketlemeMaliyeti,
  hazirlikPaketlemeOku,
} from "./ozel-hazirlik";

const AYARLAR: Record<string, string> = {
  packagingOptions: JSON.stringify([{ id: "kutu-orta", name: "Kutu (Orta)", price: 25 }]),
  nylonRollPrice: "100",
  nylonRollGrams: "1000",
  nylonLowGrams: "10",
  tapePrice: "40",
  tapeProductsPerRoll: "20",
  cardQty: "100",
  cardPrice: "50",
  stickerQty: "10",
  stickerPrice: "20",
  sakizQty: "50",
  sakizPrice: "100",
  costElectricityIncluded: "true",
  costElectricityPerHour: "2",
  costMachineWearPerHour: "3",
  costLaborPerHour: "0",
};

describe("hazirlikPaketlemeOku", () => {
  it("boş ya da bozuk JSON → varsayılan", () => {
    expect(hazirlikPaketlemeOku(null)).toEqual(VARSAYILAN_HAZIRLIK_PAKETLEME);
    expect(hazirlikPaketlemeOku("{bozuk")).toEqual(VARSAYILAN_HAZIRLIK_PAKETLEME);
  });
  it("geçersiz alan varsayılana düşer, geçerli olan korunur", () => {
    expect(hazirlikPaketlemeOku(JSON.stringify({ nylonLevel: "x", bant: true, kart: false }))).toEqual({
      ...VARSAYILAN_HAZIRLIK_PAKETLEME,
      bant: true,
      kart: false,
    });
  });
});

describe("hazirlikPaketlemeMaliyeti", () => {
  const ayar = parsePackagingSettings(AYARLAR);

  it("kutu/poşet hiçbir zaman girmez; yalnız açık bileşenler toplanır", () => {
    // kart 0.5 + sticker 2 + sakız 2
    const sonuc = hazirlikPaketlemeMaliyeti(VARSAYILAN_HAZIRLIK_PAKETLEME, ayar);
    expect(sonuc.toplam).toBeCloseTo(4.5);
    expect(sonuc.kalemler.map((k) => k.key)).toEqual(["card", "sticker", "sakiz"]);
  });

  it("naylon ve bant seçilince eklenir, kapatılan bileşen düşer", () => {
    const sonuc = hazirlikPaketlemeMaliyeti(
      { nylonLevel: "low", bant: true, kart: false, sticker: false, sakiz: false },
      ayar
    );
    // naylon 10 g × 0.1 ₺ = 1, bant 40/20 = 2
    expect(sonuc.toplam).toBeCloseTo(3);
  });
});

describe("customUretimMaliyeti", () => {
  it("katalog motoruyla aynı: filament + saatlik oranlar, fire hepsine", () => {
    const m = customUretimMaliyeti({
      filamentWeight: 100,
      costPerGram: 0.5,
      printTimeHours: 2,
      wasteRate: 0.1,
      settings: AYARLAR,
    });
    // (50 + 2×2 + 2×3) × 1.1 = 66
    expect(m.uretimMaliyeti).toBeCloseTo(66);
    expect(m.filamentMaliyeti).toBeCloseTo(50);
    expect(m.biliniyor).toBe(true);
  });

  it("filament türü seçilmemişse (gram fiyatı 0) maliyet BİLİNMİYOR", () => {
    const m = customUretimMaliyeti({
      filamentWeight: 100,
      costPerGram: 0,
      printTimeHours: 2,
      wasteRate: 0,
      settings: AYARLAR,
    });
    expect(m.uretimMaliyeti).toBeGreaterThan(0);
    expect(m.biliniyor).toBe(false);
  });
});

describe("hazirlikKarHesapla", () => {
  const girdi = {
    satisFiyati: 240,
    uretimMaliyeti: 60,
    filamentMaliyeti: 36,
    paketlemeMaliyeti: 6,
    kdvOrani: 20,
    posOrani: 3,
  };

  it("nakit kâr = fiyat − üretim − paketleme (vergi yok)", () => {
    const k = hazirlikKarHesapla(girdi);
    expect(k.toplamMaliyet).toBeCloseTo(66);
    expect(k.nakitKar).toBeCloseTo(174);
    expect(k.nakitMarj).toBeCloseTo(174 / 240);
  });

  it("kart kâr: KDV ayrılır, filament+paketleme KDV'si indirilir, POS brütten düşer, kargo yok", () => {
    const k = hazirlikKarHesapla(girdi);
    // KDV hariç gelir 200; iade (6 + 36) × 20/120 = 7; POS 240 × %3 = 7.2
    // 200 − 66 + 7 − 7.2 = 133.8
    expect(k.kdv).toBeCloseTo(40);
    expect(k.kdvIadesi).toBeCloseTo(7);
    expect(k.posKesintisi).toBeCloseTo(7.2);
    expect(k.kartKar).toBeCloseTo(133.8);
    expect(k.kartMarj).toBeCloseTo(133.8 / 200);
  });

  it("fiyat 0 → marj 0, kâr eksi maliyet", () => {
    const k = hazirlikKarHesapla({ ...girdi, satisFiyati: 0 });
    expect(k.nakitKar).toBeCloseTo(-66);
    expect(k.nakitMarj).toBe(0);
    expect(k.kartMarj).toBe(0);
  });
});

describe("hazirlikOzeti", () => {
  it("eksik adet, basılacak gram/saat ve tamamı satılırsa kâr", () => {
    const o = hazirlikOzeti([
      { gerekenAdet: 10, hazirAdet: 4, gram: 50, saat: 1.5, nakitKar: 100, kartKar: 80, maliyetBiliniyor: true },
      { gerekenAdet: 5, hazirAdet: 8, gram: 20, saat: 0.5, nakitKar: 30, kartKar: 20, maliyetBiliniyor: true },
      { gerekenAdet: 3, hazirAdet: 0, gram: null, saat: null, nakitKar: 10, kartKar: 5, maliyetBiliniyor: false },
    ]);
    expect(o.urunSayisi).toBe(3);
    expect(o.gerekenAdet).toBe(18);
    expect(o.hazirAdet).toBe(12);
    expect(o.eksikAdet).toBe(9); // 6 + 0 + 3
    expect(o.basilacakGram).toBe(300);
    expect(o.basilacakSaat).toBe(9);
    expect(o.suresiBilinmeyen).toBe(1);
    expect(o.maliyetiBilinmeyen).toBe(1);
    expect(o.nakitKarToplam).toBe(1000 + 150 + 30);
    expect(o.kartKarToplam).toBe(800 + 100 + 15);
  });
});
