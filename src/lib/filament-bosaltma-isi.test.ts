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
  bosalt: vi.fn(), kapat: vi.fn(), yukle: vi.fn(), kanallar: vi.fn(), ayarla: vi.fn(),
}));
vi.mock("@/lib/storage", () => ({ getUserDataDir: () => h.dir })); // günlük de geçici klasöre yazılsın
vi.mock("@/lib/prisma", () => ({ prisma: { $executeRawUnsafe: vi.fn(async () => 1) } }));
vi.mock("@/lib/push-notify", () => ({ pushToAllDevices: vi.fn(async (...a: unknown[]) => { h.pushlar.push(a); }) }));
vi.mock("@/core/printers/status-cache", () => ({ bumpMoonrakerStatus: vi.fn() }));
vi.mock("@/core/printers/moonraker", () => ({
  moonrakerFilamentBosalt: h.bosalt, yarimBosaltmayiKapat: h.kapat,
  moonrakerFilamentYukle: h.yukle, u1Kanallari: h.kanallar, moonrakerFilamentAyarla: h.ayarla,
}));

const {
  bosaltmaBaslat, bosaltmaGorunumu, bosaltmayiDurdur, takmaAsamasi, yarimKalanBosaltmalariTopla, yeniFilamentSec,
} = await import("./filament-bosaltma-isi");
const { tryAcquirePrintLock, releasePrintLock } = await import("@/core/printers/print-lock");
const kuresel = globalThis as { __MLHUB_BASKI_AKTARIMI__?: number };
const u1 = { id: "u1", name: "Snapmaker U1 Alt", host: "10.0.0.7", port: 7125 };
const yarimDosya = () => path.join(h.dir, "filament-bosaltma.json");

beforeEach(() => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), "bosalt-"));
  process.env.MLHUB_KAYIT_DIR = h.dir;
  h.pushlar = [];
  h.bosalt.mockReset();
  h.kapat.mockReset().mockResolvedValue(true);
  h.yukle.mockReset().mockResolvedValue(undefined);
  h.kanallar.mockReset().mockResolvedValue(null);
  h.ayarla.mockReset().mockResolvedValue(undefined);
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

describe("renk değiştir: boşalt → tak → yükle", () => {
  const kanal = (durum: string, takili = true) => ({ durum, takili });
  const bosaltHepsi = async (_h: string, _p: number, kafalar: number[], olay: (o: object) => void) => {
    for (const kafa of kafalar) olay({ asama: "bitti", kafa });
  };
  const kisa = { tur: "degistir" as const, yoklamaMs: 1 };

  it("eski filament yeni sanılmaz; yeni makara takılınca hazır olur", () => {
    const cikar = { asama: "cikar" } as const;
    expect(takmaAsamasi(cikar, kanal("unload_finish"))).toBe(cikar);
    expect(takmaAsamasi(cikar, kanal("preload_finish"))).toBe(cikar); // hızlı çekmeden sonra da eski makara
    const tak = takmaAsamasi(cikar, kanal("wait_insert", false));
    expect(tak).toEqual({ asama: "tak" });
    expect(takmaAsamasi(tak, kanal("preload_feeding"))).toEqual({ asama: "aliniyor" });
    expect(takmaAsamasi(cikar, kanal("preload_prepare"))).toEqual({ asama: "aliniyor" });
    expect(takmaAsamasi(tak, kanal("preload_finish"))).toEqual({ asama: "hazir" });
    expect(takmaAsamasi(tak, kanal("preload_fail"))).toEqual({ asama: "tak", tekrar: true });
    expect(takmaAsamasi(tak, kanal("load_finish"))).toEqual({ asama: "yuklendi" });
  });

  it("takılan her makara sırayla yüklenir, renk yüklemeden ÖNCE yazılır; beklerken baskı kilidi yok", async () => {
    h.bosalt.mockImplementation(bosaltHepsi);
    const sira: string[] = [];
    h.ayarla.mockImplementation(async (_h: string, _p: number, kafa: number, r: { renk: string }) => { sira.push(`renk${kafa}${r.renk}`); });
    h.yukle.mockImplementation(async (_h: string, _p: number, kafa: number, olay: (o: object) => void) => { olay({ asama: "temizleniyor", kafa }); sira.push(`yukle${kafa}`); });
    let adim = 0;
    h.kanallar.mockImplementation(async () => {
      adim++;
      if (adim === 2) {
        expect(bosaltmaGorunumu("u1")).toMatchObject({ durum: "bekliyor", yuzde: 50 });
        expect(tryAcquirePrintLock("u1")).toBe(true);
        releasePrintLock("u1");
        expect(kuresel.__MLHUB_BASKI_AKTARIMI__).toBe(0);
        yeniFilamentSec("u1", 1, "#FF0000", null);
      }
      const takildi = adim >= 4;
      return { basiyor: false, kanallar: { 0: kanal("wait_insert", false), 1: adim < 3 ? kanal("wait_insert", false) : kanal("preload_finish"), ...(takildi ? { 0: kanal("preload_finish") } : {}) } };
    });
    await bosaltmaBaslat(u1, [0, 1], kisa)!.bitis;
    expect(sira).toEqual(["renk1#FF0000", "yukle1", "yukle0"]);
    expect(bosaltmaGorunumu("u1")).toMatchObject({ durum: "tamam", yuzde: 100, kafalar: [{ durum: { asama: "yuklendi" } }, { durum: { asama: "yuklendi" }, renk: "#FF0000" }] });
  });

  it("kullanıcı beklerken baskı başlatırsa ya da beklemeyi bitirirse iş hatasız kapanır", async () => {
    h.bosalt.mockImplementation(bosaltHepsi);
    h.kanallar.mockResolvedValue({ basiyor: true, kanallar: {} });
    await bosaltmaBaslat(u1, [0], kisa)!.bitis;
    expect(bosaltmaGorunumu("u1")).toMatchObject({ durum: "tamam", kafalar: [{ durum: { asama: "atlandi" } }] });
    expect(h.yukle).not.toHaveBeenCalled();

    bosaltmayiDurdur("u1");
    h.kanallar.mockImplementation(async () => { bosaltmayiDurdur("u1"); return { basiyor: false, kanallar: { 0: kanal("wait_insert", false) } }; });
    await bosaltmaBaslat(u1, [0], kisa)!.bitis;
    expect(bosaltmaGorunumu("u1")).toMatchObject({ durum: "tamam" });
    expect(h.pushlar).toHaveLength(0);
  });

  it("bir kafa yüklenemezse diğeri yine yüklenir ve hangi kafa olduğu bildirilir", async () => {
    h.bosalt.mockImplementation(bosaltHepsi);
    h.kanallar.mockResolvedValueOnce({ basiyor: false, kanallar: { 0: kanal("wait_insert", false), 1: kanal("wait_insert", false) } })
      .mockResolvedValue({ basiyor: false, kanallar: { 0: kanal("preload_finish"), 1: kanal("preload_finish") } });
    h.yukle.mockRejectedValueOnce(new Error("olmadı"));
    await bosaltmaBaslat(u1, [0, 1], kisa)!.bitis;
    expect(h.yukle).toHaveBeenCalledTimes(2);
    expect(bosaltmaGorunumu("u1")).toMatchObject({ durum: "hata", mesaj: expect.stringContaining("1. kafa yüklenemedi") });
    expect(String(h.pushlar[0]?.[1])).toContain("U1 Alt");
  });
});
