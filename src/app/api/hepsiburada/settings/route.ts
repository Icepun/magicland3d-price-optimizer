import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getPublicHepsiburadaSettings, saveHepsiburadaSettings } from "@/services/hepsiburada-settings";
import { baglantiKaydet } from "@/lib/ortak-kimlik-deposu";
import { jsonError } from "@/lib/api-error";

const Schema = z.object({
  merchantId: z.string().trim().min(1, "merchantId zorunlu"),
  secretKey: z.string().optional(),
  developerUsername: z.string().optional(),
  environment: z.enum(["test", "prod"]).optional(),
});

export async function GET() {
  try {
    return NextResponse.json(await getPublicHepsiburadaSettings());
  } catch {
    return NextResponse.json({ error: "Hepsiburada ayarları okunamadı. Tekrar dene." }, { status: 503 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const data = Schema.parse(await req.json());
    await baglantiKaydet("hepsiburada", () => saveHepsiburadaSettings(data));
    return NextResponse.json(await getPublicHepsiburadaSettings());
  } catch (error) {
    return jsonError(error);
  }
}
