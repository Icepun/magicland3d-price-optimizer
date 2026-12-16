import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const tmp = mkdtempSync(path.join(tmpdir(), "hub-filament-test-"));
process.env.DATABASE_URL = "file:" + path.join(tmp, "stok.db").replace(/\\/g, "/");
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.TURSO_REPLICA_PATH;
process.env.MLHUB_ROUTE_CACHE_DIR = path.join(tmp, "cache");

// Telefonun SQL ifadelerini ağ yerine aynı geçici libSQL üzerinde atomik çalıştır.
type Ifade = { sql: string; args: (string | number | null)[] };
const yaz = vi.hoisted(() => vi.fn());
vi.mock("@/lib/turso", () => ({ writeBatch: yaz }));
const telefonModul = "../../../../mobile/src/lib/db/spools";
const telefon: {
  consumeSpool(id: string, grams: number): Promise<number>;
  updateSpool(id: string, data: object, onceki: object): Promise<void>;
} =
  await import(/* @vite-ignore */ telefonModul);
const { prisma: db } = await import("@/lib/prisma");
const { ensureRuntimeSchema } = await import("@/lib/runtime-schema");
const { POST: consume } = await import("./[id]/consume/route");
const { PATCH: edit } = await import("./[id]/route");
const { GET: tuketim } = await import("./tuketim/route");
const { GET: queue } = await import("../planner/queue/route");

beforeAll(async () => {
  await ensureRuntimeSchema();
  yaz.mockImplementation((stmts: Ifade[]) => db.$transaction(async tx => {
    const results = [];
    for (const { sql, args } of stmts) {
      if (/^\s*SELECT/i.test(sql)) results.push({ rows: await tx.$queryRawUnsafe(sql, ...args) });
      else results.push({ rowsAffected: await tx.$executeRawUnsafe(sql, ...args), rows: [] });
    }
    return results;
  }));
}, 30_000);

afterAll(async () => {
  await db.$disconnect();
  rmSync(tmp, { recursive: true, force: true });
});

function api(id: string, grams: number) {
  return consume(new NextRequest("http://localhost/api/spools/" + id + "/consume", {
    method: "POST", body: JSON.stringify({ grams }),
  }), { params: Promise.resolve({ id }) });
}

const newSpool = (id: string) => db.filamentSpool.create({
  data: { id, name: id, remainingGrams: 100, totalGrams: 100 },
});

describe("ortak makara stoğu", () => {
  it("100 gramdan eşzamanlı iki 60 g düşümde geçmişe 120 g yazmaz", async () => {
    const { id } = await newSpool("ortak");
    const results = await Promise.all([api(id, 60), api(id, 60)]);
    expect(results.map(r => r.status)).toEqual([200, 200]);
    expect((await db.filamentUsage.findMany({ where: { spoolId: id } })).map(r => r.grams).sort()).toEqual([40, 60]);
    expect((await api(id, 1)).status).toBe(409);
    expect(await db.filamentUsage.count({ where: { spoolId: id } })).toBe(2);
  });

  it("telefon yalnız kalan gramı kaydeder ve silinmiş makaraya kayıt açmaz", async () => {
    const { id } = await newSpool("mobil");
    await api(id, 75);
    const before = await db.filamentSpool.findUniqueOrThrow({ where: { id } });
    expect(await telefon.consumeSpool(id, 50)).toBe(0);
    const after = await db.filamentSpool.findUniqueOrThrow({ where: { id } });
    expect(after.openedAt).toEqual(before.openedAt);
    expect((await db.filamentUsage.aggregate({ where: { spoolId: id }, _sum: { grams: true } }))._sum.grams).toBe(100);
    await expect(telefon.consumeSpool("yok", 50)).rejects.toThrow();
    expect(await db.filamentUsage.count({ where: { spoolId: "yok" } })).toBe(0);
    await expect(telefon.consumeSpool(id, -10)).rejects.toThrow();
    await expect(telefon.consumeSpool(id, 1)).rejects.toThrow();
  });

  it("başka cihazın tüketimi eski düzenleme formuyla geri alınmaz", async () => {
    const { id } = await newSpool("eski");
    await telefon.consumeSpool(id, 35);
    const res = await edit(new NextRequest("http://localhost/api/spools/" + id, {
      method: "PATCH", body: JSON.stringify({ remainingGrams: 100, expectedRemainingGrams: 100 }),
    }), { params: Promise.resolve({ id }) });
    expect(res.status).toBe(409);
    expect((await db.filamentSpool.findUniqueOrThrow({ where: { id } })).remainingGrams).toBe(65);
  });

  it("mobil düzenleme masaüstünün düşümünü geri alamaz, yanlış renk izlemeye açılmaz", async () => {
    const eski = await newSpool("telefon-form");
    const yeni = { ...eski, colorKey: "mor", colorName: "Mor" };
    await api(eski.id, 12.5);
    await expect(telefon.updateSpool(eski.id, yeni, eski)).rejects.toThrow();
    const simdi = await db.filamentSpool.findUniqueOrThrow({ where: { id: eski.id } });
    expect(simdi.remainingGrams).toBe(87.5);
    expect(await db.appSetting.findUnique({ where: { key: "filamentWatch:PLA__mor" } })).toBeNull();
    await telefon.updateSpool(eski.id, { ...yeni, remainingGrams: 87.5 }, simdi);
    expect(await db.appSetting.findUnique({ where: { key: "filamentWatch:PLA__mor" } })).not.toBeNull();
  });

  it("dolu ama açılmış makara ad değişince tekrar kapalı sayılmaz", async () => {
    const { id } = await newSpool("acik");
    const acilis = new Date("2026-11-01T10:00:00Z");
    await db.filamentSpool.update({ where: { id }, data: { openedAt: acilis } });
    const res = await edit(new NextRequest("http://localhost/api/spools/" + id, {
      method: "PATCH", body: JSON.stringify({ name: "Yeni ad", remainingGrams: 100, expectedRemainingGrams: 100 }),
    }), { params: Promise.resolve({ id }) });
    expect(res.status).toBe(200);
    expect((await db.filamentSpool.findUniqueOrThrow({ where: { id } })).openedAt).toEqual(acilis);
  });

  it("stok yazımı başarısızsa iki cihazda da geçmiş kaydı geri alınır", async () => {
    const { id } = await newSpool("zorla");
    await db.$executeRawUnsafe(`CREATE TRIGGER red BEFORE UPDATE ON FilamentSpool
      WHEN OLD.id = 'zorla' BEGIN SELECT RAISE(ABORT, 'test'); END`);
    try {
      expect((await api(id, 50)).ok).toBe(false);
      await expect(telefon.consumeSpool(id, 50)).rejects.toThrow();
      expect(await db.filamentUsage.count({ where: { spoolId: id } })).toBe(0);
      expect((await db.filamentSpool.findUniqueOrThrow({ where: { id } })).remainingGrams).toBe(100);
    } finally {
      await db.$executeRawUnsafe("DROP TRIGGER red");
    }
  });

  it("stok değiştiğinde 20 saniye beklemeden kuyruğa yansır", async () => {
    const { id } = await newSpool("kuyruk");
    const oku = async () => {
      const res = await queue(new NextRequest("http://localhost/api/planner/queue?target=4"));
      expect(res.status).toBe(200);
      return (await res.json()).filament.remainingGrams;
    };
    const before = await oku();
    expect((await api(id, 30)).status).toBe(200);
    expect(await oku()).toBe(before - 30);
  });
});

it("satış tahmini manuel kalemleri ve ek renkleri sayar, iptali ve eski dönemi dışlar", async () => {
  const gun = (n: number) => new Date(Date.now() - n * 86_400_000);
  const productId = "yeni";
  await db.product.create({ data: {
    id: productId, barcode: productId, name: "Test", sku: productId, categoryName: "Test", currentSalePrice: 1,
    cost: { create: { filamentWeight: 40, wasteRate: 0.1, ekFilamentlerJson: '[{"filamentTypeId":"k","gram":10}]' } },
  } });
  await db.orderItemSnapshot.create({ data: {
    id: "k1", platform: "shopify", externalOrderId: "s1", lineIndex: 0, orderedAt: gun(30),
    productId, productName: "Test", quantity: 1, unitPriceKurus: 100, lineRevenueKurus: 100,
    statusKind: "delivered", syncedAt: new Date(),
  } });
  for (const i of [1, 2, 40]) {
    await db.manualOrder.create({ data: {
      orderNumber: "m" + i, mode: "normal", orderedAt: gun(i), statusKind: i === 2 ? "cancelled" : "delivered",
      revenueKurus: 100, netRevenueKurus: 100, totalCostKurus: 0, inputVatCreditKurus: 0,
      itemsJson: JSON.stringify({ items: [{ productId, quantity: 2 }, { productId: "gram-yok", quantity: 4 }] }),
      breakdownJson: "{}",
    } });
  }
  const oku = () => tuketim(new NextRequest("http://localhost/api/spools/tuketim"));
  const res = await oku();
  expect(res.status).toBe(200);
  const sonuc = await res.json();
  expect(sonuc.toplamGram).toBeCloseTo(165);
  expect(sonuc.gramsizAdet).toBe(4);
  expect(sonuc.olculenGun).toBe(30);

  // Reçete değişikliği satış önbelleği doluyken de yansımalı.
  await db.productCost.update({ where: { productId }, data: { filamentWeight: 90 } });
  expect((await (await oku()).json()).toplamGram).toBeCloseTo(330);
  // Diğer cihazdan iptal geldikten sonra Yenile, eski satışları beklememeli.
  await db.manualOrder.update({ where: { orderNumber: "m1" }, data: { statusKind: "cancelled" } });
  const yenile = await tuketim(new NextRequest("http://localhost/api/spools/tuketim?fresh=1"));
  expect((await yenile.json()).toplamGram).toBeCloseTo(110);
});
