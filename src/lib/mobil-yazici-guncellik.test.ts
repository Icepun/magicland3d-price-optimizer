import { describe, expect, it } from "vitest";
import {
  kalanBaskiSn, komutHedefiGuncel, satirBayatMi, yaziciCanli,
} from "../../mobile/src/lib/yazici-tazelik";

const now = Date.UTC(2026, 11, 17, 12);
const once = (ms: number) => new Date(now - ms).toISOString();
const kart = {
  printerConfigId: "a2l", online: 1, status: "printing", etaSec: 300, updatedAt: once(20_000),
  currentFilename: "E30.gcode", detay: { controlJobKey: "is1", partJobKey: "tab1" },
};

describe("Atölye, Yazıcılar ve onay penceresi", () => {
  it("beş yazıcıdan yalnız güncel olanlar canlı sayılır", () => {
    const yazicilar = [kart, { ...kart, updatedAt: once(90_000) }, { ...kart, updatedAt: once(90_001) },
      { ...kart, online: 0 }, { ...kart, status: "offline" }];
    expect(yazicilar.map(y => yaziciCanli(y, now))).toEqual([true, true, false, false, false]);
    expect(yazicilar.map(y => kalanBaskiSn(y, now))).toEqual([280, 210, null, null, null]);
  });

  it.each(["", "tarihsiz", once(-90_001)])("eksik veya tutarsız tarih canlı sayılmaz (%s)", updatedAt => {
    expect(satirBayatMi(updatedAt, now)).toBe(true);
    expect(komutHedefiGuncel(kart, { ...kart, updatedAt }, "cancel", now)).toBe(false);
  });

  it("duraklatma sırasında sayaç azalmaz, biten işte eski süre gösterilmez", () => {
    expect(kalanBaskiSn({ ...kart, status: "paused" }, now)).toBe(300);
    expect(kalanBaskiSn({ ...kart, status: "finished" }, now)).toBeNull();
    expect(kalanBaskiSn({ ...kart, etaSec: 5 }, now)).toBe(0);
    expect(kalanBaskiSn({ ...kart, etaSec: null }, now)).toBeNull();
  });

  it("iptal onayı açıkken değişen iş, silinen cihaz ve eskimiş satır için komut üretmez", () => {
    expect(komutHedefiGuncel(kart, kart, "cancel", now)).toBe(true);
    expect(komutHedefiGuncel(kart, kart, "cancel", now + 71_000)).toBe(false);
    expect(komutHedefiGuncel(kart, undefined, "cancel", now)).toBe(false);
    expect(komutHedefiGuncel(kart, { ...kart, detay: { controlJobKey: "is2" } }, "cancel", now)).toBe(false);
    expect(komutHedefiGuncel(kart, { ...kart, currentFilename: "diger" }, "cancel", now)).toBe(false);
    expect(komutHedefiGuncel(kart, { ...kart, detay: { ...kart.detay, partJobKey: "tab2" } }, "exclude", now)).toBe(false);
    expect(komutHedefiGuncel(kart, kart, "exclude", now)).toBe(true);
  });

  it("başlatma yalnız güncel ve hazır yazıcıda, devam yalnız duraklatılmış işte", () => {
    const hazir = { ...kart, status: "idle" };
    expect(komutHedefiGuncel(kart, hazir, "start", now)).toBe(true);
    expect(komutHedefiGuncel(kart, hazir, "start", now + 100_000)).toBe(false);
    expect(komutHedefiGuncel(kart, kart, "start", now)).toBe(false);
    expect(komutHedefiGuncel(kart, kart, "resume", now)).toBe(false);
    expect(komutHedefiGuncel(kart, { ...kart, status: "paused" }, "resume", now)).toBe(true);
    expect(komutHedefiGuncel(kart, { ...kart, status: "paused" }, "pause", now)).toBe(false);
  });
});
