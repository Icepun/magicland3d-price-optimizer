import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const h = vi.hoisted(() => ({
  read: vi.fn(), write: vi.fn(), list: vi.fn(), settings: vi.fn(), upsert: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  remotePrisma: { integrationSecret: { findUnique: h.read, upsert: h.write }, appSetting: { findMany: h.list } },
  prisma: { appSetting: { findMany: h.settings, upsert: h.upsert }, $transaction: vi.fn() },
}));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: vi.fn() }));
vi.mock("@/lib/libsql-batch", () => ({ batchWrite: vi.fn(async () => true) }));
vi.mock("@/lib/r2", () => ({ invalidateR2Config: vi.fn() }));
import { invalidateR2Config } from "./r2";

import { encryptSecret } from "./crypto";
import { ortakKimlikOku, ortakKimlikYaz } from "./ortak-kimlik-deposu";
import { kimlikPaketle, ortakAnahtar } from "@/core/ortak-kimlik";
import { getOrdersCache, getOrdersCacheGeneration, hamCekimAl, hamCekimYaz, resetOrdersAfterRestore, setOrdersCache } from "./orders-cache";
import * as shop from "@/app/api/shopify/settings/route";
import * as hb from "@/app/api/hepsiburada/settings/route";
import * as ty from "@/app/api/trendyol/settings/route";
import * as status from "@/app/api/integrations/status/route";
import * as settings from "@/app/api/settings/route";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-baglanti-"));
let dir = "";
const file = (name: string) => path.join(dir, name + ".json");
const request = (body: unknown) => new NextRequest("http://localhost/api/settings",
  { method: "POST", body: JSON.stringify(body) });
const summary = () => status.GET(new Request("http://localhost/api/integrations/status?ozet=1"));

beforeEach(() => {
  vi.resetAllMocks();
  dir = fs.mkdtempSync(path.join(testRoot, "ayar-"));
  vi.stubEnv("TRENDYOL_CREDENTIAL_KEY", "gecici-test");
  vi.stubEnv("MLHUB_ORDERS_CACHE_FILE", "");
  vi.stubEnv("DATABASE_URL", "file:" + path.join(dir, "test.db"));
  vi.stubEnv("TURSO_DATABASE_URL", "");
  vi.stubEnv("TURSO_AUTH_TOKEN", "");
  for (const ad of ["SHOPIFY", "TRENDYOL", "HEPSIBURADA", "N11", "HEPSIJET"]) {
    vi.stubEnv(ad + "_SETTINGS_FILE", file(ad));
  }
  h.list.mockResolvedValue([{ key: "shopifyLastSyncAt", value: "2026-12-01" }]);
  h.read.mockResolvedValue(null);
  h.settings.mockResolvedValue([]);
  resetOrdersAfterRestore();
});
afterEach(() => vi.unstubAllEnvs());

it("bozuk kayıt boş mağaza gibi görünmez, diğer platformlar okunur", async () => {
  fs.writeFileSync(file("TRENDYOL"), "{");
  fs.writeFileSync(file("HEPSIBURADA"), "{");
  const res = await status.GET(new Request("http://localhost/api/integrations/status"));
  expect(await res.json()).toEqual({ shopify: false, trendyol: null, hepsiburada: null, n11: false });
  expect((await ty.GET()).ok).toBe(false);
  expect((await hb.GET()).ok).toBe(false);
});

it("form kaydında eski biçimdeki gizli alanlar boş bırakıldığında kaybolmaz", async () => {
  fs.writeFileSync(file("HEPSIBURADA"), JSON.stringify({
    merchantId: "m", password: encryptSecret("birinci"), username: encryptSecret("firma"),
  }));
  const response = await hb.POST(request({ merchantId: "m" }));
  expect(await response.json()).toMatchObject({ hasSecretKey: true, developerUsername: "firma" });
});

it("başka mağazaya eski anahtarı taşımaz, kullanılabilir kaydı bozmaz", async () => {
  const first = { shopDomain: "ilk.myshopify.com", storefrontAccessToken: "birinci", clientId: "test", clientSecret: "gizli" };
  expect((await shop.POST(request(first))).ok).toBe(true);
  expect((await shop.POST(request({ shopDomain: "yeni.myshopify.com" }))).status).toBe(400);
  expect(await (await shop.GET()).json()).toMatchObject({ shopDomain: first.shopDomain, hasStorefrontAccessToken: true });
  expect((await shop.POST(request({ shopDomain: "yeni.myshopify.com", storefrontAccessToken: "ikinci" }))).ok).toBe(true);
  expect(await (await shop.GET()).json()).toMatchObject({ hasClientSecret: false, clientId: "" });
});

it("satıcı değişiminde anahtar çiftini bölmez", async () => {
  await ty.POST(request({ sellerId: "1", apiKey: "deneme", apiSecret: "ilk" }));
  expect((await ty.POST(request({ sellerId: "2", apiKey: "ikinci" }))).status).toBe(400);
  expect(await (await ty.GET()).json()).toMatchObject({ sellerId: "1", hasApiSecret: true });
});

it("eşzamanlı ortak okumaları paylaşır, başka kaynağa taşımaz", async () => {
  vi.stubEnv("TURSO_AUTH_TOKEN", "gecici");
  const payload = kimlikPaketle({ sellerId: "1" }, ortakAnahtar("gecici"), new Uint8Array(16));
  h.read.mockResolvedValue({ payload });
  const results = await Promise.all(Array.from({ length: 12 }, () => ortakKimlikOku("trendyol")));
  expect(results.every(v => v?.sellerId === "1")).toBe(true);
  expect(h.read).toHaveBeenCalledTimes(1);
  h.read.mockResolvedValue(null);
  vi.stubEnv("DATABASE_URL", "file:ikinci.db");
  expect(await ortakKimlikOku("trendyol")).toBeNull();
});

it("geç dönen eski okuma yeni kaydı geri alamaz", async () => {
  vi.stubEnv("TURSO_AUTH_TOKEN", "gecici2");
  let release!: (r: null) => void;
  h.read.mockReturnValueOnce(new Promise(r => { release = r; }));
  const p = ortakKimlikOku("n11");
  await vi.waitFor(() => expect(h.read).toHaveBeenCalledTimes(1));
  await ortakKimlikYaz("n11", { appKey: "guncel" });
  release(null);
  await p;
  expect(await ortakKimlikOku("n11")).toEqual({ appKey: "guncel" });
});

it("ortak kayıt yazılamadığında sessiz başarı dönmez ve yerel kopya kalır", async () => {
  vi.stubEnv("TURSO_AUTH_TOKEN", "gecici3");
  h.write.mockRejectedValue(new Error("yapay-kesinti"));
  const res = await shop.POST(request({ shopDomain: "ilk.myshopify.com", storefrontAccessToken: "deneme" }));
  expect(res.ok).toBe(false);
  expect((await res.json()).error).toMatch(/bilgisayara kaydedildi/);
  expect(fs.existsSync(file("SHOPIFY"))).toBe(true);
});

it("özet yalnız sayıları ve tarihleri taşır, sipariş satırlarını ve hata içeriğini taşımaz", async () => {
  setOrdersCache({ orders: Array.from({ length: 1000 }, () => ({ customer: "örnek" })),
    trendyol: { ok: false, error: "özel" }, shopify: { ok: true, count: 17 } }, getOrdersCacheGeneration());
  const response = await summary();
  const data = await response.json();
  expect(data.siparis.shopify).toEqual({ ok: true, count: 17 });
  expect(data.tarihler.shopifyLastSyncAt).toBe("2026-12-01");
  expect(JSON.stringify(data)).not.toMatch(/özel|örnek/);
  expect(h.list).toHaveBeenCalledTimes(1);
  expect(h.list.mock.calls[0][0].where.key.in).toHaveLength(4);
});

it("sipariş kaydı yoksa canlı sorgu başlatmaz, eksik tarih verisini hiç eşitlenmedi saymaz", async () => {
  h.list.mockRejectedValue(new Error("yapay-kesinti"));
  expect(await (await summary()).json()).toMatchObject({ siparis: null, tarihler: null });
});

it("bağlantı değişikliği eski hesapla yapılan ham ve hesaplanmış siparişleri temizler", async () => {
  hamCekimYaz({ old: 1 });
  setOrdersCache({ orders: [] }, getOrdersCacheGeneration());
  await shop.POST(request({ shopDomain: "ilk.myshopify.com", storefrontAccessToken: "ilk" }));
  expect(getOrdersCache()).toBeNull();
  expect(hamCekimAl(99999)).toBeNull();
});

it.each([null, ["x"], { vatRate: [12] }, { costLaborPerHour: "  " }, { r2SecretAccessKey: {} }])(
  "geçersiz genel ayar gövdesini veritabanına gitmeden reddeder (%#)", async body => {
    expect((await settings.POST(request(body))).status).toBe(400);
    expect(h.settings).not.toHaveBeenCalled();
  }
);

it("ortak kayıt okunamazsa eski yerel bilgiyi diğer hesabın üzerine yazmaz", async () => {
  vi.stubEnv("TURSO_AUTH_TOKEN", "gecici");
  h.read.mockRejectedValue(new Error("kesinti"));
  const res = await shop.POST(request({ shopDomain: "ilk.myshopify.com" }));
  expect(res.status).toBe(503);
  expect(h.write).not.toHaveBeenCalled();
  expect(fs.existsSync(file("SHOPIFY"))).toBe(false);
});

it("iki kısmi kayıt sırayla birleşir ve gizli alanlar yanıta dönmez", async () => {
  const save = (data: object) => ty.POST(request({ sellerId: "1", ...data }));
  const results = await Promise.all([save({ apiKey: "anahtar-uzun-123" }), save({ apiSecret: "gizli-anahtar-456" })]);
  expect(results.every(r => r.ok)).toBe(true);
  const current = await (await ty.GET()).json();
  expect(current).toMatchObject({ hasApiSecret: true, hasApiKey: true });
  expect(JSON.stringify(current)).not.toMatch(/anahtar-uzun-123|gizli-anahtar-456/);
});

it("ayrı rota paketleri aynı sipariş hafızasını görür ve birlikte temizler", async () => {
  setOrdersCache({ orders: [] }, getOrdersCacheGeneration());
  vi.resetModules();
  const diger = await import("./orders-cache");
  expect(diger.getOrdersCache()?.body.orders).toEqual([]);
  diger.resetOrdersAfterRestore();
  expect(getOrdersCache()).toBeNull();
});

it("yalnız depolama ayarı değiştiğinde sürmekte olan R2 okuması geçersizleşir", async () => {
  await settings.POST(request({ vatRate: "18,5" }));
  expect(invalidateR2Config).not.toHaveBeenCalled();
  await settings.POST(request({ r2Bucket: "yeni" }));
  expect(invalidateR2Config).toHaveBeenCalledTimes(1);
});
