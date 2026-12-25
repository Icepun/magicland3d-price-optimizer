import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Gerçek libSQL dosyası ve gerçek şema; yalnız pazaryeri istekleri sahte.
const url = "file:" + path.join(mkdtempSync(path.join(tmpdir(), "hub-komisyon-")), "test.db").replaceAll("\\", "/");
process.env.DATABASE_URL = url;
process.env.TURSO_DATABASE_URL = url;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.TURSO_REPLICA_PATH;

const { tyIstek, hbIstek } = vi.hoisted(() => ({ tyIstek: vi.fn(), hbIstek: vi.fn() }));
vi.mock("@/services/trendyol-settings", () => ({ getTrendyolCredentials: async () => ({}) }));
vi.mock("@/services/hepsiburada-settings", () => ({ getHepsiburadaCredentials: async () => ({}) }));
vi.mock("@/services/trendyol-client", () => ({
  TrendyolClient: class { listApprovedProducts = tyIstek; },
}));
vi.mock("@/services/hepsiburada-client", () => ({
  HepsiburadaClient: class { listCatalogProducts = hbIstek; },
}));

let db: typeof import("./prisma").prisma;
let tamamla: typeof import("./komisyon-tamamla").eksikKomisyonlariTamamla;

const TY_URUNLERI = [
  { barcode: "TY1", stockCode: "S1", commission: 21 },
  { barcode: "TY2", stockCode: "S2", commission: 0 },
  { barcode: "TY3", stockCode: "S3", commission: 14 },
];
const urun = (id: string, ilan: Record<string, unknown>, over: Record<string, unknown> = {}) =>
  db.product.create({
    data: {
      id, name: id, barcode: `shop-${id}`, sku: `shop-${id}`, categoryName: "Dekor", currentSalePrice: 100, ...over,
      listings: { create: { id: `l-${id}`, salePrice: 100, ...ilan } as never },
    },
  });
const urunOrani = async (id: string) => (await db.product.findUniqueOrThrow({ where: { id } })).commissionRate;
const ilanOrani = async (id: string) => (await db.listing.findUniqueOrThrow({ where: { id: `l-${id}` } })).commissionRate;

beforeAll(async () => {
  ({ prisma: db } = await import("./prisma"));
  await (await import("./runtime-schema")).ensureRuntimeSchema();
  ({ eksikKomisyonlariTamamla: tamamla } = await import("./komisyon-tamamla"));
});
afterAll(async () => { await db.$disconnect(); });

beforeEach(async () => {
  await db.commissionRule.deleteMany();
  await db.listing.deleteMany();
  await db.product.deleteMany();
  tyIstek.mockReset().mockImplementation(async ({ barcode }: { barcode?: string }) => ({
    content: barcode ? TY_URUNLERI.filter((u) => u.barcode === barcode) : TY_URUNLERI,
    totalPages: 1,
  }));
  hbIstek.mockReset().mockResolvedValue({
    last: true,
    data: [
      { merchantSku: "H1", barcode: "HB1", categoryName: "Askılıklar" },
      { merchantSku: "H2", barcode: "HB2", categoryName: "Askılıklar" },
      { merchantSku: "H3", barcode: "HB3", categoryName: "Yepyeni" },
    ],
  });
});

describe("boş komisyonları doldurma", () => {
  it("Trendyol: eşleştirilen ilanın oranı Trendyol'dan yazılır (ürün barkodu farklı olsa da)", async () => {
    await urun("a", { platform: "trendyol", barcode: "TY1" });
    const s = await tamamla(["a"]);
    expect(s).toEqual({ eksik: 1, tamamlanan: [{ urunId: "a", platform: "trendyol", oran: 0.21 }] });
    expect(await urunOrani("a")).toBe(0.21);
    expect((await db.product.findUniqueOrThrow({ where: { id: "a" } })).commissionSource).toBe("trendyol");
    expect(await ilanOrani("a")).toBeNull();
  });

  it("Trendyol oran bildirmiyorsa (0) boş kalır, sıfır yazılmaz", async () => {
    await urun("b", { platform: "trendyol", barcode: "TY2" });
    expect((await tamamla()).tamamlanan).toEqual([]);
    expect(await urunOrani("b")).toBeNull();
  });

  it("elle girilen ilan oranına ve var olan ürün oranına dokunulmaz, istek bile atılmaz", async () => {
    await urun("c", { platform: "trendyol", barcode: "TY1", commissionRate: 0.14 });
    await urun("d", { platform: "trendyol", barcode: "TY3" }, { commissionRate: 0.17 });
    expect(await tamamla()).toEqual({ eksik: 0, tamamlanan: [] });
    expect(tyIstek).not.toHaveBeenCalled();
    expect([await ilanOrani("c"), await urunOrani("c"), await urunOrani("d")]).toEqual([0.14, null, 0.17]);
  });

  it("Hepsiburada: aynı kategorideki ilanın oranı yazılır; örneği olmayan kategori boş kalır", async () => {
    await urun("ornek", { platform: "hepsiburada", externalSku: "H1", commissionRate: 0.22 });
    await urun("yeni", { platform: "hepsiburada", externalSku: "H2" });
    await urun("tek", { platform: "hepsiburada", externalSku: "H3" });
    const s = await tamamla();
    expect(s.eksik).toBe(2);
    expect(s.tamamlanan).toEqual([{ urunId: "yeni", platform: "hepsiburada", oran: 0.22 }]);
    expect([await ilanOrani("ornek"), await ilanOrani("yeni"), await ilanOrani("tek")]).toEqual([0.22, 0.22, null]);
    expect(await urunOrani("yeni")).toBeNull();
  });

  it("kullanıcının o pazaryeri için komisyon kuralı varsa yazılmaz (kuralın rakamı değişmesin)", async () => {
    await db.commissionRule.create({ data: { name: "HB", commissionRate: 0.1, platform: "hepsiburada" } });
    await urun("ornek", { platform: "hepsiburada", externalSku: "H1", commissionRate: 0.22 });
    await urun("yeni", { platform: "hepsiburada", externalSku: "H2" });
    expect((await tamamla()).tamamlanan).toEqual([]);
    expect(await ilanOrani("yeni")).toBeNull();
  });

  it("Trendyol yanıt vermezse Hepsiburada yine doldurulur", async () => {
    tyIstek.mockRejectedValue(new Error("kapalı"));
    await urun("a", { platform: "trendyol", barcode: "TY1" });
    await urun("ornek", { platform: "hepsiburada", externalSku: "H1", commissionRate: 0.22 });
    await urun("yeni", { platform: "hepsiburada", externalSku: "H2" });
    expect((await tamamla()).tamamlanan.map((t) => t.urunId)).toEqual(["yeni"]);
  });
});
