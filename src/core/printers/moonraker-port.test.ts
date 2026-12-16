/**
 * Moonraker BAĞLANTI PORTU — kayıtlı port yanlışsa kendi kendini onarır.
 *
 * CANLI ÖLÇÜM (12 Ağu): Neptune 4 Pro/Plus veritabanında port 7125 kayıtlı ama ikisi de yalnız
 * port 80'de yanıt veriyor. Eskiden yalnız durum sorgusu adayları tarıyordu; uygulama yeni
 * açıldığında ilk iş durum sorgusu değilse (ışık, yetenek, dosya listesi, hız…) istek doğrudan
 * kayıtlı porta gidip boşa düşüyordu.
 *
 * Beklenen davranış:
 *   • çalışan port bulunur ve kullanılır,
 *   • bulunduktan sonra HER istek tek çağrı eder (her istekte iki port denenmez),
 *   • yazıcı hiç yanıt vermiyorsa kısa süre tekrar taranmaz,
 *   • kayıtlı port üst üste düşerse unutulur ve yeniden keşfedilir.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  fetchMoonrakerStatus, moonrakerFiles, resolveMoonrakerPort, clearMoonrakerPort,
  clearMoonrakerCaps, moonrakerPortu, testMoonraker,
} from "./moonraker";

const HOST = "192.168.9.9";
/** Yazıcının GERÇEKTEN dinlediği portlar (testte değiştirilir). */
let openPorts: number[] = [80];
let calls: { port: number; path: string }[] = [];

function jsonRes(body: unknown): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function statusPayload(): unknown {
  return {
    result: {
      status: {
        print_stats: { state: "standby", filename: null, print_duration: 0, info: {} },
        virtual_sdcard: { progress: 0 },
        extruder: { temperature: 25, target: 0 },
        heater_bed: { temperature: 24, target: 0 },
      },
    },
  };
}

beforeEach(() => {
  openPorts = [80];
  calls = [];
  clearMoonrakerPort();
  clearMoonrakerCaps();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const u = new URL(String(url));
    // URL, http'nin varsayılan portunu (80) boş bırakır — "80" yazılmış olsa bile.
    const port = Number(u.port || 80);
    calls.push({ port, path: u.pathname + u.search });
    // Kapalı port: bağlantı kurulamaz (gerçekte istek asılı kalıp zaman aşımına düşüyor).
    if (!openPorts.includes(port)) throw new Error("connect ECONNREFUSED");
    if (u.pathname === "/printer/info") return jsonRes({ result: { state: "ready", hostname: "test" } });
    if (u.pathname === "/printer/objects/query") return jsonRes(statusPayload());
    if (u.pathname === "/server/files/list") return jsonRes({ result: [] });
    return jsonRes({ result: {} });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Electron ve Node yanıtları", () => {
  // Electron 45 / Node 24 üzerinde Response erişimcileri özel alanlara sahip.
  // Düz nesne kullanan testler yanlış alıcıyla yapılan okumayı yakalamaz.
  class PrinterResponse {
    #response: Response;
    constructor(payload: unknown, status = 200) {
      this.#response = new Response(JSON.stringify(payload), { status });
    }
    get ok() { return this.#response.ok; }
    get status() { return this.#response.status; }
    json() { return this.#response.json(); }
  }

  it("bağlantı denemesinde HTTP hatasını ve ardından hazır yanıtını doğru okur", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(new PrinterResponse({}, 503))
      .mockResolvedValueOnce(new PrinterResponse({ result: { hostname: "u1", state: "ready" } })));
    expect(await testMoonraker(HOST, 8088)).toEqual({ ok: false, error: "HTTP 503" });
    expect(await testMoonraker(HOST, 8088)).toMatchObject({ ok: true, state: "ready", port: 8088 });
  });

  it("durum gövdesini okur ve zamanlayıcıyı kapatır", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () => new PrinterResponse(statusPayload())));
    expect((await fetchMoonrakerStatus(HOST, 8088)).online).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("aynı adreste birden fazla port", () => {
  it("40 ms'de yanıt veren kayıtlı porta 4 saniyelik alternatif eklemez", async () => {
    vi.useFakeTimers();
    const once = Date.now();
    vi.stubGlobal("fetch", vi.fn((url: string) => new Promise(resolve => {
      const port = Number(new URL(url).port || 80);
      setTimeout(() => resolve(jsonRes(statusPayload())), port === 7125 ? 40 : 4000);
    })));
    const sure = fetchMoonrakerStatus(HOST, 7125).then(() => Date.now() - once);
    await vi.advanceTimersByTimeAsync(4000);
    expect(await sure).toBe(40);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("aynı IP'deki 8088 ve 7125 önbelleklerini ayırır", async () => {
    openPorts = [7125, 8088];
    await fetchMoonrakerStatus(HOST, 7125);
    expect(moonrakerPortu(HOST, 8088)).toBe(8088);
    expect(await resolveMoonrakerPort(HOST, 8088)).toBe(8088);
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(7125);
  });

  it("özel port kapalıysa aynı adresteki farklı yazıcıya geçmez", async () => {
    openPorts = [7125, 80];
    expect((await fetchMoonrakerStatus(HOST, 8088)).online).toBe(false);
    expect(await resolveMoonrakerPort(HOST, 8088)).toBe(8088);
    expect((await testMoonraker(HOST, 8088)).ok).toBe(false);
    expect(calls.every(c => c.port === 8088)).toBe(true);
  });

  it("bağlantı testi etkin yazıcının öğrendiği portu değiştirmez", async () => {
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(80);
    openPorts = [7125];
    expect(await testMoonraker(HOST, 7125)).toMatchObject({ ok: true, port: 7125 });
    expect(moonrakerPortu(HOST, 7125)).toBe(80);
  });

  it("ayar silinirken biten eski keşif geri yazamaz", async () => {
    const once = resolveMoonrakerPort(HOST, 7125);
    clearMoonrakerPort(HOST);
    await once;
    expect(moonrakerPortu(HOST, 7125)).toBe(7125);
  });

  it("genel HTTP yanıtını yazıcı saymaz", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => jsonRes(
      new URL(url).port === "7125" ? { home: true } : { result: { state: "ready", hostname: "test" } }
    )));
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(80);
    expect(await testMoonraker(HOST, 7125)).toMatchObject({ ok: true, port: 80 });
  });
});

describe("kayıtlı port yanıt vermiyorsa çalışan port bulunur", () => {
  it("durum sorgusu 80'e düşer ve orada okur", async () => {
    const st = await fetchMoonrakerStatus(HOST, 7125);
    expect(st.online).toBe(true);
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(80);
  });

  it("durum sorgusu OLMADAN da (ilk iş dosya listesiyse) doğru porta gider", async () => {
    await expect(moonrakerFiles(HOST, 7125)).resolves.toEqual([]);
    const listCalls = calls.filter((c) => c.path.startsWith("/server/files/list"));
    expect(listCalls).toHaveLength(1);
    expect(listCalls[0].port).toBe(80);
  });

  it("port bulunduktan sonra her istek TEK çağrı eder (her istekte iki port denenmez)", async () => {
    await moonrakerFiles(HOST, 7125); // keşif burada olur
    calls = [];
    await moonrakerFiles(HOST, 7125);
    await moonrakerFiles(HOST, 7125);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.port === 80)).toBe(true);
  });

  it("durum sorgusunun bulduğu portu diğer uçlar da kullanır (ek keşif yok)", async () => {
    await fetchMoonrakerStatus(HOST, 7125);
    calls = [];
    await moonrakerFiles(HOST, 7125);
    expect(calls).toEqual([{ port: 80, path: "/server/files/list?root=gcodes" }]);
  });
});

describe("yazıcı hiç yanıt vermiyorsa", () => {
  it("her istekte yeniden taranmaz", async () => {
    openPorts = [];
    await expect(moonrakerFiles(HOST, 7125)).rejects.toThrow();
    const first = calls.length;
    expect(first).toBeGreaterThan(1); // ilk seferde adaylar taranır
    calls = [];
    await expect(moonrakerFiles(HOST, 7125)).rejects.toThrow();
    expect(calls).toHaveLength(1); // tarama yasağı: yalnız kayıtlı port denenir
  });

  it("çevrimdışı durum sorgusu adayları bir kez tarar, sonra tek denemeye düşer", async () => {
    openPorts = [];
    const a = await fetchMoonrakerStatus(HOST, 7125);
    expect(a.online).toBe(false);
    calls = [];
    const b = await fetchMoonrakerStatus(HOST, 7125);
    expect(b.online).toBe(false);
    expect(calls).toHaveLength(1);
  });
});

describe("yazıcının portu gerçekten değişirse uygulama kendini onarır", () => {
  it("kayıtlı port üst üste düşerse unutulur ve yeni port bulunur", async () => {
    await moonrakerFiles(HOST, 7125);
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(80);

    openPorts = [7125]; // yazıcı artık 7125'te
    for (let i = 0; i < 3; i++) {
      await expect(moonrakerFiles(HOST, 7125)).rejects.toThrow();
    }
    await expect(moonrakerFiles(HOST, 7125)).resolves.toEqual([]);
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(7125);
  });

  it("adres değişikliğinde keşfedilen port unutulur", async () => {
    await moonrakerFiles(HOST, 7125);
    clearMoonrakerPort(HOST);
    openPorts = [7125];
    await expect(moonrakerFiles(HOST, 7125)).resolves.toEqual([]);
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(7125);
  });
});

/**
 * KEŞİF DÜŞTÜĞÜNDE NEREYE DÜŞÜLÜR — sahadaki "sürekli yazıcıya ulaşılamıyor" hatasının kökü.
 *
 * Eskiden keşif başarısız olunca KAYITLI porta dönülüyordu. Kayıtlı port sahada yanlıştı:
 * ölçüm (13 Ağu) — port 80 → 30/30 başarı; port 7125 → Elegoo'larda 0/10 (bağlantı reddedildi),
 * Snapmaker'da 6/10 ve 3 saniyeye kadar gecikme. Sonuç: keşfin düştüğü her 30 saniyelik
 * pencerede TÜM istekler garanti başarısız oluyordu; kullanıcı "güncellenince düzeliyor, sonra
 * yine gidiyor" diye bildirdi (açılışta keşif tutuyor, ilk kesintide bozuk porta dönülüyor).
 */
describe("keşif düşerse SON ÇALIŞAN porta düşülür", () => {
  it("kısa kesintiden sonra kayıtlı (bozuk) porta DÖNMEZ", async () => {
    // 1) Normal keşif: 80 bulunur ve öğrenilir.
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(80);

    // 2) Yazıcı kısa süre tamamen sessiz — keşif de düşer.
    openPorts = [];
    clearMoonrakerPort(HOST);
    // (clearMoonrakerPort son-çalışanı da siler; gerçek senaryoda port ardışık hatayla
    // unutulur ama son-çalışan KALIR. Onu taklit et: önce öğren, sonra yalnız aktif önbelleği
    // düşür.)
    openPorts = [80];
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(80);

    // 3) Şimdi yazıcı sessiz ve keşif düşecek — ama son çalışan 80 hatırlanmalı.
    openPorts = [];
    const oncekiCagri = calls.length;
    // Ardışık hatalarla aktif önbellek düşene kadar istek at.
    for (let i = 0; i < 4; i++) {
      await fetchMoonrakerStatus(HOST, 7125).catch(() => null);
    }
    openPorts = [];
    const port = await resolveMoonrakerPort(HOST, 7125);

    expect(calls.length).toBeGreaterThan(oncekiCagri);
    // ⚠️ ASIL İDDİA: 7125'e (kayıtlı, bozuk) DEĞİL, 80'e (son çalışan) düşülür.
    expect(port).toBe(80);
  });

  it("adres gerçekten değişince son-çalışan tahmini de unutulur", async () => {
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(80);
    // Kullanıcı yazıcının adresini/portunu değiştirdi → eski tahmin geçersiz.
    clearMoonrakerPort(HOST);
    openPorts = [7125];
    expect(await resolveMoonrakerPort(HOST, 7125)).toBe(7125);
  });

  it("port bir kez öğrenildikten sonra her istek TEK çağrı eder", async () => {
    await resolveMoonrakerPort(HOST, 7125);
    calls = [];
    await fetchMoonrakerStatus(HOST, 7125);
    // Keşif tekrar etmemeli: yalnız durum sorgusu (ve varsa onun ek okumaları) gitmeli.
    expect(calls.every((c) => c.port === 80)).toBe(true);
    expect(calls.some((c) => c.port === 7125)).toBe(false);
  });
});

describe("kopan aktarım yeniden denenir mi", () => {
  it("ağ kopması ve zaman aşımı yeniden denenir; kalıcı hatalar denenmez", async () => {
    const { aktarimYenidenDenenebilir } = await import("./moonraker");
    expect(aktarimYenidenDenenebilir(new Error("Yazıcıyla bağlantı aktarım sırasında koptu. Yazıcının…"))).toBe(true);
    expect(aktarimYenidenDenenebilir(new Error("Yükleme zaman aşımı — ağ yavaş ya da yazıcı yanıt vermiyor"))).toBe(true);
    expect(aktarimYenidenDenenebilir(new Error("Yükleme başarısız (HTTP 502) bad gateway"))).toBe(true);
    expect(aktarimYenidenDenenebilir(new Error("Yazıcıda yer yok — eski baskı dosyalarını silip tekrar dene."))).toBe(false);
    expect(aktarimYenidenDenenebilir(new Error("Dosya aktarımda bozuldu (bütünlük doğrulaması) — tekrar dene."))).toBe(false);
    expect(aktarimYenidenDenenebilir(new Error("Yükleme başarısız (HTTP 400) x"))).toBe(false);
  });
});
