/**
 * "Baskı bitince boşalt": yalnız işaretlenen kafalar, yalnız O baskı gerçekten bitince, bir kez.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetProcessSingleton } from "@/core/printers/process-singleton";

const h = vi.hoisted(() => ({ dir: "", baslat: vi.fn(), bildir: vi.fn() }));
vi.mock("@/lib/print-transfer", () => ({ baskiGunlugu: vi.fn(), yaziciSorunuBildir: h.bildir }));
vi.mock("@/lib/push-notify", () => ({ pushToAllDevices: vi.fn(async () => {}) }));
vi.mock("@/lib/filament-bosaltma-isi", () => ({ bosaltmaBaslat: h.baslat }));

const u1 = { id: "u1", name: "U1 Alt", host: "h", port: 7125 };
const st = (state: string, filename: string | null = "a.gcode", online = true) => ({ online, state, filename });
let m: typeof import("./bitince-bosalt");

beforeEach(async () => {
  h.dir = fs.mkdtempSync(path.join(os.tmpdir(), "bitince-"));
  process.env.MLHUB_KAYIT_DIR = h.dir;
  h.baslat.mockReset().mockReturnValue({ bitis: Promise.resolve() });
  h.bildir.mockReset().mockResolvedValue(undefined);
  vi.resetModules();
  resetProcessSingleton("bitince_bosalt");
  m = await import("./bitince-bosalt");
});
afterEach(() => { vi.useRealTimers(); fs.rmSync(h.dir, { recursive: true, force: true }); });

describe("baskı bitince boşalt", () => {
  it("baskı bitince işaretli kafalarla BİR KEZ başlar", () => {
    m.bitincePlaniYaz("u1", "a.gcode", { kafalar: [2, 0, 2], tur: "degistir" });
    m.bitinceBosaltmayiIzle(u1, st("printing"));
    m.bitinceBosaltmayiIzle(u1, st("paused"));
    expect(h.baslat).not.toHaveBeenCalled();
    m.bitinceBosaltmayiIzle(u1, st("complete"));
    m.bitinceBosaltmayiIzle(u1, st("complete"));
    expect(h.baslat).toHaveBeenCalledTimes(1);
    expect(h.baslat).toHaveBeenCalledWith(u1, [0, 2], expect.objectContaining({ tur: "degistir" }));
    expect(m.bitincePlani("u1")).toBeUndefined();
  });

  it("aynı dosya art arda basılınca önceki baskının 'bitti'si yeni baskınınki sayılmaz", () => {
    m.bitincePlaniYaz("u1", "a.gcode", { kafalar: [1], tur: "bosalt" });
    m.bitinceBosaltmayiIzle(u1, st("complete"));
    m.bitinceBosaltmayiIzle(u1, st("complete", "onceki.gcode"));
    expect(h.baslat).not.toHaveBeenCalled();
    expect(m.bitincePlani("u1")).toEqual({ kafalar: [1], tur: "bosalt" });
    m.bitinceBosaltmayiIzle(u1, st("printing"));
    m.bitinceBosaltmayiIzle(u1, st("complete"));
    expect(h.baslat).toHaveBeenCalledTimes(1);
  });

  it.each([["cancelled", "a.gcode"], ["error", "a.gcode"], ["printing", "baska.gcode"]])("%s (%s) planı siler, boşaltma yapılmaz", (durum, dosya) => {
    m.bitincePlaniYaz("u1", "a.gcode", { kafalar: [1], tur: "degistir" });
    m.bitinceBosaltmayiIzle(u1, st("printing"));
    m.bitinceBosaltmayiIzle(u1, st(durum, dosya));
    expect(m.bitincePlani("u1")).toBeUndefined();
    expect(h.baslat).not.toHaveBeenCalled();
  });

  it("bağlantı koparsa plan durur; yazıcı meşgulse sonra yeniden denenir", () => {
    m.bitincePlaniYaz("u1", "a.gcode", { kafalar: [1], tur: "degistir" });
    m.bitinceBosaltmayiIzle(u1, st("printing"));
    m.bitinceBosaltmayiIzle(u1, st("standby", null, false));
    m.bitinceBosaltmayiIzle(u1, st("standby", null));
    expect(m.bitincePlani("u1")).toBeDefined();
    h.baslat.mockReturnValueOnce(null);
    m.bitinceBosaltmayiIzle(u1, st("complete"));
    m.bitinceBosaltmayiIzle(u1, st("complete"));
    expect(h.baslat).toHaveBeenCalledTimes(2);
  });

  it("baskı uygulama kapalıyken bittiyse yazıcı habersiz çalıştırılmaz, haber verilir", () => {
    fs.writeFileSync(path.join(h.dir, "bitince-bosalt.json"), JSON.stringify({ u1: { kafalar: [1], tur: "degistir", dosya: "a.gcode", pid: -1, yazildi: Date.now(), basladi: true } }));
    m.bitinceBosaltmayiIzle(u1, st("complete"));
    expect(h.baslat).not.toHaveBeenCalled();
    expect(h.bildir).toHaveBeenCalledTimes(1);
    expect(m.bitincePlani("u1")).toBeUndefined();
  });

  it("uygulama baskı sürerken yeniden açılırsa plan devam eder; boş liste planı kaldırır", () => {
    fs.writeFileSync(path.join(h.dir, "bitince-bosalt.json"), JSON.stringify({ u1: { kafalar: [1], tur: "degistir", dosya: "a.gcode", pid: -1, yazildi: Date.now(), basladi: true } }));
    m.bitinceBosaltmayiIzle(u1, st("printing"));
    m.bitinceBosaltmayiIzle(u1, st("complete"));
    expect(h.baslat).toHaveBeenCalledTimes(1);
    m.bitincePlaniYaz("u1", "b.gcode", { kafalar: [1], tur: "degistir" });
    m.bitincePlaniYaz("u1", "b.gcode", { kafalar: [], tur: "degistir" });
    expect(m.bitincePlani("u1")).toBeUndefined();
  });
});
