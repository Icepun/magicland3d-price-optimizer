import { describe, expect, it } from "vitest";
import { collectRulePriceBreakpoints, findMinimumPriceForMargin } from "./price-target";

describe("hedef fiyat araması", () => {
  it("kuruş arasına gelen alt ve üst sınırları ilk geçerli kuruşa taşır", () => {
    expect(collectRulePriceBreakpoints([
      { minPrice: 100.004, maxPrice: 149.996 }, { minPrice: 0.07, maxPrice: 0.29 },
    ])).toEqual([100.01, 150, 0.07, 0.30]);
  });

  it("kargo eşiğinde marj aşağı sıçrasa da eşikten önceki en düşük fiyatı bulur", () => {
    const marginAt = (price: number) => {
      const cargo = price < 200 ? 50.4 : 86.4;
      return (price - 108.4 - cargo) / price;
    };
    const price = findMinimumPriceForMargin({
      marginAt,
      targetMargin: 0.2,
      breakpoints: [200],
    });

    expect(price).toBe(198.5);
    expect(marginAt(price!)).toBeCloseTo(0.2, 10);
    expect(marginAt(price! - 0.01)).toBeLessThan(0.2);
  });
});
