/**
 * Boşaltma işi pencereden bağımsız yürür: durum okunur, vazgeçilebilir, hata bildirilir; uygulama
 * ortada kapanırsa sonraki açılış yazıcıdaki yarım oturumu kapatır.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  dir: "", pushlar: [] as unknown[][],
  bosalt: vi.fn(), kapat: vi.fn(),
}));
vi.mock("@/lib/storage", () => ({ getUserDataDir: () => h.dir }));
vi.mock("@/lib/prisma", () => ({ prisma: { $executeRawUnsafe: vi.fn(async () => 1) } }));
vi.mock("@/lib/push-notify", () => ({ pushToAllDevices: vi.fn(async (...a: unknown[]) => { h.pushlar.push(a); }) }));
vi.mock("@/core/printers/status-cache", () => ({ bumpMoonrakerStatus: vi.fn() }));
vi.mock("@/core/printers/moonraker", () => ({ moonrakerFilamentBosalt: h.bosalt, yarimBosaltmayiKapat: h.kapat }));

const { bosaltmaBaslat, bosaltmaGorunumu, bosaltmayiDurdur, yarimKalanBosaltmalariTopla } = await import("./filament-bosaltma-isi");
const { tryAcquirePrintLock, releasePrintLock } = await import("@/core/printers/print-lock");
const kuresel = globalThis as { __MLHUB_BASKI_AKTARIMI__?: number };
const u1 = { id: "u1", name: "Snapmaker U1 Alt", host: "10.0.0.7", port: 7125 };
const yarimDosya = () => path.join(h.dir, "filament-bosaltma.json");

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), "bosalt-"));
  h.pushlar = [];
  h.bosalt.mockReset();
  h.kapat.mockReset().mockResolvedValue(true);
  kuresel.__MLHUB_BASKI_AKTARIMI__ = 0;
  bosaltmayiDurdur("u1");
});
afterEach(() => fs.rmSync(h.dir, { recursive: true, force: true }));

describe("filament boşaltma işi", () => {
  it("ilerleme okunur; sürerken kilit, güncelleme koruması ve yarım kaydı vardır; bitince kalkar", async () => {
    let birak!: () => void;
    h.bosalt.mockImplementation(async (_h: string, _p: number, _k: number[], olay: (o: object) => void) => {
      olay({ asama: "bitti", kafa: 0 });
      olay({ asama: "isiniyor", kafa: 2, sicaklik: 100, hedef: 250 });
      await new Promise<void>((r) => { birak = r; });
      olay({ asama: "bitti", kafa: 2 });
    });
    const is = bosaltmaBaslat(u1, [2, 0])!;
    expect(bosaltmaGorunumu("u1")).toMatchObject({ durum: "suruyor", yuzde: 58 });
    expect(bosaltmaBaslat(u1, [1])).toBeNull();
    expect(tryAcquirePrintLock("u1")).toBe(false);
    expect(kuresel.__MLHUB_BASKI_AKTARIMI__).toBe(1);
    expect(fs.existsSync(yarimDosya())).toBe(true);
    birak();
    await is.bitis;
    expect(bosaltmaGorunumu("u1")).toMatchObject({ durum: "tamam", yuzde: 100 });
    expect(kuresel.__MLHUB_BASKI_AKTARIMI__).toBe(0);
    expect(fs.existsSync(yarimDosya())).toBe(false);
    expect(tryAcquirePrintLock("u1")).toBe(true);
    releasePrintLock("u1");
    expect(bosaltmaGorunumu("u1", Date.now() + 61_000)).toBeUndefined();
  });

  it("vazgeçilince kalan kafa 'boşaltılmadı' olur, hata sayılmaz", async () => {
    h.bosalt.mockImplementation(async (_h: string, _p: number, kafalar: number[], olay: (o: object) => void, durdur: () => boolean) => {
      for (const kafa of kafalar) { if (durdur()) return; await Promise.resolve(); olay({ asama: "bitti", kafa }); }
    });
    const is = bosaltmaBaslat(u1, [0, 1])!;
    expect(bosaltmayiDurdur("u1")).toMatchObject({ durduruluyor: true });
    await is.bitis;
    expect(bosaltmaGorunumu("u1")).toMatchObject({ durum: "tamam", kafalar: [{ durum: { asama: "bitti" } }, { durum: { asama: "atlandi" } }] });
    expect(h.pushlar).toHaveLength(0);
  });

  it("hata kalıcı bildirim olur ve kartta görünür", async () => {
    h.bosalt.mockRejectedValue(new Error("Filament boşaltılamadı — yazıcının ekranını kontrol et."));
    await bosaltmaBaslat(u1, [0])!.bitis;
    expect(bosaltmaGorunumu("u1")).toMatchObject({ durum: "hata", mesaj: expect.stringMatching(/kontrol et/) });
    expect(String(h.pushlar[0]?.[1])).toContain("Snapmaker U1 Alt");
    expect(bosaltmayiDurdur("u1")).toBeUndefined();
  });

  it("önceki oturumdan kalan iş: son kafa bitene kadar beklenir, oturum kapatılır, haber verilir", async () => {
    fs.writeFileSync(yarimDosya(), JSON.stringify({ u1: { pid: -1, printerName: "U1 Alt", host: "10.0.0.7", port: 7125 } }));
    h.kapat.mockRejectedValueOnce(new Error("sürüyor")).mockResolvedValue(true);
    expect(await yarimKalanBosaltmalariTopla({ beklemeMs: 1 })).toBe(1);
    expect(h.kapat).toHaveBeenCalledTimes(2);
    expect(String(h.pushlar[0]?.[0])).toContain("yarıda kaldı");
    expect(await yarimKalanBosaltmalariTopla({ beklemeMs: 1 })).toBe(0);
  });
});
