import { createClient, type InStatement } from "@libsql/client";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const url = "file:" + path.join(mkdtempSync(path.join(tmpdir(), "hub-edits-")), "test.db").replaceAll("\\", "/");
process.env.DATABASE_URL = url;
process.env.TURSO_DATABASE_URL = url;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.TURSO_REPLICA_PATH;
const client = createClient({ url });
vi.mock("@/lib/turso", () => ({
  writeBatch: (q: InStatement[]) => client.batch(q, "write"),
  query: async (sql: string, args: string[]) => (await client.execute({ sql, args })).rows,
}));
let db: typeof import("./prisma").prisma;
let urun: typeof import("@/app/api/products/[id]/route");
let ilan: typeof import("@/app/api/listings/[id]/route");
let ekle: typeof import("@/app/api/listings/route").POST;
let toplu: typeof import("@/app/api/products/bulk-update/route").POST;
let uygula: typeof import("@/app/api/products/[id]/apply-cost-to-variants/route").POST;
let telefon: { saveProductCostBatch: (id: string, cost: object, desi: number, ids: string[], expected: object[]) => Promise<object[]> };
const istek = (body: unknown) => new NextRequest("http://localhost/api/test", { method: "POST", body: JSON.stringify(body) });
const ctx = (id = "p") => ({ params: Promise.resolve({ id }) });
const patch = (data: object) => urun.PATCH(istek(data), ctx());
const listing = (data: object) => ilan.PATCH(istek(data), ctx("l"));
const ilk = (id: string) => ({ id, desi: 0, cost: null });
const maliyet = { costMode: "manual", manualCost: 22 };
const mobil = { mode: "manual", manualCost: 41, filamentTypeId: null, filamentWeight: 0,
  printTimeHours: 0, wasteRate: 0, packagingOptionId: null, nylonLevel: "none", tapeUsed: false, ekFilamentler: [] };
const oku = (id = "p") => db.product.findUniqueOrThrow({ where: { id }, include: { cost: true } });
beforeAll(async () => {
  const yol = "../../mobile/src/lib/db/cost-save";
  telefon = await import(/* @vite-ignore */ yol);
  ({ prisma: db } = await import("./prisma"));
  await (await import("./runtime-schema")).ensureRuntimeSchema();
  urun = await import("@/app/api/products/[id]/route");
  ilan = await import("@/app/api/listings/[id]/route");
  ({ POST: ekle } = await import("@/app/api/listings/route"));
  ({ POST: toplu } = await import("@/app/api/products/bulk-update/route"));
  ({ POST: uygula } = await import("@/app/api/products/[id]/apply-cost-to-variants/route"));
  await db.variantGroup.create({ data: { id: "g", name: "Renk" } });
  for (const id of ["p", "r"]) await db.product.create({ data: {
    id, name: id, barcode: id, sku: id, categoryName: "A", currentSalePrice: 120, variantGroupId: "g",
  } });
  await db.listing.create({ data: { id: "l", productId: "p", platform: "n11", salePrice: 120, stock: 8 } });
});
beforeEach(async () => {
  await db.productCost.deleteMany();
  await db.priceHistory.deleteMany();
  await db.product.updateMany({ data: { currentSalePrice: 120, desi: 0, categoryName: "A", variantGroupId: "g" } });
  await db.listing.update({ where: { id: "l" }, data: { salePrice: 120, commissionRate: 0, barcode: null, stock: 8 } });
});
afterAll(async () => { client.close(); await db?.$disconnect(); });

it("telefondaki maliyeti masaüstünün eski otomatik kaydı silemez", async () => {
  await telefon.saveProductCostBatch("p", mobil, 3, [], [ilk("p")]);
  expect((await patch({ expectedCost: ilk("p"), desi: 0, cost: maliyet })).status).toBe(409);
  expect(await oku()).toMatchObject({ desi: 3, cost: { manualCost: 41 } });
});
it("masaüstünden bir varyant değişince telefonun toplu kaydında hiçbiri yazılmaz", async () => {
  await db.productCost.create({ data: { productId: "r", manualCost: 31 } });
  await expect(telefon.saveProductCostBatch("p", mobil, 3, ["p", "r"], [ilk("p"), ilk("r")])).rejects.toThrow(/değişti/);
  expect(await oku()).toMatchObject({ desi: 0, cost: null });
  expect((await oku("r")).cost?.manualCost).toBe(31);
});
it("telefon grup üyeliği değişince ayrılan ürüne kopyalamaz", async () => {
  await db.product.update({ where: { id: "r" }, data: { variantGroupId: null } });
  await expect(telefon.saveProductCostBatch("p", mobil, 3, ["p", "r"], [ilk("p"), ilk("r")])).rejects.toThrow(/değişti/);
  expect(await db.productCost.count()).toBe(0);
});
it("masaüstünde bir varyantın desisi değişirse tüm grup korunur", async () => {
  await db.product.update({ where: { id: "r" }, data: { desi: 2 } });
  const r = await uygula(istek({ expectedCosts: [ilk("p"), ilk("r")], memberIds: ["p", "r"], cost: maliyet, desi: 1 }), ctx());
  expect(r.status).toBe(409);
  expect(await db.productCost.count()).toBe(0);
  expect((await oku("r")).desi).toBe(2);
});
it("iki fiyat girişi çakışırsa kabul edilen değişiklik bir kez geçmişe yazılır", async () => {
  const results = await Promise.all([130, 170].map(salePrice => listing({ salePrice, expected: { salePrice: 120 } })));
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  const son = await db.listing.findUniqueOrThrow({ where: { id: "l" } });
  expect(await db.priceHistory.findMany({ select: { oldPrice: true, newPrice: true } })).toEqual([{ oldPrice: 120, newPrice: son.salePrice }]);
});
it("fiyat geçmişi başarısızsa ilan da eski tutarda kalır", async () => {
  await db.$executeRawUnsafe("CREATE TRIGGER history_error BEFORE INSERT ON PriceHistory BEGIN SELECT RAISE(ABORT, 'test'); END");
  try {
    const r = await listing({ salePrice: 170, expected: { salePrice: 120 } }).catch(() => null);
    expect(r?.ok).toBe(false);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER history_error"); }
  expect((await db.listing.findUniqueOrThrow({ where: { id: "l" } })).salePrice).toBe(120);
});
it("yeni ilan ekranı arada açılmış ilanı ve stoğunu değiştiremez", async () => {
  expect((await ekle(istek({ productId: "p", platform: "n11", salePrice: 20, createOnly: true }))).status).toBe(409);
  expect(await db.listing.findUniqueOrThrow({ where: { id: "l" } })).toMatchObject({ stock: 8, salePrice: 120 });
});
it("ürün taban fiyatı değiştiyse eski giriş maliyeti de yazmaz", async () => {
  const r = await patch({ currentSalePrice: 150, expectedPrice: 119, cost: maliyet });
  expect(r.status).toBe(409);
  expect(await oku()).toMatchObject({ currentSalePrice: 120, cost: null });
});
it("toplu düzenlemede tek çakışma diğer ürünü ve kategoriyi korur", async () => {
  await db.product.update({ where: { id: "r" }, data: { desi: 3 } });
  const r = await toplu(istek({ ids: ["p","r"], expected: ["p","r"].map(id => ({ id, desi: 0, categoryName: "A" })), desi: 1, categoryName: "B" }));
  expect(r.status).toBe(409);
  expect(await oku()).toMatchObject({ desi: 0, categoryName: "A" });
  expect(await oku("r")).toMatchObject({ desi: 3, categoryName: "A" });
});

it("mobil kayıttan sonra iki varyanta tekrar güncel maliyet yazılır, kardeş desisi korunur", async () => {
  await db.product.update({ where: { id: "r" }, data: { desi: 7 } });
  const yol = "../../mobile/src/lib/db/product-detail";
  const detail = await import(/* @vite-ignore */ yol);
  const okuGrup = async () => (await detail.getVariantGroup("g")).members.map((m: { maliyet: object }) => m.maliyet);
  const ids = ["p", "r"];
  const yeni = await telefon.saveProductCostBatch("p", mobil, 0, ids, await okuGrup());
  expect(await okuGrup()).toEqual(yeni);
  expect((await oku("r")).cost?.manualCost).toBe(41);
  await telefon.saveProductCostBatch("p", { ...mobil, manualCost: 56 }, 4, ids, yeni);
  expect(await oku("r")).toMatchObject({ desi: 7, cost: { manualCost: 56 } });
  expect(await oku()).toMatchObject({ desi: 4, cost: { manualCost: 56 } });
});

it("maliyet onayıyla devam edilebilir, aynı isteğin tekrarı hatasız ve stok bağımsızdır", async () => {
  const body = { expectedCost: ilk("p"), desi: 0, cost: maliyet };
  const saved = (await (await patch(body)).json()).saved;
  expect(saved.cost.manualCost).toBe(22);
  expect((await patch(body)).status).toBe(200);
  await db.product.update({ where: { id: "p" }, data: { stock: 53, alias: "Yenilendi" } });
  expect((await patch({ ...body, expectedCost: saved, cost: { ...maliyet, manualCost: 31 } })).status).toBe(200);
  expect((await patch({ ...body, expectedCost: saved, cost: { ...maliyet, manualCost: 42 } })).status).toBe(409);
  expect(await oku()).toMatchObject({ stock: 53, alias: "Yenilendi", cost: { manualCost: 31 } });
});

it("mobil otomatik kayıt eski ek filamentleri ve sıfır desiyi ezmez", async () => {
  const r = await patch({ cost: { costMode: "detailed", filamentWeight: 18, wasteRate: 0.07,
    ekFilamentler: [{ filamentTypeId: "turuncu", gram: 3 }] }, desi: 0, expectedCost: ilk("p") });
  const { saved } = await r.json();
  await db.productCost.update({ where: { productId: "p" }, data: { ekFilamentlerJson: null } });
  await expect(telefon.saveProductCostBatch("p", mobil, 1, [], [saved])).rejects.toThrow(/değişti/);
  expect(await oku()).toMatchObject({ desi: 0, cost: { filamentWeight: 18, ekFilamentlerJson: null } });
});

it("grup maliyeti ikinci kez kaydedilirken son onay kullanılır", async () => {
  const body = { expectedCosts: [ilk("p"), ilk("r")], memberIds: ["p", "r"], cost: maliyet, desi: 1 };
  const saved = (await (await uygula(istek(body), ctx())).json()).saved;
  expect(saved).toHaveLength(2);
  const res = await uygula(istek({ ...body, expectedCosts: saved, desi: 0 }), ctx());
  expect(res.status).toBe(200);
  expect((await oku("p")).desi).toBe(0);
  expect((await oku("r")).desi).toBe(0);
});

it("ilan formu yalnız dokunulan alanı taşır ve arka plandaki fiyat korunur", async () => {
  const { ilanFormu, ilanDegisikligi } = await import("./listing-edit");
  const form = ilanFormu({ id: "l", salePrice: 120, commissionRate: 0.194345, barcode: null });
  expect(ilanDegisikligi(form, true)).toBeNull();
  expect(() => ilanDegisikligi({ ...form, salePrice: "" }, true)).toThrow(/fiyat/);
  const body = ilanDegisikligi({ ...form, listingBarcode: "869342" }, true);
  expect(body).toEqual({ barcode: "869342", expected: { barcode: null } });
  await db.listing.update({ where: { id: "l" }, data: { salePrice: 168, commissionRate: 0.194345 } });
  expect((await listing(body!)).status).toBe(200);
  expect(await db.listing.findUniqueOrThrow({ where: { id: "l" } })).toMatchObject({
    salePrice: 168, commissionRate: 0.194345, barcode: "869342",
  });
  expect(await db.priceHistory.count()).toBe(0);
});

it("fiyat kaydı tekrarlandığında tek geçmiş kaydı oluşur, komisyon çakışırsa ikisi de korunur", async () => {
  const body = { salePrice: 0, expected: { salePrice: 120 } };
  expect((await listing(body)).status).toBe(200);
  expect((await listing(body)).status).toBe(200);
  expect((await listing({ salePrice: 25, commissionRate: 0.15, expected: { salePrice: 0, commissionRate: null } })).status).toBe(409);
  expect(await db.priceHistory.count()).toBe(1);
  expect((await db.listing.findUniqueOrThrow({ where: { id: "l" } })).salePrice).toBe(0);
});

async function stokUyarisiVarMi() {
  const { bildirimEnvanteri } = await import("./bildirim-envanter");
  return (await bildirimEnvanteri()).rows.some(n => n.id === "stock-p");
}

it("toplu desi ile sipariş üzerine üretim birlikte değiştiğinde stok uyarısı beklemez", async () => {
  await db.product.update({ where: { id: "p" }, data: { stock: 0, madeToOrder: false } });
  const { bustCache } = await import("./route-cache");
  bustCache("notifications-inventory:");
  try {
    expect(await stokUyarisiVarMi()).toBe(true);
    expect((await toplu(istek({ ids: ["p"], desi: 2, madeToOrder: true,
      expected: { desi: 0, madeToOrder: false } }))).status).toBe(200);
    expect(await stokUyarisiVarMi()).toBe(false);
    expect((await toplu(istek({ ids: ["p"], categoryName: "B", madeToOrder: false }))).status).toBe(200);
    expect(await stokUyarisiVarMi()).toBe(true);
  } finally {
    await db.product.update({ where: { id: "p" }, data: { madeToOrder: false } });
    bustCache("notifications-inventory:");
  }
});

it("tek üründe stok ve kategori bir arada kaydedilirse uyarı da yenilenir", async () => {
  await db.product.update({ where: { id: "p" }, data: { stock: 0, madeToOrder: false } });
  const { bustCache } = await import("./route-cache");
  bustCache("notifications-inventory:");
  try {
    expect(await stokUyarisiVarMi()).toBe(true);
    expect((await patch({ stock: 6, categoryName: "B" })).status).toBe(200);
    expect(await stokUyarisiVarMi()).toBe(false);
  } finally {
    await db.product.update({ where: { id: "p" }, data: { stock: 0 } });
    bustCache("notifications-inventory:");
  }
});

async function katalog(sorgu: string) {
  const { GET } = await import("@/app/api/products/route");
  const r = await GET(new NextRequest("http://localhost/api/products?ayarOnizleme=%7B%7D&" + sorgu));
  expect(r.status).toBe(200);
  return r.json();
}

it("arama ve desi koşulları birlikte çalışır, sıfır geçerlidir ve gizli ürün kimlikle alınabilir", async () => {
  await db.product.update({ where: { id: "r" }, data: { desi: null } });
  expect(await katalog("filter=missing-desi&search=p")).toEqual([]);
  expect(await katalog("filter=missing-desi&search=r")).toMatchObject([{ id: "r", missingDesi: true }]);
  await db.product.update({ where: { id: "r" }, data: { desi: -1 } });
  expect(await katalog("filter=missing-desi")).toMatchObject([{ id: "r" }]);
  await db.product.update({ where: { id: "r" }, data: { hidden: true } });
  try {
    expect(await katalog("filter=missing-desi")).toEqual([]);
    expect(await katalog("ids=r&filter=active")).toMatchObject([{ id: "r", hidden: true }]);
  } finally {
    await db.product.update({ where: { id: "r" }, data: { hidden: false } });
  }
});

it("platform yalnız aktif ilanıyla gelir, grup sayısı süzgeçten etkilenmez", async () => {
  const ilanlar = [
    { id: "pasif", productId: "r", platform: "n11", salePrice: 110, isActive: false },
    { id: "diger", productId: "p", platform: "shopify", salePrice: 111, isActive: true },
  ];
  await db.listing.createMany({ data: ilanlar });
  try {
    expect(await katalog("platform=n11")).toMatchObject([{
      id: "p", platforms: [{ platform: "n11", listingId: "l" }], variantGroup: { variantCount: 2 },
    }]);
  } finally {
    await db.listing.deleteMany({ where: { id: { in: ilanlar.map(i => i.id) } } });
  }
});

it("farklı ek filamentin güncel fiyatı ve gramı listeye yansır, bedeli eksik ürün ayrılır", async () => {
  await db.filamentType.createMany({ data: [
    { id: "ana", name: "Ana", costPerGram: 1 }, { id: "ek", name: "Ek", costPerGram: 2 },
  ] });
  await db.productCost.create({ data: {
    productId: "p", costMode: "detailed", filamentTypeId: "ana", filamentWeight: 12, wasteRate: 0,
    ekFilamentlerJson: JSON.stringify([{ filamentTypeId: "ek", gram: 3 }]),
  } });
  const [ilkUrun] = await katalog("ids=p");
  expect(ilkUrun).toMatchObject({ hasCost: true, cost: { filamentWeight: 15 } });
  expect(await katalog("filter=missing-cost")).toMatchObject([{ id: "r", hasCost: false }]);
  await db.filamentType.update({ where: { id: "ek" }, data: { costPerGram: 4 } });
  expect((await katalog("ids=p"))[0].resolvedTotalCost - ilkUrun.resolvedTotalCost).toBeCloseTo(6);
});

it("1.001 satırda son seçim değişirse hiçbiri yazılmaz, ilgisiz alan değişirse hepsi yazılır", async () => {
  const ids = Array.from({ length: 1001 }, (_, i) => "b" + i);
  await db.product.createMany({ data: ids.map(id => ({
    id, name: id, sku: id, barcode: id, categoryName: "A", currentSalePrice: 3, madeToOrder: false,
  })) });
  const expected = ids.map(id => ({ id, madeToOrder: false, desi: null, categoryName: "A" }));
  const body = { ids, expected, madeToOrder: true, desi: 0 };
  await db.product.update({ where: { id: "b1000" }, data: { desi: 8, categoryName: "B" } });
  expect((await toplu(istek(body))).status).toBe(409);
  expect(await db.product.count({ where: { madeToOrder: true } })).toBe(0);
  await db.product.update({ where: { id: "b1000" }, data: { desi: null } });
  expect(await (await toplu(istek(body))).json()).toEqual({ updated: 1001 });
  expect(await db.product.count({ where: { madeToOrder: true } })).toBe(1001);
  expect(await oku("b1000")).toMatchObject({ categoryName: "B", desi: 0 });
});

it("sıfır desili yeni ürünün ilk maliyeti araya giren kaydı değiştiremez", async () => {
  const { POST } = await import("@/app/api/products/route");
  const data = { name: "Sıfır desi", barcode: "sifir", sku: "sifir", categoryName: "A", desi: 0, currentSalePrice: 45 };
  const r = await POST(istek(data));
  expect(r.status).toBe(201);
  const { id, desi } = await r.json();
  expect(desi).toBe(0);
  await db.productCost.create({ data: { productId: id, manualCost: 9 } });
  const yanit = await urun.PATCH(istek({ cost: { manualCost: 6 }, expectedCost: ilk(id) }), ctx(id));
  expect(yanit.status).toBe(409);
  expect((await oku(id)).cost?.manualCost).toBe(9);
});

it("ortak değerde tek sayı, değişen değerlerde kimlik sırasıyla dizi karşılaştırır", async () => {
  await db.product.update({ where: { id: "r" }, data: { categoryName: "C", madeToOrder: true } });
  const body = { ids: ["r", "p"], expected: { desi: 0, categoryName: ["C", "A"], madeToOrder: [true, false] },
    desi: 5, categoryName: "Yeni", madeToOrder: false };
  expect(await (await toplu(istek(body))).json()).toEqual({ updated: 2 });
  expect((await toplu(istek(body))).status).toBe(200);
  expect(await oku("r")).toMatchObject({ desi: 5, categoryName: "Yeni", madeToOrder: false });
  expect(await oku()).toMatchObject({ desi: 5, categoryName: "Yeni", madeToOrder: false });
});

it("kısa istekte sıfır, boş desi ve eksik ürün birbirine karışmaz", async () => {
  const body = { ids: ["p", "r"], expected: { desi: null }, desi: 3 };
  await db.product.update({ where: { id: "r" }, data: { desi: null } });
  expect((await toplu(istek(body))).status).toBe(409);
  expect((await oku("r")).desi).toBeNull();
  expect((await toplu(istek({ ...body, ids: ["r", "yok"] }))).status).toBe(409);
  expect((await oku("r")).desi).toBeNull();
  expect((await toplu(istek({ ...body, expected: { desi: [0, null] } }))).status).toBe(200);
});

it("kısa biçim eksik alan, çift kimlik veya dizi uzunluğu hatasında hiçbir kayıt yapmaz", async () => {
  for (const data of [
    { expected: {} }, { expected: { desi: [0] } }, { expected: { desi: [0, 0, 0] } },
    { expected: { desi: 0, categoryName: "A" } }, { ids: ["r", "r"], expected: { desi: 0 } },
  ]) {
    expect((await toplu(istek({ ids: ["p", "r"], desi: 5, ...data }))).status).toBe(400);
  }
  expect((await oku("r")).desi).toBe(0);
});

it("eksik veya karışık başlangıç bilgisi koşulsuz düzenlemeye dönüşmez", async () => {
  expect((await patch({ cost: maliyet, expectedCost: ilk("r") })).status).toBe(400);
  expect((await listing({ salePrice: 100, commissionRate: 0.2, expected: { salePrice: 120 } })).status).toBe(400);
  expect((await toplu(istek({ ids: ["p","r"], expected: [{ id: "p", desi: 0 }], desi: 8 }))).status).toBe(400);
  expect((await toplu(istek({ ids: ["p"], expected: [{ id: "p" }], desi: 8 }))).status).toBe(400);
  expect((await oku()).desi).toBe(0);
});
