import { createClient } from "@libsql/client";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { DILIM_MS, SAKLAMA_GUN, dilimBasi } from "@/lib/yazici-doluluk";
import { durumOrnegiYaz } from "./durum-ornegi";

const yaz = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => ({ remotePrisma: { $executeRawUnsafe: yaz } }));
const db = createClient({ url: ":memory:" });
const simdi = Date.UTC(2026, 11, 16, 6, 0, 5);
const ornek = (printerConfigId: string, status = "printing", nowMs = simdi) => ({ printerConfigId, status, nowMs });
const eklemeler = () => yaz.mock.calls.filter(([sql]) => sql.startsWith("INSERT"));
const uygula = (sql: string, ...args: (number | string)[]) => db.execute({ sql, args });

let kaynakNo = 0;
beforeEach(async () => {
  vi.stubEnv("TURSO_DATABASE_URL", "");
  vi.stubEnv("DATABASE_URL", `file:test-${++kaynakNo}.db`);
  await db.batch([
    "DROP TABLE IF EXISTS PrinterStatusSample",
    "CREATE TABLE PrinterStatusSample (printerConfigId TEXT NOT NULL, bucketMs REAL NOT NULL, status TEXT NOT NULL, PRIMARY KEY(printerConfigId,bucketMs))",
  ]);
  yaz.mockReset().mockImplementation(uygula);
});
afterEach(() => vi.unstubAllEnvs());
afterAll(() => db.close());

it("8 yazıcının 360 turunu 12 sorguda eksiksiz tutar ve saklama süresini uygular", async () => {
  await uygula("INSERT INTO PrinterStatusSample VALUES ('eski',?,'idle')", simdi - (SAKLAMA_GUN + 1) * 86_400_000);
  for (let i = 0; i < 360; i++) {
    await durumOrnegiYaz(Array.from({ length: 8 }, (_, j) => ornek("cihaz-" + j, j % 2 ? "idle" : "printing", simdi + 10_000 * i)));
  }
  expect(eklemeler()).toHaveLength(12);
  const sonuc = await db.execute("SELECT status, COUNT(*) AS n FROM PrinterStatusSample GROUP BY status ORDER BY status");
  expect(sonuc.rows.map(r => [r.status, r.n])).toEqual([["idle", 48], ["printing", 48]]);
});

it("çevrimdışı ilk kaydı düzeltir, öbür bilgisayarın geçerli ölçümünü ezmez", async () => {
  await uygula("INSERT INTO PrinterStatusSample VALUES ('diger',?,'paused')", dilimBasi(simdi));
  await durumOrnegiYaz([ornek("yerel", "offline"), ornek("diger", "offline")]);
  await durumOrnegiYaz([ornek("yerel", "printing"), ornek("diger", "idle")]);
  await durumOrnegiYaz([ornek("yerel", "idle"), ornek("diger", "offline")]);
  const sonuc = await db.execute("SELECT * FROM PrinterStatusSample ORDER BY printerConfigId");
  expect(sonuc.rows.map(r => r.status)).toEqual(["paused", "printing"]);
  expect(eklemeler()).toHaveLength(2);
});

it("geç kalan eski hata yeni dilimin yazma kaydını silmez", async () => {
  let reddet!: (e: Error) => void;
  yaz.mockImplementationOnce(() => new Promise((_, reject) => { reddet = reject; }));
  const eski = durumOrnegiYaz([ornek("gec")]);
  const yeni = ornek("gec", "paused", simdi + DILIM_MS);
  await durumOrnegiYaz([yeni]);
  reddet(Error("kopma"));
  await eski;
  await durumOrnegiYaz([yeni]);
  expect(eklemeler()).toHaveLength(2);
  expect((await db.execute("SELECT status FROM PrinterStatusSample")).rows[0].status).toBe("paused");
});

it("401 cihazda parametreleri böler, başarısız grubu tekrarlar ve kimliği SQL'e yazmaz", async () => {
  const liste = Array.from({ length: 401 }, (_, i) => ornek("tek'tırnak-" + i));
  yaz.mockRejectedValueOnce(Error("offline"));
  await durumOrnegiYaz(liste);
  await durumOrnegiYaz(liste);
  expect(eklemeler().map(args => args.length - 1)).toEqual([600, 600, 3, 600]);
  expect(eklemeler()[0][0]).not.toContain("tek'tırnak");
  expect((await db.execute("SELECT COUNT(*) AS n FROM PrinterStatusSample")).rows[0].n).toBe(401);
});

it("kaynak değiştiğinde önceki veritabanı aynı dilimdeki ilk ölçümü bastırmaz", async () => {
  const satir = ornek("db");
  vi.stubEnv("TURSO_DATABASE_URL", "");
  vi.stubEnv("DATABASE_URL", "file:ilk.db");
  await durumOrnegiYaz([satir]);
  vi.stubEnv("DATABASE_URL", "file:ikinci.db");
  await durumOrnegiYaz([satir]);
  expect(eklemeler()).toHaveLength(2);
});
