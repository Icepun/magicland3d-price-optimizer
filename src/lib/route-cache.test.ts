import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const originalCacheDir = process.env.MLHUB_ROUTE_CACHE_DIR;
const tempDirs: string[] = [];

beforeEach(() => {
  vi.stubEnv("DATABASE_URL", "file:route-cache-test.db");
  vi.stubEnv("TURSO_DATABASE_URL", "");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  if (originalCacheDir === undefined) {
    delete process.env.MLHUB_ROUTE_CACHE_DIR;
  } else {
    process.env.MLHUB_ROUTE_CACHE_DIR = originalCacheDir;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("route cache", () => {
  it("son başarılı yanıtı süreç yeniden başladıktan sonra diskten döndürür", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-route-cache-"));
    tempDirs.push(dir);
    process.env.MLHUB_ROUTE_CACHE_DIR = dir;

    const firstModule = await import("./route-cache");
    const first = await firstModule.swr("products:test", 60_000, async () => ({
      products: 372,
    }));
    expect(first).toEqual({ products: 372 });
    expect(fs.readdirSync(dir)).toHaveLength(1);

    vi.resetModules();
    const secondModule = await import("./route-cache");
    let recomputed = false;
    const second = await secondModule.swr("products:test", 60_000, async () => {
      recomputed = true;
      return { products: 0 };
    });

    expect(second).toEqual({ products: 372 });
    expect(recomputed).toBe(false);
  });

  /**
   * REGRESYON: ön ekli temizlik yalnız BELLEKTEKİ anahtarları geziyordu. Bu oturumda hiç
   * okunmamış bir ekranın (ör. Ürünler'in "Gizli" sekmesi) disk kopyası hayatta kalıyor,
   * uygulama yeniden başlayınca ESKİ kuralla hesaplanmış kâr geri dönüyordu — komisyon/kargo
   * değişikliği "uygulanmamış" görünüyordu.
   */
  it("ön ekli temizlik, bu oturumda hiç okunmamış disk kopyalarını da siler", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-route-cache-"));
    tempDirs.push(dir);
    process.env.MLHUB_ROUTE_CACHE_DIR = dir;

    // 1. oturum: iki ayrı ürün sekmesi + ilgisiz bir anahtar diske yazılır.
    const first = await import("./route-cache");
    await first.swr("products:aktif", 60_000, async () => ({ kar: 100 }));
    await first.swr("products:gizli", 60_000, async () => ({ kar: 200 }));
    await first.swr("settings:v1", 60_000, async () => ({ vatRate: "20" }));
    expect(fs.readdirSync(dir)).toHaveLength(3);

    // 2. oturum: kullanıcı YALNIZ "aktif" sekmesini açıyor; "gizli" belleğe hiç girmiyor.
    vi.resetModules();
    const second = await import("./route-cache");
    await second.swr("products:aktif", 60_000, async () => ({ kar: 100 }));

    // Komisyon kuralı değişti → products: ön eki düşürülür.
    second.bustCache("products:");

    // Her iki ürün kopyası da gitmeli; ilgisiz anahtar KORUNMALI (aşırı-geniş bust olmasın).
    expect(fs.readdirSync(dir)).toHaveLength(1);

    // 3. oturum: "gizli" sekmesi artık bayat gövdeyi diriltemez, taze hesaplar.
    vi.resetModules();
    const third = await import("./route-cache");
    let recomputed = false;
    const value = await third.swr("products:gizli", 60_000, async () => {
      recomputed = true;
      return { kar: 999 };
    });
    expect(recomputed).toBe(true);
    expect(value).toEqual({ kar: 999 });

    // Dokunulmayan anahtar hâlâ diskten geliyor.
    const settings = await third.swr("settings:v1", 60_000, async () => ({ vatRate: "BOZUK" }));
    expect(settings).toEqual({ vatRate: "20" });
  });
  /**
   * Tek ürün düzenlemesi dört ayrı ön ek düşürüyordu ve her biri önbellek klasörünü baştan
   * geziyordu. Toplu çağrı, aynı temizliği TEK taramada yapmalı.
   */
  it("çok ön ekli temizlik klasörü tek kez tarar ve ilgisiz anahtara dokunmaz", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-route-cache-"));
    tempDirs.push(dir);
    process.env.MLHUB_ROUTE_CACHE_DIR = dir;

    const first = await import("./route-cache");
    await first.swr("products:aktif", 60_000, async () => ({ kar: 1 }));
    await first.swr("dashboard:v1", 60_000, async () => ({ ciro: 2 }));
    await first.swr("order-name-index:v1", 60_000, async () => ({ ad: 3 }));
    await first.swr("settings:v1", 60_000, async () => ({ vatRate: "20" }));
    expect(fs.readdirSync(dir)).toHaveLength(4);

    // Yeni oturum: hiçbiri bellekte değil → temizlik yalnız disk taramasıyla çalışmalı.
    vi.resetModules();
    const second = await import("./route-cache");
    const readdir = vi.spyOn(fs, "readdirSync");
    second.bustCaches(["products:", "dashboard:", "order-name-index:"]);
    expect(readdir).toHaveBeenCalledTimes(1);
    readdir.mockRestore();

    expect(fs.readdirSync(dir)).toHaveLength(1);
    const settings = await second.swr("settings:v1", 60_000, async () => ({ vatRate: "BOZUK" }));
    expect(settings).toEqual({ vatRate: "20" });
  });

  /**
   * REGRESYON: temizlik yalnız HAZIR kayıtları siliyordu. Temizlikten ÖNCE başlamış bir hesap
   * temizlikten SONRA bitince eski veriyi "taze" damgasıyla yazıyordu — kullanıcı stoğu
   * değiştiriyor, Ürünler listesi 2 dakika eski stoğu göstermeye devam ediyordu.
   */
  it("temizlikten önce başlamış hesabın sonucu önbelleğe YAZILMAZ", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-route-cache-"));
    tempDirs.push(dir);
    process.env.MLHUB_ROUTE_CACHE_DIR = dir;
    const mod = await import("./route-cache");

    let bitir: (v: { stok: number }) => void = () => {};
    const eskiHesap = mod.swr("products:aktif", 60_000, () => new Promise<{ stok: number }>((r) => { bitir = r; }));
    mod.bustCaches(["products:"]); // kullanıcı stoğu değiştirdi
    bitir({ stok: 5 }); // değişiklikten önce okunmuş eski değer
    await expect(eskiHesap).resolves.toEqual({ stok: 5 }); // çağırana yine döner

    let yeniden = false;
    const sonraki = await mod.swr("products:aktif", 60_000, async () => {
      yeniden = true;
      return { stok: 4 };
    });
    expect(yeniden, "eski sonuç saklanmamalı, yeni hesap başlamalı").toBe(true);
    expect(sonraki).toEqual({ stok: 4 });
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });

  it("temizlenmeyen anahtarın süren hesabı etkilenmez", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-route-cache-"));
    tempDirs.push(dir);
    process.env.MLHUB_ROUTE_CACHE_DIR = dir;
    const mod = await import("./route-cache");

    let bitir: (v: number) => void = () => {};
    const hesap = mod.swr("settings:v1", 60_000, () => new Promise<number>((r) => { bitir = r; }));
    mod.bustCaches(["products:"]);
    bitir(7);
    await hesap;
    let yeniden = false;
    await mod.swr("settings:v1", 60_000, async () => { yeniden = true; return 8; });
    expect(yeniden).toBe(false);
  });

  it("boş ön ek listesi hiçbir şeyi silmez", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-route-cache-"));
    tempDirs.push(dir);
    process.env.MLHUB_ROUTE_CACHE_DIR = dir;

    const mod = await import("./route-cache");
    await mod.swr("products:aktif", 60_000, async () => ({ kar: 1 }));
    mod.bustCaches([]);
    mod.bustCaches([""]);
    expect(fs.readdirSync(dir)).toHaveLength(1);
  });

  it("bayatlık sınırı aşılan diskteki gövdeyi ANINDA vermez, taze hesabı bekler (Üretim Planı kuyruğu)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-route-cache-"));
    tempDirs.push(dir);
    process.env.MLHUB_ROUTE_CACHE_DIR = dir;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-11T09:00:00Z"));
      const ilk = await import("./route-cache");
      await ilk.swr("planner-queue:test", 20_000, async () => ({ kuyruk: "8 gün önceki" }), { bayatSiniriMs: 300_000 });

      vi.resetModules();
      vi.setSystemTime(new Date("2026-11-19T09:00:00Z")); // uygulama 8 gün sonra açıldı
      const ikinci = await import("./route-cache");
      expect(await ikinci.swr("planner-queue:test", 20_000, async () => ({ kuyruk: "bugünkü" }), { bayatSiniriMs: 300_000 }))
        .toEqual({ kuyruk: "bugünkü" });

      // Sınırın İÇİNDEKİ bayat gövde ise eskisi gibi anında verilir (arkada tazelenir).
      vi.setSystemTime(new Date("2026-11-19T09:01:00Z"));
      let arkada = 0;
      expect(await ikinci.swr("planner-queue:test", 20_000, async () => { arkada++; return { kuyruk: "yeni" }; }, { bayatSiniriMs: 300_000 }))
        .toEqual({ kuyruk: "bugünkü" });
      await new Promise((r) => setImmediate(r));
      expect(arkada).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bayatlık sınırı verilmeyen anahtarlar eskisi gibi eski gövdeyi anında verir", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mlhub-route-cache-"));
    tempDirs.push(dir);
    process.env.MLHUB_ROUTE_CACHE_DIR = dir;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-11-11T09:00:00Z"));
      const ilk = await import("./route-cache");
      await ilk.swr("products:test2", 60_000, async () => ({ urun: "eski" }));
      vi.resetModules();
      vi.setSystemTime(new Date("2026-11-19T09:00:00Z"));
      const ikinci = await import("./route-cache");
      expect(await ikinci.swr("products:test2", 60_000, async () => ({ urun: "yeni" }))).toEqual({ urun: "eski" });
    } finally {
      vi.useRealTimers();
    }
  });
});

it("ayrı Next paketleri bekleyen sorguyu ve yazma sonrası temizliği paylaşır", async () => {
  process.env.MLHUB_ROUTE_CACHE_DIR = "";
  const a = await import("./route-cache");
  vi.resetModules();
  const b = await import("./route-cache");
  const key = "notifications-inventory:test";
  const oku = vi.fn(async () => 1);
  await Promise.all([a.swr(key, 60000, oku), b.swr(key, 60000, oku)]);
  expect(oku).toHaveBeenCalledOnce();
  b.bustCache("notifications-inventory:");
  expect(await a.swr(key, 60000, async () => 2)).toBe(2);
});
