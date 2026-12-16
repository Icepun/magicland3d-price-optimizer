import { NextRequest, NextResponse } from "next/server";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { ListeOlusturSchema, listeOlustur, listeleriGetir } from "@/lib/ozel-hazirlik";
import { NO_STORE, hazirlikHataYaniti } from "@/lib/ozel-hazirlik-route";

/** Özel hazırlık (fuar/stant) listeleri. */
export async function GET() {
  try {
    await ensureRuntimeSchema();
    return NextResponse.json({ listeler: await listeleriGetir() }, NO_STORE);
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureRuntimeSchema();
    const girdi = ListeOlusturSchema.parse(await req.json());
    return NextResponse.json(await listeOlustur(girdi), { status: 201 });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}
