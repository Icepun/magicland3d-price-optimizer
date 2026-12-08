import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { otomatikKargoAcikMi, otomatikKargoAyarla } from "@/lib/kargo/kargo-onay";
import { kargoHataYaniti } from "@/lib/kargo/api-yanit";

export const dynamic = "force-dynamic";

/** Yeni Shopify siparişine otomatik kargo — açık mı? (Entegrasyonlar → HepsiJet) */
export async function GET() {
  try {
    return NextResponse.json({ acik: await otomatikKargoAcikMi() }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return kargoHataYaniti(error);
  }
}

export async function PUT(req: NextRequest) {
  try {
    const { acik } = z.object({ acik: z.boolean() }).parse(await req.json());
    await otomatikKargoAyarla(acik);
    return NextResponse.json({ acik });
  } catch (error) {
    return kargoHataYaniti(error);
  }
}
