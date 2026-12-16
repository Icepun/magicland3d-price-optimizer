/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Siparişler ucu — ÇEKİM BÜTÜNLÜĞÜ testleri.
 * Amaç: yarım kalan bir pazaryeri çekimi ya da tutarı alınamayan bir sipariş
 * ASLA "tam veri" gibi ciro/kâr özetine girmesin. Kâr hesabının kendisi
 * çekirdekte test ediliyor; burada yalnız veri bütünlüğü doğrulanır.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  state: {
    shopifyOrders: [] as any[],
    trendyolPages: [] as Array<any[] | Error>,
    trendyolCall: 0,
    /** Trendyol iade talepleri (Error = uç alınamadı). */
    trendyolClaims: [] as any[] | Error,
    /** Pencere dışı kayıtlara işlenmek üzere arka plana verilen iade paketleri. */
    gecmisIadeler: null as string[] | null,
    hbOpenPages: [] as any[][],
    hbPackages: {} as Record<string, any[]>,
    /** İptal/iade listeleri. null = uç yok (istemci null döner) → akış etkilenmemeli. */
    hbClaims: {} as Record<string, any[] | null>,
    hbDetails: {} as Record<string, any>,
    /** Kayıtta açık görünen HB sipariş numaraları (yedek okuma). */
    hbKayittaAcik: [] as string[],
    /** Finans/kalem geçmişinde paket numarasıyla kalmış kalıntı kayıtlar (hb-<paketNo>). */
    hbKalinti: [] as string[],
    persisted: [] as any[],
    /** Son arka plan yazımının durumu (null = henüz tur bitmedi). */
    lastWrite: null as any,
    /** Kimlik bilgisi okunamayan platformlar — "kurulu değil" yolu. */
    missingCredentials: new Set<string>(),
    /** Manuel sipariş okuması bu mesajla patlar (null = sorunsuz). */
    manualError: null as string | null,
    /** Manuel sipariş satırları ve son okumanın sorgusu. */
    manualRows: [] as any[],
    manualArgs: null as any,
    sharedCalls: 0,
    cached: null as { at: number; body: unknown } | null,
    /** Doluysa paylaşılan hesap gerçek hesabı çalıştırmadan bu gövdeyi döndürür. */
    sharedResult: null as any,
    /** Doluysa paylaşılan hesap bu mesajla patlar. */
    sharedError: null as string | null,
  },
}));

vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: vi.fn(async () => {}) }));
vi.mock("@/lib/route-cache", () => ({
  swr: (_key: string, _ms: number, fn: () => any) => fn(),
}));
vi.mock("@/lib/orders-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/orders-cache")>()),
  getOrdersCache: () => h.state.cached,
  isOrdersRefreshing: () => false,
  setOrdersRefreshing: () => {},
  // Rota artık paylaşılan hesabı KENDİ kopyasıyla değil bu uçla çağırıyor (nesil koruması orada).
  computeOrdersShared: async (compute: () => Promise<any>) => {
    h.state.sharedCalls += 1;
    if (h.state.sharedError) throw new Error(h.state.sharedError);
    return h.state.sharedResult ?? compute();
  },
}));
vi.mock("@/lib/push-notify", () => ({ pushToAllDevices: vi.fn(async () => {}) }));
vi.mock("@/lib/order-finance-snapshots", () => ({
  // Yazım artık "ateşle ve unut" (yanıt yolunda değil) → senkron çağrı, Promise döndürmez.
  scheduleOrderFinanceSnapshots: vi.fn((orders: any[]) => {
    h.state.persisted = orders;
  }),
  // Uyarı ancak SON TAMAMLANAN turun sonucundan doğabilir (yazım artık arka planda).
  lastOrderFinanceSnapshotWrite: () => h.state.lastWrite,
  orderFinanceSnapshotWriteInFlight: () => false,
}));
vi.mock("@/lib/prisma", () => {
  const table = () => ({ findMany: vi.fn(async () => [] as any[]) });
  return {
    prisma: {
      product: table(),
      $queryRaw: vi.fn(async () => []),
      commissionRule: table(),
      cargoRule: table(),
      expenseRule: table(),
      appSetting: table(),
      platformOrderFinancial: table(),
      notification: table(),
      orderFinanceSnapshot: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      orderItemSnapshot: { deleteMany: vi.fn(async () => ({ count: 0 })) },
      $executeRawUnsafe: vi.fn(async () => 0),
      $queryRawUnsafe: vi.fn(async (sql: string) =>
        /UNION/.test(sql)
          ? h.state.hbKalinti.map((externalOrderId) => ({ externalOrderId }))
          : /"platform" = 'hepsiburada' AND "statusKind" IN/.test(sql)
          ? h.state.hbKayittaAcik
              // SQL'deki LIMIT gerçek veritabanındaki gibi uygulanır.
              .slice(0, Number(/LIMIT (\d+)/.exec(sql)?.[1] ?? Infinity))
              .map((orderNumber) => ({ orderNumber }))
          : []
      ),
    },
    remotePrisma: {
      manualOrder: {
        findMany: vi.fn(async (args: any) => {
          if (h.state.manualError) throw new Error(h.state.manualError);
          h.state.manualArgs = args;
          return h.state.manualRows;
        }),
      },
    },
  };
});
vi.mock("@/services/shopify-settings", () => ({
  getShopifyCredentials: vi.fn(async () => {
    if (h.state.missingCredentials.has("shopify")) throw new Error("Shopify bilgileri eksik");
    return {};
  }),
}));
vi.mock("@/services/shopify-client", () => ({
  ShopifyAdminTokenMissingError: class ShopifyAdminTokenMissingError extends Error {},
  ShopifyClient: class {
    async listOrders() {
      return h.state.shopifyOrders;
    }
  },
}));
vi.mock("@/services/trendyol-settings", () => ({
  getTrendyolCredentials: vi.fn(async () => {
    if (h.state.missingCredentials.has("trendyol")) throw new Error("Trendyol API bilgileri eksik");
    return {};
  }),
}));
vi.mock("@/services/trendyol-client", () => ({
  // jsonError bu sınıfı tanımak için import ediyor (rota artık onunla sarmalı).
  TrendyolApiError: class TrendyolApiError extends Error {},
  TrendyolClient: class {
    async listOrders() {
      const next = h.state.trendyolPages[h.state.trendyolCall++];
      if (next instanceof Error) throw next;
      return { content: next ?? [] };
    }
    async listClaims() {
      if (h.state.trendyolClaims instanceof Error) throw h.state.trendyolClaims;
      return { content: h.state.trendyolClaims, totalPages: 1 };
    }
  },
}));
// Talep okuma GERÇEK; yalnız pencere dışı kayıtları güncelleyen veritabanı adımı izlenir.
vi.mock("@/lib/trendyol-iadeleri", async (importOriginal) => {
  const gercek = await importOriginal<typeof import("@/lib/trendyol-iadeleri")>();
  return {
    ...gercek,
    trendyolIadeleriniGecmiseIsle: vi.fn(async (iadeler: Map<string, unknown>) => {
      h.state.gecmisIadeler = [...iadeler.keys()].sort();
      return 0;
    }),
  };
});
vi.mock("@/services/hepsiburada-settings", () => ({
  getHepsiburadaCredentials: vi.fn(async () => {
    if (h.state.missingCredentials.has("hepsiburada")) {
      throw new Error("Hepsiburada API bilgileri eksik");
    }
    return {};
  }),
}));
vi.mock("@/services/hepsiburada-client", () => ({
  HepsiburadaClient: class {
    async listOrders(params: { offset?: number } = {}) {
      return { items: h.state.hbOpenPages[(params.offset ?? 0) / 100] ?? [] };
    }
    async listPackages(status: string, params: { offset?: number } = {}) {
      return { items: (params.offset ?? 0) === 0 ? h.state.hbPackages[status] ?? [] : [] };
    }
    // Uç yolu doğrulanmadığı için istemci "yok" durumunu null ile bildirir (asla fırlatmaz).
    async listClaimPackages(kind: string, params: { offset?: number } = {}) {
      const rows = h.state.hbClaims[kind];
      if (rows == null) return null;
      return { items: (params.offset ?? 0) === 0 ? rows : [] };
    }
    async getOrderDetail(orderNumber: string) {
      const detail = h.state.hbDetails[orderNumber];
      if (!detail) throw new Error("detay alınamadı");
      return detail;
    }
  },
}));

// Kalem/hesap zarfının biçimi bu testin konusu değil.
vi.mock("@/lib/manual-orders", () => ({
  parseManualOrderItems: () => ({ items: [] }),
  parseManualOrderBreakdown: () => ({ breakdown: { commissionCost: 0, missingCostItems: 0 } }),
}));

const { GET, HEAD } = await import("./route");
const { trendyolIadeOnbelleginiSifirla } = await import("@/lib/trendyol-iadeleri");

const now = () => new Date().toISOString();

// Özet BU AYI sayar: göreli tarihli test siparişleri ayın ilk günlerinde önceki aya düşmesin diye
// saat ayın ortasına sabitlenir (yalnız Date — zamanlayıcılar gerçek kalır).
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-23T12:00:00+03:00"));
});
afterAll(() => {
  vi.useRealTimers();
});

async function fetchOrders(): Promise<any> {
  const res = await GET(
    new Request("http://localhost/api/orders?fresh=1") as NextRequest
  );
  return res.json();
}

beforeEach(async () => {
  // Bir testin canlı çekimi sonrakine ham veri olarak sızmasın.
  (await import("@/lib/orders-cache")).hamCekimDusur();
  h.state.shopifyOrders = [];
  h.state.trendyolPages = [];
  h.state.trendyolCall = 0;
  h.state.trendyolClaims = [];
  h.state.gecmisIadeler = null;
  trendyolIadeOnbelleginiSifirla();
  h.state.hbOpenPages = [];
  h.state.hbPackages = {};
  h.state.hbClaims = { cancelled: null, returned: null };
  h.state.hbDetails = {};
  h.state.hbKayittaAcik = [];
  h.state.hbKalinti = [];
  h.state.persisted = [];
  h.state.lastWrite = null;
  h.state.missingCredentials = new Set<string>();
  h.state.manualError = null;
  h.state.manualRows = [];
  h.state.manualArgs = null;
  h.state.sharedCalls = 0;
  h.state.cached = null;
  h.state.sharedResult = null;
  h.state.sharedError = null;
});

const trendyolOrder = () => ({
  id: 1,
  orderNumber: "TY-1",
  status: "Delivered",
  orderDate: Date.now(),
  totalPrice: 250,
  lines: [{ barcode: "BAR-1", productName: "Ürün", quantity: 1, price: 250 }],
});

describe("siparişler arka plan yenilemesi", () => {
  const kontrol = (ek = "") => HEAD(new Request("http://localhost/api/orders" + ek, { method: "HEAD" }) as NextRequest);

  it("sıcak listeyi JSON'a çevirmez, normal GET gövdeyi aynen verir", async () => {
    const toJSON = vi.fn(() => ({ orders: [1] }));
    h.state.cached = { at: Date.now(), body: { toJSON } };
    const cevap = await kontrol();
    expect(cevap.status).toBe(200);
    expect(cevap.body).toBeNull();
    expect(toJSON).not.toHaveBeenCalled();
    expect(h.state.sharedCalls).toBe(0);
    const liste = await GET(new Request("http://localhost/api/orders") as NextRequest);
    expect(await liste.json()).toEqual({ orders: [1] });
    expect(toJSON).toHaveBeenCalledOnce();
  });

  it.each(["", "?fresh=1"])("listeyi hesaplar ama göndermeden biter (%s)", async ek => {
    if (ek) h.state.cached = { at: Date.now(), body: { orders: [] } };
    const toJSON = vi.fn(() => { throw new Error("gövde üretilmemeli"); });
    h.state.sharedResult = { toJSON };
    expect((await kontrol(ek)).status).toBe(200);
    expect(h.state.sharedCalls).toBe(1);
    expect(toJSON).not.toHaveBeenCalled();
  });

  it("GET gün değişince önceki pencereyi sunmadan yeniden hesaplar", async () => {
    h.state.cached = { at: Date.now() - 86_400_000, body: { orders: ["eski"] } };
    h.state.sharedResult = { orders: ["yeni"] };
    const liste = await GET(new Request("http://localhost/api/orders") as NextRequest);
    expect(h.state.sharedCalls).toBe(1);
    expect(await liste.json()).toEqual({ orders: ["yeni"] });
  });

  it("hesap sırasında kaynak değişirse hata anında önceki mağazanın listesini döndürmez", async () => {
    h.state.cached = { at: Date.now() - 86_400_000, body: { orders: ["eski"] } };
    let reddet!: (hata: Error) => void;
    h.state.sharedResult = new Promise((_, reject) => { reddet = reject; });
    const istek = GET(new Request("http://localhost/api/orders") as NextRequest);
    expect(h.state.sharedCalls).toBe(1);
    h.state.cached = { at: Date.now(), body: { orders: ["başka mağaza"] } };
    reddet(new Error("geçici kesinti"));
    const yanit = await istek;
    expect(yanit.status).toBe(500);
    expect(await yanit.json()).not.toHaveProperty("orders");
  });

  it("canlı hesap hatasını yutmaz, başka güne ait önbellek yalnız normal isteği kurtarır", async () => {
    h.state.cached = { at: Date.now() - 86_400_000, body: { orders: [] } };
    h.state.sharedError = "geçici kesinti";
    const canli = await kontrol("?fresh=1");
    expect(canli.status).toBe(500);
    expect(canli.body).toBeNull();
    expect((await kontrol()).status).toBe(200);
    const liste = await GET(new Request("http://localhost/api/orders") as NextRequest);
    expect(liste.status).toBe(200);
    expect(await liste.json()).toEqual({ orders: [] });
    expect(h.state.sharedCalls).toBe(3);
  });
});

describe("siparişler ucu — hesap ve hata yolu", () => {
  it("yanıt paylaşılan hesaptan gelir (rota kendi kopyasını çalıştırmaz)", async () => {
    // Paylaşılan hesap kendi gövdesini döndürürse yanıtta O görünmeli: aksi halde rota
    // kural değişimini gözeten nesil korumasını atlıyor demektir.
    h.state.sharedResult = { orders: [], paylasilan: true };

    const body = await fetchOrders();

    expect(h.state.sharedCalls).toBe(1);
    expect(body.paylasilan).toBe(true);
  });

  it("manuel siparişler okunamazsa pazaryerinden çekilen veri çöpe gitmez", async () => {
    h.state.manualError = "manuel kayıtlar okunamadı";
    h.state.trendyolPages = [[trendyolOrder()]];

    const body = await fetchOrders();

    // Trendyol verisi duruyor...
    expect(body.trendyol).toMatchObject({ ok: true, count: 1 });
    expect(body.summary.trendyol).toMatchObject({ revenue: 250, orderCount: 1 });
    // ...manuel kaynak ise uyarısıyla birlikte atlanmış.
    expect(body.manual).toMatchObject({ ok: false });
    expect(body.manual.error).toContain("manuel kayıtlar okunamadı");
  });

  it("hesap tamamen patlarsa istek düşmez, hata gövdesi döner", async () => {
    h.state.sharedError = "veritabanına ulaşılamadı";

    const res = await GET(
      new Request("http://localhost/api/orders?fresh=1") as NextRequest
    );
    const body = await res.json();

    expect(res.status).toBe(500);
    expect(body.error).toContain("veritabanına ulaşılamadı");
  });
});

describe("siparişler ucu — işi bitmemiş elle sipariş", () => {
  const gun = 86_400_000;
  const elle = (id: string, gunOnce: number, statusKind: string, kurus: number) => ({
    id,
    orderNumber: `MAN-${id}`,
    orderedAt: new Date(Date.now() - gunOnce * gun),
    statusKind,
    customerName: "Müşteri",
    currency: "TRY",
    revenueKurus: kurus,
    profitKurus: Math.round(kurus * 0.7),
    profitPartial: false,
    itemsJson: "{}",
    breakdownJson: "{}",
  });

  /** 4 Eki 2026 vakası: 3 Eylül'deki ₺3.000'lik özel sipariş 30 günü geçince listeden düştü. */
  it("30 günü geçen ama gönderilmemiş elle sipariş listede kalır, özete GİRMEZ", async () => {
    h.state.manualRows = [
      elle("eski-acik", 31, "processing", 300_000),
      elle("eski-teslim", 35, "delivered", 120_000),
      elle("yeni", 2, "processing", 150_000),
    ];

    const body = await fetchOrders();
    const elleler = body.orders.filter((o: any) => o.platform === "manual");

    expect(elleler.map((o: any) => o.id).sort()).toEqual(["eski-acik", "yeni"]);
    expect(elleler.find((o: any) => o.id === "eski-acik")).toMatchObject({ outsideWindow: true });
    expect(elleler.find((o: any) => o.id === "yeni")?.outsideWindow).toBeUndefined();
    // 30 günlük özet yalnız penceredeki siparişi sayar.
    expect(body.summary.manual).toMatchObject({ revenue: 1500, orderCount: 1 });
    // Eski açık sipariş tarihine bakılmadan okunur.
    expect(JSON.stringify(h.state.manualArgs.where)).toContain('"statusKind":{"in":["pending","processing"]}');
  });
});

describe("özet dönemi BU AY (Raporlar ve Panel ile aynı)", () => {
  const gun = 86_400_000;
  const elle = (id: string, tarih: string, kurus: number) => ({
    id,
    orderNumber: `MAN-${id}`,
    orderedAt: new Date(tarih),
    statusKind: "delivered",
    customerName: "Müşteri",
    currency: "TRY",
    revenueKurus: kurus,
    profitKurus: Math.round(kurus * 0.5),
    profitPartial: false,
    itemsJson: "{}",
    breakdownJson: "{}",
  });

  it("geçen ayın siparişi listede kalır ama özete girmez; özet ayın 1'inden sayar", async () => {
    h.state.manualRows = [
      elle("ekim-sonu", "2026-10-31T23:30:00+03:00", 200_000),
      elle("kasim-basi", "2026-11-01T00:30:00+03:00", 100_000),
    ];
    const body = await fetchOrders();
    const elleler = body.orders.filter((o: any) => o.platform === "manual");
    expect(elleler.map((o: any) => o.id).sort()).toEqual(["ekim-sonu", "kasim-basi"]);
    expect(elleler.find((o: any) => o.id === "ekim-sonu")).toMatchObject({ previousMonth: true });
    expect(elleler.find((o: any) => o.id === "kasim-basi")?.previousMonth).toBeUndefined();
    expect(body.summary.manual).toMatchObject({ revenue: 1000, orderCount: 1 });
    expect(body.summary.period).toBe("month");
    // Ayın 1'i 00:00 Türkiye saati.
    expect(body.summary.from).toBe("2026-10-31T21:00:00.000Z");
    void gun;
  });
});

describe("Hepsiburada listelerinde olmayan ama kayıtta açık sipariş", () => {
  it("detayda paketlenmiş görünen sipariş listeye ve özete girer (Panel = Raporlar)", async () => {
    h.state.hbKayittaAcik = ["4468809025"];
    h.state.hbDetails = {
      "4468809025": {
        orderDate: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        items: [{ status: "Packaged", quantity: 1, unitPrice: 499.99, productName: "Ürün", merchantSku: "S1" }],
      },
    };
    const body = await fetchOrders();
    const s = body.orders.find((o: any) => o.id === "hb-4468809025");
    expect(s).toMatchObject({ statusKind: "processing" });
    expect(body.summary.hepsiburada.orderCount).toBe(1);
  });

  it("kayıttaki açık siparişlerin 50'den fazlası listede olsa da listede OLMAYAN atlanmaz", async () => {
    const item = (i: number) => ({
      orderNumber: `HB-${i}`,
      status: "Open",
      orderDate: now(),
      quantity: 1,
      unitPrice: 10,
      productName: "Ürün",
      merchantSku: `SKU-${i}`,
    });
    h.state.hbOpenPages = [Array.from({ length: 60 }, (_, i) => item(i))];
    // Eskiden SQL'deki LIMIT 50 ilk 50 BİLİNEN satırla doluyordu → 4468809999 hiç okunmuyordu.
    h.state.hbKayittaAcik = [...Array.from({ length: 60 }, (_, i) => `HB-${i}`), "4468809999"];
    h.state.hbDetails = {
      "4468809999": {
        orderDate: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        items: [{ status: "Packaged", quantity: 1, unitPrice: 200, productName: "Ürün", merchantSku: "S9" }],
      },
    };
    const body = await fetchOrders();
    expect(body.orders.find((o: any) => o.id === "hb-4468809999")).toMatchObject({ statusKind: "processing" });
    expect(body.summary.hepsiburada.orderCount).toBe(61);
  });

  it("iptal olmuşsa iptal görünür, özete girmez; detay alınamazsa hiç eklenmez", async () => {
    h.state.hbKayittaAcik = ["4000000001", "4000000002"];
    h.state.hbDetails = {
      "4000000001": {
        orderDate: new Date(Date.now() - 3 * 86_400_000).toISOString(),
        items: [{ status: "Cancelled", quantity: 1, unitPrice: 100, productName: "Ürün", merchantSku: "S1" }],
      },
    };
    const body = await fetchOrders();
    expect(body.orders.find((o: any) => o.id === "hb-4000000001")?.statusKind).toBe("cancelled");
    expect(body.orders.some((o: any) => o.id === "hb-4000000002")).toBe(false);
    expect(body.summary.hepsiburada.orderCount).toBe(0);
  });
});

describe("Hepsiburada paket numarasıyla kalmış kalıntı kayıtlar", () => {
  const kur = () => {
    const verilis = new Date(Date.now() - 2 * 86_400_000).toISOString();
    h.state.hbPackages = { delivered: [{ OrderNumber: "T2", packageNumber: "P2", orderDate: verilis }] };
    h.state.hbDetails = { T2: { orderDate: verilis, items: [{ quantity: 1, unitPrice: 100, productName: "Ürün", merchantSku: "S" }] } };
  };

  it("silinecek kalıntı yoksa silme (yazma) sorgusu HİÇ çalışmaz", async () => {
    const { prisma } = await import("@/lib/prisma");
    const fin = vi.mocked(prisma.orderFinanceSnapshot.deleteMany);
    const kalem = vi.mocked(prisma.orderItemSnapshot.deleteMany);
    fin.mockClear();
    kalem.mockClear();
    kur();
    const body = await fetchOrders();
    expect(body.hepsiburada).toMatchObject({ ok: true });
    expect(fin).not.toHaveBeenCalled();
    expect(kalem).not.toHaveBeenCalled();
  });

  it("kalıntı varsa yalnız o kimlik iki geçmişten de silinir", async () => {
    const { prisma } = await import("@/lib/prisma");
    const fin = vi.mocked(prisma.orderFinanceSnapshot.deleteMany);
    const kalem = vi.mocked(prisma.orderItemSnapshot.deleteMany);
    fin.mockClear();
    kalem.mockClear();
    kur();
    h.state.hbKalinti = ["hb-P2"];
    await fetchOrders();
    const beklenen = { where: { platform: "hepsiburada", externalOrderId: { in: ["hb-P2"] } } };
    expect(fin).toHaveBeenCalledWith(beklenen);
    expect(kalem).toHaveBeenCalledWith(beklenen);
  });
});

describe("siparişler ucu — Trendyol iadeleri", () => {
  /** Canlı biçim (4 Eki 2026): paket "Delivered" kalıyor, iade yalnız talepte. */
  const tyPaket = (id: number, adet: number) => ({
    id,
    orderNumber: `TY-${id}`,
    status: "Delivered",
    orderDate: Date.now(),
    totalPrice: 250 * adet,
    lines: [{ barcode: `BAR-${id}`, productName: "Kol Standı", quantity: adet, price: 250 }],
  });
  const talep = (paketId: number, durumlar: string[]) => ({
    orderNumber: `TY-${paketId}`,
    orderOutboundPackageId: paketId,
    orderShipmentPackageId: paketId + 9_000,
    items: [
      {
        orderLine: { id: paketId * 10 },
        claimItems: durumlar.map((name, i) => ({ id: `${paketId}-${i}`, claimItemStatus: { name } })),
      },
    ],
  });

  it("tam iade 'İade' olur ve ciroya girmez; kısmi iade yalnız işaretlenir", async () => {
    h.state.trendyolPages = [[tyPaket(501, 1), tyPaket(502, 2), tyPaket(503, 1)]];
    h.state.trendyolClaims = [
      talep(501, ["Accepted"]),
      talep(502, ["Accepted"]),
      talep(503, ["Cancelled"]),
    ];

    const body = await fetchOrders();
    const bul = (id: string) => body.orders.find((o: any) => o.id === id);

    expect(bul("ty-501")).toMatchObject({ statusKind: "cancelled", statusLabel: "İade" });
    expect(bul("ty-502")).toMatchObject({ statusKind: "delivered", returnedLineCount: 1 });
    expect(bul("ty-503")).toMatchObject({ statusKind: "delivered" });
    // Ciro: 502 (500) + 503 (250) — iade edilen 501 yok.
    expect(body.summary.trendyol).toMatchObject({ revenue: 750, orderCount: 2 });
    // Kalıcı kayda da iade olarak yazılır; pencere dışı kayıtlar için arka plana verilir.
    expect(h.state.persisted.find((o: any) => o.id === "ty-501")?.statusKind).toBe("cancelled");
    expect(h.state.gecmisIadeler).toEqual(["ty-501", "ty-502"]);
  });

  it("kısmi iade (Berke'nin kararı 9 Ara 2026): iade edilen ürün kalemden ve cirodan düşülür", async () => {
    // Ölçülen biçim (11895812516): iki satır × 434,99; talepteki orderLine.id = satırın id'si.
    h.state.trendyolPages = [
      [
        {
          id: 701,
          orderNumber: "TY-701",
          status: "Delivered",
          orderDate: Date.now(),
          totalPrice: 869.98,
          lines: [
            { id: 7011, barcode: "KAS-1", productName: "Kaşıklık", quantity: 1, price: 434.99, commission: 21 },
            { id: 7012, barcode: "BIB-1", productName: "Biblo", quantity: 1, price: 434.99, commission: 19 },
          ],
        },
      ],
    ];
    h.state.trendyolClaims = [
      {
        orderNumber: "TY-701",
        orderOutboundPackageId: 701,
        items: [{ orderLine: { id: 7011 }, claimItems: [{ id: "c-1", claimItemStatus: { name: "Accepted" } }] }],
      },
    ];

    const body = await fetchOrders();
    const order = body.orders.find((o: any) => o.id === "ty-701");

    expect(order).toMatchObject({
      statusKind: "delivered",
      total: 434.99,
      returnedLineCount: 1,
      returnDeducted: true,
      itemCount: 1,
    });
    expect(order.items[0]).toMatchObject({ name: "Kaşıklık", quantity: 0, returnedQuantity: 1, costMissing: false });
    expect(order.items[1]).toMatchObject({ name: "Biblo", quantity: 1 });
    expect(order.items[1].returnedQuantity).toBeUndefined();
    // Düşülen iade "ciro düşülmedi" uyarısına girmez; ciro iade düşülmüş tutar.
    expect(body.summary.quality.partialReturnOrders).toBe(0);
    expect(body.summary.trendyol).toMatchObject({ revenue: 434.99, orderCount: 1 });
    // Kalıcı kayda da düşülmüş tutar ve kalan adet yazılır (Raporlar aynı rakamı görür).
    const kayit = h.state.persisted.find((o: any) => o.id === "ty-701");
    expect(kayit).toMatchObject({ total: 434.99, statusKind: "delivered" });
  });

  it("iade ucu alınamazsa siparişler ETKİLENMEZ", async () => {
    h.state.trendyolPages = [[tyPaket(601, 1)]];
    h.state.trendyolClaims = new Error("claims 500");

    const body = await fetchOrders();

    expect(body.trendyol).toMatchObject({ ok: true, count: 1 });
    expect(body.summary.trendyol).toMatchObject({ revenue: 250, orderCount: 1 });
    expect(h.state.gecmisIadeler).toBeNull();
    // İade bilgisi YOK ≠ iade yok: iade edilmiş paket "teslim" diye geçmişe yazılmasın (denetim, 23 Kas 2026).
    expect(body.trendyol.iadeBilinmiyor).toBe(true);
    expect(h.state.persisted.some((o: any) => o.id === "ty-601")).toBe(false);
  });

  it("iade ucu sorunsuzsa Trendyol geçmişe yazılır ve uyarı yoktur", async () => {
    h.state.trendyolPages = [[tyPaket(602, 1)]];
    h.state.trendyolClaims = [];

    const body = await fetchOrders();

    expect(body.trendyol.iadeBilinmiyor).toBeUndefined();
    expect(h.state.persisted.some((o: any) => o.id === "ty-602")).toBe(true);
  });
});

describe("siparişler ucu — çekim bütünlüğü", () => {
  it("Trendyol çekimi ortada koparsa o platformdan HİÇBİR sipariş özete girmez", async () => {
    // İlk sayfa dolu gelir (100 = devam sinyali), ikinci sayfa patlar.
    h.state.trendyolPages = [
      Array.from({ length: 100 }, (_, i) => ({
        id: 9000 + i,
        orderNumber: `TY-${i}`,
        status: "Delivered",
        orderDate: Date.now(),
        totalPrice: 100,
        lines: [{ barcode: `BAR-${i}`, productName: "Ürün", quantity: 1, price: 100 }],
      })),
      new Error("bağlantı koptu"),
    ];

    const body = await fetchOrders();

    expect(body.trendyol.ok).toBe(false);
    expect(body.trendyol.count).toBe(0);
    expect(body.orders.filter((o: any) => o.platform === "trendyol")).toHaveLength(0);
    expect(body.summary.trendyol).toMatchObject({ revenue: 0, orderCount: 0 });
  });

  it("Trendyol çekimi sorunsuz biterse siparişler özete girer", async () => {
    h.state.trendyolPages = [
      [
        {
          id: 1,
          orderNumber: "TY-1",
          status: "Delivered",
          orderDate: Date.now(),
          totalPrice: 250,
          lines: [{ barcode: "BAR-1", productName: "Ürün", quantity: 1, price: 250 }],
        },
      ],
    ];

    const body = await fetchOrders();

    expect(body.trendyol).toMatchObject({ ok: true, count: 1 });
    expect(body.summary.trendyol).toMatchObject({ revenue: 250, orderCount: 1 });
  });

  it("Hepsiburada açık siparişleri tek sayfayla sınırlı kalmaz, sayfalanarak çekilir", async () => {
    const item = (i: number) => ({
      orderNumber: `HB-${i}`,
      status: "Open",
      orderDate: now(),
      quantity: 1,
      unitPrice: 10,
      productName: "Ürün",
      merchantSku: `SKU-${i}`,
    });
    h.state.hbOpenPages = [
      Array.from({ length: 100 }, (_, i) => item(i)),
      Array.from({ length: 30 }, (_, i) => item(100 + i)),
    ];

    const body = await fetchOrders();

    expect(body.hepsiburada).toMatchObject({ ok: true, count: 130, incompleteCount: 0 });
    expect(body.summary.hepsiburada).toMatchObject({ revenue: 1300, orderCount: 130 });
  });

  /**
   * Kullanıcı bildirdi: "siparişlerin veriliş saati yanlış geliyor bazen".
   * Sebep: durum filtreli Hepsiburada listesinde `DeliveredDate` sipariş tarihi olarak
   * yazılıyordu — teslim edilmiş sipariş "teslim edildiği saatte verilmiş" görünüyor ve
   * liste bu alana göre sıralandığı için kronolojik sırada yanlış yere düşüyordu.
   */
  it("teslim tarihi, siparişin VERİLİŞ tarihi olarak yazılmaz", async () => {
    // Tarihler ŞİMDİYE GÖRE: sabit takvim tarihleri 30 günlük çekim penceresinin (WINDOW_DAYS)
    // dışına düşünce sipariş listeye hiç girmiyor ve test kendi kendine kırılıyordu — takvim
    // ilerledi diye kırılan bir test, ölçtüğü davranış hakkında hiçbir şey söylemiyor.
    const verilis = new Date(Date.now() - 3 * 86_400_000).toISOString();
    const teslim = new Date(Date.now() - 1 * 86_400_000).toISOString();
    h.state.hbPackages = {
      delivered: [{ OrderNumber: "T1", orderDate: verilis, DeliveredDate: teslim }],
    };
    h.state.hbDetails = {
      T1: {
        orderDate: verilis,
        items: [{ quantity: 1, unitPrice: 100, productName: "Ürün", merchantSku: "SKU-T1" }],
      },
    };

    const body = await fetchOrders();
    const order = body.orders.find((o: any) => o.orderNumber === "T1");

    expect(order?.date).toBe(verilis);
    expect(order?.date).not.toBe(teslim);
  });

  it("en yeni sipariş en üstte; tarihi olmayan en alta düşer", async () => {
    // Tarihler ŞİMDİYE GÖRE (yukarıdaki testle aynı sebep): sabit takvim tarihleri 30 günlük
    // pencerenin dışına düşünce ESKI/YENI listeye hiç girmiyor, test takvim ilerledi diye kırılıyordu.
    const eski = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const yeni = new Date(Date.now() - 2 * 86_400_000).toISOString();
    h.state.hbPackages = {
      delivered: [
        { OrderNumber: "ESKI", orderDate: eski },
        { OrderNumber: "YENI", orderDate: yeni },
        { OrderNumber: "TARIHSIZ" },
      ],
    };
    h.state.hbDetails = {
      ESKI: { orderDate: eski, items: [{ quantity: 1, unitPrice: 10, productName: "A", merchantSku: "S1" }] },
      YENI: { orderDate: yeni, items: [{ quantity: 1, unitPrice: 10, productName: "B", merchantSku: "S2" }] },
      TARIHSIZ: { items: [{ quantity: 1, unitPrice: 10, productName: "C", merchantSku: "S3" }] },
    };

    const body = await fetchOrders();
    const sira = body.orders
      .filter((o: any) => ["ESKI", "YENI", "TARIHSIZ"].includes(o.orderNumber))
      .map((o: any) => o.orderNumber);

    expect(sira[0]).toBe("YENI");
    expect(sira[sira.length - 1]).toBe("TARIHSIZ");
  });

  it("detayı alınamayan Hepsiburada siparişi ₺0 ciroyla özete ve finans geçmişine girmez", async () => {
    h.state.hbPackages = {
      delivered: [
        { OrderNumber: "D1", DeliveredDate: now() },
        { OrderNumber: "D2", DeliveredDate: now() },
      ],
    };
    // Yalnız D1'in detayı gelir; D2 patlar → tutarı bilinmiyor.
    h.state.hbDetails = {
      D1: {
        orderDate: now(),
        items: [{ quantity: 2, unitPrice: 50, productName: "Ürün", merchantSku: "SKU-D1" }],
      },
    };

    const body = await fetchOrders();

    // Platform durumu eksikliği taşır (Panel/Raporlar bunu okuyacak).
    expect(body.hepsiburada).toMatchObject({ ok: true, count: 2, incompleteCount: 1 });
    // Özet yalnız tutarı BİLİNEN siparişi sayar.
    expect(body.summary.hepsiburada).toMatchObject({ revenue: 100, orderCount: 1 });
    expect(body.summary.quality.incompleteDataOrders).toBe(1);
    // Eksik sipariş listede kalır ama işaretlidir.
    const incomplete = body.orders.find((o: any) => o.id === "hb-D2");
    expect(incomplete).toMatchObject({ dataIncomplete: true, total: 0 });
    // Finans geçmişine ₺0 satır yazılmaz.
    expect(h.state.persisted.map((o: any) => o.id)).not.toContain("hb-D2");
    expect(h.state.persisted.map((o: any) => o.id)).toContain("hb-D1");
  });
});

describe("bir kaynak alınamazsa toplam EKSİK olduğunu söyler", () => {
  it("çekim patlarsa 'kurulu değil' sanılmaz — mesajda 'bulunamadı' geçse bile", async () => {
    // 🔴 Eskiden notConfigured hata METNİNDEN türetiliyordu: "Adres bulunamadı" diyen GERÇEK
    // bir hata "kurulu değil" sayılıyor ve ekranda tek bir uyarı bile kalmıyordu.
    h.state.trendyolPages = [new Error("Trendyol adresi bulunamadı")];

    const body = await fetchOrders();

    expect(body.trendyol).toMatchObject({ ok: false });
    expect(body.trendyol.notConfigured).toBeFalsy();
    expect(body.summary.quality.missingSources).toContain("Trendyol");
    expect(body.dataComplete).toBe(false);
  });

  it("kimlik bilgisi yoksa platform 'kurulu değil' olur ve eksik veri sayılmaz", async () => {
    h.state.missingCredentials = new Set(["trendyol"]);

    const body = await fetchOrders();

    expect(body.trendyol).toMatchObject({ ok: false, notConfigured: true });
    expect(body.trendyol.error).toBeUndefined();
    expect(body.summary.quality.missingSources).not.toContain("Trendyol");
    expect(body.dataComplete).toBe(true);
  });

  it("manuel siparişler okunamazsa da toplam eksik işaretlenir", async () => {
    h.state.manualError = "manuel kayıtlar okunamadı";

    const body = await fetchOrders();

    expect(body.summary.quality.missingSources).toContain("Manuel siparişler");
    expect(body.dataComplete).toBe(false);
  });
});

describe("iade ve iptaller ciroda kalmaz", () => {
  /**
   * Gerileme koruması: "Paket Bölündü" (UnPacked) ve "Yeniden Paketleniyor" (Repack) İPTAL
   * DEĞİLDİR — satış devam ediyor. Bir tur bunları iptal/bilinmeyen sayıp ciroyu düşürmüştü.
   */
  it("paket bölünmesi ve yeniden paketleme ciroda KALIR", async () => {
    h.state.trendyolPages = [
      [
        { ...trendyolOrder(), id: 8, orderNumber: "TY-8", status: "UnPacked" },
        { ...trendyolOrder(), id: 9, orderNumber: "TY-9", status: "Repack" },
      ],
    ];

    const body = await fetchOrders();

    expect(body.summary.trendyol).toMatchObject({ orderCount: 2 });
    expect(body.summary.quality.unknownStatusOrders).toBe(0);
  });

  it("tanınmayan Trendyol durumu ciroya girmez, sayısı ve adı görünür", async () => {
    // GERÇEKTEN tanınmayan bir durum adı. Örnek olarak "Repack" KULLANILMAZ: o Trendyol'un
    // gerçek ve AKTİF bir paket durumu ("yeniden paketleniyor") ve tabloda tanımlı —
    // bilinmeyen sayılsaydı geçerli bir satış ciro dışında kalırdı.
    h.state.trendyolPages = [
      [
        { ...trendyolOrder(), id: 7, orderNumber: "TY-7", status: "SomeFutureStatus" },
        trendyolOrder(),
      ],
    ];

    const body = await fetchOrders();

    // Yalnız durumu bilinen sipariş ciroda.
    expect(body.summary.trendyol).toMatchObject({ revenue: 250, orderCount: 1 });
    expect(body.summary.quality.unknownStatusOrders).toBe(1);
    expect(body.summary.quality.unknownStatuses).toEqual([
      { status: "SomeFutureStatus", orderCount: 1 },
    ]);
    // Listede kalır ama işaretli; kalıcı geçmişe YAZILMAZ (satış mı iade mi bilmiyoruz).
    expect(body.orders.find((o: any) => o.id === "ty-7")).toMatchObject({
      statusUnknown: true,
    });
    expect(h.state.persisted.map((o: any) => o.id)).not.toContain("ty-7");
  });

  it("bilinen iade durumu ciroya girmez (UnDeliveredAndReturned)", async () => {
    h.state.trendyolPages = [
      [{ ...trendyolOrder(), id: 8, orderNumber: "TY-8", status: "UnDeliveredAndReturned" }],
    ];

    const body = await fetchOrders();

    expect(body.summary.trendyol).toMatchObject({ revenue: 0, orderCount: 0 });
    const order = body.orders.find((o: any) => o.id === "ty-8");
    expect(order.statusKind).toBe("cancelled");
    // Bilinen bir iade adı: "tanınmayan durum" kovasına düşmez.
    expect(order.statusUnknown).toBeFalsy();
    expect(body.summary.quality.unknownStatusOrders).toBe(0);
  });

  it("çok kalemli siparişte tek kalemin iadesi görünür (tutar değişmez)", async () => {
    h.state.trendyolPages = [
      [
        {
          ...trendyolOrder(),
          id: 9,
          orderNumber: "TY-9",
          totalPrice: 300,
          lines: [
            { barcode: "B1", productName: "A", quantity: 1, price: 200 },
            {
              barcode: "B2",
              productName: "B",
              quantity: 1,
              price: 100,
              orderLineItemStatusName: "Returned",
            },
          ],
        },
      ],
    ];

    const body = await fetchOrders();

    expect(body.orders.find((o: any) => o.id === "ty-9")).toMatchObject({
      returnedLineCount: 1,
    });
    expect(body.summary.quality.partialReturnOrders).toBe(1);
    // Tutar platformdan geldiği gibi kalır — tahminle ciro düşülmez.
    expect(body.summary.trendyol.revenue).toBe(300);
  });

  it("iade listesinde çıkan teslim sipariş ciroya girmez ve geçmişe iptal olarak yazılır", async () => {
    h.state.hbPackages = { delivered: [{ OrderNumber: "R1", DeliveredDate: now() }] };
    h.state.hbDetails = {
      R1: { orderDate: now(), items: [{ quantity: 1, unitPrice: 120, productName: "Ürün" }] },
    };
    // Aynı sipariş iade listesinde de var ve KAYDIN KENDİ durumu iade diyor.
    h.state.hbClaims = { cancelled: null, returned: [{ OrderNumber: "R1", status: "Returned" }] };

    const body = await fetchOrders();

    expect(body.orders.find((o: any) => o.id === "hb-R1")).toMatchObject({
      statusKind: "cancelled",
    });
    expect(body.summary.hepsiburada).toMatchObject({ revenue: 0, orderCount: 0 });
    // Kalıcı kayıt "satıldı"da kalmasın diye iptal bilgisi yine de yazılır.
    expect(
      h.state.persisted.find((o: any) => o.id === "hb-R1")
    ).toMatchObject({ statusKind: "cancelled" });
  });

  it("iade listesi siparişin kendi durumunu doğrulamıyorsa ciroya DOKUNULMAZ", async () => {
    // Güvenlik freni: uç yolu doğrulanmadı; "her siparişi döndüren" bir yanıt ciroyu silemez.
    h.state.hbPackages = { delivered: [{ OrderNumber: "K1", DeliveredDate: now() }] };
    h.state.hbDetails = {
      K1: { orderDate: now(), items: [{ quantity: 1, unitPrice: 90, productName: "Ürün" }] },
    };
    h.state.hbClaims = { cancelled: [{ OrderNumber: "K1" }], returned: null };

    const body = await fetchOrders();

    expect(body.orders.find((o: any) => o.id === "hb-K1")).toMatchObject({
      statusKind: "delivered",
    });
    expect(body.summary.hepsiburada).toMatchObject({ revenue: 90, orderCount: 1 });
  });

  it("iade/iptal ucu yoksa sipariş akışı etkilenmez", async () => {
    h.state.hbPackages = { delivered: [{ OrderNumber: "N1", DeliveredDate: now() }] };
    h.state.hbDetails = {
      N1: { orderDate: now(), items: [{ quantity: 1, unitPrice: 60, productName: "Ürün" }] },
    };
    h.state.hbClaims = { cancelled: null, returned: null };

    const body = await fetchOrders();

    expect(body.hepsiburada).toMatchObject({ ok: true, count: 1 });
    expect(body.summary.hepsiburada).toMatchObject({ revenue: 60, orderCount: 1 });
  });
});

describe("teslim durumu", () => {
  const shopifyOrder = (over: Record<string, any>) => ({
    id: "gid://shopify/Order/5",
    name: "#5",
    createdAt: now(),
    cancelledAt: null,
    financialStatus: "PAID",
    fulfillmentStatus: "FULFILLED",
    totalAmount: 300,
    currency: "TRY",
    customerName: null,
    lines: [
      { title: "Ürün", quantity: 1, orderedQuantity: 1, refundedQuantity: 0, unitPrice: 300, barcode: null, sku: null, variantId: null, variantSku: null, image: null },
    ],
    linesTruncated: false,
    trackingNumber: null,
    cargoProvider: null,
    delivered: false,
    ...over,
  });

  it("Shopify'da teslim edildi işaretli sipariş 'Teslim Edildi' görünür, ciroda kalır", async () => {
    h.state.shopifyOrders = [shopifyOrder({ delivered: true })];
    const body = await fetchOrders();
    expect(body.orders[0]).toMatchObject({ statusKind: "delivered", statusLabel: "Teslim Edildi" });
    expect(body.summary.shopify).toMatchObject({ revenue: 300, orderCount: 1 });
  });

  it("Shopify'da yalnız gönderilmiş sipariş kargoda kalır", async () => {
    h.state.shopifyOrders = [shopifyOrder({ delivered: false })];
    const body = await fetchOrders();
    expect(body.orders[0]).toMatchObject({ statusKind: "shipped" });
  });

  it("Hepsiburada: hem kargoda hem teslim listesindeki sipariş teslim edilmiş sayılır", async () => {
    h.state.hbPackages = {
      shipped: [{ OrderNumber: "T1", CreatedDate: now() }],
      delivered: [{ OrderNumber: "T1", DeliveredDate: now() }],
    };
    h.state.hbDetails = {
      T1: { orderDate: now(), items: [{ quantity: 1, unitPrice: 75, productName: "Ürün" }] },
    };
    const body = await fetchOrders();
    expect(body.orders.find((o: any) => o.id === "hb-T1")).toMatchObject({ statusKind: "delivered" });
  });
});

describe("finans geçmişi hatası kullanıcıya ulaşır", () => {
  it("arka plan yazımı düştüyse yanıt bunu bildirir", async () => {
    // 🔴 Yazım arka plana alınınca bu uyarı hiçbir koşulda çıkamıyordu.
    h.state.lastWrite = { ok: false, error: "veritabanı kilitli" };
    h.state.trendyolPages = [[trendyolOrder()]];

    const body = await fetchOrders();

    expect(body.financeHistory).toMatchObject({ ok: false });
    expect(body.financeHistory.error).toContain("veritabanı kilitli");
  });

  it("son tur başarılıysa uyarı çıkmaz", async () => {
    h.state.lastWrite = { ok: true, eligibleOrders: 1, writtenOrders: 1, writtenItems: 0 };
    h.state.trendyolPages = [[trendyolOrder()]];

    const body = await fetchOrders();

    expect(body.financeHistory.ok).toBe(true);
    expect(body.financeHistory.error).toBeUndefined();
  });
});

/**
 * KÂR EŞİTLİĞİ (19 Kas 2026): "Maliyet gir" / "Ürüne bağla" sonrası pazaryerleri baştan çekiliyordu.
 * Artık birkaç dakikalık ham çekim yeniden kullanılıp YALNIZ kâr hesaplanıyor. Aynı ham veriyle
 * üretilen gövde — sipariş listesi, özetler, kâr, finans geçmişi — canlı çekimle BİREBİR aynı olmalı.
 */
describe("ham çekim yeniden kullanımı", () => {
  const govdeKarsilastir = (b: any) => ({ ...b, computedAt: undefined });

  it("kâr girdisi değişince pazaryerine yeniden gidilmez ve gövde canlı çekimle AYNI çıkar", async () => {
    h.state.trendyolPages = [[trendyolOrder(), { ...trendyolOrder(), id: 2, orderNumber: "TY-2", totalPrice: 120, lines: [{ barcode: "BAR-2", productName: "İkinci", quantity: 2, price: 60 }] }]];
    h.state.shopifyOrders = [];
    const canli = await fetchOrders(); // "Yenile": canlı çeker ve ham veriyi saklar
    const cagriSonrasi = h.state.trendyolCall;
    expect(canli.trendyol).toMatchObject({ ok: true, count: 2 });

    // Kâr girdisi değişti → kâr gövdesi düştü → normal (fresh olmayan) istek.
    const res = await GET(new Request("http://localhost/api/orders") as NextRequest);
    const yeniden = await res.json();

    expect(h.state.trendyolCall, "pazaryerine yeniden gidilmemeli").toBe(cagriSonrasi);
    expect(govdeKarsilastir(yeniden)).toEqual(govdeKarsilastir(canli));
    // Verinin gerçek yaşı canlı çekimin zamanı olarak görünür (yeni hesap zamanı değil).
    expect(Date.parse(yeniden.computedAt)).toBeLessThanOrEqual(Date.parse(canli.computedAt) + 1000);
  });

  it("'Yenile' her zaman canlı çeker (saklanan ham veri kullanılmaz)", async () => {
    h.state.trendyolPages = [[trendyolOrder()], [trendyolOrder()]];
    await fetchOrders();
    const ilk = h.state.trendyolCall;
    await fetchOrders();
    expect(h.state.trendyolCall).toBeGreaterThan(ilk);
  });

  it("bir pazaryeri alınamadıysa ham çekim SAKLANMAZ — sonraki hesap yeniden dener", async () => {
    h.state.trendyolPages = [new Error("bağlantı koptu")];
    const eksik = await fetchOrders();
    expect(eksik.trendyol.ok).toBe(false);
    h.state.trendyolCall = 0;
    const ilk = h.state.trendyolCall;
    h.state.trendyolPages = [[trendyolOrder()]];
    const res = await GET(new Request("http://localhost/api/orders") as NextRequest);
    const sonra = await res.json();
    expect(h.state.trendyolCall, "yeniden denemeli").toBeGreaterThan(ilk);
    expect(sonra.trendyol).toMatchObject({ ok: true, count: 1 });
  });
});
