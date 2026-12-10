import { describe, expect, it } from "vitest";
import { baslatmaKarari, bitisBeklemesiMs, BITIS_SONRASI_BEKLEME_MS, gercektenBasladiMi, isBittiMi } from "./bambu-baslatma";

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

describe("biter bitmez gönderilen iş (10 Ara 2026, A2L)", () => {
  it("bitiş geçişi yalnız çalışan işten bitmiş/durmuş/boş duruma", () => {
    expect(isBittiMi("RUNNING", "FINISH")).toBe(true);
    expect(isBittiMi("PREPARE", "FAILED")).toBe(true);
    expect(isBittiMi("PAUSE", "IDLE")).toBe(true);
    expect(isBittiMi("FINISH", "FINISH")).toBe(false);
    expect(isBittiMi("IDLE", "PREPARE")).toBe(false);
    expect(isBittiMi(undefined, "FINISH")).toBe(false); // uygulama açılırken zaten bitmiş → bekleme yok
  });

  it("bitişten sonra 60 sn beklenir, bitiş görülmediyse hiç beklenmez", () => {
    const t = 1_000_000;
    expect(bitisBeklemesiMs(null, t)).toBe(0);
    expect(bitisBeklemesiMs(t, t)).toBe(BITIS_SONRASI_BEKLEME_MS);
    expect(bitisBeklemesiMs(t, t + 45_000)).toBe(15_000);
    expect(bitisBeklemesiMs(t, t + 90_000)).toBe(0);
  });

  it("hazırlıkta takılan iş başlamış SAYILMAZ (ölçülen: PREPARE, tabla hedefi 0, nozul hedefi 75)", () => {
    expect(gercektenBasladiMi({ gcodeState: "PREPARE", bedTarget: 0, nozzleTarget: 75 })).toBe(false);
    expect(gercektenBasladiMi({ gcodeState: "PREPARE", bedTarget: 0, nozzleTarget: 38 })).toBe(false);
  });

  it("tabla ısınmaya başladıysa ya da baskı sürüyorsa başlamıştır", () => {
    expect(gercektenBasladiMi({ gcodeState: "PREPARE", bedTarget: 65, nozzleTarget: 0 })).toBe(true);
    expect(gercektenBasladiMi({ gcodeState: "PREPARE", bedTarget: 0, nozzleTarget: 220 })).toBe(true);
    expect(gercektenBasladiMi({ gcodeState: "RUNNING", bedTarget: 0, nozzleTarget: 0 })).toBe(true);
  });
});
