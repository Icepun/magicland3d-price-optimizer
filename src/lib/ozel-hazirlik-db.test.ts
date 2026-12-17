import { createClient, type InValue } from "@libsql/client";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

// Telefon ve masaüstü aynı geçici dosyada gerçek sorguları çalıştırır.
const url = "file:" + path.join(mkdtempSync(path.join(tmpdir(), "hub-stand-")), "test.db").replaceAll("\\", "/");
process.env.DATABASE_URL = url;
process.env.TURSO_DATABASE_URL = url;
delete process.env.TURSO_AUTH_TOKEN;
delete process.env.TURSO_REPLICA_PATH;
const client = createClient({ url });
vi.mock("@/lib/turso", () => ({
  query: async (sql: string, args: InValue[] = []) => (await client.execute({ sql, args })).rows,
  execute: (sql: string, args: InValue[]) => client.execute({ sql, args }),
}));

let db: typeof import("./prisma").prisma;
let masa: typeof import("./ozel-hazirlik");
let patch: typeof import("@/app/api/planner/hazirlik/[id]/sira/route").PATCH;
let tel: {
  stantOlustur(ad: string): Promise<string>;
  stantListeleri(): Promise<{ id: string; ad: string }[]>;
  stantUrunEkle(liste: string, urun: string, adet: number): Promise<void>;
  stantAdetKaydet(liste: string, once: object, adet: number, hazir: number): Promise<void>;
  stantSiraKaydet(liste: string, eski: string[], yeni: string[]): Promise<void>;
  stantKalemleri(liste: string): Promise<{ id: string; hazirAdet: number }[]>;
};
beforeAll(async () => {
  const yol = "../../mobile/src/lib/db/ozel-hazirlik";
  tel = await import(/* @vite-ignore */ yol);
  ({ prisma: db } = await import("./prisma"));
  await (await import("./runtime-schema")).ensureRuntimeSchema();
  masa = await import("./ozel-hazirlik");
  ({ PATCH: patch } = await import("@/app/api/planner/hazirlik/[id]/sira/route"));
  await db.product.create({ data: {
    id: "p", name: "Kar", barcode: "p", sku: "p", categoryName: "Model", stock: 9, currentSalePrice: 80,
    cost: { create: {
      filamentWeight: 50, printTimeHours: 3, ekFilamentlerJson: JSON.stringify([{ filamentTypeId: "ek", gram: 12 }]),
    } },
  } });
});
afterAll(async () => { client.close(); await db?.$disconnect(); });

it("mobilde oluşturulan liste ve çoklu filament hesabı ortak, stant adedi online stoğu değiştirmez", async () => {
  const id = await tel.stantOlustur(" Stant ");
  await tel.stantUrunEkle(id, "p", 5);
  await expect(tel.stantUrunEkle(id, "p", 2)).rejects.toThrow();
  expect(await tel.stantListeleri()).toContainEqual({ id, ad: "Stant" });
  const [once] = await tel.stantKalemleri(id);
  const beklenen = { gerekenAdet: 5, hazirAdet: 0 };
  const urun = { ...beklenen, saat: 3, gram: 62, ad: "Kar" };
  expect(once).toMatchObject(urun);
  expect((await masa.listeDetayi(id)).kalemler).toMatchObject([urun]);
  await tel.stantAdetKaydet(id, once, 5, 1);
  await expect(masa.kalemGuncelle(once.id, { beklenen, hazirAdet: 3 })).rejects.toMatchObject({ status: 409 });
  await masa.kalemGuncelle(once.id, { beklenen: { ...beklenen, hazirAdet: 1 }, hazirAdet: 4 });
  await expect(tel.stantAdetKaydet(id, once, 5, 2)).rejects.toThrow();
  expect((await tel.stantKalemleri(id))[0].hazirAdet).toBe(4);
  expect((await db.product.findUniqueOrThrow({ where: { id: "p" } })).stock).toBe(9);
});
it("iki cihaz sıra kaydeder, eski veya eksik liste ve yinelenen kimlikler reddedilir", async () => {
  const id = await tel.stantOlustur("Sıra");
  const eski = ["a", "b", "c"], yeni = ["c", "a", "b"];
  await db.hazirlikKalemi.createMany({ data: eski.map((k, i) => ({
    id: k, ad: k, listeId: id, sira: i, printTimeHours: 2, filamentWeight: 45,
  })) });
  const sirala = (once: string[], sonra: string[]) => patch(new NextRequest("http://localhost/api/planner/hazirlik/" + id + "/sira", {
    method: "PATCH", body: JSON.stringify({ eski: once, yeni: sonra }),
  }), { params: Promise.resolve({ id }) });
  expect((await sirala(eski, yeni)).status).toBe(200);
  expect((await tel.stantKalemleri(id)).map(k => k.id)).toEqual(yeni);
  await expect(tel.stantSiraKaydet(id, eski, yeni)).rejects.toThrow();
  expect((await sirala(eski, yeni)).status).toBe(409);
  expect((await sirala(yeni, ["a", "a", "c"])).status).toBe(400);
  await tel.stantSiraKaydet(id, yeni, eski);
  await tel.stantUrunEkle(id, "p", 1);
  expect((await sirala(eski, yeni)).status).toBe(409);
  const sonuc = await masa.listeDetayi(id);
  expect(sonuc.kalemler.slice(0, 3).map(k => k.id)).toEqual(eski);
  expect((await tel.stantKalemleri(id))[0]).toMatchObject({ gram: 45, saat: 2 });
});
