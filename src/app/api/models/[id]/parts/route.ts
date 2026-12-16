import { NextRequest, NextResponse } from "next/server";
import { printDialogModel } from "@/lib/print-dialog-model";
import { printerCfgCached } from "@/core/printers/config-cache";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { modelDosyaParcalari } from "@/lib/model-parts";
import { bedFrameFor } from "@/app/printers/panel-view";
import { vizKeyForModel } from "@/lib/gcode-viz/viz-anahtar";
import { isU1 } from "@/core/printers/u1-gcode";
import { bambuModel } from "@/core/printers/bambu-selection";

export const dynamic = "force-dynamic";

/**
 * Baskı BAŞLAMADAN dosyanın parçaları — başlatma penceresindeki "hangi parçalar basılsın?" seçimi.
 *
 * `?printerId=` hedef yazıcıdır: parça kimlikleri yazıcı türüne göre değişir (Bambu identify_id,
 * Klipper nesne adı) ve tepeden görünüşün ölçeği o yazıcının tablasıdır. Yanıt:
 *   { parts, neden?, frame, model3d }  — `model3d` 3B seçicinin önbellek anahtarıdır.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const printerId = req.nextUrl.searchParams.get("printerId");
    type Target = { type: string; brand: string | null; model: string | null };
    const [mf, target] = await Promise.all([
      printDialogModel(id),
      printerId ? printerCfgCached<Target>(printerId) : null,
    ]);
    if (!mf) return NextResponse.json({ error: "Model dosyası bulunamadı" }, { status: 404 });
    const printer = printerId ? target : await printerCfgCached<Target>(mf.printerConfigId);
    if (!printer) return NextResponse.json({ error: "Yazıcı bulunamadı" }, { status: 404 });

    const bambu = printer.type === "bambu" || printer.brand === "bambu";
    const sonuc = await modelDosyaParcalari(mf, bambu);
    return NextResponse.json({
      ...sonuc,
      canOptimize: (isU1(printer) && /^(gcode|gco|g)$/i.test(mf.fileType)) ||
        (!!bambuModel(printer) && mf.fileType === "3mf"),
      frame: bedFrameFor(printer.brand ?? "", printer.model ?? ""),
      model3d: { fileId: mf.id, cacheKey: vizKeyForModel(mf) },
    });
  } catch (error) {
    return jsonError(error);
  }
}
