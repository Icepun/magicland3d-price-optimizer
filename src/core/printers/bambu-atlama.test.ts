/**
 * Bambu parça atlama — yazıcı gerçekten basmıyorken bekletme + "gerçekten atlandı mı" denetimi.
 *
 * NEDEN VARLAR (6 Ara 2026): A2L'de duraklatılmışken, A1 Eski'de baskı başı hazırlığında (RUNNING
 * ama stg_cur ≠ 0) iptal edilen parça yazıcının `s_obj` listesine girdi, uygulama "iptal edildi"
 * dedi, ama parça basıldı. Kanıt yazıcının raporundaki `mc_print_line_number`: satır parçanın
 * bloğunun içindeydi. Listedeki parçayı yeniden göndermek de işe yaramadı (yanıt "success").
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { GET as parcalar } from "@/app/api/printers/[id]/parts/route";
import { POST as komut } from "@/app/api/printers/[id]/action/route";
import { rememberBambuSelection } from "@/lib/bambu-parts";
import { bambuTelefonParcalari } from "./telefon-parcalar";
import {
  AZAMI_DENEME, GONDERME_BEKLEME_MS, YENIDEN_DENEME_MS,
  atlamaBeklet, atlamaGonderildi, atlamaGorunumu, atlamaRaporuIsle, atlamaYaniti, dizinGerekli, parcaBlogunda,
  satirDiziniCikar, sonrakiKatmanBasi, yazdiriyorMu, yeniAtlamaDurumu, type AtlamaDurumu, type SatirDizini,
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
const cfg = vi.hoisted(() => ({
  id: "live", enabled: true, type: "bambu", host: "10.0.0.9", accessCode: "12345678", serial: "SER123",
}));
vi.mock("@/core/printers/config-cache", () => ({ printerCfgCached: async () => cfg }));
vi.mock("@/lib/prisma", () => ({ prisma: { printerConfig: { findUnique: async () => cfg } } }));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("./status-cache", () => ({ bumpBambuStatus: vi.fn() }));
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

import { kayipIptalAl } from "./bambu-iptal-kaydi";
import { resetProcessSingleton } from "./process-singleton";
import {
  ATLANMADI_UYARISI, bambuAyniBaski, bambuAtlamaDiziniGerekli, bambuAtlamaDiziniVer, bambuAtlamaGorunumu,
  bambuAtlanmayanBildirimleri, bambuBaslangictaAtla, bambuControl, bambuIptalTeyidi, bambuSkipObjects, bambuStartExisting, dropBambuConns, getBambuStatus,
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

describe("yazıcı gerçekten basıyor mu", () => {
  it("RUNNING tek başına yetmez: hazırlık aşaması ve ilk katman öncesi basmıyor sayılır", () => {
    // 6 Ara 2026, A1 Eski: RUNNING ama stg_cur 2 (ısınma) iken giden atlama uygulanmadı.
    expect(yazdiriyorMu({ gcode_state: "RUNNING", stg_cur: 2, layer_num: 0 })).toBe(false);
    expect(yazdiriyorMu({ gcode_state: "RUNNING", stg_cur: 1, layer_num: 0 })).toBe(false); // tesviye
    expect(yazdiriyorMu({ gcode_state: "RUNNING", stg_cur: 0, layer_num: 0 })).toBe(false); // ilk katmandan önce
    expect(yazdiriyorMu({ gcode_state: "RUNNING", stg_cur: 4, layer_num: 30 })).toBe(false); // filament değişimi
    expect(yazdiriyorMu({ gcode_state: "PAUSE", stg_cur: 0, layer_num: 30 })).toBe(false);
    expect(yazdiriyorMu({ gcode_state: "PREPARE" })).toBe(false);
  });

  it("ilk katman başladı ve aşama yok → basıyor; aşama bilgisi olmayan yazılım da basıyor sayılır", () => {
    expect(yazdiriyorMu({ gcode_state: "RUNNING", stg_cur: 0, layer_num: 1 })).toBe(true);
    expect(yazdiriyorMu({ gcode_state: "running", stg_cur: 255, layer_num: 12 })).toBe(true);
    expect(yazdiriyorMu({ gcode_state: "RUNNING", stg_cur: -1, layer_num: 12 })).toBe(true);
    expect(yazdiriyorMu({ gcode_state: "RUNNING" })).toBe(true);
  });
});

describe("atlama mantığı (saf)", () => {
  const T0 = 1_000_000;
  const rapor = (o: Partial<{ is: string; durum: string; yazdiriyor: boolean; satir: number | null; sObj: number[] }> = {}) => ({
    is: o.is ?? "is.3mf", durum: o.durum ?? "RUNNING", yazdiriyor: o.yazdiriyor ?? (o.durum ?? "RUNNING") === "RUNNING",
    satir: o.satir ?? null, sObj: o.sObj ?? [],
  });

  it("DURAKLATILMIŞKEN istenen atlama gönderilmez; devam edip birkaç sn basınca YALNIZ yeni kimlik gider", () => {
    const d = yeniAtlamaDurumu();
    atlamaRaporuIsle(d, rapor({ durum: "PAUSE" }), T0);
    expect(atlamaBeklet(d, "is.3mf", [1026], [803])).toEqual([1026]);
    expect(atlamaRaporuIsle(d, rapor({ durum: "PAUSE" }), T0 + 60_000)).toBeNull();
    expect(atlamaRaporuIsle(d, rapor(), T0 + 61_000)).toBeNull(); // basmaya yeni geçti
    expect(atlamaRaporuIsle(d, rapor({ sObj: [803] }), T0 + 61_000 + GONDERME_BEKLEME_MS - 1)).toBeNull();
    // Bambu Studio gibi: önceden atlanan 803 yeniden gönderilmez.
    expect(atlamaRaporuIsle(d, rapor({ sObj: [803] }), T0 + 61_000 + GONDERME_BEKLEME_MS)).toEqual([1026]);
    expect(atlamaGorunumu(d, [803]).bekleyen).toEqual([1026]);
    // Yazıcı kabul etti → bekleyen boşalır, atlanan olur.
    expect(atlamaRaporuIsle(d, rapor({ sObj: [803, 1026] }), T0 + 75_000)).toBeNull();
    expect(atlamaGorunumu(d, [803, 1026])).toEqual({ atlanan: [803, 1026], bekleyen: [], atlanmayan: [] });
  });

  it("BAŞLANGIÇTA seçilmeyen parça: hazırlık boyunca (RUNNING ama basmıyor) gönderilmez, ilk katmanda gider", () => {
    const d = yeniAtlamaDurumu();
    atlamaRaporuIsle(d, rapor({ yazdiriyor: false }), T0); // RUNNING, stg_cur 2
    atlamaBeklet(d, "is.3mf", [487]);
    for (let t = T0; t < T0 + 10 * 60_000; t += 2_000) {
      expect(atlamaRaporuIsle(d, rapor({ yazdiriyor: false }), t)).toBeNull();
    }
    const ilkKatman = T0 + 10 * 60_000;
    expect(atlamaRaporuIsle(d, rapor(), ilkKatman)).toBeNull();
    expect(atlamaRaporuIsle(d, rapor(), ilkKatman + GONDERME_BEKLEME_MS)).toEqual([487]);
  });

  it("basmaya geçtikten sonra kısa süre yine durursa sayaç baştan başlar", () => {
    const d = yeniAtlamaDurumu();
    atlamaBeklet(d, "is.3mf", [7]);
    atlamaRaporuIsle(d, rapor(), T0);
    atlamaRaporuIsle(d, rapor({ durum: "PAUSE" }), T0 + 2_000);
    atlamaRaporuIsle(d, rapor(), T0 + 6_000);
    expect(atlamaRaporuIsle(d, rapor(), T0 + 6_000 + GONDERME_BEKLEME_MS - 1)).toBeNull();
    expect(atlamaRaporuIsle(d, rapor(), T0 + 6_000 + GONDERME_BEKLEME_MS)).toEqual([7]);
  });

  it("yazıcı kabul etmezse aralıklı yeniden dener, sonunda 'atlanmadı' der", () => {
    const d = yeniAtlamaDurumu();
    atlamaBeklet(d, "is.3mf", [7]);
    atlamaRaporuIsle(d, rapor(), T0);
    let t = T0 + GONDERME_BEKLEME_MS;
    let gonderim = 0;
    for (let i = 0; i < 20; i++, t += 5_000) if (atlamaRaporuIsle(d, rapor(), t)) gonderim++;
    expect(gonderim).toBe(AZAMI_DENEME);
    expect(atlamaGorunumu(d, []).atlanmayan).toEqual([7]);
    expect(atlamaGorunumu(d, []).bekleyen).toEqual([]);
    // Denemeler arası en az YENIDEN_DENEME_MS.
    expect(5_000 * 20).toBeGreaterThan(YENIDEN_DENEME_MS * (AZAMI_DENEME - 1));
  });

  it("yazıcı komutu REDDEDERSE parça hemen 'atlanmadı' olur", () => {
    const d = yeniAtlamaDurumu();
    atlamaBeklet(d, "is.3mf", [7, 8]);
    atlamaRaporuIsle(d, rapor(), T0);
    const giden = atlamaRaporuIsle(d, rapor(), T0 + GONDERME_BEKLEME_MS)!;
    atlamaGonderildi(d, "501", giden);
    atlamaYaniti(d, "999", false); // başka komutun yanıtı → yok sayılır
    expect(atlamaGorunumu(d, []).bekleyen).toEqual([7, 8]);
    atlamaYaniti(d, "501", false);
    expect(atlamaGorunumu(d, [])).toEqual({ atlanan: [], bekleyen: [], atlanmayan: [7, 8] });
  });

  it("TEK ŞANS: yazıcının listesindeki parça (atlanmadı çıkmış olsa da) yeniden sıraya girmez", () => {
    // Ölçüldü (6 Ara 2026, A2L): s_obj'daki 1026 yeniden gönderildi, yanıt "success", parça basılmaya devam etti.
    const d = yeniAtlamaDurumu();
    atlamaRaporuIsle(d, rapor({ sObj: [1026] }), T0);
    d.atlanmayan.add(1026);
    expect(atlamaBeklet(d, "is.3mf", [1026], [1026])).toEqual([]);
    expect(atlamaBeklet(d, "is.3mf", [1026, 5], [1026])).toEqual([5]);
    expect(atlamaGorunumu(d, [1026])).toEqual({ atlanan: [], bekleyen: [5], atlanmayan: [1026] });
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
    vi.unstubAllGlobals();
    // Atlama durumu yazıcı başına süreç genelinde tutulur; iş bitince sıfırlanır.
    if (h.clients.length) push({ gcode_state: "FINISH" });
    vi.useRealTimers();
    dropBambuConns(HOST, SERIAL);
  });

  const api = "http://localhost/api/printers/live/";
  const params = Promise.resolve({ id: cfg.id });
  const iste = (jobKey: string | undefined, objectNames: string[]) => komut(new NextRequest(api + "action", {
    method: "POST", body: JSON.stringify({ action: "excludeObject", jobKey, objectNames }),
  }), { params });
  const hazirla = async (state = "RUNNING") => {
    await setup({ gcode_state: state, layer_num: 8, stg_cur: 0, gcode_start_time: 1_790_000_000, s_obj: [] });
    const ids = [101, 102, 103];
    rememberBambuSelection(cfg.id, "kutu.3mf", {
      etiketli: true, plaka: 1, nesneler: ids.map(id => ({ id, ad: "Far", bbox: [id, 10, id + 1, 12] })),
    }, satirDiziniCikar(enc(gcode(12, ids))));
    const cevap = await parcalar(new NextRequest(api + "parts"), { params });
    const { jobKey, parts } = await cevap.json();
    expect(parts).toHaveLength(3);
    expect(jobKey).toBeTruthy();
    return jobKey as string;
  };

  it("eski baskının telefon komutunu aynı dosyanın yeni baskısına göndermez", async () => {
    const key = await hazirla();
    const hedef = "job-v1:" + JSON.stringify([key + "eski", "kutu.3mf"]);
    await expect(bambuControl(HOST, CODE, SERIAL, "cancel", hedef)).rejects.toThrow("Baskı değişti");
    expect(client().published.some(p => JSON.parse(p.payload).print?.command === "stop")).toBe(false);
  });

  it("MQTT yanıtı kaybolunca duraklatmayı bir kez yollar ve taze rapordan doğrular", async () => {
    const key = await hazirla();
    const hedef = "job-v1:" + JSON.stringify([key, "kutu.3mf"]);
    const c = client();
    c.publish = (topic, payload) => { c.published.push({ topic, payload }); };
    const sonuc = bambuControl(HOST, CODE, SERIAL, "pause", hedef);
    await vi.advanceTimersByTimeAsync(1000);
    push({ gcode_state: "PAUSE" });
    await vi.advanceTimersByTimeAsync(4000);
    await expect(sonuc).resolves.toMatchObject({ verified: true });
    expect(c.published.filter(p => JSON.parse(p.payload).print?.command === "pause")).toHaveLength(1);
  });

  it("iki seçim tek MQTT yayınıdır, başarının ölçüsü aynı işin s_obj raporudur", async () => {
    const key = await hazirla();
    const r = await iste(key, ["101", "102", "101"]);
    expect(r.status).toBe(202);
    expect((await r.json()).results).toEqual([{ name: "101", durum: "sirada" }, { name: "102", durum: "sirada" }]);
    const tel = await bambuTelefonParcalari(cfg.id, HOST, CODE, SERIAL, "kutu.3mf", key);
    expect(tel.bekleyenParcalar).toEqual([key + ":101", key + ":102"]);
    expect(tel.parcalar.map(p => p.ad)).toContain(key + ":101");
    const teyit = bambuIptalTeyidi(HOST, CODE, SERIAL, key, 101);
    const no = JSON.parse(client().published[0].payload).print.sequence_id;
    push({ command: "skip_objects", sequence_id: no, result: "success" });
    expect((await iste(key, ["101"])).status).toBe(202);
    expect((await iste(key, ["103"])).status).toBe(409);
    push({ s_obj: [101] });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(teyit).resolves.toBe("atlandi");
    expect((await iste(key, ["101"])).status).toBe(200);
    expect((await iste(key, ["102"])).status).toBe(202);
    expect(skipKomutlari()).toEqual([[101, 102]]);
  });

  // Uygulama kapanıp açıldı: bağlantı ve bellek gider, yalnız diskteki kayıt kalır.
  beforeEach(() => { resetProcessSingleton("bambu_iptal_kaydi"); kayipIptalAl(SERIAL); });
  const yenidenAc = () => {
    dropBambuConns(HOST, SERIAL);
    resetProcessSingleton("bambu_iptal_kaydi");
    h.clients.length = 0;
  };

  it("bekleyen iptal uygulama kapanıp açılınca kaybolmaz: aynı baskı basmaya geçince gider", async () => {
    const key = await hazirla("PAUSE");
    expect((await iste(key, ["101"])).status).toBe(202);
    expect(skipKomutlari()).toEqual([]);
    yenidenAc();
    await setup({ gcode_state: "PAUSE", layer_num: 8, stg_cur: 0, gcode_start_time: 1_790_000_000, s_obj: [] });
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([101]);
    push({ gcode_state: "RUNNING" });
    await vi.advanceTimersByTimeAsync(4000);
    push({ mc_percent: 41 });
    expect(skipKomutlari()).toEqual([[101]]);
    push({ s_obj: [101] });
    yenidenAc();
    await setup({ gcode_state: "RUNNING", layer_num: 9, stg_cur: 0, gcode_start_time: 1_790_000_000, s_obj: [101] });
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([]);
    expect(kayipIptalAl(SERIAL)).toBeNull();
  });

  it("aynı dosyanın YENİ baskısına eski iptal taşınmaz; iptal ulaşmadan bittiyse bir kez söylenir", async () => {
    const key = await hazirla("PAUSE");
    await iste(key, ["101", "102"]);
    yenidenAc();
    await setup({ gcode_state: "RUNNING", layer_num: 3, stg_cur: 0, gcode_start_time: 1_790_009_999, s_obj: [] });
    await vi.advanceTimersByTimeAsync(4000);
    push({ mc_percent: 5 });
    expect(skipKomutlari()).toEqual([]);
    expect(kayipIptalAl(SERIAL)).toEqual({ is: expect.stringContaining("kutu"), adet: 2 });
    expect(kayipIptalAl(SERIAL)).toBeNull();
  });

  it("kullanıcının durdurduğu baskıda bekleyen iptal için uyarı çıkmaz", async () => {
    const key = await hazirla("PAUSE");
    await iste(key, ["101"]);
    push({ gcode_state: "FAILED" });
    expect(kayipIptalAl(SERIAL)).toBeNull();
  });

  it("eksik kimlik, uydurma parça ve tüm grubu seçmek komut göndermez", async () => {
    const key = await hazirla();
    expect((await iste(undefined, ["101"])).status).toBe(409);
    for (const grup of [["101", "999"], ["101", "1e2"], ["101", "102", "103"]]) {
      expect((await iste(key, grup)).status).toBe(409);
    }
    expect(skipKomutlari()).toEqual([]);
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([]);
  });

  it.each([
    { gcode_start_time: 1_790_000_030 },
    { gcode_state: "PREPARE" },
    { gcode_state: "FINISH" },
    { layer_num: 1 },
    { subtask_name: "yeni" },
  ])("bekleyen iptal ve eski onay yeni baskıya geçmez (%j)", async fark => {
    const key = await hazirla("PAUSE");
    push({ s_obj: [102] });
    expect((await iste(key, ["101"])).status).toBe(202);
    const teyit = bambuIptalTeyidi(HOST, CODE, SERIAL, key, 101);
    push(fark);
    push({ gcode_state: "RUNNING", layer_num: 2, stg_cur: 0 });
    await vi.advanceTimersByTimeAsync(5000);
    push({ mc_percent: 10 });
    expect((await iste(key, ["101"])).status).toBe(409);
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL)).toEqual({ atlanan: [], bekleyen: [], atlanmayan: [] });
    expect(skipKomutlari()).toEqual([]);
    await expect(teyit).resolves.toBe("belirsiz");
  });

  it("72 saat ve 12 MQTT kesintisi boyunca son raporu okur, eski komutu tekrarlamaz", async () => {
    const baslangic = Math.floor(Date.now() / 1000);
    const rapor = { gcode_state: "RUNNING", stg_cur: 0, layer_num: 1, s_obj: [],
      subtask_name: "kutu.3mf", gcode_start_time: baslangic };
    await setup(rapor);
    const is = (await getBambuStatus(HOST, CODE, SERIAL)).jobKey;
    expect(is).toBeTruthy();
    let tur = 0;
    for (let donem = 0; donem < 12; donem++) {
      for (let i = 0; i < 720; i++) {
        vi.advanceTimersByTime(30_000);
        push({ layer_num: ++tur, mc_percent: Math.floor(tur / 90), nozzle_temper: 205 + tur % 3 });
        const st = await getBambuStatus(HOST, CODE, SERIAL);
        if (!st.online || st.jobKey !== is || st.layerNum !== tur) throw new Error("Eski rapor " + tur);
      }
      client().handlers.close.forEach(f => f());
      expect(bambuAyniBaski(HOST, CODE, SERIAL, is!)).toBe(false);
      client().handlers.connect.forEach(f => f());
      push({ ...rapor, layer_num: tur });
      expect((await getBambuStatus(HOST, CODE, SERIAL)).jobKey).toBe(is);
      expect(h.clients).toHaveLength(1);
    }
    expect(tur).toBe(8640);
    expect(skipKomutlari()).toEqual([]);
  });

  it("bağlantı kesilince eski komutu ilk artımlı raporda göndermez", async () => {
    const key = await hazirla("PAUSE");
    await iste(key, ["101"]);
    client().handlers.close.forEach(f => f());
    client().handlers.connect.forEach(f => f());
    push({ nozzle_temper: 207 });
    push({ gcode_state: "RUNNING", layer_num: 3, subtask_name: "kutu.3mf" });
    await vi.advanceTimersByTimeAsync(5000);
    push({ mc_percent: 10 });
    expect((await iste(key, ["101"])).status).toBe(409);
    expect(skipKomutlari()).toEqual([]);
  });

  it.each([true, false])("uykudan sonra parçalar yalnız aynı baskı tekrar doğrulanırsa sürer (aynı iş %s)", async ayni => {
    const key = await hazirla("PAUSE");
    await iste(key, ["101", "102"]);
    const teyit = bambuIptalTeyidi(HOST, CODE, SERIAL, key, 101);
    vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
    expect(bambuAyniBaski(HOST, CODE, SERIAL, key)).toBe(false);
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([]);
    expect(bambuAtlamaDiziniGerekli(HOST, CODE, SERIAL)).toBeNull();
    const oku = getBambuStatus(HOST, CODE, SERIAL);
    client().handlers.connect.forEach(f => f());
    push({ nozzle_temper: 208 });
    await vi.advanceTimersByTimeAsync(1500);
    await oku;
    expect(skipKomutlari()).toEqual([]);
    push({
      gcode_state: "RUNNING", layer_num: 8, stg_cur: 0, subtask_name: "kutu.3mf",
      gcode_start_time: ayni ? 1_790_000_000 : 1_790_000_030, s_obj: [],
    });
    await vi.advanceTimersByTimeAsync(GONDERME_BEKLEME_MS);
    push({ mc_percent: 10 });
    push({ s_obj: ayni ? [101, 102] : [] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(skipKomutlari()).toEqual(ayni ? [[101, 102]] : []);
    await expect(teyit).resolves.toBe(ayni ? "atlandi" : "belirsiz");
  });

  it("kısa kopma sonrası aynı iş tüm alanlarıyla doğrulanırsa sırayı bir kez sürdürür", async () => {
    const key = await hazirla("PAUSE");
    await iste(key, ["101", "102"]);
    const teyit = bambuIptalTeyidi(HOST, CODE, SERIAL, key, 101);
    client().handlers.close.forEach(f => f());
    await vi.advanceTimersByTimeAsync(3000);
    client().handlers.connect.forEach(f => f());
    push({ nozzle_temper: 208 });
    await vi.advanceTimersByTimeAsync(1500);
    expect(skipKomutlari()).toEqual([]);
    push({ gcode_state: "RUNNING", layer_num: 8, stg_cur: 0, subtask_name: "kutu.3mf", gcode_start_time: "1790000000", s_obj: [] });
    expect(skipKomutlari()).toEqual([]);
    await vi.advanceTimersByTimeAsync(GONDERME_BEKLEME_MS);
    push({ mc_percent: 10 });
    push({ s_obj: [101, 102] });
    await vi.advanceTimersByTimeAsync(1000);
    expect(skipKomutlari()).toEqual([[101, 102]]);
    await expect(teyit).resolves.toBe("atlandi");
  });

  it("uzun rapor kesintisi sonrasında tek başına sıcaklık eski iptali tetiklemez", async () => {
    const key = await hazirla("PAUSE");
    await iste(key, ["101"]);
    push({ gcode_state: "RUNNING" });
    await vi.advanceTimersByTimeAsync(80_000);
    push({ nozzle_temper: 209 });
    expect(skipKomutlari()).toEqual([]);
    push({ gcode_state: "RUNNING", layer_num: 1, subtask_name: "kutu.3mf", gcode_start_time: 1_790_000_300, s_obj: [] });
    await vi.advanceTimersByTimeAsync(5000);
    push({ mc_percent: 2 });
    expect(skipKomutlari()).toEqual([]);
  });

  it("diğer ekrandan dışlanan son parça sıradaki grubun gönderimini durdurur", async () => {
    const key = await hazirla("PAUSE");
    await iste(key, ["101", "102"]);
    push({ s_obj: [103], gcode_state: "RUNNING" });
    await vi.advanceTimersByTimeAsync(5000);
    push({ mc_percent: 10 });
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).atlanmayan).toEqual([101, 102]);
    expect(skipKomutlari()).toEqual([]);
  });

  it("geç gelen ret önceki denemenin ya da kesinleşen parçanın sonucunu ezmez", () => {
    const d = yeniAtlamaDurumu();
    atlamaBeklet(d, "is.3mf", [7, 8, 9]);
    atlamaGonderildi(d, "1", [7, 8, 9]);
    atlamaRaporuIsle(d, { is: "is.3mf", sObj: [7], durum: "RUNNING", yazdiriyor: true, satir: 42 }, Date.now());
    atlamaGonderildi(d, "2", [8]);
    atlamaYaniti(d, "1", false);
    expect(atlamaGorunumu(d, [7])).toEqual({ atlanan: [7], bekleyen: [8], atlanmayan: [9] });
  });

  it("DURAKLATILMIŞKEN komut yazıcıya gitmez; devam edince gider ve 'atlandı' olur", async () => {
    await setup({ gcode_state: "PAUSE", stg_cur: 0, layer_num: 20, s_obj: [] });
    const r = await bambuSkipObjects(HOST, CODE, SERIAL, [1026]);
    expect(r).toEqual({ verified: false, bekliyor: true });
    expect(skipKomutlari()).toEqual([]);
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL)).toEqual({ atlanan: [], bekleyen: [1026], atlanmayan: [] });

    push({ gcode_state: "RUNNING" });
    await vi.advanceTimersByTimeAsync(1000);
    push({ mc_percent: 31 });
    expect(skipKomutlari()).toEqual([]); // devamın ilk saniyeleri: henüz değil
    await vi.advanceTimersByTimeAsync(GONDERME_BEKLEME_MS);
    push({ mc_percent: 32 });
    expect(skipKomutlari()).toEqual([[1026]]);

    push({ s_obj: [1026] });
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL)).toEqual({ atlanan: [1026], bekleyen: [], atlanmayan: [] });
  });

  it("BAŞLANGIÇTA: RUNNING ama hazırlıkta (ısınma/tesviye) gitmez; ilk katman başlayınca gider", async () => {
    // 6 Ara 2026, A1 Eski: ilk RUNNING raporunda (stg_cur 2) giden atlama s_obj'a girdi ama uygulanmadı.
    await setup({ gcode_state: "RUNNING", stg_cur: 2, layer_num: 0, s_obj: [] });
    const r = await bambuSkipObjects(HOST, CODE, SERIAL, [487]);
    expect(r).toEqual({ verified: false, bekliyor: true });
    for (const stg of [2, 13, 24, 4, 3, 14, 1]) {
      push({ stg_cur: stg });
      await vi.advanceTimersByTimeAsync(60_000);
      push({ mc_percent: 0 });
    }
    push({ stg_cur: 0 }); // hazırlık bitti, ilk katman henüz değil
    await vi.advanceTimersByTimeAsync(5_000);
    push({ mc_percent: 0 });
    expect(skipKomutlari()).toEqual([]);
    push({ layer_num: 1 });
    await vi.advanceTimersByTimeAsync(GONDERME_BEKLEME_MS);
    push({ mc_percent: 1 });
    expect(skipKomutlari()).toEqual([[487]]);
  });

  it("baskı başlatma akışı: YENİ işin adı görülünce sıraya koyar, hazırlıkta komut göndermez", async () => {
    await setup({ gcode_state: "PREPARE", subtask_name: "eski", s_obj: [] });
    const p = bambuBaslangictaAtla(HOST, CODE, SERIAL, [487], { isAdi: "yeni" });
    push({ gcode_state: "RUNNING", subtask_name: "eski", stg_cur: 0, layer_num: 50 }); // bayat rapor
    await vi.advanceTimersByTimeAsync(2_500);
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([]);
    push({ gcode_state: "RUNNING", subtask_name: "yeni", stg_cur: 2, layer_num: 0 });
    await vi.advanceTimersByTimeAsync(2_500);
    await expect(p).resolves.toEqual({ ok: true });
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([487]);
    expect(skipKomutlari()).toEqual([]);
  });

  it("MQTT geri çağrısı kaybolsa da tek QoS 0 komutundan sonra teyide döner", async () => {
    await setup({ gcode_state: "IDLE" });
    const spy = vi.spyOn(client(), "publish").mockImplementation(() => {});
    const p = bambuStartExisting(HOST, CODE, SERIAL, "E30-ab.3mf", { md5: "ab" });
    await vi.advanceTimersByTimeAsync(4200);
    expect((await p).onceki.yayinBelirsiz).toBe(true);
    const jobs = spy.mock.calls.filter(([, payload]) => JSON.parse(payload).print);
    expect(jobs).toHaveLength(1);
    expect(jobs[0][2]).toEqual({ qos: 0 });
  });

  it("bayat rapora veya tek başına komut makbuzuna güvenerek başlatmaz", async () => {
    await setup({ gcode_state: "IDLE" });
    await vi.advanceTimersByTimeAsync(21_000);
    push({ command: "project_file", result: "success", subtask_name: "E30-ab" });
    const p = expect(bambuStartExisting(HOST, CODE, SERIAL, "E30-ab.3mf", { md5: "ab" })).rejects.toThrow(/güncel/);
    await vi.advanceTimersByTimeAsync(4200);
    await p;
    expect(client().published.some(m => JSON.parse(m.payload).print)).toBe(false);
  });

  describe("önceki baskı DURDURULMUŞKEN başlatma (yazıcı FAILED'da bekliyor)", () => {
    // 6 Ara 2026, A1 Eski: önceki baskı durdurulmuştu; komuttan sonraki raporlar hâlâ FAILED taşıdı,
    // uygulama "reddetti" deyip sırayı kurmadı, yazıcı birkaç sn sonra basmaya başladı → 4 parçanın 4'ü basıldı.
    const onceki = { gcodeState: "FAILED", printError: 0 };

    it("başlatma komutu, komuttan HEMEN önceki durumu döndürür", async () => {
      await setup({ gcode_state: "FAILED", print_error: 0, subtask_name: "Gumus" });
      const r = await bambuStartExisting(HOST, CODE, SERIAL, "Gumus.gcode-abc.3mf", { md5: "abc" });
      expect(r.onceki).toEqual({ gcodeState: "FAILED", printError: 0 });
      const gonderilen = client().published.map((x) => JSON.parse(x.payload));
      expect(gonderilen.some((m) => m.print?.command === "project_file")).toBe(true);
    });

    it("bayat FAILED (aynı dosya adıyla bile) sırayı düşürmez; iş başlayınca sıraya girer", async () => {
      await setup({ gcode_state: "FAILED", print_error: 0, subtask_name: "Gumus", s_obj: [] });
      let bitti = false;
      const p = bambuBaslangictaAtla(HOST, CODE, SERIAL, [487, 803], { isAdi: "Gumus", onceki }).then((x) => { bitti = true; return x; });
      for (let i = 0; i < 3; i++) {
        push({ gcode_state: "FAILED" });
        await vi.advanceTimersByTimeAsync(2_000);
      }
      expect(bitti).toBe(false);
      push({ gcode_state: "PREPARE", subtask_name: "Gumus" });
      await vi.advanceTimersByTimeAsync(2_000);
      push({ gcode_state: "RUNNING", stg_cur: 2, layer_num: 0 });
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(p).resolves.toEqual({ ok: true });
      expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([487, 803]);
      expect(skipKomutlari()).toEqual([]); // hazırlıkta gönderilmez
      push({ stg_cur: 0, layer_num: 1 });
      await vi.advanceTimersByTimeAsync(GONDERME_BEKLEME_MS);
      push({ mc_percent: 1 });
      expect(skipKomutlari()).toEqual([[487, 803]]);
    });

    it("biten baskının FINISH'i de bayat sayılır", async () => {
      await setup({ gcode_state: "FINISH", subtask_name: "kutu", s_obj: [] });
      const p = bambuBaslangictaAtla(HOST, CODE, SERIAL, [487], { isAdi: "kutu", onceki: { gcodeState: "FINISH", printError: 0 } });
      push({ gcode_state: "FINISH" });
      await vi.advanceTimersByTimeAsync(2_000);
      push({ gcode_state: "RUNNING", stg_cur: 2, layer_num: 0 });
      await vi.advanceTimersByTimeAsync(2_500);
      await expect(p).resolves.toEqual({ ok: true });
      expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([487]);
    });

    it("yeni iş görüldükten SONRA gelen FAILED gerçek bitiştir", async () => {
      await setup({ gcode_state: "FAILED", print_error: 0, subtask_name: "Gumus", s_obj: [] });
      const p = bambuBaslangictaAtla(HOST, CODE, SERIAL, [487], { isAdi: "Gumus", onceki });
      push({ gcode_state: "PREPARE" });
      await vi.advanceTimersByTimeAsync(2_000);
      push({ gcode_state: "FAILED" });
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(p).resolves.toEqual({ ok: false });
      expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([]);
    });

    it("iş süre içinde hiç başlamazsa sıra KURULMAZ (sonradan elle başlatılan aynı dosya etkilenmesin)", async () => {
      await setup({ gcode_state: "FAILED", print_error: 0, subtask_name: "Gumus", s_obj: [] });
      const p = bambuBaslangictaAtla(HOST, CODE, SERIAL, [487], { isAdi: "Gumus", onceki, kesinAd: true, azamiMs: 10_000 });
      await vi.advanceTimersByTimeAsync(12_000);
      await expect(p).resolves.toEqual({ ok: false });
      expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([]);
    });

    it.each([true, false])("bekleme süresi geçse de farklı işe sıra kurulmaz (kesinAd=%s)", async kesinAd => {
      await setup({ gcode_state: "IDLE", subtask_name: "Gumus", s_obj: [] });
      const p = bambuBaslangictaAtla(HOST, CODE, SERIAL, [487], {
        isAdi: "Gumus", onceki: { gcodeState: "IDLE", printError: 0 }, kesinAd, azamiMs: 30_000,
      });
      push({ gcode_state: "RUNNING", subtask_name: "baska", stg_cur: 0, layer_num: 3 });
      await vi.advanceTimersByTimeAsync(32_000);
      await expect(p).resolves.toEqual({ ok: false });
      expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).bekleyen).toEqual([]);
    });
  });

  it("baskı SÜRERKEN hemen gönderilir (yalnız yeni kimlik), s_obj ile doğrulanır", async () => {
    await setup({ gcode_state: "RUNNING", stg_cur: 0, layer_num: 12, s_obj: [803] });
    const p = bambuSkipObjects(HOST, CODE, SERIAL, [1026]);
    await vi.advanceTimersByTimeAsync(0);
    expect(skipKomutlari()).toEqual([[1026]]);
    await vi.advanceTimersByTimeAsync(500);
    push({ s_obj: [803, 1026] });
    await vi.advanceTimersByTimeAsync(500);
    await expect(p).resolves.toEqual({ verified: true });
  });

  it("yazıcı REDDEDERSE hata verir ve parça 'atlanmadı' olur", async () => {
    await setup({ gcode_state: "RUNNING", stg_cur: 0, layer_num: 12, s_obj: [] });
    const p = bambuSkipObjects(HOST, CODE, SERIAL, [1026]);
    const hata = expect(p).rejects.toThrow("Yazıcı parçayı iptal etmedi.");
    await vi.advanceTimersByTimeAsync(0);
    const sira = client().published.map((x) => JSON.parse(x.payload)).find((m) => m.print?.command === "skip_objects").print.sequence_id;
    expect(sira).not.toBe("0"); // her komut kendi sıra numarasıyla (yanıt eşlemesi)
    push({ command: "skip_objects", sequence_id: sira, result: "failed", reason: "x" });
    await vi.advanceTimersByTimeAsync(500);
    await hata;
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL).atlanmayan).toEqual([1026]);
  });

  it("'atlanmadı' çıkan parça yeniden istenirse komut GİTMEZ, açık hata döner", async () => {
    await setup({ gcode_state: "RUNNING", stg_cur: 0, layer_num: 12, s_obj: [] });
    const p = bambuSkipObjects(HOST, CODE, SERIAL, [1026]);
    const hata = expect(p).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    const sira = client().published.map((x) => JSON.parse(x.payload)).find((m) => m.print?.command === "skip_objects").print.sequence_id;
    push({ command: "skip_objects", sequence_id: sira, result: "failed" });
    await vi.advanceTimersByTimeAsync(500);
    await hata;
    push({ s_obj: [1026] });
    client().published.length = 0;
    await expect(bambuSkipObjects(HOST, CODE, SERIAL, [1026])).rejects.toThrow("Bu parça bu baskıda artık iptal edilemiyor.");
    expect(skipKomutlari()).toEqual([]);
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

  it("hiç atlama yokken dizin istenmez", async () => {
    await setup({ gcode_state: "RUNNING", mc_print_line_number: "100" });
    expect(bambuAtlamaDiziniGerekli(HOST, CODE, SERIAL)).toBeNull();
    expect(bambuAtlamaGorunumu(HOST, CODE, SERIAL)).toEqual({ atlanan: [], bekleyen: [], atlanmayan: [] });
  });
});
