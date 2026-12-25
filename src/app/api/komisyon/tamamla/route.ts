import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { jsonError } from "@/lib/api-error";
import { eksikKomisyonlariTamamla } from "@/lib/komisyon-tamamla";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";

const Schema = z.object({ urunIdleri: z.array(z.string().min(1)).max(200).optional() });

/** Boş komisyonları doldurur (bkz. lib/komisyon-tamamla). Pazaryerine hiçbir şey yazılmaz. */
export async function POST(req: NextRequest) {
  try {
    await ensureRuntimeSchema();
    const { urunIdleri } = Schema.parse(await req.json().catch(() => ({})));
    return NextResponse.json(await eksikKomisyonlariTamamla(urunIdleri));
  } catch (error) {
    return jsonError(error);
  }
}
