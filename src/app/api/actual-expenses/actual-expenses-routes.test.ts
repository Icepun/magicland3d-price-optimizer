import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { NextRequest } from "next/server";

const tempDir = mkdtempSync(path.join(tmpdir(), "magicland-expense-test-"));
process.env.DATABASE_URL = `file:${path.join(tempDir, "test.db")}`;
delete process.env.TURSO_DATABASE_URL;
delete process.env.TURSO_AUTH_TOKEN;

let createExpense: typeof import("./route").POST;
let listExpenses: typeof import("./route").GET;
let updateExpense: typeof import("./[id]/route").PATCH;
let deleteExpense: typeof import("./[id]/route").DELETE;
let db: typeof import("@/lib/prisma").prisma;

function request(method: string, body?: unknown) {
  return new Request("http://localhost/api/actual-expenses", {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }) as NextRequest;
}

beforeAll(async () => {
  ({ POST: createExpense, GET: listExpenses } = await import("./route"));
  ({ PATCH: updateExpense, DELETE: deleteExpense } = await import("./[id]/route"));
  ({ prisma: db } = await import("@/lib/prisma"));
});
afterAll(async () => {
  await db?.$disconnect();
  rmSync(tempDir, { recursive: true, force: true });
});

describe("actual expenses routes", () => {
  it("TL API değerini içeride kuruşa çevirip tekrar TL döndürür", async () => {
    const created = await createExpense(
      request("POST", {
        name: "  Kargo poşeti  ",
        category: "  Paketleme ",
        amount: 12.345,
        paidAt: "2026-07-15T09:00:00.000Z",
        note: " ",
      })
    );
    expect(created.status).toBe(201);
    const payload = await created.json();
    expect(payload).toMatchObject({
      name: "Kargo poşeti",
      category: "Paketleme",
      amount: 12.35,
      note: null,
    });
    expect(payload).not.toHaveProperty("amountKurus");
    expect(
      await db.actualExpense.findUniqueOrThrow({ where: { id: payload.id } })
    ).toMatchObject({ amountKurus: 1235 });

    const listed = await listExpenses(request("GET"));
    expect(await listed.json()).toEqual([expect.objectContaining({ id: payload.id, amount: 12.35 })]);

    const updated = await updateExpense(request("PATCH", { amount: 20.005 }), {
      params: Promise.resolve({ id: payload.id }),
    });
    expect(await updated.json()).toEqual(expect.objectContaining({ amount: 20.01 }));

    const removed = await deleteExpense(request("DELETE"), {
      params: Promise.resolve({ id: payload.id }),
    });
    expect(removed.status).toBe(200);
    expect(await db.actualExpense.count()).toBe(0);
  });

  it("geçersiz tutar ve tarihi reddeder", async () => {
    const response = await createExpense(
      request("POST", { name: "Hatalı", amount: 0, paidAt: "tarih-değil" })
    );
    expect(response.status).toBe(400);
  });

  /**
   * Panel'in net kârı bu toplamla kurulur: pencere başlangıcından BUGÜNE ödenenler. Pencereden
   * önceki ve henüz gelmemiş tarihli gider girmez.
   */
  it("verilen andan bugüne ödenen giderleri toplar", async () => {
    const gun = 86_400_000;
    const simdi = Date.now();
    const ekle = async (amount: number, paidAtMs: number) => {
      const res = await createExpense(
        request("POST", { name: "Reklam", amount, paidAt: new Date(paidAtMs).toISOString() })
      );
      expect(res.status).toBe(201);
    };
    await ekle(1636, simdi - 40 * gun); // pencereden önce
    await ekle(5250, simdi - 10 * gun);
    await ekle(4600.5, simdi - gun);
    await ekle(999, simdi + 5 * gun); // ileri tarihli — henüz ödenmedi

    const from = new Date(simdi - 30 * gun).toISOString();
    const res = await listExpenses(
      new Request(
        `http://localhost/api/actual-expenses?toplam=1&from=${encodeURIComponent(from)}`
      ) as NextRequest
    );
    expect(await res.json()).toEqual({ from, toplam: 9850.5, adet: 2 });

    const hatali = await listExpenses(
      new Request("http://localhost/api/actual-expenses?toplam=1&from=dun") as NextRequest
    );
    expect(hatali.status).toBe(400);
  });
});

describe("Gider ödeme girişi", () => {
  const body = { name: "Teslimat", amount: 12.345, paidAt: "2026-12-01", requestId: "gider_denemesi_01" };

  it("aynı formun iki gönderimi tek ödeme, yeni form aynı tutarda ayrı ödeme olur", async () => {
    const send = (values = body) => createExpense(request("POST", values));
    const responses = await Promise.all([send(), send()]);
    expect(responses.map(r => r.status).sort()).toEqual([200, 201]);
    const [a, b] = await Promise.all(responses.map(r => r.json()));
    expect(a).toEqual(b);
    expect(a).toMatchObject({ paidAt: "2026-11-30T21:00:00.000Z", amount: 12.35 });
    expect((await send({ ...body, amount: 15 })).status).toBe(409);
    expect((await send({ ...body, requestId: "gider_denemesi_02" })).status).toBe(201);
    const rows = await db.actualExpense.findMany({ where: { name: body.name } });
    expect(rows.map(r => r.amountKurus)).toEqual([1235, 1235]);
  });

  it.each([{ paidAt: null }, { paidAt: "2026-02-30" }, { paidAt: "2026-04-31T00:00:00+03:00" },
    { amount: 0.001 }, { requestId: " " }])("geçersiz ödemeyi reddeder %o", async invalid => {
    expect((await createExpense(request("POST", { ...body, ...invalid }))).status).toBe(400);
  });
});

it("rapor ISO ve epoch-ms ödemelerinde aynı aralığı ve KDV'yi okur", async () => {
  const { readFinanceExpenses } = await import("@/lib/actual-expenses");
  const from = new Date("2022-11-30T21:00:00Z");
  const now = new Date("2022-12-01T05:00:00Z");
  const dates = [from.getTime() - 1, from.getTime(), now.toISOString(), now.getTime() + 1];
  for (const [i, paidAt] of dates.entries()) {
    await db.$executeRawUnsafe(
      `INSERT INTO "ActualExpense" (id,name,paidAt,amountKurus,category,vatRate,createdAt,updatedAt)
       VALUES (?, 'Gider', ?, ?, 'Servis', 20, ?, ?)`, "mixed-" + i, paidAt, 1200 + i, paidAt, paidAt
    );
  }
  const rows = await readFinanceExpenses(from, now);
  expect(rows.sort((a, b) => a.amountKurus - b.amountKurus)).toEqual([
    { paidAt: from, amountKurus: 1201, category: "Servis", vatRate: 20 },
    { paidAt: now, amountKurus: 1202, category: "Servis", vatRate: 20 },
  ]);
});
