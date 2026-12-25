import { describe, expect, it } from "vitest";
import { hbKategoriBulucu, hbKategoriOranlari } from "./hb-kategori-komisyon";

const katalog = [
  { merchantSku: "A1", barcode: "B1", kategori: "Askılıklar" },
  { merchantSku: "A2", barcode: "B2", kategori: "Askılıklar" },
  { merchantSku: "K1", barcode: "B3", kategori: "Kulaklık" },
  { merchantSku: "K2", barcode: "B4", kategori: "Kulaklık" },
  { merchantSku: "X", barcode: "B5", kategori: "" },
];
const ilan = (externalSku: string | null, commissionRate: number | null, barcode: string | null = null) => ({ externalSku, barcode, commissionRate });

describe("Hepsiburada komisyonu kategoriden", () => {
  const bul = hbKategoriBulucu(katalog);

  it("kategori stok koduyla, yoksa barkodla bulunur; bilinmeyen null", () => {
    expect(bul(ilan("A1", null))).toBe("Askılıklar");
    expect(bul(ilan(null, null, "B3"))).toBe("Kulaklık");
    expect(bul(ilan("X", null))).toBeNull();
    expect(bul(ilan("YOK", null, "YOK"))).toBeNull();
  });

  it("örnekleri aynı olan kategorinin oranı verilir", () => {
    expect([...hbKategoriOranlari([ilan("A1", 0.22), ilan("A2", 0.22), ilan("K1", 0.15)], bul)]).toEqual([
      ["Askılıklar", 0.22],
      ["Kulaklık", 0.15],
    ]);
  });

  it("aynı kategoride farklı oran varsa tahmin yapılmaz; boş ve bozuk oran örnek sayılmaz", () => {
    const o = hbKategoriOranlari([ilan("A1", 0.22), ilan("A2", 0.17), ilan("K1", null), ilan("K2", 0)], bul);
    expect(o.size).toBe(0);
  });
});
