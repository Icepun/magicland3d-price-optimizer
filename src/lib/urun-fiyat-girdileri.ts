import type { ClientPricingInput } from "@/core/client-pricing";
import { adRateSnapshot } from "@/lib/ad-rate";
import { filamentFiyatlariOku } from "@/lib/filament-fiyatlari";
import { prisma } from "@/lib/prisma";

/** Önizleme ve hedef fiyat aynı etkin ilanları, kuralları ve reklam dönemlerini kullanır. */
export async function urunFiyatGirdileri(id: string) {
  const [urun, listings, commissionRules, cargoRules, expenseRules, settings, filamentFiyatlari, reklam] =
    await Promise.all([
      prisma.product.findUnique({ where: { id } }),
      prisma.listing.findMany({ where: { productId: id, isActive: true }, orderBy: { platform: "asc" } }),
      prisma.commissionRule.findMany({ where: { isActive: true } }),
      prisma.cargoRule.findMany({ where: { isActive: true } }),
      prisma.expenseRule.findMany({ where: { isActive: true } }),
      prisma.appSetting.findMany(),
      filamentFiyatlariOku(),
      adRateSnapshot(),
    ]);
  if (!urun) return { error: "Ürün bulunamadı.", status: 404 } as const;
  if (reklam.bilinmiyor) return { error: "Reklam payı okunamadı. Lütfen tekrar deneyin.", status: 503 } as const;
  return {
    filamentFiyatlari,
    input: {
      product: { ...urun, listings },
      settings: Object.fromEntries(settings.map(s => [s.key, s.value])),
      commissionRules,
      cargoRules: cargoRules as ClientPricingInput["cargoRules"],
      expenseRules: expenseRules as ClientPricingInput["expenseRules"],
      adRates: Object.fromEntries([...reklam.bugun].map(([p, o]) => [p, o.oran])),
    },
  };
}
