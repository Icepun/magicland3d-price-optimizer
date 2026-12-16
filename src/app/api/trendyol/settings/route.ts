import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  getPublicTrendyolSettings,
  saveTrendyolSettings,
} from "@/services/trendyol-settings";
import { baglantiKaydet } from "@/lib/ortak-kimlik-deposu";
import { jsonError } from "@/lib/api-error";

const Schema = z.object({
  sellerId: z.string().trim().min(1),
  integrationReferenceCode: z.string().optional(),
  apiKey: z.string().optional(),
  apiSecret: z.string().optional(),
  environment: z.enum(["prod", "stage"]).default("prod"),
  integratorName: z.string().trim().min(1).max(30).default("SelfIntegration"),
});

export async function GET() {
  try {
    return NextResponse.json(await getPublicTrendyolSettings());
  } catch {
    return NextResponse.json({ error: "Trendyol ayarları okunamadı. Tekrar dene." }, { status: 503 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const data = Schema.parse(await req.json());
    await baglantiKaydet("trendyol", () => saveTrendyolSettings(data));
    return NextResponse.json(await getPublicTrendyolSettings());
  } catch (error) {
    return jsonError(error);
  }
}
