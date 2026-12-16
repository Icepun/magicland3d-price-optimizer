import { beforeAll, afterAll, expect, it, vi } from "vitest";
import { createClient, type InStatement, type InValue } from "@libsql/client";
import { setDbDateStorage } from "@/core/sqlite-date";
import { komisyonKesimi } from "@/core/komisyon-kurali-donem";

const db = createClient({ url: ":memory:" });
const api = vi.hoisted(() => ({ execute: vi.fn(), query: vi.fn(), writeBatch: vi.fn() }));
vi.mock("@/lib/turso", () => api);
vi.mock("@/lib/db/schema", () => ({
  ensureFinanceSchema: async () => {},
  ensureManualOrderSchema: async () => {},
  ensureCommissionPlatformSchema: async () => {},
}));

const mobile = "../../mobile/src/lib/db/";
beforeAll(async () => {
  setDbDateStorage("iso-text");
  const run = (sql: string, args: InValue[] = []) => db.execute({ sql, args });
  api.execute.mockImplementation(run);
  api.query.mockImplementation(async (sql: string, args: InValue[]) => (await run(sql, args)).rows);
  api.writeBatch.mockImplementation((statements: InStatement[]) => db.batch(statements, "write"));
  await db.executeMultiple(`
    CREATE TABLE ActualExpense(id TEXT PRIMARY KEY, name, category, amountKurus, paidAt, note, vatRate, createdAt, updatedAt);
    CREATE TABLE OrderFinanceSnapshot(platform, orderedAt);
    CREATE TABLE ManualOrder(orderedAt, revenueKurus, profitKurus, profitPartial, statusKind, currency, updatedAt);
    CREATE TABLE CommissionRule(id TEXT PRIMARY KEY, name, categoryName, minPrice, maxPrice, commissionRate,
      fixedCommission, priority, isActive, platform, validFrom, validTo);
  `);
});
afterAll(() => { db.close(); setDbDateStorage(null); });

it("telefonda yeniden denenen tek ödeme sabah raporuna girer, gelecek ödeme bekler", async () => {
  const { createActualExpense, updateActualExpense, getActualExpenses, getMonthlyFinanceSummary,
    yeniGiderIstekKimligi } = await import(/* @vite-ignore */ mobile + "finance");
  const values = { name: "Zarf", amountKurus: 1200, paidAt: "2026-06-01", vatRate: 20 };
  const key = yeniGiderIstekKimligi();
  await Promise.all([createActualExpense(values, key), createActualExpense(values, key)]);
  await expect(createActualExpense({ ...values, amountKurus: 100 }, key)).rejects.toThrow(/farklı/);
  await expect(updateActualExpense("silindi", values)).rejects.toThrow(/bulunamadı/);
  await expect(createActualExpense({ ...values, paidAt: "2026-02-29" })).rejects.toThrow(/tarihi/);
  expect(await getActualExpenses()).toMatchObject([{ paidAt: "2026-05-31T21:00:00.000Z", amountKurus: 1200 }]);
  await createActualExpense({ ...values, paidAt: "2026-06-02" });
  const now = new Date("2026-06-01T05:00:00Z");
  await db.execute({ sql: "INSERT INTO ActualExpense (id, paidAt, amountKurus) VALUES ('ms', ?, 155)", args: [now.getTime()] });
  expect((await getMonthlyFinanceSummary(1, now)).periods).toMatchObject([{ expensesKurus: 1155, netProfitKurus: -1155 }]);
  expect((await getMonthlyFinanceSummary(1, new Date("2026-06-01T21:00:00Z"))).periods[0].expensesKurus).toBe(2155);
});

it("telefonda eşzamanlı düzenlemelerden biri yeni dönem açar ve eski oran korunur", async () => {
  const { updateCommissionRule, setCommissionRuleActive } = await import(/* @vite-ignore */ mobile + "rule-crud");
  await db.execute("INSERT INTO CommissionRule VALUES ('onceki','Genel',NULL,0,1000,0.10,0,10,1,'trendyol',NULL,NULL)");
  const edit = () => updateCommissionRule("onceki", {
    name: "Genel", categoryName: null, commissionRate: 0.17, minPrice: 0, maxPrice: 1000, fixedCommission: 0,
  });
  const result = await Promise.allSettled([edit(), edit()]);
  expect(result.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(api.writeBatch).toHaveBeenCalledTimes(2);
  await expect(edit()).rejects.toThrow(/dönemi değişmiş/);
  const rows = (await db.execute("SELECT * FROM CommissionRule ORDER BY validFrom")).rows;
  expect(rows).toMatchObject([
    { id: "onceki", commissionRate: 0.1 },
    { commissionRate: 0.17, validTo: null },
  ]);
  expect(Date.parse(String(rows[0].validTo))).toBe(komisyonKesimi(new Date()).getTime() - 1);
  await setCommissionRuleActive("onceki", true);
  await expect(setCommissionRuleActive("onceki", true)).rejects.toThrow(/zaten/);
  expect((await db.execute("SELECT id FROM CommissionRule")).rows).toHaveLength(3);
});
