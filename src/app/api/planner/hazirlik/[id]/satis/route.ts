import { NextRequest, NextResponse } from "next/server";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { NO_STORE, hazirlikHataYaniti } from "@/lib/ozel-hazirlik-route";
import { SatisEkleSchema, satisEkle, stantDurumu } from "@/lib/stant-satis";

type Baglam = { params: Promise<{ id: string }> };

/** Stanttaki satışlar + ürün başına getirilen adet (fotoğrafsız: cihazlar bunu sık sorar). */
export async function GET(_req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    return NextResponse.json(await stantDurumu(id), NO_STORE);
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}

export async function POST(req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    return NextResponse.json(await satisEkle(id, SatisEkleSchema.parse(await req.json())), { status: 201 });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}
