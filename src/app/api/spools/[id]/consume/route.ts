import { NextRequest, NextResponse } from "next/server";
import { bustInventoryAlertCaches } from "@/lib/cache-busting";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { makaraTuketimYazilari } from "@/core/makara-tuketim";
import { remotePrisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";

/**
 * Makaradan filament düş — baskı/manuel. Basılan modelin gramajı (× adet) kadar
 * remainingGrams azalır, FilamentUsage kaydı oluşur. Negatife düşmez.
 */
const ConsumeSchema = z.object({
  grams: z.coerce.number().positive(),
  productId: z.string().nullable().optional(),
  productName: z.string().nullable().optional(),
  note: z.string().nullable().optional(),
});

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const input = ConsumeSchema.parse(await req.json());

    const [kayit, dusum] = makaraTuketimYazilari(id, input.grams, randomUUID(), new Date().toISOString(), input);
    const updated = await remotePrisma.$transaction(async (tx) => {
      const count = await tx.$executeRawUnsafe(kayit.sql, ...kayit.args);
      if (count && await tx.$executeRawUnsafe(dusum.sql, ...dusum.args) !== 1) {
        throw new Error("Makara tüketim sırasında değişti");
      }
      const next = await tx.filamentSpool.findUnique({ where: { id } });
      if (!next?.isActive) return null;
      return count ? next : "empty";
    });

    if (!updated) return NextResponse.json({ error: "Makara bulunamadı" }, { status: 404 });
    if (updated === "empty") return NextResponse.json({ error: "Makarada filament kalmadı." }, { status: 409 });

    bustInventoryAlertCaches(); // filament düşümü eşiği geçmiş olabilir → uyarı tazelensin
    return NextResponse.json(updated);
  } catch (error) {
    return jsonError(error);
  }
}
