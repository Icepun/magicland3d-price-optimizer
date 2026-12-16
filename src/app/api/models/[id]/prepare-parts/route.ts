import { readFile, stat } from "node:fs/promises";
import { NextRequest, NextResponse } from "next/server";
import { isU1, MAX_GCODE, GcodeError } from "@/core/printers/u1-gcode";
import { sameFamily } from "@/core/printers/printer-family";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { getPrintObject, getR2Config } from "@/lib/r2";
import { PrintDownloadError } from "@/lib/print-download";
import { prepareParts } from "@/lib/prepared-parts";
import { bambuModel } from "@/core/printers/bambu-selection";

export const dynamic = "force-dynamic";

function error(message: string, status = 400) {
  return NextResponse.json({ error: message }, { status });
}

// Yalnız ürünün kayıtlı dosyasını okur. Bu rota yazıcıya bağlanmaz ve dosya kabul etmez.
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const body = await req.json().catch(() => null);
    const printerId = body?.printerId, skip = body?.skipParts;
    if (typeof printerId !== "string" || !printerId || !Array.isArray(skip) || !skip.length || skip.length > 300 ||
        !skip.every((x: unknown) => typeof x === "string" && x.length > 0 && x.length <= 300)) {
      return error("Yazıcı ve parça seçimini kontrol et.");
    }
    await ensureRuntimeSchema();
    const { id } = await params;
    const mf = await prisma.productModelFile.findUnique({ where: { id } });
    if (!mf) return error("Baskı dosyası bulunamadı.", 404);
    const printer = await prisma.printerConfig.findUnique({ where: { id: printerId } });
    const model = printer && mf.fileType === "3mf" ? bambuModel(printer) : undefined;
    if (!printer?.enabled || (!model && !(isU1(printer) && /^(gcode|gco|g)$/i.test(mf.fileType)))) {
      return error("Bu yazıcı veya baskı dosyası için parça optimizasyonu desteklenmiyor.");
    }
    if (mf.printerConfigId !== printerId) {
      const source = await prisma.printerConfig.findUnique({ where: { id: mf.printerConfigId } });
      if (!source || !sameFamily(source, printer)) return error("Dosya bu yazıcı için hazırlanmamış.");
    }
    if (mf.sizeBytes > MAX_GCODE) return error("G-code dosyası 256 MB sınırını aşıyor.", 413);
    const cfg = mf.r2Key ? await getR2Config() : null;
    if (mf.r2Key && !cfg) throw new GcodeError("Bulut depolama ayarlarını kontrol et.");
    const preview = await prepareParts(mf, printerId, skip, async previous => {
      if (mf.r2Key && cfg) {
        return getPrintObject(mf.r2Key, cfg, {
          expectedSize: mf.sizeBytes, maxBytes: MAX_GCODE, signal: req.signal,
        }, previous);
      }
      if ((await stat(mf.storedPath)).size > MAX_GCODE) throw new GcodeError("G-code 256 MB sınırını aşıyor.");
      return { bytes: await readFile(mf.storedPath, { signal: req.signal }) };
    }, req.signal, model, cfg ?? undefined);
    return NextResponse.json(preview, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    if (req.signal.aborted) return error("Seçim iptal edildi.", 499);
    if (e instanceof GcodeError || e instanceof PrintDownloadError) return error(e.message, 422);
    return error("Kayıtlı G-code dosyası hazırlanamadı. Tekrar dene.", 500);
  }
}
