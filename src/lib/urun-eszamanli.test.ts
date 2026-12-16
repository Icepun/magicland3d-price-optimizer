import { createClient, type InStatement } from "@libsql/client";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";

// İki tarafın gerçek yazma kodu aynı yalıtılmış dosyayı kullanır. Telefonun yalnız
// HTTP taşımasını değiştir. Masaüstünde doğrudan libSQL toplu yazma yolu çalışır.
const dosya = path.join(mkdtempSync(path.join(tmpdir(), "hub-parallel-")), "test.db").replaceAll("\\", "/");
const url = "file:" + dosya;
process.env.DATABASE_URL = url;
process.env.TURSO_DATABASE_URL = url;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.TURSO_REPLICA_PATH;
const telefonDb = createClient({ url });
let yanitiKes = false;
vi.mock("@/lib/turso", () => ({
  writeBatch: async (ifadeler: InStatement[]) => {
    const sonuc = await telefonDb.batch(ifadeler, "write");
    if (yanitiKes) {
      yanitiKes = false;
      throw new Error("İşlem tamamlandı, yanıt kayboldu");
    }
    return sonuc;
  },
}));

const id = "es-zamanli";
let telefon: {
  adjustProductStock: (id: string, delta: number) => Promise<number>;
  setProductAlias: (id: string, alias: string, expected: string | null) => Promise<{alias: string | null; cakisma: boolean}>;
};
let patch: typeof import("@/app/api/products/[id]/route").PATCH;
let db: typeof import("./prisma").prisma;
beforeAll(async () => {
  const yol = "../../mobile/src/lib/db/products";
  telefon = await import(/* @vite-ignore */ yol);
  ({ prisma: db } = await import("./prisma"));
  await (await import("./runtime-schema")).ensureRuntimeSchema();
  ({ PATCH: patch } = await import("@/app/api/products/[id]/route"));
  await db.product.create({ data: {
    id, barcode: "p", sku: "p", name: "Deneme", categoryName: "Model", currentSalePrice: 10,
  } });
});
beforeEach(async () => {
  yanitiKes = false;
  await db.stockOperation.deleteMany();
  await db.product.update({ where: { id }, data: { alias: null, stock: 50 } });
});
afterAll(async () => { telefonDb.close(); await db?.$disconnect(); });

const masaustu = (body: object) => patch(new NextRequest("http://localhost/api/products/" + id, {
  method: "PATCH", body: JSON.stringify(body),
}), { params: Promise.resolve({ id }) });
const oku = () => db.product.findUniqueOrThrow({ where: { id }, select: { alias: true, stock: true } });

it("eşzamanlı 20 masaüstü artışı ve 20 telefon azalışı eksiksiz işlenir", async () => {
  for (let i = 0; i < 20; i++) {
    const [r] = await Promise.all([
      masaustu({ operationId: randomUUID(), stockDelta: 2 }),
      telefon.adjustProductStock(id, -1),
    ]);
    expect(r.status).toBe(200);
  }
  expect((await oku()).stock).toBe(70);
  expect(await db.stockOperation.count({ where: { applied: true } })).toBe(40);
});

it("telefonun yanıtı kaybolunca bile eski masaüstü girişi mobil değişikliği ezmez", async () => {
  yanitiKes = true;
  expect(await telefon.adjustProductStock(id, -3)).toBe(47);
  const r = await masaustu({ operationId: randomUUID(), stock: 60, expectedStock: 50 });
  expect(r.status).toBe(409);
  expect(await r.json()).toMatchObject({ stock: 47, code: "STOCK_CONFLICT" });
  expect((await oku()).stock).toBe(47);
  expect(await db.stockOperation.count({ where: { applied: true } })).toBe(1);
});

it("takma ad iki yönde karşılaştırılır, stok değişikliği adı engellemez", async () => {
  expect(await telefon.setProductAlias(id, "  İlk  ", null)).toEqual({ alias: "İlk", cakisma: false });
  expect((await masaustu({ expectedAlias: null, alias: "Eski" })).status).toBe(409);
  expect((await masaustu({ expectedAlias: "İlk", alias: "İkinci" })).status).toBe(200);
  expect(await telefon.setProductAlias(id, "Geç", "İlk")).toEqual({ alias: "İkinci", cakisma: true });
  await masaustu({ operationId: randomUUID(), stockDelta: 3 });
  expect(await telefon.setProductAlias(id, "", "İkinci")).toEqual({ alias: null, cakisma: false });
  expect(await oku()).toEqual({ stock: 53, alias: null });
});
