import { randomUUID } from "node:crypto";
import { remotePrisma } from "@/lib/prisma";

/**
 * BİLGİSAYARLAR ARASI KİLİT — Mac ve Windows aynı anda açık olabilir; ikisi de aynı işi (Shopify'a
 * "teslim edildi" yazmak, HepsiJet'te gönderi açmak) aynı anda denememeli. `AppSetting` satırı kilittir:
 * `INSERT … ON CONFLICT DO NOTHING` yalnız birine başarı verir. Süreç kilit alıp çökerse satır kalır →
 * `omurMs` geçince başkası devralır.
 *
 * Değer `<epoch ms>:<rastgele>` — bırakırken yalnız KENDİ kilidimizi sileriz (devralınmışsa dokunmayız).
 */
export interface Kilit {
  anahtar: string;
  deger: string;
}

function anOku(deger: string | null | undefined): number {
  return Number(String(deger ?? "").split(":")[0]);
}

export async function kilitAl(anahtar: string, omurMs: number): Promise<Kilit | null> {
  const deger = `${Date.now()}:${randomUUID().slice(0, 8)}`;
  // ON CONFLICT: varsa sessizce eklemez (Prisma'nın "unique" hata kaydı günlüğü kirletmesin).
  const eklenen = await remotePrisma.$executeRawUnsafe(
    `INSERT INTO "AppSetting" ("key", "value") VALUES (?, ?) ON CONFLICT("key") DO NOTHING`,
    anahtar,
    deger
  );
  if (eklenen === 1) return { anahtar, deger };
  const mevcut = await remotePrisma.appSetting.findUnique({ where: { key: anahtar } });
  if (!mevcut) return null;
  const eski = anOku(mevcut.value);
  if (Number.isFinite(eski) && Date.now() - eski <= omurMs) return null;
  const r = await remotePrisma.appSetting.updateMany({ where: { key: anahtar, value: mevcut.value }, data: { value: deger } });
  return r.count === 1 ? { anahtar, deger } : null;
}

export async function kilitBirak(kilit: Kilit): Promise<void> {
  await remotePrisma.appSetting.deleteMany({ where: { key: kilit.anahtar, value: kilit.deger } }).catch(() => {});
}
