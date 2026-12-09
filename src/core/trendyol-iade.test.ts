import { describe, expect, it } from "vitest";

import {
  TRENDYOL_TALEP_SAYFA_BOYU,
  TRENDYOL_TALEP_SAYFA_TAVANI,
  trendyolIadeDurumu,
  trendyolIadeleri,
  trendyolKismiIade,
  trendyolTalepleriniTopla,
  type TrendyolIadeTalebi,
} from "./trendyol-iade";

/** Canlı yanıtın biçimi (4 Eki 2026): her talep kalemi BİR adet. */
function talep(
  paket: number | null,
  satirlar: Array<{ satir: number; durumlar: string[] }>,
  onEk = "k"
): TrendyolIadeTalebi {
  return {
    orderNumber: "11401378050",
    orderOutboundPackageId: paket,
    items: satirlar.map(({ satir, durumlar }) => ({
      orderLine: { id: satir },
      claimItems: durumlar.map((name, i) => ({ id: `${onEk}-${satir}-${i}`, claimItemStatus: { name } })),
    })),
  };
}

describe("trendyolIadeleri", () => {
  it("anahtar ASIL gönderi paketi: ty-<orderOutboundPackageId>", () => {
    const sonuc = trendyolIadeleri([talep(3989713907, [{ satir: 1, durumlar: ["Accepted", "Accepted"] }])]);
    expect([...sonuc.entries()]).toEqual([
      ["ty-3989713907", { kabulAdet: 2, satirSayisi: 1, satirAdetleri: { "1": 2 } }],
    ]);
  });

  it("yalnız kabul edilen kalemler sayılır (iptal edilmiş / bekleyen talep iade değildir)", () => {
    const sonuc = trendyolIadeleri([
      talep(1, [{ satir: 1, durumlar: ["Cancelled"] }], "a"),
      talep(1, [{ satir: 1, durumlar: ["Created"] }], "b"),
      talep(2, [{ satir: 5, durumlar: ["Rejected", "WaitingInAction"] }]),
    ]);
    expect(sonuc.size).toBe(0);
  });

  it("aynı talep iki sayfada gelirse bir kez sayılır", () => {
    const t = talep(7, [{ satir: 1, durumlar: ["Accepted"] }]);
    expect(trendyolIadeleri([t, t]).get("ty-7")).toEqual({ kabulAdet: 1, satirSayisi: 1, satirAdetleri: { "1": 1 } });
  });

  it("paketi belli olmayan talep hiçbir siparişe yazılmaz", () => {
    expect(trendyolIadeleri([talep(null, [{ satir: 1, durumlar: ["Accepted"] }])]).size).toBe(0);
    expect(trendyolIadeleri([talep(0, [{ satir: 1, durumlar: ["Accepted"] }])]).size).toBe(0);
  });

  it("bozuk/eksik alanlar çökertmez", () => {
    const bozuk = [
      {},
      { orderOutboundPackageId: 9, items: null },
      { orderOutboundPackageId: 9, items: [{ orderLine: null, claimItems: [{ claimItemStatus: null }] }] },
    ] as TrendyolIadeTalebi[];
    expect(trendyolIadeleri(bozuk).size).toBe(0);
  });

  it("aynı paketin farklı satırları ayrı sayılır", () => {
    const sonuc = trendyolIadeleri([
      talep(4, [
        { satir: 1, durumlar: ["Accepted"] },
        { satir: 2, durumlar: ["Accepted"] },
      ]),
    ]);
    expect(sonuc.get("ty-4")).toEqual({ kabulAdet: 2, satirSayisi: 2, satirAdetleri: { "1": 1, "2": 1 } });
  });
});

describe("trendyolIadeDurumu", () => {
  it("bütün adetler iade edildiyse tam, bir kısmıysa kısmi", () => {
    expect(trendyolIadeDurumu(2, { kabulAdet: 2, satirSayisi: 1 })).toBe("tam");
    expect(trendyolIadeDurumu(3, { kabulAdet: 1, satirSayisi: 1 })).toBe("kismi");
  });

  it("iade yoksa ya da paket adedi bilinmiyorsa iddia YOK", () => {
    expect(trendyolIadeDurumu(1, undefined)).toBeNull();
    expect(trendyolIadeDurumu(0, { kabulAdet: 1, satirSayisi: 1 })).toBeNull();
    expect(trendyolIadeDurumu(Number.NaN, { kabulAdet: 1, satirSayisi: 1 })).toBeNull();
  });
});

describe("trendyolTalepleriniTopla", () => {
  it("son sayfada durur", async () => {
    const istenen: number[] = [];
    const dolu = Array.from({ length: TRENDYOL_TALEP_SAYFA_BOYU }, () => ({}));
    const sonuc = await trendyolTalepleriniTopla(async (sayfa) => {
      istenen.push(sayfa);
      return { content: sayfa === 0 ? dolu : [{}], totalPages: 2 };
    });
    expect(istenen).toEqual([0, 1]);
    expect(sonuc).toHaveLength(TRENDYOL_TALEP_SAYFA_BOYU + 1);
  });

  it("bozuk yanıt sonsuz döngüye sokmaz", async () => {
    let n = 0;
    const dolu = Array.from({ length: TRENDYOL_TALEP_SAYFA_BOYU }, () => ({}));
    await trendyolTalepleriniTopla(async () => {
      n++;
      return { content: dolu };
    });
    expect(n).toBe(TRENDYOL_TALEP_SAYFA_TAVANI);
  });

  it("içerik dizi değilse boş sayılır", async () => {
    expect(await trendyolTalepleriniTopla(async () => ({ content: null }))).toEqual([]);
  });
});

describe("trendyolKismiIade (Berke'nin kararı 9 Ara 2026: iade edilen ürün ciro ve kârdan düşülür)", () => {
  // Ölçülen sipariş 11895812516: iki satır × 434,99 = 869,98; yalnız 6306086959 iade edildi.
  const satirlar = [
    { id: 6306086959, quantity: 1, price: 434.99 },
    { id: 6306086958, quantity: 1, price: 434.99 },
  ];
  const iade = trendyolIadeleri([talep(4407040772, [{ satir: 6306086959, durumlar: ["Accepted"] }])]).get("ty-4407040772");

  it("iade edilen satır kalemden, tutarı ciroda düşülür", () => {
    expect(trendyolKismiIade(satirlar, iade, 869.98)).toEqual({
      kalanAdetler: [0, 1],
      iadeAdetleri: [1, 0],
      iadeTutari: 434.99,
      kalanTutar: 434.99,
    });
  });

  it("çok adetli satırda yalnız iade edilen adet düşülür", () => {
    const iki = trendyolIadeleri([talep(9, [{ satir: 1, durumlar: ["Accepted"] }])]).get("ty-9");
    expect(trendyolKismiIade([{ id: 1, quantity: 3, price: 100 }], iki, 300)).toMatchObject({
      kalanAdetler: [2],
      iadeAdetleri: [1],
      kalanTutar: 200,
    });
  });

  it("satır kimliği `lineId` alanında da olabilir", () => {
    expect(trendyolKismiIade([{ lineId: 6306086959, quantity: 1, price: 434.99 }, { lineId: 6306086958, quantity: 1, price: 434.99 }], iade, 869.98)?.kalanTutar).toBe(434.99);
  });

  it("BİLİNMEYEN ≠ İADE: satıra bağlanamayan iadede hiçbir şeye dokunulmaz", () => {
    // Talepteki satır siparişte yok.
    expect(trendyolKismiIade([{ id: 1, quantity: 1, price: 10 }, { id: 2, quantity: 1, price: 10 }], iade, 20)).toBeNull();
    // Kimliksiz talep kalemi (`orderLine.id` yok).
    const kimliksiz = trendyolIadeleri([
      { orderOutboundPackageId: 5, items: [{ orderLine: null, claimItems: [{ id: "x", claimItemStatus: { name: "Accepted" } }] }] },
    ]).get("ty-5");
    expect(trendyolKismiIade(satirlar, kimliksiz, 869.98)).toBeNull();
    // İade adedi satırı aşıyor.
    const fazla = trendyolIadeleri([talep(6, [{ satir: 6306086959, durumlar: ["Accepted", "Accepted"] }])]).get("ty-6");
    expect(trendyolKismiIade(satirlar, fazla, 869.98)).toBeNull();
    // Eski kayıt (satır adedi bilgisi yok) ve geçersiz paket tutarı.
    expect(trendyolKismiIade(satirlar, { kabulAdet: 1, satirSayisi: 1 }, 869.98)).toBeNull();
    expect(trendyolKismiIade(satirlar, iade, 0)).toBeNull();
    expect(trendyolKismiIade(satirlar, undefined, 869.98)).toBeNull();
  });
});
