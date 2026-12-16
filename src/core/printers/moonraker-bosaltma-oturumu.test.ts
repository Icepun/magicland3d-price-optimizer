/**
 * YARIM KALAN FİLAMENT BOŞALTMA OTURUMU baskıyı kilitlemesin.
 *
 * 8 Ara 2026, U1 Alt: boşaltmanın ortasında uygulama güncelleme için kapandı → `AUTO_FEEDING_BATCH
 * ACTION=STOP` gitmedi, makronun `doing` değişkeni true kaldı ve yazıcı her başlatmayı
 * "auto feeding batch is in progress, cannot start print!" diye reddetti.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bosaltmaOturumuKarari, moonrakerStartExisting, yarimBosaltmayiKapat } from "./moonraker";

const kanal = (durum: string, eylem = durum) => ({ channel_state: durum, channel_action_state: eylem });

function durumu(doing: boolean, anaDurum: number | undefined, kanallar: Record<string, unknown> = {}) {
  return {
    "gcode_macro AUTO_FEEDING_BATCH": { doing },
    ...(anaDurum === undefined ? {} : { machine_state_manager: { main_state: anaDurum, action_code: 0 } }),
    "filament_feed left": {
      extruder0: kanal("load_finish"),
      extruder1: kanal("preload_finish", "unload_finish"),
      ...kanallar,
    },
    "filament_feed right": { extruder2: kanal("preload_finish", "unload_finish"), extruder3: kanal("load_finish") },
  };
}

describe("bosaltmaOturumuKarari", () => {
  it("oturum yoksa temiz", () => {
    expect(bosaltmaOturumuKarari(durumu(false, 0))).toBe("temiz");
    expect(bosaltmaOturumuKarari({})).toBe("temiz");
    expect(bosaltmaOturumuKarari(null)).toBe("temiz");
  });

  it("sahadaki durum (oturum açık, yazıcı boşta, kanallar bitmiş) → yarim", () => {
    expect(bosaltmaOturumuKarari(durumu(true, 0))).toBe("yarim");
  });

  it("ana durum IDLE değilse ya da bilinmiyorsa → suruyor", () => {
    expect(bosaltmaOturumuKarari(durumu(true, 7))).toBe("suruyor");
    expect(bosaltmaOturumuKarari(durumu(true, undefined))).toBe("suruyor");
  });

  it("bir kanal ısınıyor/çekiyorsa → suruyor", () => {
    for (const s of ["unload_heating", "unload_doing", "unload_heat_finish", "unload_prepare"]) {
      expect(bosaltmaOturumuKarari(durumu(true, 0, { extruder1: kanal(s) }))).toBe("suruyor");
    }
  });
});

/** Sahte U1: objects/query yanıtı `yanit`, script çağrıları kaydedilir. */
let yanit: Record<string, unknown>;
let scriptler: string[];
let scriptYaniti: { status: number; govde: string };
let sorguDusur: boolean;

function jsonRes(body: unknown, status = 200): Response {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text } as unknown as Response;
}

beforeEach(() => {
  scriptler = [];
  sorguDusur = false;
  scriptYaniti = { status: 200, govde: JSON.stringify({ result: "ok" }) };
  yanit = durumu(true, 0);
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const u = decodeURIComponent(String(url));
    if (u.includes("/printer/gcode/script")) {
      const script = JSON.parse(String(init?.body ?? "{}")).script as string;
      scriptler.push(script);
      if (script === "AUTO_FEEDING_BATCH ACTION=STOP") {
        (yanit["gcode_macro AUTO_FEEDING_BATCH"] as { doing: boolean }).doing = false;
        return jsonRes({ result: "ok" });
      }
      return jsonRes(scriptYaniti.govde, scriptYaniti.status);
    }
    if (u.includes("/server/files/metadata")) return jsonRes({ result: { filament_type: "PLA;PLA", size: 10 } });
    if (u.includes("/printer/objects/query")) {
      if (sorguDusur && u.includes("AUTO_FEEDING_BATCH")) throw new Error("ağ yok");
      return jsonRes({ result: { status: { ...yanit, print_stats: { state: "standby", filename: "" }, webhooks: { state: "ready" } } } });
    }
    return jsonRes({ result: {} });
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("yarimBosaltmayiKapat", () => {
  it("yarım oturum iki okumada da yarımsa STOP gönderir", async () => {
    await expect(yarimBosaltmayiKapat("10.0.0.2", 80, { teyitMs: 0 })).resolves.toBe(true);
    expect(scriptler).toEqual(["AUTO_FEEDING_BATCH ACTION=STOP"]);
  });

  it("temizse hiçbir komut göndermez", async () => {
    yanit = durumu(false, 0);
    await expect(yarimBosaltmayiKapat("10.0.0.2", 80, { teyitMs: 0 })).resolves.toBe(false);
    expect(scriptler).toEqual([]);
  });

  it("boşaltma gerçekten sürüyorsa açık mesajla durur, STOP GÖNDERMEZ", async () => {
    yanit = durumu(true, 0, { extruder1: kanal("unload_doing") });
    await expect(yarimBosaltmayiKapat("10.0.0.2", 80, { teyitMs: 0 })).rejects.toThrow(/boşaltma sürüyor/);
    expect(scriptler).toEqual([]);
  });

  it("durum okunamazsa engel saymaz", async () => {
    sorguDusur = true;
    await expect(yarimBosaltmayiKapat("10.0.0.2", 80, { teyitMs: 0 })).resolves.toBe(false);
    expect(scriptler).toEqual([]);
  });
});

describe("Snapmaker başlatma", () => {
  it("U1 ön kontrolü sırasında uyanırsa boşaltma veya başlatma komutu göndermez", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const kontrol = expect(moonrakerStartExisting("u1.invalid", 80, "E30.gcode", "snapmaker"))
        .rejects.toThrow(/uyku/);
      await vi.advanceTimersByTimeAsync(500);
      vi.stubGlobal("__MLHUB_POWER_GEN__", 2);
      await vi.runAllTimersAsync();
      await kontrol;
      expect(scriptler).toHaveLength(0);
    } finally { vi.useRealTimers(); }
  });

  it("yarım oturumu kapatıp SONRA baskıyı başlatır", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const is = moonrakerStartExisting("10.0.0.2", 80, "Minions.gcode", "snapmaker");
      await vi.runAllTimersAsync();
      await is;
    } finally {
      vi.useRealTimers();
    }
    expect(scriptler[0]).toBe("AUTO_FEEDING_BATCH ACTION=STOP");
    expect(scriptler[1]).toMatch(/^SDCARD_PRINT_FILE_WITH_PARAMETERS FILENAME="Minions\.gcode"/);
  });

  it("yazıcı yine de reddederse ham İngilizce değil anlaşılır mesaj", async () => {
    yanit = durumu(false, 0);
    scriptYaniti = { status: 400, govde: '{"error":{"message":"!! auto feeding batch is in progress, cannot start print!"}}' };
    await expect(moonrakerStartExisting("10.0.0.2", 80, "Minions.gcode", "snapmaker")).rejects.toThrow(
      "Yazıcıda filament boşaltma sürüyor — bitince tekrar başlat.",
    );
  });
});
