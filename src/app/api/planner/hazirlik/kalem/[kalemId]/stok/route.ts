import { NextRequest, NextResponse } from "next/server";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { hazirlikHataYaniti } from "@/lib/ozel-hazirlik-route";
import { StokSchema, stantStokYaz } from "@/lib/stant-satis";

/** Stantta kalan adedi elle gir. */
export async function PUT(req: NextRequest, { params }: { params: Promise<{ kalemId: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { kalemId } = await params;
    await stantStokYaz(kalemId, StokSchema.parse(await req.json()).kalan);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}
