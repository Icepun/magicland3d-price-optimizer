import { describe, expect, it } from "vitest";
import { kdvIadesiKalemleri, resolveOrderProfit, type OrderProfitInput, type OrderProfitProduct, type ResolvedOrderProfit } from "./order-profit";
import type { ExpenseRuleInput } from "./types";

/**
 * SİPARİŞ DÖKÜMÜ TOPLAMI — Siparişler ekranı (masaüstü + telefon) kâr dökümünde satış KDV'sini ve
 * indirilecek KDV'yi de satır olarak gösterir (Berke, 10 Ara 2026: "kdv falan düşmüyor çünkü").
 * Satırlar toplanınca net kârı vermeli:
 *   kâr = ciro − komisyon − ürün − paketleme − kargo − hizmet − tahsilat − uluslararası − gider kuralı
 *         − ceza − reklam − satış KDV'si + indirilecek KDV
 * Bu test kimliği tam (kısmi olmayan) siparişlerde kilitler; ekran yalnız o durumda KDV satırı basar.
 */
function dokumToplami(ciro: number, r: ResolvedOrderProfit): number {
  const komisyon = r.actualCommission ?? r.estimatedCommission;
  return (
    ciro - komisyon - r.productCost - r.packagingCost - r.cargoCost - r.fixedExpense - r.paymentFee -
    r.internationalFee - r.variableExpense - r.penalty - r.adCost - r.outputVat + r.inputVatCredit
  );
}

function ortakKontroller(r: ResolvedOrderProfit): void {
  expect(r.productCost + r.packagingCost).toBeCloseTo(r.productAndPackagingCost, 6);
  const kalemler = kdvIadesiKalemleri(r);
  expect(kalemler.reduce((t, k) => t + k.tutar, 0)).toBeCloseTo(r.inputVatCredit, 1);
  for (const k of kalemler) expect(k.tutar).toBeGreaterThan(0);
}

const urun = (over: Partial<OrderProfitProduct> = {}): OrderProfitProduct => ({
  id: "u", name: "u", categoryName: "Dekor", desi: 2, commissionRate: null,
  productionCost: 60, packagingCost: 12, filamentCost: 40, productionCostKnown: true,
  listing: null,
  ...over,
});
const PHB: ExpenseRuleInput[] = [
  { id: "e", name: "Platform Hizmet Bedeli", platform: "trendyol", type: "fixed", value: 13.19,
    categoryName: null, minPrice: 0, maxPrice: 999999, priority: 10, isActive: true },
];
const KASIM = new Date("2026-11-26T10:00:00Z");
const girdi = (over: Partial<OrderProfitInput>): OrderProfitInput => ({
  platform: "trendyol", orderTotal: 569.99,
  lines: [{ unitPrice: 569.99, quantity: 1, product: urun(), orderCommissionRate: 0.21 }],
  commissionRules: [], cargoRules: [], expenseRules: PHB, settings: { vatRate: "20" }, orderedAt: KASIM,
  ...over,
});

describe("sipariş dökümü — satırların toplamı net kâr (KDV satırları dahil)", () => {
  it("Trendyol: komisyon, kargo tarifesi, hizmet bedeli, stopaj (bilgi)", () => {
    const g = girdi({ lines: [{ unitPrice: 569.99, quantity: 1, product: urun(), orderCommissionRate: 0.21, stoppage: 4.75 }] });
    const r = resolveOrderProfit(g);
    expect(r.profitPartial).toBe(false);
    expect(r.outputVat).toBeCloseTo(95, 2);
    expect(dokumToplami(g.orderTotal, r)).toBeCloseTo(r.profit!, 6);
    ortakKontroller(r);
  });

  it("Hepsiburada: %10 KDV'li ürün + tahsilat bedeli + reklam payı", () => {
    const g = girdi({
      platform: "hepsiburada", orderTotal: 999.98, expenseRules: [], adRate: 0.08,
      lines: [{ unitPrice: 499.99, quantity: 2, product: urun(), orderCommissionRate: 0.144, saleVatRate: 10, paymentFee: 8.73 }],
    });
    const r = resolveOrderProfit(g);
    expect(dokumToplami(g.orderTotal, r)).toBeCloseTo(r.profit!, 6);
    ortakKontroller(r);
  });

  it("Shopify: kargo geliri ciroda (satırların üstü) — toplam yine tutar", () => {
    const g = girdi({
      platform: "shopify", orderTotal: 349.9 + 60, expenseRules: [], settings: { vatRate: "20", shopifyCommissionRate: "3.2" },
      lines: [{ unitPrice: 349.9, quantity: 1, product: urun() }],
    });
    const r = resolveOrderProfit(g);
    expect(r.orderRevenueAdjustment).toBeCloseTo(60, 6);
    expect(dokumToplami(g.orderTotal, r)).toBeCloseTo(r.profit!, 6);
    ortakKontroller(r);
  });

  it("mikro ihracat: satış KDV'si 0, girdilerin KDV'si yine indirilir", () => {
    const g = girdi({ saleVatExempt: true });
    const r = resolveOrderProfit(g);
    expect(r.outputVat).toBe(0);
    expect(r.inputVatCredit).toBeGreaterThan(0);
    expect(dokumToplami(g.orderTotal, r)).toBeCloseTo(r.profit!, 6);
    ortakKontroller(r);
  });

  it("n11: %0 komisyon + pazarlama ve hizmet bedeli + DHL", () => {
    const g = girdi({
      platform: "n11", orderTotal: 349.99, expenseRules: [],
      lines: [{ unitPrice: 349.99, quantity: 1, product: urun({ desi: 1 }), orderCommissionRate: 0, paymentFee: 7 }],
      kargo: { firma: "DHL e-Commerce", odeyen: "sartli", baremTutari: 349.99 },
    });
    const r = resolveOrderProfit(g);
    expect(dokumToplami(g.orderTotal, r)).toBeCloseTo(r.profit!, 6);
    ortakKontroller(r);
  });

  it("gerçek komisyonla düzeltilen sipariş: komisyon satırı gerçek tutar, toplam tutar", () => {
    const g = girdi({});
    const r = resolveOrderProfit(g, { financial: { actualCommission: 110, settlementRevenue: 569.99 } });
    expect(r.profitSource).toBe("platform");
    expect(dokumToplami(g.orderTotal, r)).toBeCloseTo(r.profit!, 6);
    ortakKontroller(r);
  });

  it("yüzdesel gider kuralı ayrı satır (dökümde görünür) ve toplam tutar", () => {
    const g = girdi({
      expenseRules: [
        ...PHB,
        { id: "y", name: "Ambalaj payı", platform: "trendyol", type: "percentage", value: 0.02,
          categoryName: null, minPrice: 0, maxPrice: 999999, priority: 5, isActive: true },
      ],
    });
    const r = resolveOrderProfit(g);
    expect(r.variableExpense).toBeCloseTo(569.99 * 0.02, 6);
    expect(dokumToplami(g.orderTotal, r)).toBeCloseTo(r.profit!, 6);
    ortakKontroller(r);
  });

  it("KDV iadesi kalemleri: komisyon, kargo, bedeller ve ürün/paketleme payı", () => {
    const g = girdi({});
    const r = resolveOrderProfit(g);
    const k = Object.fromEntries(kdvIadesiKalemleri(r).map((x) => [x.anahtar, x.tutar]));
    expect(k.komisyon).toBeCloseTo((569.99 * 0.21) / 6, 1);
    expect(k.kargo).toBeCloseTo(r.cargoCost / 6, 1);
    expect(k.bedeller).toBeCloseTo(13.19 / 6, 2);
    // Filament (40) + paketleme (12) içindeki KDV
    expect(k.urun).toBeCloseTo((40 + 12) / 6, 1);
  });

  it("paylaşılan paketleme (kutu sipariş başına bir kez) ürün+paketleme satırında", () => {
    const g = girdi({
      lines: [{
        unitPrice: 284.99, quantity: 2, orderCommissionRate: 0.21,
        product: urun({ packagingComponents: [
          { key: "kutu", label: "Kutu", scope: "per_shipment", cost: 9 },
          { key: "poset", label: "Poşet", scope: "per_unit", cost: 1.5 },
        ] as never }),
      }],
    });
    const r = resolveOrderProfit(g);
    expect(dokumToplami(g.orderTotal, r)).toBeCloseTo(r.profit!, 6);
    ortakKontroller(r);
  });
});
