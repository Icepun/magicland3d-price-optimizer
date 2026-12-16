import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NextRequest } from "next/server";

const dir = mkdtempSync(path.join(tmpdir(), "magicland-reklam-test-"));
process.env.DATABASE_URL = `file:${path.join(dir, "test.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
// Prisma yöntemlerini dinamik üretiyor. Asıl istemciye spy kurmadan yalnız bu
// dosyanın çağrılarını say ve istenirse okuma ile yazma arasına bir silme yerleştir.
const audit = vi.hoisted(() => ({
  reads: [] as string[], writes: [] as string[],
  afterRules: null as (() => Promise<void>) | null,
}));
vi.mock("./prisma", async importOriginal => {
  const original = await importOriginal<typeof import("./prisma")>();
  const wrapped = new Proxy(original.prisma, {
    get(target, key) {
      if (key === "$queryRawUnsafe") return async (sql: string, ...args: unknown[]) => {
        audit.reads.push(sql);
        const rows = await target.$queryRawUnsafe(sql, ...args);
        if (sql.includes('FROM "RecurringExpense" WHERE')) await audit.afterRules?.();
        return rows;
      };
      if (key === "$executeRawUnsafe") return (sql: string, ...args: unknown[]) => {
        audit.writes.push(sql);
        return target.$executeRawUnsafe(sql, ...args);
      };
      return Reflect.get(target, key);
    },
  });
  return { ...original, prisma: wrapped, remotePrisma: wrapped };
});
vi.mock("./order-finance-snapshots", () => ({ startFinanceRecalc: vi.fn() }));

let db: typeof import("./prisma").prisma;
let rates: typeof import("./ad-rate");
let postAd: typeof import("@/app/api/ad-budgets/route").POST;
let postRule: typeof import("@/app/api/recurring-expenses/route").POST;
let generate: typeof import("./recurring-expense-run").ensureRecurringExpenses;

function post(body: unknown) {
  return new Request("http://localhost/api/test", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }) as NextRequest;
}

beforeAll(async () => {
  ({ prisma: db } = await import("./prisma"));
  await (await import("./runtime-schema")).ensureRuntimeSchema();
  rates = await import("./ad-rate");
  ({ POST: postAd } = await import("@/app/api/ad-budgets/route"));
  ({ POST: postRule } = await import("@/app/api/recurring-expenses/route"));
  ({ ensureRecurringExpenses: generate } = await import("./recurring-expense-run"));
}, 60_000);

beforeEach(async () => {
  audit.reads.length = 0;
  audit.writes.length = 0;
  audit.afterRules = null;
  rates.bustAdRateCache();
  await db.adBudget.deleteMany();
  await db.orderFinanceSnapshot.deleteMany();
  await db.actualExpense.deleteMany();
  await db.recurringExpense.deleteMany();
});

afterAll(async () => {
  await db?.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const day = 86_400_000;
const start = new Date("2024-01-31T21:00:00Z");
const end = new Date(+start + day);

it("marka ve kanal bütçesi yalnız o dönemin TL satışlarına birer kez dağılır", async () => {
  for (const platform of ["all", "trendyol"]) {
    await db.adBudget.create({ data: { platform, dailyAmount: 20, validFrom: start, validTo: end } });
  }
  const add = async (platform: string, id: string, when = start, currency = "TRY", statusKind = "delivered") => {
    await db.orderFinanceSnapshot.create({ data: {
      id, platform, externalOrderId: id, orderNumber: id, orderedAt: when, revenueKurus: 10_000,
      profitKurus: 5000, profitPartial: false, currency, statusKind, syncedAt: when, calculationVersion: 1,
    } });
  };
  await add("trendyol", "ilk");
  await add("shopify", "son", end);
  await db.$executeRawUnsafe('UPDATE "OrderFinanceSnapshot" SET "orderedAt" = ? WHERE "id" = ?', +end, "son");
  await add("manual", "elle");
  await add("trendyol", "doviz", start, "USD");
  await add("trendyol", "iptal", start, "TRY", "cancelled");
  await add("trendyol", "eski", new Date(+start - 1));
  await add("shopify", "yeni", new Date(+end + 1));
  const snapshot = await rates.adRateSnapshot();
  expect(snapshot.bilinmiyor).toBeFalsy();
  expect(rates.adRateFor(snapshot, "shopify", end)).toBeCloseTo(0.1);
  expect(rates.adRateFor(snapshot, "trendyol", start)).toBeCloseTo(0.3);
  expect(rates.adRateFor(snapshot, "shopify", new Date(+end + 1))).toBe(0);
  expect(await db.actualExpense.count()).toBe(0);
});

it("sonlandırılmış bütçenin içine geriye dönük başlangıç gelirse dönemler çakışmaz", async () => {
  const old = await db.adBudget.create({ data: {
    platform: "n11", dailyAmount: 12, validFrom: start, validTo: new Date(+start + 10 * day),
  } });
  const result = await postAd(post({ platform: "n11", dailyAmount: 25, startsAt: end.toISOString() }));
  expect(result.status).toBe(200);
  const saved = await db.adBudget.findUniqueOrThrow({ where: { id: old.id } });
  expect(saved.validTo?.getTime()).toBe(+end - 1);
});

it("iki istemci aynı başlangıcı eşzamanlı açınca yalnız bir dönem kalır", async () => {
  const create = () => postAd(post({ platform: "shopify", dailyAmount: 12, startsAt: start.toISOString() }));
  const responses = await Promise.all([create(), create()]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
  const periods = await db.adBudget.findMany();
  expect(periods).toMatchObject([{ validFrom: start, validTo: null }]);
});

const recurring = {
  name: "Abonelik", amount: 1.005, startsAt: "2024-02-01", endsAt: "2024-03-01",
  dayOfMonth: 1, requestId: "tekrar_abonelik_01",
};

it("ayın birinde başlayan kural, bitiş günü dahil, kuruşu ve tekrar gönderimi korur", async () => {
  const send = () => postRule(post(recurring));
  expect((await send()).status).toBe(201);
  expect((await send()).status).toBe(200);
  expect((await postRule(post({ ...recurring, amount: 3 }))).status).toBe(409);
  expect(await db.recurringExpense.count()).toBe(1);
  expect(await db.actualExpense.findMany({ orderBy: { paidAt: "asc" } })).toMatchObject([
    { paidAt: start, amountKurus: 101, periodKey: "2024-02" },
    { paidAt: new Date("2024-02-29T21:00:00Z"), amountKurus: 101, periodKey: "2024-03" },
  ]);
  expect(await generate()).toBe(0);
});

it.each([{ startsAt: null }, { startsAt: "2024-02-31" }, { endsAt: "2024-01-31" },
  { amount: 0.001 }])("hatalı sabit gideri reddeder %o", async invalid => {
  expect((await postRule(post({ ...recurring, ...invalid }))).status).toBe(400);
  expect(await db.recurringExpense.count()).toBe(0);
});

it("eski bir hesaplama kural silindikten sonra sahipsiz gider açamaz", async () => {
  const admin = await import("./expense-admin");
  const [rule] = await admin.createRecurring({ ...recurring, startsAt: start, endsAt: end });
  audit.afterRules = async () => {
    await db.recurringExpense.delete({ where: { id: rule.id } });
  };
  expect(await generate(+end)).toBe(0);
  expect(await db.actualExpense.count()).toBe(0);
});

it("ay başında 120 eski ödeme iki yazma ile açılır, yeniden açılınca satır eklenmez", async () => {
  const admin = await import("./expense-admin");
  await admin.createRecurring({
    name: "Kira", startsAt: new Date("2014-01-01T00:00:00+03:00"), dayOfMonth: 31, amount: 400,
  });
  const until = Date.parse("2023-12-31T23:59:59+03:00");
  expect(await generate(until)).toBe(120);
  expect(await generate(until)).toBe(0);
  expect(audit.writes.filter(sql => sql.includes('INTO "ActualExpense"'))).toHaveLength(2);
  expect(await db.actualExpense.count()).toBe(120);
});

it("eşzamanlı iki aylık üretim gerçekten eklenen kayıtları sayar", async () => {
  const admin = await import("./expense-admin");
  await admin.createRecurring({ name: "Bakım", startsAt: start, dayOfMonth: 1, amount: 200 });
  const results = await Promise.all([generate(+end), generate(+end)]);
  expect(results.sort()).toEqual([0, 1]);
  expect(await db.actualExpense.count()).toBe(1);
});

it("aynı anda dört ekran tek bütçe ve tek ciro sorgusu kullanır", async () => {
  await db.adBudget.createMany({
    data: Array.from({ length: 24 }, (_, i) => ({
      platform: "shopify", dailyAmount: 20, validFrom: new Date(+start + i * day), validTo: new Date(+end + i * day - 1),
    })),
  });
  const results = await Promise.all(Array.from({ length: 4 }, () => rates.adRateSnapshot()));
  expect(audit.reads).toHaveLength(2);
  for (const data of results) {
    expect(data.bilinmiyor).toBeFalsy();
    expect(data.butceler).toHaveLength(24);
  }
});

it("dönem sınırını aşınca beş dakika beklemeden önbelleği değiştirir", async () => {
  await db.adBudget.create({ data: { platform: "n11", dailyAmount: 20, validFrom: start, validTo: end } });
  const clock = vi.spyOn(Date, "now").mockReturnValue(+start - 5_000);
  try {
    expect((await rates.adRateSnapshot()).bugun.has("n11")).toBe(false);
    clock.mockReturnValue(+start + 1);
    expect((await rates.adRateSnapshot()).bugun.has("n11")).toBe(true);
    clock.mockReturnValue(+end);
    expect((await rates.adRateSnapshot()).bugun.has("n11")).toBe(true);
    clock.mockReturnValue(+end + 1);
    expect((await rates.adRateSnapshot()).bugun.has("n11")).toBe(false);
  } finally { clock.mockRestore(); }
});
