import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { bosaltmaBaslat, bosaltmaGorunumu, bosaltmayiDurdur } from "@/lib/filament-bosaltma-isi";

export const dynamic = "force-dynamic";

const Schema = z.object({
  /** Boşaltılacak kafalar (0 tabanlı). */
  kafalar: z.array(z.number().int().min(0).max(3)).min(1).max(4),
});

type Baglam = { params: Promise<{ id: string }> };

/** Süren ya da az önce biten boşaltma işi (yoksa null). Pencere bunu izler. */
export async function GET(_req: NextRequest, { params }: Baglam) {
  const { id } = await params;
  return NextResponse.json({ is: bosaltmaGorunumu(id) ?? null });
}

/** Kalan kafalardan vazgeç (süren kafa yarıda kesilmez) ya da biten işin sonucunu kapat. */
export async function DELETE(_req: NextRequest, { params }: Baglam) {
  const { id } = await params;
  return NextResponse.json({ is: bosaltmayiDurdur(id) ?? null });
}

/**
 * FİLAMENT BOŞALT (Snapmaker U1) — yazıcı ekranındaki "Filament boşalt"ın bilgisayardan hâli.
 * İş arka planda yürür, yanıt hemen döner; ilerleme GET ile okunur. Aynı yazıcıda o sırada baskı
 * başlatılamasın diye baskı kilidi tutulur (bkz. lib/filament-bosaltma-isi).
 */
export async function POST(req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const { kafalar } = Schema.parse(await req.json());
    const cfg = await prisma.printerConfig.findUnique({
      where: { id },
      select: { id: true, name: true, host: true, port: true, brand: true },
    });
    if (!cfg) return NextResponse.json({ error: "Yazıcı bulunamadı" }, { status: 404 });
    if ((cfg.brand ?? "").toLowerCase() !== "snapmaker") {
      return NextResponse.json({ error: "Bu yazıcıda filament boşaltma uygulamadan yapılamıyor." }, { status: 400 });
    }
    if (!bosaltmaBaslat({ id: cfg.id, name: cfg.name, host: cfg.host, port: cfg.port ?? 7125 }, kafalar)) {
      return NextResponse.json({ error: "Bu yazıcıda başka bir işlem sürüyor. Bitince tekrar dene." }, { status: 409 });
    }
    return NextResponse.json({ is: bosaltmaGorunumu(cfg.id) }, { status: 202 });
  } catch (error) {
    return jsonError(error);
  }
}
