import { describe, expect, it } from "vitest";
import { bosaltmaIsisi, bosaltmaKomutu, bosaltmaSirasi, type BosaltilacakKafa } from "./u1-bosaltma";
import { bosaltmaYuzdesi, kafaYuzdesi } from "./bosaltma-durumu";

const k = (kafa: number, tur: string | null = "PLA", sicaklik: number | null = 25): BosaltilacakKafa => ({ kafa, tur, sicaklik });

describe("U1 boşaltma planı", () => {
  it("ısılar yazıcının kendi tablosundan; bilinmeyen tür için ısı uydurulmaz", () => {
    expect(bosaltmaIsisi("PLA")).toBe(250);
    expect(bosaltmaIsisi(" petg ")).toBe(270);
    expect(bosaltmaIsisi("PLA", "high_flow")).toBe(220);
    expect(bosaltmaIsisi("Bambaşka")).toBeNull();
    expect(bosaltmaIsisi(null)).toBeNull();
  });

  it("sıcak kafa önce; hepsi soğuksa numara sırası", () => {
    expect(bosaltmaSirasi([k(0), k(1, "PLA", 215), k(2, "PLA", 140)]).map((x) => x.kafa)).toEqual([1, 2, 0]);
    expect(bosaltmaSirasi([k(3, "PLA", 31), k(1, "PLA", 28)]).map((x) => x.kafa)).toEqual([1, 3]);
  });

  it("bu kafa ve sıradaki tam ısıya, üçüncü ara ısıya çıkar (en çok iki kafa aynı anda ısınır)", () => {
    const sira = [k(0), k(1, "PETG"), k(2), k(3)];
    expect(bosaltmaKomutu(sira, 0).split("\n")).toEqual([
      "M104 S250 T0 A0", "M104 S270 T1 A0", "M104 S180 T2 A0", "AUTO_FEEDING EXTRUDER=0 UNLOAD=1",
    ]);
    expect(bosaltmaKomutu(sira, 3).split("\n")).toEqual(["M104 S250 T3 A0", "AUTO_FEEDING EXTRUDER=3 UNLOAD=1"]);
  });

  it("türü bilinmeyen kafa yazıcının kendi akışıyla boşaltılır; komşusu ısıtılırken atlanır", () => {
    expect(bosaltmaKomutu([k(0, null), k(1)], 0)).toBe("AUTO_FEEDING_BATCH ACTION=DOING EXTRUDER=0 NEXT_EXTRUDER=1 UNLOAD=1");
    expect(bosaltmaKomutu([k(0), k(1, "???")], 0)).toBe("M104 S250 T0 A0\nAUTO_FEEDING EXTRUDER=0 UNLOAD=1");
  });
});

describe("boşaltma ilerlemesi", () => {
  it("ısınma gerçek sıcaklıktan, çekme süreden; bitmeden %100 olmaz", () => {
    expect(kafaYuzdesi({ asama: "isiniyor", sicaklik: 25, hedef: 250, basladi: 0 }, 0)).toBe(0);
    expect(kafaYuzdesi({ asama: "isiniyor", sicaklik: 250, hedef: 250, basladi: 0 }, 0)).toBe(45);
    expect(kafaYuzdesi({ asama: "isiniyor", sicaklik: null, hedef: null, basladi: 0 }, 0)).toBe(0);
    expect(kafaYuzdesi({ asama: "cekiliyor", basladi: 0 }, 90_000)).toBe(98);
    expect(kafaYuzdesi({ asama: "bitti" }, 0)).toBe(100);
  });
  it("vazgeçilen kafa hesaba katılmaz", () => {
    expect(bosaltmaYuzdesi([{ kafa: 0, durum: { asama: "bitti" } }, { kafa: 1, durum: { asama: "bekliyor" } }], 0)).toBe(50);
    expect(bosaltmaYuzdesi([{ kafa: 0, durum: { asama: "bitti" } }, { kafa: 1, durum: { asama: "atlandi" } }], 0)).toBe(100);
  });
});
