import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";

const temp = mkdtempSync(join(tmpdir(), "hub-prep-"));
process.env.DATABASE_URL = `file:${join(temp, "prep.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

const sql = vi.hoisted(() => ({ execute: vi.fn(), query: vi.fn(), writeBatch: vi.fn() }));
vi.mock("@/lib/turso", () => sql);
let db: typeof import("@/lib/prisma").remotePrisma;
let route: typeof import("./route");
const mobilePath = "../../../../mobile/src/lib/db/prep";
let mobile: { getPrepDone(): Promise<string[]>; setPrepDone(keys: string[], done: boolean): Promise<void> };
const req = (body: unknown, method = "POST") => new NextRequest("http://localhost/api/prep-done", {
  method, body: JSON.stringify(body),
});
const read = async () => (await (await route.GET()).json()).keys as string[];

beforeAll(async () => {
  db = (await import("@/lib/prisma")).remotePrisma;
  await (await import("@/lib/runtime-schema")).ensureRuntimeSchema();
  route = await import("./route");
  mobile = await import(/* @vite-ignore */ mobilePath);
  sql.execute.mockImplementation((s: string, args: string[] = []) => db.$executeRawUnsafe(s, ...args));
  sql.query.mockImplementation((s: string, args: (string | number)[]) => db.$queryRawUnsafe(s, ...args));
  sql.writeBatch.mockImplementation((stmts: { sql: string; args: string[] }[]) =>
    db.$transaction(stmts.map((x) => db.$executeRawUnsafe(x.sql, ...x.args))));
});
beforeEach(async () => {
  await db.prepDone.deleteMany();
  vi.clearAllMocks();
});
afterAll(async () => {
  await db?.$disconnect();
  rmSync(temp, { recursive: true, force: true });
});

it("gövdesiz veya bozuk istek hiçbir işareti değiştirmez", async () => {
  await mobile.setPrepDone(["v2:a"], true);
  for (const body of [null, {}, { keys: [] }, { keys: ["v2:a", ""] }, { keys: ["old"] }]) {
    expect((await route.DELETE(req(body, "DELETE"))).status).toBe(400);
  }
  for (const body of [null, {}, { keys: ["v2:a"] }, { keys: ["v2:a"], done: "false" }]) {
    expect((await route.POST(req(body))).status).toBe(400);
  }
  expect(await read()).toEqual(["v2:a"]);
});

it("iki yönde ortak liste, filtreli sıfırlama sonradan gelen başka işareti korur", async () => {
  const keys = Array.from({ length: 1000 }, (_, i) => "v2:" + i);
  expect((await route.POST(req({ keys, done: true }))).ok).toBe(true);
  expect(await mobile.getPrepDone()).toHaveLength(1000);
  expect(sql.execute).not.toHaveBeenCalled();
  await mobile.setPrepDone(["v2:başka"], true);
  expect(sql.execute).toHaveBeenCalledTimes(1);
  expect((await db.prepDone.findUniqueOrThrow({ where: { key: "v2:başka" } })).doneAt).toBeInstanceOf(Date);
  expect((await route.DELETE(req({ keys }, "DELETE"))).ok).toBe(true);
  expect(await read()).toEqual(["v2:başka"]);
  await mobile.setPrepDone(keys, true);
  expect(await read()).toHaveLength(1001);
  await mobile.setPrepDone(keys, false);
  expect(sql.writeBatch).toHaveBeenCalledTimes(2);
  expect(sql.writeBatch.mock.calls[1][0]).toHaveLength(3);
  expect(await read()).toEqual(["v2:başka"]);
});

it("eksik tablo bir kez kurulur, ağ hatası yazmayı tekrarlamaz", async () => {
  sql.query.mockRejectedValueOnce(new Error("Turso SQL: no such table: PrepDone"));
  expect(await mobile.getPrepDone()).toEqual([]);
  expect(sql.execute).toHaveBeenCalledTimes(1);
  sql.execute.mockRejectedValueOnce(new Error("Bağlantı koptu"));
  await expect(mobile.setPrepDone(["v2:a"], false)).rejects.toThrow("Bağlantı koptu");
  expect(sql.execute).toHaveBeenCalledTimes(2);
});

it("toplu işlemin ikinci dilimi başarısızsa ilk dilim de geri alınır", async () => {
  const keys = Array.from({ length: 401 }, (_, i) => "v2:" + i);
  await db.$executeRawUnsafe(`CREATE TRIGGER prep_test BEFORE INSERT ON "PrepDone" WHEN NEW.key = 'v2:400'
    BEGIN SELECT RAISE(ABORT, 'test'); END`);
  try {
    await expect(route.POST(req({ keys, done: true }))).rejects.toThrow();
    expect(await read()).toEqual([]);
  } finally {
    await db.$executeRawUnsafe("DROP TRIGGER prep_test");
  }
});
