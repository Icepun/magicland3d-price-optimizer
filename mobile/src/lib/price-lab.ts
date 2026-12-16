import { reklamOraniIcin } from "@core/ad-cost";
import { computeResolvedPriceLab } from "@core/client-pricing";
import { resolveProductCost } from "@core/product-cost";
import type { ProductDetail } from "@/lib/db/product-detail";
import { kuralFilamentFiyatlari, type Rules } from "@/lib/profit";
import type { Platform } from "@/lib/platforms";

export interface PriceLabTarget {
  platform: Platform;
  currentPrice: number;
  currentMargin: number;
  rows: { margin: number; price: number | null }[];
  /** Komisyon BİLİNMİYOR (masaüstüyle aynı kural): marj NaN, hedefler boş, ekran "Komisyon gir" der. */
  komisyonEksik?: boolean;
}
export interface PriceLabCampaign {
  rows: { discount: number; effectivePrice: number; profit: number; margin: number }[];
}
export interface PriceLab {
  hasCost: boolean;
  targets: PriceLabTarget[];
  campaign: PriceLabCampaign | null;
}

/**
 * Fiyat Laboratuvarı — masaüstü /api/products/[id]/price-lab ile aynı (@core paylaşımı).
 * (a) hedef marj için gereken satış fiyatı (KDV dahil), (b) Shopify kampanya/zarar simülasyonu.
 * Tamamı cihazda hesaplanır.
 */
export function computePriceLab(
  detail: ProductDetail,
  rules: Rules,
  settings: Record<string, string>
): PriceLab {
  const resolved = resolveProductCost(
    detail.cost ? { ...detail.cost, tapeUsed: !!detail.cost.tapeUsed } : null,
    settings,
    detail.cost?.costPerGram ?? 0,
    kuralFilamentFiyatlari(rules)
  );
  // Masaüstü price-lab rotasıyla birebir kapı. totalCost KULLANILAMAZ: paketleme her ürüne
  // otomatik eklendiği için hiçbir zaman 0 olmaz ve üretim maliyeti girilmemiş ürün "maliyeti
  // tam" sayılırdı (bkz. @core/product-cost productionCostKnown).
  if (!resolved || !resolved.productionCostKnown) return { hasCost: false, targets: [], campaign: null };
  const simdi = Date.now();
  const listings = detail.listings.map(l => ({ ...l, isActive: l.isActive == null || !!l.isActive }));
  const platforms = new Set(["shopify", ...listings.map(l => l.platform)]);
  const lab = computeResolvedPriceLab({
    product: { ...detail, listings },
    settings,
    commissionRules: rules.commission,
    cargoRules: rules.cargo,
    expenseRules: rules.expense,
    adRates: Object.fromEntries([...platforms].map(p => [p, reklamOraniIcin(rules.adBudgets ?? [], p, simdi)])),
  }, resolved);
  return {
    hasCost: lab.hasCost,
    targets: (lab.targets ?? []).map(t => ({ ...t, platform: t.platform as Platform })),
    campaign: lab.campaign ?? null,
  };
}
