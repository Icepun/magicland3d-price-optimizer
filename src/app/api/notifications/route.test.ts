import { afterEach, expect, it, vi } from "vitest";
import { bustCache } from "@/lib/route-cache";
import { GET } from "./route";

const db = vi.hoisted(() => ({
  inventory: vi.fn(async () => [{ id: "test", name: "Test", stock: 0 }]),
  printers: vi.fn(async () => []),
  events: vi.fn(async () => []),
}));

vi.mock("@/lib/prisma", () => ({
  remotePrisma: {
    product: { findMany: db.inventory }, listing: { findMany: async () => [] },
    appSetting: { findMany: async () => [] },
    filamentSpool: { findMany: async () => [] },
    $queryRaw: db.printers,
    notification: { findMany: ({ where }: { where: { type?: unknown } }) => where.type ? [] : db.events() },
  },
}));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("@/lib/bildirim-tercihleri", () => ({ masaustuKapaliOku: () => [], masaustundeKapali: () => false }));
vi.mock("@/lib/filament-settings", () => ({ loadFilamentSettings: async () => ({}) }));

afterEach(() => {
  bustCache("notifications-inventory:");
  vi.unstubAllEnvs();
});

it("ısıtmada stok taramasını paylaşır, canlı yazıcı sorgusunu ve olayları zille birlikte okur", async () => {
  vi.stubEnv("MLHUB_ROUTE_CACHE_DIR", "");
  const url = "http://localhost/api/notifications";
  const res = await GET(new Request(url, { headers: { "x-mlhub-isitma": "1" } }));
  expect(res.status).toBe(204);
  expect(db.inventory).toHaveBeenCalledOnce();
  expect(db.printers).not.toHaveBeenCalled();
  expect(db.events).not.toHaveBeenCalled();
  const normal = await GET(new Request(url));
  expect((await normal.json()).alerts[0].id).toBe("stock-test");
  expect(db.inventory).toHaveBeenCalledOnce();
  expect(db.printers).toHaveBeenCalledOnce();
  expect(db.events).toHaveBeenCalledOnce();
  const events = await GET(new Request(url + "?scope=events"));
  expect((await events.json()).alerts).toEqual([]);
  expect(db.printers).toHaveBeenCalledOnce();
});
