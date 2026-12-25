import { describe, expect, it } from "vitest";
import { hbKullanilirIlanlar, hbMagazaKapaliMi } from "./hepsiburada-ilan";

const ilan = (sku: string, over: Record<string, unknown> = {}) => ({
  merchantSku: sku,
  isLocked: false,
  isSuspended: false,
  isFrozen: false,
  deactivationReasons: [] as string[],
  ...over,
});
const skular = (l: { merchantSku: string }[]) => l.map((x) => x.merchantSku);

describe("Hepsiburada ilanlarından hangileri kullanılır", () => {
  it("mağaza açıkken: satışta + tükenen girer; kapalı, kilitli, donmuş, tek tek askıdaki girmez", () => {
    const liste = [
      ilan("SATISTA"),
      ilan("SATISTA2"),
      ilan("SATISTA3"),
      ilan("SATISTA4"),
      ilan("TUKENDI", { deactivationReasons: ["StockIsLessThanOrEqualToZero"] }),
      ilan("KAPALI", { deactivationReasons: ["ByMerchant"] }),
      ilan("KILITLI", { isLocked: true }),
      ilan("DONMUS", { isFrozen: true }),
      ilan("ASKIDA", { isSuspended: true }),
    ];
    expect(hbMagazaKapaliMi(liste)).toBe(false);
    expect(skular(hbKullanilirIlanlar(liste))).toEqual(["SATISTA", "SATISTA2", "SATISTA3", "SATISTA4", "TUKENDI"]);
  });

  /** 25 Ara 2026: 319 ilanın 319'u askıdaydı → liste boş, resimler ve fiyatlar bir ay geride. */
  it("mağaza kapalıyken hepsi askıda gelir; ilanlar yine kullanılır, tek tek kapatılan yine girmez", () => {
    const askida = (sku: string, neden: string) => ilan(sku, { isSuspended: true, deactivationReasons: [neden] });
    const liste = [
      askida("A", "ByMerchantSuspension"),
      askida("B", "ByMerchantSuspension"),
      askida("TUKENDI", "StockIsLessThanOrEqualToZero"),
      askida("KAPALI", "ByMerchant"),
    ];
    expect(hbMagazaKapaliMi(liste)).toBe(true);
    expect(skular(hbKullanilirIlanlar(liste))).toEqual(["A", "B", "TUKENDI"]);
  });

  it("boş liste mağaza kapalı demek değildir", () => {
    expect(hbMagazaKapaliMi([])).toBe(false);
    expect(hbKullanilirIlanlar([])).toEqual([]);
  });
});
