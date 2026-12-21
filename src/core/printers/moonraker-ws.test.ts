/**
 * KALICI BAĞLANTI — hızlı yol, ama HER ZAMAN geri düşüşlü olmalı.
 *
 * Fluidd aynı WiFi'da sorunsuz çalışırken bizim kartlarımız kopuyordu; fark, bizim her
 * turda yeni TCP bağlantısı açmamızdı (Neptune 4 Plus'ta bağlantı kurmanın %3,3'ü SYN
 * kaybına düşüp sabit +1000 ms ekliyor — ölçüldü, 20 Ağu 2026).
 *
 * Bu modülün TEK kırmızı çizgisi var: bağlantı yoksa, aboneliği tamamlanmadıysa ya da akış
 * kesildiyse ASLA bayat veri döndürmemeli — çağıran HTTP yoluna düşebilmeli.
 */
import { readFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ABONE_NESNELER, wsBaslat, wsDurumAl, wsHepsiniKapat } from "./moonraker-ws";
import { parseStatus } from "./moonraker";

const soketler: EventEmitter[] = [];
vi.mock("ws", () => ({
  default: class extends EventEmitter {
    constructor() { super(); soketler.push(this); }
    send() {}
    close() {}
  },
}));

afterEach(async () => {
  vi.unstubAllGlobals();
  wsHepsiniKapat();
  vi.useRealTimers();
  // Süren `import("ws")` bitmeden sonraki test başlarsa Vitest ona sahte yerine gerçek sınıfı verir.
  await vi.dynamicImportSettled();
  soketler.length = 0;
});

describe("abonelik kapsamı", () => {
  it("HTTP sorgusuyla AYNI nesneleri kapsıyor", () => {
    /**
     * İki yol farklı alan kümesi okursa kart, hangi yolun aktif olduğuna göre farklı
     * davranır — en sinsi hata sınıfı. Alanlar `moonraker.ts` içindeki QUERY ile eşleşmeli.
     */
    for (const n of [
      "print_stats", "virtual_sdcard", "display_status",
      "extruder", "toolhead", "heater_bed", "gcode_move", "exclude_object",
    ]) {
      expect(Object.keys(ABONE_NESNELER)).toContain(n);
    }
  });

  it("çok kafalı yazıcılar için ek ekstruderler var", () => {
    // Snapmaker U1 tool-changer; eksikse aktif kafanın sıcaklığı hiç gelmez.
    expect(Object.keys(ABONE_NESNELER)).toContain("extruder1");
    expect(Object.keys(ABONE_NESNELER)).toContain("extruder3");
  });

  it("ilerleme alanları isim isim isteniyor", () => {
    expect(ABONE_NESNELER.virtual_sdcard).toEqual(["progress", "file_position", "file_size"]);
  });
});

describe("geri düşüş garantileri", () => {
  it("hiç başlatılmamış yazıcı için null", () => {
    expect(wsDurumAl("10.0.0.99", 7125)).toBeNull();
  });

  it("başlatıldı ama abonelik tamamlanmadıysa null", () => {
    // İlk geçerli abonelik yanıtı olmadan eski veri kullanılmaz.
    wsBaslat("10.0.0.99", 7125);
    expect(wsDurumAl("10.0.0.99", 7125)).toBeNull();
  });

  it("ilgisiz mesaj bayat durumu canlandırmaz, yeni abonelik eski iptalleri taşımaz", async () => {
    vi.useFakeTimers();
    const host = "printer.invalid";
    wsBaslat(host, 7125);
    await vi.waitFor(() => expect(soketler).toHaveLength(1));
    const ws = soketler[0];
    ws.emit("open");
    const mesaj = (m: unknown) => ws.emit("message", JSON.stringify(m));
    const print_stats = { state: "printing", filename: "A.gcode", total_duration: 12 };
    mesaj({ result: { eventtime: 22, status: { print_stats, exclude_object: { excluded_objects: ["A"] } } } });
    const ilk = parseStatus(wsDurumAl(host, 7125));
    expect(ilk.excludedObjects).toEqual(["A"]);
    await vi.advanceTimersByTimeAsync(16_000);
    mesaj({ method: "notify_gcode_response", params: ["ok"] });
    mesaj({ method: "notify_status_update", params: [{}, 38] });
    expect(wsDurumAl(host, 7125)).toBeNull();
    mesaj({ method: "notify_status_update", params: [{ print_stats: { total_duration: 28 } }, 38] });
    expect(parseStatus(wsDurumAl(host, 7125)).jobKey).toBe(ilk.jobKey);
    mesaj({ result: { eventtime: 48, status: { print_stats } } });
    const yeni = parseStatus(wsDurumAl(host, 7125));
    expect(yeni.jobKey).not.toBe(ilk.jobKey);
    expect(yeni.excludedObjects).toEqual([]);
    ws.emit("close");
    mesaj({ result: { eventtime: 49, status: { print_stats } } });
    expect(wsDurumAl(host, 7125)).toBeNull();
  });

  it("tekrar başlatmak ikinci bağlantı AÇMAZ", () => {
    // Her durum isteğinde çağrılıyor; her çağrıda yeni soket açsaydı yazıcıyı boğardık.
    wsBaslat("10.0.0.98", 7125);
    wsBaslat("10.0.0.98", 7125);
    wsBaslat("10.0.0.98", 7125);
    expect(wsDurumAl("10.0.0.98", 7125)).toBeNull();
  });
});

describe("sessiz kopmalar", () => {
  const host = "printer.invalid";
  const ilkDurum = JSON.stringify({ result: { status: { print_stats: { state: "printing" } } } });

  async function baslat() {
    vi.useFakeTimers();
    wsBaslat(host, 7125);
    await vi.waitFor(() => expect(soketler).toHaveLength(1));
    return Object.assign(soketler[0], { ping: vi.fn(), terminate: vi.fn() });
  }

  it("72 saatlik U1 akışında 12 sessiz kopma, tek abonelik ve eski soketten geç yanıt", async () => {
    let ws = await baslat();
    ws.emit("open");
    let tur = 0;
    for (let donem = 0; donem < 12; donem++) {
      // Her 6 saatte 359 dakika veri, bir dakika yanıtsız bağlantı.
      for (let i = 0; i < 2154; i++) {
        wsBaslat(host, 7125);
        ws.emit("message", JSON.stringify({ result: { status: {
          print_stats: { state: "printing", filename: "E30.gcode", print_duration: ++tur },
        } } }));
        const stats = wsDurumAl(host, 7125)?.print_stats as { print_duration?: number };
        if (stats?.print_duration !== tur) throw new Error("Eksik rapor " + tur);
        vi.advanceTimersByTime(10_000);
        ws.emit("pong");
      }
      expect(soketler).toHaveLength(donem + 1);
      vi.advanceTimersByTime(60_000);
      expect(ws.terminate).toHaveBeenCalledTimes(1);
      ws.emit("close");
      for (let i = 0; i < 8; i++) wsBaslat(host, 7125);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.dynamicImportSettled();
      expect(soketler).toHaveLength(donem + 2);
      const eski = ws;
      ws = Object.assign(soketler.at(-1)!, { ping: vi.fn(), terminate: vi.fn() });
      ws.emit("open");
      eski.emit("message", ilkDurum);
      expect(wsDurumAl(host, 7125)).toBeNull();
    }
    expect(tur).toBe(25_848);
    wsHepsiniKapat();
    vi.advanceTimersByTime(90_000);
    expect(soketler).toHaveLength(13);
    expect(ws.ping).not.toHaveBeenCalled();
  });

  it("kısa uykuda bile eski abonelik canlı görünmez, tek yeni abonelik kurulur", async () => {
    const eski = await baslat();
    eski.emit("open");
    eski.emit("message", ilkDurum);
    expect(wsDurumAl(host, 7125)).toBeTruthy();
    vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
    expect(wsDurumAl(host, 7125)).toBeNull();
    for (let i = 0; i < 20; i++) wsBaslat(host, 7125);
    await vi.waitFor(() => expect(soketler).toHaveLength(2));
    eski.emit("message", ilkDurum);
    expect(wsDurumAl(host, 7125)).toBeNull();
    soketler[1].emit("open");
    soketler[1].emit("message", ilkDurum);
    expect(wsDurumAl(host, 7125)).toBeTruthy();
  });

  it("iki cevapsız ping sonrası bir kez bağlanır, eski soketten gelen durumu reddeder", async () => {
    const eski = await baslat();
    eski.emit("open");
    eski.emit("message", ilkDurum);
    expect(wsDurumAl(host, 7125)).toBeTruthy();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(eski.ping).toHaveBeenCalledTimes(2);
    expect(eski.terminate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(eski.terminate).toHaveBeenCalledTimes(1);
    eski.emit("close");
    wsBaslat(host, 7125);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(soketler).toHaveLength(2));
    soketler[1].emit("open");
    eski.emit("message", ilkDurum);
    expect(wsDurumAl(host, 7125)).toBeNull();
    soketler[1].emit("message", JSON.stringify({ result: { status: { print_stats: { state: "ready" } } } }));
    eski.emit("error", new Error("geç gelen hata"));
    expect(wsDurumAl(host, 7125)?.print_stats).toEqual({ state: "ready" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(soketler).toHaveLength(2);
  });

  it("pong bağlantıyı korur ama yazıcı durumunun yaşını sıfırlamaz", async () => {
    const ws = await baslat();
    ws.emit("open");
    ws.emit("message", ilkDurum);
    for (let tur = 0; tur < 5; tur++) {
      await vi.advanceTimersByTimeAsync(20_000);
      ws.emit("pong");
      expect(wsDurumAl(host, 7125)).toBeNull();
    }
    expect(ws.ping).toHaveBeenCalledTimes(5);
    expect(ws.terminate).not.toHaveBeenCalled();
    wsHepsiniKapat();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(ws.ping).toHaveBeenCalledTimes(5);
    expect(soketler).toHaveLength(1);
  });

  it.each(["send", "ping"])("%s hatasında kapatır, ayarlar silinince tekrar denemez", async (metot) => {
    const ws = await baslat();
    Object.assign(ws, { [metot]: () => { throw new Error("bağlantı koptu"); } });
    ws.emit("open");
    if (metot === "ping") await vi.advanceTimersByTimeAsync(20_000);
    expect(ws.terminate).toHaveBeenCalledTimes(1);
    wsHepsiniKapat();
    await vi.advanceTimersByTimeAsync(90_000);
    expect(soketler).toHaveLength(1);
  });
});

describe("hızlı yol geri düşüşü koruyor", () => {
  it("status-cache HTTP yolunu KALDIRMAMIŞ", () => {
    const kaynak = readFileSync(join(process.cwd(), "src/core/printers/status-cache.ts"), "utf8");
    // WebSocket null dönerse eski yol aynen çalışmalı.
    expect(kaynak).toContain("wsDurumAl");
    expect(kaynak).toContain("fetchMoonrakerStatus");
    expect(kaynak).toMatch(/if \(canli\) \{/);
  });
});
