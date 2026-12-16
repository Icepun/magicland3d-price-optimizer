import { describe, expect, it } from "vitest";
import { byAverageMargin, searchCatalog } from "./catalog-search";

const car = {
  id: "1", name: "Işıklı Araç", alias: "Kırmızı", categoryName: "Ölçekli",
  barcode: "869123", sku: "F-20", variantGroup: { name: "Şehir İçi" },
};
const products = [car, { id: "2", name: "Far" }];

describe("ürün listesi arama ve sıralaması", () => {
  it("farklı alanlardaki sözcükleri herhangi bir sırada, Türkçe harflerle arar", () => {
    expect(searchCatalog(products, "  icı F-20   6912 kirmizi SEHİR arac ISIKLI olcekli ")).toEqual([car]);
    expect(searchCatalog(products, "kırmızı far")).toEqual([]);
    expect(searchCatalog(products, "  ")).toBe(products);
  });

  it("aynı kimlikli ürün değiştirilince önceki adı kullanmaz", () => {
    expect(searchCatalog(products, "isikli")).toEqual([car]);
    const changed = { ...car, name: "Küçük Araba" };
    expect(searchCatalog([changed], "isikli")).toEqual([]);
    expect(searchCatalog([changed], "kucuk")).toEqual([changed]);
  });

  it("bilinmeyen marjları ortalamadan çıkarır, eksi marjın da arkasına alır ve girdiyi korur", () => {
    const row = (id: string, ...values: (number | null)[]) =>
      ({ id, platforms: values.map(profitMargin => ({ profitMargin })) });
    const rows = [row("a"), row("b", 0, 10), row("c", -1), row("d", 6, null), row("e", null), row("f", 5)];
    expect(byAverageMargin(rows).map(p => p.id)).toEqual(["d", "b", "f", "c", "a", "e"]);
    expect(rows.map(p => p.id)).toEqual(["a", "b", "c", "d", "e", "f"]);
  });
});
