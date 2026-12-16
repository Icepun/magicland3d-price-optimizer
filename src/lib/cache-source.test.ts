import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cacheSourceId, ordersCachePath, writeCacheFile } from "./cache-source";

let dir: string;
const key = "finance-monthly:v10:12";
const source = (name: string) => vi.stubEnv("DATABASE_URL", "file:" + name + ".db");

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-source-"));
  vi.stubEnv("TURSO_DATABASE_URL", "");
  vi.stubEnv("TURSO_REPLICA_PATH", "");
  vi.stubEnv("TURSO_DISABLE_EMBEDDED_REPLICA", "");
  vi.stubEnv("MLHUB_ROUTE_CACHE_DIR", dir);
  vi.stubEnv("MLHUB_ORDERS_CACHE_FILE", path.join(dir, "orders-cache.json"));
  source("A");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetModules();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("veritabanına özel rapor ve sipariş kayıtları", () => {
  it("Turso önce gelir, anahtar yenilemesi kaynağı değiştirmez, adres dosyada görünmez", async () => {
    const local = cacheSourceId();
    vi.stubEnv("TURSO_DATABASE_URL", "libsql://my-store.invalid");
    vi.stubEnv("TURSO_AUTH_TOKEN", "first-token");
    const cloud = cacheSourceId();
    expect(cloud).not.toBe(local);
    source("B");
    vi.stubEnv("TURSO_AUTH_TOKEN", "second-token");
    expect(cacheSourceId()).toBe(cloud);
    const { swr } = await import("./route-cache");
    await swr(key, 60_000, async () => 12);
    const [file] = fs.readdirSync(dir);
    expect(file + fs.readFileSync(path.join(dir, file), "utf8")).not.toMatch(/my-store|token/);
    vi.stubEnv("TURSO_REPLICA_PATH", path.join(dir, "replica.db"));
    expect(cacheSourceId()).not.toBe(cloud);
    vi.stubEnv("TURSO_DISABLE_EMBEDDED_REPLICA", "1");
    expect(cacheSourceId()).toBe(cloud);
  });

  it("kimliği belirsiz ve geçici kaynaklar diske yazılmaz", async () => {
    const { swr } = await import("./route-cache");
    for (const url of ["", "file::memory:", "file:session?mode=memory&cache=shared"]) {
      vi.stubEnv("DATABASE_URL", url);
      expect(ordersCachePath(cacheSourceId())).toBeNull();
      await swr(url, 1, async () => 5);
    }
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("sıcak bellekte ve yedi gün sonraki ilk disk yanıtında B kendi tutarını alır", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const a = await import("./route-cache");
    await a.swr(key, 60_000, async () => 100);
    await a.swr("finance-monthly:cold", 60_000, async () => 101);
    source("B");
    expect(a.swrKayitZamani(key)).toBeNull();
    expect(await a.swr(key, 60_000, async () => 700)).toBe(700);
    source("A");
    expect(await a.swr(key, 60_000, async () => 0)).toBe(100);
    vi.setSystemTime(Date.now() + 7 * 86_400_000);
    vi.resetModules();
    source("B");
    const b = await import("./route-cache");
    expect(await b.swr("finance-monthly:cold", 60_000, async () => 701)).toBe(701);
  });

  it("yanlış isimle kopyalanmış başka bir veritabanının gövdesi okunmaz", async () => {
    const a = await import("./route-cache");
    await a.swr(key, 60_000, async () => 100);
    const [file] = fs.readdirSync(dir);
    const id = cacheSourceId()!;
    source("B");
    fs.copyFileSync(path.join(dir, file), path.join(dir, file.replace(id, cacheSourceId()!)));
    expect(await a.swr(key, 60_000, async () => 700)).toBe(700);
  });

  it("geç biten hesap yeni kaynağın belleğini veya diskini doldurmaz", async () => {
    const { swr } = await import("./route-cache");
    let finish!: (n: number) => void;
    const late = swr(key, 60_000, () => new Promise<number>(resolve => { finish = resolve; }));
    source("B");
    expect(await swr(key, 60_000, async () => 700)).toBe(700);
    finish(100);
    await expect(late).rejects.toThrow("Veritabanı değişti");
    expect(fs.readdirSync(dir)).toHaveLength(1);
    expect(await swr(key, 60_000, async () => 0)).toBe(700);
  });

  it("grupları gövde açmadan temizler, diğer kaynağa ve ilgisiz dosyalara dokunmaz", async () => {
    const { swr, bustCaches, bustCache } = await import("./route-cache");
    await swr(key, 60_000, async () => 100);
    source("B");
    await swr(key, 60_000, async () => 700);
    await swr("products:active", 60_000, async () => 12);
    await swr("models:test", 60_000, async () => 13);
    fs.writeFileSync(path.join(dir, "legacy.json"), JSON.stringify({ format: 1, key }));
    const open = vi.spyOn(fs, "openSync");
    bustCaches(["finance-monthly:", "products:"]);
    expect(open).not.toHaveBeenCalled();
    expect(fs.readdirSync(dir)).toHaveLength(3);
    bustCache();
    expect(fs.readdirSync(dir)).toHaveLength(2);
    expect(fs.existsSync(path.join(dir, "legacy.json"))).toBe(true);
    source("A");
    expect(await swr(key, 60_000, async () => 0)).toBe(100);
  });

  it("kısmi ön ek temizliği yalnız ilgili grubun başlıklarını okur", async () => {
    const { swr, bustCaches } = await import("./route-cache");
    await swr("products:profitability:v2", 60_000, async () => 100);
    await swr("products:active", 60_000, async () => 20);
    await swr("models:v1", 60_000, async () => 10);
    await swr(key, 60_000, async () => 12);
    const read = vi.spyOn(fs, "readSync");
    bustCaches(["finance-monthly:", "products:profitability"]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(fs.readdirSync(dir)).toHaveLength(2);
    vi.resetModules();
    const cold = await import("./route-cache");
    expect(await cold.swr("products:active", 60_000, async () => 0)).toBe(20);
    expect(await cold.swr("products:profitability:v2", 60_000, async () => 0)).toBe(0);
    expect(await cold.swr("models:v1", 60_000, async () => 0)).toBe(10);
  });

  it("eski sipariş, pazaryeri durumu ve ham çekim kaynak değişimini aşmaz", async () => {
    const orders = await import("./orders-cache");
    const { readFinanceSourceHealth } = await import("./finance-report-meta");
    const gen = orders.getOrdersCacheGeneration();
    orders.setOrdersCache({ orders: ["A"], dataComplete: true }, gen);
    orders.hamCekimYaz(["A"]);
    orders.setOrdersRefreshing(true);
    expect(readFinanceSourceHealth().complete).toBe(true);
    source("B");
    expect(orders.isOrdersRefreshing()).toBe(false);
    expect(orders.hamCekimAl(60_000)).toBeNull();
    expect(orders.setOrdersCache({ orders: ["A"] }, gen)).toBe(false);
    expect(readFinanceSourceHealth().complete).toBeNull();
    expect(orders.getOrdersCache()).toBeNull();
    orders.setOrdersCache({ orders: ["B"] }, orders.getOrdersCacheGeneration());
    vi.resetModules();
    const cold = await import("./orders-cache");
    expect(cold.getOrdersCache()?.body.orders).toEqual(["B"]);
    cold.invalidateOrdersCache();
    source("A");
    expect(cold.getOrdersCache()?.body.orders).toEqual(["A"]);
  });

  it("eski kaynağın devam eden sipariş hesabını yeni kaynağa taşımaz", async () => {
    const { computeOrdersShared, getOrdersCache } = await import("./orders-cache");
    const late = computeOrdersShared(async () => ({ orders: ["A"] }));
    source("B");
    await expect(late).rejects.toThrow("Veritabanı değişti");
    expect(getOrdersCache()).toBeNull();
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it("başarısız serileştirme önceki sağlam kaydı bozmaz", () => {
    const file = path.join(dir, "data.json");
    writeCacheFile(file, { total: 12 });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    writeCacheFile(file, circular);
    expect(JSON.parse(fs.readFileSync(file, "utf8"))).toEqual({ total: 12 });
    expect(fs.readdirSync(dir)).toEqual(["data.json"]);
  });
});
