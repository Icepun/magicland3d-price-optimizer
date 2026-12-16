import { NextRequest, NextResponse } from "next/server";
import { printerCfgCached } from "@/core/printers/config-cache";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { fetchMoonrakerParts } from "@/core/printers/moonraker";
import { bambuAtlamaGorunumu, bambuAyniBaski, getBambuStatus, mapBambuState } from "@/core/printers/bambu";
import { bambuNesnePoligonlari } from "@/core/printers/bambu-objects";
import { bambuAtlamaDenetiminiHazirla, bambuParcaBilgisi } from "@/lib/bambu-parts";
import { bambuSecimAdi } from "@/lib/bambu-selection-store";

export const dynamic = "force-dynamic";

type Cfg = { host: string; port: number; type: string; brand: string | null; accessCode: string | null; serial: string | null };

/**
 * Tabladaki parçalar — ad, merkez ve tepeden görünüş poligonu (tabla mm).
 *
 * AYRI bir uçtur çünkü yanıt ~3,8 KB ve %96'sı poligonlardan ibaret; 5 saniyelik panel
 * yoklamasına bindirilemez. Baskı boyunca değişmediği için yalnız seçici diyalog açılırken
 * bir kez çekilir.
 *
 * BAMBU: yazıcı parça listesini vermiyor — basılan 3MF'in kendisinden okunur (bkz.
 * lib/bambu-parts). Parça "adı" yazıcıya gidecek kimliktir (identify_id); ekranda ham ad
 * gösterilmediği için sorun değil. Parça yoksa `neden` kullanıcıya tek satır açıklama taşır.
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    // Panel bu ucu 5 sn'de bir çağırıyor; yapılandırma neredeyse hiç değişmiyor →
    // kısa ömürlü önbellek (ayar kaydedilince temizlenir).
    const cfg = await printerCfgCached<Cfg>(id);
    if (!cfg?.host) return NextResponse.json({ parts: [] });

    if (cfg.type === "bambu" || cfg.brand === "bambu") {
      if (!cfg.accessCode || !cfg.serial) {
        return NextResponse.json({ parts: [], neden: "Bu yazıcı için erişim kodu girilmemiş." });
      }
      const s = await getBambuStatus(cfg.host, cfg.accessCode, cfg.serial);
      const durum = mapBambuState(s.gcodeState);
      if ((durum !== "printing" && durum !== "paused") || !s.filename) {
        return NextResponse.json({ parts: [], neden: "Baskı sürerken kullanılabilir." });
      }
      const bilgi = await bambuParcaBilgisi(id, s.filename);
      if (!s.jobKey || !bambuAyniBaski(cfg.host, cfg.accessCode, cfg.serial, s.jobKey)) {
        return NextResponse.json({ parts: [], neden: "Baskı değişti veya doğrulanamadı. Parça listesini yeniden aç." });
      }
      if (!bilgi) {
        const neden = bambuSecimAdi(s.filename)
          ? "Gönderilen parça seçimi bu bilgisayarda doğrulanamadı. Yanlış parçayı atlamamak için iptal kapalı."
          : "Bu baskının dosyası kütüphanede yok, parçalar okunamadı.";
        return NextResponse.json({ parts: [], neden });
      }
      if (!bilgi.etiketli) {
        return NextResponse.json({
          parts: [],
          neden: "Bu baskıda parça etiketi yok. Dilimleyicide nesne etiketlemeyi açıp yeniden dilimle.",
        });
      }
      bambuAtlamaDenetiminiHazirla(id, cfg.host, cfg.accessCode, cfg.serial);
      const g = bambuAtlamaGorunumu(cfg.host, cfg.accessCode, cfg.serial);
      return NextResponse.json({
        parts: bambuNesnePoligonlari(bilgi.nesneler),
        jobKey: s.jobKey,
        excluded: g.atlanan.map(String),
        pending: g.bekleyen.map(String),
        failed: g.atlanmayan.map(String),
      });
    }

    return NextResponse.json(await fetchMoonrakerParts(cfg.host, cfg.port ?? 7125));
  } catch (error) {
    return jsonError(error);
  }
}
