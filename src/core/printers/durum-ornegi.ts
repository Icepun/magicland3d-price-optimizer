import { remotePrisma } from "@/lib/prisma";
import { processSingleton } from "./process-singleton";
import { dilimBasi, SAKLAMA_GUN } from "@/lib/yazici-doluluk";
import { cacheSourceId } from "@/lib/cache-source";
import { gucNesli, turGuncel } from "./guc-durumu";

export type DolulukOlcumu = { printerConfigId: string; status: string; nowMs: number };
type Ornek = { id: string; dilim: number; status: string };
const bellek = processSingleton("relay_dolulukOrnekleri", () => ({
  kaynak: cacheSourceId(),
  son: new Map<string, Ornek>(),
  temizlik: 0,
  dilim: 0,
}));

/** Aynı beş dakikadaki ilk çevrimiçi ölçüm korunur. Çevrimdışı örnek,
 * bu bilgisayardan veya diğer masaüstünden gelen gerçek durumla düzeltilebilir. */
export async function durumOrnegiYaz(olcumler: readonly DolulukOlcumu[]): Promise<void> {
  if (!olcumler.length) return;
  const nesil = gucNesli();
  if (!turGuncel(nesil)) return;
  const kaynak = cacheSourceId();
  if (kaynak !== bellek.kaynak) {
    bellek.kaynak = kaynak;
    bellek.son.clear();
    bellek.temizlik = 0;
  }

  const bekleyen: Ornek[] = [];
  let simdi = 0;
  for (const { printerConfigId: id, status, nowMs } of olcumler) {
    simdi = Math.max(simdi, nowMs);
    const dilim = dilimBasi(nowMs);
    const onceki = bellek.son.get(id);
    if (onceki?.dilim === dilim && (onceki.status !== "offline" || status === "offline")) continue;
    const ornek = { id, dilim, status };
    // Yavaş yazmayı sonraki turda tekrarlama. Gecikmiş hata daha yeni bir kaydı silemez.
    bellek.son.set(id, ornek);
    bekleyen.push(ornek);
  }

  const dilim = dilimBasi(simdi);
  if (bellek.dilim !== dilim) {
    bellek.dilim = dilim;
    for (const [id, ornek] of bellek.son) if (ornek.dilim < dilim) bellek.son.delete(id);
  }

  // En çok 600 parametre. Sorgu metnine yalnız sabit yer tutucular eklenir.
  for (let i = 0; i < bekleyen.length; i += 200) {
    const grup = bekleyen.slice(i, i + 200);
    try {
      if (!turGuncel(nesil) || cacheSourceId() !== kaynak) throw new Error("Oturum değişti");
      await remotePrisma.$executeRawUnsafe(
        `INSERT INTO "PrinterStatusSample" ("printerConfigId", "bucketMs", "status")
         VALUES ${grup.map(() => "(?, ?, ?)").join(", ")}
         ON CONFLICT ("printerConfigId", "bucketMs") DO UPDATE SET "status" = excluded."status"
         WHERE "PrinterStatusSample"."status" = 'offline' AND excluded."status" <> 'offline'`,
        ...grup.flatMap(s => [s.id, s.dilim, s.status]),
      );
    } catch {
      for (const s of grup) if (bellek.son.get(s.id) === s) bellek.son.delete(s.id);
    }
  }

  if (simdi - bellek.temizlik > 3_600_000 && turGuncel(nesil) && cacheSourceId() === kaynak) {
    bellek.temizlik = simdi;
    try {
      await remotePrisma.$executeRawUnsafe(
        `DELETE FROM "PrinterStatusSample" WHERE "bucketMs" < ?`,
        simdi - SAKLAMA_GUN * 86_400_000,
      );
    } catch { /* sonraki saat dener */ }
  }
}

