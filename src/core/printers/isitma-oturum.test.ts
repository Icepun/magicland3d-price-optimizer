import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isitmaTelafisiSifirla, isitmaTelafisiniIzle } from "./isitma-telafisi-izleyici";

const h = vi.hoisted(() => ({
  durum: vi.fn(), kuyruk: vi.fn(), akis: vi.fn(), gonder: vi.fn(), atislar: vi.fn(),
}));
vi.mock("./moonraker-ws", () => ({ wsDurumAl: h.durum }));
vi.mock("./moonraker", () => ({
  moonrakerGcodeAkisi: h.akis, moonrakerGcodeKuyrugu: h.kuyruk,
  moonrakerOnIsit: h.gonder, moonrakerPortu: () => 7125,
}));
vi.mock("./isitma-telafisi", () => ({
  onIsitmaKullaniyorMu: (v: string) => v === "var",
  IsitmaPlanlayici: class {
    bitir() { return { degisimler: [{}] }; }
  },
  isitmaAtislari: h.atislar,
}));

function rapor(konum: number, baslangic = 100, sure = 50) {
  h.durum.mockReturnValue({
    printStatsEventtime: baslangic + sure,
    print_stats: { filename: "E30.gcode", state: "printing", total_duration: sure },
    virtual_sdcard: { file_position: konum },
    exclude_object: { excluded_objects: ["SOL", "SAG"] },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.stubEnv("MLHUB_ISITMA_TELAFISI", "1");
  h.kuyruk.mockResolvedValue("var");
  h.akis.mockResolvedValue(1_000);
  h.gonder.mockResolvedValue(undefined);
  h.atislar.mockReturnValue([{ atisPos: 100, onIsitmaPos: 200, m109Pos: 300, kafa: 2, sicaklik: 210 }]);
  isitmaTelafisiniIzle("u1.invalid", 7125);
});
afterEach(() => {
  isitmaTelafisiSifirla();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("dosyada ön ısıtma satırına gelinmişse bekleme öncesi komutu tekrar göndermez", async () => {
  rapor(200);
  await vi.advanceTimersByTimeAsync(3000);
  expect(h.atislar).toHaveBeenCalledOnce();
  expect(h.gonder).not.toHaveBeenCalled();
});

it("aynı işte telafi penceresine girince yalnız bir istek yapar", async () => {
  rapor(10);
  await vi.advanceTimersByTimeAsync(2000);
  expect(h.gonder).not.toHaveBeenCalled();
  rapor(110, 100, 52);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(h.akis).toHaveBeenCalledOnce();
  expect(h.gonder).toHaveBeenCalledOnce();
});

it.each(["yeni baskı", "uyku"])("%s sırasında geciken aynı adlı eski planı kullanmaz", async durum => {
  let tamam!: (bayt: number) => void;
  h.akis.mockImplementationOnce(() => new Promise<number>(r => { tamam = r; }));
  h.kuyruk.mockResolvedValueOnce("var").mockResolvedValue("yok");
  rapor(110);
  await vi.advanceTimersByTimeAsync(1000);
  if (durum === "uyku") vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
  else rapor(115, 200);
  await vi.advanceTimersByTimeAsync(1000);
  tamam(8000);
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.kuyruk).toHaveBeenCalledTimes(2);
  expect(h.atislar).not.toHaveBeenCalled();
  expect(h.gonder).not.toHaveBeenCalled();
});
