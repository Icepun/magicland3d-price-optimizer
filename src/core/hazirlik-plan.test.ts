import { expect, it } from "vitest";
import { setDbDateStorage } from "./sqlite-date";
import {
  baskiSuresi, gorunenIsler, hazirlikPlani, hazirlikSiraYaz, hazirlikTasi,
  tahminiBaskiSaati, uretimGunu, type HazirlikIs, type HazirlikSira,
} from "./hazirlik-plan";

const is = (ad: string, gerekenAdet = 1, hazirAdet = 0, saat: number | null = 2, gram: number | null = 10): HazirlikIs =>
  ({ id: ad, ad, gerekenAdet, hazirAdet, saat, gram });
const liste = [
  is("Bitti", 2, 10, null, null), is("Hedef yok", 0), is("Kısa"), is("Kısmi", 4, 1),
  is("Bilinmiyor", 3, 2, null), is("Uzun", 5, 0, 4, null), is("Kısa 2"),
];
const sira = (k: HazirlikSira) => hazirlikPlani(liste, k).satirlar.map(s => s.kalem.id);

it("fazla üretilen başka bir ürünün eksiğini kapatmaz, gram ve süre ayrı hesaplanır", () => {
  expect(hazirlikPlani(liste, "elle")).toMatchObject({
    hedef: 16, hazir: 5, eksik: 11, saat: 30, gram: 60, gramsiz: 1,
    sayilar: { hepsi: 7, hazir: 1, hedefsiz: 1, eksik: 5, suresiz: 1 },
  });
});
it("tamamlananlar daima en altta, öneri manuel sıralamayı bozmaz", () => {
  expect(sira("oneri")).toEqual(["Kısmi", "Kısa", "Kısa 2", "Uzun", "Bilinmiyor", "Hedef yok", "Bitti"]);
  expect(sira("kisa").slice(0, 4)).toEqual(["Kısa", "Kısa 2", "Kısmi", "Uzun"]);
  expect(sira("uzun")[0]).toBe("Uzun");
  expect(sira("adet")[1]).toBe("Kısmi");
  expect(sira("elle")).toEqual(["Kısa", "Kısmi", "Bilinmiyor", "Uzun", "Kısa 2", "Hedef yok", "Bitti"]);
});
it("Türkçe arama durumla birleşir, sadece süre bekleyen işleri bulur", () => {
  const { satirlar } = hazirlikPlani([...liste, is("Yılbaşı Çam Ağacı", 2, 0, 0)], "elle");
  expect(gorunenIsler(satirlar, "suresiz", "CAM yilBASI")[0].kalem.id).toBe("Yılbaşı Çam Ağacı");
  expect(gorunenIsler(satirlar, "hazir", "çam")).toHaveLength(0);
  expect(gorunenIsler(satirlar, "suresiz", "")).toHaveLength(2);
});
it("süzülen grupta iki yönde taşırken gizli satırları korur", () => {
  const tum = ["x", "a", "b", "y", "c"], grup = ["a", "b", "c"];
  expect(hazirlikTasi(tum, grup, "c", "a")).toEqual(["x", "c", "a", "y", "b"]);
  expect(hazirlikTasi(tum, grup, "a", "c")).toEqual(["x", "b", "c", "y", "a"]);
  expect(hazirlikTasi(tum, grup, "c", "x")).toBeNull();
  expect(hazirlikTasi(tum, grup, "c", "c")).toBeNull();
  for (const yeni of [["a", "a", "c"], ["x", "b", "c"], ["b"]]) {
    expect(() => hazirlikSiraYaz("l", grup, yeni)).toThrow();
  }
});
it("sıra yazımında yerel SQLite ve Turso kendi tarih biçimlerini korur", () => {
  const tarih = () => hazirlikSiraYaz("liste", ["a", "b"], ["b", "a"]).args[0];
  try {
    setDbDateStorage("epoch-ms");
    expect(tarih()).toEqual(expect.any(Number));
    setDbDateStorage("iso-text");
    expect(tarih()).toMatch(/\+00:00$/);
  } finally {
    setDbDateStorage(null);
  }
});
it("tek baskıyı bölmez, tüm süreler eksikse sıfır gün göstermez", () => {
  const hesap = (isler: HazirlikIs[]) => tahminiBaskiSaati(hazirlikPlani(isler, "elle").satirlar, 3);
  expect(hesap([is("Tek", 1, 0, 18)])).toBe(18);
  expect(hesap([is("Boş", 2, 1, null)])).toBeNull();
  expect(hesap([is("Hazır", 1, 1, null)])).toBe(0);
  expect(hesap([is("A", 100_000), is("B", 3, 0, null)])).toBe(66668);
  expect(baskiSuresi(1.999)).toBe("2 sa");
  expect(baskiSuresi(2.25)).toBe("2 sa 15 dk");
  expect(uretimGunu(24.00000000001, 8)).toBe(3);
  expect(uretimGunu(24.01, 8)).toBe(4);
  expect(uretimGunu(0, 8)).toBe(0);
});
it("toplu dağıtım ilk boş yazıcıya her adedi tek tek atayan hesapla aynı", () => {
  for (let n = 1; n <= 12; n++) {
    for (let t = 1; t <= 40; t++) {
      const yuk = Array<number>(n).fill(0);
      const isler = Array.from({ length: 10 }, (_, i) => is(String(i), (t * (i + 1)) % 35 + 1, 0, ((i * 79 + t) % 19 + 1) / 10));
      for (const k of isler) {
        for (let a = 0; a < k.gerekenAdet; a++) yuk[yuk.indexOf(Math.min(...yuk))] += k.saat!;
      }
      expect(tahminiBaskiSaati(hazirlikPlani(isler, "elle").satirlar, n)).toBeCloseTo(Math.max(...yuk), 7);
    }
  }
});
