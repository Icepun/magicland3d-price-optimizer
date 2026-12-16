import { QueryClient } from "@tanstack/react-query";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { financeQueryFn } from "@/lib/finance-query";
import { bustCache } from "@/lib/route-cache";
import { GET } from "./route";

const db = vi.hoisted(() => ({
  expenses: vi.fn(async () => [] as { paidAt: Date; amountKurus: number; category: string }[]),
  breakdown: vi.fn(),
  profitability: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRawUnsafe: async () => [],
    platformOrderFinancial: { findFirst: async () => null },
    expenseCategory: { findMany: async () => [] },
  },
  remotePrisma: {
    manualOrder: { findMany: async () => [], findFirst: async () => null },
    $queryRawUnsafe: db.expenses,
  },
}));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("@/lib/recurring-expense-run", () => ({ ensureRecurringExpenses: async () => {} }));
vi.mock("@/lib/order-finance-snapshots", () => ({ financeRecalcState: () => ({}) }));
vi.mock("@/lib/finance-product-profitability", () => ({ readProductProfitability: db.profitability }));
vi.mock("@/lib/finance-breakdown", () => ({ karDokumuOku: db.breakdown }));

const url = "/api/finance/monthly?months=12";
const get = (path: string) => GET(new NextRequest("http://localhost" + path));
const expense = (amountKurus: number) => [{ paidAt: new Date(), amountKurus, category: "Kargo" }];

beforeEach(() => {
  vi.stubEnv("DATABASE_URL", "file:test-finance.db");
  vi.stubEnv("TURSO_DATABASE_URL", "");
  vi.stubEnv("MLHUB_ROUTE_CACHE_DIR", "");
  vi.stubEnv("MLHUB_ORDERS_CACHE_FILE", "");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T09:00:00Z"));
  db.expenses.mockResolvedValue(expense(10_000));
});

afterEach(() => {
  bustCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("Panel ve Raporlar için finans yanıtının tazeliği", () => {
  it("ısıtılan aylık ve ürün kârlılığı sonuçlarını ikinci hesap olmadan ekrana verir", async () => {
    const section = "/api/finance/monthly?section=profitability";
    db.profitability.mockResolvedValue({ products: [] });
    for (const path of [url, section]) {
      const res = await GET(new NextRequest("http://localhost" + path, { headers: { "x-mlhub-isitma": "1" } }));
      expect(res.status).toBe(204);
      expect(res.body).toBeNull();
    }
    expect((await (await get(url)).json()).totals.expenses).toBe(100);
    expect(await (await get(section)).json()).toEqual({ products: [] });
    expect(db.expenses).toHaveBeenCalledOnce();
    expect(db.profitability).toHaveBeenCalledOnce();
  });

  it("60. saniyede yapılan ilk istek hesaplanan yeni tutarı döndürür", async () => {
    const first = await get(url);
    expect(first.headers.get("Cache-Control")).toBe("no-store");
    expect((await first.json()).totals.expenses).toBe(100);
    db.expenses.mockResolvedValue(expense(70_000));
    vi.setSystemTime(Date.now() + 59_999);
    expect((await (await get(url)).json()).totals.expenses).toBe(100);
    vi.setSystemTime(Date.now() + 1);
    expect((await (await get(url)).json()).totals.expenses).toBe(700);
    expect(db.expenses).toHaveBeenCalledTimes(2);
  });

  it("İstanbul'da ay dönerken bir saniyelik eski pencereyi de kullanmaz", async () => {
    vi.setSystemTime(new Date("2026-12-31T20:59:59Z"));
    expect((await (await get(url)).json()).months.at(-1).month).toBe("2026-12");
    vi.setSystemTime(Date.now() + 1000);
    expect((await (await get(url)).json()).months.at(-1).month).toBe("2027-01");
    expect(db.expenses).toHaveBeenCalledTimes(2);
  });

  it("Yenile istemciden sunucuya ulaşır, sonraki normal istekte kayıt paylaşılır", async () => {
    const client = new QueryClient();
    const fetch = vi.fn(get);
    vi.stubGlobal("fetch", fetch);
    const queryKey = ["finance-monthly", 12];
    const queryFn = financeQueryFn<{ totals: { expenses: number } }>(url);
    const read = () => client.fetchQuery({ queryKey, queryFn, staleTime: 0 });
    try {
      expect((await read()).totals.expenses).toBe(100);
      db.expenses.mockResolvedValue(expense(70_000));
      await client.invalidateQueries({ queryKey: ["finance-monthly"] });
      expect((await read()).totals.expenses).toBe(700);
      expect((await read()).totals.expenses).toBe(700);
      expect(fetch.mock.calls.map(([path]) => path)).toEqual([url, url + "&fresh=1", url]);
      expect(db.expenses).toHaveBeenCalledTimes(2);
    } finally {
      client.clear();
    }
  });

  it.each([
    ["dokum&month=2026-12", db.breakdown, 300_000],
    ["profitability", db.profitability, 120_000],
  ] as const)("%s için eşzamanlı yenilemeler tek hesap yapar ve süresi dolan yanıt bekletilir", async (section, compute, ttl) => {
    const path = "/api/finance/monthly?section=" + section;
    compute.mockResolvedValue({ value: 1 });
    expect(await (await get(path)).json()).toEqual({ value: 1 });
    compute.mockResolvedValue({ value: 2 });
    const fresh = () => get(path + "&fresh=1").then(res => res.json());
    expect(await Promise.all([fresh(), fresh()])).toEqual([{ value: 2 }, { value: 2 }]);
    compute.mockResolvedValue({ value: 3 });
    vi.setSystemTime(Date.now() + ttl);
    expect(await (await get(path)).json()).toEqual({ value: 3 });
    expect(compute).toHaveBeenCalledTimes(3);
  });
});
