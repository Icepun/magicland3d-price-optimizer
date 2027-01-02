import { ayniGiderOdemesi, GIDER_CAKISMASI, GIDER_ISTEK_KIMLIGI, giderOdemeTarihi } from "@core/gider-odeme";
import { execute, query, writeBatch } from "@/lib/turso";
import { ensureFinanceSchema, ensureManualOrderSchema } from "@/lib/db/schema";
import { FINANCE_CALCULATION_VERSION } from "@core/finance-version";
import { gecerliSiparisOrani, gecerliSiparisOraniSifirDahil } from "@core/order-commission";
import { dbEpochMs, toDbDate } from "@core/sqlite-date";
import { TUM_PLATFORMLAR } from "@core/ad-cost";
import { kargoBedeliDegisti } from "@core/hizmet-bedeli";
import { kargoBaglamiOku } from "@core/siparis-kargo";
import { gecerliGiderKdvOrani, giderNetKurus } from "@core/gider-kdv";

const ISTANBUL_TZ = "Europe/Istanbul";

export interface OrderFinanceSnapshotInput {
  platform: string;
  externalOrderId: string;
  orderNumber: string;
  orderedAt: number | string | Date;
  revenue: number;
  profit: number | null;
  profitPartial: boolean;
  statusKind: string;
  currency?: string;
  /** "platform" = Trendyol GERÇEK komisyonuyla düzeltilmiş kâr (masaüstüyle aynı anlam). */
  profitSource?: "calculated" | "platform";
  estimatedCommission?: number;
  actualCommission?: number | null;
  cargoContext?: string | null;
  cargo?: number | null;
  actualFees?: number | null;
  inputVatCredit?: number | null;
  outputVat?: number | null;
  returnLoss?: { loss: number; inputVatCredit: number };
  /**
   * Siparişin KALEMLERİ — ürün bazlı satış geçmişinin tek kaynağı (`OrderItemSnapshot`).
   *
   * ⚠️ Eskiden mobil yalnız sipariş TOPLAMINI yazıyordu. Telefonla çalışılan günlerde
   * (masaüstü kapalıyken) kalem geçmişinde delik oluşuyor; "satış hızı" (planner) ve ürün
   * bazlı ciro kırılımı o günleri sıfır sayıyordu — pazaryeri penceresi kayınca o veri BİR
   * DAHA geri gelmiyor. Boş bırakılırsa kalem yazılmaz (eski davranış).
   */
  items?: OrderItemSnapshotInput[];
}

export interface OrderItemSnapshotInput {
  productId: string | null;
  productName: string;
  quantity: number;
  unitPrice: number;
  /** Siparişte kesilen komisyon oranı (kesir). Boşsa kayıtlı değer korunur. */
  commissionRate?: number | null;
  /** Satırın satış KDV oranı (%) ve kargoya verme süresi (gün). Boşsa kayıtlı değer korunur. */
  vatRate?: number | null;
  dispatchDays?: number | null;
}

export interface ActualExpense {
  id: string;
  name: string;
  category: string | null;
  amountKurus: number;
  paidAt: string;
  note: string | null;
  createdAt: string;
  updatedAt: string;
  /** Dolu ise kayıt masaüstündeki sabit gider kuralından OTOMATİK açıldı (rozet). */
  recurringId: string | null;
  /** Giderin KDV oranı (%) — boş = KDV indirilmez (kural: `@core/gider-kdv`). */
  vatRate: number | null;
}

export interface ActualExpenseInput {
  name: string;
  category?: string | null;
  amountKurus: number;
  paidAt: string;
  note?: string | null;
  /** KDV oranı (%): null = Yok. Tutar KDV DAHİL girilir. */
  vatRate?: number | null;
}

/**
 * Reklam bütçesi değişince donmuş kârların zorla yeniden yazılacağı aralık: başlangıçtan
 * sonraki, platformu tutan siparişler ("all" = hepsi). Aralık dışı siparişlere dokunulmaz.
 */
export interface ReklamZorlama {
  baslangicMs: number;
  platform: string;
}

export interface MonthlyFinance {
  month: string;
  label: string;
  revenueKurus: number;
  orderProfitKurus: number;
  expensesKurus: number;
  netProfitKurus: number;
  orderCount: number;
  unknownProfitOrders: number;
  partialProfitOrders: number;
  incompleteOrders: number;
  unsupportedCurrencyOrders: number;
}

export interface MonthlyFinanceSummary {
  periods: MonthlyFinance[];
  historyStartedAt: string | null;
  lastSyncedAt: string | null;
}

interface SnapshotRow {
  orderedAt: string | number;
  revenueKurus: number;
  profitKurus: number | null;
  profitPartial: number | boolean;
  statusKind: string;
  currency: string;
  syncedAt: string | number;
  /** İade edilen siparişin zararı (net kuruş) — masaüstü v61; eski veritabanında kolon yok → undefined. */
  returnLossKurus?: number | null;
}

interface ExpenseRow {
  paidAt: string | number;
  amountKurus: number;
  /** v64 kolonu — masaüstü henüz güncellenmediyse yok (undefined). */
  vatRate?: number | null;
}

interface ManualFinanceRow extends SnapshotRow {
  syncedAt: string | number;
}

function genId(prefix: string): string {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

export function tlToKurus(value: number): number {
  if (!Number.isFinite(value)) throw new Error("Geçersiz para tutarı.");
  const sign = value < 0 ? -1 : 1;
  const [coefficient, exponent = "0"] = Math.abs(value).toString().split("e");
  const shifted = Number(`${coefficient}e${Number(exponent) + 2}`);
  const rounded = Math.round(shifted);
  const maxMagnitude = sign < 0 ? 2_147_483_648 : 2_147_483_647;
  if (!Number.isSafeInteger(rounded) || rounded > maxMagnitude) {
    throw new Error("Para tutarı desteklenen sınırı aşıyor.");
  }
  return sign * rounded;
}

export function yeniGiderIstekKimligi(): string {
  return genId("odeme_");
}

function validateExpenseInput(input: ActualExpenseInput): string {
  if (!input.name.trim() || input.name.trim().length > 120) {
    throw new Error("Gider adı 1-120 karakter olmalı.");
  }
  if (
    !Number.isSafeInteger(input.amountKurus) ||
    input.amountKurus <= 0 ||
    input.amountKurus > 2_147_483_647
  ) {
    throw new Error("Gider tutarı geçersiz.");
  }
  const date = giderOdemeTarihi(input.paidAt);
  if (!date) {
    throw new Error("Ödeme tarihi geçersiz.");
  }
  if ((input.category?.trim().length ?? 0) > 60) {
    throw new Error("Kategori en fazla 60 karakter olabilir.");
  }
  if ((input.note?.trim().length ?? 0) > 500) {
    throw new Error("Not en fazla 500 karakter olabilir.");
  }
  return date.toISOString();
}

function asDate(value: string | number | Date): Date {
  if (value instanceof Date) return value;
  if (typeof value === "number") {
    return new Date(value < 100_000_000_000 ? value * 1000 : value);
  }
  const numeric = /^\d+$/.test(value) ? Number(value) : null;
  return new Date(
    numeric == null ? value : numeric < 100_000_000_000 ? numeric * 1000 : numeric
  );
}

const ayFormati = new Intl.DateTimeFormat("en-CA", {
  timeZone: ISTANBUL_TZ,
  year: "numeric",
  month: "2-digit",
});

function monthKey(value: string | number | Date): string | null {
  const date = asDate(value);
  if (!Number.isFinite(date.getTime())) return null;
  const parts = ayFormati.formatToParts(date);
  const year = parts.find((part) => part.type === "year")?.value;
  const month = parts.find((part) => part.type === "month")?.value;
  return year && month ? `${year}-${month}` : null;
}

function currentMonthParts(now: Date): { year: number; month: number } {
  const key = monthKey(now) ?? now.toISOString().slice(0, 7);
  const [year, month] = key.split("-").map(Number);
  return { year, month };
}

function lastMonthKeys(count: number, now = new Date()): string[] {
  const { year, month } = currentMonthParts(now);
  const keys: string[] = [];
  for (let offset = count - 1; offset >= 0; offset--) {
    const serial = year * 12 + (month - 1) - offset;
    keys.push(`${Math.floor(serial / 12)}-${String((serial % 12) + 1).padStart(2, "0")}`);
  }
  return keys;
}

function monthLabel(key: string): string {
  return new Intl.DateTimeFormat("tr-TR", {
    month: "short",
    year: "2-digit",
    timeZone: ISTANBUL_TZ,
  }).format(new Date(`${key}-15T12:00:00.000Z`));
}

function isoOrNull(value: string | number | undefined): string | null {
  if (value == null) return null;
  const date = asDate(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/**
 * "Yakalanmış kârın üzerine yaz" koşulu — masaüstündeki shouldReplaceCapturedProfit
 * (src/lib/order-finance-snapshots.ts) ile BİREBİR aynı 4 madde:
 *   1) gelir değişti (iade / sipariş düzenleme)
 *   2) kâr ilk kez hesaplanabildi (NULL → değer)
 *   3) platform GERÇEK komisyonu geldi ya da tutarı değişti  ← mobilde EKSİKTİ
 *   4) kısmi hesap tamamlandı
 *   5) satır ESKİ hesap sürümüyle yazılmış — v4: telefonun reklam payı DÜŞÜLMEDEN kaydettiği
 *      kârlar yukarıdaki dört koşulun hiçbirine girmediği için asla düzelmiyordu
 *      (bkz. core/finance-version.ts). Tek seferlik yeniden yazmayı bu madde açar.
 * Değiştirirken masaüstü karşılığını da güncelle; parite testi ikisini karşılaştırır.
 * Kargo bedelini değiştiren bağlam farkı (firma, kargoya veriliş günü) metinden okunamadığı için
 * SQL'de değil, aşağıda `kargoDegisti` ile belirlenir ve FORCE koşulunu açar.
 * İSTİSNA (bilinçli): masaüstündeki "mikro ihracat bilgisi değişti" maddesi burada YOK — telefon
 * `microExportCountry` kolonunu yazmıyor; o satırları masaüstünün ilk yenilemesi düzeltir.
 */
const REPLACE_PROFIT_SQL = `
  "OrderFinanceSnapshot"."revenueKurus" <> excluded."revenueKurus"
  OR ("OrderFinanceSnapshot"."profitKurus" IS NULL AND excluded."profitKurus" IS NOT NULL)
  OR (excluded."profitSource" = 'platform'
      AND (COALESCE("OrderFinanceSnapshot"."profitSource", 'calculated') <> 'platform'
           OR "OrderFinanceSnapshot"."actualCommissionKurus" IS NOT excluded."actualCommissionKurus"
           OR (excluded."actualFeesKurus" IS NOT NULL
               AND "OrderFinanceSnapshot"."actualFeesKurus" IS NOT excluded."actualFeesKurus")))
  OR ("OrderFinanceSnapshot"."profitPartial" = 1
      AND excluded."profitPartial" = 0
      AND excluded."profitKurus" IS NOT NULL)
  OR COALESCE("OrderFinanceSnapshot"."calculationVersion", 0) < ${FINANCE_CALCULATION_VERSION}
`;

/**
 * ZORLA YENİDEN YAZMA — reklam bütçesi girildiğinde kullanılır.
 *
 * Bütçe değişince kâr değişir ama yukarıdaki beş maddenin hiçbiri tetiklenmez (gelir aynı,
 * sürüm aynı) → Raporlar reklamsız eski kârı göstermeye devam ederdi; Siparişler ekranı ise
 * anında yeni kârı gösterirdi. İki ekranın birbirini tutmaması, kullanıcının hangi rakama
 * güveneceğini bilememesi demek.
 *
 * Platform GERÇEK komisyonuyla düzeltilmiş satırlara DOKUNULMAZ: onlar Trendyol'un kendi
 * rakamı, bizim hesabımızdan daha doğru.
 */
const FORCE_PROFIT_SQL = `
  COALESCE("OrderFinanceSnapshot"."profitSource", 'calculated') <> 'platform'
`;

/** Erişilebilen platform verisini kuruş cinsinden kalıcı finans geçmişine işler. */
export async function syncOrderFinanceSnapshots(
  snapshots: OrderFinanceSnapshotInput[],
  { zorlaKarYaz = false }: { zorlaKarYaz?: ReklamZorlama | false } = {}
): Promise<void> {
  await ensureFinanceSchema();
  if (snapshots.length === 0) return;
  /**
   * Zorlama YALNIZ bütçe aralığındaki siparişlere: başlangıçtan sonra ve platformu tutan. Eskiden
   * önbellekteki TÜM siparişler bugünkü maliyetle yeniden donuyordu (denetim, 23 Kas 2026).
   */
  const zorlaBu = (s: OrderFinanceSnapshotInput): boolean =>
    zorlaKarYaz !== false &&
    asDate(s.orderedAt).getTime() >= zorlaKarYaz.baslangicMs &&
    (zorlaKarYaz.platform === TUM_PLATFORMLAR || s.platform === zorlaKarYaz.platform);

  // DEĞİŞEN-ONLY: Raporlar ekranı her açılışta (ve her kural/ayar tazelemesinde) 60 GÜNLÜK
  // tüm siparişleri yeniden yazıyordu — telefondan uzak Turso'ya yüzlerce gereksiz yazma.
  // Önce mevcut satırları TEK sorguda oku, birebir aynı olanları atla.
  // (Masaüstündeki persistOrderFinanceSnapshots ile aynı yaklaşım.)
  // Her iki okuma da eldeki siparişlerin tarih aralığıyla sınırlı.
  // Özellikle kargo bağlamı için yılların verisini telefona indirmeyelim.
  let enEski = Infinity;
  let enYeni = -Infinity;
  for (const snapshot of snapshots) {
    const t = asDate(snapshot.orderedAt).getTime();
    if (!Number.isFinite(t)) continue;
    enEski = Math.min(enEski, t);
    enYeni = Math.max(enYeni, t);
  }
  if (!Number.isFinite(enEski)) return;
  const kurus = (v: number | null | undefined) => v != null && Number.isFinite(v) ? tlToKurus(v) : null;
  const existing = new Map<string, {
    // Eksik verinin kayıtlı iadeyi silmemesi için ayrı karşılaştırılır.
    context: string | null; fees: number | null; loss: number | null; lossVat: number | null;
    rev: number; profit: number | null; partial: number; status: string; cur: string; src: string; est: number | null; act: number | null }>();
  // Karşılaştırma yarım kaldıysa yazma. Aksi halde ağ kesintisi tüm geçmişi değişmiş gösterir.
  {
    const rows = await query<{
      platform: string; externalOrderId: string; revenueKurus: number; profitKurus: number | null;
      profitPartial: number; statusKind: string; currency: string;
      profitSource: string | null; estimatedCommissionKurus: number | null; actualCommissionKurus: number | null;
      cargoContext: string | null; actualFeesKurus: number | null; returnLossKurus: number | null; returnLossVatKurus: number | null;
    }>(
      `SELECT platform, externalOrderId, revenueKurus, profitKurus, profitPartial, statusKind,
              currency, profitSource, estimatedCommissionKurus, actualCommissionKurus,
              cargoContext, actualFeesKurus, returnLossKurus, returnLossVatKurus
         FROM "OrderFinanceSnapshot"
        WHERE ${dbEpochMs("orderedAt")} BETWEEN ? AND ?`,
      [enEski, enYeni]
    );
    for (const r of rows) {
      existing.set(`${r.platform}\u0000${r.externalOrderId}`, {
        rev: Number(r.revenueKurus), profit: r.profitKurus == null ? null : Number(r.profitKurus),
        partial: Number(r.profitPartial), status: String(r.statusKind), cur: String(r.currency),
        src: String(r.profitSource ?? "calculated"),
        est: r.estimatedCommissionKurus == null ? null : Number(r.estimatedCommissionKurus),
        act: r.actualCommissionKurus == null ? null : Number(r.actualCommissionKurus),
        context: r.cargoContext ?? null,
        fees: r.actualFeesKurus == null ? null : Number(r.actualFeesKurus),
        loss: r.returnLossKurus == null ? null : Number(r.returnLossKurus),
        lossVat: r.returnLossVatKurus == null ? null : Number(r.returnLossVatKurus),
      });
    }
  }

  const changed = snapshots.filter((s) => {
    const e = existing.get(`${s.platform}\u0000${s.externalOrderId}`);
    if (!e) return true;
    // Reklam bütçesi değiştiğinde kâr değişir ama yukarıdaki dört koşulun HİÇBİRİNE girmez;
    // yeniden yazılmazsa Raporlar (donmuş kâr) eski, reklamsız rakamı göstermeye devam eder.
    if (zorlaBu(s)) return true;
    return (
      (s.cargoContext != null && e.context !== s.cargoContext) ||
      (s.actualFees != null && e.fees !== kurus(s.actualFees)) ||
      (s.returnLoss != null && (e.loss !== kurus(s.returnLoss.loss) || e.lossVat !== kurus(s.returnLoss.inputVatCredit))) ||
      e.rev !== tlToKurus(s.revenue) ||
      e.profit !== (s.profit == null ? null : tlToKurus(s.profit)) ||
      e.partial !== (s.profitPartial ? 1 : 0) ||
      e.status !== s.statusKind ||
      e.cur !== (s.currency ?? "TRY") ||
      e.src !== (s.profitSource ?? "calculated") ||
      e.est !== (s.estimatedCommission == null ? null : tlToKurus(s.estimatedCommission)) ||
      e.act !== (s.actualCommission == null ? null : tlToKurus(s.actualCommission))
    );
  });
  // Eski bir kesintiden sonra ilk kalem bulunabilir ama devamı veya yeni durum eksik kalabilir.
  // Tüm detayları indirmek yerine her sipariş için adet ve durum aralığı yeterli.
  const kalemler = new Map<string, { adet: number; ilk: string; son: string }>();
  if (snapshots.some(s => s.items?.length || s.statusKind === "cancelled")) {
    const rows = await query<{
      platform: string; externalOrderId: string; adet: number; ilk: string; son: string;
    }>(
      `SELECT platform, externalOrderId, COUNT(*) AS adet, MIN(statusKind) AS ilk, MAX(statusKind) AS son
         FROM "OrderItemSnapshot"
        WHERE ${dbEpochMs("orderedAt")} BETWEEN ? AND ?
        GROUP BY platform, externalOrderId`,
      [enEski, enYeni]
    );
    for (const r of rows) kalemler.set(`${r.platform}\u0000${r.externalOrderId}`, r);
  }
  const kalemiEksik = (s: OrderFinanceSnapshotInput) => {
    const eski = kalemler.get(`${s.platform}\u0000${s.externalOrderId}`);
    if (!s.items?.length) {
      return s.statusKind === "cancelled" && eski && (eski.ilk !== s.statusKind || eski.son !== s.statusKind);
    }
    return !eski || eski.adet < s.items.length || eski.ilk !== s.statusKind || eski.son !== s.statusKind;
  };

  const now = new Date().toISOString();
  // Zorlama açıkken koşul genişler; kapalıyken ifade birebir eski haliyle kalır.
  const replaceSql = zorlaKarYaz ? `(${REPLACE_PROFIT_SQL}) OR (${FORCE_PROFIT_SQL})` : REPLACE_PROFIT_SQL;
  /** Masaüstüyle AYNI kural: kargo bedeli sonradan belli olan bilgiyle değiştiyse kâr yenilenir. */
  const kargoDegisti = (s: OrderFinanceSnapshotInput): boolean =>
    kargoBedeliDegisti(
      s.platform,
      asDate(s.orderedAt),
      kargoBaglamiOku(existing.get(`${s.platform}\u0000${s.externalOrderId}`)?.context),
      kargoBaglamiOku(s.cargoContext)
    );
  const toplamKomutu = (snapshot: OrderFinanceSnapshotInput) => {
    const kosul = zorlaBu(snapshot)
      ? replaceSql
      : kargoDegisti(snapshot)
        ? `(${REPLACE_PROFIT_SQL}) OR (${FORCE_PROFIT_SQL})`
        : REPLACE_PROFIT_SQL;
    return {
      // DEĞİŞTİRME KOŞULU masaüstündeki shouldReplaceCapturedProfit ile BİREBİR olmalı
      // (src/lib/order-finance-snapshots.ts). Eskiden mobilde "platform kaynaklı kâr" maddesi
      // YOKTU ve profitSource/komisyon kolonlarına hiç yazılmıyordu → mobil, masaüstünün gerçek
      // komisyonlu kârını sessizce tahminî değerle ezebiliyordu. Tek yerde tanımlı REPLACE ifadesi:
      sql: `INSERT INTO "OrderFinanceSnapshot"
              ("id", "platform", "externalOrderId", "orderNumber", "orderedAt",
               "revenueKurus", "profitKurus", "profitPartial", "statusKind",
               "currency", "syncedAt", "calculationVersion",
               "profitSource", "estimatedCommissionKurus", "actualCommissionKurus",
               "cargoContext", "cargoKurus", "actualFeesKurus", "inputVatCreditKurus",
               "outputVatKurus", "returnLossKurus", "returnLossVatKurus")
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT ("platform", "externalOrderId") DO UPDATE SET
              "orderNumber" = excluded."orderNumber",
              "orderedAt" = excluded."orderedAt",
              "profitKurus" = CASE WHEN ${kosul}
                THEN excluded."profitKurus" ELSE "OrderFinanceSnapshot"."profitKurus" END,
              "profitPartial" = CASE WHEN ${kosul}
                THEN excluded."profitPartial" ELSE "OrderFinanceSnapshot"."profitPartial" END,
              "calculationVersion" = CASE WHEN ${kosul}
                THEN excluded."calculationVersion" ELSE "OrderFinanceSnapshot"."calculationVersion" END,
              "profitSource" = CASE WHEN ${kosul}
                THEN excluded."profitSource" ELSE "OrderFinanceSnapshot"."profitSource" END,
              "estimatedCommissionKurus" = CASE WHEN ${kosul}
                THEN excluded."estimatedCommissionKurus" ELSE "OrderFinanceSnapshot"."estimatedCommissionKurus" END,
              "actualCommissionKurus" = CASE WHEN ${kosul}
                THEN excluded."actualCommissionKurus" ELSE "OrderFinanceSnapshot"."actualCommissionKurus" END,
              "cargoContext" = COALESCE(excluded."cargoContext", "OrderFinanceSnapshot"."cargoContext"),
              "returnLossKurus" = COALESCE(excluded."returnLossKurus", "OrderFinanceSnapshot"."returnLossKurus"),
              "returnLossVatKurus" = COALESCE(excluded."returnLossVatKurus", "OrderFinanceSnapshot"."returnLossVatKurus"),
              "actualFeesKurus" = CASE WHEN ${kosul}
                THEN excluded."actualFeesKurus" ELSE "OrderFinanceSnapshot"."actualFeesKurus" END,
              "cargoKurus" = CASE WHEN ${kosul}
                THEN COALESCE(excluded."cargoKurus", "OrderFinanceSnapshot"."cargoKurus") ELSE "OrderFinanceSnapshot"."cargoKurus" END,
              "inputVatCreditKurus" = CASE WHEN ${kosul}
                THEN COALESCE(excluded."inputVatCreditKurus", "OrderFinanceSnapshot"."inputVatCreditKurus") ELSE "OrderFinanceSnapshot"."inputVatCreditKurus" END,
              "outputVatKurus" = CASE WHEN ${kosul}
                THEN COALESCE(excluded."outputVatKurus", "OrderFinanceSnapshot"."outputVatKurus") ELSE "OrderFinanceSnapshot"."outputVatKurus" END,
              "revenueKurus" = excluded."revenueKurus",
              "statusKind" = excluded."statusKind",
              "currency" = excluded."currency",
              "syncedAt" = excluded."syncedAt"`,
      args: [
        `ofs:${snapshot.platform}:${snapshot.externalOrderId}`,
        snapshot.platform,
        snapshot.externalOrderId,
        snapshot.orderNumber,
        // ⚠️ TARİHLER DAİMA ISO-8601 METİN. Masaüstü de aynı biçimi yazar (src/lib/sqlite-date.ts).
        // Buraya epoch-ms sayı yazılırsa SQLite'ta tamsayı < metin olduğu için masaüstünün
        // `orderedAt >= …` filtresi bu satırları sessizce eler ve Raporlar eksik çıkar.
        asDate(snapshot.orderedAt).toISOString(),
        tlToKurus(snapshot.revenue),
        snapshot.profit == null ? null : tlToKurus(snapshot.profit),
        snapshot.profitPartial,
        snapshot.statusKind,
        snapshot.currency ?? "TRY",
        now,
        FINANCE_CALCULATION_VERSION,
        snapshot.profitSource ?? "calculated",
        snapshot.estimatedCommission == null ? null : tlToKurus(snapshot.estimatedCommission),
        snapshot.actualCommission == null ? null : tlToKurus(snapshot.actualCommission),
        snapshot.cargoContext ?? null,
        kurus(snapshot.cargo),
        kurus(snapshot.actualFees),
        kurus(snapshot.inputVatCredit),
        kurus(snapshot.outputVat),
        kurus(snapshot.returnLoss?.loss),
        kurus(snapshot.returnLoss?.inputVatCredit),
      ],
    };
  };

  const itemStatements = (snapshot: OrderFinanceSnapshotInput) =>
    (snapshot.items ?? []).map((item, lineIndex) => ({
        sql: `INSERT INTO "OrderItemSnapshot" (
                "id","platform","externalOrderId","lineIndex","orderedAt","productId","productName",
                "quantity","unitPriceKurus","lineRevenueKurus","statusKind","currency","syncedAt",
                "commissionRate","vatRate","dispatchDays"
              ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
              ON CONFLICT("platform","externalOrderId","lineIndex") DO UPDATE SET
                "commissionRate" = COALESCE(excluded."commissionRate", "OrderItemSnapshot"."commissionRate"),
                "vatRate" = COALESCE(excluded."vatRate", "OrderItemSnapshot"."vatRate"),
                "dispatchDays" = COALESCE(excluded."dispatchDays", "OrderItemSnapshot"."dispatchDays"),
                "orderedAt" = excluded."orderedAt",
                "productId" = CASE WHEN excluded."productName" = "OrderItemSnapshot"."productName"
                  THEN COALESCE(excluded."productId", "OrderItemSnapshot"."productId")
                  ELSE excluded."productId" END,
                "productName" = excluded."productName",
                "quantity" = excluded."quantity",
                "unitPriceKurus" = excluded."unitPriceKurus",
                "lineRevenueKurus" = excluded."lineRevenueKurus",
                "statusKind" = excluded."statusKind",
                "currency" = excluded."currency",
                "syncedAt" = excluded."syncedAt"`,
        args: [
          `item:${snapshot.platform}:${snapshot.externalOrderId}:${lineIndex}`,
          snapshot.platform,
          snapshot.externalOrderId,
          lineIndex,
          // Tarih biçimi sipariş satırıyla AYNI olmak zorunda (ISO metin) — bkz. yukarıdaki not.
          asDate(snapshot.orderedAt).toISOString(),
          item.productId,
          item.productName,
          item.quantity,
          tlToKurus(item.unitPrice),
          tlToKurus(item.unitPrice * item.quantity),
          snapshot.statusKind,
          snapshot.currency ?? "TRY",
          now,
          // n11'de %0 gerçek oran (kampanya) — masaüstü kalem yazıcısıyla aynı kural.
          snapshot.platform === "n11"
            ? gecerliSiparisOraniSifirDahil(item.commissionRate)
            : gecerliSiparisOrani(item.commissionRate),
          typeof item.vatRate === "number" && Number.isFinite(item.vatRate) && item.vatRate >= 0 && item.vatRate < 100
            ? item.vatRate
            : null,
          typeof item.dispatchDays === "number" && Number.isFinite(item.dispatchDays) && item.dispatchDays >= 0
            ? Math.round(item.dispatchDays)
            : null,
        ],
      }));

  // Tek writeBatch = tek işlem. 50 komut bir hedef, bir siparişin ortasında KESİLMEZ.
  // Ağ iki grup arasında koparsa biten her sipariş, kalemleriyle birlikte tutarlıdır.
  const degisenler = new Set(changed);
  let grup: Parameters<typeof writeBatch>[0] = [];
  const pazaryeri = snapshots.filter(s => s.platform !== "manual");
  for (const s of pazaryeri) {
    if (!Number.isFinite(asDate(s.orderedAt).getTime())) continue;
    const toplamDegisti = degisenler.has(s);
    if (!toplamDegisti && !kalemiEksik(s)) continue;
    const komutlar: Parameters<typeof writeBatch>[0] = itemStatements(s);
    if (s.statusKind === "cancelled") {
      // İade bilgisi gelip kalemler eksik kaldığında önceki satırlar satış hızına girmesin.
      komutlar.push({
        sql: `UPDATE "OrderItemSnapshot" SET "statusKind" = 'cancelled', "syncedAt" = ?
              WHERE "platform" = ? AND "externalOrderId" = ? AND "statusKind" <> 'cancelled'`,
        args: [now, s.platform, s.externalOrderId],
      });
    }
    if (grup.length && grup.length + Number(toplamDegisti) + komutlar.length > 50) {
      await writeBatch(grup);
      grup = [];
    }
    if (toplamDegisti) grup.push(toplamKomutu(s));
    grup.push(...komutlar);
  }
  if (grup.length) await writeBatch(grup);
}

/**
 * Giderin v64 kolonları (KDV oranı + silinen sabit gider dönemi tablosu) telefonda da hazır olsun:
 * telefon masaüstünden ÖNCE güncellenirse KDV'li gider yazımı "no such column" ile düşerdi.
 * Masaüstü şeması aynı ifadeleri `IF NOT EXISTS` / kolon kontrolüyle koşar — çakışmaz.
 */
let giderSemasi: Promise<void> | null = null;
function ensureExpenseVatSchema(): Promise<void> {
  if (!giderSemasi) {
    giderSemasi = (async () => {
      await ensureFinanceSchema();
      const kolonlar = await query<{ name: string }>(`PRAGMA table_info("ActualExpense")`);
      if (!kolonlar.some((c) => c.name === "vatRate")) {
        try {
          await execute(`ALTER TABLE "ActualExpense" ADD COLUMN "vatRate" REAL`);
        } catch (error) {
          // İki cihaz aynı anda eklerse ikinci ALTER "duplicate column" döner.
          const yeniden = await query<{ name: string }>(`PRAGMA table_info("ActualExpense")`);
          if (!yeniden.some((c) => c.name === "vatRate")) throw error;
        }
      }
      await execute(
        `CREATE TABLE IF NOT EXISTS "RecurringExpenseSkip" (
          "recurringId" TEXT NOT NULL,
          "periodKey" TEXT NOT NULL,
          "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
          PRIMARY KEY ("recurringId", "periodKey")
        )`
      );
    })().catch((error) => {
      giderSemasi = null; // bir sonraki çağrı yeniden denesin
      throw error;
    });
  }
  return giderSemasi;
}

export async function getActualExpenses(): Promise<ActualExpense[]> {
  await ensureFinanceSchema();
  // SELECT * — `recurringId` / `vatRate` masaüstü şemasıyla geldi; adıyla istenirse henüz
  // güncellenmemiş bir veritabanında sorgu düşer ve liste boş kalırdı.
  const rows = await query<Record<string, unknown>>(
    `SELECT * FROM "ActualExpense"
      ORDER BY ${dbEpochMs("paidAt")} DESC, ${dbEpochMs("createdAt")} DESC`
  );
  return rows.map((r) => ({
    id: String(r.id ?? ""),
    name: String(r.name ?? ""),
    category: r.category == null ? null : String(r.category),
    amountKurus: Number(r.amountKurus ?? 0),
    paidAt: isoOrNull(r.paidAt as string | number | undefined) ?? String(r.paidAt ?? ""),
    note: r.note == null ? null : String(r.note),
    createdAt: isoOrNull(r.createdAt as string | number | undefined) ?? String(r.createdAt ?? ""),
    updatedAt: isoOrNull(r.updatedAt as string | number | undefined) ?? String(r.updatedAt ?? ""),
    // Gerçek bağ okunur: telefon eskiden `null` sabit yazıyor, "sabit" rozeti hiç görünmüyordu.
    recurringId: r.recurringId == null ? null : String(r.recurringId),
    vatRate: gecerliGiderKdvOrani(r.vatRate),
  }));
}

/**
 * Verilen andan BUGÜNE ödenen giderlerin toplamı (kuruş) — Panel'in net kârı. Masaüstü
 * `/api/actual-expenses?toplam=1` ile aynı küme: pencere başı ≤ ödeme ≤ şimdi (ileri tarihli
 * gider henüz ödenmedi sayılır).
 */
export interface KayitliSiparisKari {
  profit: number | null;
  partial: boolean;
  status: string;
}

/**
 * Dönemin KAYITLI sipariş kârları (Panel/Raporlar'ın kullandığı, ilk tam hesapta sabitlenen) —
 * Siparişler özeti bunları kullanır; masaüstüyle aynı (Berke onayı, 23 Kas 2026). Anahtar
 * `platform\u0000externalOrderId`. Okunamazsa boş harita: özet canlı hesaba düşer.
 */
export async function kayitliSiparisKarlari(baslangicMs: number): Promise<Map<string, KayitliSiparisKari>> {
  const out = new Map<string, KayitliSiparisKari>();
  try {
    await ensureFinanceSchema();
    const rows = await query<{
      platform: string; externalOrderId: string; profitKurus: number | null; profitPartial: number | null; statusKind: string;
    }>(
      `SELECT "platform", "externalOrderId", "profitKurus", "profitPartial", "statusKind"
         FROM "OrderFinanceSnapshot"
        WHERE "platform" <> 'manual' AND ${dbEpochMs("orderedAt")} >= ?`,
      [baslangicMs]
    );
    for (const r of rows) {
      out.set(`${r.platform}\u0000${r.externalOrderId}`, {
        profit: r.profitKurus == null ? null : Number(r.profitKurus) / 100,
        partial: Boolean(Number(r.profitPartial ?? 0)),
        status: String(r.statusKind),
      });
    }
  } catch {
    /* okunamazsa özet canlı hesaba düşer */
  }
  return out;
}

export async function getExpenseTotalSince(fromMs: number, nowMs = Date.now()): Promise<number> {
  await ensureFinanceSchema();
  // Net kârdan düşen tutar — KDV oranı girilmiş giderde KDV HARİÇ (masaüstüyle aynı çekirdek kural).
  // SELECT *: `vatRate` kolonu masaüstü güncellenene kadar olmayabilir (yoksa tutarın tamamı düşer).
  const rows = await query<ExpenseRow>(
    `SELECT * FROM "ActualExpense"
      WHERE ${dbEpochMs("paidAt")} >= ? AND ${dbEpochMs("paidAt")} <= ?`,
    [fromMs, nowMs]
  );
  return rows.reduce((t, r) => t + giderNetKurus(Number(r.amountKurus) || 0, r.vatRate), 0);
}

export async function createActualExpense(
  input: ActualExpenseInput,
  requestId = yeniGiderIstekKimligi()
): Promise<void> {
  const paidAt = validateExpenseInput(input);
  if (!GIDER_ISTEK_KIMLIGI.test(requestId)) throw new Error("Ödeme kimliği geçersiz.");
  await ensureExpenseVatSchema();
  const id = "ae:" + requestId;
  const now = new Date().toISOString();
  const values = {
    name: input.name.trim(),
    category: input.category?.trim() || null,
    amountKurus: input.amountKurus,
    paidAt,
    note: input.note?.trim() || null,
    vatRate: gecerliGiderKdvOrani(input.vatRate),
  };
  const result = await execute(
    `INSERT INTO "ActualExpense"
       ("id", "name", "category", "amountKurus", "paidAt", "note", "vatRate", "createdAt", "updatedAt")
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT("id") DO NOTHING`,
    [id, values.name, values.category, values.amountKurus, paidAt, values.note, values.vatRate, now, now]
  );
  if (result.rowsAffected === 0) {
    const [saved] = await query<typeof values>(
      `SELECT name, category, amountKurus, paidAt, note, vatRate FROM "ActualExpense" WHERE id = ?`, [id]
    );
    if (!saved || !ayniGiderOdemesi(saved, values)) throw new Error(GIDER_CAKISMASI);
  }
}

export async function updateActualExpense(
  id: string,
  input: ActualExpenseInput
): Promise<void> {
  const paidAt = validateExpenseInput(input);
  await ensureExpenseVatSchema();
  const result = await execute(
    `UPDATE "ActualExpense"
        SET "name" = ?, "category" = ?, "amountKurus" = ?, "paidAt" = ?,
            "note" = ?, "vatRate" = ?, "updatedAt" = ?
      WHERE "id" = ?`,
    [
      input.name.trim(),
      input.category?.trim() || null,
      Math.round(input.amountKurus),
      paidAt,
      input.note?.trim() || null,
      gecerliGiderKdvOrani(input.vatRate),
      new Date().toISOString(),
      id,
    ]
  );
  if (result.rowsAffected === 0) throw new Error("Gider bulunamadı. Listeyi yenile.");
}

/**
 * Gider kaydını sil. Kayıt masaüstündeki SABİT GİDER kuralından otomatik açıldıysa aynı işlemde
 * "bu dönemi bir daha açma" satırı da yazılır — yoksa masaüstü bir sonraki açılışta aynı ayı geri
 * getiriyordu (masaüstü silme ucuyla birebir aynı iki ifade, tek parça).
 */
export async function deleteActualExpense(id: string): Promise<void> {
  await ensureFinanceSchema();
  // SELECT *: `recurringId` kolonu eski bir veritabanında olmayabilir.
  const satir = (await query<Record<string, unknown>>(
    `SELECT * FROM "ActualExpense" WHERE "id" = ?`,
    [id]
  ))[0];
  const otomatik = satir != null && satir.recurringId != null && satir.periodKey != null;
  if (!otomatik) {
    await execute(`DELETE FROM "ActualExpense" WHERE "id" = ?`, [id]);
    return;
  }
  await ensureExpenseVatSchema();
  await writeBatch([
    {
      sql: `INSERT OR IGNORE INTO "RecurringExpenseSkip" ("recurringId", "periodKey", "createdAt")
            SELECT "recurringId", "periodKey", ? FROM "ActualExpense"
             WHERE "id" = ? AND "recurringId" IS NOT NULL AND "periodKey" IS NOT NULL`,
      args: [toDbDate(new Date()), id],
    },
    { sql: `DELETE FROM "ActualExpense" WHERE "id" = ?`, args: [id] },
  ]);
}

export async function getMonthlyFinanceSummary(
  monthCount = 12,
  now = new Date()
): Promise<MonthlyFinanceSummary> {
  await Promise.all([ensureFinanceSchema(), ensureManualOrderSchema()]);
  const keys = lastMonthKeys(Math.max(1, Math.min(24, monthCount)), now);
  const startMs = Date.parse(`${keys[0]}-01T00:00:00+03:00`);
  const [snapshots, manualOrders, expenses] = await Promise.all([
    query<SnapshotRow>(
      // SELECT * — yeni kolon (returnLossKurus, masaüstü şema v61) henüz açılmamış bir veritabanında
      // adıyla istenirse sorgu düşer ve Raporlar boş kalırdı.
      `SELECT *
         FROM "OrderFinanceSnapshot"
        WHERE "platform" <> 'manual'`
    ),
    query<ManualFinanceRow>(
      `SELECT "orderedAt", "revenueKurus", "profitKurus", "profitPartial",
              "statusKind", "currency", "updatedAt" AS "syncedAt"
         FROM "ManualOrder"`
    ),
    query<ExpenseRow>(
      // SELECT *: `vatRate` (masaüstü v64) henüz açılmamış bir veritabanında adıyla istenirse
      // sorgu düşer ve Raporlar boş kalırdı.
      `SELECT *
         FROM "ActualExpense"
        WHERE ${dbEpochMs("paidAt")} BETWEEN ? AND ?`,
      [startMs, now.getTime()]
    ),
  ]);

  const byMonth = new Map<string, MonthlyFinance>(
    keys.map((key) => [
      key,
      {
        month: key,
        label: monthLabel(key),
        revenueKurus: 0,
        orderProfitKurus: 0,
        expensesKurus: 0,
        netProfitKurus: 0,
        orderCount: 0,
        unknownProfitOrders: 0,
        partialProfitOrders: 0,
        incompleteOrders: 0,
        unsupportedCurrencyOrders: 0,
      },
    ])
  );

  const financeOrders: SnapshotRow[] = [...snapshots, ...manualOrders];
  for (const snapshot of financeOrders) {
    if (snapshot.statusKind === "cancelled") {
      // İADE ZARARI — masaüstüyle aynı kural: ciroya girmez, kârdan düşer.
      const zarar = Number(snapshot.returnLossKurus);
      const iadeKovasi = byMonth.get(monthKey(snapshot.orderedAt) ?? "");
      if (iadeKovasi && Number.isFinite(zarar) && zarar > 0 && (snapshot.currency || "TRY").trim().toUpperCase() === "TRY") {
        iadeKovasi.orderProfitKurus -= zarar;
      }
      continue;
    }
    const bucket = byMonth.get(monthKey(snapshot.orderedAt) ?? "");
    if (!bucket) continue;
    if ((snapshot.currency || "TRY").trim().toUpperCase() !== "TRY") {
      bucket.unsupportedCurrencyOrders++;
      continue;
    }
    bucket.revenueKurus += Number(snapshot.revenueKurus) || 0;
    bucket.orderCount++;
    if (snapshot.profitKurus == null) bucket.unknownProfitOrders++;
    else bucket.orderProfitKurus += Number(snapshot.profitKurus) || 0;
    if (!!snapshot.profitPartial) bucket.partialProfitOrders++;
    if (snapshot.profitKurus == null || !!snapshot.profitPartial) bucket.incompleteOrders++;
  }
  for (const expense of expenses) {
    const paidAt = asDate(expense.paidAt);
    if (!(paidAt.getTime() <= now.getTime())) continue;
    const bucket = byMonth.get(monthKey(paidAt) ?? "");
    // KDV oranı girilmiş gider net kârdan KDV HARİÇ düşer — masaüstüyle aynı çekirdek kural.
    if (bucket) bucket.expensesKurus += giderNetKurus(Number(expense.amountKurus) || 0, expense.vatRate);
  }

  const periods = keys.map((key) => {
    const bucket = byMonth.get(key)!;
    bucket.netProfitKurus = bucket.orderProfitKurus - bucket.expensesKurus;
    return bucket;
  });
  return {
    periods,
    historyStartedAt:
      financeOrders.reduce<string | null>((earliest, snapshot) => {
        const iso = isoOrNull(snapshot.orderedAt);
        return !iso || (earliest && earliest <= iso) ? earliest : iso;
      }, null),
    lastSyncedAt:
      financeOrders.reduce<string | null>((latest, snapshot) => {
        const iso = isoOrNull(snapshot.syncedAt);
        return !iso || (latest && latest >= iso) ? latest : iso;
      }, null),
  };
}

/**
 * Gider kategorisi önerileri — kullanıcının MASAÜSTÜNDE tanımladığı kategoriler + halihazırda
 * kullandıkları, birleşik ve tekrarsız.
 *
 * NEDEN: telefonda kategori serbest metindi. "Yazılım" / "yazilim" / "yazılm" ayrı kategoriler
 * sayılıyor, Raporlar'daki gider kırılımı üçe bölünüyordu — masaüstünde kategori listesi varken.
 * Yazmak yerine dokunmak hem hızlı hem tutarlı.
 */
export async function getExpenseCategories(): Promise<string[]> {
  await ensureFinanceSchema();
  const adlar = new Set<string>();
  try {
    const tanimli = await query<{ name: string }>(
      `SELECT name FROM "ExpenseCategory" ORDER BY sortOrder ASC, name ASC`
    );
    for (const r of tanimli as unknown as { name: string }[]) {
      const ad = String(r.name ?? "").trim();
      if (ad) adlar.add(ad);
    }
  } catch {
    // Tablo yoksa yalnız kullanılanlardan öner.
  }
  try {
    const kullanilan = await query<{ category: string | null }>(
      `SELECT DISTINCT category FROM "ActualExpense" WHERE category IS NOT NULL AND category <> ''`
    );
    for (const r of kullanilan as unknown as { category: string | null }[]) {
      const ad = String(r.category ?? "").trim();
      if (ad) adlar.add(ad);
    }
  } catch {
    /* okunamadı → öneri yok, serbest metin çalışmaya devam eder */
  }
  return [...adlar];
}
