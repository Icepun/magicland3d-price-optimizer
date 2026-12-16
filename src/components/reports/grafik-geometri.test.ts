import { describe, expect, it } from "vitest";
import { ciroDilimleri, karEgrisi } from "./grafik-geometri";

describe("özet grafiği", () => {
  it("dolu ve geçerli en az iki ayı bekler", () => {
    expect(karEgrisi([])).toBeNull();
    expect(karEgrisi([10])).toBeNull();
    expect(karEgrisi([10, NaN])).toBeNull();
  });

  it("kâr ve zararı sıfır çizgisinin iki yanında gösterir", () => {
    const grafik = karEgrisi([-50, 0, 50])!;
    expect(grafik.cizgi).toMatch(/^M4,52 .*160,28 .*316,4$/);
    expect(grafik.alan).toMatch(/L316,28 L4,28 Z$/);
    expect(karEgrisi([0, 0])?.cizgi).toBe("M4,28 C160,28 160,28 316,28");
    expect(karEgrisi([-1, -2])?.alan).toContain("L316,4 L4,4");
  });
});

describe("platformların ciro payı", () => {
  it("sıfır ciro hayali bir dilim oluşturmaz, tek satış tüm halkayı kaplar", () => {
    expect(ciroDilimleri([{ ciro: 0 }])).toEqual([]);
    expect(ciroDilimleri([{ ciro: 0 }, { ciro: 12 }])).toEqual([
      { satir: { ciro: 12 }, baslangic: 0, pay: 360 },
    ]);
  });

  it("boşluklar dahil daireyi tamamlar, küçük payın oranını korur", () => {
    const d = ciroDilimleri([{ ciro: 999 }, { ciro: 1 }]);
    expect(d[0].pay / d[1].pay).toBeCloseTo(999);
    expect(d[1].baslangic).toBeCloseTo(d[0].pay + 2.5);
    expect(d[1].baslangic + d[1].pay + 2.5).toBeCloseTo(360);
  });
});
