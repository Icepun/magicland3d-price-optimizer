import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { kargoBaglamiYaz } from "@/core/siparis-kargo";

const cache = vi.hoisted(() => ({ iade: 150 }));
vi.mock("@/lib/api/orders", () => ({
  isCancelledOrder: () => true, isIncompleteOrder: () => false, isUnknownStatusOrder: () => false,
}));
vi.mock("@/lib/order-profit", () => ({
  getProductMap: () => new Map(),
  computeOrderProfit: () => ({
    profit: 0, revenue: 0, partial: false,
    dokum: { iade: { loss: cache.iade, inputVatCredit: 30 } },
  }),
}));
vi.mock("@/lib/db/finance", async () => {
  const mod = "../../mobile/src/lib/db/finance";
  return import(/* @vite-ignore */ mod);
});

const dir = mkdtempSync(path.join(tmpdir(), "magicland-desi-"));
process.env.DATABASE_URL = `file:${path.join(dir, "test.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

let db: typeof import("@/lib/prisma").prisma;
let finance: typeof import("./order-finance-snapshots");
let denetim: typeof import("./kargo-denetim").kargoDenetimiHesapla;
type Statement = { sql: string; args: unknown[] };
let sync: (orders: unknown[]) => Promise<void>;
let writes = 0;

// Aynı geçici SQLite üzerinde mobilin gerçek sorgularını, ardından masaüstü okuyucusunu çalıştır.
vi.mock("@/lib/db/schema", () => ({ ensureFinanceSchema: async () => {}, ensureManualOrderSchema: async () => {} }));
vi.mock("@/lib/turso", () => ({
  query: (sql: string, args: unknown[] = []) => db.$queryRawUnsafe(sql, ...args),
  execute: (sql: string, args: unknown[] = []) => db.$executeRawUnsafe(sql, ...args),
  writeBatch: async (batch: Statement[]) => {
    for (const { sql, args } of batch) {
      await db.$executeRawUnsafe(sql, ...args);
      writes++;
    }
  },
}));

beforeAll(async () => {
  ({ prisma: db } = await import("./prisma"));
  await (await import("./runtime-schema")).ensureRuntimeSchema();
  finance = await import("./order-finance-snapshots");
  ({ kargoDenetimiHesapla: denetim } = await import("./kargo-denetim"));
  const mod = "../../mobile/src/lib/db/finance";
  ({ syncOrderFinanceSnapshots: sync } = await import(/* @vite-ignore */ mod));
  await db.appSetting.create({ data: { key: "vatRate", value: "20" } });
  await db.product.create({ data: {
    id: "p", barcode: "TEST", sku: "TEST", name: "Deneme", categoryName: "Dekor",
    currentSalePrice: 300, desi: 2, commissionRate: 0.2,
  } });
  await db.productCost.create({ data: { productId: "p", costMode: "manual", manualCost: 40, totalCost: 40 } });
}, 60_000);
afterAll(async () => {
  await db?.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const cargoContext = kargoBaglamiYaz({ baremTutari: 600, iadeKutusu: { adet: 1, desi: 2, bilinmeyenAdet: 0 } });
const base = {
  platform: "trendyol", externalOrderId: "ty-1", orderNumber: "S1", orderedAt: "2026-11-05T09:00:00.000Z",
  revenue: 300, profit: 80, profitPartial: false, profitSource: "platform", statusKind: "active", currency: "TRY",
  estimatedCommission: 60, actualCommission: 60, cargo: 120, actualFees: 120, inputVatCredit: 30, outputVat: 50,
  items: [{ productId: "p", productName: "Deneme", unitPrice: 300, quantity: 1, commissionRate: 0.2 }],
  cargoContext,
};
const faturala = (externalOrderId: string, orderNumber: string, chargedDesi: number | null = 4) =>
  db.platformOrderFinancial.create({ data: {
    platform: "trendyol", externalOrderId, orderNumber, chargedDesi, cargoKurus: 20000,
    grossRevenueKurus: 30000, commissionKurus: 6000, sellerRevenueKurus: 24000,
  } });
const oku = (id: string) => db.orderFinanceSnapshot.findFirstOrThrow({ where: { externalOrderId: id } });

it("telefonun ilk paket bilgisi masaüstüne geçer, geç gelen dönüş faturası tek kez düşülür", async () => {
  await sync([base]);
  const ilk = await oku(base.externalOrderId);
  expect(finance.kargoBaglamiOku(ilk.cargoContext)?.iadeKutusu).toEqual({ adet: 1, desi: 2, bilinmeyenAdet: 0 });
  const iadeli = { ...base, actualFees: 180, profit: 30, inputVatCredit: 40 };
  await sync([iadeli]);
  const once = writes;
  await sync([iadeli]);
  expect(writes).toBe(once);
  expect(await oku(base.externalOrderId)).toMatchObject({
    profitKurus: 3000, cargoKurus: 12000, actualFeesKurus: 18000, inputVatCreditKurus: 4000,
  });
  const tam = { ...base, externalOrderId: "ty-2", orderNumber: "S2", statusKind: "cancelled",
    cargoContext: null, returnLoss: { loss: 150, inputVatCredit: 30 } };
  await sync([tam]);
  expect(await oku("ty-2")).toMatchObject({ returnLossKurus: 15000, returnLossVatKurus: 3000 });
  await sync([{ ...tam, returnLoss: { loss: 160, inputVatCredit: 32 } }]);
  expect(await oku("ty-2")).toMatchObject({ returnLossKurus: 16000, returnLossVatKurus: 3200 });
});

it("yeniden hesapta desi korunur, gidiş ve dönüş ayrı işlenir", async () => {
  const id = "ty-3";
  await sync([{ ...base, externalOrderId: id, orderNumber: "S3" }]);
  const options = { yalnizSiparisler: [{ platform: "trendyol", externalOrderId: id }] };
  await finance.recalculateFinanceMonths(["2026-11"], options);
  const ilk = await oku(id);
  expect(ilk.cargoKurus).toBe(12864); // 4 desilik paket, KDV dahil 128,64 TL.
  await faturala(id, "S3");
  await finance.recalculateFinanceMonths(["2026-11"], options);
  const gidis = await oku(id);
  await db.platformOrderFinancial.updateMany({ where: { externalOrderId: id }, data: { returnCargoKurus: 6000 } });
  await finance.recalculateFinanceMonths(["2026-11"], options);
  const son = await oku(id);
  expect(son.cargoKurus).toBe(20000);
  expect(son.actualFeesKurus).toBe(26000);
  expect(gidis.profitKurus! - son.profitKurus!).toBe(5000);
  expect(son.inputVatCreditKurus! - gidis.inputVatCreditKurus!).toBe(1000);
  expect(son.returnLossKurus).toBeNull();
});

it("denetimde ilk kutu, belirsiz iade ve bölünmüş paketler yanlış itiraz üretmez", async () => {
  const siparis = (id: string, no: string, context: string | null) => ({
    ...base, externalOrderId: id, orderNumber: no, cargoContext: context,
  });
  await sync([
    siparis("ty-4", "S4", cargoContext), siparis("ty-5", "S5", '{"baremTutari":600}'),
    siparis("ty-6", "S6", null), siparis("ty-7", "S6", null),
    siparis("ty-8", "S8", null), siparis("ty-9", "S9", cargoContext),
    siparis("ty-10", "S10", kargoBaglamiYaz({ iadeKutusu: { adet: 1, desi: 0, bilinmeyenAdet: 1 } })),
  ]);
  for (const n of [4, 5, 6, 8, 10]) await faturala("fatura-" + n, "S" + n);
  await faturala("fatura-8-ek", "S8", null);
  await faturala("ty-9", "S9", 6);
  const rapor = await denetim(5000);
  expect(rapor.fazlaDesi.map(s => [s.orderNumber, s.bizimDesi, s.kesilenDesi])).toEqual([["S9", 4, 6]]);
});

it("kâr toplamı sabit kaldığında da güncellenen tam iade tutarı telefondan yazılır", async () => {
  const mod = "../../mobile/src/lib/finance-sync";
  const { syncFinanceFromCache } = await import(/* @vite-ignore */ mod);
  const orders = [{ id: "ty-42", orderNumber: "42", platform: "trendyol",
    date: Date.parse(base.orderedAt), items: base.items.map(it => ({ ...it, name: it.productName })), status: "Returned" }];
  const qc = {
    getQueryState: () => ({ status: "success", fetchStatus: "idle", dataUpdatedAt: Date.now() }),
    getQueryData: ([k]: string[]) => k === "orders" ? { orders } : k === "match-products" ? [] : {},
    invalidateQueries: vi.fn(),
  };
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await syncFinanceFromCache(qc);
    expect((await oku("ty-42")).returnLossKurus).toBe(15000);
    clock.mockReturnValue(now + 610_000);
    cache.iade = 164;
    await syncFinanceFromCache(qc);
    expect((await oku("ty-42")).returnLossKurus).toBe(16400);
  } finally {
    clock.mockRestore();
  }
});
