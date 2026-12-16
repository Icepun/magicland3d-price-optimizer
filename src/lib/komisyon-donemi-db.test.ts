import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NextRequest } from "next/server";
import { komisyonKesimi } from "@/core/komisyon-kurali-donem";

vi.mock("@/lib/kural-sonrasi-tazele", () => ({ kuralSonrasiSiparisleriTazele: async () => {} }));
const dir = mkdtempSync(path.join(tmpdir(), "magicland-rule-test-"));
process.env.DATABASE_URL = `file:${path.join(dir, "rules.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

let db: typeof import("./prisma").prisma;
let patch: typeof import("@/app/api/commission-rules/[id]/route").PATCH;

beforeAll(async () => {
  ({ prisma: db } = await import("./prisma"));
  await (await import("./runtime-schema")).ensureRuntimeSchema();
  ({ PATCH: patch } = await import("@/app/api/commission-rules/[id]/route"));
});

afterAll(async () => {
  await db?.$disconnect();
  rmSync(dir, { recursive: true, force: true });
});

function change(id: string, body: unknown) {
  return patch(new Request("http://localhost/api/commission-rules/" + id, {
    method: "PATCH", body: JSON.stringify(body),
  }) as NextRequest, { params: Promise.resolve({ id }) });
}

it("eşzamanlı iki düzenleme yalnız bir dönem açar, eski bağlantı geçmişi değiştiremez", async () => {
  const name = "Kargo kuralı";
  const { id } = await db.commissionRule.create({ data: { name, commissionRate: 0.1 } });
  const edit = () => change(id, { commissionRate: 0.15 });
  const res = await Promise.all([edit(), edit()]);
  expect(res.map(r => r.status).sort()).toEqual([200, 409]);
  expect((await edit()).status).toBe(409);
  const rows = await db.commissionRule.findMany({ where: { name }, orderBy: { validFrom: "asc" } });
  const start = komisyonKesimi(new Date());
  expect(rows).toMatchObject([
    { id, commissionRate: 0.1, validTo: new Date(start.getTime() - 1) },
    { commissionRate: 0.15, validFrom: start, validTo: null },
  ]);
});

it("kapanmış kuralı yeniden açma tekrarlanırsa bu ay ikinci kopya oluşmaz", async () => {
  const name = "Özel komisyon";
  const { id } = await db.commissionRule.create({
    data: { name, commissionRate: 0.19, validTo: new Date("2020-10-01T00:00:00Z") },
  });
  const open = () => change(id, { isActive: true });
  expect((await open()).status).toBe(200);
  expect((await open()).status).toBe(409);
  expect(await db.commissionRule.count({ where: { name, validTo: null } })).toBe(1);
  expect((await change(id, { isActive: true, commissionRate: 0.01 })).status).toBe(400);
  expect((await change(id, {})).status).toBe(400);
});
