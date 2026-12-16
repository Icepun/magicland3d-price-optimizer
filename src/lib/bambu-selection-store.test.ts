import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetProcessSingleton } from "@/core/printers/process-singleton";
import { parcaBlogunda, satirDiziniCikar, sonrakiKatmanBasi } from "@/core/printers/bambu-atlama";
import type { BambuNesneBilgisi } from "@/core/printers/bambu-objects";

const h = vi.hoisted(() => ({
  ara: vi.fn(), atla: vi.fn(), durum: vi.fn(), dizin: vi.fn(), gerekli: vi.fn(),
}));
vi.mock("./prisma", () => ({ prisma: {
  printerConfig: { findMany: h.ara }, productModelFile: { findMany: h.ara },
} }));
vi.mock("@/core/printers/bambu", () => ({
  getBambuStatus: h.durum, bambuSkipObjects: h.atla, bambuAyniBaski: () => true,
  bambuAtlamaGorunumu: () => ({ atlanan: [], bekleyen: [], atlanmayan: [] }),
  bambuAtlamaDiziniGerekli: h.gerekli, bambuAtlamaDiziniVer: h.dizin,
}));

const yazici = "a2l-test";
const md5 = "f01953eedc1234567890123456789012";
const ad = "Ornek-secim-" + md5.slice(0, 10);
const bilgi: BambuNesneBilgisi = { etiketli: true, plaka: 2, nesneler: [
  { id: 20, ad: "Sağ", bbox: [2, 3, 10, 12] },
  { id: 42, ad: "Sol", bbox: [14, 3, 23, 12] },
] };
const dizin = satirDiziniCikar(Buffer.from([
  "; CHANGE_LAYER", "; start printing object, unique label id: 20", "G1 X7", "; stop printing object",
  "; CHANGE_LAYER", "; start printing object, unique label id: 42", "G1 X19", "; stop printing object",
].join("\n")));
let dir: string;

async function ac() {
  vi.resetModules();
  for (const ad of ["bambuSeciliPlakalar", "bambuParcaBilgisi", "bambuBasilanDosya", "bambuSatirDizini",
    "bambuSatirDiziniYukleniyor", "telefonParcalari"]) resetProcessSingleton(ad);
  return import("./bambu-parts");
}

async function kaydet() {
  const api = await ac();
  expect(await api.rememberBambuSelection(yazici, ad, bilgi, dizin, md5)).toBe(true);
  const files = await fs.readdir(dir, { recursive: true });
  return path.join(dir, files.find(f => f.endsWith(".idx"))!);
}

beforeEach(async () => {
  vi.resetAllMocks();
  h.ara.mockResolvedValue([]);
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "bambu-secim-"));
  vi.stubEnv("MLHUB_ROUTE_CACHE_DIR", dir);
  vi.stubEnv("DATABASE_URL", "file:" + path.join(dir, "test.db"));
  vi.stubEnv("TURSO_DATABASE_URL", "");
  vi.stubEnv("TURSO_AUTH_TOKEN", "");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("12 saat sonra ve yeni oturumda aynı plakayı tek okumayla getirir", async () => {
  const ilk = await ac();
  expect(await ilk.rememberBambuSelection(yazici, ad, bilgi, dizin, md5)).toBe(true);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 12 * 3600_000);
  expect(await ilk.bambuParcaBilgisi(yazici, ad)).toEqual(bilgi);
  const yeni = await ac();
  const oku = vi.spyOn(fs, "open");
  const [liste, satir] = await Promise.all([
    yeni.bambuParcaBilgisi(yazici, "/cache/" + ad + ".3mf"), yeni.bambuSatirDizini(yazici, ad),
  ]);
  expect(oku).toHaveBeenCalledTimes(1);
  expect(liste).toEqual(bilgi);
  expect(satir).toEqual(dizin);
  expect(satir!.katmanlar).toBeInstanceOf(Int32Array);
  expect(satir!.bloklar.get(42)).toBeInstanceOf(Int32Array);
  expect(sonrakiKatmanBasi(satir!, 2)).toBe(5);
  expect(parcaBlogunda(satir!, 20, 3)).toBe(true);
  expect(parcaBlogunda(satir!, 20, 7)).toBe(false);
  expect(h.ara).not.toHaveBeenCalled();
});

it("telefon yeni işin kimliklerini verir, eski komutu canlandırmaz, dizin doğru işe gider", async () => {
  await kaydet();
  const api = await ac();
  const { bambuTelefonParcalari } = await import("@/core/printers/telefon-parcalar");
  const tel = (key: string) => bambuTelefonParcalari(yazici, "localhost", "deneme", "test", ad, key);
  expect((await tel("ilk")).parcalar.map(p => p.ad).sort()).toEqual(["ilk:20", "ilk:42"]);
  expect((await tel("yeni")).parcalar.map(p => p.ad).sort()).toEqual(["yeni:20", "yeni:42"]);
  h.durum.mockResolvedValue({ jobKey: "yeni", filename: ad });
  await expect(api.bambuCanliIptal(yazici, "localhost", "deneme", "test", "ilk", ["20"]))
    .rejects.toThrow("Baskı değişti");
  expect(h.atla).not.toHaveBeenCalled();
  h.gerekli.mockReturnValue(ad);
  await api.bambuCanliIptal(yazici, "localhost", "deneme", "test", "yeni", ["20"]);
  expect(h.atla).toHaveBeenCalledOnce();
  expect(h.atla).toHaveBeenCalledWith("localhost", "deneme", "test", [20],
    { jobKey: "yeni", tumIdler: [20, 42], hemenDon: true });
  await vi.waitFor(() => expect(h.dizin).toHaveBeenCalledWith("localhost", "test", ad, dizin));
});

it("yazıcı, imzalı ad ve veritabanı farklıysa özgün tam plakaya dönmez", async () => {
  await kaydet();
  const api = await ac();
  expect(await api.bambuParcaBilgisi(yazici, ad)).toEqual(bilgi);
  expect(await api.bambuParcaBilgisi("a1", ad)).toBeNull();
  expect(await api.bambuParcaBilgisi(yazici, ad.replace("Ornek", "Diger"))).toBeNull();
  expect(await api.bambuSatirDizini(yazici, ad.slice(0, -1) + "a")).toBeNull();
  vi.stubEnv("DATABASE_URL", "file:baska.db");
  expect(await api.bambuParcaBilgisi(yazici, ad)).toBeNull();
  expect(await api.bambuSatirDizini(yazici, ad)).toBeNull();
  expect(h.ara).not.toHaveBeenCalled();
});

it("başka imzaya taşınan kayıt geçerli bir sağlama toplamıyla bile açılmaz", async () => {
  const bir = await kaydet();
  const api = await ac();
  const md = "a" + md5.slice(1);
  const diger = "Ornek-secim-" + md.slice(0, 10);
  expect(await api.rememberBambuSelection(yazici, diger, bilgi, dizin, md)).toBe(true);
  const files = await fs.readdir(path.dirname(bir));
  const iki = path.join(path.dirname(bir), files.find(f => f !== path.basename(bir))!);
  await fs.copyFile(bir, iki);
  const yeni = await ac();
  expect(await yeni.bambuParcaBilgisi(yazici, diger)).toBeNull();
  expect(await yeni.bambuParcaBilgisi(yazici, ad)).toEqual(bilgi);
});

it("yarım yazımda iptali reddeder, kayıt düzelince yeniden dener", async () => {
  const file = await kaydet();
  const tam = await fs.readFile(file);
  await fs.writeFile(file, tam.subarray(0, tam.length - 2));
  const api = await ac();
  h.durum.mockResolvedValue({ filename: ad, jobKey: "is" });
  await expect(api.bambuCanliIptal(yazici, "localhost", "deneme", "test", "is", ["20"]))
    .rejects.toThrow("doğrulanamadı");
  expect(h.atla).not.toHaveBeenCalled();
  expect(await api.bambuSatirDizini(yazici, ad)).toBeNull();
  await fs.writeFile(file, tam);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
  expect(await api.bambuParcaBilgisi(yazici, ad)).toEqual(bilgi);
  expect(h.ara).not.toHaveBeenCalled();
});

it.each(["eksik", "sırasız", "kimlik", "aralık"])("geçersiz satır diziniyle parça listesi de reddedilir (%s)", async kusur => {
  const file = await kaydet();
  const veri = JSON.parse((await fs.readFile(file, "utf8")).slice(65));
  if (kusur === "eksik") veri.bloklar.pop();
  if (kusur === "sırasız") veri.katmanlar.reverse();
  if (kusur === "kimlik") veri.bloklar[0][0] = 80;
  if (kusur === "aralık") veri.bloklar[0][1].pop();
  const json = JSON.stringify(veri);
  await fs.writeFile(file, createHash("sha256").update(json).digest("hex") + "\n" + json);
  const api = await ac();
  expect(await api.bambuParcaBilgisi(yazici, ad)).toBeNull();
  expect(await api.bambuSatirDizini(yazici, ad)).toBeNull();
});

it("disk yazımı başarısız olsa da aynı oturumda seçim kullanılabilir", async () => {
  const api = await ac();
  const bozuk = path.join(dir, "klasor-degil");
  await fs.writeFile(bozuk, "örnek");
  vi.stubEnv("MLHUB_ROUTE_CACHE_DIR", bozuk);
  expect(await api.rememberBambuSelection(yazici, ad, bilgi, dizin, md5)).toBe(false);
  expect(await api.bambuParcaBilgisi(yazici, ad)).toEqual(bilgi);
  expect(await api.bambuSatirDizini(yazici, ad)).toEqual(dizin);
  expect(await (await ac()).bambuParcaBilgisi(yazici, ad)).toBeNull();
});

it("yazıcı başına son sekiz dosyayı tutar, diğer yazıcının etkin kaydını ve ilgisiz dosyayı korur", async () => {
  const file = await kaydet();
  const api = await ac();
  const not = path.join(path.dirname(file), "not.txt");
  await fs.writeFile(not, "kalmalı");
  expect(await api.rememberBambuSelection("ikinci", ad, bilgi, dizin, md5)).toBe(true);
  for (let i = 1; i <= 9; i++) {
    expect(await api.rememberBambuSelection(yazici, i + ad, bilgi, dizin, md5)).toBe(true);
  }
  expect((await fs.readdir(path.dirname(file))).filter(f => f.endsWith(".idx"))).toHaveLength(8);
  expect(await fs.readFile(not, "utf8")).toBe("kalmalı");
  const yeni = await ac();
  expect(await yeni.bambuParcaBilgisi("ikinci", ad)).toEqual(bilgi);
  expect(await yeni.bambuParcaBilgisi(yazici, "9" + ad)).toEqual(bilgi);
});
