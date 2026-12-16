import { bayatOnbellegiDusur, BAYAT_ONBELLEK } from "@/core/printers/bayat-onbellek";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma, remotePrisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { printerSettings, samePrinterEndpoint } from "@/lib/printer-public";
import { invalidatePrinterConfigs, yaziciBaglantisiniBirak } from "@/core/printers/status-cache";
import { bustModelCaches } from "@/lib/cache-busting";
import { clearMoonrakerCaps, clearMoonrakerPort } from "@/core/printers/moonraker";
import { yaziciModelDosyalariniSil } from "@/lib/model-file-cleanup";

const UpdateSchema = z.object({
  name: z.string().min(1).optional(),
  brand: z.enum(["elegoo", "snapmaker", "bambu"]).optional(),
  model: z.string().nullable().optional(),
  type: z.enum(["moonraker", "bambu"]).optional(),
  host: z.string().min(1).optional(),
  port: z.coerce.number().int().min(1).max(65535).optional(),
  accent: z.string().nullable().optional(),
  accessCode: z.string().trim().nullable().optional(),
  serial: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
  sortOrder: z.coerce.number().int().optional(),
});

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const data = UpdateSchema.parse(await req.json());
    const before = await prisma.printerConfig.findUnique({ where: { id } });
    if (!before) return NextResponse.json({ error: "Yazıcı bulunamadı." }, { status: 404 });
    if ((data.type ?? before.type) !== "bambu") {
      data.accessCode = null;
    } else if (data.accessCode === undefined && !samePrinterEndpoint(before, data)) {
      if (before.accessCode) {
        return NextResponse.json({ error: "Bağlantı bilgileri değişti. Bambu erişim kodunu yeniden gir." }, { status: 400 });
      }
      data.accessCode = null;
    }
    // Eşzamanlı bir bağlantı değişikliği varsa başka cihaza kod yazma.
    const { host, port, type, serial } = before;
    const updated = await prisma.printerConfig.update({ where: { id, host, port, type, serial }, data });
    invalidatePrinterConfigs();
    bustModelCaches();
    // İsim, sıra veya renk değişikliği açık MQTT oturumunu ve bekleyen parça
    // iptallerini bozmamalı. Gerçek bağlantı değiştiğinde eski ölçümü de bırak.
    const adresDegisti = before.type !== updated.type || before.host !== updated.host || before.port !== updated.port;
    const kimlikDegisti = before.type === "bambu" &&
      (before.serial !== updated.serial || before.accessCode !== updated.accessCode);
    if (adresDegisti || kimlikDegisti || !updated.enabled) {
      yaziciBaglantisiniBirak(before);
    }
    if (adresDegisti) {
      clearMoonrakerCaps(before.host);
      clearMoonrakerCaps(updated.host);
      clearMoonrakerPort(before.host);
      clearMoonrakerPort(updated.host);
    }
    return NextResponse.json(printerSettings(updated), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return jsonError(error instanceof z.ZodError ? error : new Error("Yazıcı güncellenemedi. Listeyi yenileyip tekrar dene."));
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const cfg = await prisma.printerConfig.findUnique({ where: { id } });
    /**
     * ?withFiles=1 → yazıcının model dosyaları da silinir.
     *
     * Varsayılan olarak SİLMİYORUZ: dosyalar kullanıcının yüklediği içerik. Ama silinmezlerse
     * hiçbir ekranda görünmez hâle gelirler (ürün kartındaki yazıcı sekmesi kaybolur) ve
     * bulutta yer kaplamaya devam ederler — bu yüzden "Yönet" ekranı hem silmeden önce sorar
     * hem de kalanları listeleyip sonradan temizlemeye izin verir.
     */
    if (new URL(req.url).searchParams.get("withFiles") === "1") {
      await yaziciModelDosyalariniSil(id);
    }
    // İlişkili ürün eşleştirmelerini + son-bilinen slot snapshot'ını da temizle (yetim satır kalmasın)
    await prisma.printFileProduct.deleteMany({ where: { printerConfigId: id } });
    bayatOnbellegiDusur(BAYAT_ONBELLEK.eslesmeler);
    bayatOnbellegiDusur(BAYAT_ONBELLEK.eslesenUrunler);
    await prisma.appSetting.deleteMany({
      where: { key: { in: [`slotSnapshot:${id}`, `printerStorageCapacity:${id}`] } },
    });
    // Canlı durum satırı ve telefon komutları da gitmeli: zil tüm durum satırlarını okuyor —
    // hata/duraklatılmış anda silinen bir yazıcı zilde KALICI bir hayalet uyarı bırakıyordu
    // (sahada bir satır kalmıştı: Neptune 4 Plus). Bekleyen komut da artık uygulanamaz.
    await remotePrisma.printerSnapshot.deleteMany({ where: { printerConfigId: id } });
    await remotePrisma.printCommand.deleteMany({ where: { printerConfigId: id } });
    await prisma.printerConfig.delete({ where: { id } });
    invalidatePrinterConfigs();
    bustModelCaches();
    if (cfg) {
      yaziciBaglantisiniBirak(cfg);
      if (cfg.type === "moonraker") {
        clearMoonrakerCaps(cfg.host);
        clearMoonrakerPort(cfg.host);
      }
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return jsonError(error);
  }
}
