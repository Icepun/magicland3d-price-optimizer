/**
 * YAZICIDAN SİLME — "sil diyorum her şeyi silmiyor, tekrar tekrar sil demem gerekiyor" (28 Ara 2026).
 * Sahte FTPS: gerçek ağa/yazıcıya bağlanılmaz.
 */
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const f = vi.hoisted(() => ({ tls: vi.fn(), net: vi.fn() }));
vi.mock("node:tls", () => ({ connect: f.tls, createSecureContext: () => ({}) }));
vi.mock("node:net", () => ({ connect: f.net }));
import { bambuDeleteFiles, bambuDeleteIpcam, bambuKartBoyutu, bambuStorageSummary, ftpAdiCoz } from "./bambu";
import { moonrakerDeleteFiles, clearMoonrakerPort } from "./moonraker";

/** Karttaki dosyalar: yol (bayt bayt, latin1 metin). */
let kart: Set<string>;
let oturum: number;
/** Bu kadar silmeden sonra bağlantı kopar (bir kez). */
let kopar: number | null;
const utf8 = (s: string) => Buffer.from(s, "utf8").toString("latin1");

class Soket extends EventEmitter {
  constructor(private veri = false) { super(); }
  setTimeout() {}
  getSession() { return Buffer.alloc(1); }
  destroy() {}
  write(ham: string | Buffer) {
    if (this.veri) return true;
    const satir = Buffer.from(ham as string).toString("latin1").replace(/\r\n$/, "");
    const [cmd] = satir.split(" ");
    const arg = satir.slice(cmd.length + 1);
    queueMicrotask(() => {
      if (cmd === "DELE") {
        if (kopar != null && kopar-- === 0) { kopar = null; this.emit("close"); return; }
        this.cevap(kart.delete(arg) ? "250 ok" : "550 yok");
      } else if (cmd === "LIST") {
        const dir = arg.replace(/^\//, "");
        this.cevap("150 geliyor");
        const satirlar = dir
          ? [...kart].filter((y) => y.startsWith(dir + "/")).map((y) => `-rw-r--r--    1 0        0            1000 Sep 22 14:05 ${y.slice(dir.length + 1)}`)
          : ["drwxr-xr-x    2 0        0            4096 Sep 22 14:05 cache", ...[...kart].filter((y) => !y.includes("/")).map((y) => `-rw-r--r--    1 0        0            1000 Sep 22 14:05 ${y}`)];
        setTimeout(() => { sonVeri.emit("data", Buffer.from(satirlar.join("\r\n") + "\r\n", "latin1")); sonVeri.emit("close"); this.cevap("226 bitti"); }, 0);
      } else if (cmd !== "QUIT") this.cevap(({ USER: "331 x", PASS: "230 x", TYPE: "200 x", PASV: "227 (0,0,0,0,4,12)" } as Record<string, string>)[cmd] ?? "502 yok");
    });
    return true;
  }
  cevap(s: string) { this.emit("data", Buffer.from(s + "\r\n")); }
}
let sonVeri: Soket;

beforeEach(() => {
  kart = new Set(); oturum = 0; kopar = null;
  f.net.mockImplementation(() => { const s = new Soket(true); queueMicrotask(() => s.emit("connect")); return s; });
  f.tls.mockImplementation(({ socket }: { socket?: unknown }) => {
    const s = new Soket(!!socket);
    if (socket) sonVeri = s; else oturum++;
    queueMicrotask(() => { s.emit("secureConnect"); if (!socket) s.cevap("220 hos geldin"); });
    return s;
  });
});

describe("Bambu", () => {
  it("yüzlerce dosya TEK istekte silinir; ilerleme sayılır", async () => {
    const adlar = Array.from({ length: 696 }, (_, i) => `model ${i}.gcode`);
    adlar.forEach((a, i) => kart.add(i % 3 ? "cache/" + a : a)); // bir kısmı kökte
    const ilerle = vi.fn();
    expect(await bambuDeleteFiles("h", "k", adlar, ilerle)).toEqual({ silinen: 696, kalan: [] });
    expect(kart.size).toBe(0);
    expect(ilerle).toHaveBeenLastCalledWith(696, 696);
    expect(oturum).toBe(1);
  });

  it("Türkçe/Çince ad doğru okunur ve o adla silinir", async () => {
    const adlar = ["tek part bıçaksız_plate_1.gcode", "AMS版本 颜色.gcode", "duz.gcode"];
    adlar.forEach((a) => kart.add("cache/" + utf8(a)));
    const liste = (await bambuStorageSummary("h", "k")).files.map((d) => d.name).sort();
    expect(liste).toEqual([...adlar].sort());
    expect((await bambuDeleteFiles("h", "k", liste)).silinen).toBe(3);
    expect(kart.size).toBe(0);
  });

  it("adı UTF-8 olmayan dosya ve eski pencereden gelen bozuk ad da silinir", async () => {
    kart.add("cache/" + "kap\xe7a.gcode"); // tek baytlık ç
    kart.add("cache/" + utf8("bıçak.gcode"));
    expect(ftpAdiCoz("kap\xe7a.gcode")).toBe("kapça.gcode");
    expect(await bambuDeleteFiles("h", "k", ["kapça.gcode", utf8("bıçak.gcode")])).toEqual({ silinen: 2, kalan: [] });
  });

  it("bağlantı ortada koparsa yeniden bağlanıp kalanları siler; olmayan dosya 'kalan' olur", async () => {
    for (let i = 0; i < 20; i++) kart.add(`cache/a${i}`);
    kopar = 7;
    const r = await bambuDeleteFiles("h", "k", [...Array.from({ length: 20 }, (_, i) => `a${i}`), "yok", "../x"]);
    expect(r).toEqual({ silinen: 20, kalan: ["../x", "yok"] });
    expect(oturum).toBe(2);
  });

  it("kamera kaydı yalnız ipcam'dan silinir; yazıcıya ulaşılamazsa hata verir", async () => {
    kart.add("ipcam/v.mp4").add("v.mp4");
    expect((await bambuDeleteIpcam("h", "k", ["v.mp4"])).silinen).toBe(1);
    expect([...kart]).toEqual(["v.mp4"]);
    f.tls.mockImplementation(() => { const s = new Soket(); queueMicrotask(() => s.emit("error", new Error("kapalı"))); return s; });
    await expect(bambuDeleteFiles("h", "k", ["v.mp4"])).rejects.toThrow();
  });

  it("kart boyutu yazıcı bildiriyorsa okunur, bildirmiyorsa uydurulmaz", () => {
    expect(bambuKartBoyutu({ device: { cam: { tl_external_total_kb: "31248384", tl_external_free_kb: 20_000_000 } } }))
      .toEqual({ toplam: 31248384 * 1024, bos: 20_000_000 * 1024 });
    expect(bambuKartBoyutu({ device: { cam: { tl_external_total_kb: 0 } } })).toBeNull();
    expect(bambuKartBoyutu({ sdcard: true })).toBeNull();
    expect(bambuKartBoyutu({ device: { cam: { tl_external_total_kb: 100, tl_external_free_kb: 900 } } })).toEqual({ toplam: 102400, bos: null });
  });
});

describe("Snapmaker / Moonraker", () => {
  it("200'den çok dosya, ortasında '..' geçen ad ve zaten silinmiş dosya", async () => {
    clearMoonrakerPort();
    const silinen: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      const ad = decodeURIComponent(String(url).split("/gcodes/")[1] ?? "");
      silinen.push(ad);
      const status = ad === "yok.gcode" ? 404 : ad === "kilitli.gcode" ? 500 : 200;
      return { ok: status === 200, status, json: async () => ({}), text: async () => "" } as unknown as Response;
    }));
    const adlar = [...Array.from({ length: 250 }, (_, i) => `m${i}.gcode`), "a..gcode", "yok.gcode", "kilitli.gcode", "../gizli"];
    const r = await moonrakerDeleteFiles("10.0.0.61", 7125, adlar);
    expect(r).toEqual({ silinen: 252, kalan: ["kilitli.gcode", "../gizli"] });
    expect(silinen).not.toContain("../gizli");
    vi.unstubAllGlobals();
  });
});
