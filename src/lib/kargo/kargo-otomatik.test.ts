/**
 * OTOMATİK KARGO (8 Ara 2026). Kilitli kurallar:
 *  • Otomatik kargo ilk çalıştığında başlangıç anı yazılır; ondan ÖNCE gelen sipariş hiç ele alınmaz.
 *  • Adres her alandan eminse HepsiJet'te gönderi açılır — etiket BASILMAZ, Shopify'a YAZILMAZ.
 *  • Emin değilse gönderi açılmaz; "onay" kaydı + masaüstü zil bildirimi (tür "kargo") düşer. Gönderi
 *    elle açılınca ikisi de kalkar.
 *  • 2 saatten eski sipariş otomatik açılmaz, sorulur (uygulama kapalıyken panelden açılmış olabilir).
 *  • Gönderi kaydı olan (iptal edilmiş dahil) siparişe dokunulmaz.
 *  • Kapalıyken hiçbir şey yapılmaz; yeniden açılınca başlangıç "şimdi"ye çekilir.
 *  • HepsiJet hata verirse 5 dk arayla 3 kez denenir, sonra sorulur.
 *  • Aynı siparişe iki gönderi açılamaz (Mac + Windows ya da elle + otomatik aynı anda).
 *  • Test sunucusunun yerel veritabanında çalışmaz.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ShopifyOrder } from "@/services/shopify-client";

const tempDir = mkdtempSync(path.join(tmpdir(), "magicland-kargo-otomatik-"));
process.env.DATABASE_URL = `file:${path.join(tempDir, "test.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

type Adres = { ad: string; soyad: string; address1: string; address2: string; city: string; province: string; zip: string; phone: string };

const h = vi.hoisted(() => ({
  ortam: "prod" as "prod" | "test",
  adresler: {} as Record<string, Adres | null>,
  cagrilar: [] as string[],
  olusturYaniti: null as null | { durum: number; govde: unknown },
  olusturGecikmesiMs: 0,
  kopuk: false,
  zpl: null as string | null,
}));

vi.mock("@/services/hepsijet-settings", () => ({
  hepsijetKimligi: async () => ({ ortam: h.ortam, kullaniciAdi: "k", sifre: "s" }),
}));
vi.mock("@/services/hepsijet-client", async (asil) => ({
  ...(await asil<typeof import("@/services/hepsijet-client")>()),
  HepsijetClient: class {
    async oturumuHazirla() {}
    async gonderiOlustur(govde: { deliveries?: Array<{ customerDeliveryNo?: string }> } & Record<string, unknown>) {
      if (h.olusturGecikmesiMs) await new Promise((r) => setTimeout(r, h.olusturGecikmesiMs));
      h.cagrilar.push("hj:olustur");
      if (h.kopuk) throw new Error("Zaman aşımı");
      return h.olusturYaniti ?? { durum: 200, govde: { status: "OK", data: [{ zpl: "^XA^XZ" }], gonderi: govde.customerDeliveryNo } };
    }
    async etiketZpl() {
      return h.zpl;
    }
    async gonderiSil(barkod: string) {
      h.cagrilar.push(`hj:sil:${barkod}`);
      return { durum: 200, govde: { status: "OK" } };
    }
  },
}));
vi.mock("./hepsijet-yerler", () => ({
  hepsijetIlleri: async () => [
    { id: 33, ad: "İZMİR", ilceler: [{ id: 1, ad: "MENEMEN" }, { id: 2, ad: "KARŞIYAKA" }] },
    { id: 34, ad: "İSTANBUL", ilceler: [{ id: 3, ad: "KADIKÖY" }, { id: 4, ad: "KARTAL" }] },
  ],
  hepsijetMahalleleri: async () => ["KAZIMDIRIK", "29 EKİM"],
}));
vi.mock("@/lib/etiket/kayit", () => ({ kopyaKaydet: () => h.cagrilar.push("etiket-kopyasi") }));
vi.mock("@/services/shopify-settings", () => ({ getShopifyCredentials: async () => ({}) }));
vi.mock("@/services/shopify-client", () => ({
  ShopifyClient: class {
    async kargoBilgisi(id: string) {
      h.cagrilar.push(`shopify:bilgi:${id.split("/").pop()}`);
      const a = h.adresler[id] ?? null;
      return {
        id,
        ad: `#${id.split("/").pop()}`,
        iptal: false,
        adres: a,
        acikGonderimEmirleri: ["gid://shopify/FulfillmentOrder/1"],
        gonderimler: [],
        kalemler: [{ ad: "Vazo", adet: 1, sku: null }],
      };
    }
    async gonderimAc() {
      h.cagrilar.push("shopify:gonderimAc");
      return "x";
    }
  },
}));

type Db = typeof import("@/lib/prisma").prisma;
let db: Db;
let oto: typeof import("./kargo-otomatik");
let onay: typeof import("./kargo-onay");
let gonder: typeof import("./hepsijet-gonder");

beforeAll(async () => {
  ({ prisma: db } = await import("@/lib/prisma"));
  await (await import("@/lib/runtime-schema")).ensureRuntimeSchema();
  oto = await import("./kargo-otomatik");
  onay = await import("./kargo-onay");
  gonder = await import("./hepsijet-gonder");
});

afterAll(async () => {
  delete process.env.MLHUB_KARGO_OTOMATIK;
  await db?.$disconnect();
  rmSync(tempDir, { recursive: true, force: true });
});

const HESAP = {
  sirketAdi: "TEST FIRMA", sirketKodu: "TSTKOD", aktarmaKodu: "TSTKODMENEMEN", barkodOnEki: "CPR",
  depo: { adresKimligi: "test-depo-1", il: "İzmir", ilce: "MENEMEN", mahalle: "29 EKİM", adres: "29 Ekim Mh. 1 Sk. No:1" },
};

/** Her alandan emin çözülen (uydurma) adres. */
const NET: Adres = {
  ad: "Deneme", soyad: "Kişi", address1: "Kazımdirik Mah.", address2: "372 Sok. No:5 D:3",
  city: "Menemen / İzmir", province: "İzmir", zip: "35660", phone: "+905321112233",
};
/** İlçe yalnız adres metninde — sorulmalı. */
const BELIRSIZ: Adres = { ...NET, address1: "Menemen Kazımdirik Mah 372 Sok", address2: "No 5", city: "İzmir" };

const T0 = Date.UTC(2026, 11, 8, 10, 0, 0);
const DK = 60_000;

const siparis = (no: number, ek: Partial<ShopifyOrder> = {}): ShopifyOrder => ({
  id: `gid://shopify/Order/${no}`,
  name: `#${no}`,
  createdAt: new Date(T0 + 5 * DK).toISOString(),
  cancelledAt: null,
  financialStatus: "PAID",
  fulfillmentStatus: "UNFULFILLED",
  totalAmount: 100,
  currency: "TRY",
  customerName: null,
  lines: [],
  linesTruncated: false,
  trackingNumber: null,
  cargoProvider: null,
  delivered: false,
  ...ek,
});

const hjAcma = () => h.cagrilar.filter((c) => c === "hj:olustur").length;
const ayar = async (key: string) => (await db.appSetting.findUnique({ where: { key } }))?.value ?? null;

/** Başlangıç anını T0'a sabitleyip turu çalıştır. */
async function tur(siparisler: ShopifyOrder[], simdi = T0 + 10 * DK) {
  return oto.otomatikKargoTuru(siparisler, simdi);
}

beforeEach(async () => {
  await db.cargoShipment.deleteMany({});
  await db.appSetting.deleteMany({});
  await db.notification.deleteMany({});
  await db.appSetting.create({ data: { key: "hepsijet.hesap", value: JSON.stringify(HESAP) } });
  await db.appSetting.create({ data: { key: onay.OTO_BASLANGIC, value: String(T0) } });
  process.env.MLHUB_KARGO_OTOMATIK = "1";
  oto.otomatikKargoBelleginiSifirla();
  h.ortam = "prod";
  h.adresler = {};
  h.cagrilar = [];
  h.olusturYaniti = null;
  h.olusturGecikmesiMs = 0;
  h.kopuk = false;
  h.zpl = null;
});

describe("saf kurallar", () => {
  it("aday: ödenmiş + gönderilmemiş + iptal edilmemiş + başlangıçtan sonra + bilinmeyen", () => {
    const liste = [
      siparis(1),
      siparis(2, { financialStatus: "PENDING" }),
      siparis(3, { fulfillmentStatus: "FULFILLED" }),
      siparis(4, { cancelledAt: new Date(T0).toISOString() }),
      siparis(5, { createdAt: new Date(T0 - DK).toISOString() }),
      siparis(6),
    ];
    const adaylar = oto.otomatikAdaylari(liste, T0, new Set(["sh-6"]));
    expect(adaylar.map((o) => o.name)).toEqual(["#1"]);
  });
});

describe("otomatik kargo turu", () => {
  it("adres netse gönderi açılır: etiket basılmaz, Shopify'a yazılmaz; ikinci tur hiçbir şey yapmaz", async () => {
    h.adresler["gid://shopify/Order/1260"] = NET;
    const s = await tur([siparis(1260)]);
    expect(s.acilan).toEqual(["#1260"]);
    expect(hjAcma()).toBe(1);
    expect(h.cagrilar).not.toContain("shopify:gonderimAc");
    const satir = await db.cargoShipment.findFirstOrThrow({ where: { externalOrderId: "sh-1260" } });
    expect(satir.status).toBe("olusturuldu");
    expect(satir.environment).toBe("prod");
    expect(satir.barcode).toMatch(/^CPR\d+$/);
    expect(await db.appSetting.count({ where: { key: { startsWith: "kargo.oto.s." } } })).toBe(0);
    expect(await db.appSetting.count({ where: { key: { startsWith: "kargo.ac." } } })).toBe(0); // kilit bırakıldı

    h.cagrilar = [];
    const ikinci = await tur([siparis(1260)], T0 + 12 * DK);
    expect(ikinci.acilan).toEqual([]);
    expect(h.cagrilar).toEqual([]);
  });

  it("adres belirsizse açılmaz, onay + zil bildirimi; elle açılınca ikisi de kalkar", async () => {
    h.adresler["gid://shopify/Order/1261"] = BELIRSIZ;
    const s = await tur([siparis(1261)]);
    expect(s.onaya).toEqual(["#1261"]);
    expect(hjAcma()).toBe(0);
    const bekleyen = await onay.onayBekleyenler();
    expect(bekleyen["sh-1261"]).toMatchObject({ no: "#1261", siparisId: "gid://shopify/Order/1261" });
    expect(bekleyen["sh-1261"].neden).toMatch(/İlçe/);
    const zil = await db.notification.findUniqueOrThrow({ where: { id: "kargo-onay:sh-1261" } });
    expect(zil.type).toBe("kargo");
    expect(zil.body).toContain("#1261");

    // Sonraki tur Shopify'a bile sormaz.
    h.cagrilar = [];
    await tur([siparis(1261)], T0 + 12 * DK);
    expect(h.cagrilar).toEqual([]);

    // Berke iki sütunlu ekranda düzeltip açar.
    await gonder.kargoGonderisiAc({
      siparisId: "gid://shopify/Order/1261",
      alici: { ad: "Deneme", soyad: "Kişi", telefon: "05321112233", il: "İZMİR", ilce: "MENEMEN", mahalle: null, adres: "Kazımdirik Mah 372 Sok No 5" },
    });
    expect(await onay.onayBekleyenler()).toEqual({});
    expect(await db.notification.count({ where: { id: "kargo-onay:sh-1261" } })).toBe(0);
  });

  it("onaydaki sipariş başka yoldan gönderilirse uyarı kalkar", async () => {
    h.adresler["gid://shopify/Order/1262"] = BELIRSIZ;
    await tur([siparis(1262)]);
    expect(Object.keys(await onay.onayBekleyenler())).toEqual(["sh-1262"]);
    await tur([siparis(1262, { fulfillmentStatus: "FULFILLED" })], T0 + 12 * DK);
    expect(await onay.onayBekleyenler()).toEqual({});
    expect(await db.notification.count()).toBe(0);
  });

  it("2 saatten eski sipariş açılmaz, sorulur — Shopify'a ve HepsiJet'e hiç gidilmez", async () => {
    h.adresler["gid://shopify/Order/1263"] = NET;
    const s = await tur([siparis(1263)], T0 + 5 * DK + oto.TAZELIK_MS + DK);
    expect(s.onaya).toEqual(["#1263"]);
    expect(h.cagrilar).toEqual([]);
    expect((await onay.onayBekleyenler())["sh-1263"].neden).toBe(oto.GEC_KALDI_NEDENI);
  });

  it("başlangıçtan önce gelen ve gönderi kaydı olan (iptal dahil) siparişe dokunulmaz", async () => {
    h.adresler["gid://shopify/Order/1250"] = NET;
    h.adresler["gid://shopify/Order/1264"] = NET;
    await db.cargoShipment.create({
      data: {
        id: "cs_1", platform: "shopify", externalOrderId: "sh-1264", orderNumber: "#1264", carrier: "hepsijet",
        environment: "prod", kind: "STD", barcode: "CPR1", status: "iptal", createdAtMs: T0, updatedAtMs: T0,
      },
    });
    await tur([siparis(1250, { createdAt: new Date(T0 - 60 * DK).toISOString() }), siparis(1264)]);
    expect(h.cagrilar).toEqual([]);
    expect(await onay.onayBekleyenler()).toEqual({});
  });

  it("ilk çalışmada başlangıç anı yazılır; o andan önceki siparişler ele alınmaz", async () => {
    await db.appSetting.deleteMany({ where: { key: onay.OTO_BASLANGIC } });
    h.adresler["gid://shopify/Order/1256"] = NET;
    const simdi = T0 + 30 * DK;
    await tur([siparis(1256)], simdi); // T0+5 dk'da gelmiş, otomatik kargo T0+30'da açıldı
    expect(await ayar(onay.OTO_BASLANGIC)).toBe(String(simdi));
    expect(h.cagrilar).toEqual([]);
  });

  it("kapalıyken hiçbir şey yapmaz; yeniden açılınca başlangıç şimdiye çekilir", async () => {
    h.adresler["gid://shopify/Order/1265"] = NET;
    await onay.otomatikKargoAyarla(false);
    expect(await onay.otomatikKargoAcikMi()).toBe(false);
    await tur([siparis(1265)]);
    expect(h.cagrilar).toEqual([]);
    await onay.otomatikKargoAyarla(true, T0 + 20 * DK);
    expect(await onay.otomatikKargoAcikMi()).toBe(true);
    expect(await ayar(onay.OTO_BASLANGIC)).toBe(String(T0 + 20 * DK));
    await tur([siparis(1265)], T0 + 21 * DK); // kapalıyken (T0+5) gelmişti → açılmaz
    expect(hjAcma()).toBe(0);
  });

  it("HepsiJet hata verirse 5 dk arayla 3 kez dener, sonra sorar", async () => {
    h.adresler["gid://shopify/Order/1266"] = NET;
    h.olusturYaniti = { durum: 400, govde: { status: "FAIL", message: "Geçici sorun" } };
    await tur([siparis(1266)], T0 + 10 * DK);
    expect(hjAcma()).toBe(1);
    await tur([siparis(1266)], T0 + 12 * DK); // 5 dk dolmadı
    expect(hjAcma()).toBe(1);
    await tur([siparis(1266)], T0 + 16 * DK);
    expect(hjAcma()).toBe(2);
    expect(await onay.onayBekleyenler()).toEqual({});
    const s = await tur([siparis(1266)], T0 + 22 * DK);
    expect(hjAcma()).toBe(3);
    expect(s.onaya).toEqual(["#1266"]);
    expect((await onay.onayBekleyenler())["sh-1266"].neden).toContain("Geçici sorun");
    expect(await db.cargoShipment.count()).toBe(0);
  });

  it.each(["kopuk", "sunucu", "bozuk"])("%s yanıtında ikinci barkod ve kör iptal yok, yeniden açılışta da korunur", async (tip) => {
    h.adresler["gid://shopify/Order/1270"] = NET;
    h.kopuk = tip === "kopuk";
    h.olusturYaniti = tip === "sunucu" ? { durum: 503, govde: { status: "FAIL" } } : { durum: 200, govde: null };
    await tur([siparis(1270)]);
    oto.otomatikKargoBelleginiSifirla();
    await tur([siparis(1270)], T0 + 22 * DK);
    expect(hjAcma()).toBe(1);
    expect(h.cagrilar.some((c) => c.startsWith("hj:sil:"))).toBe(false);
    const s = await db.cargoShipment.findFirstOrThrow();
    expect(s.status).toBe("dogrulama");
    await expect(gonder.kargoGonderisiAc({ siparisId: "gid://shopify/Order/1270", alici: {
      ad: "Deneme", soyad: "Kişi", telefon: "05321112233", il: "İZMİR", ilce: "MENEMEN", adres: "372 Sokak No 11",
    } })).rejects.toThrow(/doğrula/i);
    expect(hjAcma()).toBe(1);
    h.zpl = "^XA^XZ";
    expect((await gonder.bekleyenBarkoduDogrula(s.barcode)).durum).toBe("olusturuldu");
    expect(await db.cargoShipment.count()).toBe(1);
    expect(hjAcma()).toBe(1);
  });

  it("boş etiket yanıtı tek başına kapatmaz, panel teyidi ve bekleme gerekir", async () => {
    h.adresler["gid://shopify/Order/1271"] = NET;
    h.kopuk = true;
    await tur([siparis(1271)]);
    const { barcode } = await db.cargoShipment.findFirstOrThrow();
    await expect(gonder.bekleyenBarkoduDogrula(barcode, true)).rejects.toThrow("10 dakika");
    await db.cargoShipment.update({ where: { barcode }, data: { createdAtMs: Date.now() - 11 * DK } });
    await expect(gonder.bekleyenBarkoduDogrula(barcode)).rejects.toThrow(/doğrula/i);
    h.ortam = "test";
    await expect(gonder.bekleyenBarkoduDogrula(barcode, true)).rejects.toThrow(/ortamına/);
    h.ortam = "prod";
    expect((await gonder.bekleyenBarkoduDogrula(barcode, true)).durum).toBe("iptal");
    expect(h.cagrilar.some((c) => c.startsWith("hj:sil:"))).toBe(false);
    expect(await onay.onayBekleyenler()).toEqual({});
    oto.otomatikKargoBelleginiSifirla();
    await tur([siparis(1271)], T0 + 25 * DK);
    expect(hjAcma()).toBe(1);
  });

  it("onay yazımı çökerse önceden ayrılan barkod kalır", async () => {
    h.adresler["gid://shopify/Order/1272"] = NET;
    await db.$executeRawUnsafe(`CREATE TRIGGER ship_test BEFORE UPDATE ON "CargoShipment"
      WHEN OLD.status = 'dogrulama' AND NEW.status = 'olusturuldu'
      BEGIN SELECT RAISE(ABORT, 'Onay kesintisi'); END`);
    try {
      await tur([siparis(1272)]);
      oto.otomatikKargoBelleginiSifirla();
      await tur([siparis(1272)], T0 + 20 * DK);
      expect(hjAcma()).toBe(1);
      expect((await db.cargoShipment.findFirstOrThrow()).status).toBe("dogrulama");
    } finally {
      await db.$executeRawUnsafe("DROP TRIGGER ship_test");
    }
  });

  it("aynı siparişe aynı anda iki açma isteği → HepsiJet'te tek gönderi", async () => {
    h.adresler["gid://shopify/Order/1267"] = NET;
    h.olusturGecikmesiMs = 150;
    const girdi = {
      siparisId: "gid://shopify/Order/1267",
      alici: { ad: "Deneme", soyad: "Kişi", telefon: "05321112233", il: "İZMİR", ilce: "MENEMEN", mahalle: null, adres: "Kazımdirik Mah. 372 Sok. No:5" },
    };
    const sonuclar = await Promise.allSettled([gonder.kargoGonderisiAc(girdi), gonder.kargoGonderisiAc(girdi)]);
    expect(sonuclar.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const red = sonuclar.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(red.reason).toBeInstanceOf(gonder.KargoMesgul);
    expect(hjAcma()).toBe(1);
    expect(await db.cargoShipment.count()).toBe(1);
  });

  it("test ortamında ve test sunucusunun yerel veritabanında çalışmaz", async () => {
    h.adresler["gid://shopify/Order/1268"] = NET;
    h.ortam = "test";
    await tur([siparis(1268)]);
    expect(h.cagrilar).toEqual([]);
    h.ortam = "prod";
    delete process.env.MLHUB_KARGO_OTOMATIK;
    await tur([siparis(1268)]);
    expect(h.cagrilar).toEqual([]);
  });
});
