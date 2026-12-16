import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { giderDegisikligi, giderKurali } from "@/lib/satis-gider-kurali";
import { bustProfitInputCaches } from "@/lib/cache-busting";

function bulunamadi() {
  return NextResponse.json({ error: "Gider kuralı bulunamadı." }, { status: 404 });
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const parsed = giderDegisikligi.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0].message }, { status: 400 });
  }
  await ensureRuntimeSchema();
  const eski = await prisma.expenseRule.findUnique({ where: { id } });
  if (!eski) return bulunamadi();
  const tam = giderKurali.safeParse({ ...eski, ...parsed.data });
  if (!tam.success) {
    return NextResponse.json({ error: tam.error.issues[0].message }, { status: 400 });
  }
  // Bir başka istemci doğrulanan iki sınırdan veya tür/tutar çiftinden birini değiştirmiş olabilir.
  const { type, value, minPrice, maxPrice } = eski;
  const rule = await prisma.expenseRule.update({
    where: { id, type, value, minPrice, maxPrice },
    data: parsed.data,
  }).catch((error: unknown) => {
    if (error && typeof error === "object" && "code" in error && error.code === "P2025") return null;
    throw error;
  });
  if (!rule) return NextResponse.json({ error: "Kural değişti. Listeyi yenileyip tekrar deneyin." }, { status: 409 });
  bustProfitInputCaches();
  return NextResponse.json(rule);
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  await ensureRuntimeSchema();
  const deleted = await prisma.expenseRule.deleteMany({ where: { id } });
  if (deleted.count === 0) return bulunamadi();
  bustProfitInputCaches();
  return NextResponse.json({ ok: true });
}
