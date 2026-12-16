import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { satiriEsle, urunIndeksiKur } from "@/core/order-match";
import { satirBagiAnahtari, satirBaglariHaritasi } from "@/core/order-line-link";
import { loadScanProducts, matchScanOrders, type ScanOrder } from "./order-watch";
import { resolveProductCost } from "@/core/product-cost";
import { prisma } from "@/lib/prisma";
import * as cache from "./route-cache";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { COST_SETTING_KEYS, PROFIT_SETTING_KEYS, settingsBodyAffectsProfit } from "./pricing-inputs";
import { profitProductSelect, readOrderProductIds, readOrderProducts, readOrderSettings } from "./order-queries";

vi.mock("@/lib/prisma", async () => {
  const { PrismaClient } = await import("@/generated/prisma/client");
  const { PrismaLibSQL } = await import("@prisma/adapter-libsql");
  const db = new PrismaClient({ adapter: new PrismaLibSQL({ url: "file::memory:?cache=shared" }) });
  return { prisma: db, remotePrisma: db };
});

const settings = {
  costElectricityIncluded: "true", costElectricityPerHour: "2", costMachineWearPerHour: "3",
  costLaborPerHour: "4", packagingOptions: '[{"id":"box","name":"Kutu","price":12}]',
  packagingScopes: '{"option":"per_shipment"}', nylonRollPrice: "100", nylonRollGrams: "1000",
  nylonHighGrams: "40", tapePrice: "60", tapeProductsPerRoll: "30", cardPrice: "10", cardQty: "5",
  stickerQty: "10", stickerPrice: "15", sakizQty: "10", sakizPrice: "5",
  vatRate: "20", vatRateGecmisi: "[]", shopifyCommissionRate: "3.5", shopifyCommissionRateGecmisi: "[]",
  hbServiceFee: "12", tyGecikmeFaturalari: "{}", tyKusurluFaturalari: "{}",
  "filamentWatch:sample": "Siyah PLA",
};
const product = (id: string) => ({
  id, barcode: "b-" + id, sku: "s-" + id, name: "Model " + id, categoryName: "Model",
  currentSalePrice: 150, stock: 5, desi: 2, madeToOrder: true, imageUrl: id + ".jpg",
  commissionRate: 0.14, alias: "gereksiz",
});

beforeAll(async () => {
  vi.stubEnv("TURSO_DATABASE_URL", "");
  vi.stubEnv("TURSO_AUTH_TOKEN", "");
  vi.stubEnv("MLHUB_ROUTE_CACHE_DIR", "");
  vi.stubEnv("DATABASE_URL", "file::memory:");
  await ensureRuntimeSchema();
  await prisma.appSetting.createMany({ data: Object.entries(settings).map(([key, value]) => ({ key, value })) });
  await prisma.filamentType.create({ data: { id: "pla", name: "PLA", costPerGram: 0.4 } });
  await prisma.product.createMany({ data: ["a", "b", "c", "d", "e", "f", "bagli", "ilgisiz"].map(product) });
  await prisma.productCost.create({ data: {
    productId: "a", costMode: "detailed", filamentTypeId: "pla", filamentWeight: 80,
    printTimeHours: 2, wasteRate: 0.06, packagingOptionId: "box", nylonLevel: "high",
    tapeUsed: true, ekFilamentlerJson: '[{"filamentTypeId":"ek","gram":5}]',
  } });
  await prisma.listing.createMany({ data: [
    { productId: "a", platform: "trendyol", salePrice: 150, externalId: "yeni", isActive: false,
      commissionRate: 0.18, commissionFixed: 12, cargoCost: 50 },
    { productId: "a", platform: "shopify", salePrice: 150, barcode: "b-a", externalSku: "tek" },
    { productId: "a", platform: "n11", salePrice: 150, barcode: "b-a", externalSku: "tek" },
    { productId: "b", platform: "shopify", salePrice: 150, externalSku: "ortak" },
    { productId: "c", platform: "n11", salePrice: 150, externalSku: "ortak" },
    { productId: "d", platform: "hepsiburada", salePrice: 150, barcode: "Işık 'ölçü'" },
  ] });
}, 60_000);

afterEach(() => { vi.restoreAllMocks(); });

afterAll(async () => {
  await prisma.$disconnect();
  vi.unstubAllEnvs();
});

describe("Sipariş listesi ve bildirim aynı ürünleri seçer", () => {
  const bos = { name: "Satır", quantity: 1, barcodes: [], externalIds: [], skus: [] };
  const siparis = (lines: ScanOrder["lines"], platform: ScanOrder["platform"] = "trendyol"): ScanOrder =>
    ({ id: "o", platform, orderNumber: "1001", orderedAtMs: null, actionable: true, lines });

  it("ürün ve ilan tekrarlarını, harf farkını, yanlış alandaki kodu ve gerçek çakışmayı ayırır", async () => {
    const orders = [siparis([
      { ...bos, barcodes: ["b-a"] },
      { ...bos, skus: ["TEK"] },
      { ...bos, barcodes: ["  ışık   'ÖLÇÜ' "] },
      { ...bos, skus: [" B-E "] },
      { ...bos, skus: ["ORTAK"] },
      { ...bos, externalIds: [" YENİ "] },
    ])];
    const products = await loadScanProducts(orders);
    expect(products.map(p => p.id).sort()).toEqual(["a", "b", "c", "d", "e"]);
    expect(products[0]).not.toHaveProperty("cost");
    const [result] = matchScanOrders(orders, products);
    expect(result.lines.map(l => l.product?.id ?? null)).toEqual(["a", "a", "d", "e", null, "a"]);
  });

  it("elle bağı yalnız kendi platformunda ve otomatik eşleşme yoksa kullanır", async () => {
    const line = { ...bos, name: " Gece   ışığı " };
    const baglar = satirBaglariHaritasi([
      { platform: "trendyol", lineKey: satirBagiAnahtari("Gece Işığı"), productId: "bagli" },
    ]);
    const orders = [
      siparis([line, { ...line, barcodes: ["B-E"] }]),
      siparis([line], "n11"),
      { ...siparis([{ ...line, barcodes: ["b-ilgisiz"] }]), actionable: false },
    ];
    const products = await loadScanProducts(orders, baglar);
    expect(products.map(p => p.id).sort()).toEqual(["bagli", "e"]);
    expect(matchScanOrders(orders, products, baglar).map(o => o.lines.map(l => l.product?.id ?? null)))
      .toEqual([["bagli", "e"], [null]]);
  });

  it("yalnız Shopify adla arar ve stok değişikliği katalog sıcakken de görünür", async () => {
    const line = { ...bos, name: "MODEL   F" };
    const orders = [siparis([line], "shopify"), siparis([line])];
    const ilk = await loadScanProducts(orders);
    expect(ilk[0].stock).toBe(5);
    await prisma.product.update({ where: { id: "f" }, data: { stock: 0 } });
    try {
      const sonuc = matchScanOrders(orders, await loadScanProducts(orders));
      expect(sonuc[0].lines[0].product).toMatchObject({ id: "f", stock: 0 });
      expect(sonuc[1].lines[0].product).toBeNull();
    } finally {
      await prisma.product.update({ where: { id: "f" }, data: { stock: 5 } });
    }
  });

  it("bayat dizinde bile birebir Shopify adını ve sonradan eklenmiş adaşı kaçırmaz", async () => {
    vi.spyOn(cache, "swr").mockResolvedValueOnce([]);
    const orders = [siparis([{ ...bos, name: "Model f" }], "shopify")];
    expect((await loadScanProducts(orders)).map(p => p.id)).toEqual(["f"]);
    await prisma.product.create({ data: { ...product("adas"), name: "Model f" } });
    try {
      const products = await loadScanProducts(orders);
      expect(products.map(p => p.id).sort()).toEqual(["adas", "f"]);
      expect(matchScanOrders(orders, products)[0].lines[0].product).toBeNull();
    } finally {
      await prisma.product.delete({ where: { id: "adas" } });
    }
  });
});

describe("Sipariş verisini daraltma", () => {
  it("gerçek sorgu planında altı alanı da indeksle arar", async () => {
    const raw = vi.fn((parts: TemplateStringsArray, ...args: unknown[]) => prisma.$queryRaw(parts, ...args));
    await readOrderProductIds({ $queryRaw: raw as typeof prisma.$queryRaw }, ["b-f"], new Set(), new Set(["Model f"]));
    const [parts, ...args] = raw.mock.calls[0];
    const plan = await prisma.$queryRawUnsafe<{ detail: string }[]>(
      "EXPLAIN QUERY PLAN " + parts.join("?"), ...args,
    );
    const text = plan.map(r => r.detail).join("\n");
    for (const index of [
      "Product_barcode_key", "Product_sku_idx", "Product_name_idx", "Listing_externalId_idx",
      "Listing_externalSku_idx", "Listing_barcode_idx",
    ]) expect(text).toContain(index);
  });

  it("eski dizin temizlenince ilan kodunu farklı harf ve boşluklarla da bulur", async () => {
    cache.bustCache("order-name-index:");
    await cache.swr("order-name-index:v3", 60_000, async () => []);
    const keys = ["  ışık   'ÖLÇÜ' "];
    expect(await readOrderProducts(keys, new Set())).toHaveLength(0);
    cache.bustCache("order-name-index:");
    expect((await readOrderProducts(keys, new Set())).map(p => p.id)).toEqual(["d"]);
  });

  it.each([0, 1000])("%i ek anahtarla beş alanı, elle bağı ve belirsizliği korur", async extra => {
    const keys = ["yeni", "ortak", "Işık 'ölçü'", "s-e", "b-f", ...Array.from({ length: extra }, (_, i) => "yok" + i)];
    // Dizin eski. A, B, C, D ve E yalnızca güncel tabloda bulunabilir.
    vi.spyOn(cache, "swr").mockResolvedValueOnce([]);
    const rows = await readOrderProducts(keys, new Set(["bagli", "f"]));
    expect(rows.map(r => r.id).sort()).toEqual(["a", "b", "bagli", "c", "d", "e", "f"]);
    const ix = urunIndeksiKur(rows, p => p.id);
    const line = { name: "X", barcodes: [], externalIds: [], skus: ["ortak"] };
    expect(satiriEsle(ix, line, "n11")).toBeNull();
    expect(satiriEsle(ix, { ...line, externalIds: ["yeni"] }, "trendyol")).toBe("a");
    expect(satiriEsle(ix, { ...line, barcodes: ["b-f"] }, "trendyol")).toBe("f");
  });

  it("Shopify adı ve barkod için Türkçe harf ve boşluk farklarını korur", async () => {
    const rows = await readOrderProducts([" B-a "], new Set(), new Set(["model  BAGLI"]));
    expect(rows.map(row => row.id).sort()).toEqual(["a", "bagli"]);
  });

  it("1.000 ürünün anahtarları ve kimlikleri birlikte gelince her ürünü bir kez getirir", async () => {
    const data = Array.from({ length: 1000 }, (_, i) => product("toplu" + i));
    await prisma.product.createMany({ data });
    const rows = await readOrderProducts(data.map(p => p.barcode), new Set(data.map(p => p.id)));
    expect(rows).toHaveLength(1000);
    expect(new Set(rows.map(p => p.id))).toEqual(new Set(data.map(p => p.id)));
  });

  it("canlı ve geçmiş hesapta tam satırlarla aynı filament ve paketleme maliyetini verir", async () => {
    const full = await prisma.product.findUniqueOrThrow({
      where: { id: "a" }, include: { cost: { include: { filamentType: true } }, listings: true },
    });
    const [live] = await readOrderProducts([], new Set(["a"]));
    const history = await prisma.product.findUniqueOrThrow({ where: { id: "a" }, select: profitProductSelect });
    const prices = new Map([["ek", 0.8]]);
    const expected = resolveProductCost(full.cost, settings, full.cost!.filamentType!.costPerGram, prices);
    expect(expected?.productionCostKnown).toBe(true);
    for (const row of [live, history]) {
      const resolved = resolveProductCost(row.cost, await readOrderSettings(COST_SETTING_KEYS),
        row.cost!.filamentType!.costPerGram, prices);
      expect(resolved).toEqual(expected);
      expect(row.listings.find(l => l.platform === "trendyol")).toMatchObject({ platform: "trendyol", commissionRate: 0.18, commissionFixed: 12, cargoCost: 50 });
      expect(row.listings[0]).not.toHaveProperty("salePrice");
      expect(row).not.toHaveProperty("alias");
    }
    expect(live).toMatchObject({ imageUrl: "a.jpg", stock: 5, madeToOrder: true, commissionRate: 0.14 });
    expect(history).not.toHaveProperty("imageUrl");
  });

  it("dönemsel oranları ve kesintileri seçer, ilgisiz ayarları taşımaz", async () => {
    const live = await readOrderSettings();
    const history = await readOrderSettings(PROFIT_SETTING_KEYS);
    const cost = await readOrderSettings(COST_SETTING_KEYS);
    expect(live).not.toHaveProperty("filamentWatch:sample");
    expect(cost).not.toHaveProperty("vatRate");
    for (const key of ["vatRateGecmisi", "shopifyCommissionRateGecmisi", "hbServiceFee"] as const) {
      expect(history[key]).toBe(settings[key]);
      expect(live[key]).toBe(settings[key]);
    }
    for (const key of ["tyGecikmeFaturalari", "tyKusurluFaturalari"] as const) {
      expect(live[key]).toBe(settings[key]);
      expect(history[key]).toBeUndefined();
    }
    for (const key of ["hbServiceFee", "tyGecikmeFaturalari", "tyKusurluFaturalari"]) {
      expect(settingsBodyAffectsProfit({ [key]: "new" })).toBe(true);
    }
  });
});
