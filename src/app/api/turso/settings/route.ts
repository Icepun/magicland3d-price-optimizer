import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { clearTursoSettings, getPublicTursoSettings, saveTursoSettings } from "@/services/turso-settings";
import { tursoAddress } from "../../../../../electron/turso-store";

const headers = { "Cache-Control": "no-store" };
const SaveSchema = z.object({
  url: z.string().trim().refine(value => Boolean(tursoAddress(value))),
  authToken: z.string().trim().optional(),
});

function failure(error: string, status = 500) {
  return NextResponse.json({ error }, { status, headers });
}

export async function GET() {
  try {
    return NextResponse.json(await getPublicTursoSettings(), { headers });
  } catch {
    return failure("Turso ayarları okunamadı.");
  }
}

export async function POST(req: NextRequest) {
  const parsed = SaveSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return failure("Geçerli bir Turso adresi ve erişim anahtarı gir.", 400);
  try {
    if (!parsed.data.authToken) {
      const current = await getPublicTursoSettings();
      if (!current.hasAuthToken || parsed.data.url !== current.url) {
        return failure("Bu veritabanı için erişim anahtarını gir.", 400);
      }
    }
    await saveTursoSettings(parsed.data);
    return GET();
  } catch {
    return failure("Turso ayarları kaydedilemedi. Sistem anahtar deposunu ve dosya izinlerini kontrol et.");
  }
}

export async function DELETE() {
  try {
    await clearTursoSettings();
    return GET();
  } catch {
    return failure("Turso ayarları kaldırılamadı.");
  }
}
