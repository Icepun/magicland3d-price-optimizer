import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { installPowerRecovery } from "../../electron/desktop-power";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function ortam(url = "libsql://test.invalid") {
  vi.useFakeTimers();
  const powerMonitor = new EventEmitter(), ipcMain = new EventEmitter();
  const webContents = { send: vi.fn(), reload: vi.fn() };
  const state = { __MLHUB_DB_PAUSED__: false, __MLHUB_POWER_GEN__: 0 };
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const options = {
    powerMonitor, ipcMain, state, databaseUrl: () => url, log: vi.fn(),
    trustedSender: vi.fn(() => true), isClosing: vi.fn(() => false),
    getWindow: () => ({ webContents, isDestroyed: () => false }),
  };
  installPowerRecovery(options);
  installPowerRecovery(options);
  const ready = () => webContents.send.mock.calls.filter(([, , ok]) => ok);
  return { ...options, webContents, ready, fetch };
}

it("ağ dönene kadar bekler, yalnız geçerli pencerenin güncel onayını kabul eder", async () => {
  const h = ortam();
  h.fetch.mockRejectedValueOnce(Error("offline")).mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response("auth", { status: 401 }));
  h.powerMonitor.emit("resume");
  await vi.advanceTimersByTimeAsync(6500);
  expect(h.ready()).toHaveLength(0);
  expect(h.state.__MLHUB_DB_PAUSED__).toBe(true);
  expect(h.webContents.reload).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2500);
  expect(h.fetch).toHaveBeenCalledWith("https://test.invalid", expect.objectContaining({ cache: "no-store" }));
  expect(h.ready()).toEqual([["app:uyanis", 1, true]]);
  expect(h.state.__MLHUB_DB_PAUSED__).toBe(false);
  const key = "app:uyanis-tamam";
  h.ipcMain.emit(key, { sender: h.webContents }, 0);
  h.ipcMain.emit(key, { sender: {} }, 1);
  h.trustedSender.mockReturnValueOnce(false);
  h.ipcMain.emit(key, { sender: h.webContents }, 1);
  expect(h.ipcMain.listenerCount(key)).toBe(1);
  h.ipcMain.emit(key, { sender: h.webContents }, 1);
  expect(h.ipcMain.listenerCount(key)).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("20 uyanışta tek zamanlayıcı tutar, yerel modda ağ aramaz ve geç onayda sayfayı silmez", async () => {
  const h = ortam("file:yerel.db");
  for (let i = 0; i < 20; i++) h.powerMonitor.emit("resume");
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(8000);
  expect(h.fetch).not.toHaveBeenCalled();
  expect(h.ready()).toEqual([["app:uyanis", 20, true]]);
  expect(h.webContents.reload).not.toHaveBeenCalled();
  expect(h.ipcMain.eventNames()).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("kısa uyanıştan kalan ağ yanıtı veya kapanış sırasındaki yanıt işleri başlatamaz", async () => {
  const h = ortam();
  let resolve!: (response: Response) => void;
  h.fetch.mockImplementation(() => new Promise(r => { resolve = r; }));
  h.powerMonitor.emit("resume");
  await vi.advanceTimersByTimeAsync(3000);
  h.powerMonitor.emit("suspend");
  expect(h.fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  resolve(new Response());
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.state.__MLHUB_DB_PAUSED__).toBe(true);
  h.powerMonitor.emit("resume");
  await vi.advanceTimersByTimeAsync(3000);
  h.isClosing.mockReturnValue(true);
  resolve(new Response());
  await vi.advanceTimersByTimeAsync(5000);
  expect(h.state.__MLHUB_DB_PAUSED__).toBe(true);
  expect(h.ready()).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("uzun kesintide zaman aşımından sonra seyrek dener, tekrar uyuyunca durur", async () => {
  const h = ortam();
  h.fetch.mockImplementationOnce((_, opts) => new Promise((_, reject) => {
    opts?.signal?.addEventListener("abort", () => reject(Error("timeout")));
  })).mockRejectedValue(Error("offline"));
  h.powerMonitor.emit("resume");
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(h.fetch.mock.calls.length).toBeLessThan(20);
  expect(h.fetch.mock.calls.length).toBeGreaterThan(15);
  h.powerMonitor.emit("suspend");
  expect(vi.getTimerCount()).toBe(0);
  expect(h.ready()).toHaveLength(0);
});
