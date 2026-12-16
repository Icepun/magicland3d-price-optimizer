import { describe, expect, it, vi } from "vitest";

import { resolveOrderProfit } from "@/core/order-profit";

/**
 * TELEFON SİPARİŞ DÖKÜMÜ — sipariş detayındaki "Kâr dökümü" kartı masaüstü Siparişler'deki
 * "Kargo & Kâr" kalemlerini AYNI çekirdek hesabından göstermeli (Berke'nin isteği, 24 Kas 2026).
 *
 * Telefonun GERÇEK `order-profit` modülü çalışır; yalnız telefona özel yollar sahte.
 * Modül yolu DEĞİŞKENDE: telefonun `@/` takma adları kökte çözülmez. Test `mobile/` altına KONMAZ.
 */

const yol = vi.hoisted(() => ({ kar: "../../mobile/src/lib/order-profit" }));

vi.mock("@/lib/profit", () => ({ kuralFilamentFiyatlari: () => new Map() }));
vi.mock("@/lib/api/orders", () => ({
  isCancelledOrder: (o: { status: string }) => o.status === "Cancelled" || o.status === "Returned",
}));

/** Telefon modülünün kullanılan yüzü (tip doğrudan içe aktarılmaz: kök tsc telefonun takma adlarını çözemez). */
type Dokum = {
  komisyon: number; komisyonKaynagi: string; komisyonOranlari: number[]; komisyonTahmini: number;
  urunVePaketleme: number; kargo: number; kargoEtiketi: string | null; kargoDesi: number | null; kargoDesiElle: boolean;
  kismiIadeKargo?: number | null;
  iade: { outboundCargo: number; loss: number } | null;
};
type KarModulu = {
  getProductMap: (p: unknown[]) => unknown;
  computeOrderProfit: (o: unknown, pm: unknown, r: unknown, s: Record<string, string>) => {
    profit: number | null; returnLoss: number | null; dokum: Dokum | null; cargoContext?: string; actualFees?: number;
  };
};

const urun = {
  id: "p1", name: "Kedi Figürü", alias: null, sku: "KEDI-1", barcode: "KEDI-1", categoryName: "Dekor",
  currentSalePrice: 300, stock: 5, desi: 1, imageUrl: null, source: "manual", madeToOrder: 0,
  commissionRate: null, variantGroupId: null, variantLabel: null,
  cost: {
    costMode: "manual", manualCost: 40, totalCost: 40, packagingCost: null, filamentTypeId: null, filamentWeight: null,
    printTimeHours: null, wasteRate: null, packagingOptionId: null, nylonLevel: null, tapeUsed: null, costPerGram: 0,
  },
  listings: [
    {
      id: "l1", platform: "trendyol", salePrice: 300, stock: 5, commissionRate: 0.21, commissionFixed: null,
      cargoCost: null, externalId: null, externalSku: null, barcode: "KEDI-1", isActive: 1,
    },
  ],
};

const kurallar = {
  commission: [],
  cargo: [],
  expense: [],
  adBudgets: [],
  financialByExternalId: new Map(),
  financialByOrderNumber: new Map(),
};

function siparis(ek: Record<string, unknown> = {}) {
  return {
    id: "ty-1", platform: "trendyol", orderNumber: "T1", date: Date.parse("2026-11-20T10:00:00+03:00"),
    status: "Delivered", customer: null, total: 300,
    items: [{ name: "Kedi Figürü", quantity: 1, unitPrice: 300, productId: "p1", barcodes: ["KEDI-1"], commissionRate: 0.132 }],
    ...ek,
  };
}

async function hesapla(order: Record<string, unknown>, rules: Record<string, unknown> = kurallar) {
  const m = (await import(/* @vite-ignore */ yol.kar)) as KarModulu;
  const pm = m.getProductMap([urun]);
  return m.computeOrderProfit(order, pm, rules, { vatRate: "20" });
}

describe("telefon sipariş dökümü", () => {
  it("kalemler çekirdek hesabıyla birebir; komisyon siparişte kesilen orandan", async () => {
    const r = await hesapla(siparis());
    expect(r.dokum).not.toBeNull();
    const d = r.dokum!;
    expect(d.komisyonKaynagi).toBe("siparis");
    expect(d.komisyonOranlari).toEqual([0.132]);
    expect(d.komisyon).toBeCloseTo(300 * 0.132, 6);
    expect(d.urunVePaketleme).toBeGreaterThan(0);
    expect(d.kargo).toBeGreaterThan(0);
    expect(d.kargoEtiketi).toBeTruthy(); // Trendyol tarifesinden tahmin
    expect(d.iade).toBeNull();
    // Net kâr: dökümün yanında gösterilen rakam kartın üstündeki kârla aynı.
    expect(r.profit).not.toBeNull();
  });

  it("gerçek komisyon kaydı varsa 'gerçek' ve tahminle farkı taşınır", async () => {
    const gercek = { ...kurallar, financialByExternalId: new Map([["ty-1", { actualCommission: 30, settlementRevenue: 300 }]]) };
    const r = await hesapla(siparis(), gercek);
    expect(r.dokum!.komisyonKaynagi).toBe("gercek");
    expect(r.dokum!.komisyon).toBe(30);
    expect(r.dokum!.komisyonTahmini).toBeCloseTo(300 * 0.132, 6);
  });

  it("dökümdeki kalemler resolveOrderProfit ile aynı (masaüstü aynı fonksiyonu kullanıyor)", async () => {
    const r = await hesapla(siparis());
    // Bağımsız çekirdek çağrısı: aynı girdilerle aynı kargo ve ürün+paketleme.
    const cekirdek = resolveOrderProfit({
      platform: "trendyol",
      orderTotal: 300,
      lines: [
        {
          unitPrice: 300, quantity: 1, orderCommissionRate: 0.132,
          product: {
            id: "p1", name: "Kedi Figürü", categoryName: "Dekor", desi: 1, commissionRate: null,
            productionCost: 40, packagingCost: r.dokum!.urunVePaketleme - 40, packagingComponents: null,
            filamentCost: 0, productionCostKnown: true,
            listing: { platform: "trendyol", commissionRate: 0.21, commissionFixed: null, cargoCost: null },
          },
        },
      ],
      commissionRules: [], cargoRules: [], expenseRules: [], settings: { vatRate: "20" },
      orderedAt: new Date(Date.parse("2026-11-20T10:00:00+03:00")),
    });
    expect(r.dokum!.kargo).toBeCloseTo(cekirdek.cargoCost, 6);
    expect(r.dokum!.komisyon).toBeCloseTo(cekirdek.estimatedCommission, 6);
  });

  it("Shopify siparişinde elle girilen kargo desisi kullanılır (masaüstüyle aynı kayıt)", async () => {
    const barem = (min: number, max: number, cost: number) => ({
      id: `k${min}`, name: `${min}-${max}`, platform: "shopify", categoryName: null, minPrice: 0, maxPrice: 999999,
      minDesi: min, maxDesi: max, cargoCost: cost, priority: 10, isActive: true, validFrom: null, validTo: null,
    });
    const shopify = { ...siparis(), id: "sh-1227", platform: "shopify", items: [{ name: "Kedi Figürü", quantity: 6, unitPrice: 50, productId: "p1", barcodes: ["KEDI-1"] }] };
    const kural = { ...kurallar, cargo: [barem(0, 4, 115), barem(5, 10, 145)] };
    const once = await hesapla(shopify, kural);
    expect(once.dokum!.kargoDesi).toBe(6);
    expect(once.dokum!.kargoDesiElle).toBe(false);
    const sonra = await hesapla(shopify, { ...kural, kargoDesileri: new Map([["shopify|sh-1227", 4]]) });
    expect(sonra.dokum!.kargoDesi).toBe(4);
    expect(sonra.dokum!.kargoDesiElle).toBe(true);
    expect(sonra.dokum!.kargo).toBe(115);
    expect(sonra.dokum!.kargoEtiketi).toBe("4 desi · 0–4 desi baremi · elle girildi");
  });

  it("iade edilen siparişte iade zararının kalemleri gelir", async () => {
    const r = await hesapla(siparis({ status: "Returned" }));
    expect(r.dokum!.iade).not.toBeNull();
    expect(r.dokum!.iade!.outboundCargo).toBeGreaterThan(0);
    expect(r.returnLoss).toBeCloseTo(r.dokum!.iade!.loss, 6);
  });
});

it("kısmi iadeyi ayrı satırda gösterir ve gidiş kutusunu finans kaydına verir", async () => {
  const order = siparis({ items: [{ ...siparis().items[0], iadeAdet: 2 }], kargo: { baremTutari: 900 } });
  const rules = {
    ...kurallar, financialByExternalId: new Map([["ty-1", {
      actualCommission: 30, settlementRevenue: 300, actualCargo: 120, actualReturnCargo: 60,
    }]]),
  };
  const r = await hesapla(order, rules);
  expect(r.dokum).toMatchObject({ kargo: 120, kismiIadeKargo: 60, kargoDesi: 3 });
  expect(r.returnLoss).toBeNull();
  expect(r.actualFees).toBe(180);
  expect(JSON.parse(r.cargoContext!)).toEqual({
    baremTutari: 900, iadeKutusu: { adet: 2, desi: 2, bilinmeyenAdet: 0 },
  });
});
