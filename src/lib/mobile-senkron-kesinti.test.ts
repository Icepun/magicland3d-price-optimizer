import { createClient } from "@libsql/client";
import { QueryClient } from "@tanstack/react-query";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// Mobil sorguları gerçek bir yerel libSQL işleminde uygula. Kesintiyi her zaman iki işlem arasına koy.
const deneme = vi.hoisted(() => ({
  siparis: "../../mobile/src/lib/api/orders", finans: "../../mobile/src/lib/db/finance",
  senkron: "../../mobile/src/lib/finance-sync",
  baglanti: true, satir: false, hata: false, gruplar: 0, kes: 0, okumaKes: false,
}));
vi.mock("@/lib/api/shopify", () => ({ getShopifyOrders: async () => [] }));
vi.mock("@/lib/api/trendyol", () => ({ getTrendyolOrders: async () => {
  if (!deneme.baglanti) throw new Error("ağ yok");
  return [];
} }));
vi.mock("@/lib/api/hepsiburada", () => ({ getHepsiburadaOrders: async () => [] }));
vi.mock("@/lib/api/n11", () => ({ getN11Orders: async () => [] }));
vi.mock("@/lib/api/window", () => ({ orderWindowCutoff: () => 0 }));
vi.mock("@/lib/db/manual-orders", () => ({ getManualOrdersSince: async () => deneme.satir ? [{
  id: "m1", orderedAt: new Date().toISOString(), orderNumber: "1", items: [], revenueKurus: 500,
}] : [] }));
vi.mock("@/lib/db/kargo-gonderileri", () => ({ kargoGonderileriOku: async () => ({}) }));
vi.mock("@/lib/api/orders", () => import(/* @vite-ignore */ deneme.siparis));
vi.mock("@/lib/db/finance", () => import(/* @vite-ignore */ deneme.finans));
vi.mock("@/lib/db/schema", () => ({ ensureFinanceSchema: async () => {} }));
vi.mock("@/lib/order-profit", () => ({
  getProductMap: () => new Map(), computeOrderProfit: () => ({ revenue: 10, profit: 5, partial: false }),
}));
type Sorgu = { sql: string; args: (string | number | null)[] };
vi.mock("@/lib/turso", () => ({
  query: async (sql: string, args: number[]) => {
    if (deneme.okumaKes) throw new Error("okuma kesildi");
    return (await db.execute({ sql, args })).rows;
  },
  writeBatch: async (komutlar: Sorgu[]) => {
    if (++deneme.gruplar === deneme.kes || deneme.hata) throw new Error("bağlantı kesildi");
    return db.batch(komutlar, "write");
  },
}));

const db = createClient({ url: "file::memory:" });
let yaz: (a: unknown[]) => Promise<void>;
let esitle: (qc: QueryClient, opts: { zorla: boolean }) => Promise<void>;
let al: () => Promise<{ orders: unknown[]; errors: string[] }>;
beforeAll(async () => {
  await db.executeMultiple(`
    CREATE TABLE OrderFinanceSnapshot (id TEXT PRIMARY KEY, platform TEXT, externalOrderId TEXT,
      orderNumber TEXT, orderedAt TEXT, revenueKurus INT, profitKurus INT, profitPartial INT,
      statusKind TEXT, currency TEXT, syncedAt TEXT, calculationVersion INT, profitSource TEXT,
      estimatedCommissionKurus INT, actualCommissionKurus INT, cargoContext TEXT, cargoKurus INT,
      actualFeesKurus INT, inputVatCreditKurus INT, outputVatKurus INT, returnLossKurus INT,
      returnLossVatKurus INT, UNIQUE(platform, externalOrderId));
    CREATE TABLE OrderItemSnapshot (id TEXT PRIMARY KEY, platform TEXT, externalOrderId TEXT,
      lineIndex INT, orderedAt TEXT, productId TEXT, productName TEXT, quantity INT, unitPriceKurus INT,
      lineRevenueKurus INT, statusKind TEXT, currency TEXT, syncedAt TEXT, commissionRate REAL,
      vatRate REAL, dispatchDays INT, UNIQUE(platform, externalOrderId,lineIndex));`);
  ({ syncOrderFinanceSnapshots: yaz } = await import(/* @vite-ignore */ deneme.finans));
  ({ syncFinanceFromCache: esitle } = await import(/* @vite-ignore */ deneme.senkron));
  ({ getAllOrders: al } = await import(/* @vite-ignore */ deneme.siparis));
});
afterAll(() => db.close());

function siparis(id: string, adet = 1) {
  return { platform: "trendyol", externalOrderId: id, orderNumber: id, orderedAt: "2026-11-10T00:00:00Z",
    statusKind: "processing", revenue: 100, profit: 25, profitPartial: false,
    items: Array.from({ length: adet }, () => ({ productId: null, productName: "Deneme", quantity: 1, unitPrice: 100 })) };
}
it("ikinci grupta bağlantı kesilince hiçbir sipariş yarım yazılmaz ve tekrarında kopya oluşmaz", async () => {
  const ilk = Array.from({ length: 51 }, (_, i) => siparis("p-" + i));
  await yaz(ilk);
  const son = ilk.map(s => ({ ...s, statusKind: "shipped" }));
  deneme.kes = deneme.gruplar + 2;
  await expect(yaz(son)).rejects.toThrow("kesildi");
  const fark = async () => (await db.execute(`SELECT f.id FROM OrderFinanceSnapshot f
    LEFT JOIN OrderItemSnapshot i USING(platform,externalOrderId)
    WHERE i.statusKind IS NOT f.statusKind`)).rows.length;
  const kesintide = await fark();
  await yaz(son);
  expect([kesintide, await fark()]).toEqual([0, 0]);
  expect((await db.execute("SELECT COUNT(*) AS n FROM OrderItemSnapshot WHERE statusKind='shipped'")).rows[0].n).toBe(51);
});
it("eski bir yarım yazmada tek kalemin varlığı eksik diğer kalemleri gizlemez", async () => {
  const s = siparis("satir", 3);
  await yaz([s]);
  await db.execute("DELETE FROM OrderItemSnapshot WHERE externalOrderId='satir' AND lineIndex=1");
  await yaz([s]);
  expect((await db.execute("SELECT COUNT(*) AS n FROM OrderItemSnapshot WHERE externalOrderId='satir'")).rows[0].n).toBe(3);
});
it("karşılaştırma okunamadığında toplu yazmaya geçilmez", async () => {
  deneme.okumaKes = true;
  const once = deneme.gruplar;
  try {
    await expect(yaz([siparis("kontrol")])).rejects.toThrow("okuma kesildi");
    expect(deneme.gruplar).toBe(once);
  } finally { deneme.okumaKes = false; }
});

it("telefonda ürün eşleşmemişse aynı satırın masaüstü bağlantısı ve iade durumu korunur", async () => {
  const s = siparis("eslesme");
  await yaz([{ ...s, items: s.items.map(i => ({ ...i, productId: "urun" })) }]);
  await yaz([{ ...s, statusKind: "delivered" }]);
  await yaz([{ ...s, statusKind: "cancelled", items: [] }]);
  const sonuc = await db.execute("SELECT statusKind,productId FROM OrderItemSnapshot WHERE externalOrderId='eslesme'");
  expect(sonuc.rows[0]).toMatchObject({ statusKind: "cancelled", productId: "urun" });
});

it("tek sipariş 50 komutu aşarsa tüm kalemleri aynı işlemdedir", async () => {
  const once = deneme.gruplar;
  await yaz([siparis("uzun", 52)]);
  expect(deneme.gruplar - once).toBe(1);
});

function istemci() {
  const qc = new QueryClient();
  qc.setQueryData(["orders"], { errors: [], orders: [{ id: "ty-75", platform: "trendyol", orderNumber: "75",
    date: Date.now(), status: "Picking", items: [] }] });
  qc.setQueryData(["match-products"], []);
  qc.setQueryData(["rules"], {});
  qc.setQueryData(["settings"], {});
  return qc;
}
it("yenilenmemiş sipariş masaüstündeki verinin üzerine yazılamaz", async () => {
  const qc = istemci();
  await qc.invalidateQueries({ queryKey: ["orders"] });
  const once = deneme.gruplar;
  await esitle(qc, { zorla: true });
  expect(deneme.gruplar).toBe(once);
});
it("aynı oturumdaki eski veri de finans geçmişine geri gönderilmez", async () => {
  const qc = istemci();
  qc.setQueryData(["orders"], qc.getQueryData(["orders"]), { updatedAt: Date.now() - 610_000 });
  const once = deneme.gruplar;
  await esitle(qc, { zorla: true });
  expect(deneme.gruplar).toBe(once);
});

it("raporlardan yapılan yazımın hatası çağırana döner", async () => {
  deneme.hata = true;
  try { await expect(esitle(istemci(), { zorla: true })).rejects.toThrow("bağlantı kesildi"); }
  finally { deneme.hata = false; }
});
it("bağlantı kopması boş sipariş listesi olarak kaydedilmez, geçerli boş sonuç ise kabul edilir", async () => {
  const qc = istemci();
  const once = qc.getQueryData(["orders"]);
  deneme.baglanti = false;
  try {
    await expect(qc.fetchQuery({ queryKey: ["orders"], queryFn: al })).rejects.toThrow();
    expect(qc.getQueryData(["orders"])).toBe(once);
    deneme.satir = true;
    expect(await al()).toMatchObject({ orders: [{ id: "m1" }], errors: [expect.stringContaining("Trendyol")] });
  } finally { deneme.baglanti = true; deneme.satir = false; }
  expect(await qc.fetchQuery({ queryKey: ["orders"], queryFn: al })).toEqual({ orders: [], errors: [] });
});
