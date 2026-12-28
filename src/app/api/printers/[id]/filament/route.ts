import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { bosaltmaBaslat, bosaltmaGorunumu, bosaltmayiDurdur, yeniFilamentSec } from "@/lib/filament-bosaltma-isi";
import { bitincePlani, bitincePlaniYaz } from "@/lib/bitince-bosalt";
import { getMoonrakerStatusCached } from "@/core/printers/status-cache";
import { renkKodu, U1_FILAMENT_TIPLERI } from "@/core/printers/filament-tipleri";

export const dynamic = "force-dynamic";

const kafa = z.number().int().min(0).max(3);
const Schema = z.object({
  /** Kafalar (0 tabanlı). Boş liste yalnız "bitince" planını kaldırmak için. */
  kafalar: z.array(kafa).max(4),
  /** `degistir`: boşalınca yeni makara beklenir ve takılınca yüklenir. */
  tur: z.enum(["bosalt", "degistir"]).default("bosalt"),
  /** `bitince`: süren baskı bitince yapılır. */
  zaman: z.enum(["simdi", "bitince"]).default("simdi"),
  hizli: z.boolean().optional(),
});
const RenkSchema = z.object({ kafa, renk: z.string(), tip: z.enum(U1_FILAMENT_TIPLERI).nullish() });

type Baglam = { params: Promise<{ id: string }> };
const gorunum = (id: string) => ({ is: bosaltmaGorunumu(id) ?? null, bitince: bitincePlani(id) ?? null });

/** Süren ya da az önce biten filament işi ve "bitince" planı. Pencere bunu izler. */
export async function GET(_req: NextRequest, { params }: Baglam) {
  return NextResponse.json(gorunum((await params).id));
}

/** Kalan kafalardan vazgeç (süren kafa yarıda kesilmez) ya da biten işin sonucunu kapat. */
export async function DELETE(_req: NextRequest, { params }: Baglam) {
  const { id } = await params;
  bosaltmayiDurdur(id);
  return NextResponse.json(gorunum(id));
}

/** Renk değiştirirken takılacak filamentin rengi. */
export async function PATCH(req: NextRequest, { params }: Baglam) {
  try {
    const { id } = await params;
    const b = RenkSchema.parse(await req.json());
    const renk = renkKodu(b.renk);
    if (!renk) return NextResponse.json({ error: "Renk tanınmadı." }, { status: 400 });
    if (!yeniFilamentSec(id, b.kafa, `#${renk}`, b.tip ?? null)) {
      return NextResponse.json({ error: "Renk değiştirme bitti. Rengi yazıcı kartından ayarla." }, { status: 409 });
    }
    return NextResponse.json(gorunum(id));
  } catch (error) {
    return jsonError(error);
  }
}

/**
 * FİLAMENT (Snapmaker U1) — boşalt, renk değiştir ya da "baskı bitince boşalt".
 * İş arka planda yürür, yanıt hemen döner; ilerleme GET ile okunur. Yazıcı hareket ederken baskı
 * başlatılamasın diye baskı kilidi tutulur (bkz. lib/filament-bosaltma-isi).
 */
export async function POST(req: NextRequest, { params }: Baglam) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const { kafalar, tur, zaman, hizli } = Schema.parse(await req.json());
    const cfg = await prisma.printerConfig.findUnique({
      where: { id },
      select: { id: true, name: true, host: true, port: true, brand: true },
    });
    if (!cfg) return NextResponse.json({ error: "Yazıcı bulunamadı" }, { status: 404 });
    if ((cfg.brand ?? "").toLowerCase() !== "snapmaker") {
      return NextResponse.json({ error: "Bu yazıcıda filament boşaltma uygulamadan yapılamıyor." }, { status: 400 });
    }
    const port = cfg.port ?? 7125;
    if (zaman === "bitince") {
      const st = await getMoonrakerStatusCached(cfg.host, port);
      if (kafalar.length && (!st.online || !st.filename || (st.state !== "printing" && st.state !== "paused"))) {
        return NextResponse.json({ error: "Süren bir baskı yok. Şimdi boşaltabilirsin." }, { status: 409 });
      }
      bitincePlaniYaz(cfg.id, st.filename ?? "", { kafalar, tur });
      return NextResponse.json(gorunum(cfg.id));
    }
    if (!kafalar.length) return NextResponse.json({ error: "Kafa seç." }, { status: 400 });
    if (!bosaltmaBaslat({ id: cfg.id, name: cfg.name, host: cfg.host, port }, kafalar, { tur, hizli })) {
      return NextResponse.json({ error: "Bu yazıcıda başka bir işlem sürüyor. Bitince tekrar dene." }, { status: 409 });
    }
    return NextResponse.json(gorunum(cfg.id), { status: 202 });
  } catch (error) {
    return jsonError(error);
  }
}
