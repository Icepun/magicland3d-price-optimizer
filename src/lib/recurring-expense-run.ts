import { GIDER_KDV_ORANLARI } from "@/core/gider-kdv";
import { randomUUID } from "node:crypto";
import { remotePrisma } from "@/lib/prisma";
import { dbEpochMs, parseDbDate, toDbDate } from "@/lib/sqlite-date";
import { uretilecekler, type TekrarKurali, type UretilecekGider } from "@/lib/recurring-expense";
import { bustFinanceCaches } from "@/lib/cache-busting";

/**
 * Vakti gelen tekrarlayan giderleri gerçek gider kaydına dönüştürür.
 *
 * ⚠️ NET KÂRI DEĞİŞTİRİR. Bu yüzden çalışma şekli bilinçli olarak kısıtlı:
 *   • Yalnız günü GELMİŞ dönemler yazılır (kural: `recurring-expense.ts`).
 *   • Aynı kural + aynı dönem İKİ KEZ yazılamaz — burada mevcut dönemler okunarak,
 *     veritabanında da kısmi UNIQUE indeksle. Bu fonksiyon her sayfa açılışında
 *     çağrıldığı için tek katmanlı koruma yeterli değil.
 *   • Kullanıcının SİLDİĞİ otomatik dönem (`RecurringExpenseSkip`, v64) bir daha açılmaz — yine iki
 *     katman: okunan atla satırları + INSERT'in kendi `NOT EXISTS` koşulu (okuma ile yazma arasında
 *     silinen dönem de geri gelmesin). Eskiden silinen sabit gider bir sonraki açılışta geri
 *     geliyordu (denetim, 23 Kas 2026).
 *   • Yazılan satır `recurringId` taşır: kullanıcı hangi kaydın otomatik geldiğini görür,
 *     düzenleyebilir ve silebilir. Kuralın KDV oranı da kayda geçer.
 *
 * HAM SQL: `RecurringExpense` ve `ActualExpense.recurringId` şemaya bu sürümde eklendi;
 * üretilmiş Prisma istemcisi çalışan uygulamada kilitli olduğu için henüz tanımıyor.
 * Aynı yol `planner-insights` ucunda da kullanılıyor.
 *
 * PERFORMANS: uzak veritabanında her sorgu sıraya giriyor. Hiç kural yoksa TEK sorguda
 * çıkılır; yazılacak bir şey yoksa iki sorguda (var olan + atlanan dönemler tek sorguda). Yazma
 * en fazla 100 dönemlik gruplar halinde yapılır.
 */
export async function ensureRecurringExpenses(nowMs = Date.now()): Promise<number> {
  const kuralSatirlari = await remotePrisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT "id","name","category","amountKurus","dayOfMonth","startsAt","endsAt","note",${dbEpochMs("updatedAt")} AS "surum"
       FROM "RecurringExpense" WHERE "isActive" = 1`
  );
  if (kuralSatirlari.length === 0) return 0;

  // Açılmış VE kullanıcının sildiği dönemler aynı küme: ikisi de "bu dönemi açma" demek.
  // Atla tablosu okunamazsa üretim DURUR (hata yukarı çıkar) — silinen giderleri geri getirmektense
  // bu turu atlamak doğru; çağıranlar hatayı günlüğe yazıp devam ediyor.
  const varOlanlar = await remotePrisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
    `SELECT "recurringId","periodKey" FROM "ActualExpense"
      WHERE "recurringId" IS NOT NULL AND "periodKey" IS NOT NULL
     UNION ALL
     SELECT "recurringId","periodKey" FROM "RecurringExpenseSkip"`
  );
  const donemlerById = new Map<string, Set<string>>();
  for (const row of varOlanlar) {
    const id = String(row.recurringId ?? "");
    const period = String(row.periodKey ?? "");
    if (!id || !period) continue;
    let set = donemlerById.get(id);
    if (!set) {
      set = new Set<string>();
      donemlerById.set(id, set);
    }
    set.add(period);
  }

  const acilacak: UretilecekGider[] = [];
  const surumler = new Map<string, number>();
  for (const row of kuralSatirlari) {
    const id = String(row.id ?? "");
    if (!id) continue;
    if (row.surum == null) continue;
    surumler.set(id, Number(row.surum));
    const kural: TekrarKurali = {
      id,
      name: String(row.name ?? ""),
      category: row.category == null ? null : String(row.category),
      amountKurus: Number(row.amountKurus ?? 0),
      dayOfMonth: Number(row.dayOfMonth ?? 1),
      startsAtMs: parseDbDate(row.startsAt)?.getTime() ?? Number.NaN,
      endsAtMs: parseDbDate(row.endsAt)?.getTime() ?? null,
      isActive: true,
      note: row.note == null ? null : String(row.note),
    };
    acilacak.push(...uretilecekler(kural, donemlerById.get(id) ?? [], nowMs));
  }
  if (acilacak.length === 0) return 0;

  const simdi = toDbDate(new Date(nowMs));
  // Kural okuma ile yazma arasında değişmiş, kapatılmış veya silinmiş olabilir.
  // Kayıt anındaki sürümü doğrula. Eski adayları atla, sonraki tur yeni bilgileri okur.
  let eklenen = 0;
  for (let i = 0; i < acilacak.length; i += 100) {
    const grup = acilacak.slice(i, i + 100);
    const args = grup.flatMap(g => [
      randomUUID(), g.recurringId, g.periodKey, toDbDate(new Date(g.paidAtMs)), surumler.get(g.recurringId)!,
    ]);
    const sayi = await remotePrisma.$executeRawUnsafe(
      `INSERT OR IGNORE INTO "ActualExpense"
         ("id","name","category","amountKurus","paidAt","note","recurringId","periodKey","vatRate","createdAt","updatedAt")
       WITH aday(kimlik,kural,donem,tarih,surum) AS (VALUES ${grup.map(() => "(?,?,?,?,?)").join(",")})
       SELECT a.kimlik,r.name,r.category,r.amountKurus,a.tarih,r.note,r.id,a.donem,
              CASE WHEN r.vatRate IN (${GIDER_KDV_ORANLARI.join(",")}) THEN r.vatRate END,?,?
         FROM aday a JOIN "RecurringExpense" r ON r.id = a.kural
        WHERE r.isActive = 1 AND ${dbEpochMs("updatedAt")} = a.surum
          AND NOT EXISTS (
            SELECT 1 FROM "RecurringExpenseSkip" s WHERE s.recurringId = r.id AND s.periodKey = a.donem
          )`,
      ...args, simdi, simdi
    );
    eklenen += sayi;
    if (sayi > 0) bustFinanceCaches();
  }
  return eklenen;
}
