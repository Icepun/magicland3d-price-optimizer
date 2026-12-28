/**
 * Bambu'da boşalt / makara yükle, ışık, sıcaklık, uyarı kapatma — sahte MQTT ile.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

interface Istemci { handlers: Record<string, ((...a: unknown[]) => void)[]>; published: string[] }
const h = vi.hoisted(() => ({ clients: [] as unknown[] }));
vi.mock("mqtt", () => ({ default: { connect: () => {
  const c: Istemci & Record<string, unknown> = {
    handlers: {}, published: [],
    on(ev: string, fn: (...a: unknown[]) => void) { (c.handlers[ev] ??= []).push(fn); return c; },
    subscribe() {}, end() {},
    publish(_t: string, p: string, _o: unknown, cb?: () => void) { c.published.push(p); cb?.(); },
  };
  h.clients.push(c);
  return c;
} } }));

import { bambuHataTemizle, bambuIsik, bambuIsikDurumu, bambuKayit, bambuKayitDurumu, bambuMakaraDegistir, bambuSicaklik, dropBambuConns, getBambuStatus } from "./bambu";
import { amsDurumunuCoz, makaraIsisi, makaraKomutu } from "./bambu-makara";

const Y = ["10.0.0.21", "12345678", "SER9"] as const;
const c = () => h.clients.at(-1) as Istemci;
const rapor = (print: object) => c().handlers.message.forEach((f) => f("t", Buffer.from(JSON.stringify({ print }))));
const komutlar = () => c().published.map((p) => JSON.parse(p)).filter((p) => !p.pushing);
const tray = (id: number, tip = "PLA") => ({ id: String(id), tray_type: tip, tray_color: "FF0000FF", nozzle_temp_min: "190", nozzle_temp_max: "230" });
const ams = (now: string, id = "0") => ({ tray_now: now, ams: [{ id, tray: [tray(0), tray(1), { id: "2" }] }] });
const hizli = { yoklamaMs: 100, baslamaMs: 5_000 };

async function baglan(print: object) {
  const s = getBambuStatus(...Y);
  c().handlers.connect.forEach((f) => f());
  rapor({ gcode_state: "IDLE", nozzle_temper: 30, nozzle_target_temper: 0, ...print });
  await vi.advanceTimersByTimeAsync(300);
  return s;
}

beforeEach(() => { vi.useFakeTimers(); h.clients.length = 0; dropBambuConns(Y[0], Y[2]); });
afterEach(() => { dropBambuConns(Y[0], Y[2]); vi.useRealTimers(); });

describe("komut ve durum", () => {
  it("normal AMS'te hedef makara sırası, 16+ birimde birim numarası; boşaltma 255", () => {
    expect(makaraKomutu({ amsId: 1, yuva: 2 }, "dis", 220).print).toMatchObject({ ams_id: 1, slot_id: 2, target: 6, curr_temp: -1 });
    expect(makaraKomutu({ amsId: 16, yuva: 3 }, "dis", 220).print).toMatchObject({ ams_id: 16, slot_id: 3, target: 16 });
    expect(makaraKomutu(null, { amsId: 16, yuva: 1 }, 210).print).toMatchObject({ ams_id: 16, slot_id: 255, target: 255, curr_temp: 210, tar_temp: 210 });
    expect(makaraKomutu(null, "dis", 210).print).toMatchObject({ ams_id: 255 });
  });
  it("adım yalnız filament değişirken okunur", () => {
    expect(amsDurumunuCoz(0x0102)).toEqual({ degisiyor: true, adim: "isiniyor" });
    expect(amsDurumunuCoz(0x0104)).toEqual({ degisiyor: true, adim: "cekiliyor" });
    expect(amsDurumunuCoz(0x0300)).toEqual({ degisiyor: false, adim: null });
    expect(amsDurumunuCoz(undefined)).toEqual({ degisiyor: false, adim: null });
    expect(makaraIsisi({ nozzle_temp_min: "220", nozzle_temp_max: "260" })).toBe(240);
    expect(makaraIsisi(null)).toBe(220);
  });
});

describe("boşalt / yükle", () => {
  it("boşaltma: tek komut, adımlar canlı, tray_now 255 olunca biter", async () => {
    await baglan({ ams: ams("1") });
    const adimlar: string[] = [];
    const is = bambuMakaraDegistir(...Y, null, (o) => { if (adimlar.at(-1) !== o.adim) adimlar.push(o.adim); }, hizli);
    await vi.advanceTimersByTimeAsync(150);
    for (const s of [0x0102, 0x0103, 0x0104]) { rapor({ ams_status: s }); await vi.advanceTimersByTimeAsync(150); }
    rapor({ ams_status: 0, ams: ams("255") });
    await vi.advanceTimersByTimeAsync(150);
    await is;
    expect(adimlar).toEqual(["bekliyor", "isiniyor", "kesiliyor", "cekiliyor"]);
    expect(komutlar()).toHaveLength(1);
    expect(komutlar()[0].print).toMatchObject({ command: "ams_change_filament", target: 255, ams_id: 0 });
  });

  it("yükleme hedef makara kafaya gelince biter", async () => {
    await baglan({ ams: ams("255") });
    const is = bambuMakaraDegistir(...Y, 1, () => {}, hizli);
    await vi.advanceTimersByTimeAsync(150);
    rapor({ ams_status: 0x0105 });
    await vi.advanceTimersByTimeAsync(150);
    rapor({ ams_status: 0x0300, ams: ams("1") });
    await vi.advanceTimersByTimeAsync(150);
    await expect(is).resolves.toBeUndefined();
  });

  it.each([
    ["basarken", { gcode_state: "RUNNING", ams: ams("1") }, null, /Baskı sürerken/],
    ["kafa boşken", { ams: ams("255") }, null, /Kafada filament yok/],
    ["boş yuva", { ams: ams("255") }, 2, /makara yok/],
    ["zaten kafada", { ams: ams("1") }, 1, /zaten kafada/],
  ])("%s komut gönderilmez", async (_ad, print, hedef, hata) => {
    await baglan(print);
    await expect(bambuMakaraDegistir(...Y, hedef, () => {}, hizli)).rejects.toThrow(hata);
    expect(komutlar()).toEqual([]);
  });

  it("yazıcı başlatmazsa ya da hata verirse başarı sayılmaz", async () => {
    await baglan({ ams: ams("1") });
    const is = expect(bambuMakaraDegistir(...Y, null, () => {}, hizli)).rejects.toThrow(/başlatmadı/);
    await vi.advanceTimersByTimeAsync(6_000);
    await is;
    const hata = expect(bambuMakaraDegistir(...Y, null, () => {}, hizli)).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(150);
    rapor({ ams_status: 0x0104, print_error: 0x07008011 });
    await vi.advanceTimersByTimeAsync(150);
    await hata;
  });
});

describe("ışık, sıcaklık, uyarı", () => {
  it("ışık yalnız yazıcı bildiriyorsa var; komut rapordan doğrulanır", async () => {
    expect(bambuIsikDurumu({})).toBeNull();
    await baglan({ lights_report: [{ node: "chamber_light", mode: "off" }] });
    const is = bambuIsik(...Y, true);
    await vi.advanceTimersByTimeAsync(100);
    expect(komutlar()[0].system).toMatchObject({ command: "ledctrl", led_node: "chamber_light", led_mode: "on" });
    rapor({ lights_report: [{ node: "chamber_light", mode: "on" }] });
    await vi.advanceTimersByTimeAsync(400);
    await expect(is).resolves.toBe(true);
  });
  it("baskı kaydı kapanır; ayar içinde olmayan kamera raporu durumu silmez", async () => {
    expect(bambuKayitDurumu({ ipcam: {} })).toBeNull();
    await baglan({ gcode_state: "RUNNING", ipcam: { ipcam_record: "enable", timelapse: "disable" } });
    const is = bambuKayit(...Y, false);
    await vi.advanceTimersByTimeAsync(100);
    expect(komutlar()).toEqual([{ camera: { sequence_id: "0", command: "ipcam_record_set", control: "disable" } }]);
    rapor({ ipcam: { ipcam_record: "disable" } });
    await vi.advanceTimersByTimeAsync(400);
    await expect(is).resolves.toBe(false);
    rapor({ ipcam: { timelapse: "enable" } });
    const s = getBambuStatus(...Y);
    await vi.advanceTimersByTimeAsync(300);
    expect((await s).kamerakaydi).toBe(false);
  });
  it("yazıcı kayıt ayarını uygulamazsa ya da bildirmiyorsa başarı sayılmaz", async () => {
    await baglan({ ipcam: { ipcam_record: "enable" } });
    const is = expect(bambuKayit(...Y, false)).rejects.toThrow(/değiştirmedi/);
    await vi.advanceTimersByTimeAsync(7_000);
    await is;
    dropBambuConns(Y[0], Y[2]);
    await baglan({});
    const once = komutlar().length;
    await expect(bambuKayit(...Y, false)).rejects.toThrow(/yönetilemiyor/);
    expect(komutlar()).toHaveLength(once);
  });
  it("sıcaklık boştayken gider, basarken reddedilir", async () => {
    await baglan({});
    const is = bambuSicaklik(...Y, { tabla: 60, nozul: 150 });
    await vi.advanceTimersByTimeAsync(100);
    expect(komutlar()[0].print).toMatchObject({ command: "gcode_line", param: "M140 S60\nM104 S150\n" });
    rapor({ bed_target_temper: 60, nozzle_target_temper: 150 });
    await vi.advanceTimersByTimeAsync(400);
    await is;
    rapor({ gcode_state: "RUNNING" });
    await expect(bambuSicaklik(...Y, { tabla: 60 })).rejects.toThrow(/Baskı sürerken/);
    await bambuHataTemizle(...Y);
    expect(komutlar().at(-1)!.print.command).toBe("clean_print_error");
  });
});
