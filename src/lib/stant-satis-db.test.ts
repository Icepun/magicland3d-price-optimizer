import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { stantKalan, stantOzeti, stantSatilanlar } from "@/core/stant-satis";

// Gerçek libSQL dosyası, gerçek şema göçü ve gerçek rotalar.
const url = "file:" + path.join(mkdtempSync(path.join(tmpdir(), "hub-satis-")), "test.db").replaceAll("\\", "/");
process.env.DATABASE_URL = url;
process.env.TURSO_DATABASE_URL = url;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.TURSO_REPLICA_PATH;

let db: typeof import("./prisma").prisma;
let listeId = "";
let kase = "";
let ozel = "";
let satisRota: typeof import("@/app/api/planner/hazirlik/[id]/satis/route");
let tekRota: typeof import("@/app/api/planner/hazirlik/satis/[satisId]/route");
let stokRota: typeof import("@/app/api/planner/hazirlik/kalem/[kalemId]/stok/route");

const istek = (method: string, govde?: unknown) =>
  new NextRequest("http://localhost/x", { method, ...(govde ? { body: JSON.stringify(govde) } : {}) });
const oku = async () => (await satisRota.GET(istek("GET"), { params: Promise.resolve({ id: listeId }) })).json();
const sat = (id: string, kalemId: string, over = {}) =>
  satisRota.POST(istek("POST", { id, kalemId, odeme: "nakit", birimFiyat: 300, satisAniMs: Date.now(), ...over }), {
    params: Promise.resolve({ id: listeId }),
  });
const kalan = async (kalemId: string) => {
  const d = await oku();
  return stantKalan(d.getirilen[kalemId], stantSatilanlar(d.satislar).get(kalemId) ?? 0);
};

beforeAll(async () => {
  ({ prisma: db } = await import("./prisma"));
  await (await import("./runtime-schema")).ensureRuntimeSchema();
  satisRota = await import("@/app/api/planner/hazirlik/[id]/satis/route");
  tekRota = await import("@/app/api/planner/hazirlik/satis/[satisId]/route");
  stokRota = await import("@/app/api/planner/hazirlik/kalem/[kalemId]/stok/route");
  const f = await db.filamentType.create({ data: { name: "PLA", costPerGram: 0.8 } });
  await db.product.create({ data: {
    id: "p", name: "Kase", barcode: "p", sku: "p", categoryName: "Dekor", stock: 9, currentSalePrice: 549.99,
    cost: { create: { costMode: "detailed", filamentTypeId: f.id, filamentWeight: 50, printTimeHours: 3 } },
  } });
  const l = await db.hazirlikListesi.create({ data: {
    ad: "Stant", posOrani: 3.49, paketlemeJson: JSON.stringify({ nylonLevel: "none", bant: false, kart: false, sticker: false, sakiz: false }),
  } });
  listeId = l.id;
  kase = (await db.hazirlikKalemi.create({ data: { listeId, productId: "p", ad: "Kase", satisFiyati: 300, gerekenAdet: 5, hazirAdet: 2 } })).id;
  ozel = (await db.hazirlikKalemi.create({ data: { listeId, ad: "Maliyetsiz", satisFiyati: 50 } })).id;
});
afterAll(async () => { await db?.$disconnect(); });

describe("stant satışı uçları", () => {
  it("satış stantta kalanı düşürür; hazırlık adedine ve online stoğa dokunmaz, maliyeti sunucu yazar", async () => {
    const r = await sat("satis-0001", kase);
    expect(r.status).toBe(201);
    const satir = await r.json();
    expect(satir).toMatchObject({ id: "satis-0001", ad: "Kase", adet: 1, birimFiyat: 300, odeme: "nakit", maliyetBiliniyor: true, kdvOrani: 20, posOrani: 3.49, paketlemeMaliyeti: 0 });
    expect(satir.uretimMaliyeti).toBeGreaterThan(0);
    expect(satir.listeId).toBeUndefined();
    expect(await kalan(kase)).toBe(1);
    expect((await db.hazirlikKalemi.findUnique({ where: { id: kase } }))?.hazirAdet).toBe(2);
    expect((await db.product.findUnique({ where: { id: "p" } }))?.stock).toBe(9);
  });

  it("aynı satış tekrar gönderilirse bir kez yazılır", async () => {
    expect((await sat("satis-0001", kase)).status).toBe(201);
    expect((await oku()).satislar).toHaveLength(1);
  });

  it("ürün maliyeti sonradan değişse de yapılmış satışın kârı kaymaz", async () => {
    const once = stantOzeti((await oku()).satislar).kar;
    await db.productCost.update({ where: { productId: "p" }, data: { filamentWeight: 500 } });
    expect(stantOzeti((await oku()).satislar).kar).toBe(once);
  });

  it("ödeme ve fiyat düzeltilir, elle girilen stok kalan adettir, geri alınca stok geri gelir", async () => {
    await tekRota.PATCH(istek("PATCH", { odeme: "kart", birimFiyat: 250 }), { params: Promise.resolve({ satisId: "satis-0001" }) });
    expect((await oku()).satislar[0]).toMatchObject({ odeme: "kart", birimFiyat: 250 });
    await stokRota.PUT(istek("PUT", { kalan: 10 }), { params: Promise.resolve({ kalemId: kase }) });
    expect(await kalan(kase)).toBe(10);
    await tekRota.DELETE(istek("DELETE"), { params: Promise.resolve({ satisId: "satis-0001" }) });
    expect(await kalan(kase)).toBe(11);
    expect((await tekRota.DELETE(istek("DELETE"), { params: Promise.resolve({ satisId: "satis-0001" }) })).status).toBe(200);
  });

  it("stoğu 0 görünen ve maliyeti olmayan ürün de satılır; kârı bilinmez kalır", async () => {
    expect((await sat("satis-0002", ozel, { birimFiyat: 50 })).status).toBe(201);
    expect(await kalan(ozel)).toBe(0);
    expect(stantOzeti((await oku()).satislar)).toMatchObject({ adet: 1, ciro: 50, kar: null, maliyetsizAdet: 1 });
  });

  it("listede olmayan ürün, bozuk istek ve gelecekteki tarih", async () => {
    expect((await sat("satis-0003", "yok")).status).toBe(404);
    expect((await sat("kisa", kase)).status).toBe(400);
    expect((await sat("satis-0004", kase, { birimFiyat: -1 })).status).toBe(400);
    expect((await (await sat("satis-0005", kase, { satisAniMs: Date.now() + 9e8 })).json()).satisAniMs).toBeLessThanOrEqual(Date.now());
    expect((await stokRota.PUT(istek("PUT", { kalan: 1 }), { params: Promise.resolve({ kalemId: "yok" }) })).status).toBe(404);
  });

  it("liste silinince satışları da silinir", async () => {
    await (await import("./ozel-hazirlik")).listeSil(listeId);
    expect(await db.stantSatis.count()).toBe(0);
  });
});
