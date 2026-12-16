import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "mlhub-bildirim-"));
process.env.DATABASE_URL = `file:${join(dir, "olaylar.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;
process.env.MLHUB_ROUTE_CACHE_DIR = "";

const h = vi.hoisted(() => ({ push: vi.fn(async () => ({})) }));
vi.mock("./push-notify", () => ({ pushToAllDevices: h.push }));
vi.mock("./bildirim-tercihleri", () => ({ masaustuKapaliOku: () => [], masaustundeKapali: () => false }));

let db: typeof import("./prisma").remotePrisma;
let api: typeof import("@/app/api/notifications/route");
let cache: typeof import("./okunmamis-bildirimler").okunmamisBildirimBellegi;
let bust: typeof import("./route-cache").bustCache;
const url = "http://localhost/api/notifications";
const post = (body: unknown) => api.POST(new Request(url, { method: "POST", body: JSON.stringify(body) }));
const read = async (scope = "") => (await (await api.GET(new Request(url + scope))).json()).alerts as { id: string; title: string; severity: string }[];

beforeAll(async () => {
  db = (await import("./prisma")).remotePrisma;
  await (await import("./runtime-schema")).ensureRuntimeSchema();
  api = await import("@/app/api/notifications/route");
  cache = (await import("./okunmamis-bildirimler")).okunmamisBildirimBellegi;
  bust = (await import("./route-cache")).bustCache;
});
beforeEach(async () => {
  cache.dusur();
  bust("notifications-inventory:");
  await db.notification.deleteMany();
  await db.product.deleteMany();
  await db.printerSnapshot.deleteMany();
  await db.printerConfig.deleteMany();
  h.push.mockClear();
});
afterAll(async () => {
  await db?.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

const seed = (id: string) => db.notification.create({ data: {
  id, type: "order-new", severity: "success", title: "Sipariş", body: "Örnek", href: "/orders",
} });

it("bozuk okundu isteğini başarılı göstermez", async () => {
  for (const body of [null, {}, { ids: [] }, { ids: [null] }, { ids: ["  "] }]) {
    expect((await post(body)).status).toBe(400);
  }
});

it("kayıt hatasında okundu dönmez ve uyarı kaybolmaz", async () => {
  await seed("order-new:1");
  await db.$executeRawUnsafe(`CREATE TRIGGER ack_test BEFORE UPDATE ON "Notification" BEGIN SELECT RAISE(ABORT,'test'); END`);
  try {
    expect((await post({ ids: ["order-new:1"] })).status).toBe(503);
    expect(await read()).toHaveLength(1);
  } finally { await db.$executeRawUnsafe("DROP TRIGGER ack_test"); }
});

it("tekrar okundu eski tarihi değiştirmez ve olay önbelleğini temizler", async () => {
  const s = await seed("order-new:2");
  expect(await read("?scope=events")).toHaveLength(1);
  expect((await post({ ids: [s.id, s.id] })).ok).toBe(true);
  expect(await read("?scope=events")).toHaveLength(0);
  const eski = new Date(1234567890000);
  await db.notification.update({ where: { id: s.id }, data: { acknowledgedAt: eski } });
  await post({ ids: [s.id] });
  expect((await db.notification.findFirstOrThrow()).acknowledgedAt).toEqual(eski);
});

const snapshot = async (id: string, age: number, online = true) => {
  const info = { name: "U1", brand: "snapmaker" };
  await db.printerConfig.create({ data: { id, ...info, host: "printer.invalid" } });
  await db.printerSnapshot.create({ data: {
    ...info, printerConfigId: id, status: "error", online, productName: "E30",
    updatedAt: new Date(Date.now() - age),
  } });
};

it("eski ve çevrimdışı durumları canlı uyarı yapmaz", async () => {
  await snapshot("eski", 130000);
  await snapshot("kapali", 1, false);
  await snapshot("canli", 1);
  expect((await read()).map((a) => a.id)).toEqual(["printer-canli-error"]);
});

it("aynı hata zil listesinde bir öge, olay yolunda bir öge", async () => {
  await snapshot("u1", 1);
  const id = "printer-fault:u1:" + Date.now();
  await db.notification.create({ data: { id, type: "printer-error", title: "Hata", severity: "critical",
    body: "U1 — E30", href: "/printers" } });
  expect(await read()).toHaveLength(1);
  expect((await read("?scope=events"))[0].id).toBe(id);
});

it("iki masaüstünün eşzamanlı olayı yalnız bir mobil bildirim gönderir, aynı adlı diğer yazıcı ayrıdır", async () => {
  const { yaziciOlayiBildir } = await import("@/core/printers/relay");
  expect(await read("?scope=events")).toEqual([]);
  const send = (id: string) => yaziciOlayiBildir(id, "printer-done", "Bitti", "U1 — E30");
  await Promise.all(Array.from({ length: 12 }, () => send("bir")));
  expect(await read("?scope=events")).toHaveLength(1);
  expect(h.push).toHaveBeenCalledTimes(1);
  await send("iki");
  expect(h.push).toHaveBeenCalledTimes(2);
  await db.notification.updateMany({ data: { createdAt: new Date(Date.now() - 31 * 60_000) } });
  await send("bir");
  expect(h.push).toHaveBeenCalledTimes(3);
  expect(await db.notification.count()).toBe(3);
});

it("stok 1'den 0'a inince aynı ürünü yeniden duyurur, 51. ürünü çözülmüş saymaz", async () => {
  const { bildirimEnvanteri, envanteriEsitle, envanterIcerikIzi } = await import("./bildirim-envanter");
  await db.product.createMany({ data: Array.from({ length: 51 }, (_, i) => ({
    id: "p" + i, name: "Vazo " + i, sku: "u" + i, barcode: "b" + i, categoryName: "test", currentSalePrice: 1, stock: 1,
  })) });
  const ilk = await bildirimEnvanteri(true);
  await envanteriEsitle(ilk);
  expect(await db.notification.count()).toBe(51);
  await post({ ids: ["stock-p1", "stock-p2"] });
  expect((await read()).some((a) => a.id === "stock-p1")).toBe(false);
  await db.product.update({ where: { id: "p1" }, data: { stock: 0 } });
  bust("notifications-inventory:");
  const ikinci = await bildirimEnvanteri(true);
  expect(envanterIcerikIzi(ikinci)).not.toBe(envanterIcerikIzi(ilk));
  await envanteriEsitle(ikinci);
  const olaylar = await read("?scope=events");
  expect(olaylar.filter((a) => a.id === "stock-p1")).toMatchObject([{ severity: "critical", title: "Stok bitti" }]);
  expect(olaylar.some((a) => a.id === "stock-p2")).toBe(false);
  await db.product.update({ where: { id: "p1" }, data: { stock: 4 } });
  bust("notifications-inventory:");
  await envanteriEsitle(await bildirimEnvanteri(true));
  expect(await db.notification.count()).toBe(50);
});

it("kısmi okuma eksik kaynağın kayıtlarını silmez", async () => {
  const { bildirimEnvanteri, envanteriEsitle } = await import("./bildirim-envanter");
  await db.notification.create({ data: { id: "filament-siyah", type: "filament", title: "Bitti", severity: "critical",
    body: "PLA", href: "/spools" } });
  const env = await bildirimEnvanteri();
  await envanteriEsitle({ ...env, readTypes: ["stock"], rows: [] });
  expect(await db.notification.count()).toBe(1);
});
