import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createClient, type Client } from "@libsql/client";

const sorgu = vi.fn<(sql: string, ...args: unknown[]) => Promise<Record<string, unknown>[]>>();
vi.mock("@/lib/prisma", () => ({ remotePrisma: { $queryRawUnsafe: (sql: string, ...a: unknown[]) => sorgu(sql, ...a) } }));

import { nabizDinle, nabizSifirla, nabizSonAt, nabizSql, nabizTuru, telefonNabziOku } from "./telefon-nabzi";
import { AKTIF_KOMUT } from "./command-queue";

const bekle = () => new Promise((r) => setImmediate(r));

beforeEach(() => {
  sorgu.mockReset();
  nabizSifirla();
  delete (globalThis as { __MLHUB_DB_PAUSED__?: boolean }).__MLHUB_DB_PAUSED__;
});

/**
 * Üç ayrı "telefondan iş var mı" yoklaması tek sorguya indi (19 Kas 2026). Buradaki testler iki
 * şeyi kilitler: iş YOKKEN ayrıntı sorguları çalışmaz; nabız BOZULURSA hiçbir iş sahipsiz kalmaz.
 */
describe("telefon nabzı", () => {
  it("uyku öncesi yanıt kamerayı, etiketi veya komutu tetiklemez ve yeni turu kilitlemez", async () => {
    let eski!: (v: Record<string, number>[]) => void;
    let yeni!: (v: Record<string, number>[]) => void;
    const dinle = vi.fn();
    nabizDinle("komut", dinle);
    sorgu.mockImplementationOnce(() => new Promise(r => { eski = r; }))
      .mockImplementationOnce(() => new Promise(r => { yeni = r; }));
    try {
      const once = nabizTuru();
      vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
      const sonra = nabizTuru();
      eski([{ komut: 1 }]);
      await once;
      expect(dinle).not.toHaveBeenCalled();
      expect(nabizSonAt()).toBe(0);
      await nabizTuru();
      expect(sorgu).toHaveBeenCalledTimes(2);
      yeni([{ komut: 0 }]);
      await sonra;
      expect(dinle).toHaveBeenCalledOnce();
      expect(nabizSonAt()).toBeGreaterThan(0);
    } finally { vi.unstubAllGlobals(); }
  });

  it("tek sorguyla üç sayımı okur ve bütün dinleyicilere dağıtır", async () => {
    sorgu.mockResolvedValue([{ kamera: BigInt(1), etiket: 0, komut: 2 }]);
    const gelen: unknown[] = [];
    nabizDinle("kamera", (n) => void gelen.push(["kamera", n]));
    nabizDinle("komut", (n) => void gelen.push(["komut", n]));
    await nabizTuru();
    await bekle();
    expect(sorgu).toHaveBeenCalledTimes(1);
    expect(gelen).toEqual([
      ["kamera", { kamera: 1, etiket: 0, komut: 2, komutTemizle: false }],
      ["komut", { kamera: 1, etiket: 0, komut: 2, komutTemizle: false }],
    ]);
    expect(nabizSonAt()).toBeGreaterThan(0);
  });

  it.each([
    { cause: { code: "ENOTFOUND" } },
    { code: "P2010", meta: { message: "TypeError: fetch failed" } },
    { name: "AbortError" },
    { code: "ECONNRESET" },
  ])("bağlantı hatası %j aynı sunucuya üç ek istek çıkarmaz, ilk sağlıklı turda işler", async hata => {
    const dinle = vi.fn();
    for (const ad of ["kamera", "etiket", "komut"]) nabizDinle(ad, dinle);
    sorgu.mockRejectedValueOnce(hata).mockResolvedValueOnce([{ komut: 1 }]);
    await nabizTuru();
    expect(nabizSonAt()).toBeGreaterThan(0);
    expect(dinle).not.toHaveBeenCalled();
    await nabizTuru();
    expect(sorgu).toHaveBeenCalledTimes(2);
    expect(dinle).toHaveBeenCalledTimes(3);
    expect(dinle).toHaveBeenCalledWith(expect.objectContaining({ komut: 1 }));
  });

  it("sayım okunamazsa dinleyicilere null gider — her iş kendi sorgusuna döner", async () => {
    sorgu.mockRejectedValue(new Error("no such table: PrinterCamera"));
    const gelen: unknown[] = [];
    nabizDinle("etiket", (n) => void gelen.push(n));
    await nabizTuru();
    await bekle();
    expect(gelen).toEqual([null]);
    expect(nabizSonAt(), "okunamayan tur da 'nabız yaşıyor' sayılır").toBeGreaterThan(0);
  });

  it("uzun süren ya da hata veren bir dinleyici diğerlerini ve sonraki turu engellemez", async () => {
    sorgu.mockResolvedValue([{ kamera: 0, etiket: 1, komut: 1 }]);
    let komutCagri = 0;
    nabizDinle("etiket", () => new Promise<void>(() => {})); // hiç bitmeyen etiket basımı
    nabizDinle("bozuk", () => {
      throw new Error("dinleyici patladı");
    });
    nabizDinle("bozuk-async", async () => {
      throw new Error("dinleyici reddetti");
    });
    nabizDinle("komut", () => void komutCagri++);
    await nabizTuru();
    await nabizTuru();
    await bekle();
    expect(komutCagri).toBe(2);
  });

  it("uyku/askı korumasındayken veritabanına dokunmaz", async () => {
    (globalThis as { __MLHUB_DB_PAUSED__?: boolean }).__MLHUB_DB_PAUSED__ = true;
    const dinleyici = vi.fn();
    nabizDinle("kamera", dinleyici);
    await nabizTuru();
    expect(sorgu).not.toHaveBeenCalled();
    expect(dinleyici).not.toHaveBeenCalled();
  });

  it("önceki tur bitmeden ikinci tur başlamaz (yavaş ağda sorgu birikmez)", async () => {
    let coz: (v: Record<string, unknown>[]) => void = () => {};
    sorgu.mockImplementation(() => new Promise((r) => (coz = r)));
    const ilk = nabizTuru();
    await nabizTuru(); // atlanır
    expect(sorgu).toHaveBeenCalledTimes(1);
    coz([{ kamera: 0, etiket: 0, komut: 0 }]);
    await ilk;
  });
});

describe("tamamlanmış komutlar birikince", () => {
  it.each([false, true])("ANALYZE sonrasında da yalnız aktif komutları okur (hata kaydı %s)", async hatali => {
    const db = createClient({ url: ":memory:" });
    try {
      await db.executeMultiple(`
        CREATE TABLE PrinterCamera (wantedUntilMs REAL);
        CREATE TABLE LabelPrintRequest (status TEXT);
        CREATE TABLE PrintCommand (id TEXT PRIMARY KEY, status TEXT, createdAt DATETIME, leaseUntilMs REAL);
        CREATE INDEX PrintCommand_status_idx ON PrintCommand(status);
        CREATE INDEX PrintCommand_active_idx ON PrintCommand(status,createdAt,leaseUntilMs) WHERE ${AKTIF_KOMUT};
        WITH RECURSIVE seri(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seri WHERE n<5000)
        INSERT INTO PrintCommand SELECT n, 'done', 0, NULL FROM seri;
        INSERT INTO PrinterCamera VALUES (3000);
        INSERT INTO LabelPrintRequest VALUES ('pending');
      `);
      if (hatali) await db.execute("UPDATE PrintCommand SET status='error' WHERE rowid % 8 = 0");
      await db.execute("ANALYZE");
      const plan = await db.execute({ sql: "EXPLAIN QUERY PLAN " + nabizSql(), args: [1000] });
      const adimlar = plan.rows.map(r => r.detail).join("\n");
      expect(adimlar).toContain("PrintCommand_active_idx");
      expect(adimlar).not.toMatch(/SCAN PrintCommand(?:$|\n)/);
      sorgu.mockImplementation(async (sql, ...args) =>
        (await db.execute({ sql, args: args as never })).rows as unknown as Record<string, unknown>[]
      );
      // Aktif komut olmasa da bağımsız kamera ve etiket sonuçları döner.
      expect(await telefonNabziOku(1000)).toEqual({ kamera: 1, etiket: 1, komut: 0, komutTemizle: false });
      await db.execute("INSERT INTO PrintCommand VALUES ('eski','pending',0,NULL),('yeni','pending',CURRENT_TIMESTAMP,NULL)");
      expect(await telefonNabziOku(1000)).toMatchObject({ komut: 2, komutTemizle: true });
      await db.execute("UPDATE PrintCommand SET status='error' WHERE id='eski'");
      expect(await telefonNabziOku(1000)).toMatchObject({ komut: 1, komutTemizle: false });
      await db.execute("UPDATE PrintCommand SET status='running',leaseUntilMs=0 WHERE id='yeni'");
      expect(await telefonNabziOku(1000)).toMatchObject({ komut: 0, komutTemizle: true });
    } finally {
      db.close();
    }
  });
});

describe("nabız sorgusu gerçek tablolarda doğru sayar", () => {
  const klasor = mkdtempSync(path.join(tmpdir(), "magicland-nabiz-test-"));
  let db: Client;
  afterAll(() => {
    try { db?.close(); } catch { /* zaten kapalı */ }
    try { rmSync(klasor, { recursive: true, force: true }); } catch { /* Windows dosyayı geç bırakabilir */ }
  });

  it("süresi dolmuş kamera isteğini ve işlenmiş etiket/komutu saymaz", async () => {
    db = createClient({ url: `file:${path.join(klasor, "nabiz.db").replace(/\\/g, "/")}` });
    await db.batch([
      `CREATE TABLE "PrinterCamera" ("printerConfigId" TEXT PRIMARY KEY, "wantedUntilMs" REAL NOT NULL DEFAULT 0, "owner" TEXT, "ownerAtMs" REAL, "error" TEXT)`,
      `CREATE TABLE "LabelPrintRequest" ("id" TEXT PRIMARY KEY, "status" TEXT NOT NULL, "createdAtMs" REAL NOT NULL)`,
      `CREATE TABLE "PrintCommand" ("id" TEXT PRIMARY KEY, "status" TEXT NOT NULL, "createdAt" DATETIME DEFAULT CURRENT_TIMESTAMP, "leaseUntilMs" REAL)`,
      `INSERT INTO "PrinterCamera" ("printerConfigId", "wantedUntilMs") VALUES ('a', 2000), ('b', 500), ('c', 1001)`,
      `INSERT INTO "LabelPrintRequest" VALUES ('1', 'pending', 1), ('2', 'done', 1), ('3', 'error', 1), ('4', 'pending', 1), ('5', 'running', 1)`,
      `INSERT INTO "PrintCommand" (id,status) VALUES ('1', 'done'), ('2', 'pending'), ('3', 'timeout')`,
    ], "write");
    sorgu.mockImplementation(async (sql, ...args) =>
      (await db.execute({ sql, args: args as never })).rows as unknown as Record<string, unknown>[]
    );
    expect(await telefonNabziOku(1000)).toEqual({ kamera: 2, etiket: 2, komut: 1, komutTemizle: false });
    await db.execute("UPDATE PrintCommand SET status='running', leaseUntilMs=0 WHERE id='2'");
    expect(await telefonNabziOku(5000)).toEqual({ kamera: 0, etiket: 2, komut: 0, komutTemizle: true });
    expect(nabizSql()).toContain("?1");
  });
});
