import { beforeAll, afterAll, beforeEach, expect, it, vi } from "vitest";
import { createClient, type InStatement } from "@libsql/client";
import { setDbDateStorage } from "@/core/sqlite-date";

const db = createClient({ url: ":memory:" });
const h = vi.hoisted(() => ({ batch: vi.fn(), writeBatch: vi.fn() }));
vi.mock("@/lib/turso", () => h);
vi.mock("@/lib/push", () => ({ bilinenPushToken: () => null }));
vi.mock("@/lib/cihaz-kimligi", () => ({ cihazKimligi: () => null }));
const mobileLib = "../../mobile/src/lib/";
vi.mock("@/lib/bildirim-gizle", () => import(/* @vite-ignore */ mobileLib + "bildirim-gizle"));
vi.mock("@/lib/bildirim-tercih", () => import(/* @vite-ignore */ mobileLib + "bildirim-tercih"));
vi.mock("@/lib/yazici-tazelik", () => import(/* @vite-ignore */ mobileLib + "yazici-tazelik"));

type AlertRow = { id: string; severity: string; persistent: boolean; olayId?: string };
let mobile: {
  getNotifications(): Promise<{ alerts: AlertRow[]; counts: { total: number }; anlikKimlikler: string[] }>;
  bildirimleriKapat(list: AlertRow[], live: string[]): Promise<void>;
};

beforeAll(async () => {
  setDbDateStorage("iso-text");
  h.batch.mockImplementation((stmts: InStatement[]) => Promise.all(stmts.map((stmt) => db.execute(stmt))));
  h.writeBatch.mockImplementation((stmts: InStatement[]) => db.batch(stmts, "write"));
  mobile = await import(/* @vite-ignore */ mobileLib + "db/notifications");
  await db.executeMultiple(`
    CREATE TABLE Notification(id TEXT PRIMARY KEY,type TEXT,severity TEXT,title TEXT,body TEXT,href TEXT,createdAt TEXT,acknowledgedAt TEXT);
    CREATE TABLE Product(id TEXT PRIMARY KEY,name TEXT,stock INT,isActive INT,hidden INT,madeToOrder INT);
    CREATE TABLE FilamentSpool(id, name, material, brand, colorName, colorHex, colorKey, totalGrams, remainingGrams, openedAt, isActive);
    CREATE TABLE PrinterSnapshot(printerConfigId, name, status, statusMessage, productName, online, updatedAt);
    CREATE TABLE PrinterConfig(id,enabled);
    CREATE TABLE AppSetting(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE PushToken(token TEXT);
  `);
});
beforeEach(async () => {
  await db.executeMultiple(`
    DELETE FROM Notification; DELETE FROM AppSetting; DELETE FROM Product; DELETE FROM PrinterConfig; DELETE FROM PrinterSnapshot;
    INSERT INTO Product VALUES ('a','Far',1,1,0,0), ('b','Kutu',0,1,0,0);
    INSERT INTO Notification VALUES ('stock-a','stock','warning','Stok kritik','Far — 1 adet','/products/a','2026-01-01T12:00:00Z',NULL);
  `);
  vi.clearAllMocks();
});
afterAll(() => { db.close(); setDbDateStorage(null); });

it("stok tek satırdır, iki telefonun kapatma isteği tek yazma turuyla birleşir", async () => {
  const { alerts, anlikKimlikler } = await mobile.getNotifications();
  expect(alerts.map((a) => a.id)).toEqual(["stock-b", "stock-a"]);
  expect(alerts[1].olayId).toBe("stock-a");
  await Promise.all(alerts.map((a) => mobile.bildirimleriKapat([a], anlikKimlikler)));
  expect(h.batch).toHaveBeenCalledTimes(1);
  expect(h.writeBatch).toHaveBeenCalledTimes(2);
  expect((await mobile.getNotifications()).counts.total).toBe(0);
  expect((await db.execute("SELECT acknowledgedAt FROM Notification")).rows[0].acknowledgedAt).toBeTruthy();
  await db.execute("UPDATE Product SET stock=0 WHERE id='a'");
  expect((await mobile.getNotifications()).alerts.map((a) => a.id)).toEqual(["stock-a"]);
});

it("anlık uyarı ile okunma işlemi birlikte geri alınır", async () => {
  const { alerts, anlikKimlikler } = await mobile.getNotifications();
  await db.execute(`CREATE TRIGGER fail BEFORE INSERT ON AppSetting BEGIN SELECT RAISE(ABORT, 'kesinti'); END`);
  try {
    await expect(mobile.bildirimleriKapat(alerts, anlikKimlikler)).rejects.toThrow();
    expect((await db.execute("SELECT acknowledgedAt FROM Notification")).rows[0].acknowledgedAt).toBeNull();
    expect((await mobile.getNotifications()).counts.total).toBe(2);
  } finally { await db.execute("DROP TRIGGER fail"); }
});

it("akışta tek hata görünür, bayat ve çevrimdışı canlı satırlar süzülür", async () => {
  const now = new Date().toISOString();
  await db.executeMultiple(`
    INSERT INTO PrinterConfig VALUES ('u1',1), ('a1',1), ('eski',1);
    INSERT INTO PrinterSnapshot VALUES ('u1','U1','paused',NULL,'E30',1,'${now}'),
      ('a1','A1','error',NULL,'E30',0,'${now}'),('eski','Eski','paused',NULL,'E30',1,'2024-03-12');
    INSERT INTO Notification VALUES ('printer-fault:u1:42','printer-paused','critical','Durdu','U1 — E30','/printers','${now}',NULL);
  `);
  const { alerts, anlikKimlikler } = await mobile.getNotifications();
  const printers = alerts.filter((a) => a.id.startsWith("printer-"));
  expect(printers).toMatchObject([{ id: "printer-u1-paused", olayId: "printer-fault:u1:42" }]);
  await mobile.bildirimleriKapat(printers, anlikKimlikler);
  expect((await mobile.getNotifications()).alerts.some((a) => a.id.startsWith("printer-"))).toBe(false);
});
