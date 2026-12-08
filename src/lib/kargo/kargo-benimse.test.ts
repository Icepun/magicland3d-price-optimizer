/**
 * PANELDEN AÇILMIŞ GÖNDERİLERİ BENİMSEME (8 Ara 2026). Kilitli kurallar:
 *  • Yalnız Shopify'da HepsiJet barkoduyla (ön ek + rakam) gönderilmiş, teslim işaretlenmemiş,
 *    iptal edilmemiş sipariş benimsenir; başka kargo, teslim işaretli, gönderilmemiş → dokunulmaz.
 *  • Benimseme HepsiJet'te hiçbir şey AÇMAZ/SİLMEZ, Shopify'a gönderim AÇMAZ (Musa siparişi kuralı:
 *    kurye almamış gönderi olduğu gibi kalır).
 *  • HepsiJet "teslim edildi" deyince Shopify'daki MEVCUT gönderime DELIVERED bir kez yazılır.
 *  • İki masaüstü aynı turda koşsa da teslim olayı BİR kez yazılır.
 *  • Test sunucusunun yerel veritabanında benimseme çalışmaz.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const tempDir = mkdtempSync(path.join(tmpdir(), "magicland-kargo-benimse-"));
process.env.DATABASE_URL = `file:${path.join(tempDir, "test.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

type Siparis = {
  id: string; name: string; createdAt: string; cancelledAt: string | null; fulfillmentStatus: string | null;
  delivered: boolean; trackingNumber: string | null; cargoProvider: string | null;
};

const h = vi.hoisted(() => ({
  takip: { status: "OK", data: [] } as unknown,
  siparisler: [] as Siparis[],
  gonderimler: {} as Record<string, { id: string; takipNo: string | null; teslimEdildi: boolean }[]>,
  cagrilar: [] as string[],
  teslimGecikmesiMs: 0,
}));

vi.mock("@/services/hepsijet-settings", () => ({
  hepsijetKimligi: async () => ({ ortam: "prod", kullaniciAdi: "k", sifre: "s" }),
}));
// Bilerek yalnız `takip` var: benimseme/takip HepsiJet'te gönderi açmaya ya da silmeye kalkarsa
// test "is not a function" ile düşer.
vi.mock("@/services/hepsijet-client", () => ({
  HepsijetClient: class {
    async takip(barkodlar: string[]) {
      h.cagrilar.push(`takip:${barkodlar.join(",")}`);
      return h.takip;
    }
  },
}));
vi.mock("@/services/shopify-settings", () => ({ getShopifyCredentials: async () => ({}) }));
vi.mock("@/services/shopify-client", () => ({
  ShopifyClient: class {
    async listOrders() {
      h.cagrilar.push("liste");
      return h.siparisler;
    }
    async kargoBilgisi(id: string) {
      h.cagrilar.push(`bilgi:${id}`);
      return { id, ad: "#", iptal: false, adres: null, kalemler: [], acikGonderimEmirleri: [], gonderimler: h.gonderimler[id] ?? [] };
    }
    async gonderimAc() {
      h.cagrilar.push("gonderimAc");
      return "gid://shopify/Fulfillment/YENI";
    }
    async teslimEdildiIsaretle(id: string) {
      if (h.teslimGecikmesiMs) await new Promise((r) => setTimeout(r, h.teslimGecikmesiMs));
      h.cagrilar.push(`teslim:${id}`);
    }
  },
}));

type Db = typeof import("@/lib/prisma").prisma;
let db: Db;
let takip: typeof import("./kargo-takip");
let benimse: typeof import("./kargo-benimse");

beforeAll(async () => {
  ({ prisma: db } = await import("@/lib/prisma"));
  await (await import("@/lib/runtime-schema")).ensureRuntimeSchema();
  takip = await import("./kargo-takip");
  benimse = await import("./kargo-benimse");
});

afterAll(async () => {
  delete process.env.MLHUB_KARGO_BENIMSE;
  await db?.$disconnect();
  rmSync(tempDir, { recursive: true, force: true });
});

const HESAP = {
  sirketAdi: "YUSUF BERKE ABANOZ", sirketKodu: "YSFBRKBNZ", aktarmaKodu: "YSFBRKBNZMENEMEN", barkodOnEki: "CPR",
  depo: { adresKimligi: "yusu-ysfbrkbnz-356", il: "İzmir", ilce: "MENEMEN", mahalle: "29 EKİM", adres: "29 Ekim Mh. 153 Sk. No:17" },
};

const siparis = (no: number, ek: Partial<Siparis> = {}): Siparis => ({
  id: `gid://shopify/Order/${no}`,
  name: `#${no}`,
  createdAt: "2026-11-30T10:00:00Z",
  cancelledAt: null,
  fulfillmentStatus: "FULFILLED",
  delivered: false,
  trackingNumber: `CPR${no}0000001`,
  cargoProvider: "Other",
  ...ek,
});

const durum = (barkod: string, deliveryStatus: string) => ({
  customerDeliveryNo: barkod,
  deliveryStatus,
  operationStatus: "X",
  lastTransaction: deliveryStatus === "DELIVERED" ? "Teslim Edildi" : "Teslimat Şubesinde",
  transactions: [{ transactionDateTime: "2026-12-04T09:19:00+03:00", transaction: "Teslim Edildi", deliveryStatus }],
});

const yazimlar = () => h.cagrilar.filter((c) => c === "gonderimAc" || c.startsWith("teslim:"));

beforeEach(async () => {
  await db.cargoShipment.deleteMany({});
  await db.appSetting.deleteMany({});
  await db.appSetting.create({ data: { key: "hepsijet.hesap", value: JSON.stringify(HESAP) } });
  process.env.MLHUB_KARGO_BENIMSE = "1";
  h.takip = { status: "OK", data: [] };
  h.siparisler = [];
  h.gonderimler = {};
  h.cagrilar = [];
  h.teslimGecikmesiMs = 0;
});

describe("benimsenecekler (saf)", () => {
  it("yalnız HepsiJet barkoduyla gönderilmiş, teslim işaretsiz, iptal olmamış sipariş", () => {
    const liste = [
      siparis(1229),
      siparis(1230, { trackingNumber: "814072022015", cargoProvider: "DHL eCommerce" }),
      siparis(1231, { delivered: true }),
      siparis(1237, { fulfillmentStatus: "UNFULFILLED", trackingNumber: null }),
      siparis(1238, { cancelledAt: "2026-12-01T00:00:00Z" }),
      siparis(1240, { trackingNumber: " CPR80669856469 " }),
      siparis(1241, { trackingNumber: "CPR955415094294" }),
      siparis(1242, { trackingNumber: "CPR955415094294" }), // aynı barkod iki siparişte → bir kez
      siparis(1243, { trackingNumber: "CPRX1234" }),
    ];
    const sonuc = benimse.benimsenecekler(liste, "CPR", new Set(), new Set());
    expect(sonuc.map((x) => [x.siparisNo, x.barkod])).toEqual([
      ["#1229", "CPR12290000001"],
      ["#1240", "CPR80669856469"],
      ["#1241", "CPR955415094294"],
    ]);
  });

  it("kaydı olan barkod ya da gönderisi kayıtlı sipariş atlanır", () => {
    const liste = [siparis(1229), siparis(1232), siparis(1233)];
    const sonuc = benimse.benimsenecekler(liste, "CPR", new Set(["CPR12290000001"]), new Set(["sh-1232"]));
    expect(sonuc.map((x) => x.siparisNo)).toEqual(["#1233"]);
  });

  it("barkod ön eki tanımlı değilse hiçbir şey benimsenmez", () => {
    expect(benimse.hepsijetBarkoduMu("CPR12345678901", "")).toBe(false);
    expect(benimse.hepsijetBarkoduMu("CPR12345678901", "cpr")).toBe(true);
    expect(benimse.hepsijetBarkoduMu("ARS12345678901", "CPR")).toBe(false);
  });
});

describe("takip turu + benimseme", () => {
  it("teslim edilmiş panel gönderisi: MEVCUT Shopify gönderimine teslim yazılır, yeni gönderim AÇILMAZ", async () => {
    h.siparisler = [siparis(1229), siparis(1236), siparis(1250, { trackingNumber: "CPR90080609710" })];
    h.gonderimler = {
      "gid://shopify/Order/1229": [{ id: "gid://shopify/Fulfillment/29", takipNo: "CPR12290000001", teslimEdildi: false }],
      "gid://shopify/Order/1236": [{ id: "gid://shopify/Fulfillment/36", takipNo: "CPR12360000001", teslimEdildi: false }],
      "gid://shopify/Order/1250": [{ id: "gid://shopify/Fulfillment/50", takipNo: "CPR90080609710", teslimEdildi: false }],
    };
    // 1229 teslim, 1236 şubede, 1250 (Musa) kurye henüz almadı → yanıtta yok.
    h.takip = { status: "OK", data: [durum("CPR12290000001", "DELIVERED"), durum("CPR12360000001", "DISPATCHING")] };

    const sonuc = await takip.kargoTakibiTuru();
    expect(sonuc).toMatchObject({ benimsenen: 3, shopifyTeslim: 1, shopifyGonderildi: 0 });
    expect(yazimlar()).toEqual(["teslim:gid://shopify/Fulfillment/29"]);

    const satirlar = await db.cargoShipment.findMany({ orderBy: { orderNumber: "asc" } });
    expect(satirlar.map((s) => [s.orderNumber, s.barcode, s.status, s.shopifyFulfillmentId, s.environment])).toEqual([
      ["#1229", "CPR12290000001", "teslim", "gid://shopify/Fulfillment/29", "prod"],
      ["#1236", "CPR12360000001", "yolda", "gid://shopify/Fulfillment/36", "prod"],
      ["#1250", "CPR90080609710", "olusturuldu", "gid://shopify/Fulfillment/50", "prod"],
    ]);
    expect(satirlar[0].shopifyDeliveredAtMs).toBeGreaterThan(0);
    // Teslim sahipliği iş bitince temizlenir.
    expect(await db.appSetting.count({ where: { key: { startsWith: "kargo.teslim." } } })).toBe(0);

    // İkinci tur: yeniden benimseme yok, ikinci teslim olayı yok.
    h.cagrilar = [];
    const ikinci = await takip.kargoTakibiTuru();
    expect(ikinci).toMatchObject({ benimsenen: 0, shopifyTeslim: 0 });
    expect(yazimlar()).toEqual([]);
    expect(h.cagrilar.some((c) => c.startsWith("bilgi:"))).toBe(false);
  });

  it("Shopify'da teslim işaretli gönderim benimsenmez", async () => {
    h.siparisler = [siparis(1229)];
    h.gonderimler = { "gid://shopify/Order/1229": [{ id: "gid://shopify/Fulfillment/29", takipNo: "CPR12290000001", teslimEdildi: true }] };
    expect((await takip.kargoTakibiTuru()).benimsenen).toBe(0);
    expect(await db.cargoShipment.count()).toBe(0);
  });

  it("test sunucusunun yerel veritabanında benimseme ÇALIŞMAZ", async () => {
    delete process.env.MLHUB_KARGO_BENIMSE;
    h.siparisler = [siparis(1229)];
    await takip.kargoTakibiTuru();
    expect(h.cagrilar).not.toContain("liste");
    expect(await db.cargoShipment.count()).toBe(0);
  });

  it("iki masaüstü aynı anda: teslim olayı BİR kez yazılır", async () => {
    h.siparisler = [siparis(1229)];
    h.gonderimler = { "gid://shopify/Order/1229": [{ id: "gid://shopify/Fulfillment/29", takipNo: "CPR12290000001", teslimEdildi: false }] };
    h.takip = { status: "OK", data: [durum("CPR12290000001", "DELIVERED")] };
    h.teslimGecikmesiMs = 30;
    const g = globalThis as unknown as { __MLHUB_KARGO_TURU__?: unknown };
    const birinci = takip.kargoTakibiTuru();
    g.__MLHUB_KARGO_TURU__ = undefined;
    const ikinci = takip.kargoTakibiTuru();
    await Promise.all([birinci, ikinci]);
    expect(h.cagrilar.filter((c) => c.startsWith("teslim:"))).toHaveLength(1);
    expect(await db.cargoShipment.count()).toBe(1);
  });
});
