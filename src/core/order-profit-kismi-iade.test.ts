import { describe, expect, it } from "vitest";
import { computeOrderProfit, type OrderProfitInput, type OrderProfitProduct } from "./order-profit";

/**
 * KISMİ İADE (Berke'nin kararı, 9 Ara 2026: "iade edilen ürünü düş"). İade edilen adet ciroya,
 * komisyona ve ürün maliyetine girmez; ama gidiş kargosunun kutusundaydı → kargo DEĞİŞMEZ.
 */
const SETTINGS = { vatRate: "20" };
const EKIM = new Date("2026-10-15T10:00:00Z");
const urun = (id: string, over: Partial<OrderProfitProduct> = {}): OrderProfitProduct => ({
  id, name: id, categoryName: "Dekor", desi: 2, commissionRate: null,
  productionCost: 50, packagingCost: 10, filamentCost: 0, productionCostKnown: true,
  listing: { platform: "trendyol", commissionRate: 0.2, commissionFixed: null, cargoCost: null },
  ...over,
});

function girdi(over: Partial<OrderProfitInput> = {}): OrderProfitInput {
  return {
    platform: "trendyol",
    orderTotal: 600,
    lines: [
      { unitPrice: 300, quantity: 1, product: urun("a") },
      { unitPrice: 300, quantity: 1, product: urun("b") },
    ],
    commissionRules: [],
    cargoRules: [],
    expenseRules: [],
    settings: SETTINGS,
    orderedAt: EKIM,
    ...over,
  };
}

/** İkinci ürün iade edildi: kalan 1 satır, tutar 300, barem tutarı gönderinin tutarı (600). */
const iadeli = (over: Partial<OrderProfitInput> = {}) =>
  girdi({
    orderTotal: 300,
    kargo: { baremTutari: 600 },
    lines: [
      { unitPrice: 300, quantity: 1, product: urun("a") },
      { unitPrice: 300, quantity: 0, iadeAdet: 1, product: urun("b") },
    ],
    ...over,
  });

describe("kısmi iade — sipariş kârı", () => {
  it("gidiş kargosu iadeyle ucuzlamaz: aynı desi, aynı fiyat", () => {
    const once = computeOrderProfit(girdi());
    const sonra = computeOrderProfit(iadeli());
    expect(sonra.cargoDetail).toEqual(once.cargoDetail);
    expect(sonra.cargoCost).toBeCloseTo(once.cargoCost, 6);
    expect(sonra.cargoDesi).toBe(4);
  });

  it("iade edilen ürünün komisyonu ve maliyeti düşer, satış KDV'si kalan tutardan", () => {
    const once = computeOrderProfit(girdi());
    const sonra = computeOrderProfit(iadeli());
    expect(sonra.estimatedCommission).toBeCloseTo(once.estimatedCommission / 2, 6);
    expect(sonra.productAndPackagingCost).toBeCloseTo(once.productAndPackagingCost / 2, 6);
    expect(sonra.outputVat).toBeCloseTo(50, 6);
    expect(sonra.totalQty).toBe(1);
    expect(sonra.partial).toBe(false);
    expect(sonra.orderRevenueAdjustment).toBeCloseTo(0, 6);
  });

  it("kâr farkı = iade edilen satırın kendi payı (kargo aynı kaldığı için)", () => {
    const once = computeOrderProfit(girdi());
    const sonra = computeOrderProfit(iadeli());
    // Satır payı: 300/1,2 ciro − 60 komisyon (+%20 KDV'si indirilir) − 60 ürün+paket (+paket KDV'si).
    const satirPayi = (once.profit ?? 0) - (sonra.profit ?? 0);
    const tekSatir = computeOrderProfit(girdi({ orderTotal: 300, lines: [{ unitPrice: 300, quantity: 1, product: urun("b") }] }));
    const kargosuz = (tekSatir.profit ?? 0) + tekSatir.cargoCost - tekSatir.cargoInputVat;
    expect(satirPayi).toBeCloseTo(kargosuz, 6);
  });

  it("iade edilen maliyeti bilinmeyen ürünün desisi ortalamayla tahmin edilir", () => {
    const r = computeOrderProfit(
      iadeli({
        lines: [
          { unitPrice: 300, quantity: 1, product: urun("a", { desi: 3 }) },
          { unitPrice: 300, quantity: 0, iadeAdet: 1, product: null },
        ],
      })
    );
    expect(r.cargoDesi).toBe(6);
    expect(r.desiEstimated).toBe(true);
    // Kâra girmeyen satır "eşleşmedi" sayılmaz — kalan adedi 0.
    expect(r.unmatchedLines).toBe(0);
    expect(r.partial).toBe(false);
  });

  it("kutuda iade edilen ürün varken tek ürünün ilan kargosu kullanılmaz", () => {
    const ilanKargolu = urun("a", {
      listing: { platform: "trendyol", commissionRate: 0.2, commissionFixed: null, cargoCost: 40 },
    });
    const tek = computeOrderProfit(girdi({ orderTotal: 300, lines: [{ unitPrice: 300, quantity: 1, product: ilanKargolu }] }));
    expect(tek.cargoCost).toBe(40);
    const r = computeOrderProfit(
      iadeli({
        lines: [
          { unitPrice: 300, quantity: 1, product: ilanKargolu },
          { unitPrice: 300, quantity: 0, iadeAdet: 1, product: urun("b") },
        ],
      })
    );
    expect(r.cargoCost).not.toBe(40);
    expect(r.cargoDesi).toBe(4);
  });

  it("iade adedi verilmezse hesap eskisiyle BİREBİR (eşitlik)", () => {
    const a = computeOrderProfit(girdi());
    const b = computeOrderProfit(
      girdi({
        lines: [
          { unitPrice: 300, quantity: 1, product: urun("a"), iadeAdet: null },
          { unitPrice: 300, quantity: 1, product: urun("b"), iadeAdet: 0 },
        ],
      })
    );
    expect(b).toEqual(a);
  });
});
