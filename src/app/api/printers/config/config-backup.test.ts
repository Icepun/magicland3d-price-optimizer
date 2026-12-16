import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";

const dir = mkdtempSync(path.join(tmpdir(), "hub-printer-private-"));
let db: typeof import("@/lib/prisma").prisma;
let config: typeof import("./route");
let byId: typeof import("./[id]/route");
const sample = { brand: "bambu", type: "bambu", port: 8883, serial: "TEST-1", host: "fixture.invalid", name: "Test" };
const code = "SAMPLE88";
const url = "http://localhost/api/printers/config";

beforeAll(async () => {
  vi.stubEnv("TURSO_DATABASE_URL", "");
  vi.stubEnv("DATABASE_URL", "file:" + path.join(dir, "printer.db"));
  vi.stubEnv("MLHUB_BACKUP_DIR", dir);
  vi.stubEnv("MLHUB_ROUTE_CACHE_DIR", "");
  vi.stubEnv("MLHUB_ORDERS_CACHE_FILE", "");
  vi.stubEnv("MLHUB_DISABLE_BACKGROUND_TASKS", "1");
  config = await import("./route");
  byId = await import("./[id]/route");
  db = (await import("@/lib/prisma")).prisma;
  await (await import("@/lib/runtime-schema")).ensureRuntimeSchema();
});

afterAll(async () => {
  await db?.$disconnect();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function patch(id: string, data: Record<string, unknown>) {
  return byId.PATCH(new NextRequest(url + "/" + id, { method: "PATCH", body: JSON.stringify(data) }), {
    params: Promise.resolve({ id }),
  });
}

async function restore(printer: Record<string, unknown>) {
  const { POST } = await import("../../data/import/route");
  const response = await POST(new NextRequest("http://localhost/api/data/import", {
    method: "POST", body: JSON.stringify({ version: 4, printerConfigs: [printer] }),
  }));
  expect(response.status).toBe(200);
  expect((await response.json()).stats.printerConfigs).toBe(1);
}

const stored = (id: string) => db.printerConfig.findUniqueOrThrow({ where: { id } });

describe("Bambu erişim kodu", () => {
  it("ekleme, listeleme ve düzenleme yanıtları yalnız kodun varlığını bildirir", async () => {
    const response = await config.POST(new NextRequest(url, {
      method: "POST", body: JSON.stringify({ ...sample, accessCode: code }),
    }));
    expect(response.status).toBe(201);
    const created = await response.json();
    expect(created).not.toHaveProperty("accessCode");
    expect(created.hasAccessCode).toBe(true);
    const list = await (await config.GET()).json();
    expect(list.find((p: { id: string }) => p.id === created.id)).toEqual(created);
    const renamed = await (await patch(created.id, { name: "Yeni ad" })).json();
    expect(renamed).not.toHaveProperty("accessCode");
    expect((await stored(created.id)).accessCode).toBe(code);
    const changed = await patch(created.id, { accessCode: "NEW-1234" });
    expect(await changed.text()).not.toContain("NEW-1234");
    expect((await stored(created.id)).accessCode).toBe("NEW-1234");
  });

  it("elle dışa aktarma ve otomatik JSON dosyası kodu taşımaz", async () => {
    await db.printerConfig.create({ data: { ...sample, id: "json-test", accessCode: code } });
    const { GET } = await import("../../data/export/route");
    const manual = await (await GET()).text();
    const { runBackupNow } = await import("@/lib/backup-job");
    const auto = readFileSync(path.join(dir, (await runBackupNow(true)).name), "utf8");
    for (const text of [manual, auto]) {
      expect(text.includes(code)).toBe(false);
      const printers = JSON.parse(text).printerConfigs;
      expect(printers).toContainEqual(expect.objectContaining({ id: "json-test", serial: sample.serial }));
      for (const printer of printers) expect(printer).not.toHaveProperty("accessCode");
    }
  });

  it("eski yedekten yeni cihaza kod taşımaz, o cihazda kod sonradan girilebilir", async () => {
    const id = "new-test";
    await restore({ ...sample, id, accessCode: code });
    expect((await stored(id)).accessCode).toBeNull();
    const list = await (await config.GET()).json();
    expect(list.find((p: { id: string }) => p.id === id).hasAccessCode).toBe(false);
    expect((await patch(id, { accessCode: "LOCAL-88" })).status).toBe(200);
    expect((await stored(id)).accessCode).toBe("LOCAL-88");
  });

  it("eski yedek var olan kodu silemez veya farklı bir hedefe taşıyamaz", async () => {
    const id = "existing-test";
    await db.printerConfig.create({ data: { ...sample, id, accessCode: code } });
    await restore({ ...sample, id, accessCode: null });
    expect((await stored(id)).accessCode).toBe(code);
    await restore({ ...sample, id, host: "different.invalid", serial: "TEST-2", accessCode: "OLD-1234", name: "Eski ad" });
    expect(await stored(id)).toMatchObject({ host: sample.host, serial: sample.serial, accessCode: code, name: "Eski ad" });
  });

  it("adresi değişen yazıcı kayıtlı kodu yeni hedefe göndermez", async () => {
    const id = "change-test";
    await db.printerConfig.create({ data: { ...sample, id, accessCode: code } });
    expect((await patch(id, { host: "different.invalid" })).status).toBe(400);
    expect((await stored(id)).host).toBe(sample.host);
    expect((await patch(id, { host: "different.invalid", accessCode: "NEW-1234" })).status).toBe(200);
    expect(await stored(id)).toMatchObject({ host: "different.invalid", accessCode: "NEW-1234" });
  });
});
