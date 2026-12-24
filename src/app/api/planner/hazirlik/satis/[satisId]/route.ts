import { NextRequest, NextResponse } from "next/server";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { hazirlikHataYaniti } from "@/lib/ozel-hazirlik-route";
import { SatisDuzenleSchema, satisDuzenle, satisSil } from "@/lib/stant-satis";

type Baglam = { params: Promise<{ satisId: string }> };

/** Satışın ödeme türünü ya da fiyatını düzelt. */
export async function PATCH(req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { satisId } = await params;
    await satisDuzenle(satisId, SatisDuzenleSchema.parse(await req.json()));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}

/** Satışı geri al. */
export async function DELETE(_req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { satisId } = await params;
    await satisSil(satisId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}
