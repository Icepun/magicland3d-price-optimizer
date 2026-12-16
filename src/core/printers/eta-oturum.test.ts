import { afterEach, describe, expect, it, vi } from "vitest";
import { bambuKalanSure, moonrakerKalanSure } from "./eta-memory";
import { resolveEta } from "./eta";

afterEach(() => vi.unstubAllGlobals());

const u1 = (progress: number, printDurationSec: number, jobKey = "ilk") => ({
  progress, printDurationSec, jobKey, filename: "E30.gcode", progressSource: "slicer" as const,
  state: "printing" as const, excludedObjects: [] as string[],
});
const farlar = (progress: number, sure: number) => ({
  ...u1(progress, sure), excludedObjects: ["SOL", "SAG"],
});

describe("U1 kalan süre", () => {
  it("aynı dosyada iş veya uyku nesli değiştiğinde eski ölçümü atar", () => {
    expect(moonrakerKalanSure("tekrar", u1(0.5, 1800), null).remainingSec).toBe(1800);
    expect(moonrakerKalanSure("tekrar", u1(0.5, 1820), null).remainingSec).toBe(1780);
    expect(moonrakerKalanSure("tekrar", u1(0.5, 2400, "ikinci"), null).remainingSec).toBe(2400);
    vi.stubGlobal("__MLHUB_POWER_GEN__", 7);
    expect(moonrakerKalanSure("tekrar", u1(0.5, 2450, "ikinci"), null).remainingSec).toBe(2450);
  });

  it("yüzde ve süre gerileyince bir önceki toplamdan geri saymaz", () => {
    moonrakerKalanSure("geri", u1(0.41, 4100), null);
    expect(moonrakerKalanSure("geri", u1(0.40, 1200), null).remainingSec).toBe(1800);
    expect(moonrakerKalanSure("geri", u1(0.40, 800), null).remainingSec).toBe(1200);
    expect(moonrakerKalanSure("geri", { ...u1(0.99, 1700), state: "complete" }, null).remainingSec).toBe(0);
  });

  it("ilk yüzde adımından sonra gelen dosya süresini kullanır, geçici eksiklikte korur", () => {
    moonrakerKalanSure("bas", u1(0.02, 100), null);
    expect(moonrakerKalanSure("bas", u1(0.02, 101), 7200).remainingSec).toBe(7099);
    expect(moonrakerKalanSure("bas", u1(0.02, 106), null).remainingSec).toBe(7094);
  });

  it("iki far atlanır atlanmaz süre düşmez, yeni M73 hızına uyarlanır", () => {
    expect(moonrakerKalanSure("e30", farlar(0.50, 3600), 7200).remainingSec).toBe(3600);
    const sonraki = farlar(0.60, 3960);
    expect(resolveEta({ progress: 0.60, elapsedSec: 3960 }).remainingSec).toBe(2640);
    expect(moonrakerKalanSure("e30", sonraki, 7200).remainingSec).toBe(1440);
    const ters = { ...sonraki, printDurationSec: 3965, excludedObjects: ["SAG", "SOL"] };
    expect(moonrakerKalanSure("e30", ters, 7200).remainingSec).toBe(1435);
    expect(moonrakerKalanSure("e30", { ...ters, state: "paused" }, 7200).remainingSec).toBe(1435);
    expect(moonrakerKalanSure("e30", u1(0.60, 3965), 7200).remainingSec).toBe(2643);
  });

  it("geçişler ve beklemeler sürüyorsa kazanç uydurmaz, bayt farkından yeni hız hesaplamaz", () => {
    moonrakerKalanSure("bekle", farlar(0.5, 3600), null);
    expect(moonrakerKalanSure("bekle", farlar(0.6, 4320), null).remainingSec).toBe(2880);
    moonrakerKalanSure("bayt", { ...farlar(0.5, 3600), progressSource: "bytes" }, null);
    expect(moonrakerKalanSure("bayt", { ...farlar(0.6, 3960), progressSource: "bytes" }, null)
      .remainingSec).toBe(2640);
  });

  it("tek seferlik ilerleme sıçramasında çok kısa aralığı tüm baskıya yaymaz", () => {
    moonrakerKalanSure("kisa", farlar(0.5, 3600), null);
    expect(moonrakerKalanSure("kisa", farlar(0.6, 3612), null).remainingSec).toBe(2408);
  });
});

describe("Bambu kalan süre", () => {
  const bs = { filename: "kutu.3mf", jobKey: "is", startedAtMs: 0, percent: 50, remainingSec: 600 };

  it("iki okuyucu ve 10 dakikalık duraklama sayacı değiştirmez, devamda kalan yerden ilerler", () => {
    const oku = (sn: number, durum: string) => bambuKalanSure("a2", bs, durum, sn * 1000).eta.remainingSec;
    expect(oku(600, "printing")).toBe(600);
    expect(oku(625, "paused")).toBe(575);
    expect(oku(830, "paused")).toBe(575);
    expect(oku(1225, "paused")).toBe(575);
    expect(oku(1225, "printing")).toBe(575);
    expect(oku(1230, "printing")).toBe(570);
    expect(bambuKalanSure("a2", { ...bs, remainingSec: 540 }, "printing", 1231_000).eta.remainingSec).toBe(540);
    expect(oku(1240, "finished")).toBe(0);
  });

  it("aynı dosyanın yeni işi ve yeni uyanma eski bitiş anını kullanmaz", () => {
    bambuKalanSure("a1", bs, "printing", 600_000);
    const tekrar = { ...bs, jobKey: "ikinci" };
    expect(bambuKalanSure("a1", tekrar, "printing", 650_000).eta.remainingSec).toBe(600);
    vi.stubGlobal("__MLHUB_POWER_GEN__", 22);
    expect(bambuKalanSure("a1", tekrar, "printing", 690_000).eta.remainingSec).toBe(600);
  });

  it("yazıcı süre vermediğinde duraklamayı çalışma süresine eklemez", () => {
    const oku = (sn: number, durum: string, percent: number) => bambuKalanSure("eksik",
      { ...bs, percent, remainingSec: null }, durum, sn * 1000).eta.remainingSec;
    expect(oku(600, "printing", 50)).toBe(600);
    expect(oku(620, "paused", 50)).toBe(580);
    expect(oku(920, "paused", 50)).toBe(580);
    expect(oku(920, "printing", 50)).toBe(580);
    expect(oku(1020, "printing", 60)).toBe(480);
  });

  it("hazırlıkta sıfır veya geçersiz değer bitiş sayılmaz", () => {
    expect(bambuKalanSure("sifir", { ...bs, percent: 0, remainingSec: 0 }, "printing", 0)
      .eta.remainingSec).toBeNull();
    expect(resolveEta({ progress: 1, printerRemainingSec: -5 }).remainingSec).toBeNull();
    expect(bambuKalanSure("sifir", bs, "idle", 900_000).eta.remainingSec).toBeNull();
  });
});
