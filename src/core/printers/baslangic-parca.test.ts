/**
 * BASKI BAŞLARKEN PARÇA İPTALİ — "bu parçaları hiç basma".
 *
 * Parça listesi baskıdan ÖNCE dosyadan çıkarılır, iptal ise baskı başlayınca yazıcıya gider.
 * İkisinin aynı adı konuşması şart; yanlış eşleşme yanlış parçanın basılmaması demek. Burada:
 *   1. Dosyadaki tanımlar doğru okunur (tırnaklı ad, poligon, yorum satırı, tekrar).
 *   2. U1'de: parça listesi yazıcıda belirene kadar beklenir, ad harf duyarsız eşlenir ve komuta
 *      YAZICININ yazımı gider; bulunamayan parça raporlanır (baskı durmaz, kullanıcı uyarılır).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { tryAcquirePrintLock, releasePrintLock } from "./print-lock";
import { POST as komutGonder } from "@/app/api/printers/[id]/action/route";

import { excludeTanimlariniOku } from "./exclude-object";
import {
  clearMoonrakerCaps, clearMoonrakerPort, moonrakerBaslangictaAtla, moonrakerExcludeObject,
  moonrakerAtlamaGorunumu, moonrakerUnexcludeObject, fetchMoonrakerParts, parseStatus,
} from "./moonraker";

const cihaz = vi.hoisted(() => ({ enabled: true, host: "10.0.0.9", port: 7125, type: "moonraker" }));
vi.mock("@/lib/prisma", () => ({
  prisma: { printerConfig: { findUnique: async () => cihaz, updateMany: async () => ({ count: 0 }) } },
}));
vi.mock("@/lib/runtime-schema", () => ({ ensureRuntimeSchema: async () => {} }));
vi.mock("./status-cache", () => ({ bumpMoonrakerStatus: vi.fn() }));
vi.mock("@/lib/bambu-parts", () => ({}));

describe("dosyadaki parça tanımları", () => {
  it("U1 dosyasındaki gerçek biçimi okur: ad, merkez, poligon", () => {
    const metin = [
      "; EXECUTABLE_BLOCK_START",
      "EXCLUDE_OBJECT_DEFINE NAME=sauron_cloak_low.stl_id_0_copy_0 CENTER=135.5,135.993 POLYGON=[[64.2,215.8],[64.5,206.8],[89,92.2],[126.5,16.7]]",
      "EXCLUDE_OBJECT_DEFINE NAME=base_id_1_copy_0 CENTER=40,40 POLYGON=[[30,30],[50,30],[50,50],[30,50]]",
      "",
      "PRINT_START",
    ].join("\n");
    const t = excludeTanimlariniOku(metin);
    expect(t.map((x) => x.name)).toEqual(["sauron_cloak_low.stl_id_0_copy_0", "base_id_1_copy_0"]);
    expect(t[0].center).toEqual([135.5, 135.993]);
    expect(t[0].polygon[0]).toEqual([64.2, 215.8]);
    expect(t[1].polygon).toHaveLength(4);
  });

  it("tırnaklı adı kaçışlarıyla çözer (boşluklu / tırnaklı adlar böyle yazılıyor)", () => {
    const t = excludeTanimlariniOku(
      'EXCLUDE_OBJECT_DEFINE NAME="Max\'s \\"Shroud\\" 2" CENTER=10,20 POLYGON=[[5,15],[15,15],[15,25],[5,25]]',
    );
    expect(t[0].name).toBe('Max\'s "Shroud" 2');
  });

  it("yorumun içindeki geçiş komut sayılmaz; aynı parça iki kez listelenmez", () => {
    const t = excludeTanimlariniOku([
      "; EXCLUDE_OBJECT_DEFINE NAME=yorum CENTER=1,1",
      "EXCLUDE_OBJECT_DEFINE NAME=Parca CENTER=10,10 POLYGON=[[9,9],[11,9],[11,11],[9,11]]",
      "EXCLUDE_OBJECT_DEFINE NAME=PARCA CENTER=10,10 POLYGON=[[9,9],[11,9],[11,11],[9,11]]",
    ].join("\n"));
    expect(t.map((x) => x.name)).toEqual(["Parca"]);
  });

  it("poligonu olmayan parçaya merkezin çevresinde kare çizer; merkezi de yoksa atlar", () => {
    const t = excludeTanimlariniOku([
      "EXCLUDE_OBJECT_DEFINE NAME=sadece_merkez CENTER=100,50",
      "EXCLUDE_OBJECT_DEFINE NAME=hicbir_sey",
    ].join("\n"));
    expect(t).toHaveLength(1);
    expect(t[0].polygon).toEqual([[95, 45], [105, 45], [105, 55], [95, 55]]);
  });

  it("tanım yoksa boş liste", () => {
    expect(excludeTanimlariniOku("G28\nG1 X10\n; printing object kup\n")).toEqual([]);
  });
});

/* ── U1: baskı başlayınca atlama (sahte Moonraker) ─────────────────────────── */

interface Sahte {
  /** Kaçıncı sorguda parça listesi belirsin (yazıcı dosyanın başını okuyana dek boş). */
  listeSorgusu: number;
  objects: string[];
  excluded: string[];
  scriptler: string[];
  sorgu: number;
  /** Yazıcı elindeki komutu (ısınma) bu kadar ms sonra bitirir; API komutu o zamana dek SIRADA. */
  mesgulMs: number;
  /** Komuta verilecek HTTP durumu (400 = Klipper reddetti). */
  scriptDurumu: number;
  redSatiri?: number;
  dosya: string;
  baslangic: number;
  durum: string;
}
let s: Sahte;

beforeEach(() => {
  vi.useFakeTimers();
  cihaz.enabled = true;
  clearMoonrakerPort();
  clearMoonrakerCaps();
  s = {
    listeSorgusu: 3, objects: ["KUP_ID_0_COPY_0", "SILINDIR_ID_1_COPY_0", "ÇIÇEK_ID_2"], excluded: [], scriptler: [], sorgu: 0,
    mesgulMs: 0, scriptDurumu: 200,
    dosya: "plaka.gcode", baslangic: 100, durum: "printing",
  };
  const json = (body: unknown) =>
    ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.pathname === "/printer/objects/query" && u.search.includes("exclude_object")) {
      s.sorgu++;
      const gorunur = s.sorgu >= s.listeSorgusu;
      return json({ result: { eventtime: 200, status: { print_stats: istatistik(), exclude_object: {
        objects: gorunur ? s.objects.map((name) => ({ name })) : [],
        excluded_objects: s.excluded,
      } } } });
    }
    if (u.pathname === "/printer/objects/query") {
      return json({ result: { status: { print_stats: { state: "printing" } } } });
    }
    if (u.pathname === "/printer/gcode/script") {
      const script = typeof init?.body === "string" ? (JSON.parse(init.body) as { script: string }).script : "";
      s.scriptler.push(script);
      const uygula = () => {
        if (s.scriptDurumu !== 200) {
          return { ok: false, status: s.scriptDurumu, json: async () => ({}), text: async () => "hata" } as unknown as Response;
        }
        for (const [i, satir] of script.split("\n").entries()) {
          if (s.redSatiri === i) return new Response("red", { status: 400 });
          const m = /^EXCLUDE_OBJECT NAME=(.+)$/.exec(satir);
          if (m) s.excluded.push(m[1].replace(/^"|"$/g, "").toUpperCase());
          const geri = /^EXCLUDE_OBJECT RESET=1 NAME=(.+)$/.exec(satir);
          if (geri) s.excluded = s.excluded.filter(ad => ad !== geri[1]);
        }
        return json({ result: "ok" });
      };
      if (s.mesgulMs <= 0) return uygula();
      // Klipper meşgul: komut elindeki iş bitince işlenir, yanıt ancak o zaman gelir. İstemci
      // isteği bıraksa da (zaman aşımı) komut yazıcıda yine uygulanır — gerçekte olduğu gibi.
      return new Promise<Response>((res, rej) => {
        setTimeout(() => res(uygula()), s.mesgulMs);
        init?.signal?.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")), { once: true });
      });
    }
    return json({ result: {} });
  }));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function bitir<T>(p: Promise<T>): Promise<T> {
  let sonuc: T | undefined;
  let hata: unknown;
  let bitti = false;
  void p.then((r) => { sonuc = r; bitti = true; }, (e) => { hata = e; bitti = true; });
  for (let i = 0; i < 400 && !bitti; i++) await vi.advanceTimersByTimeAsync(500);
  if (!bitti) throw new Error("bitmedi");
  if (hata) throw hata;
  return sonuc as T;
}

describe("U1'de baskı başlayınca seçilen parçalar atlanır", () => {
  it("liste yazıcıda belirene kadar bekler, sonra dosyadaki (küçük harfli) adla eşleyip iptal eder", async () => {
    const r = await bitir(moonrakerBaslangictaAtla("10.0.0.9", 7125, ["kup_id_0_copy_0"]));
    expect(r).toEqual({ atlanan: ["kup_id_0_copy_0"], bulunamayan: [], sirada: [] });
    // Komuta yazıcının KENDİ yazımı gider.
    expect(s.scriptler).toContain("EXCLUDE_OBJECT NAME=KUP_ID_0_COPY_0");
    expect(s.sorgu).toBeGreaterThanOrEqual(3);
  });

  it("birden çok parça; Türkçe karakterli ad da eşleşir", async () => {
    const r = await bitir(moonrakerBaslangictaAtla("10.0.0.9", 7125, ["silindir_id_1_copy_0", "çiçek_id_2"]));
    expect(r.bulunamayan).toEqual([]);
    expect(r.atlanan).toHaveLength(2);
    expect(s.excluded).toEqual(expect.arrayContaining(["SILINDIR_ID_1_COPY_0", "ÇIÇEK_ID_2"]));
  });

  it("yazıcıda olmayan parça raporlanır, diğerleri yine iptal edilir", async () => {
    const r = await bitir(moonrakerBaslangictaAtla("10.0.0.9", 7125, ["kup_id_0_copy_0", "yok_boyle_parca"], { azamiMs: 6000 }));
    expect(r.atlanan).toEqual(["kup_id_0_copy_0"]);
    expect(r.bulunamayan).toEqual(["yok_boyle_parca"]);
  });

  it("liste hiç belirmezse hiçbir komut gönderilmez, hepsi raporlanır", async () => {
    s.listeSorgusu = Number.POSITIVE_INFINITY;
    const r = await bitir(moonrakerBaslangictaAtla("10.0.0.9", 7125, ["kup_id_0_copy_0"], { azamiMs: 5000 }));
    expect(r).toEqual({ atlanan: [], bulunamayan: ["kup_id_0_copy_0"], sirada: [] });
    expect(s.scriptler).toEqual([]);
  });

  it("yazıcı ısınırken komut 25 sn SIRADA bekler — bu hata değil, parça iptal edilir (4 Ara 2026, U1 Alt)", async () => {
    s.mesgulMs = 25_000;
    const r = await bitir(moonrakerBaslangictaAtla("10.0.0.9", 7125, ["kup_id_0_copy_0"]));
    expect(r).toEqual({ atlanan: ["kup_id_0_copy_0"], bulunamayan: [], sirada: [] });
    expect(s.scriptler).toHaveLength(1); // yeniden gönderilmez
  });

  it("hazırlık teyit süresinden uzun sürerse parça SIRADA sayılır", async () => {
    s.mesgulMs = 10 * 60_000;
    const r = await bitir(moonrakerBaslangictaAtla("10.0.0.9", 7125, ["kup_id_0_copy_0"], { teyitMs: 20_000 }));
    expect(r).toEqual({ atlanan: [], bulunamayan: [], sirada: ["kup_id_0_copy_0"] });
  });

  it("yazıcı komutu REDDEDERSE parça iptal edilemedi sayılır", async () => {
    s.scriptDurumu = 400;
    const r = await bitir(moonrakerBaslangictaAtla("10.0.0.9", 7125, ["kup_id_0_copy_0"]));
    expect(r).toEqual({ atlanan: [], bulunamayan: ["kup_id_0_copy_0"], sirada: [] });
  });

  it("yazıcı 'tamam' deyip parçayı listeye KOYMAZSA iptal edilemedi sayılır (sessiz başarısızlık)", async () => {
    s.listeSorgusu = 1;
    // Komutu kabul et ama listeye yazma.
    const asil = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname === "/printer/gcode/script") {
        return { ok: true, status: 200, json: async () => ({}), text: async () => "ok" } as unknown as Response;
      }
      return asil(url as string, init);
    });
    const r = await bitir(moonrakerBaslangictaAtla("10.0.0.9", 7125, ["kup_id_0_copy_0"]));
    expect(r.bulunamayan).toEqual(["kup_id_0_copy_0"]);
  });
});

describe("baskı sırasında parça iptali (kart / telefon)", () => {
  beforeEach(() => { s.listeSorgusu = 1; });

  it("kafa değişimindeki ısınmada (~20 sn) komut sırada bekler, sonra iptal edilir — hata verilmez", async () => {
    s.mesgulMs = 20_000;
    await expect(bitir(moonrakerExcludeObject("10.0.0.9", 7125, "KUP_ID_0_COPY_0"))).resolves.toMatchObject({ verified: true });
    expect(s.excluded).toContain("KUP_ID_0_COPY_0");
  });

  it("yazıcı reddederse hata verilir", async () => {
    s.scriptDurumu = 400;
    await expect(bitir(moonrakerExcludeObject("10.0.0.9", 7125, "KUP_ID_0_COPY_0"))).rejects.toThrow("iptal edilemedi");
  });

  it("yazıcının listesinde olmayan ad hiç gönderilmez", async () => {
    await expect(bitir(moonrakerExcludeObject("10.0.0.9", 7125, "UYDURMA"))).rejects.toThrow("listesinde yok");
    expect(s.scriptler).toEqual([]);
  });
});

function istatistik() {
  return { filename: s.dosya, state: s.durum, total_duration: 200 - s.baslangic };
}

const host = "10.0.0.9";
const gorunum = () => moonrakerAtlamaGorunumu(host, 7125,
  parseStatus({ print_stats: istatistik(), exclude_object: { excluded_objects: s.excluded } }, 200));

function karttanIptal(jobKey?: string, objectNames?: string[]) {
  return komutGonder(new NextRequest("http://localhost/api/printers/test/action", {
    method: "POST", body: JSON.stringify({ action: "excludeObject", objectName: objectNames ? undefined : s.objects[0], objectNames, jobKey }),
  }), { params: Promise.resolve({ id: "test" }) });
}

it("aktarım sürerken yazıcı kartından aynı yazıcıya ikinci başlatmayı engeller", async () => {
  expect(tryAcquirePrintLock("test")).toBe(true);
  try {
    const res = await komutGonder(new NextRequest("http://localhost/api/printers/test/action", {
      method: "POST", body: JSON.stringify({ action: "start", filename: "parca.gcode" }),
    }), { params: Promise.resolve({ id: "test" }) });
    expect(res.status).toBe(409);
    expect(tryAcquirePrintLock("test")).toBe(false);
  } finally { releasePrintLock("test"); }
});

describe("U1 parça iptali teyidi ve baskı kimliği", () => {
  beforeEach(() => { s.listeSorgusu = 1; });

  it("iki farı tek seçimde, tek liste sorgusu ve tek ortak teyitle işler", async () => {
    s.dosya = "E30-Parçalar.gcode";
    s.objects = ["SOL_FAR", "SAG_FAR", "GOVDE"];
    const { jobKey } = await bitir(fetchMoonrakerParts(host, 7125));
    const once = s.sorgu;
    const yanit = await bitir(karttanIptal(jobKey, ["SOL_FAR", "SAG_FAR", "SOL_FAR"]));
    expect(yanit.status).toBe(200);
    expect((await yanit.json()).results).toEqual([
      { name: "SOL_FAR", durum: "atlandi" }, { name: "SAG_FAR", durum: "atlandi" },
    ]);
    expect(s.sorgu - once).toBe(2);
    expect(s.scriptler).toEqual(["EXCLUDE_OBJECT NAME=SOL_FAR\nEXCLUDE_OBJECT NAME=SAG_FAR"]);
  });

  it("geçersiz grup, değişen baskı ve son parçayı içeren seçim kısmen dahi iletilmez", async () => {
    s.dosya = "grup.gcode";
    s.objects = ["A", "B", "C"];
    const { jobKey } = await bitir(fetchMoonrakerParts(host, 7125));
    for (const adlar of [["A", "X"], ["A", "B", "C"]]) {
      expect((await bitir(karttanIptal(jobKey, adlar))).status).toBe(409);
    }
    s.baslangic++;
    expect((await bitir(karttanIptal(jobKey, ["A", "B"]))).status).toBe(409);
    expect(s.scriptler).toEqual([]);
  });

  it("ikinci satır reddedilirse ilkini yazıcıdan doğrular, grubu tekrar göndermez", async () => {
    s.dosya = "red-farlar.gcode";
    s.objects = ["SOL", "SAG", "ALT"];
    s.redSatiri = 1;
    const { jobKey } = await bitir(fetchMoonrakerParts(host, 7125));
    const r = await bitir(karttanIptal(jobKey, ["SOL", "SAG"]));
    expect((await r.json()).results).toEqual([{ name: "SOL", durum: "atlandi" }, { name: "SAG", durum: "red" }]);
    expect(s.scriptler).toHaveLength(1);
  });

  it("adında satır sonu bulunan parça varsa grubu hiç göndermez", async () => {
    s.dosya = "satir-farlar.gcode";
    s.objects = ["SOL", "SAG\nFAR", "ALT"];
    const { jobKey } = await bitir(fetchMoonrakerParts(host, 7125));
    const r = await bitir(karttanIptal(jobKey, ["SOL", "SAG\nFAR"]));
    expect(r.ok).toBe(false);
    expect(s.scriptler).toHaveLength(0);
  });

  it("kısmi sonuçta sıradaki komuta ikinci kez basmak yeniden göndermez", async () => {
    s.dosya = "bekleyen-farlar.gcode";
    s.objects = ["SOL", "SAG", "ALT"];
    s.excluded = ["SOL"];
    s.mesgulMs = 16_000;
    const { jobKey } = await bitir(fetchMoonrakerParts(host, 7125));
    const istek = () => bitir(karttanIptal(jobKey, ["SOL", "SAG"]));
    const yanit = await istek();
    expect(yanit.status).toBe(202);
    expect((await yanit.json()).results).toEqual([
      { name: "SOL", durum: "atlandi" }, { name: "SAG", durum: "sirada" },
    ]);
    expect((await istek()).status).toBe(202);
    expect((await bitir(karttanIptal(jobKey, ["ALT"]))).status).toBe(409);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(gorunum().pending).toEqual([]);
    expect(s.excluded).toEqual(["SOL", "SAG"]);
    expect(s.scriptler).toEqual(["EXCLUDE_OBJECT NAME=SAG"]);
  });

  it("kart API'sinde bekleyen komut 202, yazıcı teyidi 200 döner", async () => {
    const { jobKey } = await bitir(fetchMoonrakerParts(host, 7125));
    s.mesgulMs = 50_000;
    const yanit = await bitir(karttanIptal(jobKey));
    expect(yanit.status).toBe(202);
    expect(await yanit.json()).toEqual({ ok: true, bekliyor: true, verified: false });
    await vi.advanceTimersByTimeAsync(25_000);
    const tekrar = await bitir(karttanIptal(jobKey));
    expect(tekrar.status).toBe(200);
    expect(await tekrar.json()).toEqual({ ok: true, bekliyor: false, verified: true });
    expect(s.scriptler).toHaveLength(1);
  });

  it("iş kimliği olmadan veya cihaz devre dışıysa API komutu iletmez", async () => {
    expect((await bitir(karttanIptal())).status).toBe(409);
    cihaz.enabled = false;
    expect((await bitir(karttanIptal("eski"))).status).toBe(409);
    expect(s.sorgu).toBe(0);
    expect(s.scriptler).toEqual([]);
  });

  it("30. saniyede başarı bildirmez, 50. saniyedeki ret karta yansır", async () => {
    s.mesgulMs = 50_000;
    s.scriptDurumu = 400;
    const r = await bitir(moonrakerExcludeObject(host, 7125, s.objects[0]));
    expect(r).toMatchObject({ verified: false, bekliyor: true });
    expect(gorunum().pending).toEqual([s.objects[0]]);
    await vi.advanceTimersByTimeAsync(25_000);
    if (r.bekliyor) await expect(r.teyit).resolves.toBe("red");
    expect(gorunum()).toMatchObject({ pending: [], failed: [s.objects[0]] });
    expect(s.scriptler).toHaveLength(1);
    s.scriptDurumu = 200;
    s.mesgulMs = 0;
    await expect(bitir(moonrakerExcludeObject(host, 7125, s.objects[0]))).resolves.toMatchObject({ verified: true });
    expect(gorunum().failed).toEqual([]);
  });

  it("yanıtı kaybolan komutu tekrar göndermez ve başarı saymaz", async () => {
    const asil = vi.mocked(fetch).getMockImplementation()!;
    let komut = 0;
    vi.mocked(fetch).mockImplementation(async (url, init) => {
      if (new URL(String(url)).pathname === "/printer/gcode/script") {
        komut++;
        throw new Error("bağlantı koptu");
      }
      return asil(url, init);
    });
    for (let i = 0; i < 2; i++) {
      await expect(bitir(moonrakerExcludeObject(host, 7125, s.objects[0]))).rejects.toThrow("doğrulanamadı");
    }
    expect(komut).toBe(1);
    expect(gorunum().unconfirmed).toEqual([s.objects[0]]);
    s.excluded.push(s.objects[0]);
    expect(gorunum().unconfirmed).toEqual([]);
  });

  it("takip sorguları nesne poligonlarını tekrar istemez", async () => {
    s.mesgulMs = 5000;
    await bitir(moonrakerExcludeObject(host, 7125, s.objects[0]));
    const sorgular = vi.mocked(fetch).mock.calls.map(([url]) => new URL(String(url)).searchParams.get("exclude_object")).filter(Boolean);
    expect(sorgular[0]).toBe("objects,excluded_objects");
    expect(sorgular.length).toBeGreaterThan(1);
    expect(sorgular.slice(1).every(q => q === "excluded_objects")).toBe(true);
  });

  it("başlangıçta sıraya alınan istek, geç onaylanınca bekleyenlerden çıkar", async () => {
    s.mesgulMs = 70_000;
    const r = await bitir(moonrakerBaslangictaAtla(host, 7125, [s.objects[0]]));
    expect(r.sirada).toEqual([s.objects[0]]);
    expect(gorunum().pending).toEqual([s.objects[0]]);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(gorunum()).toMatchObject({ pending: [], failed: [] });
    expect(s.excluded).toEqual([s.objects[0]]);
  });

  it("son parçayı ve tüm parçaları atlayacak toplu isteği yazıcıya göndermez", async () => {
    s.excluded = s.objects.slice(1);
    await expect(bitir(moonrakerExcludeObject(host, 7125, s.objects[0]))).rejects.toThrow("Son parça");
    s.excluded = [];
    const r = await bitir(moonrakerBaslangictaAtla(host, 7125, s.objects));
    expect(r.bulunamayan).toEqual(s.objects);
    expect(s.scriptler).toEqual([]);
  });

  it("eşzamanlı istekler son parçayı tüketemez, sıradaki komut tekrar gitmez", async () => {
    s.objects = ["A", "B"];
    s.mesgulMs = 50_000;
    const sonuc = await bitir(Promise.allSettled(["A", "B", "A"].map(ad => moonrakerExcludeObject(host, 7125, ad))));
    expect(sonuc.filter(r => r.status === "rejected")).toHaveLength(1);
    expect(s.scriptler).toHaveLength(1);
    expect(gorunum().pending).toEqual(["A"]);
  });

  it("aynı dosya yeniden başlatıldığında eski seçim ve geç ret yeni işi etkilemez", async () => {
    const onceki = await bitir(fetchMoonrakerParts(host, 7125));
    expect(onceki.jobKey).toBeTruthy();
    s.mesgulMs = 50_000;
    s.scriptDurumu = 400;
    await bitir(moonrakerExcludeObject(host, 7125, s.objects[0], onceki.jobKey));
    s.baslangic += 50;
    await expect(bitir(moonrakerExcludeObject(host, 7125, s.objects[1], onceki.jobKey))).rejects.toThrow("Baskı değişti");
    await vi.advanceTimersByTimeAsync(25_000);
    expect(gorunum()).toMatchObject({ pending: [], failed: [] });
    expect(s.scriptler).toHaveLength(1);
  });

  it("başlangıçta önceki dosyanın parça listesiyle işlem yapmaz", async () => {
    const r = await bitir(moonrakerBaslangictaAtla(host, 7125, [s.objects[0]], { filename: "yeni.gcode", azamiMs: 3000 }));
    expect(r.bulunamayan).toEqual([s.objects[0]]);
    expect(s.scriptler).toEqual([]);
  });

  it("geri alma yalnız aynı baskıda ilgili parçayı açar, diğer iptalleri korur", async () => {
    const { jobKey } = await bitir(fetchMoonrakerParts(host, 7125));
    const [a, b] = s.objects;
    s.excluded = [b];
    await bitir(moonrakerExcludeObject(host, 7125, a, jobKey));
    await bitir(moonrakerUnexcludeObject(host, 7125, a, jobKey));
    expect(s.excluded).toEqual([b]);
    expect(s.scriptler).toEqual(["EXCLUDE_OBJECT NAME=" + a, "EXCLUDE_OBJECT RESET=1 NAME=" + a]);
    s.baslangic += 30;
    await expect(bitir(moonrakerUnexcludeObject(host, 7125, b, jobKey))).rejects.toThrow("Baskı değişti");
    expect(s.scriptler).toHaveLength(2);
  });

  it("baskı biterse takip sonlanır, yeni baskı başlasa da aynı komut tekrar gitmez", async () => {
    s.mesgulMs = 60_000;
    const r = await bitir(moonrakerExcludeObject(host, 7125, s.objects[0]));
    expect(r.bekliyor).toBe(true);
    s.durum = "complete";
    await vi.advanceTimersByTimeAsync(5000);
    if (r.bekliyor) await expect(r.teyit).resolves.toBe("belirsiz");
    const onceki = s.sorgu;
    s.baslangic += 35;
    s.durum = "printing";
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.sorgu).toBe(onceki);
    expect(s.scriptler).toHaveLength(1);
  });
});
