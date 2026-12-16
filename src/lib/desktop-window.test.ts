import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appOrigin, errorPage, handleAppIpc, protectWindow, trustedSender } from "../../electron/window-policy";

const base = "http://127.0.0.1:3102";
const product = "https://shop.example.com/products/kirmizi-e30";
function setup() {
  const mainFrame = { url: base + "/products" };
  const session = { setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn() };
  const wc = Object.assign(new EventEmitter(), {
    session, mainFrame, isDestroyed: vi.fn(() => false), getURL: () => mainFrame.url,
    setWindowOpenHandler: vi.fn(),
  });
  const external = vi.fn(), log = vi.fn();
  const fetchSettings = vi.fn(async () => Response.json({ shopDomain: "Shop.Example.com" }));
  vi.stubGlobal("fetch", fetchSettings);
  protectWindow(wc, base, external, log);
  const open = wc.setWindowOpenHandler.mock.calls[0][0];
  return { wc, mainFrame, session, external, log, fetchSettings, open };
}

afterEach(() => vi.unstubAllGlobals());

describe("Masaüstü pencere sınırı", () => {
  it("geliştirme ve paketli adresi yerel sunucuyla sınırlar", () => {
    expect(appOrigin(base)).toBe(base);
    expect(appOrigin("http://localhost:3000/x")).toBe("http://localhost:3000");
    expect(appOrigin("http://[::1]:3000")).toBe("http://[::1]:3000");
    for (const url of ["file:///test", "https://localhost.example.org", "http://info@localhost:80", "data:,test"]) {
      expect(() => appOrigin(url)).toThrow();
    }
  });

  it.each(["will-frame-navigate", "will-redirect"])("%s yalnız aynı kaynakta kalır", name => {
    const { wc } = setup();
    const preventDefault = vi.fn();
    wc.emit(name, { url: base + "/printers?a=1#view", preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
    for (const url of [base + "0/x", "http://localhost:3102", "https://127.0.0.1:3102", "blob:" + base + "/id",
      "file:///test", "data:text/plain,test", "http://x@127.0.0.1:3102", "invalid"]) {
      preventDefault.mockClear();
      wc.emit(name, { url, preventDefault });
      expect(preventDefault).toHaveBeenCalledOnce();
    }
  });

  it("yalnız ayardaki mağazanın ürününü açar, Electron penceresi oluşturmaz", async () => {
    const { open, external, fetchSettings } = setup();
    expect(open({ url: product })).toEqual({ action: "deny" });
    await vi.waitFor(() => expect(external).toHaveBeenCalledWith(product));
    expect(fetchSettings).toHaveBeenCalledWith(base + "/api/shopify/settings", expect.objectContaining({ redirect: "error" }));
    open({ url: "https://shop.example.com.invalid/products/test" });
    open({ url: "https://other.myshopify.com/products/test" });
    await new Promise(resolve => setImmediate(resolve));
    expect(external).toHaveBeenCalledOnce();
  });

  it("geçersiz protokol, port, yol, form, kullanıcı bilgisi ve sorguyu ayar okumadan reddeder", () => {
    const { open, external, fetchSettings } = setup();
    for (const url of ["file:///dir", "data:,abc", "mailto:s@example.com", "http://shop.example.com/products/x",
      "https://shop.example.com:3000/products/x", "https://user@shop.example.com/products/x", base,
      product + "?redirect=test", product + "#info", product + "/child", product + "%2Fextra",
      "https://shop.example.com/admin", "https://127.0.0.1/products/x", product + "%zz", "invalid"]) {
      expect(open({ url })).toEqual({ action: "deny" });
    }
    open({ url: product, postBody: {} });
    expect(fetchSettings).not.toHaveBeenCalled();
    expect(external).not.toHaveBeenCalled();
  });

  it("ayar okunurken pencere kapanırsa veya ayar isteği hata verirse tarayıcı açılmaz", async () => {
    const { wc, open, external, fetchSettings, log } = setup();
    open({ url: product });
    wc.isDestroyed.mockReturnValue(true);
    await new Promise(resolve => setImmediate(resolve));
    wc.isDestroyed.mockReturnValue(false);
    fetchSettings.mockRejectedValueOnce(new Error("özel hata metni"));
    open({ url: product });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith("Mağaza bağlantısı açılamadı."));
    expect(external).not.toHaveBeenCalled();
  });

  it("izin kontrolü ve isteminde yalnız ana çerçevenin gerekli izinlerini verir", () => {
    const { wc, session } = setup();
    const check = session.setPermissionCheckHandler.mock.calls[0][0];
    const request = session.setPermissionRequestHandler.mock.calls[0][0];
    const detail = { isMainFrame: true, requestingUrl: base + "/orders" };
    for (const permission of ["notifications", "fullscreen", "clipboard-sanitized-write"]) {
      expect(check(wc, permission, base, detail)).toBe(true);
      const callback = vi.fn();
      request(wc, permission, callback, detail);
      expect(callback).toHaveBeenCalledWith(true);
    }
    for (const permission of ["media", "clipboard-read", "openExternal", "geolocation", "usb"]) {
      expect(check(wc, permission, base, detail)).toBe(false);
    }
    expect(check(wc, "notifications", base, { isMainFrame: false })).toBe(false);
    expect(check(wc, "notifications", "https://other.example", detail)).toBe(false);
    expect(check(null, "notifications", base, detail)).toBe(false);
  });

  it("güncelleyici ve uyanış için gönderen pencereyi, çerçeveyi ve güncel adresi doğrular", () => {
    const { wc, mainFrame } = setup();
    const ipc = { handle: vi.fn() }, handler = vi.fn(() => "ready");
    handleAppIpc(ipc, "updater:download", handler);
    const invoke = ipc.handle.mock.calls[0][1];
    const event = { sender: wc, senderFrame: mainFrame };
    expect(invoke(event)).toBe("ready");
    for (const other of [{ ...event, sender: {} }, { ...event, senderFrame: null },
      { ...event, senderFrame: { ...mainFrame } }]) expect(() => invoke(other)).toThrow("Yetkisiz");
    mainFrame.url = errorPage("Sorun", "<b>metin</b>");
    expect(decodeURIComponent(mainFrame.url)).toContain("&lt;b&gt;metin&lt;/b&gt;");
    expect(trustedSender(event)).toBe(false);
    expect(() => invoke(event)).toThrow("Yetkisiz");
    expect(handler).toHaveBeenCalledOnce();
  });
});

it("yalıtılmış ön yükleme kodu sadece Electron köprüsünü kullanır ve dinleyicileri kaldırır", async () => {
  const ipc = Object.assign(new EventEmitter(), { invoke: vi.fn(), send: vi.fn() });
  const exposeInMainWorld = vi.fn();
  const requireStub = vi.fn((name: string) => {
    if (name !== "electron") throw new Error(name);
    return { contextBridge: { exposeInMainWorld }, ipcRenderer: ipc };
  });
  runInNewContext(readFileSync("electron/preload.js", "utf8"), { require: requireStub, process: { platform: "win32" } });
  const [name, api] = exposeInMainWorld.mock.calls[0];
  expect(name).toBe("trendyolPriceOptimizer");
  expect(Object.keys(api).sort()).toEqual(["pencere", "platform", "updater", "uygulama"]);
  await api.pencere.gorunurMu();
  await api.updater.getStatus();
  await api.updater.checkForUpdates();
  await api.updater.downloadUpdate();
  await api.updater.quitAndInstall();
  expect(ipc.invoke.mock.calls.flat()).toEqual([
    "window:is-visible", "updater:get-status", "updater:check", "updater:download", "updater:quit-and-install",
  ]);
  const status = vi.fn(), wake = vi.fn(), visible = vi.fn();
  const dispose = [api.updater.onStatus(status), api.uygulama.onUyanis(wake), api.pencere.onGorunur(visible)];
  ipc.emit("updater:status", {}, { status: "ready" });
  ipc.emit("app:uyanis", {}, 2, false);
  expect(wake).toHaveBeenCalledWith(false);
  expect(ipc.send).not.toHaveBeenCalled();
  ipc.emit("app:uyanis", {}, 2, true);
  ipc.emit("window:visible", {}, 1);
  expect(status).toHaveBeenCalledWith({ status: "ready" });
  expect(ipc.send).toHaveBeenCalledWith("app:uyanis-tamam", 2);
  expect(wake).toHaveBeenLastCalledWith(true);
  expect(wake).toHaveBeenCalledTimes(2);
  expect(visible).toHaveBeenCalledWith(true);
  dispose.forEach(stop => stop());
  expect(ipc.eventNames()).toHaveLength(0);
});
