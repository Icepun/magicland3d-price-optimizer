import { NextRequest, NextResponse } from "next/server";
import { bustInventoryAlertCaches } from "@/lib/cache-busting";
import { z } from "zod";
import { remotePrisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { SEALED_TOLERANCE_GRAMS, nearestColor, slugifyTr, spoolGroupKey } from "@/core/filament-groups";
import { watchFilamentGroup } from "@/lib/filament-settings";

const UpdateSchema = z.object({
  name: z.string().min(1).optional(),
  material: z.string().optional(),
  colorName: z.string().nullable().optional(),
  colorHex: z.string().optional(),
  colorKey: z.string().nullable().optional(),
  brand: z.string().nullable().optional(),
  totalGrams: z.coerce.number().positive().optional(),
  remainingGrams: z.coerce.number().min(0).optional(),
  expectedRemainingGrams: z.number().min(0).optional(),
  expectedTotalGrams: z.number().positive().optional(),
  spoolCost: z.coerce.number().min(0).nullable().optional(),
  reorderGrams: z.coerce.number().min(0).optional(),
  vendorUrl: z.string().nullable().optional(),
  /** null → makarayı KAPALI işaretle; tarih → açık. Genelde istemci göndermez, aşağıdaki ağ türetir. */
  openedAt: z.coerce.date().nullable().optional(),
  isActive: z.boolean().optional(),
});

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const { expectedRemainingGrams, expectedTotalGrams, ...input } = UpdateSchema.parse(await req.json());
    const data: Record<string, unknown> = { ...input };

    const current = await remotePrisma.filamentSpool.findUnique({ where: { id } });
    if (!current) return NextResponse.json({ error: "Makara bulunamadı" }, { status: 404 });
    // Kalan toplamdan büyük olamaz (yanlış girişte makara "taşan" görünüyordu).
    const conflict = () => NextResponse.json(
      { error: "Makaranın gramı değişti. Güncel miktarı kontrol edip düzenlemeyi yeniden aç." },
      { status: 409 }
    );
    if ((expectedRemainingGrams !== undefined && expectedRemainingGrams !== current.remainingGrams) ||
        (expectedTotalGrams !== undefined && expectedTotalGrams !== current.totalGrams)) return conflict();
    const sonToplam = input.totalGrams ?? current.totalGrams;
    const sonKalan = input.remainingGrams ?? current.remainingGrams;
    if (sonKalan > sonToplam) {
      return NextResponse.json({ error: "Kalan gram toplamdan büyük olamaz." }, { status: 400 });
    }

    // Renk adı değişirse gruplama anahtarı da onunla birlikte yazılmalı — yoksa makara eski
    // grupta asılı kalır ve kullanıcı rengi düzeltmesine rağmen kart değişmez.
    if (input.colorName !== undefined && input.colorKey === undefined) {
      const nextName = (input.colorName ?? "").trim();
      data.colorKey = nextName
        ? slugifyTr(nextName)
        : nearestColor(input.colorHex ?? current.colorHex).key;
    } else if (input.colorKey !== undefined) {
      data.colorKey = slugifyTr(input.colorKey ?? "") || null;
    }

    // KAPALI/AÇIK GÜVENLİK AĞI — istemci openedAt göndermese bile durum gramla tutarlı kalsın.
    // Hem masaüstündeki hem telefondaki "Dolu" butonu yalnız remainingGrams yazıyor; bu ağ olmadan
    // bir kez tüketilen makara sonsuza dek "açık" görünür ve kapalı sayısı kalıcı olarak eksik çıkar.
    // Yalnız ad veya fiyat düzenlenince açılmış dolu makara tekrar kapalı sayılmasın.
    if (input.openedAt === undefined && (sonKalan !== current.remainingGrams || sonToplam !== current.totalGrams)) {
      data.openedAt = sonKalan >= sonToplam - SEALED_TOLERANCE_GRAMS ? null : current.openedAt ?? new Date();
    }

    // Okuma ile yazma arasında telefondan tüketim geldiyse o gramı geri yazma.
    const updated = await remotePrisma.filamentSpool.update({
      where: { id, remainingGrams: current.remainingGrams, totalGrams: current.totalGrams },
      data,
    }).catch(error => {
      if (isMissingRow(error)) return null;
      throw error;
    });
    if (!updated) return conflict();
    await watchFilamentGroup(spoolGroupKey(updated), `${updated.colorName ?? ""} ${updated.material}`.trim());

    // Uyarı taraması hem makarayı hem izleme kaydını okur; ikisi de yazıldıktan SONRA düşülür.
    bustInventoryAlertCaches(); // kalan gram/eşik değişti → zildeki uyarı bekletmesin
    return NextResponse.json(updated);
  } catch (error) {
    return jsonError(error);
  }
}

/** Prisma "silinecek satır yok" hatası — makara zaten gitmişse silme başarısız SAYILMAZ. */
function isMissingRow(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2025"
  );
}

export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;

    // Grup izleme kaydına (filamentWatch:<grup>) DOKUNULMAZ: son makara silinse bile
    // "bu renk bitti" uyarısı o kayıttan üretiliyor.
    try {
      await remotePrisma.filamentSpool.delete({ where: { id } });
    } catch (error) {
      // Liste eski olduğu ya da iki kez tıklandığı için satır çoktan gitmiş olabilir; kullanıcı
      // açısından sonuç aynı. Yine de önbellek düşürülür ki ekran gerçekten güncellensin.
      if (!isMissingRow(error)) throw error;
      bustInventoryAlertCaches();
      return NextResponse.json({ ok: true });
    }

    // Tüketim kayıtları makarayla birlikte gider. Şemada ilişki "cascade" tanımlı ama çalışma anı
    // tablosunda yabancı anahtar yok, yani veritabanı bunu kendiliğinden yapmıyor.
    // Ayrı ifade olarak koşuyor: $transaction uzak veritabanında tüm uygulamayı kilitliyor.
    //
    // KENDİ try/catch'inde: makara BU NOKTADA zaten kalıcı olarak silindi. Buradaki bir ağ
    // hatası dışarı sızsaydı istemci silmeyi "başarısız" sayıp satırı geri koyar, ardından
    // tazeleme onu yeniden yok ederdi — kullanıcı çelişkili bir hata görürdü. Üstelik önbellek
    // de düşürülmemiş olurdu. Artıkta kalan tüketim satırı zararsızdır; sessizce geçiyoruz.
    try {
      await remotePrisma.filamentUsage.deleteMany({ where: { spoolId: id } });
    } catch {
      /* makara gitti; öksüz tüketim satırı bir sonraki temizlikte düşer */
    }

    bustInventoryAlertCaches(); // silinen makaranın uyarısı ekranda kalmasın
    return NextResponse.json({ ok: true });
  } catch (error) {
    return jsonError(error);
  }
}
