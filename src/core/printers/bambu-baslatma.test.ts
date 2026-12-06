import { describe, expect, it } from "vitest";
import { baslatmaKarari } from "./bambu-baslatma";

const r = (gcodeState: string | null, printError: number | null = 0) => ({ gcodeState, printError });

describe("Bambu baskı başladı mı", () => {
  it("6 Ara 2026, A1 Eski: önceki baskı durdurulmuşken komuttan sonraki bayat FAILED red DEĞİL", () => {
    expect(baslatmaKarari(r("FAILED"), r("FAILED"))).toBe("bekle");
    expect(baslatmaKarari(r("failed"), r("FAILED", null))).toBe("bekle");
    expect(baslatmaKarari(r("FAILED"), r("PREPARE"))).toBe("basladi");
    expect(baslatmaKarari(r("FAILED"), r("RUNNING"))).toBe("basladi");
  });

  it("boşta / bitmiş yazıcı FAILED'a geçerse yazıcı reddetti", () => {
    expect(baslatmaKarari(r("IDLE"), r("FAILED"))).toBe("red");
    expect(baslatmaKarari(r("FINISH"), r("FAILED"))).toBe("red");
    expect(baslatmaKarari(r(null, null), r("FAILED"))).toBe("red");
  });

  it("komuttan önce de duran hata kodu bu işin reddi değil; YENİ hata kodu red", () => {
    const X = 0x0300400c;
    expect(baslatmaKarari(r("FAILED", X), r("FAILED", X))).toBe("bekle");
    expect(baslatmaKarari(r("FAILED", X), r("RUNNING", X))).toBe("basladi");
    expect(baslatmaKarari(r("FAILED", X), r("FAILED", 0x07008011))).toBe("red");
    expect(baslatmaKarari(r("IDLE"), r("PREPARE", 0x07008011))).toBe("red");
  });

  it("henüz değişmeyen durum beklenir", () => {
    expect(baslatmaKarari(r("IDLE"), r("IDLE"))).toBe("bekle");
    expect(baslatmaKarari(r("FINISH"), r("FINISH"))).toBe("bekle");
    expect(baslatmaKarari(r("IDLE"), r(null, null))).toBe("bekle");
    expect(baslatmaKarari(r("IDLE"), r("SLICING"))).toBe("basladi");
  });
});
