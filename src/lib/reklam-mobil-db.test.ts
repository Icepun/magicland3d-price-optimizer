import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createClient, type InStatement, type InValue } from "@libsql/client";
import { reklamDonemDurumu, reklamOraniIcin } from "@/core/ad-cost";
import { reklamCirolari, reklamDonemiYazma } from "@/core/ad-budget-sql";

const db = createClient({ url: ":memory:" });
const turso = vi.hoisted(() => ({ execute: vi.fn(), query: vi.fn(), writeBatch: vi.fn() }));
vi.mock("@/lib/turso", () => turso);
const path = "../../mobile/src/lib/db/ad-budgets";

beforeAll(async () => {
  const execute = (sql: string, args: InValue[] = []) => db.execute({ sql, args });
  turso.execute.mockImplementation(execute);
  turso.query.mockImplementation(async (sql: string, args: InValue[]) => (await execute(sql, args)).rows);
  turso.writeBatch.mockImplementation((statements: InStatement[]) => db.batch(statements, "write"));
  await db.executeMultiple(`
    CREATE TABLE AdBudget(id TEXT PRIMARY KEY, platform, dailyAmount, validFrom, validTo, isActive, createdAt);
    CREATE TABLE OrderFinanceSnapshot(platform, orderedAt, currency, revenueKurus, statusKind);
  `);
});
afterAll(() => db.close());

const day = 86_400_000;
const bas = Date.parse("2024-02-01T00:00:00+03:00");

it("kapalı dönemin içine gelen yeni mobil dönem doğru tarihte böler", async () => {
  const { saveAdBudget, getAdBudgets } = await import(/* @vite-ignore */ path);
  await db.execute({
    sql: "INSERT INTO AdBudget VALUES ('ilk','trendyol',50,?,?,1,NULL)", args: [bas, bas + day * 10],
  });
  const startsAt = new Date(bas + day);
  const result = await saveAdBudget({ platform: "trendyol", dailyAmount: 70, startsAt });
  expect(result.baslangicMs).toBe(bas);
  expect(await getAdBudgets()).toMatchObject([
    { dailyAmount: 70, validFrom: +startsAt, validTo: null },
    { dailyAmount: 50, validFrom: bas, validTo: +startsAt - 1 },
  ]);
});

it("iki cihazın ön okumaları aynıysa ikinci işlemin iki adımı da etkisizdir", async () => {
  const write = (id: string) => db.batch(reklamDonemiYazma({
    id, platform: "n11", dailyAmount: 150, basMs: bas,
    baslangic: new Date(bas).toISOString(), eskiBitis: new Date(bas - 1).toISOString(), olusturma: bas,
  }), "write");
  await write("n1");
  expect((await write("n2")).map(r => r.rowsAffected)).toEqual([0, 0]);
  expect((await db.execute("SELECT id, validTo FROM AdBudget WHERE platform='n11'")).rows).toMatchObject([
    { id: "n1", validTo: null },
  ]);
});

it("gelecek ve geçmiş dönem durdurulamaz, bitişi planlanmış mevcut bütçe durdurulabilir", async () => {
  const { stopAdBudget } = await import(/* @vite-ignore */ path);
  const now = Date.now();
  await db.execute({
    sql: "INSERT INTO AdBudget VALUES ('sonra','all',5,?,NULL,1,NULL), ('bugun','all',6,?,?,1,NULL)",
    args: [now + day, now - day, now + day - 1],
  });
  await expect(stopAdBudget("sonra")).rejects.toThrow(/yürürlükte değil/);
  await expect(stopAdBudget("ilk")).rejects.toThrow(/yürürlükte değil/);
  await expect(stopAdBudget("bugun")).resolves.toMatchObject({ platform: "all", baslangicMs: now - day });
  expect((await db.execute("SELECT validTo FROM AdBudget WHERE id='sonra'")).rows[0].validTo).toBeNull();
});

it("dönem aktiflik sınırları iki cihazda aynı, genel oran kendisiyle toplanmaz", () => {
  const b = { validFrom: bas, validTo: bas + day, isActive: 1 };
  expect(reklamDonemDurumu(b, bas - 1)).toBe("planli");
  expect(reklamDonemDurumu(b, bas)).toBe("aktif");
  expect(reklamDonemDurumu({ ...b, validTo: new Date(bas + day).toISOString(), isActive: true }, bas + day)).toBe("aktif");
  expect(reklamDonemDurumu(b, bas + day + 1)).toBe("kapali");
  expect(reklamOraniIcin([{ platform: "all", dailyAmount: 20, oran: 0.25 }], "all", bas)).toBe(0.25);
});

it("501 dönemde SQL sınırı aşılmaz, ileri tarihli satış ve diğer para birimleri dışarıda kalır", async () => {
  await db.execute({
    sql: `INSERT INTO OrderFinanceSnapshot VALUES ('shopify',?, 'TRY',12000,'delivered'),
      ('shopify',?, 'EUR',9000,'delivered'), ('trendyol',?, 'try',5000,NULL),
      ('shopify',?, 'TRY',30000,'delivered')`,
    args: [bas, bas, new Date(bas).toISOString(), bas + 1],
  });
  const periods = Array.from({ length: 501 }, (_, i) => ({
    platform: i % 2 ? "all" : "shopify", bas, bit: bas + day,
  }));
  const read = vi.fn(async (sql: string, args: (string | number)[]) => (await db.execute({ sql, args })).rows);
  const totals = await reklamCirolari(periods, bas, read);
  expect(totals).toEqual(periods.map(b => b.platform === "all" ? 170 : 120));
  expect(read).toHaveBeenCalledTimes(4);
  await expect(reklamCirolari(periods, bas, async () => [])).rejects.toThrow(/okunamadı/);
});
