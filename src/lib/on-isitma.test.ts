import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetProcessSingleton } from "@/core/printers/process-singleton";
import { NOZUL_ISI, TABLA_ISI, validateIsi } from "@/core/printers/controls";

vi.mock("@/lib/print-transfer", () => ({ baskiGunlugu: vi.fn() }));
const { ISITMA_DK, isitmaBitisi, isitmaKaydet, isitmayiIzle } = await import("./on-isitma");
const y = { id: "a1", name: "A1" };
const DK = 60_000;

beforeEach(() => {
  process.env.MLHUB_KAYIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "isi-"));
  resetProcessSingleton("on_isitma");
});

describe("ön ısıtma emniyeti", () => {
  it("süre dolunca bir kez soğutur; uygulama yeniden açılsa da süre unutulmaz", async () => {
    const sogut = vi.fn(async () => {});
    isitmaKaydet("a1", true, 0);
    isitmayiIzle(y, false, sogut, (ISITMA_DK - 1) * DK);
    expect(sogut).not.toHaveBeenCalled();
    resetProcessSingleton("on_isitma"); // yeniden açılış
    isitmayiIzle(y, false, sogut, ISITMA_DK * DK);
    isitmayiIzle(y, false, sogut, ISITMA_DK * DK);
    expect(sogut).toHaveBeenCalledTimes(1);
    expect(isitmaBitisi("a1")).toBeNull();
  });
  it("baskı başlayınca ısıya karışılmaz; soğutulamadıysa yeniden denenir", async () => {
    const sogut = vi.fn(async () => { throw new Error("çevrimdışı"); });
    isitmaKaydet("a1", true, 0);
    isitmayiIzle(y, true, sogut, 5 * DK);
    expect(isitmaBitisi("a1")).toBeNull();
    isitmaKaydet("a1", true, 0);
    isitmayiIzle(y, false, sogut, ISITMA_DK * DK);
    await Promise.resolve(); await Promise.resolve();
    expect(isitmaBitisi("a1")).toBe((ISITMA_DK + 1) * DK);
  });
  it("sınır dışı sıcaklık reddedilir, 0 kapatır", () => {
    expect(validateIsi(0, NOZUL_ISI, "Nozul").ok).toBe(true);
    expect(validateIsi(undefined, TABLA_ISI, "Tabla").ok).toBe(true);
    expect(validateIsi(350, NOZUL_ISI, "Nozul").ok).toBe(false);
    expect(validateIsi(120, TABLA_ISI, "Tabla").ok).toBe(false);
    expect(validateIsi(59.5, TABLA_ISI, "Tabla").ok).toBe(false);
  });
});
