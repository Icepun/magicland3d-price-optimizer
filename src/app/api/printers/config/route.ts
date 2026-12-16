import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { printerSettings, printerPublicSelect } from "@/lib/printer-public";
import { invalidatePrinterConfigs } from "@/core/printers/status-cache";
import { bustModelCaches } from "@/lib/cache-busting";
import { clearMoonrakerCaps, clearMoonrakerPort } from "@/core/printers/moonraker";

export const dynamic = "force-dynamic";

const CreateSchema = z.object({
  name: z.string().min(1, "Ad zorunlu"),
  brand: z.enum(["elegoo", "snapmaker", "bambu"]).default("elegoo"),
  model: z.string().nullable().optional(),
  type: z.enum(["moonraker", "bambu"]).default("moonraker"),
  host: z.string().min(1, "IP/host zorunlu"),
  port: z.coerce.number().int().min(1).max(65535).default(7125),
  accent: z.string().nullable().optional(),
  accessCode: z.string().trim().nullable().optional(),
  serial: z.string().nullable().optional(),
});

export async function GET() {
  try {
    await ensureRuntimeSchema();
    const list = await prisma.printerConfig.findMany({
      select: { ...printerPublicSelect, accessCode: true },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    });
    return NextResponse.json(list.map(printerSettings), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    // Okunamadı ≠ yazıcı yok: arayüz hata gösterir ("Henüz yazıcı eklenmedi" değil).
    return jsonError(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    await ensureRuntimeSchema();
    const data = CreateSchema.parse(await req.json());
    if (data.type !== "bambu") data.accessCode = null;
    const sortOrder = await prisma.printerConfig.count();
    const created = await prisma.printerConfig.create({ data: { ...data, sortOrder } });
    // Panel 15sn'lik yapılandırma önbelleğini kullanıyor; geçersiz kılmazsak yeni yazıcı
    // 15 saniye görünmez. Aynı adreste daha önce başka bir yazıcı varsa ondan kalan yetenek
    // tablosu ve bağlantı portu da unutulur — yeni cihaz sıfırdan keşfedilsin.
    invalidatePrinterConfigs();
    bustModelCaches(); // Model Kütüphanesi sütunları yazıcı listesinden geliyor
    clearMoonrakerCaps(created.host);
    clearMoonrakerPort(created.host);
    return NextResponse.json(printerSettings(created), { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    // Prisma hata metni yazılan alanların değerlerini içerebilir.
    return jsonError(error instanceof z.ZodError ? error : new Error("Yazıcı eklenemedi."));
  }
}
