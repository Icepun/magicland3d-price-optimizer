import { z } from "zod";
import { maliyetAlanlari, type MaliyetAlanlari, type MaliyetDurumu } from "@/core/cost-snapshot";

export const expectedCostInput = z.object({
  id: z.string().min(1),
  desi: z.number().nullable(),
  cost: z.object({
    costMode: z.string(), manualCost: z.number().nullable(),
    filamentTypeId: z.string().nullable(), filamentWeight: z.number().nullable(),
    printTimeHours: z.number().nullable(), wasteRate: z.number().nullable(),
    packagingOptionId: z.string().nullable(), nylonLevel: z.string().nullable(),
    tapeUsed: z.boolean().nullable(), ekFilamentlerJson: z.string().nullable(),
  }).strict().nullable(),
}).strict() satisfies z.ZodType<MaliyetDurumu>;

// Kayıt uygulanmış ama yanıt kaybolmuşsa aynı hedefe tekrar izin ver.
export function maliyetCakisti(
  once: MaliyetDurumu, simdi: MaliyetDurumu, hedef: Partial<MaliyetAlanlari>,
  desi: number | null | undefined,
) {
  if (once.id !== simdi.id || (once.desi !== simdi.desi && desi !== simdi.desi)) return true;
  const guncel = simdi.cost;
  if (!guncel) return !!once.cost;
  const alanlar = Object.keys(maliyetAlanlari) as (keyof typeof maliyetAlanlari)[];
  return alanlar.some(k => guncel[k] !== once.cost?.[k] &&
    guncel[k] !== (hedef[k] === undefined && !once.cost ? null : hedef[k]));
}

// Tek ürün kaydı ve tüm varyantlara uygulama aynı maliyet alanlarını doğrular.
export const productCostInput = z.object({
  costMode: z.enum(["manual", "template", "detailed"]).optional(),
  filamentTypeId: z.string().nullable().optional(),
  filamentWeight: z.number().min(0, "Ağırlık eksi olamaz").nullable().optional(),
  // Çoklu filament: ana filamente EK türler (boş dizi = tek filament). Verilmezse dokunulmaz.
  ekFilamentler: z
    .array(
      z.object({
        filamentTypeId: z.string().min(1),
        gram: z.number().min(0, "Ağırlık eksi olamaz"),
      })
    )
    .max(8)
    .nullable()
    .optional(),
  printTimeHours: z.number().min(0, "Süre eksi olamaz").nullable().optional(),
  // Mesajlar KULLANICIYA gösteriliyor (istemci yanıttaki `error` alanını olduğu gibi basar).
  wasteRate: z
    .number()
    .min(0, "Fire eksi olamaz")
    .max(1, "Fire en fazla %100 olabilir")
    .nullable()
    .optional(),
  packagingPoset: z.number().min(0).nullable().optional(),
  packagingNaylon: z.number().min(0).nullable().optional(),
  packagingBant: z.number().min(0).nullable().optional(),
  packagingKart: z.number().min(0).nullable().optional(),
  // Yeni seçim bazlı paketleme
  packagingOptionId: z.string().nullable().optional(),
  nylonLevel: z.enum(["none", "low", "medium", "high"]).nullable().optional(),
  tapeUsed: z.boolean().nullable().optional(),
  manualCost: z.number().min(0).nullable().optional(),
  materialWeight: z.number().min(0).nullable().optional(),
  materialCost: z.number().min(0).nullable().optional(),
  electricityCost: z.number().min(0).nullable().optional(),
  machineWearCost: z.number().min(0).nullable().optional(),
  packagingCost: z.number().min(0).nullable().optional(),
  laborCost: z.number().min(0).nullable().optional(),
  otherCost: z.number().min(0).nullable().optional(),
  totalCost: z.number().min(0).nullable().optional(),
});

export const variantCostInput = z.object({
  expectedCosts: z.array(expectedCostInput).min(1).optional(),
  desi: z.number().min(0, "Desi eksi olamaz").nullable().optional(),
  memberIds: z.array(z.string().min(1)).min(1).optional(),
  cost: productCostInput.required({ costMode: true }).strict().refine(
    value => Object.keys(value).length > 1,
    { message: "Uygulanacak maliyet bilgisi eksik" }
  ),
});
