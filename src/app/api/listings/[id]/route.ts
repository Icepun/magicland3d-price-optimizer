import { NextRequest, NextResponse } from "next/server";
import { bustProfitInputCaches } from "@/lib/cache-busting";
import { prisma } from "@/lib/prisma";
import { z } from "zod";
import { jsonError } from "@/lib/api-error";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";

const UpdateSchema = z.object({
  salePrice: z.number().min(0).optional(),
  barcode: z.string().trim().nullable().optional(),
  listPrice: z.number().min(0).nullable().optional(),
  stock: z.number().int().min(0).optional(),
  commissionRate: z.number().min(0).max(1).nullable().optional(),
  commissionFixed: z.number().min(0).nullable().optional(),
  cargoCost: z.number().min(0).nullable().optional(),
  isActive: z.boolean().optional(),
});

const Alanlar = ["salePrice", "commissionRate", "barcode"] as const;
const Korumali = UpdateSchema.pick({ salePrice: true, commissionRate: true, barcode: true });
const Kayit = Korumali.extend({ expected: Korumali.strict() }).strict().refine(
  ({ expected, ...patch }) => Object.keys(patch).length > 0 &&
    Alanlar.every(k => (k in expected) === (k in patch)),
  { message: "İlanın değiştirilen alanları için başlangıç değeri eksik." },
);

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const body = await req.json();
    const expected = body && typeof body === "object" && "expected" in body
      ? Kayit.parse(body).expected : undefined;
    const data = UpdateSchema.parse(body);
    const result = await prisma.$transaction(async tx => {
      const before = await tx.listing.findUnique({ where: { id } });
      if (!before) return null;
      if (expected) {
        const alanlar = Alanlar.filter(k => k in expected);
        if (alanlar.some(k => before[k] !== expected[k] && before[k] !== data[k])) return "conflict";
        if (alanlar.every(k => before[k] === data[k])) return before;
      }
      const updated = await tx.listing.update({ where: { id }, data });
      if (before.salePrice !== updated.salePrice) {
        await tx.priceHistory.create({ data: {
          productId: before.productId, oldPrice: before.salePrice, newPrice: updated.salePrice, changeSource: "manual",
        } });
      }
      return updated;
    });
    bustProfitInputCaches({ matchKeysChanged: data.barcode !== undefined });
    if (!result) return NextResponse.json({ error: "İlan artık bulunamıyor." }, { status: 404 });
    if (result === "conflict") {
      return NextResponse.json({ error: "İlan değişti. Güncel bilgileri kontrol edip yeniden düzenle." }, { status: 409 });
    }
    return NextResponse.json(result);
  } catch (error) {
    return jsonError(error, error instanceof SyntaxError ? 400 : 500);
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureRuntimeSchema();
  const { id } = await params;
  await prisma.listing.delete({ where: { id } });
  bustProfitInputCaches({ matchKeysChanged: true });
  return NextResponse.json({ ok: true });
}
