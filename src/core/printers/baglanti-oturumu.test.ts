import { EventEmitter } from "node:events";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PATCH } from "@/app/api/printers/config/[id]/route";
import { dropBambuConns, getBambuStatus } from "./bambu";
import { wsHepsiniKapat } from "./moonraker-ws";
import {
  getBambuStatusCached, getEnabledPrinterConfigs, getMoonrakerStatusCached, invalidatePrinterConfigs,
  panelRaporYasiSn, resetPrinterStatusCache,
} from "./status-cache";

const h = vi.hoisted(() => ({
  liste: vi.fn(), tek: vi.fn(), kaydet: vi.fn(), port: 7125, durum: vi.fn(),
  ws: [] as Array<EventEmitter & { close: ReturnType<typeof vi.fn> }>,
  mqtt: [] as Array<EventEmitter & { end: ReturnType<typeof vi.fn>; publish: ReturnType<typeof vi.fn> }>,
}));
vi.mock("@/lib/prisma", () => {
  const db = { printerConfig: { findMany: h.liste, findUnique: h.tek, update: h.kaydet } };
  return { prisma: db, remotePrisma: db };
});
vi.mock("@/lib/cache-busting", () => ({ bustModelCaches: vi.fn() }));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("@/lib/model-file-cleanup", () => ({ yaziciModelDosyalariniSil: vi.fn() }));
vi.mock("./moonraker", () => ({
  moonrakerPortu: (_host: string, port: number) => port === 7125 ? h.port : port,
  fetchMoonrakerStatus: h.durum, clearMoonrakerCaps: vi.fn(), clearMoonrakerPort: vi.fn(),
}));
vi.mock("ws", () => ({
  default: class extends EventEmitter {
    close = vi.fn();
    send() {}
    constructor() { super(); h.ws.push(this); }
  },
}));
vi.mock("mqtt", () => ({
  default: { connect: () => {
    const client = Object.assign(new EventEmitter(), { end: vi.fn(), subscribe: vi.fn(), publish: vi.fn() });
    h.mqtt.push(client);
    return client;
  } },
}));

const u1 = { id: "u", host: "u.invalid", type: "moonraker", port: 7125, enabled: true, serial: null };
const a1 = { id: "a", host: "a.invalid", type: "bambu", port: 8883, enabled: true, serial: "S", accessCode: "test" };
const oku = (port = u1.port) => getMoonrakerStatusCached(u1.host, port);
const listeYenile = async () => {
  await vi.advanceTimersByTimeAsync(61_000);
  await getEnabledPrinterConfigs();
  await vi.advanceTimersByTimeAsync(0);
};
async function baglan() {
  const cevap = getBambuStatusCached(a1.host, a1.accessCode, a1.serial);
  h.mqtt[0].emit("connect");
  h.mqtt[0].emit("message", "t", Buffer.from(JSON.stringify({ print: { gcode_state: "IDLE" } })));
  await vi.advanceTimersByTimeAsync(200);
  expect((await cevap).online).toBe(true);
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T08:00:00Z"));
  vi.resetAllMocks();
  resetPrinterStatusCache();
  h.ws.length = h.mqtt.length = 0;
  h.port = 7125;
  h.liste.mockResolvedValue([u1, a1]);
  h.durum.mockResolvedValue({ online: true, state: "standby" });
});
afterEach(() => {
  wsHepsiniKapat();
  dropBambuConns(a1.host, a1.serial);
  vi.useRealTimers();
});

it("Bambu tekrar durum bildirdiğinde çevrimdışı önbelleğinin süresini beklemez", async () => {
  await baglan();
  const okuA1 = () => getBambuStatusCached(a1.host, a1.accessCode, a1.serial);
  const c = h.mqtt[0];
  c.emit("close");
  await vi.advanceTimersByTimeAsync(30_000);
  expect((await okuA1()).online).toBe(false);
  c.emit("connect");
  c.emit("message", "t", Buffer.from('{"print":{"gcode_state":"RUNNING"}}'));
  expect(await okuA1()).toMatchObject({ online: true, gcodeState: "RUNNING" });
  expect(h.mqtt).toHaveLength(1);
});

it("Bambu yalnız sıcaklık bildirirse tam durum ister ve geldiği anda kartı yeniler", async () => {
  await baglan();
  const c = h.mqtt[0];
  c.emit("close");
  c.emit("connect");
  c.emit("message", "t", Buffer.from('{"print":{"nozzle_temper":25}}'));
  await vi.advanceTimersByTimeAsync(6100);
  const okuA1 = () => getBambuStatusCached(a1.host, a1.accessCode, a1.serial);
  expect((await okuA1()).gcodeState).toBeNull();
  expect(c.publish).toHaveBeenCalledTimes(3);
  c.emit("message", "t", Buffer.from('{"print":{"gcode_state":"IDLE"}}'));
  expect((await okuA1()).gcodeState).toBe("IDLE");
  expect(h.mqtt).toHaveLength(1);
});

it("U1 çalışan porta geçince eski portun yeniden bağlanma denemeleri durur", async () => {
  await oku();
  await vi.waitFor(() => expect(h.ws).toHaveLength(1));
  h.ws[0].emit("close");
  h.port = 80;
  await oku();
  await vi.waitFor(() => expect(h.ws).toHaveLength(2));
  await vi.advanceTimersByTimeAsync(61_000);
  await vi.dynamicImportSettled();
  expect(h.ws).toHaveLength(2);
});

it("aynı adresteki diğer ayar hâlâ aynı portu kullanıyorsa paylaşılan soketi korur", async () => {
  h.port = 80;
  await oku();
  await oku(80);
  await vi.waitFor(() => expect(h.ws).toHaveLength(1));
  h.port = 7125;
  await oku();
  await vi.waitFor(() => expect(h.ws).toHaveLength(2));
  expect(h.ws[0].close).not.toHaveBeenCalled();
});

it("başka bilgisayarda kapatılan bağlantıları bırakır, geçici okuma hatasında bırakmaz", async () => {
  await getEnabledPrinterConfigs();
  await oku();
  await vi.waitFor(() => expect(h.ws).toHaveLength(1));
  await baglan();
  h.liste.mockRejectedValueOnce(new Error("kesinti"));
  await listeYenile();
  expect(h.ws[0].close).not.toHaveBeenCalled();
  expect(h.mqtt[0].end).not.toHaveBeenCalled();
  h.liste.mockResolvedValue([]);
  await listeYenile();
  expect(h.ws[0].close).toHaveBeenCalledTimes(1);
  expect(h.mqtt[0].end).toHaveBeenCalledTimes(1);
  expect(panelRaporYasiSn(a1)).toBeNull();
  expect(panelRaporYasiSn(u1)).toBeNull();
});

it("geç kalan önceki ayar sorgusu yeni etkin listeyi kapatmaz", async () => {
  let tamamla!: (v: unknown[]) => void;
  h.liste.mockImplementationOnce(() => new Promise(r => { tamamla = r; }));
  const onceki = getEnabledPrinterConfigs();
  invalidatePrinterConfigs();
  await getEnabledPrinterConfigs();
  await baglan();
  tamamla([]);
  expect(await onceki).toMatchObject([u1, a1]);
  expect(h.mqtt[0].end).not.toHaveBeenCalled();
});

it("uzak erişim kodu yenilenince eski durum ve bağlantı kullanılmaz", async () => {
  await getEnabledPrinterConfigs();
  await baglan();
  h.liste.mockResolvedValue([u1, { ...a1, accessCode: "yeni" }]);
  await listeYenile();
  expect(h.mqtt[0].end).toHaveBeenCalledTimes(1);
  expect(panelRaporYasiSn(a1)).toBeNull();
  const p = getBambuStatusCached(a1.host, "yeni", a1.serial);
  expect(h.mqtt).toHaveLength(2);
  h.mqtt[1].emit("connect");
  h.mqtt[1].emit("message", "t", Buffer.from(JSON.stringify({ print: { gcode_state: "IDLE" } })));
  await vi.advanceTimersByTimeAsync(200);
  expect((await p).online).toBe(true);
  await listeYenile();
  expect(h.mqtt[1].end).not.toHaveBeenCalled();
});

it("isim değişikliği MQTT oturumunu kesmez, kod değişikliği eski ölçümü de bırakır", async () => {
  await baglan();
  h.tek.mockResolvedValue(a1);
  h.kaydet.mockImplementation(async ({ data }) => ({ ...a1, ...data }));
  const kaydet = async (data: object) => {
    const req = new NextRequest("http://localhost/api/printers/config/a", { method: "PATCH", body: JSON.stringify(data) });
    expect((await PATCH(req, { params: Promise.resolve({ id: "a" }) })).status).toBe(200);
  };
  await kaydet({ name: "Yeni ad" });
  expect(h.mqtt[0].end).not.toHaveBeenCalled();
  expect((await getBambuStatus(a1.host, a1.accessCode, a1.serial)).online).toBe(true);
  await kaydet({ accessCode: "yeni" });
  expect(h.mqtt[0].end).toHaveBeenCalledTimes(1);
  expect(panelRaporYasiSn(a1)).toBeNull();
});
