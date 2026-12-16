import { NextRequest, NextResponse } from "next/server";
import { remotePrisma } from "@/lib/prisma";
import { z } from "zod";
import { PREP_READ_SQL, prepReadSince, prepStatements } from "@/core/prep-writer";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";

/**
 * Paketleme "hazırlandı" işaretleri — MASAÜSTÜ VE TELEFON ORTAK.
 *
 * Eskiden bu işaretler tarayıcının oturum deposundaydı: masaüstünde işaretlediğin ürün
 * telefonda işaretsiz görünüyordu ve sayfayı kapatınca kayboluyordu. Artık tek kaynak
 * `PrepDone` tablosu (şema v46); satırın anahtarı ortak çekirdeğin ürettiği `key`.
 */
export async function GET() {
  await ensureRuntimeSchema();
  const rows = await remotePrisma.$queryRawUnsafe<{ key: string }[]>(PREP_READ_SQL, prepReadSince());
  return NextResponse.json(
    { keys: rows.map((r) => r.key) },
    { headers: { "Cache-Control": "no-store" } }
  );
}

const Keys = z.array(z.string().startsWith("v2:").min(4).max(4096)).min(1).max(25_000);

async function write(keys: string[], done: boolean) {
  await ensureRuntimeSchema();
  const queries = prepStatements(keys, done).map(({ sql, args }) => remotePrisma.$executeRawUnsafe(sql, ...args));
  if (queries.length === 1) await queries[0];
  else await remotePrisma.$transaction(queries);
  return NextResponse.json({ ok: true });
}

export async function POST(req: NextRequest) {
  const body = z.object({ keys: Keys, done: z.boolean() }).safeParse(await req.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: "İşaret bilgisi geçersiz." }, { status: 400 });
  return write(body.data.keys, body.data.done);
}

export async function DELETE(req: NextRequest) {
  const body = z.object({ keys: Keys }).safeParse(await req.json().catch(() => null));
  if (!body.success) return NextResponse.json({ error: "Temizlenecek işaretler gerekli." }, { status: 400 });
  return write(body.data.keys, false);
}
