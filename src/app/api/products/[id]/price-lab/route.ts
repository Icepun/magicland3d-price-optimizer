import { NextRequest, NextResponse } from "next/server";
import { computeResolvedPriceLab } from "@/core/client-pricing";
import { resolveProductCost } from "@/core/product-cost";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { urunFiyatGirdileri } from "@/lib/urun-fiyat-girdileri";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  await ensureRuntimeSchema();
  const { id } = await params;
  const [data, cost] = await Promise.all([
    urunFiyatGirdileri(id),
    prisma.productCost.findUnique({ where: { productId: id }, include: { filamentType: true } }),
  ]);
  if (!data.input) return NextResponse.json({ error: data.error }, { status: data.status });
  const resolved = resolveProductCost(cost, data.input.settings, cost?.filamentType?.costPerGram ?? 0, data.filamentFiyatlari);
  return NextResponse.json(computeResolvedPriceLab(data.input, resolved));
}
