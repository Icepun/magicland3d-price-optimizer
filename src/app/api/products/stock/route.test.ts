import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { QueryClient } from "@tanstack/react-query";
import { refreshChangedStocks } from "@/lib/products-cache";
import { stokSorgusu, type StokSayfasi } from "@/core/stock-sync";

const temp = mkdtempSync(path.join(tmpdir(), "hub-stock-"));
process.env.DATABASE_URL = `file:${path.join(temp, "test.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
let db: typeof import("@/lib/prisma").prisma;
let oku: typeof import("./route").GET;
let yaz: typeof import("../[id]/route").PATCH;

beforeAll(async () => {
  ({ prisma: db } = await import("@/lib/prisma"));
  await (await import("@/lib/runtime-schema")).ensureRuntimeSchema();
  ({ GET: oku } = await import("./route"));
  ({ PATCH: yaz } = await import("../[id]/route"));
});
beforeEach(async () => {
  await db.stockOperation.deleteMany();
  await db.product.deleteMany();
});
afterEach(() => vi.unstubAllGlobals());
afterAll(async () => { await db.$disconnect(); });

const an = Date.now() - 60_000;
const bas = an - 30_000;
const get = (url: string) => oku(new NextRequest(new URL(url, "http://localhost")));
const patch = (id: string, body: unknown) => yaz(
  new NextRequest("http://localhost/api/products/" + id, { method: "PATCH", body: JSON.stringify(body) }),
  { params: Promise.resolve({ id }) },
);

async function ekle(n: number) {
  // Üç tarih biçimi ve tek milisaniye. Kimliklerde URL'de kaçırılması gereken karakterler de var.
  await db.$executeRawUnsafe(`WITH RECURSIVE seri(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seri WHERE i < ?)
    INSERT INTO Product(id,barcode,sku,name,categoryName,currentSalePrice,stock,createdAt,updatedAt)
    SELECT 'ürün #&+' || i, 'b' || i, 's', 'ad', 'k', 1, i, ?,
    CASE i % 3 WHEN 0 THEN ? WHEN 1 THEN ? ELSE ? END FROM seri`,
  n, an, an, new Date(an).toISOString(), new Date(an).toISOString().replace("Z", "+00:00"));
}

describe("stok okuması", () => {
  it.each([1000, 1001, 5001])("%i eşzamanlı değişikliği ve tam dolu son sayfayı eksiksiz işler", async n => {
    await ekle(n);
    const qc = new QueryClient();
    const liste = Array.from({ length: n }, (_, i) => ({ id: "ürün #&+" + (i + 1), stock: -1 }));
    qc.setQueryData(["products", "active"], liste);
    const sayfalar: StokSayfasi[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      const res = await get(url);
      sayfalar.push(await res.clone().json());
      return res;
    });
    expect(await refreshChangedStocks(qc, bas)).toBe(n);
    expect(sayfalar).toHaveLength(Math.ceil(n / 1000));
    expect(new Set(sayfalar.map(s => s.now)).size).toBe(1);
    expect(sayfalar.flatMap(s => s.items)).toHaveLength(n);
    expect(sayfalar.every(s => s.items.length <= 1000)).toBe(true);
    const sonuc = qc.getQueryData<typeof liste>(["products", "active"])!;
    expect(sonuc.every((p, i) => p.stock === i + 1)).toBe(true);
    expect(await refreshChangedStocks(qc, bas)).toBe(0);
  });

  it("yarıda kesilen ikinci sayfa ne listeyi ne işareti ilerletir", async () => {
    await ekle(1001);
    const qc = new QueryClient();
    qc.setQueryData(["product", "ürün #&+1"], { id: "ürün #&+1", stock: 30 });
    let kes = true;
    vi.stubGlobal("fetch", (url: string) => kes && url.includes("afterId")
      ? new Response("", { status: 503 }) : get(url));
    const ilk = refreshChangedStocks(qc, bas);
    expect(refreshChangedStocks(qc, bas)).toBe(ilk);
    expect(await ilk).toBe(0);
    expect(qc.getQueryData(["product", "ürün #&+1"])).toMatchObject({ stock: 30 });
    kes = false;
    expect(await refreshChangedStocks(qc, Date.now())).toBe(1001);
    expect(qc.getQueryData(["product", "ürün #&+1"])).toMatchObject({ stock: 1 });
  });

  it("üst sınırdan sonraki değişikliği sonraki tura bırakır ve bozuk imleci reddeder", async () => {
    await ekle(2);
    await db.$executeRawUnsafe("UPDATE Product SET updatedAt=? WHERE stock=2", an + 1);
    const ilk = await get(`/api/products/stock?since=${bas}&until=${an}`);
    expect((await ilk.json()).items).toEqual([{ id: "ürün #&+1", stock: 1 }]);
    const sonra = await get(`/api/products/stock?since=${an + 1}`);
    expect((await sonra.json()).items).toEqual([{ id: "ürün #&+2", stock: 2 }]);
    expect((await get(`/api/products/stock?since=${bas}&afterId=abc`)).status).toBe(400);
  });

  it("ilk sayfa ve devam sorgusu ifade indeksini kullanır", async () => {
    for (const imlec of [undefined, { id: "abc", ms: an }]) {
      const { sql, args } = stokSorgusu(bas, Date.now(), imlec);
      const plan = await db.$queryRawUnsafe<{ detail: string }[]>("EXPLAIN QUERY PLAN " + sql, ...args);
      expect(plan.map(p => p.detail).join()).toMatch(/SEARCH Product USING INDEX Product_stockTime_id_idx/);
      expect(plan.some(p => p.detail.includes("TEMP B-TREE"))).toBe(false);
    }
  });
});

describe("işlem kimliğiyle stok yazımı", () => {
  const id = "ürün #&+1";
  it("eşzamanlı iki aynı PATCH bir artış uygular, tekrarlar diğer cihazın değişikliğini korur", async () => {
    await ekle(1);
    const operationId = randomUUID();
    const body = { operationId, stockDelta: 1 };
    const yanitlar = await Promise.all([patch(id, body), patch(id, body)]);
    for (const r of yanitlar) expect(await r.json()).toMatchObject({ stock: 2, operationId });
    await db.product.update({ where: { id }, data: { stock: 7 } });
    expect(await (await patch(id, body)).json()).toMatchObject({ stock: 7 });
    const durum = await get("/api/products/stock?" + new URLSearchParams({ id, operationId }));
    expect(await durum.json()).toEqual({ id, stock: 7, applied: true });
    expect(await db.stockOperation.count()).toBe(1);
  });

  it("iki açık ekrandaki elle girişlerden yalnızca biri kaydedilir", async () => {
    await ekle(1);
    const yanitlar = await Promise.all([4, 7].map(stock =>
      patch(id, { stock, operationId: randomUUID(), expectedStock: 1 })));
    expect(yanitlar.map(r => r.status).sort()).toEqual([200, 409]);
    const kazanan = await yanitlar.find(r => r.ok)!.json();
    const itiraz = await yanitlar.find(r => !r.ok)!.json();
    expect(itiraz).toMatchObject({ id, code: "STOCK_CONFLICT", stock: kazanan.stock });
    expect((await db.product.findUniqueOrThrow({ where: { id } })).stock).toBe(kazanan.stock);
  });

  it("telefonun farkı geri almayı engeller, aynı işlem eski değere dönünce de uygulanmaz", async () => {
    await ekle(1);
    const ata = { stock: 12, operationId: randomUUID(), expectedStock: 1 };
    expect((await patch(id, ata)).status).toBe(200);
    const fark = async (stockDelta: number) => patch(id, { stockDelta, operationId: randomUUID() });
    await fark(-2);
    expect(await (await patch(id, ata)).json()).toMatchObject({ stock: 10 });
    const geriAl = { stock: 1, operationId: randomUUID(), expectedStock: 12 };
    expect((await patch(id, geriAl)).status).toBe(409);
    const durum = await get("/api/products/stock?" + new URLSearchParams({ id, operationId: geriAl.operationId }));
    expect(await durum.json()).toMatchObject({ stock: 10, applied: false, code: "STOCK_CONFLICT" });
    await fark(2);
    expect((await patch(id, geriAl)).status).toBe(409);
    expect((await patch(id, { ...geriAl, operationId: randomUUID() })).status).toBe(200);
    expect((await patch(id, { ...ata, expectedStock: 2 })).status).toBe(409);
  });

  it("takma ad çakışmasında güncel isim döner, stok değişimi isim kaydını engellemez", async () => {
    await ekle(1);
    await patch(id, { operationId: randomUUID(), stockDelta: 2 });
    const body = { alias: "Mavi", expectedAlias: null };
    expect((await patch(id, body)).status).toBe(200);
    expect((await patch(id, body)).status).toBe(200);
    const eski = await patch(id, { alias: "Kırmızı", expectedAlias: null });
    expect(eski.status).toBe(409);
    expect(await eski.json()).toMatchObject({ code: "ALIAS_CONFLICT", alias: "Mavi" });
    expect(await db.product.findUniqueOrThrow({ where: { id } })).toMatchObject({ stock: 3, alias: "Mavi" });
    expect((await patch(id, { alias: null, expectedAlias: "Mavi" })).status).toBe(200);
  });

  it("beklenen değer geçersiz veya istek karışıksa koşulsuz yazım yoluna düşmez", async () => {
    await ekle(1);
    for (const body of [{ expectedStock: 1, stock: 4 }, { expectedAlias: null, alias: "x", stock: 4 },
      { operationId: randomUUID(), expectedStock: -1, stock: 4 }]) {
      expect((await patch(id, body)).status).toBe(400);
    }
    expect(await db.product.findUniqueOrThrow({ where: { id } })).toMatchObject({ stock: 1, alias: null });
  });

  it("aynı kimlikle farklı ürün, tutar veya işlem türü gönderilemez", async () => {
    await ekle(2);
    const operationId = randomUUID();
    expect((await patch(id, { operationId, stock: 20 })).status).toBe(200);
    expect((await patch(id, { operationId, stock: 21 })).status).toBe(409);
    expect((await patch(id, { operationId, stockDelta: 20 })).status).toBe(409);
    expect((await patch("ürün #&+2", { operationId, stock: 20 })).status).toBe(409);
    expect((await db.product.findUniqueOrThrow({ where: { id } })).stock).toBe(20);
    expect((await db.product.findUniqueOrThrow({ where: { id: "ürün #&+2" } })).stock).toBe(2);
  });

  it("hatalı veri ve olmayan ürün işlem kaydı bırakmaz, stok eksiye düşmez", async () => {
    await ekle(1);
    const operationId = randomUUID();
    expect((await patch("yok", { operationId, stockDelta: 1 })).status).toBe(404);
    expect((await patch(id, { operationId, stockDelta: 1, stock: 1 })).status).toBe(400);
    expect((await patch(id, { operationId, stock: -5 })).status).toBe(400);
    expect(await db.stockOperation.count()).toBe(0);
    expect(await (await patch(id, { operationId, stockDelta: -10 })).json()).toMatchObject({ stock: 0 });
  });

  it("stok yazılamazsa işlem kaydını da geri alır", async () => {
    await ekle(1);
    await db.$executeRawUnsafe("CREATE TRIGGER stokRed BEFORE UPDATE OF stock ON Product BEGIN SELECT RAISE(ABORT, 'test'); END");
    try {
      expect((await patch(id, { operationId: randomUUID(), stockDelta: 1 })).status).toBe(500);
      expect(await db.stockOperation.count()).toBe(0);
    } finally {
      await db.$executeRawUnsafe("DROP TRIGGER stokRed");
    }
  });
});
