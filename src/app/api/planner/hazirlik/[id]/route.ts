import { NextRequest, NextResponse } from "next/server";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { ListeGuncelleSchema, listeDetayi, listeGuncelle, listeSil } from "@/lib/ozel-hazirlik";
import { NO_STORE, hazirlikHataYaniti } from "@/lib/ozel-hazirlik-route";

type Baglam = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    return NextResponse.json(await listeDetayi(id), NO_STORE);
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}

export async function PATCH(req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    await listeGuncelle(id, ListeGuncelleSchema.parse(await req.json()));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}

export async function DELETE(_req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    await listeSil(id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return hazirlikHataYaniti(error);
  }
}
