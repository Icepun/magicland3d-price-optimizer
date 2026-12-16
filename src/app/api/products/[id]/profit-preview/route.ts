import { NextRequest, NextResponse } from "next/server";
import { computeProfitPreview } from "@/core/client-pricing";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { urunFiyatGirdileri } from "@/lib/urun-fiyat-girdileri";
import { z } from "zod";

const PreviewSchema = z.object({
  filamentTypeId: z.string().nullable().optional(),
  filamentWeight: z.number().min(0).nullable().optional(),
  /** Çoklu filament — kaydedilmemiş ek filamentler. */
  ekFilamentler: z
    .array(z.object({ filamentTypeId: z.string().min(1), gram: z.number().min(0) }))
    .max(8)
    .optional(),
  printTimeHours: z.number().min(0).nullable().optional(),
  wasteRate: z.number().min(0).max(1).nullable().optional(),
  packagingOptionId: z.string().nullable().optional(),
  nylonLevel: z.enum(["none", "low", "medium", "high"]).nullable().optional(),
  tapeUsed: z.boolean().nullable().optional(),
  /** Kaydedilmemiş desi — kargo baremi bunu kullanır. Null ise product.desi */
  desi: z.number().min(0).nullable().optional(),
});

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureRuntimeSchema();
  const { id } = await params;
  const parsed = PreviewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Maliyet bilgileri geçersiz." }, { status: 400 });
  const cost = parsed.data;
  const data = await urunFiyatGirdileri(id);
  if (!data.input) return NextResponse.json({ error: data.error }, { status: data.status });
  return NextResponse.json(computeProfitPreview({
    ...data.input,
    filaments: Array.from(data.filamentFiyatlari, ([id, costPerGram]) => ({ id, costPerGram })),
    cost: {
      filamentTypeId: cost.filamentTypeId ?? "",
      filamentWeight: cost.filamentWeight ?? 0,
      ekFilamentler: cost.ekFilamentler,
      printTimeHours: cost.printTimeHours ?? 0,
      wasteRate: cost.wasteRate ?? 0,
      packagingOptionId: cost.packagingOptionId ?? "",
      nylonLevel: cost.nylonLevel ?? "",
      tapeUsed: cost.tapeUsed ?? false,
      desi: cost.desi === undefined ? data.input.product.desi : cost.desi,
    },
  }));
}
