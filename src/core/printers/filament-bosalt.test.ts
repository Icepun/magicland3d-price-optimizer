/**
 * U1 FİLAMENT BOŞALTMA — bilgisayardan.
 *
 * Kilitlenen davranışlar:
 *   • Her kafa TEK komutla boşaltılır (STAGE yok). 9 Kas 2026'da sahada: iki adımlı akışta
 *     kafa "çekmeye hazır" olunca yazıcı ekranı "doing"i kendisi de gönderdi, ikinci komut
 *     "durum uyuşmazlığı" verip akışı durdurdu. Tek adımda o ara durum hiç oluşmuyor.
 *   • Sıra: START → her kafa → STOP. Kafa ve sıradakiler BOŞALTMA ısısına önceden çıkarılır
 *     (28 Ara 2026: yazıcının kendi ön ısıtması 130 °C'de kalıyordu, kafa başına ~20 sn boşa).
 *   • Filament türü bilinmiyorsa yazıcının kendi komutu kullanılır.
 *   • İlerleme kanalın kendi durumundan: ısınırken sıcaklık, "unload_doing"de geri çekme.
 *   • Komut hata döndü ama kafa boşaldıysa (başka istemci aynı adımı da gönderdi) BAŞARI sayılır.
 *   • Gerçek hatada yarım kafa iptal edilir ve STOP YİNE gönderilir (ısıtıcılar açık kalmasın).
 *   • Baskı sürerken hiç komut gönderilmez.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMoonrakerCaps, clearMoonrakerPort, moonrakerFilamentBosalt, type BosaltmaOlayi } from "./moonraker";

/** Dakikalar süren akış sahte saatle ilerletilir. */
async function bosalt(...a: Parameters<typeof moonrakerFilamentBosalt>): Promise<void> {
  vi.useFakeTimers();
  try {
    let bitti = false;
    const is = moonrakerFilamentBosalt(...a).finally(() => { bitti = true; });
    is.catch(() => {});
    for (let i = 0; i < 600 && !bitti; i++) await vi.advanceTimersByTimeAsync(100);
    await is;
  } finally {
    vi.useRealTimers();
  }
}

let scriptler: string[];
let durum: string;
/** Bu metni içeren komut HTTP hatası döner. */
let dusecek: string | null;
/** Düşen komutta kafa yine de boşalmış olsun mu (başka istemcinin aynı adımı yaptığı durum). */
let dusseDeBosalt: boolean;
let kanallar: Record<number, string>;
let turler: string[];
let sicakliklar: Record<number, number>;
/** Yazıcı doğrudan komutu tanımıyor (hemen reddeder). */
let dogrudanYok: boolean;
/** Besleyicideki filament sayacı; `takili` kafanın filamenti komuta rağmen yürümez. */
let sayac: number;
let takili: number | null;
/** Takılı kafanın hızlı çekişte yürüdüğü sayım (1 sayım = 2,6 mm). */
let takiliSayim: number;
/** Yazıcının yanıt geçmişi (Moonraker `gcode_store`). */
let gecmis: { message: string; time: number }[];
let saat: number;

beforeEach(() => {
  clearMoonrakerPort();
  clearMoonrakerCaps();
  scriptler = [];
  durum = "standby";
  dusecek = null;
  dusseDeBosalt = false;
  turler = ["PLA", "PLA", "PLA", "PLA"];
  sicakliklar = {};
  dogrudanYok = false;
  sayac = 75_652;
  takili = null;
  takiliSayim = 10;
  gecmis = [{ message: "// rpm: 0\n// cnt: 1\n// rpm2: 0\n// cnt2: 1", time: 5 }]; // eski ölçüm karışmamalı
  saat = 10;
  kanallar = { 0: "load_finish", 1: "load_finish", 2: "load_finish", 3: "load_finish" };
  const json = (body: unknown, ok = true) =>
    ({ ok, status: ok ? 200 : 400, json: async () => body, text: async () => JSON.stringify(body) }) as unknown as Response;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(String(url));
    if (u.pathname === "/printer/objects/query") {
      if (u.search.includes("print_task_config=filament_type")) {
        const kafa = (n: number) => ({ temperature: sicakliklar[n] ?? 25, nozzle_volume_type: "standard", nozzle_diameter: 0.4 });
        return json({ result: { status: {
          print_task_config: { filament_type: turler },
          extruder: kafa(0), extruder1: kafa(1), extruder2: kafa(2), extruder3: kafa(3),
        } } });
      }
      if (u.search.includes("filament_feed")) {
        const kanal = (n: number) => ({ channel_state: kanallar[n], channel_error: "ok" });
        const nesne = /&(extruder\d?)=temperature/.exec(u.search)?.[1] ?? "extruder";
        return json({ result: { status: {
          "filament_feed left": { extruder0: kanal(0), extruder1: kanal(1) },
          "filament_feed right": { extruder2: kanal(2), extruder3: kanal(3) },
          [nesne]: { temperature: 180, target: 250 },
        } } });
      }
      return json({ result: { status: {
        print_stats: { state: durum, filename: null, print_duration: 0, info: {} },
        virtual_sdcard: { progress: 0 },
        extruder: { temperature: 25, target: 0 },
        heater_bed: { temperature: 24, target: 0 },
      } } });
    }
    if (u.pathname === "/printer/gcode/script") {
      const script = typeof init?.body === "string" ? (JSON.parse(init.body) as { script: string }).script : "";
      scriptler.push(script);
      const kafa = Number(/EXTRUDER=(\d)/.exec(script)?.[1] ?? -1);
      const yaz = (message: string) => gecmis.push({ message, time: ++saat });
      const sayacYaz = () => yaz(`// rpm: 0\n// cnt: ${sayac}\n// rpm2: 0\n// cnt2: ${sayac + 5}`);
      if (script.includes("G1 E-35 F3300")) { // hızlı çekme: sayaç → çekiş → sayaç
        if (dusecek && script.includes(dusecek)) return json({ error: { message: "[feed] fail" } }, false);
        const cekilen = Number(/MODULE=(\w+) CHANNEL=(\d)/.exec(script)?.slice(1).join("") === "left0" ? 1 : 2);
        sayac += 11; // itiş
        sayacYaz();
        sayac += cekilen === takili ? takiliSayim : 16;
        sayacYaz();
        return json({ result: "ok" });
      }
      if (script.startsWith("FEED_WHEEL_TACH") && dusecek !== "FEED_WHEEL_TACH") sayacYaz();
      if (dogrudanYok && /AUTO_FEEDING EXTRUDER=/.test(script)) return json({ error: { message: "unknown" } }, false);
      if (/(ACTION=DOING|AUTO_FEEDING) EXTRUDER=/.test(script)) {
        // Yazıcıdaki gibi: önce ısınma, sonra geri çekme — kanal durumu ilerler.
        kanallar[kafa] = "unload_heating";
        await new Promise((r) => setTimeout(r, 1300));
        kanallar[kafa] = "unload_doing";
        await new Promise((r) => setTimeout(r, 1300));
        if (dusecek && script.includes(dusecek)) {
          kanallar[kafa] = dusseDeBosalt ? "unload_finish" : "unload_fail";
          return json({ error: { message: "[feed] fail" } }, false);
        }
        kanallar[kafa] = "unload_finish";
        if (kafa !== takili) sayac += 66;
        for (let n = 0; n < 60; n++) yaz("B:45.4 /0.0 T1:78.2 /250.0");
      }
      if (dusecek && script.includes(dusecek)) return json({ error: { message: "[feed] fail" } }, false);
      return json({ result: "ok" });
    }
    if (u.pathname === "/server/gcode_store") {
      return json({ result: { gcode_store: gecmis.slice(-Number(u.searchParams.get("count"))) } });
    }
    return json({ result: {} });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("U1 filament boşaltma", () => {
  it("tek kafa: tek komut, ilerleme (ısınma → geri çekme → bitti) ve sonunda STOP", async () => {
    const olaylar: BosaltmaOlayi[] = [];
    await bosalt("10.0.0.7", 7125, [2], (o) => olaylar.push(o));
    expect(scriptler).toEqual([
      "AUTO_FEEDING_BATCH ACTION=START",
      "M104 S250 T2 A0\nAUTO_FEEDING EXTRUDER=2 UNLOAD=1",
      "AUTO_FEEDING_BATCH ACTION=STOP",
    ]);
    // İki adımlı akışın komutları ASLA gönderilmez (ekranla çakışıyordu).
    expect(scriptler.some((s) => s.includes("STAGE=prepare") || s.includes("STAGE=doing"))).toBe(false);
    expect(olaylar.some((o) => o.asama === "isiniyor" && o.sicaklik === 180 && o.hedef === 250)).toBe(true);
    expect(olaylar.map((o) => o.asama).filter((a) => a !== "isiniyor")).toEqual(["cekiliyor", "bitti"]);
  });

  it("birden çok kafa: sırayla, sıradaki kafa önceden ısıtılır; tekrar eden/geçersiz kafa elenir", async () => {
    await bosalt("10.0.0.7", 7125, [2, 1, 2, 9], () => {});
    expect(scriptler).toEqual([
      "AUTO_FEEDING_BATCH ACTION=START",
      "M104 S250 T1 A0\nM104 S250 T2 A0\nAUTO_FEEDING EXTRUDER=1 UNLOAD=1",
      "M104 S250 T2 A0\nAUTO_FEEDING EXTRUDER=2 UNLOAD=1",
      "AUTO_FEEDING_BATCH ACTION=STOP",
    ]);
  });

  it("yazıcı doğrudan komutu hemen reddederse kendi akışıyla bir kez denenir", async () => {
    dogrudanYok = true;
    await bosalt("10.0.0.7", 7125, [0], () => {});
    expect(scriptler).toContain("AUTO_FEEDING_BATCH ACTION=DOING EXTRUDER=0 UNLOAD=1");
    expect(kanallar[0]).toBe("unload_finish");
  });

  it("vazgeçilince süren kafa biter, sıradakine geçilmez, ısıtıcılar kapatılır", async () => {
    let dur = false;
    const olaylar: BosaltmaOlayi[] = [];
    await bosalt("10.0.0.7", 7125, [0, 1], (o) => { olaylar.push(o); dur = true; }, () => dur);
    expect(olaylar.filter((o) => o.asama === "bitti").map((o) => o.kafa)).toEqual([0]);
    expect(scriptler.some((s) => s.includes("EXTRUDER=1"))).toBe(false);
    expect(scriptler.at(-1)).toBe("AUTO_FEEDING_BATCH ACTION=STOP");
  });

  it("komut hata döndü ama kafa boşaldıysa başarı sayılır ve sonraki kafaya geçilir", async () => {
    dusecek = "AUTO_FEEDING EXTRUDER=1";
    dusseDeBosalt = true;
    const olaylar: BosaltmaOlayi[] = [];
    await bosalt("10.0.0.7", 7125, [1, 2], (o) => olaylar.push(o));
    expect(scriptler.some((s) => s.includes("AUTO_FEEDING EXTRUDER=2"))).toBe(true);
    expect(scriptler.some((s) => s.includes("STAGE=cancel"))).toBe(false);
    expect(olaylar.filter((o) => o.asama === "bitti").map((o) => o.kafa)).toEqual([1, 2]);
  });

  it("gerçek hatada yarım kafa iptal edilir, sonraki kafaya geçilmez ve STOP yine gönderilir", async () => {
    dusecek = "AUTO_FEEDING EXTRUDER=1";
    await expect(bosalt("10.0.0.7", 7125, [1, 3], () => {})).rejects.toThrow(/boşaltılamadı/);
    expect(scriptler.slice(-2)).toEqual([
      "AUTO_FEEDING_BATCH ACTION=DOING STAGE=cancel EXTRUDER=1 UNLOAD=1",
      "AUTO_FEEDING_BATCH ACTION=STOP",
    ]);
    expect(scriptler.some((s) => s.includes("EXTRUDER=3"))).toBe(false);
  });

  it("baskı sürerken hiç komut gönderilmez", async () => {
    durum = "printing";
    // Ayrı adres: durum yazıcı başına birkaç saniye önbellekte tutuluyor (önceki testin "boşta"sı).
    await expect(bosalt("10.0.0.99", 7125, [0], () => {})).rejects.toThrow(/meşgul/);
    expect(scriptler).toEqual([]);
  });

  it("filamentin gerçekten kaç mm yürüdüğü ölçülür: yazıcı 'bitti' dese de takılı kalan 0 çıkar", async () => {
    takili = 1;
    const olcumler: unknown[] = [];
    await bosalt("10.0.0.7", 7125, [1, 2], () => {}, () => false, { olcum: (o) => olcumler.push(o) });
    expect(olcumler).toEqual([{ kafa: 1, hizli: false, mm: 0 }, { kafa: 2, hizli: false, mm: 173 }]);
  });

  describe("hızlı çekme", () => {
    const sicak = () => { turler = ["PLA", "PLA", "PLA", "PLA"]; };
    it("filament geldiyse yazıcının yöntemi hiç çalışmaz, kafa temizlenip kapanır", async () => {
      sicak();
      const olcumler: unknown[] = [];
      const olaylar: BosaltmaOlayi[] = [];
      await bosalt("10.0.0.7", 7125, [1, 2], (o) => olaylar.push(o), () => false, { hizli: true, olcum: (o) => olcumler.push(o) });
      expect(olcumler).toEqual([{ kafa: 1, hizli: true, mm: 42, takildi: false }, { kafa: 2, hizli: true, mm: 42, takildi: false }]);
      expect(scriptler.filter((s) => /AUTO_FEEDING EXTRUDER=\d UNLOAD=1$/m.test(s))).toEqual([]);
      expect(scriptler.filter((s) => s.endsWith("STAGE=cancel"))).toHaveLength(2);
      expect(olaylar.filter((o) => o.asama === "bitti").map((o) => o.kafa)).toEqual([1, 2]);
    });

    it("takılan kafa kendiliğinden yazıcının yöntemiyle çekilir, diğerleri hızlı kalır", async () => {
      sicak();
      takili = 1;
      const olcumler: { kafa: number; hizli: boolean; mm: number | null }[] = [];
      const olaylar: BosaltmaOlayi[] = [];
      await bosalt("10.0.0.7", 7125, [1, 2], (o) => olaylar.push(o), () => false, { hizli: true, olcum: (o) => olcumler.push(o) });
      expect(olcumler.map((o) => [o.kafa, o.hizli, o.mm])).toEqual([[1, true, 26], [1, false, 0], [2, true, 42]]);
      expect(olaylar).toContainEqual({ asama: "cekiliyor", kafa: 1, yeniden: true });
      // Takılan kafa soğutulmadan yeniden çekilir (arada yalnız sayaç okunur).
      const i = scriptler.findIndex((s) => s.includes("G1 E-35 F3300"));
      expect(scriptler.slice(i + 1, i + 3).join("\n")).toMatch(/AUTO_FEEDING EXTRUDER=1 UNLOAD=1/);
    });

    it("sınırın altında kalan (37 mm) yeniden çekilir, sahada çıkan mesafe (42 mm) çekilmez", async () => {
      sicak();
      takili = 1;
      takiliSayim = 14;
      const olcumler: { kafa: number; hizli: boolean; mm: number | null }[] = [];
      await bosalt("10.0.0.7", 7125, [1, 2], () => {}, () => false, { hizli: true, olcum: (o) => olcumler.push(o) });
      expect(olcumler.filter((o) => o.hizli).map((o) => o.mm)).toEqual([37, 42]);
      expect(olcumler.filter((o) => !o.hizli).map((o) => o.kafa)).toEqual([1]);
    });

    it("ölçülemeyen ya da reddedilen hızlı çekiş başarı sayılmaz", async () => {
      sicak();
      dusecek = "G1 E-35 F3300";
      await bosalt("10.0.0.7", 7125, [1], () => {}, () => false, { hizli: true });
      expect(scriptler.some((s) => /AUTO_FEEDING EXTRUDER=1 UNLOAD=1$/m.test(s))).toBe(true);
    });
  });

  it("sayaç okunamazsa boşaltma yine tamamlanır", async () => {
    dusecek = "FEED_WHEEL_TACH";
    const olcumler: { mm: number | null }[] = [];
    await bosalt("10.0.0.7", 7125, [1], () => {}, () => false, { olcum: (o) => olcumler.push(o) });
    expect(olcumler.map((o) => o.mm)).toEqual([null]);
    expect(scriptler.at(-1)).toBe("AUTO_FEEDING_BATCH ACTION=STOP");
  });

  it("kafa seçilmediyse başlamaz", async () => {
    await expect(bosalt("10.0.0.7", 7125, [], () => {})).rejects.toThrow(/seçilmedi/);
    expect(scriptler).toEqual([]);
  });
});
