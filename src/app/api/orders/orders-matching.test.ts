/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Siparişler ucu — ÜRÜN EŞLEŞTİRME + kalem geçmişi testleri.
 *
 * Amaç: bir sipariş satırı ya DOĞRU ürüne bağlansın ya da hiç bağlanmasın. Eskiden karşılaştırma
 * ham metindi (sondaki boşluk/harf düzeni eşleşmeyi sessizce bozuyordu) ve aynı anahtar iki üründe
 * varsa ilk gelen kazanıyordu → satır yanlış ürünün maliyetiyle hesaplanıyordu.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  state: {
    products: [] as any[],
    settings: [] as { key: string; value: string }[],
    manualOrders: [] as any[],
    trendyolOrders: [] as any[],
    trendyolCall: 0,
    persistedOrders: [] as any[],
    persistedItems: null as Map<string, any[]> | null,
    /** Siparişe özel maliyet kayıtları (OrderLineCost). */
    lineCosts: [] as any[],
    /** Elle ürün bağları (OrderLineLink). */
    lineLinks: [] as any[],
  },
}));

vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: vi.fn(async () => {}) }));
vi.mock("@/lib/route-cache", () => ({
  swr: (_key: string, _ms: number, fn: () => any) => fn(),
}));
vi.mock("@/lib/orders-cache", () => ({
  getOrdersCache: () => null,
  watchOrdersSource: () => () => true,
  isOrdersRefreshing: () => false,
  setOrdersRefreshing: () => {},
  computeOrdersShared: (compute: () => Promise<any>) => compute(),
  // Ham çekim yeniden kullanımı bu testlerin konusu değil: her çağrı canlı çeker.
  hamCekimAl: () => null,
  hamCekimYaz: () => {},
  HAM_YENIDEN_KULLANIM_MS: 0,
}));
vi.mock("@/lib/push-notify", () => ({ pushToAllDevices: vi.fn(async () => {}) }));
vi.mock("@/lib/order-finance-snapshots", () => ({
  lastOrderFinanceSnapshotWrite: () => null,
  orderFinanceSnapshotWriteInFlight: () => false,
  // Yazım artık "ateşle ve unut" (yanıt yolunda değil) → senkron çağrı, Promise döndürmez.
  scheduleOrderFinanceSnapshots: vi.fn((orders: any[], items?: Map<string, any[]>) => {
    h.state.persistedOrders = orders;
    h.state.persistedItems = items ?? null;
  }),
}));
vi.mock("@/lib/manual-orders", () => ({
  parseManualOrderItems: () => ({
    items: [{ name: "Elde Satış", quantity: 1, imageUrl: null, productId: null }],
  }),
  parseManualOrderBreakdown: () => ({
    breakdown: { commissionCost: 0, missingCostItems: 0 },
  }),
}));
vi.mock("@/lib/prisma", () => {
  const empty = () => ({ findMany: vi.fn(async () => [] as any[]) });
  return {
    prisma: {
      product: { findMany: vi.fn(async () => h.state.products) },
      $queryRaw: vi.fn(async (sql: TemplateStringsArray) =>
        sql[0].includes("ilanKodlari") ? h.state.products.map(p => ({
          ...p,
          ilanKodlari: JSON.stringify(p.listings.map((l: Record<string, string>) =>
            [l.externalId, l.externalSku, l.barcode])),
        })) : []),
      commissionRule: empty(),
      cargoRule: empty(),
      expenseRule: empty(),
      appSetting: { findMany: vi.fn(async () => h.state.settings) },
      platformOrderFinancial: empty(),
      notification: empty(),
      filamentType: empty(),
      orderLineCost: { findMany: vi.fn(async () => h.state.lineCosts) },
      orderLineLink: { findMany: vi.fn(async () => h.state.lineLinks) },
      orderFinanceSnapshot: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      $executeRawUnsafe: vi.fn(async () => 0),
      $queryRawUnsafe: vi.fn(async () => []),
    },
    remotePrisma: {
      manualOrder: { findMany: vi.fn(async () => h.state.manualOrders) },
      $queryRawUnsafe: vi.fn(async () => []),
    },
  };
});
vi.mock("@/services/shopify-settings", () => ({ getShopifyCredentials: vi.fn(async () => ({})) }));
vi.mock("@/services/shopify-client", () => ({
  ShopifyAdminTokenMissingError: class ShopifyAdminTokenMissingError extends Error {},
  ShopifyClient: class {
    async listOrders() {
      return [];
    }
  },
}));
vi.mock("@/services/n11-settings", () => ({ n11KimligiVarsa: async () => null }));
vi.mock("@/services/trendyol-settings", () => ({ getTrendyolCredentials: vi.fn(async () => ({})) }));
vi.mock("@/services/trendyol-client", () => ({
  TrendyolClient: class {
    async listClaims() {
      return { content: [], totalPages: 1 };
    }
    async listOrders() {
      return { content: h.state.trendyolCall++ === 0 ? h.state.trendyolOrders : [] };
    }
  },
}));
vi.mock("@/services/hepsiburada-settings", () => ({
  getHepsiburadaCredentials: vi.fn(async () => ({})),
}));
vi.mock("@/services/hepsiburada-client", () => ({
  HepsiburadaClient: class {
    async listOrders() {
      return { items: [] };
    }
    async listPackages() {
      return { items: [] };
    }
    async getOrderDetail() {
      throw new Error("yok");
    }
  },
}));

const { GET } = await import("./route");
const { satirBagiAnahtari } = await import("@/core/order-line-link");

function product(over: Record<string, any>): any {
  return {
    id: "p",
    name: "Ürün",
    barcode: "",
    sku: "",
    imageUrl: null,
    categoryName: "Genel",
    desi: 1,
    commissionRate: null,
    madeToOrder: false,
    stock: 5,
    cost: null,
    listings: [],
    ...over,
  };
}

/** Tek kalemli Trendyol siparişi (eşleştirme anahtarı satırdan gelir). */
function trendyolOrder(line: Record<string, any>): any {
  return {
    id: 1,
    orderNumber: "TY-1",
    status: "Delivered",
    orderDate: Date.now(),
    totalPrice: 200,
    lines: [{ productName: "Sipariş Kalemi", quantity: 2, price: 100, ...line }],
  };
}

async function fetchOrders(): Promise<any> {
  const res = await GET(
    new Request("http://localhost/api/orders?fresh=1") as NextRequest
  );
  return res.json();
}

beforeEach(() => {
  h.state.products = [];
  h.state.settings = [];
  h.state.manualOrders = [];
  h.state.trendyolOrders = [];
  h.state.trendyolCall = 0;
  h.state.persistedOrders = [];
  h.state.persistedItems = null;
  h.state.lineCosts = [];
  h.state.lineLinks = [];
});

describe("sipariş satırı ↔ ürün eşleştirmesi", () => {
  it("sondaki boşluk ve harf düzeni farkı eşleşmeyi bozmaz", async () => {
    h.state.products = [product({ id: "p-trim", barcode: "abc-1 " })];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "ABC-1" })];

    const body = await fetchOrders();

    expect(body.orders[0].items[0].productId).toBe("p-trim");
  });

  it("Türkçe I farkı olan barkodu aynı ürün sayar", async () => {
    h.state.products = [product({ id: "p-turkce", barcode: "ışık-01" })];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "IŞIK-01" })];

    const body = await fetchOrders();

    expect(body.orders[0].items[0].productId).toBe("p-turkce");
  });

  it("aynı barkod iki üründeyse satır HİÇBİRİNE bağlanmaz", async () => {
    h.state.products = [
      product({ id: "p-bir", barcode: "DUP-1" }),
      product({ id: "p-iki", barcode: "dup-1" }),
    ];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "DUP-1" })];

    const body = await fetchOrders();

    expect(body.orders[0].items[0].productId).toBeNull();
    expect(body.orders[0].items[0].costMissing).toBe(true);
  });

  it("barkod eşleşmesi stok kodu eşleşmesine göre önceliklidir", async () => {
    h.state.products = [
      product({ id: "p-barkod", barcode: "K1" }),
      product({ id: "p-stokkodu", barcode: "B2", sku: "K1" }),
    ];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "K1" })];

    const body = await fetchOrders();

    expect(body.orders[0].items[0].productId).toBe("p-barkod");
  });

  it("ilan barkodu ürün barkodundan farklı olsa da eşleşir", async () => {
    h.state.products = [
      product({
        id: "p-ilan",
        barcode: "SHOPIFY-BARKOD",
        listings: [{ platform: "trendyol", barcode: "TY-BARKOD", externalId: null, externalSku: null, commissionRate: null, commissionFixed: null, cargoCost: null }],
      }),
    ];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "ty-barkod" })];

    const body = await fetchOrders();

    expect(body.orders[0].items[0].productId).toBe("p-ilan");
  });
});

describe("siparişe özel maliyet", () => {
  const tutarMaliyeti = (tutar: number) =>
    JSON.stringify({ mod: "tutar", tutar, ekFilamentler: [], packagingOptionId: null, nylonLevel: null, tapeUsed: null });

  it("kodsuz satırın elle girilen maliyeti ve kârı başka siparişin barkoduna bağlı kalmaz", async () => {
    const first = trendyolOrder({ productName: "Kodsuz set", commission: 21 });
    h.state.trendyolOrders = [first];
    h.state.settings = [
      { key: "vatRate", value: "10" },
      { key: "cardPrice", value: "80" },
      { key: "cardQty", value: "10" },
    ];
    const [raw] = (await fetchOrders()).orders;
    h.state.lineCosts = [{
      platform: "trendyol", externalOrderId: raw.id,
      lineKey: raw.items[0].satirAnahtari, lineName: "Kodsuz set",
      costJson: tutarMaliyeti(30), desi: 1,
    }];
    h.state.trendyolCall = 0;
    const [alone] = (await fetchOrders()).orders;
    h.state.trendyolCall = 0;
    h.state.trendyolOrders = [first, { ...trendyolOrder({ barcode: "DIGER" }), id: 2, orderNumber: "TY-2" }];
    const together = (await fetchOrders()).orders.find((o: any) => o.id === raw.id);
    expect(alone.items[0].ozelMaliyet).toBe(true);
    expect(alone.profit).not.toBeNull();
    expect(alone.profit).toBe(together.profit);
    h.state.trendyolCall = 0;
    h.state.trendyolOrders = [first];
    h.state.settings = [];
    const [defaults] = (await fetchOrders()).orders;
    expect(alone.profit).not.toBe(defaults.profit);
  });

  it("eşleşmeyen satır: özel maliyet uygulanır, kâr eksik kalmaz", async () => {
    h.state.trendyolOrders = [trendyolOrder({ commission: 21, barcode: "ESKI-1" })];
    const once = await fetchOrders();
    const satir = once.orders[0].items[0];
    expect(satir.costMissing).toBe(true);
    expect(satir.satirAnahtari).toBeTruthy();
    expect(once.orders[0].profit).toBeNull();

    h.state.trendyolCall = 0;
    h.state.lineCosts = [
      {
        platform: "trendyol",
        externalOrderId: once.orders[0].id,
        lineKey: satir.satirAnahtari,
        lineName: satir.name,
        costJson: tutarMaliyeti(30),
        desi: 1,
      },
    ];
    const sonra = await fetchOrders();
    expect(sonra.orders[0].items[0]).toMatchObject({ costMissing: false, ozelMaliyet: true });
    expect(sonra.orders[0].profit).not.toBeNull();
    expect(sonra.orders[0].profitPartial).toBe(false);
  });

  it("başka siparişin kaydı bu siparişe UYGULANMAZ (yalnız o sipariş)", async () => {
    h.state.trendyolOrders = [trendyolOrder({ barcode: "ESKI-1" })];
    const once = await fetchOrders();
    const satir = once.orders[0].items[0];
    h.state.trendyolCall = 0;
    h.state.lineCosts = [
      {
        platform: "trendyol",
        externalOrderId: "ty-baska",
        lineKey: satir.satirAnahtari,
        lineName: satir.name,
        costJson: tutarMaliyeti(30),
        desi: 1,
      },
    ];
    const sonra = await fetchOrders();
    expect(sonra.orders[0].items[0].costMissing).toBe(true);
    expect(sonra.orders[0].items[0].ozelMaliyet).toBe(false);
  });

  it("maliyeti girilmemiş katalog ürünü: kayıt ürünün kimliğiyle eşleşir", async () => {
    h.state.products = [product({ id: "p-maliyetsiz", barcode: "MY-1" })];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "MY-1" })];
    const once = await fetchOrders();
    expect(once.orders[0].items[0].satirAnahtari).toBe("p:p-maliyetsiz");

    h.state.trendyolCall = 0;
    h.state.lineCosts = [
      {
        platform: "trendyol",
        externalOrderId: once.orders[0].id,
        lineKey: "p:p-maliyetsiz",
        lineName: "Ürün",
        costJson: tutarMaliyeti(25),
        desi: null,
      },
    ];
    const sonra = await fetchOrders();
    expect(sonra.orders[0].items[0]).toMatchObject({ costMissing: false, ozelMaliyet: true });
  });
});

describe("elle ürün bağı", () => {
  const maliyetli = (over: Record<string, any>) =>
    product({
      cost: {
        costMode: "manual",
        manualCost: 40,
        totalCost: 40,
        packagingCost: null,
        filamentWeight: null,
        ekFilamentlerJson: null,
        printTimeHours: null,
        wasteRate: null,
        packagingOptionId: null,
        nylonLevel: null,
        tapeUsed: null,
        filamentType: null,
      },
      ...over,
    });
  const ESKI_AD = "Cars - Piston Kupası";
  const bag = (platform: string, productId: string) => ({
    platform,
    lineKey: satirBagiAnahtari(ESKI_AD),
    productId,
  });

  it("eşleşmeyen satır adıyla bağlıysa ürüne eşlenir ve o ürünün maliyetiyle hesaplanır", async () => {
    h.state.products = [maliyetli({ id: "p-20", name: "Piston Kupası — 20 cm", barcode: "YENI-1" })];
    h.state.trendyolOrders = [trendyolOrder({ commission: 21, barcode: "ESKI-1", productName: ESKI_AD })];
    const once = await fetchOrders();
    expect(once.orders[0].items[0]).toMatchObject({ productId: null, costMissing: true });
    expect(once.orders[0].profit).toBeNull();

    h.state.trendyolCall = 0;
    h.state.lineLinks = [bag("trendyol", "p-20")];
    const sonra = await fetchOrders();
    expect(sonra.orders[0].items[0]).toMatchObject({
      productId: "p-20",
      elleBagli: true,
      costMissing: false,
    });
    expect(sonra.orders[0].profit).not.toBeNull();
    // Kalem geçmişi ürüne bağlanır ama HAM ad kalır: bağ kaldırılınca aynı satırlar bulunabilsin.
    expect(h.state.persistedItems?.get("ty-1")?.[0]).toMatchObject({
      productId: "p-20",
      productName: ESKI_AD,
    });
  });

  it("başka platformdaki aynı ada bağ uygulanmaz", async () => {
    h.state.products = [maliyetli({ id: "p-20", name: "Piston Kupası — 20 cm" })];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "ESKI-1", productName: ESKI_AD })];
    h.state.lineLinks = [bag("shopify", "p-20")];
    const r = await fetchOrders();
    expect(r.orders[0].items[0]).toMatchObject({ productId: null, elleBagli: false, costMissing: true });
  });

  it("kendi anahtarıyla eşleşen satırda bağa BAKILMAZ", async () => {
    h.state.products = [
      maliyetli({ id: "p-dogru", name: "Doğru Ürün", barcode: "DG-1" }),
      maliyetli({ id: "p-20", name: "Piston Kupası — 20 cm" }),
    ];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "DG-1", productName: ESKI_AD })];
    h.state.lineLinks = [bag("trendyol", "p-20")];
    const r = await fetchOrders();
    expect(r.orders[0].items[0]).toMatchObject({ productId: "p-dogru", elleBagli: false });
  });

  it("bağdan önce girilen siparişe özel maliyet bağdan sonra da geçerli", async () => {
    h.state.products = [maliyetli({ id: "p-20", name: "Piston Kupası — 20 cm" })];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "ESKI-1", productName: ESKI_AD })];
    const once = await fetchOrders();
    const anahtar = once.orders[0].items[0].satirAnahtari;
    expect(anahtar).toBe(satirBagiAnahtari(ESKI_AD));

    h.state.trendyolCall = 0;
    h.state.lineLinks = [bag("trendyol", "p-20")];
    h.state.lineCosts = [
      {
        platform: "trendyol",
        externalOrderId: once.orders[0].id,
        lineKey: anahtar,
        lineName: ESKI_AD,
        costJson: JSON.stringify({ mod: "tutar", tutar: 30, ekFilamentler: [] }),
        desi: 1,
      },
    ];
    const sonra = await fetchOrders();
    expect(sonra.orders[0].items[0]).toMatchObject({
      productId: "p-20",
      elleBagli: true,
      ozelMaliyet: true,
      // Düzenle/Kaldır BULUNAN kayda gitsin.
      satirAnahtari: anahtar,
    });
  });
});

describe("tüm siparişlere uygulanan maliyet (hediye paketi)", () => {
  const genelKayit = (platform: string) => ({
    platform,
    externalOrderId: "*",
    lineKey: satirBagiAnahtari("Hediye Paketi"),
    lineName: "Hediye Paketi",
    costJson: JSON.stringify({ mod: "tutar", tutar: 20, ekFilamentler: [] }),
    desi: 0,
  });

  it("aynı adla gelen HER siparişte kullanılır, kâr eksik kalmaz", async () => {
    h.state.trendyolOrders = [trendyolOrder({ commission: 21, barcode: "HP-YOK", productName: "Hediye Paketi" })];
    h.state.lineCosts = [genelKayit("trendyol")];
    const r = await fetchOrders();
    expect(r.orders[0].items[0]).toMatchObject({
      productId: null,
      costMissing: false,
      ozelMaliyet: true,
      ozelMaliyetTum: true,
      satirAnahtari: satirBagiAnahtari("Hediye Paketi"),
    });
    expect(r.orders[0].profit).not.toBeNull();
    expect(r.orders[0].profitPartial).toBe(false);
  });

  it("başka platformun kaydı uygulanmaz", async () => {
    h.state.trendyolOrders = [trendyolOrder({ barcode: "HP-YOK", productName: "Hediye Paketi" })];
    h.state.lineCosts = [genelKayit("shopify")];
    const r = await fetchOrders();
    expect(r.orders[0].items[0]).toMatchObject({ costMissing: true, ozelMaliyet: false });
  });
});

describe("ürün bazlı satış geçmişi", () => {
  it("kalemleri ürün kimliği ve adet fiyatıyla kalıcı kayda gönderir", async () => {
    h.state.products = [product({ id: "p-kayit", name: "Kedi Figürü", barcode: "KF-1" })];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "KF-1" })];

    await fetchOrders();

    const items = h.state.persistedItems?.get("ty-1");
    expect(items).toHaveLength(1);
    expect(items?.[0]).toMatchObject({
      productId: "p-kayit",
      productName: "Kedi Figürü",
      quantity: 2,
      unitPrice: 100,
    });
  });
});

describe("manuel sipariş durumu", () => {
  it("tanınmayan durumu 'Diğer' gösterir ve ciroda tutar", async () => {
    h.state.manualOrders = [
      {
        id: "m1",
        orderNumber: "M-1",
        orderedAt: new Date(),
        statusKind: "beklemede-degil",
        customerName: "Müşteri",
        currency: "TRY",
        revenueKurus: 15_000,
        profitKurus: 5_000,
        profitPartial: false,
        itemsJson: "{}",
        breakdownJson: "{}",
      },
    ];

    const body = await fetchOrders();

    const manual = body.orders.find((o: any) => o.id === "m1");
    expect(manual.statusLabel).toBe("Diğer");
    expect(manual.statusKind).toBe("other");
    expect(body.summary.manual).toMatchObject({ revenue: 150, orderCount: 1 });
  });

  it("bilinen durumu kendi etiketiyle gösterir", async () => {
    h.state.manualOrders = [
      {
        id: "m2",
        orderNumber: "M-2",
        orderedAt: new Date(),
        statusKind: "shipped",
        customerName: null,
        currency: "TRY",
        revenueKurus: 10_000,
        profitKurus: 2_000,
        profitPartial: false,
        itemsJson: "{}",
        breakdownJson: "{}",
      },
    ];

    const body = await fetchOrders();

    expect(body.orders.find((o: any) => o.id === "m2").statusLabel).toBe("Gönderildi");
  });
});

describe("yanıt damgası", () => {
  it("hesaplama zamanını taşır", async () => {
    const body = await fetchOrders();
    expect(typeof body.computedAt).toBe("string");
    expect(Number.isFinite(new Date(body.computedAt).getTime())).toBe(true);
  });
});

/**
 * SİPARİŞTE KESİLEN KOMİSYON — uçtan uca: Trendyol satırındaki oran sipariş kârına, yanıta ve
 * kalıcı kalem geçmişine ulaşmalı. İlana elle girilen oran (ürün eklenirken girilen varsayılan)
 * yalnız pazaryeri oran bildirmediğinde kullanılır. (Berke'nin kararı, 22 Kas 2026.)
 */
describe("siparişte kesilen komisyon", () => {
  const maliyetliUrun = () =>
    product({
      id: "p-kom",
      barcode: "KOM-1",
      cost: {
        costMode: "manual",
        manualCost: 40,
        totalCost: 40,
        packagingCost: null,
        filamentWeight: null,
        ekFilamentlerJson: null,
      },
      // İlana elle girilen varsayılan oran: %21.
      listings: [{ platform: "trendyol", commissionRate: 0.21, commissionFixed: null, cargoCost: null }],
    });

  it("satırdaki oran (%13,2) ilandaki %21'in yerine geçer ve yanıtta görünür", async () => {
    h.state.products = [maliyetliUrun()];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "KOM-1", commission: 13.2 })];

    const siparis = (await fetchOrders()).orders[0];

    expect(siparis.estimatedCommission).toBeCloseTo(200 * 0.132, 6);
    expect(siparis.commissionFromOrder).toBe(true);
    expect(siparis.orderCommissionRates).toEqual([0.132]);
  });

  it("pazaryeri oran bildirmediyse ilana elle girilen varsayılan oran kullanılır (eski davranış)", async () => {
    h.state.products = [maliyetliUrun()];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "KOM-1" })];

    const siparis = (await fetchOrders()).orders[0];

    expect(siparis.estimatedCommission).toBeCloseTo(200 * 0.21, 6);
    expect(siparis.commissionFromOrder).toBe(false);
    expect(siparis.orderCommissionRates).toEqual([]);
  });

  it("kampanya oranı kârı tam komisyon farkı kadar (KDV'si indirilerek) artırır", async () => {
    h.state.products = [maliyetliUrun()];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "KOM-1" })];
    const varsayilan = (await fetchOrders()).orders[0].profit;

    h.state.trendyolCall = 0;
    h.state.trendyolOrders = [trendyolOrder({ barcode: "KOM-1", commission: 13.2 })];
    const kampanya = (await fetchOrders()).orders[0].profit;

    // Komisyon farkı 200 × (%21 − %13,2) = 15,60; içindeki KDV (%20 varsayılan) indirilir → × 5/6.
    expect(kampanya - varsayilan).toBeCloseTo(200 * (0.21 - 0.132) * (5 / 6), 6);
  });

  it("oran kalıcı kalem geçmişine yazılmak üzere gönderilir", async () => {
    h.state.products = [maliyetliUrun()];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "KOM-1", commission: 13.2 })];

    await fetchOrders();

    expect(h.state.persistedItems?.get("ty-1")?.[0]).toMatchObject({ commissionRate: 0.132 });
  });

  it("geçersiz oran (0) yok sayılır; kalem geçmişine de boş gider", async () => {
    h.state.products = [maliyetliUrun()];
    h.state.trendyolOrders = [trendyolOrder({ barcode: "KOM-1", commission: 0 })];

    const siparis = (await fetchOrders()).orders[0];

    expect(siparis.estimatedCommission).toBeCloseTo(200 * 0.21, 6);
    expect(h.state.persistedItems?.get("ty-1")?.[0].commissionRate).toBeNull();
  });
});
