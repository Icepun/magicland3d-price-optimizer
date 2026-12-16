import { reviveRuleDates } from "./rule-dates";
import { komisyonBilinmiyor } from "./komisyon-bilinmiyor";
import { simulatePrice } from "./pricing-engine";
import {
  belowShopifyMinBasket,
  platformMinOrderQty,
  shopifyCargoOverride,
  targetPriceFloor,
} from "./platform-rules";
import { vatRateOf } from "./vat";
import {
  withProductCommissionRule,
  resolveListingCommissionOverride,
} from "./product-commission";
import { filterCargoRulesByPlatform, filterRulesByPlatform } from "./cargo-calculator";
import { packagingScopeInput, resolveProductCost, type ResolvedCost } from "./product-cost";
import { ekFilamentleriYaz, filamentFiyatHaritasi } from "./filament-karisimi";
import {
  simulationPriceBreakpoints,
  findMinimumPriceForMargin,
} from "./price-target";
import type {
  SimulationResult,
  CommissionRuleInput,
  CargoRuleInput,
  ExpenseRuleInput,
} from "./types";

/**
 * İSTEMCİ-TARAFI kâr hesabı (ürün detay sayfası canlı önizleme + Fiyat Lab + Hızlı hesap).
 *
 * NEDEN: Next.js sunucusu Electron ANA sürecinde çalışır; maliyet her değişimde sunucuya gitmek
 * pencereyi donduruyordu. Aynı saf `@/core` fonksiyonlarıyla hesabı BURADA (tarayıcıda) yaparız.
 *
 * PERF: Önizleme UCUZ (platform başına 1 simülasyon) → her değişimde çalışır. Fiyat Lab PAHALI
 * (hedef-marj ikili araması) → ayrı `computePriceLab` ile ertelenebilir. Kurallar platform başına
 * BİR KEZ süzülür (eskiden her simülasyonda yeniden süzülüyordu → 45 kurallı veride ~68ms).
 */

const MARGINS = [20, 30, 40, 50];
const DISCOUNTS = [10, 15, 20, 25, 30];
// İkili arama adım sayısı. 24 adım → [0.5, 100000] aralığında ~0.006₺ hassasiyet (fazlasıyla yeter).

export interface PricingListing {
  id: string;
  platform: string;
  salePrice: number;
  commissionRate: number | null;
  commissionFixed: number | null;
  cargoCost: number | null;
  isActive: boolean;
  /** Kargoya verme süresi (gün) ve ilanın satış KDV oranı (%) — Hepsiburada; yoksa boş. */
  dispatchDays?: number | null;
  vatRate?: number | null;
}

export interface PricingProduct {
  id: string;
  name: string;
  categoryName: string;
  desi?: number | null;
  currentSalePrice: number;
  commissionRate?: number | null;
  listings: PricingListing[];
}

/** Maliyet formundan gelen (kaydedilmemiş olabilir) canlı değerler. */
export interface PricingCost {
  filamentTypeId: string;
  filamentWeight: number;
  /** Çoklu filament: ana filamente EK türler (gram, fire hariç). Boş = tek filament. */
  ekFilamentler?: { filamentTypeId: string; gram: number }[];
  printTimeHours: number;
  wasteRate: number;
  packagingOptionId: string;
  nylonLevel: string;
  tapeUsed: boolean;
  desi: number | null;
}

export interface ProfitPreview {
  productionCost: number;
  packagingCost: number;
  totalCost: number;
  hasCost: boolean;
  platforms: {
    platform: string;
    listingId: string;
    salePrice: number;
    result: SimulationResult | null;
  }[];
}

interface TargetRow {
  margin: number;
  price: number | null;
}
interface PlatformTarget {
  platform: string;
  currentPrice: number;
  currentMargin: number;
  rows: TargetRow[];
  /**
   * Bu ilanın komisyonu BİLİNMİYOR (`komisyonBilinmiyor`): marj ve hedef fiyatlar komisyonu 0
   * sayardı → şişkin marj, fazla düşük hedef. O zaman marj NaN, hedefler boş; ekran "Komisyon gir" der.
   */
  komisyonEksik?: boolean;
}
interface CampaignRow {
  discount: number;
  effectivePrice: number;
  profit: number;
  margin: number;
  /**
   * Bu indirimde sepet minimumunun altına düşülüyor → kargo satıcıda kalmıyor ve kâr
   * ARTABİLİR. Sayı doğru ama açıklamasız bakınca hesap hatası sanılır; arayüz tek satırla söyler.
   */
  crossesFreeShipping?: boolean;
}
export interface PriceLab {
  hasCost: boolean;
  productCost?: number;
  packagingCost?: number;
  targets?: PlatformTarget[];
  campaign?: { currentPrice: number; rows: CampaignRow[] } | null;
}

export interface ClientPricingInput {
  product: PricingProduct;
  cost: PricingCost;
  filaments: { id: string; costPerGram: number }[];
  settings: Record<string, string | undefined>;
  commissionRules: CommissionRuleInput[];
  cargoRules: CargoRuleInput[];
  expenseRules: ExpenseRuleInput[];
  /**
   * Platform → BUGÜNKÜ reklam payı oranı (ciroya oran). Ürün ekranı ileriye dönük baktığı için
   * bugünkü bütçe kullanılır. Boşsa reklam payı 0 — bütçe girilmemiş demektir.
   */
  adRates?: Record<string, number>;
}

/** Hem önizleme hem Fiyat Lab'ın paylaştığı çözülmüş taban — kurallar platform başına TEK kez süzülür. */
interface PricingBase {
  simulationDate: Date;
  product: PricingProduct;
  settings: Record<string, string | undefined>;
  vatRate: number;
  productCost: number;
  packagingCost: number;
  packagingScope: ReturnType<typeof packagingScopeInput>;
  totalCost: number;
  hasCost: boolean;
  filamentMatCost: number;
  activeListings: PricingListing[];
  productRules: CommissionRuleInput[];
  desi: number;
  /** Platform → o platforma süzülmüş kargo/gider kuralları (yeniden-süzme yok). */
  adRates: Record<string, number>;
  cargoByPlatform: Record<string, CargoRuleInput[]>;
  expenseByPlatform: Record<string, ExpenseRuleInput[]>;
}

function buildBase(input: ClientPricingInput): PricingBase {
  const { cost, filaments, settings } = input;
  const filamentFiyatlari = filamentFiyatHaritasi(filaments);
  const filamentCostPerGram = filamentFiyatlari.get(cost.filamentTypeId) ?? 0;
  const resolved = resolveProductCost(
    {
      costMode: "detailed",
      manualCost: null,
      totalCost: null,
      filamentWeight: cost.filamentWeight,
      ekFilamentlerJson: ekFilamentleriYaz(cost.ekFilamentler ?? []),
      printTimeHours: cost.printTimeHours,
      wasteRate: cost.wasteRate,
      packagingOptionId: cost.packagingOptionId || null,
      nylonLevel: cost.nylonLevel || null,
      tapeUsed: cost.tapeUsed,
    },
    settings,
    filamentCostPerGram,
    filamentFiyatlari
  );
  // Formda desi silinirse ürünün eski değerine dönme.
  return buildResolvedBase(input, resolved, cost.desi ?? 1);
}

type ResolvedPricingInput = Omit<ClientPricingInput, "cost" | "filaments">;

function buildResolvedBase(input: ResolvedPricingInput, resolved: ResolvedCost | null, desi: number): PricingBase {
  const { product, settings } = input;
  const vatRate = vatRateOf(settings);

  // Sunucu route'ları kuralları isActive:true ile çeker; liste endpoint'i hepsini döner → birebir
  // parite için BURADA süz (bir kez).
  // ⚠️ `reviveRuleDates` ŞART: bu kurallar istemciye ham JSON olarak geliyor, yani
  // validFrom/validTo METİN. Motorların tarih süzgeci metinle sessizce ölür (NaN karşılaştırması
  // her zaman false) ve süresi dolmuş tarife hâlâ kazanır. Ayrıntı: `core/rule-dates.ts`.
  const commissionRules = reviveRuleDates(input.commissionRules ?? []).filter((r) => r.isActive);
  const cargoRules = reviveRuleDates(input.cargoRules ?? []).filter((r) => r.isActive);
  const expenseRules = (input.expenseRules ?? []).filter((r) => r.isActive);

  const productCost = resolved?.productionCost ?? 0;
  const packagingCost = resolved?.packagingCost ?? 0;
  const totalCost = resolved?.totalCost ?? 0;
  const filamentMatCost = resolved?.filamentCost ?? 0;

  const activeListings = product.listings.filter((l) => l.isActive);
  const productRules = withProductCommissionRule(product, commissionRules);
  // Platform başına BİR KEZ süz (önizleme + tüm ikili-arama adımları bunu paylaşır).
  const cargoByPlatform: Record<string, CargoRuleInput[]> = {};
  const expenseByPlatform: Record<string, ExpenseRuleInput[]> = {};
  const platforms = new Set<string>(["shopify", ...activeListings.map((l) => l.platform)]);
  for (const pf of platforms) {
    cargoByPlatform[pf] = filterCargoRulesByPlatform(cargoRules, pf);
    expenseByPlatform[pf] = filterRulesByPlatform(expenseRules, pf);
  }

  return {
    simulationDate: new Date(),
    product,
    settings,
    vatRate,
    productCost,
    packagingCost,
    packagingScope: packagingScopeInput(resolved),
    totalCost,
    // Paketleme her üründe otomatik eklendiği için totalCost bilinirliği ölçmez (product-cost.ts).
    hasCost: resolved?.productionCostKnown ?? false,
    filamentMatCost,
    activeListings,
    productRules,
    desi,
    adRates: input.adRates ?? {},
    cargoByPlatform,
    expenseByPlatform,
  };
}

// Sunucunun ham haritasında marka ve kanal ayrı, mobilde kanal payı önceden toplanmış gelir.
function rateFor(rates: Record<string, number>, platform: string): number {
  const positive = (v: number) => Number.isFinite(v) && v > 0 ? v : 0;
  return positive(rates[platform]) + (platform === "all" ? 0 : positive(rates.all));
}

function simulator(b: PricingBase, platform: string, listing: PricingListing | null) {
  const overrides = resolveListingCommissionOverride(
    listing ?? { platform, commissionRate: null, commissionFixed: null }, b.settings
  );
  const totalAdRate = rateFor(b.adRates, platform);
  return (salePrice: number, discountBuffer = 0) =>
    simulatePrice({
      salePrice,
      simulationDate: b.simulationDate,
      productCost: b.productCost,
      packagingCost: b.packagingCost,
      ...b.packagingScope,
      categoryName: b.product.categoryName,
      desi: b.desi,
      commissionRules: b.productRules,
      cargoRules: b.cargoByPlatform[platform] ?? [],
      adRate: totalAdRate,
      expenseRules: b.expenseByPlatform[platform] ?? [],
      vatRate: b.vatRate,
      discountBuffer,
      ...overrides,
      cargoCostOverride:
        listing?.cargoCost ?? shopifyCargoOverride(platform, salePrice * (1 - discountBuffer / 100)),
      minOrderQty: platformMinOrderQty(platform, salePrice),
      vatableProductCost: b.filamentMatCost,
    });
}

function previewFromBase(b: PricingBase): ProfitPreview {
  const platforms = b.activeListings.map((listing) => {
    if (!b.hasCost) {
      return { platform: listing.platform, listingId: listing.id, salePrice: listing.salePrice, result: null };
    }
    const result = simulator(b, listing.platform, listing)(listing.salePrice);
    return { platform: listing.platform, listingId: listing.id, salePrice: listing.salePrice, result };
  });
  return {
    productionCost: b.productCost,
    packagingCost: b.packagingCost,
    totalCost: b.totalCost,
    hasCost: b.hasCost,
    platforms,
  };
}

function priceLabFromBase(b: PricingBase): PriceLab {
  if (!b.hasCost) return { hasCost: false };

  // Dört hedef aynı kural aralıklarını ve birçok fiyatı ortak kullanır. Hesap
  // yalnız bu ilan için paylaşılır, maliyet veya kural değişince yeniden başlar.
  const targetRows = (
    platform: string, listing: PricingListing | null, currentPrice: number, simulate: ReturnType<typeof simulator>
  ) => {
    const breakpoints = simulationPriceBreakpoints(
      platform, b.productRules, b.cargoByPlatform[platform] ?? [],
      b.expenseByPlatform[platform] ?? [], b.simulationDate
    );
    const minPrice = targetPriceFloor(platform, currentPrice);
    const margins = new Map<number, number>();
    const marginAt = (price: number) => {
      const cached = margins.get(price);
      if (cached !== undefined) return cached;
      const sim = simulate(price);
      // Güncel ilan kuralı, adayın fiyat aralığını kapsamıyor olabilir.
      const value = komisyonBilinmiyor({ platform, commissionRate: listing?.commissionRate }, sim)
        ? Number.NEGATIVE_INFINITY
        : sim.profitMargin;
      margins.set(price, value);
      return value;
    };
    return MARGINS.map(margin => ({
      margin,
      price: findMinimumPriceForMargin({ marginAt, targetMargin: margin / 100, breakpoints, minPrice }),
    }));
  };

  const platformNames = b.activeListings.map((l) => l.platform);
  const targetPlatforms = platformNames.length > 0 ? platformNames : ["shopify"];
  const targets = targetPlatforms.map((platform) => {
    const listing = b.activeListings.find((l) => l.platform === platform) ?? null;
    const currentPrice = listing?.salePrice ?? b.product.currentSalePrice;
    const simulate = simulator(b, platform, listing);
    const simdiki = simulate(currentPrice);
    const komisyonEksik = komisyonBilinmiyor(
      { platform, commissionRate: listing ? listing.commissionRate : null },
      simdiki
    );
    return {
      platform,
      currentPrice,
      currentMargin: komisyonEksik ? Number.NaN : simdiki.profitMargin,
      rows: komisyonEksik && currentPrice > 0
        ? MARGINS.map(margin => ({ margin, price: null }))
        : targetRows(platform, listing, currentPrice, simulate),
      komisyonEksik,
    };
  });

  const shopifyListing = b.activeListings.find((l) => l.platform === "shopify") ?? null;
  const shopifyPrice =
    shopifyListing?.salePrice ??
    (platformNames.includes("shopify") ? b.product.currentSalePrice : null);
  const campaignSim = shopifyListing ? simulator(b, "shopify", shopifyListing) : null;
  const campaign =
    shopifyPrice != null && campaignSim
      ? {
          currentPrice: shopifyPrice,
          rows: DISCOUNTS.map((d) => {
            const sim = campaignSim(shopifyPrice, d);
            const effectivePrice = shopifyPrice * (1 - d / 100);
            return {
              discount: d,
              effectivePrice,
              profit: sim.netProfit,
              margin: sim.profitMargin,
              crossesFreeShipping:
                shopifyListing?.cargoCost == null &&
                belowShopifyMinBasket("shopify", effectivePrice) &&
                !belowShopifyMinBasket("shopify", shopifyPrice),
            };
          }),
        }
      : null;

  return { hasCost: true, productCost: b.productCost, packagingCost: b.packagingCost, targets, campaign };
}

/** Kayıtlı manuel veya detaylı maliyetle API ve mobil için ortak fiyat laboratuvarı. */
export function computeResolvedPriceLab(input: ResolvedPricingInput, resolved: ResolvedCost | null): PriceLab {
  return priceLabFromBase(buildResolvedBase(input, resolved, input.product.desi ?? 1));
}

/** Yalnız önizleme (her maliyet değişiminde çalıştırılabilir). */
export function computeProfitPreview(input: ClientPricingInput): ProfitPreview {
  return previewFromBase(buildBase(input));
}

/** Yalnız Fiyat Lab (PAHALI — ertelenebilir / debounce'lanabilir). */
export function computePriceLab(input: ClientPricingInput): PriceLab {
  return priceLabFromBase(buildBase(input));
}

/** İkisi birden (taban tek kez çözülür). */
export function computeClientPricing(input: ClientPricingInput): {
  preview: ProfitPreview;
  priceLab: PriceLab;
} {
  const base = buildBase(input);
  return { preview: previewFromBase(base), priceLab: priceLabFromBase(base) };
}
