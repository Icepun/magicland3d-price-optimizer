import { expect, it } from "vitest";
import { komisyonYuzdeMetni, komisyonFormOrani } from "@/core/komisyon-kurali-donem";
import { findCommissionRule, komisyonKuraliSirasi, komisyonKuraliPlatformu } from "@/core/commission-calculator";
import { categoryMatchScore } from "@/core/category";
import type { CommissionRuleInput } from "@/core/types";

it("formu açıp adı değiştirmek oranı yuvarlamaz", () => {
  expect(komisyonYuzdeMetni(0.07)).toBe("7");
  expect(komisyonYuzdeMetni(0.12345)).toBe("12,345");
  expect(komisyonFormOrani(12.345, 0.12345)).toBe(0.12345);
  expect(komisyonFormOrani(10, 0.12345)).toBe(0.1);
  expect(komisyonFormOrani(0, 0.1)).toBe(0);
});

it("tek geçişte seçilen kural kategori, bant, tarih, platform ve öncelik sırasını korur", () => {
  const now = new Date("2026-06-01T05:00:00Z");
  const categories = [null, "Masa", "Masa Lambası", "Lamba", "Dekor", "Aksesuar"];
  const rules: CommissionRuleInput[] = Array.from({ length: 49 }, (_, i) => ({
    id: String(i), name: String(i), categoryName: categories[i % categories.length],
    priority: i % 4, commissionRate: i / 100, fixedCommission: 0,
    minPrice: (i % 3) * 50, maxPrice: 600 - (i % 5) * 50, isActive: i % 11 !== 0,
    platform: i % 7 ? null : "hepsiburada",
    validFrom: i % 13 ? null : new Date(now.getTime() + 1),
    validTo: i % 17 ? null : new Date(now.getTime() - 1),
  }));
  for (const price of [0, 50, 100, 400, 600, 601]) {
    for (const name of ["", "Masa Lambası", "Dekor", "MASA", "Oto Aksesuar"]) {
      for (const platform of ["trendyol", "hepsiburada", undefined]) {
        const sorted = rules.filter(r => r.isActive && (!platform || komisyonKuraliPlatformu(r) === platform)
          && price >= r.minPrice && price <= r.maxPrice && (!r.validFrom || now >= r.validFrom)
          && (!r.validTo || now <= r.validTo) && (!r.categoryName || categoryMatchScore(r.categoryName, name) > 0)
        ).sort((a, b) => komisyonKuraliSirasi(a, b, name));
        expect(findCommissionRule(rules, price, name, now, platform)).toBe(sorted[0]);
      }
    }
  }
});
