import { NextResponse } from "next/server";
import { ZodError } from "zod";
import { jsonError } from "@/lib/api-error";
import { HazirlikHatasi } from "@/lib/ozel-hazirlik";

/** Özel hazırlık uçlarının ortak hata yanıtı. */
export function hazirlikHataYaniti(error: unknown) {
  if (error instanceof HazirlikHatasi) {
    return NextResponse.json({ error: error.message }, { status: error.status });
  }
  if (error instanceof ZodError || error instanceof SyntaxError) return jsonError(error, 400);
  return jsonError(error);
}

export const NO_STORE = { headers: { "Cache-Control": "no-store" } };
