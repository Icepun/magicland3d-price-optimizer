import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "./route";
import { tryAcquirePrintLock, releasePrintLock } from "@/core/printers/print-lock";

const m = vi.hoisted(() => ({
  model: vi.fn(), printer: vi.fn(), download: vi.fn(), match: vi.fn(), finish: vi.fn(),
  probe: vi.fn(), start: vi.fn(), upload: vi.fn(), status: vi.fn(), skip: vi.fn(), wait: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {
  productModelFile: { findUnique: m.model, update: async () => ({}) },
  printerConfig: { findUnique: m.printer }, printFileProduct: { upsert: m.match },
} }));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("@/lib/r2", () => ({ getR2Config: async () => ({}), getObjectBytesWithProgress: m.download }));
vi.mock("@/lib/print-transfer", () => ({ baskiAktarimiBaslat: () => m.finish }));
vi.mock("@/core/printers/status-cache", () => ({ bumpBambuStatusOnly: vi.fn(), bumpMoonrakerStatusOnly: vi.fn(), invalidatePrintFileMatches: vi.fn() }));
vi.mock("@/core/printers/bambu", () => ({
  bambuBitisBeklemesiMs: () => 0, getBambuAmsDurumu: async () => ({ amsVar: false }),
  bambuRemoteFileSize: m.probe, bambuStartExisting: m.start, bambuUploadAndPrint: m.upload,
  getBambuStatus: m.status, bambuRaporBekle: m.wait, bambuBaslangictaAtla: m.skip,
}));
vi.mock("@/core/printers/moonraker", () => ({
  moonrakerFileSize: m.probe, moonrakerStartExisting: m.start, moonrakerUploadAndPrint: m.upload,
  moonrakerBaslangictaAtla: m.skip,
}));

const id = "test-print";
const bytes = Buffer.from("test");
const md5 = "098f6bcd4621d373cade4e832627b4f6";
const stem = "test-098f6bcd46";
const start = { matchName: stem, onceki: { gcodeState: "IDLE", printError: 0 } };
const active = { online: true, filename: stem, gcodeState: "RUNNING", printError: 0, raporYasiMs: 0 };

function setup(bambu: boolean) {
  const fileType = bambu ? "3mf" : "gcode";
  m.model.mockResolvedValue({ id, printerConfigId: id, productId: "test", originalName: "test." + fileType, fileType,
    r2Key: "test", sizeBytes: bytes.length, contentMd5: md5, sliced: true,
    colorsJson: '{"colors":[{"index":0}]}', plateJson: '{"filamentCount":1}' });
  m.printer.mockResolvedValue({ id, enabled: true, type: bambu ? "bambu" : "moonraker",
    brand: bambu ? "bambu" : "snapmaker", model: bambu ? "A2L" : "U1", serial: id, accessCode: id, host: "offline", port: 7125 });
  m.probe.mockResolvedValue(bambu ? { size: bytes.length, stem } : bytes.length);
  m.start.mockResolvedValue(bambu ? start : undefined);
  m.upload.mockResolvedValue(bambu ? start : { yaziciBoyutu: null });
}
async function send() {
  const res = await POST(new NextRequest("http://localhost/api/models/test-print/print", {
    method: "POST", body: "{}",
  }), { params: Promise.resolve({ id }) });
  return (await res.text()).trim().split("\n").map(line => JSON.parse(line));
}

beforeEach(() => {
  vi.resetAllMocks();
  m.finish.mockResolvedValue(undefined);
  m.download.mockResolvedValue(bytes);
  m.match.mockResolvedValue({});
  m.status.mockResolvedValue(active);
  m.wait.mockImplementation(async () => Date.now());
});
afterEach(() => { vi.useRealTimers(); releasePrintLock(id); });

describe("Bambu yazıcıdan baskı teyidi", () => {
  beforeEach(() => {
    setup(true);
    vi.useFakeTimers({ toFake: ["Date"] });
    m.wait.mockImplementation(async (_host, _code, _serial, _son, ms) => {
      vi.setSystemTime(Date.now() + ms);
      return Date.now();
    });
  });

  it.each([
    { ...active, filename: "test-000" },
    { ...active, raporYasiMs: 25_000 },
    { ...active, gcodeState: "PREPARE", bedTarget: 0, nozzleTarget: 25 },
  ])("başka, bayat veya takılı işi ürünle eşleştirmez ($filename)", async durum => {
    m.status.mockResolvedValue(durum);
    const events = await send();
    expect(events.at(-1)).toMatchObject({ stage: "error", belirsiz: true });
    expect(m.match).not.toHaveBeenCalled();
    expect(m.skip).not.toHaveBeenCalled();
    expect(m.start).toHaveBeenCalledTimes(1);
    expect(m.finish).toHaveBeenCalledWith(expect.objectContaining({ ok: false, belirsiz: true }));
  });

  it("geç gelen dosya ismiyle aynı işi tanır", async () => {
    m.start.mockResolvedValue({ ...start, onceki: { ...start.onceki, yayinBelirsiz: true } });
    m.status.mockResolvedValueOnce({ ...active, filename: "eski" })
      .mockResolvedValue({ ...active, filename: "/cache/" + stem + ".3mf" });
    expect((await send()).at(-1).stage).toBe("done");
    expect(m.status).toHaveBeenCalledTimes(2);
    expect(m.match).toHaveBeenCalledTimes(1);
    expect(m.start).toHaveBeenCalledTimes(1);
  });
});

describe.each([false, true])("hazır dosya başlatma (Bambu=%s)", bambu => {
  beforeEach(() => setup(bambu));

  it("başlatma yanıtı kaybolunca ikinci yükleme veya komut yollamaz", async () => {
    m.start.mockRejectedValueOnce(new Error("Başlatma yanıtı zaman aşımı"));
    const events = await send();
    expect(m.start).toHaveBeenCalledTimes(1);
    expect(m.download).not.toHaveBeenCalled();
    expect(m.upload).not.toHaveBeenCalled();
    expect(m.match).not.toHaveBeenCalled();
    expect(events.at(-1).stage).toBe("error");
    expect(m.finish).toHaveBeenCalledTimes(1);
    expect(tryAcquirePrintLock(id)).toBe(true);
  });

  it("yalnız dosya sorgusu başarısızsa bir kez normal yükleme yapar", async () => {
    m.probe.mockRejectedValueOnce(new Error("sorgu zaman aşımı"));
    const events = await send();
    expect(m.start).not.toHaveBeenCalled();
    expect(m.download).toHaveBeenCalledTimes(1);
    expect(m.upload).toHaveBeenCalledTimes(1);
    expect(events.at(-1).stage).toBe("done");
  });

  it("boyutu aynı ama içerik imzası farklıysa yazıcıya tek bayt yüklemez", async () => {
    m.probe.mockResolvedValue(null);
    m.download.mockResolvedValue(Buffer.from("fark"));
    const events = await send();
    expect(events.at(-1)).toMatchObject({ stage: "error", message: expect.stringMatching(/içeriği/) });
    expect(m.start).not.toHaveBeenCalled();
    expect(m.upload).not.toHaveBeenCalled();
    expect(m.match).not.toHaveBeenCalled();
    expect(tryAcquirePrintLock(id)).toBe(true);
  });

  it("hazır dosya tek komutla başlar, buluttan veri okunmaz", async () => {
    expect((await send()).at(-1).stage).toBe("done");
    expect(m.start).toHaveBeenCalledTimes(1);
    expect(m.download).not.toHaveBeenCalled();
    expect(m.upload).not.toHaveBeenCalled();
    expect(m.match).toHaveBeenCalledTimes(1);
  });
});
