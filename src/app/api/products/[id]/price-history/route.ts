import { NextRequest, NextResponse } from "next/server";
import { fiyatGecmisiSql } from "@/core/price-history";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";

type Hareket = {
  id: string; productId: string; oldPrice: number; newPrice: number;
  changeSource: string; changedMs: number | bigint; note: string | null;
};

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { searchParams } = new URL(req.url);
  const days = Number(searchParams.get("days") ?? 90);
  const limit = Number(searchParams.get("limit") ?? 200);
  const since = new Date();
  since.setDate(since.getDate() - days);
  if (!Number.isSafeInteger(days) || days < 1 || !Number.isFinite(since.getTime()) ||
      !Number.isSafeInteger(limit) || limit < 1) {
    return NextResponse.json({ error: "Gün ve kayıt sayısı pozitif tam sayı olmalı." }, { status: 400 });
  }
  await ensureRuntimeSchema();
  const { id } = await params;
  // Önce en yeni kayıtları sınırla. Grafik için yalnız bu kısa listeyi ters çevir.
  const rows = await prisma.$queryRawUnsafe<Hareket[]>(fiyatGecmisiSql(true), id, since.getTime(), limit);
  return NextResponse.json(rows.reverse().map(({ changedMs, note, ...row }) => ({
    ...row, changedAt: new Date(Number(changedMs)).toISOString(), note,
  })));
}
