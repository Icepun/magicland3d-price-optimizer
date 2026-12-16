/**
 * Yazıcılar arası filament karşılaştırması.
 *
 * Berke'nin isteği: "diğer makinelerle kıyaslama yapıp en az filament tüketen makinede
 * basmamı sağlayabilir". Buradaki en sinsi hata, YARIM ölçülmüş bir makineyi "en az
 * harcayan" ilan etmek olurdu — toplamı doğal olarak küçük çıkar ve kullanıcı yanlış
 * makineye yönlendirilir. Testler bunu kilitliyor.
 */
import { describe, expect, it } from "vitest";
import {
  adParcala, aileDosyalari, foldTr, gramajByPrinter, gramajCompareText, missingGramajFiles, searchProduct,
  shortPrinter,
} from "./models-view";

const P = { snap: "snapmaker", bambu: "bambu", nep: "neptune" };

describe("yazıcı başına filament", () => {
  it("her yazıcının parçalarını toplar ve en azı işaretler", () => {
    const rows = gramajByPrinter(
      [
        { printerConfigId: P.snap, gramaj: 50 },
        { printerConfigId: P.snap, gramaj: 34 },
        { printerConfigId: P.bambu, gramaj: 61 },
      ],
      [P.snap, P.bambu]
    );

    expect(rows.find((r) => r.printerConfigId === P.snap)?.grams).toBe(84);
    expect(rows.find((r) => r.printerConfigId === P.bambu)?.grams).toBe(61);
    expect(rows.find((r) => r.printerConfigId === P.bambu)?.lowest).toBe(true);
    expect(rows.find((r) => r.printerConfigId === P.snap)?.lowest).toBe(false);
  });

  it("YARIM ölçülmüş yazıcı 'en az' seçilemez — asıl tuzak", () => {
    // Snapmaker'ın iki parçasından biri okunmamış: toplamı 50 görünür ama gerçek değeri
    // daha yüksek. Bambu tam okunmuş 61 gr. Yarım veriye bakıp Snapmaker'ı seçmek yanlış.
    const rows = gramajByPrinter(
      [
        { printerConfigId: P.snap, gramaj: 50 },
        { printerConfigId: P.snap, gramaj: null },
        { printerConfigId: P.bambu, gramaj: 61 },
      ],
      [P.snap, P.bambu]
    );

    expect(rows.find((r) => r.printerConfigId === P.snap)?.lowest).toBe(false);
    // Tam okunmuş TEK aday kaldı → kıyas kurulamaz, hiçbiri işaretlenmez.
    expect(rows.every((r) => !r.lowest)).toBe(true);
    expect(gramajCompareText(rows)).toBeNull();
  });

  it("hiç okunmamış yazıcı SIFIR değil BİLİNMİYOR", () => {
    const rows = gramajByPrinter(
      [{ printerConfigId: P.snap, gramaj: null }, { printerConfigId: P.bambu, gramaj: 61 }],
      [P.snap, P.bambu]
    );

    expect(rows.find((r) => r.printerConfigId === P.snap)?.grams).toBeNull();
    expect(rows.find((r) => r.printerConfigId === P.snap)?.known).toBe(0);
  });

  it("dosyası olmayan yazıcı listeye hiç girmez", () => {
    const rows = gramajByPrinter([{ printerConfigId: P.snap, gramaj: 10 }], [P.snap, P.nep]);
    expect(rows.map((r) => r.printerConfigId)).toEqual([P.snap]);
  });

  it("tek aday varken kıyas kurulmaz", () => {
    const rows = gramajByPrinter([{ printerConfigId: P.snap, gramaj: 40 }], [P.snap]);
    expect(rows[0].lowest).toBe(false);
    expect(gramajCompareText(rows)).toBeNull();
  });

  it("eşit tüketimde ikisi de işaretlenir ve metin bunu söyler", () => {
    const rows = gramajByPrinter(
      [{ printerConfigId: P.snap, gramaj: 61 }, { printerConfigId: P.bambu, gramaj: 61 }],
      [P.snap, P.bambu]
    );
    expect(rows.every((r) => r.lowest)).toBe(true);
    expect(gramajCompareText(rows)).toMatch(/aynı miktarda/);
  });

  it("tasarruf metni farkı ve yüzdeyi doğru verir", () => {
    const rows = gramajByPrinter(
      [{ printerConfigId: P.snap, gramaj: 84 }, { printerConfigId: P.bambu, gramaj: 61 }],
      [P.snap, P.bambu]
    );
    // 84 − 61 = 23 gr, 84'ün %27'si.
    expect(gramajCompareText(rows)).toBe("En az harcayan makine 23 gr (%27) tasarruf ediyor.");
  });

  it("okunmamış parçaları listeler", () => {
    const eksik = missingGramajFiles([
      { id: "a", gramaj: 10 },
      { id: "b", gramaj: null },
      { id: "c", gramaj: null },
    ]);
    expect(eksik.map((f) => f.id)).toEqual(["b", "c"]);
  });
});

describe("arama", () => {
  const urun = {
    name: "Ahtapot Figürlü Şarap Tutacağı",
    files: [
      { id: "a", label: null, originalName: "Ahtapot Şarap 20s10dk.gcode" },
      { id: "b", label: "Gövde", originalName: "body.gcode" },
    ],
  };

  it("Türkçe büyük I/İ doğru katlanır", () => {
    // `toLowerCase()` "İ" için "i̇" üretir ve eşleşme kaçar; tr-TR şart.
    expect(foldTr("İSTASYON")).toBe(foldTr("istasyon"));
    expect(foldTr("IRMAK")).toBe(foldTr("ırmak"));
  });

  it("diakritiksiz yazılan arama da bulur", () => {
    expect(searchProduct(urun, "sarap").matches).toBe(true);
    expect(searchProduct(urun, "figurlu").matches).toBe(true);
  });

  it("PARÇA adından eşleşir ve hangi parça olduğunu söyler (asıl eksik)", () => {
    const hit = searchProduct(urun, "20s10");
    expect(hit.matches).toBe(true);
    expect(hit.nameMatched).toBe(false);
    expect(hit.matchedFileIds).toEqual(["a"]);
  });

  it("parça ETİKETİNDEN de eşleşir", () => {
    expect(searchProduct(urun, "gövde").matchedFileIds).toEqual(["b"]);
  });

  it("etiketli parçanın özgün dosya adını da bulur, aynı parçayı iki kez saymaz", () => {
    expect(searchProduct(urun, "body").matchedFileIds).toEqual(["b"]);
    const file = { id: "x", label: "Farlar", originalName: "Farlar E30.gcode" };
    const model = { name: "BMW", files: [file] };
    expect(searchProduct(model, "farlar").matchedFileIds).toEqual(["x"]);
    file.label = "Ön aydınlatma";
    expect(searchProduct(model, "on aydinlatma").matchedFileIds).toEqual(["x"]);
  });

  it("boş sorgu her ürünü geçirir", () => {
    const hit = searchProduct(urun, "   ");
    expect(hit.matches).toBe(true);
    expect(hit.matchedFileIds).toEqual([]);
  });

  it("eşleşmeyen sorgu ürünü eler", () => {
    expect(searchProduct(urun, "bisiklet").matches).toBe(false);
  });
});

/**
 * AİLE — iki Snapmaker U1 aynı dosyaları basar. Kütüphane dosyaları yazıcıya göre saydığı için
 * ikinci U1 her üründe "dosya yok" görünüyordu (23 Eyl 2026, canlı ekranda görüldü).
 */
describe("yazıcı ailesi", () => {
  const yazicilar = [
    { id: "u1-alt", type: "moonraker", brand: "snapmaker", model: "U1" },
    { id: "u1-ust", type: "moonraker", brand: "snapmaker", model: "U1" },
    { id: "a1", type: "bambu", brand: "bambu", model: "A1" },
    { id: "modelsiz", type: "moonraker", brand: "elegoo", model: null },
  ];
  const dosya = (id: string, printerConfigId: string, md5: string | null = null) => ({
    id, printerConfigId, originalName: `${id}.gcode`, sizeBytes: 100, contentMd5: md5,
  });

  it("kardeş U1'in dosyası bu U1'de de görünür", () => {
    const dosyalar = [dosya("govde", "u1-alt"), dosya("kafa", "a1")];
    expect(aileDosyalari(dosyalar, "u1-ust", yazicilar).map((d) => d.id)).toEqual(["govde"]);
    expect(aileDosyalari(dosyalar, "a1", yazicilar).map((d) => d.id)).toEqual(["kafa"]);
  });

  it("aynı dosya iki U1'e ayrı yüklendiyse bir kez sayılır", () => {
    const dosyalar = [dosya("x1", "u1-alt", "a".repeat(32)), dosya("x2", "u1-ust", "a".repeat(32))];
    expect(aileDosyalari(dosyalar, "u1-alt", yazicilar)).toHaveLength(1);
  });

  it("modeli girilmemiş yazıcı kimseyle eşleşmez", () => {
    const dosyalar = [dosya("govde", "u1-alt")];
    expect(aileDosyalari(dosyalar, "modelsiz", yazicilar)).toHaveLength(0);
  });

});

describe("sütun kısa adı", () => {
  it("modeli ayırt eden parçayı bırakır", () => {
    expect(shortPrinter("Snapmaker U1")).toBe("U1");
    expect(shortPrinter("Bambu A2L")).toBe("A2L");
    expect(shortPrinter("Elegoo Neptune 4 Pro")).toBe("N4 PRO");
  });

  it("ad ayracı", () => {
    expect(adParcala("Ahtapot Şarap Tutacağı — Bebek Mavisi")).toEqual({ taban: "Ahtapot Şarap Tutacağı", varyant: "Bebek Mavisi" });
    expect(adParcala("Groot")).toEqual({ taban: "Groot", varyant: "" });
  });
});
