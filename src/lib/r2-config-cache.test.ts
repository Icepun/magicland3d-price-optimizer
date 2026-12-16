/**
 * R2 AYAR ÖNBELLEĞİ — "başlıyor… %0" ekranında beklenen sürenin büyük kısmı buydu.
 *
 * `getR2Config()` yükleme akışında en az DÖRT kez çağrılıyor (imzalı URL, doğrulama, dosyayı
 * okuma, yazıcıya gönderme) ve her seferi uzak Turso'ya bir tur atıyordu: en iyi ihtimalle
 * ~80 ms, veritabanı takılıyken saniyeler. Dosya daha yola çıkmadan ayar sorgusu bekleniyordu.
 *
 * İKİ KIRMIZI ÇİZGİ:
 *  1) BOŞ sonuç önbelleklenmemeli — kullanıcı R2'yi ilk kez kurduğunda bir dakika boyunca
 *     "bulut kapalı" görürdü.
 *  2) Ayarlar kaydedilince önbellek DÜŞMELİ — yeni anahtarlar anında geçerli olsun.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ read: vi.fn(), client: vi.fn(), send: vi.fn(), signed: vi.fn() }));
vi.mock("./prisma", () => ({ remotePrisma: { appSetting: { findMany: h.read } } }));
vi.mock("./runtime-schema", () => ({ ensureRuntimeSchema: vi.fn() }));
vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class { constructor(v: unknown) { h.client(v); } send = h.send; },
  HeadBucketCommand: class {}, PutObjectCommand: class {},
}));
vi.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: h.signed }));

import { getR2Config, headBucket, invalidateR2Config, testIcinR2 } from "./r2";
import { POST } from "@/app/api/storage/r2-test/route";

const cfg = { accountId: "ornek", bucket: "deneme", accessKeyId: "bir", secretAccessKey: "iki" };
const body = { r2AccountId: "ornek", r2Bucket: "deneme", r2AccessKeyId: "bir", r2SecretKey: "iki" };
const rows = Object.entries(body).map(([key, value]) => ({ key, value }));
const post = (data: unknown) => POST(new Request("http://localhost/api/storage/r2-test",
  { method: "POST", body: JSON.stringify(data) }));

beforeEach(() => {
  vi.resetAllMocks();
  h.read.mockResolvedValue(rows);
  h.signed.mockResolvedValue("https://ornek.invalid/yukle");
  invalidateR2Config();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("R2 ayarları", () => {
  it("eşzamanlı okumalar tek sorguyu paylaşır, bir dakika sonra yeni sorgu gider", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const an = Date.now();
    const all = await Promise.all(Array.from({ length: 12 }, () => getR2Config()));
    expect(all.every(x => x?.bucket === "deneme")).toBe(true);
    await getR2Config();
    expect(h.read).toHaveBeenCalledTimes(1);
    vi.setSystemTime(an + 60_001);
    await getR2Config();
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it("boş sonuç ve başarısız okuma sonraki kurulumu gizlemez", async () => {
    h.read.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("örnek hata"));
    expect(await getR2Config()).toBeNull();
    await expect(getR2Config()).rejects.toThrow("örnek hata");
    expect(await getR2Config()).toEqual(cfg);
  });

  it("kaynak değiştiğinde önceki hesaba ait değer dönmez", async () => {
    vi.stubEnv("TURSO_DATABASE_URL", "");
    vi.stubEnv("DATABASE_URL", "file:ornek1.db");
    await getR2Config();
    vi.stubEnv("DATABASE_URL", "file:ornek2.db");
    h.read.mockResolvedValue([]);
    expect(await getR2Config()).toBeNull();
  });

  it("ayar kaydından önce başlayan eski okuma yeni ayarı ezmez", async () => {
    let done!: (v: typeof rows) => void;
    h.read.mockReturnValueOnce(new Promise(r => { done = r; }));
    const first = getR2Config();
    invalidateR2Config();
    expect(await getR2Config()).toEqual(cfg);
    done([]);
    await expect(first).rejects.toThrow("değişti");
    expect(await getR2Config()).toEqual(cfg);
    expect(h.read).toHaveBeenCalledTimes(2);
  });

  it("istemci tekrar kullanılır, yalnız gizli anahtar değişince de yenilenir", async () => {
    await headBucket(cfg);
    await headBucket({ ...cfg });
    expect(h.client).toHaveBeenCalledTimes(1);
    await headBucket({ ...cfg, secretAccessKey: "yeni" });
    expect(h.client).toHaveBeenCalledTimes(2);
    invalidateR2Config();
    await headBucket(cfg);
    expect(h.client).toHaveBeenCalledTimes(3);
  });

  it("başka hesaba veya erişim kimliğine eski anahtarı taşımaz", async () => {
    expect(await testIcinR2({ ...cfg, accountId: "baska", secretAccessKey: "" })).toBeNull();
    expect(await testIcinR2({ ...cfg, accessKeyId: "diger", secretAccessKey: "" })).toBeNull();
    expect(await testIcinR2({ ...cfg, bucket: "yedek", accessKeyId: "", secretAccessKey: "" })).toEqual({ ...cfg, bucket: "yedek" });
  });

  it("bozuk ve eksik testte depolamaya istek gitmez", async () => {
    expect((await post({})).status).toBe(400);
    expect((await post({ ...body, r2AccountId: "diger", r2SecretKey: "" })).status).toBe(400);
    expect(h.send).not.toHaveBeenCalled();
  });

  it("taslağın testi etkin hesabı değiştirmez, hata halinde yükleme bağlantısı üretilmez", async () => {
    await getR2Config();
    const draft = { ...body, r2Bucket: "ikinci" };
    h.send.mockRejectedValueOnce(new Error("örnek"));
    expect((await post(draft)).ok).toBe(false);
    expect(h.signed).not.toHaveBeenCalled();
    const res = await post(draft);
    expect(await res.json()).toEqual({ ok: true, corsTestUrl: "https://ornek.invalid/yukle" });
    expect(await getR2Config()).toEqual(cfg);
    expect(h.read).toHaveBeenCalledTimes(1);
  });
});
