/**
 * TRENDYOL'UN KENDİ KOMİSYON ORANI — kâr rakamına dokunan bir alan, koruması şart.
 *
 * Ürün v2 ile Trendyol komisyonu ürün bazında bildiriyor; bugüne kadar kategori
 * kurallarından tahmin ediliyordu. `Product.commissionRate` alanı bunun için açılmış ama
 * hiçbir yer yazmıyordu.
 *
 * İKİ KIRMIZI ÇİZGİ:
 *  1) Oran YÜZDE geliyor (21.0), hesabımız KESİR kullanıyor (0.21). Çevrilmezse komisyon
 *     100 kat büyür ve kâr eksiye düşer — sessizce.
 *  2) Kullanıcının elle girdiği oran ASLA ezilmemeli.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { matchByPriority, uniqueIndex } from "@/core/order-match";

const SENKRON = readFileSync(
  join(process.cwd(), "src/app/api/trendyol/sync-products/route.ts"),
  "utf8",
);

/** Rotadaki dönüştürücünün birebir aynısı (davranışı burada sınanıyor). */
function komisyonKesri(v: number | undefined): number | null {
  if (v == null || !Number.isFinite(v)) return null;
  const kesir = v > 1 ? v / 100 : v;
  if (kesir <= 0 || kesir >= 1) return null;
  return Math.round(kesir * 10000) / 10000;
}

describe("komisyon oranı dönüşümü", () => {
  it("YÜZDE gelirse kesire çevrilir", () => {
    expect(komisyonKesri(21)).toBe(0.21);
    expect(komisyonKesri(12.5)).toBe(0.125);
  });

  it("zaten kesirse dokunulmaz", () => {
    expect(komisyonKesri(0.21)).toBe(0.21);
  });

  it("SAÇMA değerler yok sayılır — kâr sessizce bozulmasın", () => {
    expect(komisyonKesri(0)).toBeNull();
    expect(komisyonKesri(-5)).toBeNull();
    expect(komisyonKesri(100)).toBeNull(); // %100 komisyon gerçek değil
    expect(komisyonKesri(150)).toBeNull();
    expect(komisyonKesri(undefined)).toBeNull();
    expect(komisyonKesri(Number.NaN)).toBeNull();
  });

  it("dört basamağa yuvarlanır (gereksiz yazma olmasın)", () => {
    expect(komisyonKesri(21.23456)).toBe(0.2123);
  });
});

describe("elle girilen oran korunuyor", () => {
  it("başka kaynaklı satır atlanıyor", () => {
    expect(SENKRON).toMatch(/commissionSource && pr\.commissionSource !== "trendyol"/);
  });

  it("yazarken kaynak damgalanıyor", () => {
    // Damga olmadan bir sonraki senkron kendi yazdığını "yabancı" sanıp atlardı.
    expect(SENKRON).toContain("commissionSource = 'trendyol'");
  });

  it("değişmeyen oran yeniden YAZILMIYOR", () => {
    // Uzak-HTTP'de her yazma ~96 ms; her senkronda 300 satırı yeniden yazmak kabul edilemez.
    expect(SENKRON).toMatch(/Math\.abs\(pr\.commissionRate - yeniOran\) < 0\.0001/);
  });

  it("toplu yazma kullanılıyor", () => {
    expect(SENKRON).toContain("batchWrite(komisyonYazma)");
  });
});

describe("elle eşleştirilmiş üründe oran İLANIN anahtarıyla bulunuyor", () => {
  // 10 Ara 2026: Shopify'dan gelip Trendyol ilanı elle bağlanan 6 ürün "Komisyon gir" diye bekliyordu —
  // oran yalnız Product.barcode ile aranıyordu, o da Shopify'ın barkoduydu.
  const kayit = { trendyolId: "1738193952", sku: "M3DBLN", commissionRate: 0.21 };
  const fetched = new Map([["M3DBLNMLT", kayit]]);
  const byExternalId = uniqueIndex(fetched.values(), (f) => f.trendyolId);
  const bySku = uniqueIndex(fetched.values(), (f) => f.sku);
  const bul = (ilan: { externalId: string | null; barcode: string | null; externalSku: string | null } | undefined, urunBarkodu: string) =>
    matchByPriority([
      [ilan?.externalId ?? null, byExternalId],
      [ilan?.barcode ?? null, fetched],
      [ilan?.externalSku ?? null, bySku],
      [urunBarkodu, fetched],
    ]);

  it("ürün barkodu Shopify'ınki olsa da ilan barkodu tutar", () => {
    expect(bul({ externalId: null, barcode: "M3DBLNMLT", externalSku: null }, "shopify-variant-1")?.commissionRate).toBe(0.21);
  });

  it("ilan kimliği barkoddan önce gelir", () => {
    expect(bul({ externalId: "1738193952", barcode: "BASKA", externalSku: null }, "x")).toBe(kayit);
  });

  it("ilanı olmayan eski ürün yine kendi barkoduyla bulunur", () => {
    expect(bul(undefined, "M3DBLNMLT")).toBe(kayit);
  });

  it("rota komisyonu ilan anahtarlarıyla arıyor", () => {
    expect(SENKRON).toContain("[ilan?.barcode ?? null, fetched]");
    expect(SENKRON).toContain("[pr.barcode, fetched]");
  });
});
