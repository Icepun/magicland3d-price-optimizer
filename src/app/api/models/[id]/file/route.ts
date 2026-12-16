import { NextResponse } from "next/server";
import fs from "node:fs";
import { Readable } from "node:stream";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { getR2Config, openObjectStream } from "@/lib/r2";

export const dynamic = "force-dynamic";

/**
 * Model dosyasının ham baytları — istemcideki gcode görselleştirici (Web Worker parser) için.
 * Yerel dosya varsa diskten, yoksa R2'den okunur. Yanıt localhost içinde kalır.
 */
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const mf = await prisma.productModelFile.findUnique({
      where: { id },
      select: { r2Key: true, storedPath: true, originalName: true },
    });
    if (!mf) return NextResponse.json({ error: "Model dosyası bulunamadı" }, { status: 404 });

    let kaynak: Readable;
    let boyut: number;
    if (mf.r2Key) {
      const cfg = await getR2Config();
      if (!cfg) return NextResponse.json({ error: "Bulut depolama ayarlı değil" }, { status: 400 });
      const { body, size } = await openObjectStream(mf.r2Key, cfg, req.signal);
      kaynak = Readable.from(body, { objectMode: false, signal: req.signal });
      boyut = size;
    } else {
      const st = await fs.promises.stat(mf.storedPath).catch(() => null);
      if (!st?.isFile()) return NextResponse.json({ error: "Dosya bu cihazda yok" }, { status: 404 });
      kaynak = fs.createReadStream(mf.storedPath, { signal: req.signal });
      boyut = st.size;
    }
    // Okuyucu yavaşsa dosyayı belleğe doldurma. İptal, alttaki okumayı da sonlandırır.
    const akis = Readable.toWeb(kaynak, {
      strategy: { highWaterMark: 256 * 1024, size: (c: Uint8Array) => c.byteLength },
    });
    return new Response(akis as ReadableStream<Uint8Array>, {
      headers: {
        "Content-Type": "application/octet-stream",
        ...(boyut > 0 ? { "Content-Length": String(boyut) } : {}),
        "Cache-Control": "no-store",
        "X-File-Name": encodeURIComponent(mf.originalName),
      },
    });
  } catch (error) {
    return jsonError(error);
  }
}
