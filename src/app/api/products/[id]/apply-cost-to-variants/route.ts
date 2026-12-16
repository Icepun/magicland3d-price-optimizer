import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { bustProfitInputCaches } from "@/lib/cache-busting";
import { detayliMaliyetOnbellegi, maliyetGirdileriniOku, maliyetGovdesiniKolonlaraCevir } from "@/lib/product-cost-cache";
import { maliyetCakisti, variantCostInput } from "@/lib/product-cost-input";
import { maliyetAlanlari } from "@/core/cost-snapshot";

export const dynamic = "force-dynamic";

/**
 * Bu ürünün üretim maliyetini (ve desi) AYNI varyant grubundaki TÜM ürünlere (kendisi dahil) uygular.
 * Renk gibi değişen ama maliyeti aynı olan varyantlar için tek tıkla toplu maliyet.
 * Body, ürün detayındaki "Kaydet" ile aynı şekildedir: { cost: {...}, desi }.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const { cost, desi, memberIds, expectedCosts } = variantCostInput.parse(await req.json().catch(() => null));
    const kolonlar = maliyetGovdesiniKolonlaraCevir(cost);
    const girdiler = cost.costMode === "detailed" ? await maliyetGirdileriniOku() : null;
    const finalCost = girdiler
      ? { ...kolonlar, ...detayliMaliyetOnbellegi(kolonlar, girdiler.settings, girdiler.fiyatlar) }
      : kolonlar;

    // Üyelik denetimi ile yazmalar aynı işlemde. Onaydan sonra eklenen bir ürüne yazma.
    const result = await prisma.$transaction(async tx => {
      const product = await tx.product.findUnique({ where: { id }, select: { variantGroupId: true } });
      if (!product) return { status: 404, error: "Ürün bulunamadı" } as const;
      if (!product.variantGroupId) return { status: 400, error: "Bu ürün bir varyant grubunda değil" } as const;
      const members = await tx.product.findMany({
        where: { variantGroupId: product.variantGroupId },
        select: { id: true, desi: true, cost: { select: maliyetAlanlari } },
      });
      const ids = members.map(m => m.id);
      const expected = new Set(memberIds);
      if (memberIds && (expected.size !== ids.length || ids.some(pid => !expected.has(pid)))) {
        return { status: 409, error: "Varyant grubu değişti. Ürünü yenileyip tekrar kontrol et." } as const;
      }

      if (expectedCosts) {
        const once = new Map(expectedCosts.map(m => [m.id, m]));
        if (once.size !== expectedCosts.length || once.size !== members.length || members.some(m => {
          const ilk = once.get(m.id);
          return !ilk || maliyetCakisti(ilk, m, kolonlar, desi);
        })) {
          return { status: 409, error: "Bir varyantın maliyeti veya desisi değişti. Gruba yeni değer uygulanmadı." } as const;
        }
      }
      const existing = members.filter(m => m.cost).map(m => m.id);
      const fresh = members.filter(m => !m.cost);
      if (existing.length) {
        await tx.productCost.updateMany({ where: { productId: { in: existing } }, data: finalCost });
      }
      if (fresh.length) {
        await tx.productCost.createMany({ data: fresh.map(m => ({ productId: m.id, ...finalCost })) });
      }
      if (desi !== undefined) {
        await tx.product.updateMany({ where: { id: { in: ids } }, data: { desi } });
      }
      const saved = expectedCosts ? await tx.product.findMany({
        where: { variantGroupId: product.variantGroupId }, select: { id: true, desi: true, cost: { select: maliyetAlanlari } },
      }) : undefined;
      return { ids, saved };
    });
    if ("error" in result) return NextResponse.json({ error: result.error }, { status: result.status });
    bustProfitInputCaches();
    return NextResponse.json({ ok: true, count: result.ids.length, ids: result.ids, saved: result.saved });
  } catch (error) {
    return jsonError(error);
  }
}
