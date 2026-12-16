import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acikYayinSayisi, kameraAbone } from "@/core/printers/camera-hub";
import { GET } from "./route";

const fake = vi.hoisted(() => ({
  cfg: vi.fn(), probe: vi.fn(), transfer: vi.fn(), stop: vi.fn(),
  source: vi.fn(), frame: vi.fn() as (data: Buffer) => void,
}));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("@/core/printers/config-cache", () => ({ printerCfgCached: fake.cfg }));
vi.mock("@/core/printers/transfer-state", () => ({ aktarimSuruyor: fake.transfer }));
vi.mock("@/core/printers/bambu-camera", () => ({ bambuKameraAkisi: fake.source }));
vi.mock("@/core/printers/snapmaker-camera", () => ({ snapmakerKameraVar: fake.probe, snapmakerKameraAkisi: fake.source }));
vi.mock("@/core/printers/moonraker", () => ({ moonrakerBase: () => "http://127.0.0.1" }));

const cfg = { id: "cam-test", type: "bambu", enabled: true, serial: "test", accessCode: "demo", host: "127.0.0.1", port: 7125 };
let ctrl: AbortController;
const get = (query = "") => GET(new NextRequest("http://localhost/api/printers/cam-test/camera" + query, {
  signal: ctrl.signal,
}), { params: Promise.resolve({ id: cfg.id }) });

beforeEach(() => {
  ctrl = new AbortController();
  fake.cfg.mockResolvedValue(cfg);
  fake.transfer.mockReturnValue(false);
  fake.probe.mockResolvedValue(true);
  fake.source.mockImplementation((_host, _port, onFrame) => {
    fake.frame = onFrame;
    return { durdur: fake.stop };
  });
});

afterEach(() => {
  ctrl.abort();
  vi.clearAllMocks();
  expect(acikYayinSayisi()).toBe(0);
});

describe("Canlı kamera akışı", () => {
  it.each(["bambu", "moonraker"])("%s yavaş okuyucuya yalnız son kareyi ve hemen sınırı iletir", async type => {
    fake.cfg.mockResolvedValue({ ...cfg, type });
    const response = await get();
    const reader = response.body!.getReader();
    const read = async () => Buffer.from((await reader.read()).value!).toString("ascii");
    expect(await read()).toBe("--mlhubkamera\r\n");
    for (let n = 1; n <= 400; n++) fake.frame(Buffer.from("frame-" + n));
    expect(await read()).toBe("Content-Type: image/jpeg\r\nContent-Length: 9\r\n\r\nframe-400\r\n--mlhubkamera\r\n");
    const pending = read();
    await Promise.resolve();
    fake.frame(Buffer.from("new"));
    expect(await pending).toContain("\r\n\r\nnew\r\n");
    await reader.cancel();
    expect(acikYayinSayisi()).toBe(0);
    expect(fake.stop).toHaveBeenCalledOnce();
    ctrl.abort();
    expect(fake.stop).toHaveBeenCalledOnce();
  });

  it("okuyucu iptali telefondaki ortak yayını kesmez", async () => {
    const response = await get();
    const phone = vi.fn();
    const leave = kameraAbone(cfg.id, () => { throw Error("ikinci bağlantı"); }, { onKare: phone, onHata: vi.fn() });
    try {
      await response.body!.cancel();
      expect(fake.stop).not.toHaveBeenCalled();
      fake.frame(Buffer.from("yeni"));
      expect(phone).toHaveBeenCalledOnce();
      expect(fake.source).toHaveBeenCalledOnce();
    } finally {
      leave();
    }
    expect(fake.stop).toHaveBeenCalledOnce();
  });

  it("bağlantı kopunca bekleyen okuma kapanır, geç kare yeni yayın açmaz", async () => {
    const reader = (await get()).body!.getReader();
    await reader.read();
    const waiting = reader.read();
    ctrl.abort();
    fake.frame(Buffer.from("geç"));
    expect((await waiting).done).toBe(true);
    expect(fake.stop).toHaveBeenCalledOnce();
  });

  it("kamera aranırken pencere kapanırsa U1 kaynağı açılmaz", async () => {
    fake.cfg.mockResolvedValue({ ...cfg, type: "moonraker" });
    fake.probe.mockImplementationOnce(async () => { ctrl.abort(); return true; });
    expect((await get()).status).toBe(204);
    expect(fake.source).not.toHaveBeenCalled();
  });

  it.each([true, false])("arama sırasında aktarım başlarsa akış açılmaz (U1=%s)", async u1 => {
    fake.cfg.mockResolvedValue({ ...cfg, type: "moonraker" });
    fake.probe.mockImplementationOnce(async () => { fake.transfer.mockReturnValue(true); return u1; });
    expect((await get()).status).toBe(409);
    expect(fake.source).not.toHaveBeenCalled();
  });

  it("devre dışı yazıcıyı ve aktarım sırasındaki kamera sorgusunu yazıcıya göndermez", async () => {
    fake.cfg.mockResolvedValueOnce({ ...cfg, enabled: false });
    expect((await get()).status).toBe(404);
    fake.cfg.mockResolvedValue({ ...cfg, type: "moonraker" });
    fake.transfer.mockReturnValue(true);
    expect(await (await get("?bilgi=1")).json()).toMatchObject({ var: false, aktarim: true });
    expect((await get()).status).toBe(409);
    expect(fake.probe).not.toHaveBeenCalled();
    expect(fake.source).not.toHaveBeenCalled();
  });
});
