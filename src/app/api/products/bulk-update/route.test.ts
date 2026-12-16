import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "./route";

const { batch, local, bustProfit, bustViews } = vi.hoisted(() => ({
  batch: vi.fn(), local: vi.fn(), bustProfit: vi.fn(), bustViews: vi.fn(),
}));
vi.mock("@libsql/client", () => ({ createClient: () => ({ batch }) }));
vi.mock("@/lib/prisma", () => ({ prisma: { $transaction: local, product: { updateMany: local } } }));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: vi.fn() }));
vi.mock("@/lib/cache-busting", () => ({ bustProductViewCaches: bustViews, bustProfitInputCaches: bustProfit }));

beforeAll(() => {
  vi.stubEnv("MLHUB_NO_BATCH_WRITE", "");
  vi.stubEnv("TURSO_REPLICA_PATH", "");
  vi.stubEnv("TURSO_DATABASE_URL", "file::memory:");
});
beforeEach(() => { vi.clearAllMocks(); });
afterAll(() => vi.unstubAllEnvs());

const ids = Array.from({ length: 1001 }, (_, i) => "id-" + i);
function request(patch: object) {
  return POST(new NextRequest("http://localhost/api/products/bulk-update", {
    method: "POST", body: JSON.stringify({ ids: [...ids, ids[0]], ...patch }),
  }));
}

it("1.001 kimliği üç dilimde tek yazmaya toplar, yalnız bulunan 999 ürünü sayar", async () => {
  batch.mockResolvedValueOnce([{ rowsAffected: 400 }, { rowsAffected: 399 }, { rowsAffected: 200 }]);
  const response = await request({ categoryName: "  Kalemlik  ", desi: 0 });
  expect(await response.json()).toEqual({ updated: 999 });
  expect(batch).toHaveBeenCalledTimes(1);
  const [parts, mode] = batch.mock.calls[0];
  expect(mode).toBe("write");
  expect(parts).toHaveLength(3);
  expect(parts[0].args.slice(0, 2)).toEqual([0, "Kalemlik"]);
  expect(parts.flatMap((p: { args: string[] }) => p.args.slice(3))).toEqual(ids);
  expect(local).not.toHaveBeenCalled();
  expect(bustProfit).toHaveBeenCalledOnce();
});

it("uzaktan onay gelmezse aynı değişikliği ikinci kez yazmaz", async () => {
  batch.mockRejectedValueOnce(new Error("timeout"));
  const response = await request({ madeToOrder: false });
  expect(response.status).toBe(500);
  expect(batch).toHaveBeenCalledOnce();
  expect(bustViews).toHaveBeenCalledOnce();
  expect(local).not.toHaveBeenCalled();
});

it("sadece sipariş üzerine üretim değiştiğinde kâr raporlarını korur", async () => {
  batch.mockResolvedValueOnce([{ rowsAffected: 1 }]);
  expect((await request({ ids: ["abc"], madeToOrder: false })).ok).toBe(true);
  expect(bustViews).toHaveBeenCalledOnce();
  expect(bustProfit).not.toHaveBeenCalled();
});
