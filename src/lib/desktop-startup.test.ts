import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadWindow, showWhenReady, warmStartup, windowLauncher } from "../../electron/desktop-startup";

const url = "http://127.0.0.1:3100";
const fakeWindow = () => Object.assign(new EventEmitter(), {
  show: vi.fn(), isVisible: () => false, isDestroyed: () => false,
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Masaüstü açılışı", () => {
  it("eşzamanlı açılışlar tek pencereyi, sonraki pencere aynı sunucuyu kullanır", async () => {
    const start = vi.fn(async () => url);
    const open = vi.fn();
    const launch = windowLauncher(start, open);
    await Promise.all(Array.from({ length: 25 }, () => launch()));
    expect(open).toHaveBeenCalledTimes(1);
    await launch();
    expect(start).toHaveBeenCalledTimes(1);
    expect(open.mock.calls).toEqual([[url], [url]]);
  });

  it("başarısız sunucu yeniden denenir, pencere hatası ikinci sunucu açmaz", async () => {
    const start = vi.fn().mockRejectedValueOnce(Error("port")).mockResolvedValue(url);
    const open = vi.fn().mockRejectedValueOnce(Error("sayfa")).mockResolvedValue(undefined);
    const launch = windowLauncher(start, open);
    await expect(launch()).rejects.toThrow("port");
    await expect(launch()).rejects.toThrow("sayfa");
    await launch();
    expect(start).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it.each(["ready-to-show", "close", "closed", "show", "hide", "minimize"])("%s sonrası gecikmiş gösterim kalmaz", event => {
    vi.useFakeTimers();
    const win = fakeWindow();
    showWhenReady(win);
    win.emit(event);
    win.emit("ready-to-show");
    vi.advanceTimersByTime(16_000);
    expect(win.show).toHaveBeenCalledTimes(event === "ready-to-show" ? 1 : 0);
    expect(win.eventNames()).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("hazır sinyali hiç gelmezse pencereyi 15. saniyede bir kez gösterir", () => {
    vi.useFakeTimers();
    const win = fakeWindow();
    showWhenReady(win);
    vi.advanceTimersByTime(14_999);
    expect(win.show).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    win.emit("ready-to-show");
    expect(win.show).toHaveBeenCalledTimes(1);
    expect(win.eventNames()).toHaveLength(0);
  });

  it("yükleme bitince zamanlayıcıyı bırakır, kilitlenen yükleme 30 saniyede kesilir", async () => {
    vi.useFakeTimers();
    const win = { loadURL: vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error("hata"))
      .mockReturnValueOnce(new Promise(() => {})) };
    await loadWindow(win, url);
    expect(vi.getTimerCount()).toBe(0);
    await expect(loadWindow(win, url)).rejects.toThrow("hata");
    expect(vi.getTimerCount()).toBe(0);
    const hung = expect(loadWindow(win, url)).rejects.toThrow("30sn");
    await vi.advanceTimersByTimeAsync(30_000);
    await hung;
  });

  it("ilk panel ve zil isteği gövde istemez, bağlantı hatası açılışı bozmaz", async () => {
    const cancel = vi.fn();
    const fetch = vi.fn().mockResolvedValueOnce({ body: { cancel } }).mockRejectedValueOnce(Error("offline"));
    vi.stubGlobal("fetch", fetch);
    await warmStartup(url);
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([url + "/api/dashboard", url + "/api/notifications"]);
    for (const [, init] of fetch.mock.calls) {
      expect(init.headers["x-mlhub-isitma"]).toBe("1");
      expect(init.signal).toBeInstanceOf(AbortSignal);
    }
  });
});
