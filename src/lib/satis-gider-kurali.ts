import { z } from "zod";

const platform = z.enum(["trendyol", "shopify", "hepsiburada", "n11"]);
const tutar = z.number({ invalid_type_error: "Geçerli bir tutar girin.", required_error: "Tutar zorunlu." })
  .finite().min(0, "Tutar negatif olamaz.");

const alanlar = z.object({
  name: z.string().trim().min(1, "Gider adı zorunlu."),
  platform: platform.nullable().optional(),
  type: z.enum(["fixed", "percentage", "per_order"]),
  value: tutar,
  categoryName: z.string().trim().nullish().transform(s => s || null),
  minPrice: tutar.default(0),
  maxPrice: tutar.default(999999),
  priority: z.number({ invalid_type_error: "Öncelik tam sayı olmalı." })
    .int("Öncelik tam sayı olmalı.").min(-2147483648).max(2147483647).default(10),
  isActive: z.boolean().default(true),
});

function aralikKontrolu(yuzdeSiniri: number) {
  return (kural: Pick<z.infer<typeof alanlar>, "minPrice" | "maxPrice" | "type" | "value">, ctx: z.RefinementCtx) => {
    if (kural.maxPrice < kural.minPrice) {
      ctx.addIssue({ code: "custom", path: ["maxPrice"], message: "Üst sınır alt sınırdan küçük olamaz." });
    }
    if (kural.type === "percentage" && kural.value > yuzdeSiniri) {
      ctx.addIssue({ code: "custom", path: ["value"], message: "Gider oranı %100’ü aşamaz." });
    }
  };
}

// Formda yüzde, API ve veritabanında oran. PATCH yalnız gönderilen alanları değiştirir.
export const giderFormu = alanlar.extend({
  platform: z.union([platform, z.literal("all")]).default("all"),
  categoryName: z.string().optional(),
}).superRefine(aralikKontrolu(100));
export const giderKurali = alanlar.superRefine(aralikKontrolu(1));
export const giderDegisikligi = alanlar.partial().refine(d => Object.keys(d).length > 0, "Kural değişikliği boş olamaz.");
