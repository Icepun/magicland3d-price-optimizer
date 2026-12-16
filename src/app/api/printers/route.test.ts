import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET, type PanelPrinter } from "./route";
import { emptyMoonrakerExtras, parseStatus } from "@/core/printers/moonraker";
import { bumpMoonrakerStatus, resetPrinterStatusCache } from "@/core/printers/status-cache";
import { aktarimBasladi, aktarimlariSifirla } from "@/core/printers/transfer-state";

const h = vi.hoisted(() => ({
  configs: vi.fn(), matches: vi.fn(), models: vi.fn(), products: vi.fn(),
  status: vi.fn(), extras: vi.fn(), meta: vi.fn(), bambu: vi.fn(), slots: vi.fn(), ws: vi.fn(), wsAt: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {}, remotePrisma: {} }));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("@/lib/server-perf-log", () => ({ asamaOlcer: () => ({ damga() {}, bitir() {} }) }));
vi.mock("@/core/printers/moonraker-ws", () => ({ wsBaslat: vi.fn(), wsDurumAl: h.ws, wsSonDurumMs: h.wsAt }));
vi.mock("@/core/printers/moonraker", async importOriginal => ({
  ...await importOriginal<typeof import("@/core/printers/moonraker")>(),
  fetchMoonrakerStatus: h.status, fetchMoonrakerExtras: h.extras, fetchMoonrakerMeta: h.meta,
}));
vi.mock("@/core/printers/bambu", async importOriginal => ({
  ...await importOriginal<typeof import("@/core/printers/bambu")>(),
  getBambuStatus: h.bambu, getBambuAmsSlots: h.slots,
}));
vi.mock("@/core/printers/status-cache", async importOriginal => ({
  ...await importOriginal<typeof import("@/core/printers/status-cache")>(),
  getEnabledPrinterConfigs: h.configs, getPrintFileMatches: h.matches,
  getModelFilesForPreview: h.models, getMatchedProducts: h.products,
}));

const device = (id: string, bambu = false) => ({
  id, name: id, host: id + ".invalid", port: 7125, type: bambu ? "bambu" : "moonraker",
  brand: bambu ? "bambu" : "snapmaker", model: bambu ? "A1" : "U1", enabled: true,
  accessCode: bambu ? "SECRET" : null, serial: bambu ? "SER" : null,
});
const fast = device("hizli");
const slow = device("yavas");
const bambu = device("bambu", true);
const status = (state = "standby") => parseStatus({ print_stats: { state, filename: state === "standby" ? "" : "E30.gcode", print_duration: 23 } });
const wait = <T,>(ms: number, value: T) => new Promise<T>(resolve => setTimeout(() => resolve(value), ms));
type Panel = { printers: PanelPrinter[]; refreshing?: boolean };
function load(fresh = false) {
  let result: Panel | undefined;
  const start = Date.now();
  let elapsed: number | undefined;
  const promise = GET(new NextRequest("http://localhost/api/printers" + (fresh ? "?fresh=1" : "")))
    .then(r => r.json()).then((data: Panel) => {
      elapsed = Date.now() - start;
      result = data;
      return data;
    });
  return { promise, result: () => result, elapsed: () => elapsed };
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T08:00:00Z"));
  vi.resetAllMocks();
  resetPrinterStatusCache();
  h.configs.mockResolvedValue([fast]);
  h.matches.mockResolvedValue([]);
  h.models.mockResolvedValue({ dosyaya: new Map(), urune: new Map() });
  h.products.mockResolvedValue(new Map());
  h.status.mockImplementation(async () => status());
  h.extras.mockImplementation(async () => emptyMoonrakerExtras());
  h.meta.mockResolvedValue(null);
  h.bambu.mockResolvedValue({ online: true, gcodeState: "IDLE", warnings: [], raporYasiMs: 0 });
  h.slots.mockResolvedValue([]);
});
afterEach(() => {
  vi.unstubAllGlobals();
  aktarimlariSifirla();
  resetPrinterStatusCache();
  vi.useRealTimers();
});

describe("yazıcı kartlarının yanıt süresi", () => {
  it("uyku sonrasında U1 ve Bambu kartlarını altı saniye dolmadan yeniden ölçer", async () => {
    h.configs.mockResolvedValue([fast, bambu]);
    h.status.mockResolvedValueOnce(status("printing"));
    expect((await load().promise).printers[0].status).toBe("printing");
    vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
    expect((await load().promise).printers[0].status).not.toBe("printing");
    expect([h.status.mock.calls.length, h.bambu.mock.calls.length]).toEqual([2, 2]);
  });

  it("peş peşe açılan paneller devam eden U1 ve Bambu okumalarını paylaşır", async () => {
    h.configs.mockResolvedValue([slow, bambu]);
    h.status.mockImplementation(() => wait(5500, status()));
    h.bambu.mockImplementation(() => wait(5500, { online: true, gcodeState: "IDLE", warnings: [], raporYasiMs: 0 }));
    const istekler = [];
    for (let i = 0; i < 20; i++) {
      istekler.push(load(true));
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(3700);
    expect(istekler.every(x => (x.elapsed() ?? Infinity) <= 800)).toBe(true);
    expect([h.status.mock.calls.length, h.bambu.mock.calls.length]).toEqual([1, 1]);
    expect((await load().promise).printers.map(p => p.connection)).toEqual(["ok", "ok"]);
    h.status.mockResolvedValue(status());
    h.bambu.mockResolvedValue({ online: true, gcodeState: "IDLE", warnings: [], raporYasiMs: 0 });
    await load(true).promise;
    expect([h.status.mock.calls.length, h.bambu.mock.calls.length]).toEqual([2, 2]);
  });

  it("ilk açılışta 5,5 saniyelik yazıcı hızlı kartı bekletmez, geç yanıt sonraki turda görünür", async () => {
    h.configs.mockResolvedValue([slow, fast]);
    h.status.mockImplementation((host: string) => wait(host === slow.host ? 5500 : 40, status()));
    const ilk = load();
    await vi.advanceTimersByTimeAsync(5500);
    expect(ilk.elapsed()).toBeLessThanOrEqual(800);
    expect(ilk.result()?.printers.map(p => p.connection)).toEqual(["pending", "ok"]);
    const sonraki = await load().promise;
    expect(sonraki.printers.map(p => p.connection)).toEqual(["ok", "ok"]);
    expect(h.status).toHaveBeenCalledTimes(2);
  });

  it("hızlı yanıtlar süre sınırını beklemez, açılışta tek yapılandırma okur", async () => {
    h.status.mockImplementation(() => wait(40, status()));
    const p = load(true);
    await vi.advanceTimersByTimeAsync(800);
    expect(p.elapsed()).toBe(40);
    expect(h.configs).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("hazır ve boşta cihazlar için ürün sorgusu açmaz, aktif kartlarda bir kez paylaşır", async () => {
    h.configs.mockResolvedValue([fast, slow]);
    await load().promise;
    expect(h.products).not.toHaveBeenCalled();
    expect(h.matches).not.toHaveBeenCalled();
    expect(h.models).not.toHaveBeenCalled();
    h.status.mockImplementation(async () => status("printing"));
    await load(true).promise;
    expect(h.products).toHaveBeenCalledTimes(1);
    expect(h.matches).toHaveBeenCalledTimes(1);
    expect(h.models).toHaveBeenCalledTimes(1);
  });

  it("durum vermeyen Bambu cihazını hazır göstermez", async () => {
    h.configs.mockResolvedValue([bambu]);
    h.bambu.mockResolvedValue({ online: true, gcodeState: null, warnings: [] });
    expect((await load().promise).printers[0]).toMatchObject({ online: false, connection: "pending" });
    expect(h.slots).not.toHaveBeenCalled();
  });

  it("Bambu önbellek isabeti ölçümün yaşını sıfırlamaz", async () => {
    h.configs.mockResolvedValue([bambu]);
    h.bambu.mockResolvedValue({ online: true, gcodeState: "IDLE", warnings: [], raporYasiMs: 5000 });
    expect((await load().promise).printers[0].raporYasiSn).toBe(5);
    await vi.advanceTimersByTimeAsync(3000);
    expect((await load().promise).printers[0].raporYasiSn).toBe(8);
    expect(h.bambu).toHaveBeenCalledTimes(1);
  });

  it("eski WebSocket iletisi komut sonrası yeni HTTP sonucunu geri alamaz", async () => {
    const at = Date.now() - 1000;
    h.wsAt.mockReturnValue(at);
    h.ws.mockImplementation((_host, _port, sonra) => at > sonra
      ? { print_stats: { state: "printing", filename: "E30.gcode" } } : null);
    expect((await load().promise).printers[0]).toMatchObject({ status: "printing", raporYasiSn: 1 });
    await vi.advanceTimersByTimeAsync(6500);
    expect((await load().promise).printers[0].raporYasiSn).toBe(7);
    expect(h.status).not.toHaveBeenCalled();
    bumpMoonrakerStatus(fast.host, fast.port);
    h.status.mockResolvedValue(status("paused"));
    expect((await load().promise).printers[0].status).toBe("paused");
    expect((await load().promise).printers[0].status).toBe("paused");
    expect(h.status).toHaveBeenCalledTimes(1);
  });

  it("tek kaçan yoklama son bilinen değeri yeni bir ölçüm gibi göstermez", async () => {
    h.status.mockResolvedValueOnce(status("printing")).mockResolvedValue({ online: false });
    await load().promise;
    await vi.advanceTimersByTimeAsync(7000);
    expect((await load().promise).printers[0]).toMatchObject({ connection: "pending", raporYasiSn: 7 });
    await vi.advanceTimersByTimeAsync(7000);
    expect((await load().promise).printers[0].connection).toBe("offline");
  });

  it("cihaz, ürün ve yan bilgilerin bekleme süreleri toplanmaz", async () => {
    h.status.mockImplementation(() => wait(500, status("printing")));
    h.matches.mockImplementation(() => wait(600, []));
    h.extras.mockImplementation(() => wait(200, emptyMoonrakerExtras()));
    h.meta.mockImplementation(() => wait(4000, null));
    const p = load();
    await vi.advanceTimersByTimeAsync(800);
    expect(p.result()?.printers[0]).toMatchObject({ online: true, status: "printing", currentFilename: "E30.gcode" });
    expect(p.result()?.refreshing).toBe(true);
    expect(h.meta).toHaveBeenCalledTimes(1);
  });

  it("yavaş AMS ve başlık bilgileri çevrimiçi durumu saklamaz", async () => {
    h.configs.mockResolvedValue([bambu, fast]);
    h.slots.mockImplementation(() => wait(4500, []));
    h.extras.mockImplementation(() => wait(4500, emptyMoonrakerExtras()));
    const p = load();
    await vi.advanceTimersByTimeAsync(800);
    expect(p.result()?.printers.map(p => p.connection)).toEqual(["ok", "ok"]);
    expect(JSON.stringify(p.result())).not.toContain("SECRET");
    await vi.advanceTimersByTimeAsync(3700);
    expect((await load().promise).refreshing).toBeFalsy();
    expect(h.slots).toHaveBeenCalledTimes(1);
    expect(h.extras).toHaveBeenCalledTimes(1);
  });

  it("tek kartın kesin bağlantı hatası ve eksik kurulum bekleyen karttan ayrılır", async () => {
    h.configs.mockResolvedValue([fast, { ...bambu, serial: null }, slow]);
    h.status.mockRejectedValueOnce(new Error("offline"));
    h.status.mockImplementationOnce(() => wait(2000, status()));
    const p = load();
    await vi.advanceTimersByTimeAsync(800);
    expect(p.result()?.printers.map(p => p.connection)).toEqual(["offline", "unconfigured", "pending"]);
    expect(h.bambu).not.toHaveBeenCalled();
  });

  it("aktarım sırasında ilk açılış U1'e ek sorgu bindirmez", async () => {
    aktarimBasladi(fast.host);
    expect((await load().promise).printers[0].connection).toBe("pending");
    expect(h.status).not.toHaveBeenCalled();
    expect(h.extras).not.toHaveBeenCalled();
  });

  it("yazıcı yanıtı, komuttan önce başlamışsa yeni kartı geri alamaz", async () => {
    h.status.mockImplementationOnce(() => wait(600, status("printing"))).mockResolvedValueOnce(status("paused"));
    const once = load();
    await vi.advanceTimersByTimeAsync(100);
    bumpMoonrakerStatus(fast.host, fast.port);
    const sonra = load();
    await vi.advanceTimersByTimeAsync(600);
    expect(sonra.result()?.printers[0].status).toBe("paused");
    expect(once.result()?.printers[0].connection).toBe("pending");
    expect((await load().promise).printers[0].status).toBe("paused");
    expect(h.status).toHaveBeenCalledTimes(2);
  });
});
