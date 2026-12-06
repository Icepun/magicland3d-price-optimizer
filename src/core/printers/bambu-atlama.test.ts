/**
 * Bambu parça atlama — duraklatılmışken bekletme + "gerçekten atlandı mı" denetimi.
 *
 * NEDEN VARLAR (6 Ara 2026, A2L): baskı duraklatılmışken iptal edilen parça yazıcının `s_obj`
 * listesine girdi, uygulama "iptal edildi" dedi, ama devam edince parça her katmanda basılmaya
 * devam etti. Kanıt yazıcının raporundaki `mc_print_line_number`: satır parçanın bloğunun içindeydi.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AZAMI_DENEME, DEVAM_BEKLEME_MS, YENIDEN_DENEME_MS,
  atlamaBeklet, atlamaGorunumu, atlamaRaporuIsle, dizinGerekli, parcaBlogunda, satirDiziniCikar,
  sonrakiKatmanBasi, yeniAtlamaDurumu, type AtlamaDurumu, type SatirDizini,
} from "./bambu-atlama";

// ── Sahte MQTT (bambu.ts bütünleşik testleri için) ────────────────────────────────────────────
interface FakeClient {
  handlers: Record<string, ((...a: unknown[]) => void)[]>;
  published: { topic: string; payload: string }[];
  on(ev: string, fn: (...a: unknown[]) => void): FakeClient;
  subscribe(): void;
  publish(topic: string, payload: string, opts?: unknown, cb?: (e?: Error) => void): void;
  end(): void;
}
const h = vi.hoisted(() => ({ clients: [] as unknown[] }));
vi.mock("mqtt", () => ({
  default: {
    connect: () => {
      const c: FakeClient = {
        handlers: {},
        published: [],
        on(ev, fn) { (c.handlers[ev] ??= []).push(fn); return c; },
        subscribe() { /* yok say */ },
        publish(topic, payload, _opts, cb) { c.published.push({ topic, payload }); cb?.(); },
        end() { /* yok say */ },
      };
      h.clients.push(c);
      return c;
    },
  },
}));

import {
  ATLANMADI_UYARISI, bambuAtlamaDiziniGerekli, bambuAtlamaDiziniVer, bambuAtlamaGorunumu,
  bambuAtlanmayanBildirimleri, bambuSkipObjects, dropBambuConns, getBambuStatus,
} from "./bambu";

/** Bambu biçiminde küçük bir plaka gcode'u: her katmanda her parça için bir blok. */
function gcode(katman: number, parcalar: number[], blokSatiri = 4): string {
  const l = ["; HEADER_BLOCK_START", `; model label id: ${parcalar.join(",")}`, "; HEADER_BLOCK_END", "G28", "M83"];
  for (let k = 0; k < katman; k++) {
    l.push("; CHANGE_LAYER", `; Z_HEIGHT: ${(0.2 * (k + 1)).toFixed(1)}`, "; LAYER_HEIGHT: 0.2");
    for (const id of parcalar) {
      l.push(`; start printing object, unique label id: ${id}`, "M624 AQAAAAAAAAA=");
      for (let i = 0; i < blokSatiri; i++) l.push(`G1 X${10 + i} Y10 E0.5`);
      l.push("M625", "; stop printing object");
    }
    l.push("; layer num/total_layer_count: x", "G1 Z5");
  }
  l.push("; EXECUTABLE_BLOCK_END", "M400");
  return l.join("\n");
}
const enc = (s: string) => new TextEncoder().encode(s);
/** Dizinden: `id` parçasının `k`'inci (0 tabanlı) bloğunun içindeki bir satır. */
const bloktaSatir = (d: SatirDizini, id: number, k: number, ic = 2) => d.bloklar.get(id)![k * 2] + ic;

describe("satır dizini", () => {
  const metin = gcode(5, [792, 1026]);
  const satirlar = metin.split("\n");
  const d = satirDiziniCikar(enc(metin));

  it("katman başları ve parça blokları yazıcının sayımıyla (1 tabanlı) eşleşir", () => {
    expect(d.katmanlar.length).toBe(5);
    for (const s of d.katmanlar) expect(satirlar[s - 1]).toBe("; CHANGE_LAYER");
    const b = d.bloklar.get(1026)!;
    expect(b.length).toBe(10); // 5 katman × [bas, son]
    for (let i = 0; i < b.length; i += 2) {
      expect(satirlar[b[i] - 1]).toBe("; start printing object, unique label id: 1026");
      expect(satirlar[b[i + 1] - 1]).toBe("; stop printing object");
    }
  });

  it("satır hangi parçanın bloğunda — sınırlar dahil, aradaki satırlar hiçbirinde değil", () => {
    const [bas, son] = [d.bloklar.get(792)![0], d.bloklar.get(792)![1]];
    expect(parcaBlogunda(d, 792, bas)).toBe(true);
    expect(parcaBlogunda(d, 792, son)).toBe(true);
    expect(parcaBlogunda(d, 1026, bas + 2)).toBe(false);
    expect(parcaBlogunda(d, 792, d.katmanlar[1])).toBe(false); // katman başı
    expect(parcaBlogunda(d, 999, bas)).toBe(false); // bilinmeyen parça
  });

  it("sonraki katman başı", () => {
    const s = d.katmanlar[1] + 3;
    expect(sonrakiKatmanBasi(d, s)).toBe(d.katmanlar[2]);
    expect(sonrakiKatmanBasi(d, s, 2)).toBe(d.katmanlar[3]);
    expect(sonrakiKatmanBasi(d, d.katmanlar[4] + 1)).toBeNull();
  });

  it("CRLF ve kapanmamış blok dosyayı bozmaz", () => {
    const crlf = satirDiziniCikar(enc(gcode(2, [5]).replace(/\n/g, "\r\n")));
    expect(crlf.katmanlar.length).toBe(2);
    expect(crlf.bloklar.get(5)!.length).toBe(4);
    const yarim = satirDiziniCikar(enc("; CHANGE_LAYER\n; start printing object, unique label id: 3\nG1 X1 E1\n"));
    expect(yarim.bloklar.get(3)!.length).toBe(2);
  });
});

describe("atlama mantığı (saf)", () => {
  const T0 = 1_000_000;
  const rapor = (o: Partial<{ is: string; durum: string; satir: number | null; sObj: number[] }> = {}) => ({
    is: o.is ?? "is.3mf", durum: o.durum ?? "RUNNING", satir: o.satir ?? null, sObj: o.sObj ?? [],
  });

  it("DURAKLATILMIŞKEN istenen atlama gönderilmez; devam edip 10 sn geçince gönderilir", () => {
    const d = yeniAtlamaDurumu();
    atlamaRaporuIsle(d, rapor({ durum: "PAUSE" }), T0);
    atlamaBeklet(d, "is.3mf", [1026]);
    expect(atlamaRaporuIsle(d, rapor({ durum: "PAUSE" }), T0 + 60_000)).toBeNull();
    expect(atlamaRaporuIsle(d, rapor(), T0 + 61_000)).toBeNull(); // RUNNING'e yeni geçti
    expect(atlamaRaporuIsle(d, rapor({ sObj: [803] }), T0 + 61_000 + DEVAM_BEKLEME_MS - 1)).toBeNull();
    // Liste BİRİKİMLİ: önceden atlanan 803 de gider.
    expect(atlamaRaporuIsle(d, rapor({ sObj: [803] }), T0 + 61_000 + DEVAM_BEKLEME_MS)).toEqual([803, 1026]);
    expect(atlamaGorunumu(d, [803]).bekleyen).toEqual([1026]);
    // Yazıcı kabul etti → bekleyen boşalır, atlanan olur.
    expect(atlamaRaporuIsle(d, rapor({ sObj: [803, 1026] }), T0 + 75_000)).toBeNull();
    expect(atlamaGorunumu(d, [803, 1026])).toEqual({ atlanan: [803, 1026], bekleyen: [], atlanmayan: [] });
  });

  it("devamdan sonra kısa süre yine duraklarsa sayaç baştan başlar", () => {
    const d = yeniAtlamaDurumu();
    atlamaBeklet(d, "is.3mf", [7]);
    atlamaRaporuIsle(d, rapor(), T0);
    atlamaRaporuIsle(d, rapor({ durum: "PAUSE" }), T0 + 5_000);
    atlamaRaporuIsle(d, rapor(), T0 + 6_000);
    expect(atlamaRaporuIsle(d, rapor(), T0 + 6_000 + DEVAM_BEKLEME_MS - 1)).toBeNull();
    expect(atlamaRaporuIsle(d, rapor(), T0 + 6_000 + DEVAM_BEKLEME_MS)).toEqual([7]);
  });

  it("yazıcı kabul etmezse aralıklı yeniden dener, sonunda 'atlanmadı' der", () => {
    const d = yeniAtlamaDurumu();
    atlamaBeklet(d, "is.3mf", [7]);
    atlamaRaporuIsle(d, rapor(), T0);
    let t = T0 + DEVAM_BEKLEME_MS;
    let gonderim = 0;
    for (let i = 0; i < 20; i++, t += 5_000) if (atlamaRaporuIsle(d, rapor(), t)) gonderim++;
    expect(gonderim).toBe(AZAMI_DENEME);
    expect(atlamaGorunumu(d, []).atlanmayan).toEqual([7]);
    expect(atlamaGorunumu(d, []).bekleyen).toEqual([]);
    // Denemeler arası en az YENIDEN_DENEME_MS.
    expect(5_000 * 20).toBeGreaterThan(YENIDEN_DENEME_MS * (AZAMI_DENEME - 1));
  });

  describe("gerçekten atlandı mı", () => {
    const dizin = satirDiziniCikar(enc(gcode(12, [792, 1026])));
    const hazir = (): AtlamaDurumu => {
      const d = yeniAtlamaDurumu();
      atlamaRaporuIsle(d, rapor({ sObj: [1026] }), T0);
      d.dizin = dizin;
      d.dizinIs = "is.3mf";
      return d;
    };

    it("atlanan parçanın bloğunda, iki katman SONRA iki ayrı satır → atlanmadı", () => {
      const d = hazir();
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 792, 3) }), T0 + 1); // katman 4: eşik → katman 6
      // Eşikten ÖNCE (katman 4-5) bloğunda görülmesi sayılmaz: yazıcı geçerli katmanı bitiriyor olabilir.
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 1026, 3) }), T0 + 2);
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 1026, 4) }), T0 + 3);
      expect(atlamaGorunumu(d, [1026]).atlanmayan).toEqual([]);
      // Eşikten sonra tek isabet yetmez.
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 1026, 6) }), T0 + 4);
      expect(atlamaGorunumu(d, [1026]).atlanmayan).toEqual([]);
      // Aynı satır tekrar gelirse ikinci isabet sayılmaz.
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 792, 6) }), T0 + 5);
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 1026, 6) }), T0 + 6);
      expect(atlamaGorunumu(d, [1026]).atlanmayan).toEqual([]);
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 1026, 7, 1) }), T0 + 7);
      expect(atlamaGorunumu(d, [1026])).toEqual({ atlanan: [], bekleyen: [], atlanmayan: [1026] });
    });

    it("yazıcı yalnız DİĞER parçaların bloklarında görülüyorsa atlama tamam", () => {
      const d = hazir();
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 792, 1) }), T0 + 1);
      for (let k = 2; k < 12; k++) {
        atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 792, k) }), T0 + k * 2);
        atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: dizin.katmanlar[k] + 1 }), T0 + k * 2 + 1);
      }
      expect(atlamaGorunumu(d, [1026])).toEqual({ atlanan: [1026], bekleyen: [], atlanmayan: [] });
    });

    it("duraklatılmışken satır denetimi yapılmaz", () => {
      const d = hazir();
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 792, 1) }), T0 + 1);
      atlamaRaporuIsle(d, rapor({ durum: "PAUSE", sObj: [1026], satir: bloktaSatir(dizin, 1026, 8) }), T0 + 2);
      atlamaRaporuIsle(d, rapor({ durum: "PAUSE", sObj: [1026], satir: bloktaSatir(dizin, 1026, 9) }), T0 + 3);
      expect(atlamaGorunumu(d, [1026]).atlanmayan).toEqual([]);
    });

    it("dizin BAŞKA işe aitse kullanılmaz", () => {
      const d = hazir();
      d.dizinIs = "baska.3mf";
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 792, 1) }), T0 + 1);
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 1026, 8) }), T0 + 2);
      atlamaRaporuIsle(d, rapor({ sObj: [1026], satir: bloktaSatir(dizin, 1026, 9) }), T0 + 3);
      expect(atlamaGorunumu(d, [1026]).atlanmayan).toEqual([]);
    });
  });

  it("iş değişince ya da bitince her şey sıfırlanır", () => {
    const d = yeniAtlamaDurumu();
    atlamaRaporuIsle(d, rapor({ sObj: [5] }), T0);
    d.atlanmayan.add(5);
    atlamaRaporuIsle(d, rapor({ is: "yeni.3mf" }), T0 + 1);
    expect(d.atlanmayan.size).toBe(0);
    expect(d.is).toBe("yeni.3mf");
    atlamaBeklet(d, "yeni.3mf", [9]);
    atlamaRaporuIsle(d, rapor({ is: "yeni.3mf", durum: "FINISH" }), T0 + 2);
    expect(atlamaGorunumu(d, []).bekleyen).toEqual([]);
    expect(d.is).toBeNull();
  });

  it("dizin yalnız atlanmış ya da bekleyen parça varken gerekir", () => {
    const d = yeniAtlamaDurumu();
    atlamaRaporuIsle(d, rapor(), T0);
    expect(dizinGerekli(d, [])).toBe(false);
    expect(dizinGerekli(d, [3])).toBe(true);
    d.dizin = satirDiziniCikar(enc(gcode(1, [3])));
    d.dizinIs = "is.3mf";
    expect(dizinGerekli(d, [3])).toBe(false);
    expect(dizinGerekli(undefined, [3])).toBe(false);
  });
});

// ── bambu.ts ile bütünleşik ───────────────────────────────────────────────────────────────────
const HOST = "10.0.0.9";
const SERIAL = "SER123";
const CODE = "12345678";
const client = () => h.clients[h.clients.length - 1] as FakeClient;
function push(print: Record<string, unknown>): void {
  client().handlers.message?.forEach((f) => f("t", Buffer.from(JSON.stringify({ print }))));
}
const skipKomutlari = () =>
  client().published.map((p) => JSON.parse(p.payload)).filter((m) => m.print?.command === "skip_objects").map((m) => m.print.obj_list);

async function setup(print: Record<string, unknown>): Promise<void> {
  const p = getBambuStatus(HOST, CODE, SERIAL);
  client().handlers.connect?.forEach((f) => f());
  push({ subtask_name: "kutu.3mf", nozzle_temper: 210, bed_temper: 60, ...print });
  await vi.advanceTimersByTimeAsync(3000);
  await p;
  client().published.length = 0;
}

describe("bambuSkipObjects + rapor akışı", () => {
  beforeEach(() => {
    h.clients.length = 0;
    dropBambuConns(HOST, SERIAL);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-06T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
    dropBambuConns(HOST, SERIAL);
  });

  it("DURAKLATILMIŞKEN komut yazıcıya gitmez; devam edince gider ve 'atlandı' olur", async () => {
    await setup({ gcode_state: "PAUSE", s_obj: [] });
    const r = await bambuSkipObjects(HOST, CODE, SERIAL, [1026]);
    expect(r).toEqual({ verified: false, bekliyor: true });
    expect(skipKomutlari()).toEqual([]);
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL)).toEqual({ atlanan: [], bekleyen: [1026], atlanmayan: [] });

    push({ gcode_state: "RUNNING" });
    await vi.advanceTimersByTimeAsync(4000);
    push({ mc_percent: 31 });
    expect(skipKomutlari()).toEqual([]); // devamın ilk saniyeleri: henüz değil
    await vi.advanceTimersByTimeAsync(7000);
    push({ mc_percent: 32 });
    expect(skipKomutlari()).toEqual([[1026]]);

    push({ s_obj: [1026] });
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL)).toEqual({ atlanan: [1026], bekleyen: [], atlanmayan: [] });
  });

  it("baskı SÜRERKEN eskisi gibi hemen gönderilir ve s_obj ile doğrulanır", async () => {
    await setup({ gcode_state: "RUNNING", s_obj: [803] });
    const p = bambuSkipObjects(HOST, CODE, SERIAL, [1026]);
    await vi.advanceTimersByTimeAsync(0);
    expect(skipKomutlari()).toEqual([[803, 1026]]);
    await vi.advanceTimersByTimeAsync(500);
    push({ s_obj: [803, 1026] });
    await vi.advanceTimersByTimeAsync(500);
    await expect(p).resolves.toEqual({ verified: true });
  });

  it("atlanan parça basılmaya devam ederse kart/telefon uyarısı + tek bildirim, 'atlanan' sayılmaz", async () => {
    const dizin = satirDiziniCikar(enc(gcode(12, [792, 1026])));
    await setup({ gcode_state: "RUNNING", s_obj: [1026], mc_print_line_number: String(bloktaSatir(dizin, 792, 2)) });
    expect(bambuAtlamaDiziniGerekli(HOST, CODE, SERIAL)).toBe("kutu.3mf");
    bambuAtlamaDiziniVer(HOST, SERIAL, "kutu.3mf", dizin);
    expect(bambuAtlamaDiziniGerekli(HOST, CODE, SERIAL)).toBeNull();

    push({ mc_print_line_number: String(bloktaSatir(dizin, 792, 3)) }); // eşik: katman 6
    push({ mc_print_line_number: String(bloktaSatir(dizin, 1026, 7)) });
    push({ mc_print_line_number: String(bloktaSatir(dizin, 1026, 8)) });

    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL)).toEqual({ atlanan: [], bekleyen: [], atlanmayan: [1026] });
    const s = await getBambuStatus(HOST, CODE, SERIAL);
    expect(s.warnings.map((w) => w.text)).toContain(ATLANMADI_UYARISI);
    expect(s.hmsCodes).toEqual([]); // HMS listesine karışmaz
    expect(bambuAtlanmayanBildirimleri(HOST, SERIAL)).toEqual([1026]);
    expect(bambuAtlanmayanBildirimleri(HOST, SERIAL)).toEqual([]);

    push({ gcode_state: "FINISH" });
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).atlanmayan).toEqual([]);
  });

  it("hiç atlama yokken rapor akışı durum açmaz, dizin istenmez", async () => {
    await setup({ gcode_state: "RUNNING", mc_print_line_number: "100" });
    expect(bambuAtlamaDiziniGerekli(HOST, CODE, SERIAL)).toBeNull();
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL)).toEqual({ atlanan: [], bekleyen: [], atlanmayan: [] });
  });
});
