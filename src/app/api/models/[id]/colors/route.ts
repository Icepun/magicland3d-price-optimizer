import { NextRequest, NextResponse } from "next/server";
import { printDialogColors, printDialogModel } from "@/lib/print-dialog-model";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";

export const dynamic = "force-dynamic";

/** Renkler ve parçalar ortak model kaydını paralel okur. */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const mf = await printDialogModel(id);
    if (!mf) return NextResponse.json({ error: "Model dosyası bulunamadı" }, { status: 404 });
    return NextResponse.json({ ...await printDialogColors(mf), originalName: mf.originalName });
  } catch (error) {
    return jsonError(error);
  }
}
