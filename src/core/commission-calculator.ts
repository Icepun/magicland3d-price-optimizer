import type { CommissionRuleInput } from "./types";
import { categoryMatchScore } from "./category";

/** Kuralın pazaryeri — boş (eski kural) Trendyol sayılır. */
export function komisyonKuraliPlatformu(rule: { platform?: string | null }): string {
  return rule.platform?.trim() || "trendyol";
}

/**
 * Uyan kurallar arasında KESİN sıra (Berke'nin onayı, 23 Kas 2026): kategori eşleşme gücü →
 * öncelik → dar fiyat bandı → kimlik. Eskiden eşitlikte listenin geliş sırası kazanıyordu; sırasız
 * okuyan ekranlarla sıralı okuyanlar (ve masaüstü ile telefon) aynı üründe farklı kural seçebiliyordu.
 */
export function komisyonKuraliSirasi(
  a: CommissionRuleInput,
  b: CommissionRuleInput,
  categoryName: string
): number {
  const aScore = categoryMatchScore(a.categoryName, categoryName);
  const bScore = categoryMatchScore(b.categoryName, categoryName);
  return puanlaKarsilastir(a, aScore, b, bScore);
}

function puanlaKarsilastir(
  a: CommissionRuleInput, aScore: number,
  b: CommissionRuleInput, bScore: number
): number {
  if (aScore !== bScore) return bScore - aScore;
  if (a.priority !== b.priority) return b.priority - a.priority;
  const aBant = a.maxPrice - a.minPrice;
  const bBant = b.maxPrice - b.minPrice;
  if (aBant !== bBant) return aBant - bBant;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function findCommissionRule(
  rules: CommissionRuleInput[],
  salePrice: number,
  categoryName: string,
  date: Date = new Date(),
  /** Verilirse yalnız o pazaryerinin kuralları uyar; verilmezse hepsi (eski davranış). */
  platform?: string
): CommissionRuleInput | undefined {
  // Fiyat motoru her ürün/satır için tek kural ister. Adayları sıralamak yerine
  // en iyi adayı tut. Kategori puanı her uygun kural için sadece bir kez hesaplanır.
  let best: CommissionRuleInput | undefined;
  let bestScore = 0;
  for (const r of rules) {
    if (!r.isActive) continue;
    if (platform && komisyonKuraliPlatformu(r) !== platform) continue;
    if (salePrice < r.minPrice || salePrice > r.maxPrice) continue;
    if (r.validFrom && date < r.validFrom) continue;
    if (r.validTo && date > r.validTo) continue;
    const score = categoryMatchScore(r.categoryName, categoryName);
    if (r.categoryName && score === 0) continue;
    if (!best || puanlaKarsilastir(r, score, best, bestScore) < 0) {
      best = r;
      bestScore = score;
    }
  }
  return best;
}

export function calculateCommission(
  salePrice: number,
  rule: CommissionRuleInput
): number {
  return salePrice * rule.commissionRate + rule.fixedCommission;
}
