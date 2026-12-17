import { NextRequest, NextResponse } from "next/server";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { SiraSchema, siraGuncelle } from "@/lib/ozel-hazirlik";
import { hazirlikHataYaniti } from "@/lib/ozel-hazirlik-route";

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    await siraGuncelle(id, SiraSchema.parse(await req.json()));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}
