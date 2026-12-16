import { NextRequest, NextResponse } from "next/server";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { KalemEkleSchema, kalemEkle } from "@/lib/ozel-hazirlik";
import { hazirlikHataYaniti } from "@/lib/ozel-hazirlik-route";

/** Listeye sistemdeki ürün(ler) ya da boş bir custom satır ekler. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    return NextResponse.json(await kalemEkle(id, KalemEkleSchema.parse(await req.json())), { status: 201 });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}
