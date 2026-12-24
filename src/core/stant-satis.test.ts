import { describe, expect, it } from "vitest";
import { hazirlikKarHesapla } from "./ozel-hazirlik";
import {
  stantAdi, stantGunu, stantIslemleriOku, stantIslemleriUygula, stantKalan, stantKimlik, stantOzeti, stantSatisKari,
  type StantDurumu, type StantSatisi,
} from "./stant-satis";

const satis = (over: Partial<StantSatisi> = {}): StantSatisi => ({
  id: "s1", kalemId: "k1", ad: "Kase", adet: 1, birimFiyat: 300, odeme: "nakit", satisAniMs: 0,
  uretimMaliyeti: 60, filamentMaliyeti: 24, paketlemeMaliyeti: 0, maliyetBiliniyor: true, kdvOrani: 20, posOrani: 3.49, ...over,
});

describe("stant satışı — kâr", () => {
  it("nakit ve kart kârı hazırlık ekranıyla AYNI motordan", () => {
    const k = hazirlikKarHesapla({ satisFiyati: 300, uretimMaliyeti: 60, filamentMaliyeti: 24, paketlemeMaliyeti: 0, kdvOrani: 20, posOrani: 3.49 });
    expect(stantSatisKari(satis())).toBe(240);
    expect(stantSatisKari(satis({ odeme: "kart" }))).toBeCloseTo(k.kartKar, 9);
    expect(stantSatisKari(satis({ adet: 3 }))).toBe(720);
  });

  it("BİLİNMEYEN ≠ SIFIR: maliyetsiz ürün ciroya girer, kâra ve orana girmez", () => {
    const o = stantOzeti([satis(), satis({ id: "s2", kalemId: "k2", ad: "Miğfer", birimFiyat: 1200, maliyetBiliniyor: false })]);
    expect(o).toMatchObject({ adet: 2, ciro: 1500, kar: 240, maliyetsizAdet: 1 });
    expect(o.karOrani).toBeCloseTo(240 / 300, 9);
    expect(o.urunler.find((u) => u.kalemId === "k2")?.kar).toBeNull();
    expect(stantOzeti([satis({ maliyetBiliniyor: false })])).toMatchObject({ kar: null, karOrani: null });
    expect(stantOzeti([])).toMatchObject({ adet: 0, ciro: 0, kar: null, karOrani: null });
  });

  it("özet: nakit/kart ayrı, ürünler çok satılandan aza", () => {
    const o = stantOzeti([
      satis({ id: "a", kalemId: "x", ad: "Anahtarlık", birimFiyat: 50 }), satis({ id: "b", kalemId: "x", ad: "Anahtarlık", birimFiyat: 50, odeme: "kart" }), satis({ id: "c" }),
    ]);
    expect(o).toMatchObject({ adet: 3, ciro: 400, nakitCiro: 350, kartCiro: 50 });
    expect(o.urunler.map((u) => [u.ad, u.adet, u.ciro])).toEqual([["Anahtarlık", 2, 100], ["Kase", 1, 300]]);
  });
});

describe("gönderilmemiş işlemler", () => {
  const durum: StantDurumu = { satislar: [satis({ id: "eski" })], getirilen: { k1: 5 } };
  const kalan = (d: StantDurumu) => stantKalan(d.getirilen.k1, d.satislar.filter((s) => s.kalemId === "k1").length);

  it("satış kalanı düşürür, getirilen adede dokunmaz; tekrar gelen aynı satış bir kez sayılır", () => {
    const d = stantIslemleriUygula(durum, [{ tur: "sat", satis: satis() }, { tur: "sat", satis: satis() }]);
    expect(d.getirilen.k1).toBe(5);
    expect(kalan(d)).toBe(3);
    expect(durum.satislar).toHaveLength(1);
  });

  it("geri alma ve ödeme/fiyat değişikliği sırayla uygulanır", () => {
    const d = stantIslemleriUygula(durum, [
      { tur: "sat", satis: satis() }, { tur: "duzenle", id: "s1", odeme: "kart" }, { tur: "duzenle", id: "s1", birimFiyat: 250 }, { tur: "sil", id: "eski" },
    ]);
    expect(d.satislar).toEqual([satis({ odeme: "kart", birimFiyat: 250 })]);
  });

  it("elle girilen stok KALAN adettir: satılanlar üstüne eklenir", () => {
    const d = stantIslemleriUygula(durum, [{ tur: "sat", satis: satis() }, { tur: "stok", kalemId: "k1", kalan: 10 }]);
    expect(d.getirilen.k1).toBe(12);
    expect(kalan(d)).toBe(10);
  });

  it("sayılmamış ürün satılınca kalan eksiye düşmez", () => expect(stantKalan(0, 2)).toBe(0));

  it("cihazdaki sıra bozuksa sağlam işlemler korunur", () => {
    expect(stantIslemleriOku("bozuk")).toEqual([]);
    expect(stantIslemleriOku(null)).toEqual([]);
    expect(stantIslemleriOku(JSON.stringify([{ tur: "sil", id: "x" }, { tur: "sat" }, null, { tur: "stok", kalemId: "k", kalan: 2 }])))
      .toEqual([{ tur: "sil", id: "x" }, { tur: "stok", kalemId: "k", kalan: 2 }]);
  });
});

it("gün Türkiye saatine göre", () => {
  expect(stantGunu(Date.parse("2026-12-26T21:30:00Z"))).toBe("2026-12-27");
  expect(stantGunu(Date.parse("2026-12-26T20:30:00Z"))).toBe("2026-12-26");
});

it.each([
  ["Yılbaşı Kaşıklık Kurabiye Adam Figürlü Mutfak Düzenleyici M3DKAK, one size", "Yılbaşı Kaşıklık Kurabiye Adam Figürlü Mutfak Düzenleyici"],
  ["Kedi Yüzlü Sukulent Saksısı — Kırmızı · Kırmızı", "Kedi Yüzlü Sukulent Saksısı · Kırmızı"],
  ["Uzaylı Eli Kol Tutucu — Mor-Mavi · Mor - Mavi", "Uzaylı Eli Kol Tutucu · Mor - Mavi"],
  ["4 Katlı Pasta 15 cm M3DPST15, one size · 15 cm", "4 Katlı Pasta · 15 cm"],
  ["Sauron Figürlü Kol Tutacağı — PS5 · PS5", "Sauron Figürlü Kol Tutacağı · PS5"],
  ["Star Wars Darth Vader Figür — 30 cm · 30 cm", "Star Wars Darth Vader Figür · 30 cm"],
  ["Minecraft Enderman Kulaklık Standı ML3D-0131-MINEC", "Minecraft Enderman Kulaklık Standı"],
  ["F1 1:64 Model Araba Sergileme Standı", "F1 1:64 Model Araba Sergileme Standı"],
  ["Hollow Knight Figür - Hornet", "Hollow Knight Figür - Hornet"],
])("kart adı: %s", (ham, beklenen) => expect(stantAdi(ham)).toBe(beklenen));

it("kimlikler çakışmaz", () => {
  const s = new Set(Array.from({ length: 2000 }, stantKimlik));
  expect(s.size).toBe(2000);
});
