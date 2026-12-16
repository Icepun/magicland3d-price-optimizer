import { createClient } from "@libsql/client";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { fiyatGecmisiSql } from "@/core/price-history";

// Masaüstünün libSQL adaptörü ve mobil sorgular aynı yerel dosyaya bakar.
const dir = mkdtempSync(path.join(tmpdir(), "hub-price-history-"));
const url = "file:" + path.join(dir, "test.db").replaceAll("\\", "/");
process.env.DATABASE_URL = url;
process.env.TURSO_DATABASE_URL = url;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.TURSO_REPLICA_PATH;
const client = createClient({ url });
vi.mock("@/lib/turso", () => ({
  query: async (sql: string, args: Array<string | number>) => (await client.execute({ sql, args })).rows,
}));

const id = "ürün'1";
const gun = 86_400_000;
const once = Date.now() - 2 * gun;
let db: typeof import("./prisma").prisma;
let panel: typeof import("../app/api/dashboard/price-changes/route").GET;
let detay: typeof import("../app/api/products/[id]/price-history/route").GET;
let mobil: (id: string) => Promise<{ id: string; changedAt: number }[]>;

beforeAll(async () => {
  ({ prisma: db } = await import("./prisma"));
  await (await import("./runtime-schema")).ensureRuntimeSchema();
  await db.product.create({ data: {
    id, name: "Deneme", barcode: "bc", sku: "s", categoryName: "K", currentSalePrice: 130,
  } });
  ({ GET: panel } = await import("../app/api/dashboard/price-changes/route"));
  ({ GET: detay } = await import("../app/api/products/[id]/price-history/route"));
  const yol = "../../mobile/src/lib/db/products";
  ({ getPriceHistory: mobil } = await import(yol));
});
beforeEach(async () => { await db.priceHistory.deleteMany(); });
afterAll(async () => {
  await db?.$disconnect();
  client.close();
});

const ekle = (key: string, at: string | number, oldPrice = 110, newPrice = 130) => ({
  sql: "INSERT INTO PriceHistory(id,productId,oldPrice,newPrice,changeSource,changedAt,note) VALUES (?,?,?,?,'manual',?,?)",
  args: [key, id, oldPrice, newPrice, at, "test " + key],
});
const liste = (query: string) => detay(new NextRequest("http://localhost/test?" + query), { params: Promise.resolve({ id }) });
const kart = async () => {
  const res = await panel(new NextRequest("http://localhost/test?days=30&fresh=1"));
  expect(res.status).toBe(200);
  return res.json();
};

it("sayı, ISO ve SQLite tarihi aynı döneme ve kronolojiye girer, eski metin elenir", async () => {
  const saat = Math.floor(once / 1000) * 1000;
  await client.batch([
    ekle("eski", new Date(saat - 400 * gun).toISOString()),
    ekle("son", saat + 900, 120, 130),
    ekle("orta", new Date(saat + 500).toISOString(), 100, 120),
    ekle("ilk", new Date(saat).toISOString().slice(0, 19).replace("T", " "), 90, 100),
  ], "write");
  const rows = await (await liste("days=365&limit=300")).json();
  expect(rows.map((r: { id: string }) => r.id)).toEqual(["ilk", "orta", "son"]);
  expect(rows[2]).toEqual({
    id: "son", productId: id, changeSource: "manual", oldPrice: 120, newPrice: 130,
    changedAt: new Date(saat + 900).toISOString(), note: "test son",
  });
  expect((await mobil(id)).map(r => r.id)).toEqual(["son", "orta", "ilk", "eski"]);
  const body = await kart();
  expect(body.totalChanges).toBe(3);
  expect(body.recent[0]).toMatchObject({ firstPrice: 90, lastPrice: 130, changeCount: 3 });
});

it("aynı damgada her iki cihaz son 20 hareketi aynı kimliklerle seçer", async () => {
  const keys = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, "0"));
  await client.batch([...keys].reverse().map((key, i) => ekle(key, i % 2 ? new Date(once).toISOString() : once)), "write");
  const rows = await (await liste("limit=20")).json();
  expect(rows.map((r: { id: string }) => r.id)).toEqual(keys.slice(-20));
  const phone = await mobil(id);
  expect(phone.map(r => r.id)).toEqual(keys.slice(-20).reverse());
  expect(phone[0].changedAt).toBe(once);
});

it.each(["days=0", "days=abc", "limit=-1", "limit=1.5"])("geçersiz değer sorguyu sınırsız yapmaz (%s)", async query => {
  expect((await liste(query)).status).toBe(400);
});

it.each([true, false])("ürün geçmişinde tablo taraması ve ek sıralama yok (süreli %s)", async donemli => {
  const result = await client.execute({
    sql: "EXPLAIN QUERY PLAN " + fiyatGecmisiSql(donemli),
    args: donemli ? [id, once, 300] : [id, 20],
  });
  const plan = result.rows.map(r => r.detail).join("\n");
  expect(plan).toContain("PriceHistory_product_time_id_idx");
  expect(plan).not.toMatch(/SCAN PriceHistory|TEMP B-TREE/);
});

it("dönemde hareket yoksa toplamlar sıfırdır", async () => {
  expect(await kart()).toMatchObject({ totalChanges: 0, productsAffected: 0, recent: [] });
});
