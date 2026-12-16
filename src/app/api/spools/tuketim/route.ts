import { NextResponse } from "next/server";
import { prisma, remotePrisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { coverageStart } from "@/lib/planner-insights";
import { kapsamBaslangiclari, satisAdetleri } from "@/lib/satis-hizi-veri";
import { filamentTuketimi } from "@/lib/filament-tuketim";

/**
 * Filament sayfası "kaç gün yeter": satılan ürünlerin reçete gramajından günlük tüketim.
 * Hesap @/lib/filament-tuketim (saf). Satış okuması Üretim Planı'yla AYNI kurallar.
 */
export async function GET(req: Request) {
  try {
    await ensureRuntimeSchema();
    const now = Date.now();
    const taze = new URL(req.url).searchParams.get("fresh") === "1";
    const [satis, stok] = await Promise.all([
      kapsamBaslangiclari(taze).then(async baslangiclar => {
        const kapsam = coverageStart(baslangiclar);
        const adetler = await satisAdetleri(now, kapsam, taze);
        const ids = adetler.map(a => a.productId);
        // Büyük kataloglarda SQLite'ın parametre sınırına girmeden tek okuma.
        const recipes = ids.length === 0 ? [] : await prisma.productCost.findMany({
          where: ids.length <= 400 ? { productId: { in: ids } } : undefined,
          select: { productId: true, filamentWeight: true, ekFilamentlerJson: true, wasteRate: true },
        });
        const byId = new Map(recipes.map(r => [r.productId, r]));
        const kalemler = adetler.map(({ productId, quantity }) => {
          const recipe = byId.get(productId);
          return {
            quantity,
            filamentWeight: recipe?.filamentWeight ?? null,
            ekFilamentlerJson: recipe?.ekFilamentlerJson ?? null,
            wasteRate: recipe?.wasteRate ?? null,
          };
        });
        return { kalemler, kapsam };
      }),
      remotePrisma.filamentSpool.aggregate({
        where: { isActive: true, remainingGrams: { gt: 0 } },
        _sum: { remainingGrams: true },
      }),
    ]);
    const sonuc = filamentTuketimi(satis.kalemler, stok._sum.remainingGrams ?? 0, satis.kapsam, now);
    return NextResponse.json(sonuc, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return jsonError(error);
  }
}
