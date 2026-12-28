import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { bambuMakaraBaslat, bambuMakaraGorunumu, bambuMakaraSonucunuKapat } from "@/lib/bambu-makara-isi";

export const dynamic = "force-dynamic";

/** `hedef`: yüklenecek makara (0 tabanlı); null = kafadaki filamenti boşalt. */
const Schema = z.object({ hedef: z.number().int().min(0).max(63).nullable() });
type Baglam = { params: Promise<{ id: string }> };

export async function GET(_req: NextRequest, { params }: Baglam) {
  return NextResponse.json({ is: bambuMakaraGorunumu((await params).id) ?? null });
}

export async function DELETE(_req: NextRequest, { params }: Baglam) {
  const { id } = await params;
  bambuMakaraSonucunuKapat(id);
  return NextResponse.json({ is: bambuMakaraGorunumu(id) ?? null });
}

export async function POST(req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const { hedef } = Schema.parse(await req.json());
    const c = await prisma.printerConfig.findUnique({ where: { id } });
    if (!c) return NextResponse.json({ error: "Yazıcı bulunamadı" }, { status: 404 });
    if (c.type !== "bambu" || !c.accessCode || !c.serial) {
      return NextResponse.json({ error: "Bu yazıcıda makara değişimi uygulamadan yapılamıyor." }, { status: 400 });
    }
    if (!bambuMakaraBaslat({ id: c.id, name: c.name, host: c.host, accessCode: c.accessCode, serial: c.serial }, hedef)) {
      return NextResponse.json({ error: "Bu yazıcıda başka bir işlem sürüyor. Bitince tekrar dene." }, { status: 409 });
    }
    return NextResponse.json({ is: bambuMakaraGorunumu(id) }, { status: 202 });
  } catch (error) {
    return jsonError(error);
  }
}
