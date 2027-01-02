import { afterEach, describe, expect, it, vi } from "vitest";
import { giderKurallariTarihli, kargoBedeliDegisti, siradakiHizmetBedeli } from "./hizmet-bedeli";
import { iadeKargoTahmini, kargoTahmini, tarifeDonemiBul } from "./kargo-tarife";
import { computeOrderProfit } from "./order-profit";
import { kargoBaglamiOku, kargoBaglamiYaz, trendyolKargoBaglami } from "./siparis-kargo";
import { trendyolGecikmesi } from "./trendyol-gecikme";
import type { ExpenseRuleInput } from "./types";

/** Trendyol'un 4 Ocak ve 1 Şubat 2027 değişiklikleri (satıcı maili, 30 Aralık 2026). */
const tr = (s: string) => new Date(`${s}+03:00`);
const ms = (s: string) => tr(s).getTime();
const fiyat = (tutar: number, desi: number, siparis: string, kargo: string | null | undefined, ek = {}) =>
  kargoTahmini("trendyol", tutar, desi, tr(siparis), {
    firma: "Trendyol Express Marketplace",
    ...(kargo === undefined ? {} : { kargolanma: kargo === null ? null : ms(kargo) }),
    ...ek,
  })?.fiyat;

afterEach(() => vi.useRealTimers());

describe("Trendyol kargo zammı", () => {
  it("fiyat kargoya veriliş gününe göre değişir", () => {
    expect(fiyat(500, 1, "2027-01-02T12:00:00", "2027-01-03T23:59:00")).toBe(81.95);
    expect(fiyat(500, 1, "2027-01-02T12:00:00", "2027-01-04T00:00:00")).toBe(111.57);
    expect(fiyat(500, 4, "2027-01-02T12:00:00", "2027-01-05T10:00:00")).toBe(146.49);
    // Veriliş günü bilinmeyen eski kayıt sipariş tarihiyle kalır.
    expect(fiyat(500, 1, "2027-01-02T12:00:00", undefined)).toBe(81.95);
    expect(fiyat(500, 1, "2026-12-30T12:00:00", "2026-12-31T10:00:00")).toBe(81.95);
    // İlk tarifeden önce verilen sipariş sonra yola çıksa da eski kurallarda.
    expect(fiyat(500, 1, "2026-07-29T12:00:00", "2026-08-01T10:00:00")).toBeUndefined();
  });

  it("henüz verilmemiş sipariş bugün verilecekmiş gibi fiyatlanır", () => {
    vi.useFakeTimers();
    vi.setSystemTime(tr("2027-01-03T12:00:00"));
    expect(fiyat(500, 1, "2027-01-02T12:00:00", null)).toBe(81.95);
    vi.setSystemTime(tr("2027-01-04T09:00:00"));
    expect(fiyat(500, 1, "2027-01-02T12:00:00", null)).toBe(111.57);
  });

  it("ocakta eski sınırlar, 1 Şubat'tan sonra verilen siparişte yeni sınırlar", () => {
    const hizli = { hizliTeslimat: true, gecKargolandi: false };
    expect(fiyat(199.99, 1, "2027-01-10T12:00:00", "2027-01-11T12:00:00", hizli)).toBe(52.49);
    expect(fiyat(249.99, 1, "2027-01-10T12:00:00", "2027-01-11T12:00:00", hizli)).toBe(95.83);
    expect(fiyat(379.99, 1, "2027-01-10T12:00:00", "2027-01-11T12:00:00", hizli)).toBe(111.57);
    // 31 Ocak'ta verilen sipariş şubatta yola çıksa da eski sınırlarda.
    expect(fiyat(379.99, 1, "2027-01-31T23:00:00", "2027-02-02T12:00:00", hizli)).toBe(111.57);
    expect(fiyat(249.99, 1, "2027-02-01T00:00:00", "2027-02-02T12:00:00", hizli)).toBe(52.49);
    expect(fiyat(379.99, 1, "2027-02-01T00:00:00", "2027-02-02T12:00:00", hizli)).toBe(95.83);
    expect(fiyat(379.99, 1, "2027-02-01T00:00:00", "2027-02-02T12:00:00")).toBe(107.08);
    expect(fiyat(400, 1, "2027-02-01T00:00:00", "2027-02-02T12:00:00", hizli)).toBe(111.57);
    expect(fiyat(300, 11, "2027-02-01T00:00:00", "2027-02-02T12:00:00", hizli)).toBe(231.19);
  });

  it("DHL kendi fiyatıyla, işlenmeyen firma Trendyol Express fiyatıyla sayılır", () => {
    const gun = ["2027-01-10T12:00:00", "2027-01-11T12:00:00"] as const;
    expect(fiyat(500, 1, ...gun, { firma: "DHL eCommerce Marketplace" })).toBe(129.99);
    expect(fiyat(150, 1, ...gun, { firma: "DHL eCommerce Marketplace" })).toBe(118.74);
    expect(fiyat(150, 1, ...gun, { firma: "Aras Kargo Marketplace" })).toBe(99.58);
  });

  it("iade desi fiyatından kesilir; ürün ekranı o günün tarifesini görür", () => {
    expect(iadeKargoTahmini("trendyol", 150, 1, tr("2027-01-02T12:00:00"), { kargolanma: ms("2027-01-05T12:00:00") })?.fiyat).toBe(111.57);
    expect(tarifeDonemiBul("trendyol", tr("2027-01-03T12:00:00"))?.id).toBe("trendyol-2026-08");
    expect(tarifeDonemiBul("trendyol", tr("2027-01-04T12:00:00"))?.barem.sinir).toBe(350);
    expect(tarifeDonemiBul("trendyol", tr("2027-02-01T12:00:00"))?.barem.sinir).toBe(400);
  });

  it("veriliş anı paketten okunur ve saklanır", () => {
    // Paket geçmişi Türkiye duvar saatini taşır.
    const duvar = Date.parse("2027-01-04T00:30:00Z");
    const b = trendyolKargoBaglami({ cargoProviderName: "DHL", status: "Shipped", packageHistories: [{ status: "Shipped", createdDate: duvar }] });
    expect(b.kargolanma).toBe(ms("2027-01-04T00:30:00"));
    expect(kargoBaglamiOku(kargoBaglamiYaz(b))?.kargolanma).toBe(b.kargolanma);
    expect(trendyolKargoBaglami({ status: "Picking" }).kargolanma).toBeNull();
    expect(trendyolKargoBaglami({ status: "Delivered" })).not.toHaveProperty("kargolanma");
    expect(kargoBaglamiYaz(trendyolKargoBaglami({ status: "Picking" }))).not.toContain("kargolanma");
  });
});

describe("Trendyol hizmet bedeli", () => {
  const kural = (value: number, ek: Partial<ExpenseRuleInput> = {}): ExpenseRuleInput => ({
    id: "k", name: "Platform Hizmet Bedeli", platform: "trendyol", type: "fixed", value, categoryName: null,
    minPrice: 0, maxPrice: 999999, priority: 1, isActive: true, ...ek,
  });
  const tutar = (k: ExpenseRuleInput, gun: string) => giderKurallariTarihli([k], tr(gun))[0].value;

  it("1 Şubat'ta 16,79 TL olur; kural sonradan elle değişse de geçmiş aynı kalır", () => {
    expect(tutar(kural(13.19), "2027-01-31T23:59:00")).toBe(13.19);
    expect(tutar(kural(13.19), "2027-02-01T00:00:00")).toBe(16.79);
    expect(tutar(kural(16.79), "2026-12-10T00:00:00")).toBe(13.19);
  });

  it("başka tutara, oransal kurala ve başka pazaryerine dokunmaz", () => {
    expect(tutar(kural(20), "2027-02-05T00:00:00")).toBe(20);
    expect(tutar(kural(13.19, { platform: "hepsiburada" }), "2027-02-05T00:00:00")).toBe(13.19);
    expect(tutar(kural(13.19, { type: "percentage" }), "2027-02-05T00:00:00")).toBe(13.19);
    expect(siradakiHizmetBedeli(kural(13.19), tr("2027-01-02T00:00:00"))?.tutar).toBe(16.79);
    expect(siradakiHizmetBedeli(kural(13.19), tr("2027-02-02T00:00:00"))).toBeNull();
  });

  it("sipariş kârında kargoya veriliş gününün bedeli kesilir", () => {
    const gider = (kargo: string) =>
      computeOrderProfit({
        platform: "trendyol", orderTotal: 500, commissionRules: [], cargoRules: [], expenseRules: [kural(13.19)],
        lines: [{ unitPrice: 500, quantity: 1, product: {
          id: "p", name: "Ürün", categoryName: "Dekor", desi: 1, commissionRate: null, productionCost: 50, packagingCost: 0,
          filamentCost: 0, productionCostKnown: true,
          listing: { platform: "trendyol", commissionRate: 0.1, commissionFixed: null, cargoCost: null },
        } }],
        settings: { vatRate: "20" }, orderedAt: tr("2027-01-31T12:00:00"), kargo: { kargolanma: ms(kargo) },
      });
    expect(gider("2027-01-31T18:00:00").fixedExpense).toBe(13.19);
    expect(gider("2027-02-01T10:00:00").fixedExpense).toBe(16.79);
  });
});

describe("kayıtlı kârın yenilenmesi", () => {
  const siparis = tr("2027-01-02T12:00:00");
  const tex = { firma: "Trendyol Express Marketplace", hizliTeslimat: true };
  const degisti = (eski: object, yeni: object, gun = siparis) => kargoBedeliDegisti("trendyol", gun, eski, yeni);

  it("firma, geç kargo, yeni tarife ya da yeni hizmet bedeli kârı yeniler", () => {
    expect(degisti(tex, { ...tex, firma: "DHL eCommerce Marketplace" })).toBe(true);
    expect(degisti(tex, { ...tex, gecKargolandi: true })).toBe(true);
    expect(degisti(tex, { ...tex, gecKargolandi: false, kargolanma: ms("2027-01-04T10:00:00") })).toBe(true);
    expect(degisti(tex, { ...tex, kargolanma: ms("2027-02-01T10:00:00") }, tr("2027-01-31T12:00:00"))).toBe(true);
  });

  it("bedeli değiştirmeyen fark geçmiş kârı açmaz", () => {
    expect(degisti(tex, { ...tex, gecKargolandi: false, kargolanma: ms("2027-01-02T18:00:00") })).toBe(false);
    expect(kargoBedeliDegisti("trendyol", siparis, null, tex)).toBe(false);
  });
});

it("Bugün Kargoda muafiyeti 30 Haziran 2027 dahil sürer", () => {
  const paket = (gun: string) => ({
    agreedDeliveryDate: ms(`${gun}T20:00:00`), fastDeliveryType: "SameDayShipping", status: "Created", totalPrice: 300,
  });
  expect(trendyolGecikmesi(paket("2027-06-30"), ms("2027-07-10T12:00:00"))?.ceza).toBe(0);
  expect(trendyolGecikmesi(paket("2027-07-01"), ms("2027-07-10T12:00:00"))?.ceza).toBe(100);
});
