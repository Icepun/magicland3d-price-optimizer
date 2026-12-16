import { describe, it, expect, vi } from "vitest";
import { computeClientPricing, type ClientPricingInput } from "./client-pricing";
import { simulatePrice, trendyolMinQty } from "./pricing-engine";
import { resolveListingCommissionOverride } from "./product-commission";

/**
 * Parite testi: istemci-tarafı kâr hesabı (computeClientPricing) ile çekirdek simulatePrice'ın
 * DOĞRUDAN çağrısı aynı sonucu vermeli. Sunucu profit-preview/price-lab route'larındaki "glue"yu
 * (Shopify sabit komisyon override'ı, <150₺ kargo override'ı, Trendyol minOrderQty, isActive süzme)
 * burada kilitler → ileride biri yanlışlıkla değiştirirse test patlar.
 */

const SETTINGS: Record<string, string> = {
  vatRate: "20",
  shopifyCommissionRate: "3.2",
  costElectricityPerHour: "0",
  costMachineWearPerHour: "0",
  costLaborPerHour: "0",
};

const FILAMENTS = [{ id: "f1", costPerGram: 1, name: "PLA" }];

function baseInput(overrides: Partial<ClientPricingInput> = {}): ClientPricingInput {
  return {
    product: {
      id: "p1",
      name: "Test Ürün",
      categoryName: "Dekor",
      desi: null,
      currentSalePrice: 200,
      commissionRate: null,
      listings: [
        {
          id: "l-shop",
          platform: "shopify",
          salePrice: 200,
          commissionRate: null,
          commissionFixed: null,
          cargoCost: null,
          isActive: true,
        },
        {
          id: "l-ty",
          platform: "trendyol",
          salePrice: 300,
          commissionRate: null,
          commissionFixed: null,
          cargoCost: null,
          isActive: true,
        },
      ],
    },
    cost: {
      filamentTypeId: "f1",
      filamentWeight: 100, // 100g × 1₺/g = 100₺ üretim
      printTimeHours: 0,
      wasteRate: 0,
      packagingOptionId: "",
      nylonLevel: "none",
      tapeUsed: false,
      desi: 2,
    },
    filaments: FILAMENTS,
    settings: SETTINGS,
    commissionRules: [],
    cargoRules: [],
    expenseRules: [],
    ...overrides,
  };
}

describe("computeClientPricing", () => {
  it("maliyet yoksa hasCost=false (preview + priceLab)", () => {
    const input = baseInput({
      cost: { ...baseInput().cost, filamentWeight: 0, filamentTypeId: "" },
    });
    const { preview, priceLab } = computeClientPricing(input);
    expect(preview.hasCost).toBe(false);
    expect(preview.platforms.every((p) => p.result === null)).toBe(true);
    expect(priceLab.hasCost).toBe(false);
  });

  it("Shopify önizleme sonucu, doğrudan simulatePrice ile BİREBİR aynı (glue paritesi)", () => {
    const input = baseInput();
    const { preview } = computeClientPricing(input);
    const shop = preview.platforms.find((p) => p.platform === "shopify");
    expect(shop?.result).not.toBeNull();

    const expected = simulatePrice({
      salePrice: 200,
      productCost: 100,
      packagingCost: 0,
      categoryName: "Dekor",
      desi: 2, // canlı formdaki desi
      commissionRules: [], // product.commissionRate null → ürün-kuralı eklenmez
      cargoRules: [],
      expenseRules: [],
      vatRate: 20,
      ...resolveListingCommissionOverride(
        { platform: "shopify", commissionRate: null, commissionFixed: null },
        SETTINGS
      ),
      cargoCostOverride: undefined, // 200 ≥ 150 → özel override yok
      minOrderQty: 1,
      vatableProductCost: 100, // filament malzeme = 100g × 1₺ (KDV iadesine girer)
    });
    expect(shop?.result).toEqual(expected);
  });

  it("Shopify <150₺ → kargo override 0 (sepet paylaşımı)", () => {
    const input = baseInput();
    input.product.listings[0].salePrice = 120; // <150
    input.product.currentSalePrice = 120;
    const { preview } = computeClientPricing(input);
    const shop = preview.platforms.find((p) => p.platform === "shopify");

    const expected = simulatePrice({
      salePrice: 120,
      productCost: 100,
      packagingCost: 0,
      categoryName: "Dekor",
      desi: 2,
      commissionRules: [],
      cargoRules: [],
      expenseRules: [],
      vatRate: 20,
      ...resolveListingCommissionOverride(
        { platform: "shopify", commissionRate: null, commissionFixed: null },
        SETTINGS
      ),
      cargoCostOverride: 0,
      minOrderQty: 1,
      vatableProductCost: 100, // filament malzeme = 100g × 1₺ (KDV iadesine girer)
    });
    expect(shop?.result).toEqual(expected);
  });

  it("Trendyol minOrderQty uygulanır", () => {
    const input = baseInput();
    const { preview } = computeClientPricing(input);
    const ty = preview.platforms.find((p) => p.platform === "trendyol");
    expect(ty?.result?.minOrderQty).toBe(trendyolMinQty(300));
  });

  it("pasif listing önizlemeye girmez (isActive süzme)", () => {
    const input = baseInput();
    input.product.listings[1].isActive = false; // Trendyol pasif
    const { preview } = computeClientPricing(input);
    expect(preview.platforms.find((p) => p.platform === "trendyol")).toBeUndefined();
    expect(preview.platforms).toHaveLength(1);
  });

  it("Fiyat Lab: komisyonu BİLİNMEYEN pazaryeri ilanında marj ve hedef fiyat yok", () => {
    const input = baseInput();
    const ty = input.product.listings.find((l) => l.platform === "trendyol")!;
    ty.commissionRate = null;
    const { priceLab } = computeClientPricing({ ...input, commissionRules: [] });
    const hedef = priceLab.targets?.find((t) => t.platform === "trendyol");
    expect(hedef?.komisyonEksik).toBe(true);
    expect(Number.isNaN(hedef?.currentMargin)).toBe(true);
    expect(hedef?.rows.every((r) => r.price === null)).toBe(true);
    // Shopify etkilenmez.
    expect(priceLab.targets?.find((t) => t.platform === "shopify")?.komisyonEksik).toBe(false);
  });

  it("Fiyat Lab: hasCost olunca hedef marjlar + Shopify kampanya döner", () => {
    const { priceLab } = computeClientPricing(baseInput());
    expect(priceLab.hasCost).toBe(true);
    expect(priceLab.targets?.length).toBeGreaterThan(0);
    expect(priceLab.targets?.[0].rows).toHaveLength(4); // 20/30/40/50
    expect(priceLab.campaign?.rows).toHaveLength(5); // 10/15/20/25/30
  });

  it("Fiyat Lab mevcut marjları canlı önizlemeyle aynı platform kurallarıyla hesaplar", () => {
    const input = baseInput({
      cargoRules: [
        {
          id: "cargo",
          name: "Kargo",
          minPrice: 0,
          maxPrice: 999999,
          minDesi: 0,
          maxDesi: 999,
          cargoCost: 30,
          priority: 1,
          isActive: true,
        },
      ],
    });
    input.product.listings[0].salePrice = 120; // Shopify <150 → kargo 0
    input.product.listings[1].salePrice = 50; // Trendyol → minOrderQty 2
    // Komisyon BİLİNİYOR olmalı: bilinmeyen komisyonda Lab marj göstermez (aşağıdaki test).
    input.product.listings[1].commissionRate = 0.2;

    const { preview, priceLab } = computeClientPricing(input);
    for (const platform of ["shopify", "trendyol"]) {
      const previewMargin = preview.platforms.find((p) => p.platform === platform)?.result
        ?.profitMargin;
      const labMargin = priceLab.targets?.find((p) => p.platform === platform)?.currentMargin;
      expect(labMargin).toBeCloseTo(previewMargin ?? Number.NaN, 10);
    }

    expect(
      preview.platforms.find((p) => p.platform === "shopify")?.result?.cargoCost
    ).toBe(0);
    expect(
      preview.platforms.find((p) => p.platform === "trendyol")?.result?.minOrderQty
    ).toBe(2);
  });

  // ── Fiyat Lab ↔ Ürünler hizası (platform kuralları tek kaynak) ────────────────────────────
  // Kargo 88₺: "%30 indirim %25'ten 88₺ daha kârlı" denetim bulgusunun birebir senaryosu.
  const CARGO_88 = {
    id: "cargo",
    name: "Kargo",
    minPrice: 0,
    maxPrice: 999999,
    minDesi: 0,
    maxDesi: 999,
    cargoCost: 88,
    priority: 1,
    isActive: true,
  };

  it("desi temizlenince eski değeri kullanmaz, 0 ve boş için kargo alt sınırı 1 desidir", () => {
    const input = baseInput({ cargoRules: [
      { ...CARGO_88, maxDesi: 0, cargoCost: 10 },
      { ...CARGO_88, id: "bir", minDesi: 1, maxDesi: 1, cargoCost: 30 },
      { ...CARGO_88, id: "dort", minDesi: 4, maxDesi: 4, cargoCost: 90 },
    ] });
    input.product.desi = 4;
    const test = (desi: number | null) =>
      computeClientPricing({ ...input, cost: { ...input.cost, desi } });
    expect(test(4).preview.platforms[0].result?.cargoCost).toBe(90);
    expect(test(0).preview.platforms[0].result?.cargoCost).toBe(30);
    expect(test(null).preview.platforms[0].result?.cargoCost).toBe(30);
    expect(test(null).priceLab).toEqual(test(1).priceLab);
  });

  /** Ürünler/Panel yüzeyinin bugünkü hesabı — referans (Fiyat Lab buna hizalanmalı). */
  function urunlerSayfasiGibi(price: number, discountBuffer = 0) {
    return simulatePrice({
      salePrice: price,
      productCost: 100,
      packagingCost: 0,
      categoryName: "Dekor",
      desi: 2,
      commissionRules: [],
      cargoRules: [CARGO_88],
      expenseRules: [],
      vatRate: 20,
      discountBuffer,
      ...resolveListingCommissionOverride(
        { platform: "shopify", commissionRate: null, commissionFixed: null },
        SETTINGS
      ),
      // Eşiğe LİSTE fiyatı girer (indirimli fiyat değil) — çoğunluk davranışı.
      cargoCostOverride: price < 150 ? 0 : undefined,
      minOrderQty: 1,
      vatableProductCost: 100,
    });
  }

  it("Fiyat Lab ile Ürünler aynı ürün+fiyat için AYNI kârı verir (eşiğin iki yanında)", () => {
    for (const price of [120, 200]) {
      const input = baseInput({ cargoRules: [CARGO_88] });
      input.product.listings[0].salePrice = price;
      input.product.currentSalePrice = price;

      const { preview, priceLab } = computeClientPricing(input);
      const beklenen = urunlerSayfasiGibi(price);
      const onizleme = preview.platforms.find((p) => p.platform === "shopify")?.result;
      const lab = priceLab.targets?.find((t) => t.platform === "shopify");

      expect(onizleme?.netProfit).toBeCloseTo(beklenen.netProfit, 10);
      expect(onizleme?.cargoCost).toBe(price < 150 ? 0 : beklenen.cargoCost);
      expect(lab?.currentMargin).toBeCloseTo(beklenen.profitMargin, 10);
    }
  });

  /**
   * HEDEF FİYAT SEPET MİNİMUMUNA İNMEZ — 9 Eki 2026 denetimi.
   * Ayarlanabilir GPU Tutucu (Shopify ₺224,99, maliyet ~₺19, kargo ₺115) için Lab "%20 marj →
   * ₺27,17" diyordu: çözücü en düşük fiyatı ararken 150₺ altına iniyor, orada kargo 0 sayılıyor.
   */
  it("Fiyat Lab: tek başına satılan Shopify ürününe 150₺ altı hedef fiyat önermez", () => {
    const input = baseInput({ cargoRules: [CARGO_88] });
    input.cost.filamentWeight = 10; // 10₺ üretim — eşiğin altı çok "kârlı" görünsün
    const shopify = computeClientPricing(input).priceLab.targets?.find((t) => t.platform === "shopify");
    const fiyatlar = (shopify?.rows ?? []).map((r) => r.price);
    expect(fiyatlar).toHaveLength(4);
    for (const f of fiyatlar) expect(f).not.toBeNull();
    for (const f of fiyatlar) expect(f as number).toBeGreaterThanOrEqual(150);
  });

  it("Fiyat Lab: zaten 150₺ altında satılan ürünün hedefi altta aranmaya devam eder", () => {
    const input = baseInput({ cargoRules: [CARGO_88] });
    input.cost.filamentWeight = 10;
    input.product.listings[0].salePrice = 120;
    input.product.currentSalePrice = 120;
    const shopify = computeClientPricing(input).priceLab.targets?.find((t) => t.platform === "shopify");
    expect(shopify?.rows[0].price as number).toBeLessThan(150);
  });

  /**
   * KAMPANYA EŞİĞİ — sepet minimumu müşterinin ÖDEDİĞİ tutara bakar.
   *
   * Bu bir kez yanlış "düzeltildi": eşiğe liste fiyatı sokulunca 140₺'ye inen bir kampanyada
   * kargo hâlâ satıcıya yazılıyordu. Doğrusu: indirim ürünü 150₺'nin altına düşürürse kargo
   * müşteriye geçer ve satıcının kârı ARTAR. Sayı ters görünür ama kuralın gerçek etkisidir;
   * arayüz o satırda tek satırlık açıklama gösterir (crossesFreeShipping).
   */
  it("Fiyat Lab kampanya: eşiğin altına inen indirimde kargo müşteriye geçer", () => {
    const input = baseInput({ cargoRules: [CARGO_88] });
    input.product.listings[0].salePrice = 200; // %25 → 150₺ (eşikte), %30 → 140₺ (eşiğin altı)
    input.product.currentSalePrice = 200;

    const rows = computeClientPricing(input).priceLab.campaign?.rows ?? [];
    expect(rows).toHaveLength(5);

    const d25 = rows.find((r) => r.discount === 25)!;
    const d30 = rows.find((r) => r.discount === 30)!;

    // Eşiğin ÜSTÜNDEKİ satırlarda indirim arttıkça kâr azalır (normal davranış).
    const ustSatirlar = rows.filter((r) => !r.crossesFreeShipping);
    for (let i = 1; i < ustSatirlar.length; i++) {
      expect(ustSatirlar[i].profit).toBeLessThan(ustSatirlar[i - 1].profit);
    }

    // %30 satırı eşiği geçiyor: işaretlenmeli ve kâr YÜKSELMELİ (kargo artık satıcıda değil).
    expect(d25.crossesFreeShipping).toBeFalsy();
    expect(d30.crossesFreeShipping).toBe(true);
    expect(d30.profit).toBeGreaterThan(d25.profit);

    // Ürünler sayfası aynı etkili fiyat için AYNI kârı vermeli (yüzeyler ayrışmasın).
    expect(d30.profit).toBeCloseTo(urunlerSayfasiGibi(140, 0).netProfit, 10);
  });

  it("pasif komisyon kuralı hesaba katılmaz (isActive süzme)", () => {
    // Trendyol için %50'lik PASİF bir kural → uygulanmamalı; aktif kural yokken komisyon 0 kalır.
    const input = baseInput({
      commissionRules: [
        {
          id: "c-passive",
          name: "pasif",
          categoryName: "",
          minPrice: 0,
          maxPrice: 999999,
          commissionRate: 0.5,
          fixedCommission: 0,
          priority: 1,
          isActive: false,
        },
      ],
    });
    const { preview } = computeClientPricing(input);
    const ty = preview.platforms.find((p) => p.platform === "trendyol");
    expect(ty?.result?.commissionCost).toBe(0);
  });
});

describe("En düşük güvenilir hedef fiyat", () => {
  it("Trendyol'da 200 TL kargo artışının altındaki ucuz aralığı kaçırmaz", ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    onTestFinished(() => { vi.useRealTimers(); });
    vi.setSystemTime(new Date("2026-12-16T09:00:00Z"));
    const input = baseInput();
    input.cost.filamentWeight = 71.5;
    const listing = input.product.listings[1];
    listing.commissionRate = 0;
    const { priceLab } = computeClientPricing(input);
    const price = priceLab.targets![1].rows[0].price!;
    const margin = (salePrice: number) => simulatePrice({
      salePrice, productCost: 71.5, vatableProductCost: 71.5, packagingCost: 0,
      categoryName: "Dekor", desi: 2, commissionRules: [], cargoRules: [], expenseRules: [],
      vatRate: 20, ...resolveListingCommissionOverride(listing, SETTINGS),
    }).profitMargin;
    expect(margin(199.99)).toBeGreaterThan(0.2);
    expect(margin(200)).toBeLessThan(0.2);
    expect(price).toBe(199.37);
    expect(margin(price)).toBeGreaterThanOrEqual(0.2 - 1e-12);
    expect(margin(price - 0.01)).toBeLessThan(0.2);
  });

  it("bilinen güncel komisyonla bile kapsam dışı ucuz bir fiyat önermez", () => {
    const input = baseInput({ commissionRules: [{
      id: "k", name: "Sınırlı", commissionRate: 0.1, fixedCommission: 0, platform: "trendyol",
      minPrice: 250, maxPrice: 300, isActive: true, priority: 1,
    }] });
    input.product.listings[1].cargoCost = 0;
    const lab = computeClientPricing(input).priceLab.targets![1];
    expect(lab.komisyonEksik).toBe(false);
    expect(lab.rows[0].price).toBe(250);
    expect(lab.rows.every(r => r.price == null || (r.price >= 250 && r.price <= 300))).toBe(true);
  });

  it("marka ve kanal paylarını önizleme, hedef ve kampanyada birer kez toplar", () => {
    const withBoth = computeClientPricing(baseInput({ adRates: { all: 0.05, shopify: 0.025 } }));
    const combined = computeClientPricing(baseInput({ adRates: { shopify: 0.075, trendyol: 0.05 } }));
    expect(withBoth.preview.platforms[0].result?.adCost).toBeCloseTo(15);
    expect(withBoth.preview.platforms[1].result?.adCost).toBeCloseTo(15);
    expect(withBoth.priceLab.targets![0].rows).toEqual(combined.priceLab.targets![0].rows);
    expect(withBoth.priceLab.campaign?.rows[0].profit).toBeCloseTo(combined.priceLab.campaign!.rows[0].profit);
  });

  it("6 adetlik siparişte sabit gideri sepetten, yüzde giderini birim fiyattan seçer", () => {
    const rule = { id: "g", platform: "trendyol", name: "Hizmet", priority: 0, isActive: true };
    const input = baseInput({ expenseRules: [
      { ...rule, type: "per_order", minPrice: 120, maxPrice: 200, value: 30 },
      { ...rule, id: "g2", type: "percentage", minPrice: 0, maxPrice: 24.99, value: 0.05 },
    ] });
    const listing = input.product.listings[1];
    Object.assign(listing, { commissionRate: 0, salePrice: 20, cargoCost: 0 });
    input.cost.filamentWeight = 15.99;
    const { preview, priceLab } = computeClientPricing(input);
    expect(preview.platforms[1].result?.fixedExpenses).toBe(30);
    expect(preview.platforms[1].result?.variableExpenses).toBeCloseTo(6);
    input.cost.filamentWeight = 14.99;
    expect(computeClientPricing(input).priceLab.targets![1].rows[0].price).toBe(19.99);
    expect(priceLab.targets![1].rows[0].price).toBeGreaterThan(20);
  });
});
