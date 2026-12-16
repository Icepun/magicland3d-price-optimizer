import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NextRequest } from "next/server";
import { giderFormu } from "./satis-gider-kurali";

vi.mock("@/lib/cache-busting", () => ({ bustProfitInputCaches: vi.fn() }));
const dir = mkdtempSync(path.join(tmpdir(), "magicland-gider-test-"));
process.env.DATABASE_URL = `file:${path.join(dir, "rules.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

let db: typeof import("./prisma").prisma;
let list: typeof import("@/app/api/expense-rules/route");
let item: typeof import("@/app/api/expense-rules/[id]/route");

beforeAll(async () => {
  ({ prisma: db } = await import("./prisma"));
  list = await import("@/app/api/expense-rules/route");
  item = await import("@/app/api/expense-rules/[id]/route");
});
afterAll(async () => {
  await db?.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

function request(data: unknown) {
  return new Request("http://localhost/api/expense-rules", {
    method: "POST", body: JSON.stringify(data) ?? "{",
  }) as NextRequest;
}
const context = (id: string) => ({ params: Promise.resolve({ id }) });
const draft = { name: "  Hizmet  ", platform: "trendyol", type: "per_order", value: 7.5, categoryName: "  " };

it("formda yüzde 100, API'de oran 1 üst sınırdır", async () => {
  const percent = { ...draft, type: "percentage", value: 100 };
  expect(giderFormu.safeParse(percent).success).toBe(true);
  expect(giderFormu.safeParse({ ...percent, value: 100.01 }).success).toBe(false);
  expect(giderFormu.safeParse({ ...draft, value: NaN }).success).toBe(false);
  for (const body of [undefined, { ...draft, name: "  " }, { ...percent, value: 1.01 },
    { ...draft, minPrice: 80, maxPrice: 79.99 }, { ...draft, value: "" }]) {
    expect((await list.POST(request(body))).status).toBe(400);
  }
  const ok = await list.POST(request({ ...percent, value: 1 }));
  expect(ok.status).toBe(201);
  expect(await ok.json()).toMatchObject({ name: "Hizmet", categoryName: null, maxPrice: 999999, value: 1 });
});

it("kısmi değişiklik kalan alanları korur ve iki sınırı birlikte doğrular", async () => {
  const created = await list.POST(request({ ...draft, minPrice: 20, maxPrice: 80, isActive: false, priority: 3 }));
  const { id } = await created.json();
  const ctx = context(id);
  for (const body of [{}, { unknown: 1 }, { minPrice: 81 }, { maxPrice: 19 }, { type: "percentage" }]) {
    expect((await item.PATCH(request(body), ctx)).status).toBe(400);
  }
  const edited = await item.PATCH(request({ name: "  Teslim  ", categoryName: " Dekor " }), ctx);
  expect(await edited.json()).toMatchObject({
    name: "Teslim", categoryName: "Dekor", minPrice: 20, maxPrice: 80, isActive: false, priority: 3, value: 7.5,
  });
  expect((await item.DELETE(request(null), ctx)).status).toBe(200);
  expect((await item.DELETE(request(null), ctx)).status).toBe(404);
  expect((await item.PATCH(request({ name: "Başka" }), ctx)).status).toBe(404);
});

it("iki cihazın tek başına geçerli düzenlemeleri ters bir aralık yaratamaz", async () => {
  const created = await list.POST(request({ ...draft, minPrice: 10, maxPrice: 100 }));
  const { id } = await created.json();
  const responses = await Promise.all([{ minPrice: 80 }, { maxPrice: 20 }].map(
    body => item.PATCH(request(body), context(id))
  ));
  expect(responses.filter(r => r.status === 200)).toHaveLength(1);
  expect(responses.some(r => r.status === 400 || r.status === 409)).toBe(true);
  const rule = await db.expenseRule.findUniqueOrThrow({ where: { id } });
  expect(rule.minPrice).toBeLessThanOrEqual(rule.maxPrice);
});
