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

import { excludeTanimlariniOku } from "./exclude-object";
import { clearMoonrakerCaps, clearMoonrakerPort, moonrakerBaslangictaAtla, moonrakerExcludeObject } from "./moonraker";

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
}
let s: Sahte;

beforeEach(() => {
  vi.useFakeTimers();
  clearMoonrakerPort();
  clearMoonrakerCaps();
  s = {
    listeSorgusu: 3, objects: ["KUP_ID_0_COPY_0", "SILINDIR_ID_1_COPY_0", "ÇIÇEK_ID_2"], excluded: [], scriptler: [], sorgu: 0,
    mesgulMs: 0, scriptDurumu: 200,
  };
  const json = (body: unknown) =>
    ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.pathname === "/printer/objects/query" && u.search.includes("exclude_object")) {
      s.sorgu++;
      const gorunur = s.sorgu >= s.listeSorgusu;
      return json({ result: { status: { exclude_object: {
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
        const m = /^EXCLUDE_OBJECT NAME=(.+)$/.exec(script);
        if (m) s.excluded.push(m[1].replace(/^"|"$/g, "").toUpperCase());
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

  it("hazırlık teyit süresinden uzun sürerse parça SIRADA sayılır, uyarı nedeni olmaz", async () => {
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
    s.objects = ["KUP_ID_0_COPY_0"];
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
    await expect(bitir(moonrakerExcludeObject("10.0.0.9", 7125, "KUP_ID_0_COPY_0"))).resolves.toBeUndefined();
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
