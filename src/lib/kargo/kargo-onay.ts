import { remotePrisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { toDbDate } from "@/lib/sqlite-date";

/**
 * OTOMATİK KARGO KAYITLARI (`AppSetting`, Mac ve Windows ortak görür). Şema değişikliği yok.
 *
 *  • `kargo.oto.baslangic` — otomatik kargonun ilk çalıştığı an (epoch ms). Ondan ÖNCE gelen sipariş
 *    hiç ele alınmaz (açık eski siparişler Berke'nin panelden açtıklarıdır, ikinci gönderi açılmasın).
 *  • `kargo.oto.kapali` — "1" ise otomatik kargo kapalı (Entegrasyonlar → HepsiJet).
 *  • `kargo.oto.s.<sh-no>` — sipariş başına durum: "onay" (Berke'ye sorulacak) ya da "hata"
 *    (yeniden denenecek). Gönderi açılınca silinir.
 *
 * "Onay" bekleyen sipariş masaüstü ziline de düşer (`kargo-onay:<sh-no>`, tür "kargo"; telefona
 * push gitmez — fazla desi uyarısıyla aynı kural).
 */

export const OTO_BASLANGIC = "kargo.oto.baslangic";
export const OTO_KAPALI = "kargo.oto.kapali";
const DURUM_ONEKI = "kargo.oto.s.";

export type OtoDurum =
  | { d: "onay"; an: number; no: string; id: string; neden: string }
  | { d: "hata"; an: number; no: string; id: string; deneme: number; mesaj: string };

export const durumAnahtari = (kimlik: string) => `${DURUM_ONEKI}${kimlik}`;
const bildirimKimligi = (kimlik: string) => `kargo-onay:${kimlik}`;

export function durumCoz(deger: string | null | undefined): OtoDurum | null {
  if (!deger) return null;
  try {
    const j = JSON.parse(deger) as Partial<OtoDurum>;
    if (!j || typeof j.an !== "number" || typeof j.no !== "string" || typeof j.id !== "string") return null;
    if (j.d === "onay" && typeof j.neden === "string") return j as OtoDurum;
    if (j.d === "hata" && typeof j.deneme === "number") return { ...(j as OtoDurum & { d: "hata" }), mesaj: String(j.mesaj ?? "") };
    return null;
  } catch {
    return null;
  }
}

async function durumYaz(kimlik: string, durum: OtoDurum): Promise<void> {
  const value = JSON.stringify(durum);
  await remotePrisma.appSetting.upsert({
    where: { key: durumAnahtari(kimlik) },
    create: { key: durumAnahtari(kimlik), value },
    update: { value },
  });
}

export async function hataYaz(kimlik: string, durum: Omit<Extract<OtoDurum, { d: "hata" }>, "d">): Promise<void> {
  await durumYaz(kimlik, { d: "hata", ...durum });
}

/** Siparişi "onayın gerekiyor" durumuna al + masaüstü ziline tek bildirim. */
export async function onayaDus(kimlik: string, s: { no: string; id: string; neden: string }, simdi = Date.now()): Promise<void> {
  await durumYaz(kimlik, { d: "onay", an: simdi, ...s });
  await remotePrisma
    .$executeRawUnsafe(
      `INSERT OR IGNORE INTO "Notification" ("id","type","severity","title","body","href","createdAt") VALUES (?,?,?,?,?,?,?)`,
      bildirimKimligi(kimlik),
      "kargo",
      "warning",
      "Kargo için onayın gerekiyor",
      `${s.no} · ${s.neden}`,
      "/orders",
      toDbDate(new Date(simdi))
    )
    .catch(() => 0);
}

/** Gönderi açıldı (elle ya da otomatik) → onay/hata kaydı ve zil bildirimi kalkar. */
export async function onayiKapat(kimlik: string): Promise<void> {
  await remotePrisma.appSetting.deleteMany({ where: { key: durumAnahtari(kimlik) } }).catch(() => {});
  await remotePrisma.notification.deleteMany({ where: { id: bildirimKimligi(kimlik) } }).catch(() => {});
}

export interface KargoOnayi {
  siparisId: string;
  no: string;
  neden: string;
  an: number;
}

/** Onay bekleyen siparişler ("sh-<no>" → bilgi). Siparişler ekranı kargo durumlarıyla birlikte okur. */
export async function onayBekleyenler(): Promise<Record<string, KargoOnayi>> {
  await ensureRuntimeSchema();
  const satirlar = await remotePrisma.appSetting.findMany({ where: { key: { startsWith: DURUM_ONEKI } } });
  const sonuc: Record<string, KargoOnayi> = {};
  for (const s of satirlar) {
    const d = durumCoz(s.value);
    if (d?.d === "onay") sonuc[s.key.slice(DURUM_ONEKI.length)] = { siparisId: d.id, no: d.no, neden: d.neden, an: d.an };
  }
  return sonuc;
}

/** Otomatik kargo açık mı (varsayılan AÇIK). */
export async function otomatikKargoAcikMi(): Promise<boolean> {
  await ensureRuntimeSchema();
  const k = await remotePrisma.appSetting.findUnique({ where: { key: OTO_KAPALI } });
  return k?.value !== "1";
}

/**
 * Aç / kapat. Yeniden AÇILINCA başlangıç anı "şimdi"ye çekilir: kapalıyken gelen siparişlerin
 * kargosu Berke tarafından açılmış olabilir, onlara ikinci gönderi açılmaz.
 */
export async function otomatikKargoAyarla(acik: boolean, simdi = Date.now()): Promise<void> {
  await ensureRuntimeSchema();
  if (acik) {
    const onceki = await remotePrisma.appSetting.findUnique({ where: { key: OTO_KAPALI } });
    if (onceki?.value === "1") {
      await remotePrisma.appSetting.upsert({
        where: { key: OTO_BASLANGIC },
        create: { key: OTO_BASLANGIC, value: String(simdi) },
        update: { value: String(simdi) },
      });
    }
    await remotePrisma.appSetting.deleteMany({ where: { key: OTO_KAPALI } });
  } else {
    await remotePrisma.appSetting.upsert({ where: { key: OTO_KAPALI }, create: { key: OTO_KAPALI, value: "1" }, update: { value: "1" } });
  }
}

/** 30 günden eski durum kayıtlarını sil (sipariş çoktan kargolandı / kapandı). */
export async function eskiDurumlariBuda(simdi = Date.now()): Promise<number> {
  const satirlar = await remotePrisma.appSetting.findMany({ where: { key: { startsWith: DURUM_ONEKI } } });
  const eskiler = satirlar.filter((s) => {
    const d = durumCoz(s.value);
    return !d || simdi - d.an > 30 * 24 * 60 * 60_000;
  });
  if (eskiler.length === 0) return 0;
  await remotePrisma.appSetting.deleteMany({ where: { key: { in: eskiler.map((s) => s.key) } } });
  return eskiler.length;
}
