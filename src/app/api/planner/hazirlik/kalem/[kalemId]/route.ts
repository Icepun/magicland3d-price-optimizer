import { NextRequest, NextResponse } from "next/server";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { KalemGuncelleSchema, kalemGuncelle, kalemSil } from "@/lib/ozel-hazirlik";
import { hazirlikHataYaniti } from "@/lib/ozel-hazirlik-route";

type Baglam = { params: Promise<{ kalemId: string }> };

export async function PATCH(req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { kalemId } = await params;
    await kalemGuncelle(kalemId, KalemGuncelleSchema.parse(await req.json()));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}

export async function DELETE(_req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { kalemId } = await params;
    await kalemSil(kalemId);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}
