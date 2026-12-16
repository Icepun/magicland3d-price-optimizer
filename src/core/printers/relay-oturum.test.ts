import { expect, it, vi } from "vitest";
import { startPrinterRelay } from "./relay";
import { processSingleton } from "./process-singleton";
import { invalidatePrinterConfigs, invalidatePrintFileMatches } from "./status-cache";

const h = vi.hoisted(() => ({
  filename: null as string | null, adOkuma: 0, ids: ["p"], kamera: vi.fn(),
  olcum: vi.fn(), matches: vi.fn(), products: vi.fn(), snapshot: vi.fn(), ornek: vi.fn(),
}));

vi.mock("@/lib/prisma", () => {
  const db = {
    printerConfig: { findMany: async () => h.ids.map(id => ({
      id, name: "Deneme", host: id + ".invalid", type: "bambu", enabled: true, serial: "x", accessCode: "test",
    })) },
    appSetting: { findUnique: async () => null, upsert: async () => ({}) },
    printFileProduct: { findMany: h.matches },
    product: { findMany: h.products },
    printerSnapshot: { upsert: h.snapshot },
  };
  return { prisma: db, remotePrisma: db };
});
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("@/lib/print-transfer", () => ({ yarimKalanAktarimlariBildir: async () => {} }));
vi.mock("@/lib/storage-janitor", () => ({ runStorageJanitor: async () => {} }));
vi.mock("@/lib/libsql-batch", () => ({ batchWriteDurumu: async () => null }));
vi.mock("@/lib/bambu-parts", () => ({ bambuAtlamaDenetiminiHazirla: vi.fn() }));
vi.mock("./telefon-nabzi", () => ({
  startTelefonNabzi: vi.fn(), nabizDinle: vi.fn(), nabizSonAt: () => Date.now(),
}));
vi.mock("./camera-relay", () => ({ startKameraAktarici: h.kamera }));
vi.mock("./viz-relay", () => ({ vizDurumu: () => ({}) }));
vi.mock("./durum-ornegi", () => ({ durumOrnegiYaz: h.ornek }));
vi.mock("./bambu", async original => ({
  ...await original<typeof import("./bambu")>(),
  getBambuStatus: async () => (await h.olcum()) ?? ({
    online: true, filename: h.filename, warnings: [], nozzle: 20, bed: 20,
    gcodeState: h.filename ? "RUNNING" : "IDLE", remainingSec: null, percent: 0,
  }),
  getBambuAmsSlots: async () => [], bambuAtlanmayanBildirimleri: () => [],
}));

it("bir saat boşta eşleşme okumaz, baskıda yalnız yenilenen dosya listesini işler", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T08:00:00Z"));
  const adet = 12;
  let urun = "urun-1";
  h.matches.mockImplementation(async () => Array.from({ length: adet }, (_, i) => ({
    printerConfigId: "p", productId: urun,
    get filename() { h.adOkuma++; return "Parça-" + i; },
  })));
  h.products.mockImplementation(async () => [{ id: urun, name: urun, imageUrl: null }]);
  h.snapshot.mockResolvedValue({});
  try {
    startPrinterRelay();
    await vi.advanceTimersByTimeAsync(3_600_000);
    const bosta = [h.matches.mock.calls.length, h.products.mock.calls.length, h.adOkuma];
    const tur = h.ornek.mock.calls.length;
    const yazim = h.snapshot.mock.calls.length;
    h.filename = "Parça-0.gcode";
    await vi.advanceTimersByTimeAsync(3_600_000);
    const baskida = [
      h.matches.mock.calls.length - bosta[0], h.products.mock.calls.length - bosta[1], h.adOkuma - bosta[2],
    ];
    expect(tur).toBe(361);
    expect(yazim).toBeGreaterThanOrEqual(120);
    expect(h.ornek).toHaveBeenCalledTimes(721);
    expect(h.snapshot.mock.lastCall?.[0].create.productName).toBe("urun-1");
    expect(bosta).toEqual([0, 0, 0]);
    expect(baskida[0]).toBeGreaterThan(1);
    expect(baskida[2]).toBeLessThanOrEqual(baskida[0] * adet);
    urun = "urun-2";
    invalidatePrintFileMatches();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.snapshot.mock.lastCall?.[0].create.productName).toBe("urun-2");

    // Sekiz yazıcıda tur başına sekiz ayrı yazı yerine birlikte tek örnek grubu.
    h.ids = Array.from({ length: 8 }, (_, i) => "cihaz" + i);
    invalidatePrinterConfigs();
    const once = h.ornek.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.ornek.mock.calls.length).toBe(once + 1);
    expect(h.ornek.mock.lastCall?.[0]).toHaveLength(8);

    // Kayıt değişimi sırasında resimlerin ve eski kamera sahipliğinin birikmemesi.
    const sahip = h.kamera.mock.calls[0][0] as (id: string) => boolean;
    const gorseller = processSingleton("relay_lastImage", () => new Map<string, string | null>());
    const anahtarlar = processSingleton("relay_lastKey", () => new Map<string, string>());
    h.matches.mockImplementation(async () => h.ids.map(id => ({
      printerConfigId: id, productId: id, filename: "Parça-0",
    })));
    h.products.mockImplementation(async () => h.ids.map(id => ({
      id, name: id, imageUrl: "data:image/png;base64," + "a".repeat(16_384) + id,
    })));
    for (let i = 0; i < 100; i++) {
      h.ids = ["deneme-" + i];
      invalidatePrinterConfigs();
      invalidatePrintFileMatches();
      await vi.advanceTimersByTimeAsync(10_000);
    }
    expect(sahip("deneme-99")).toBe(true);
    expect(sahip("deneme-0")).toBe(false);
    expect(gorseller.size).toBe(1);
    expect(anahtarlar.size).toBe(1);
    h.ids = [];
    invalidatePrinterConfigs();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sahip("deneme-99")).toBe(false);
    expect(gorseller.size).toBe(0);
    expect(anahtarlar.size).toBe(0);

    // Eski ağ okuması beklerken uykuya girip başka bir baskıyla geri dön.
    h.ids = ["uyanma"];
    h.filename = null;
    invalidatePrinterConfigs();
    let tamamla!: (st: unknown) => void;
    h.olcum.mockImplementationOnce(() => new Promise(r => { tamamla = r; }));
    const sayi = h.ornek.mock.calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tamamla).toBeTypeOf("function");
    vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.ornek.mock.calls.length).toBe(sayi + 1);
    const son = h.snapshot.mock.calls.length;
    tamamla({ online: true, filename: "eski.gcode", warnings: [], gcodeState: "RUNNING" });
    await vi.advanceTimersByTimeAsync(500);
    expect(h.ornek.mock.calls.length).toBe(sayi + 1);
    expect(h.snapshot.mock.calls.length).toBe(son);
  } finally {
    vi.unstubAllGlobals();
    vi.clearAllTimers();
    vi.useRealTimers();
  }
});
