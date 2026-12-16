import { reklamCirolari } from "@core/ad-budget-sql";
import { reklamOrani, donemGunSayisi, type DonemliButce } from "@core/ad-cost";
// Tarih biçimi bilgisi TEK yerde (ortak çekirdek) — karşılaştırmalar biçimden bağımsız olsun diye.
import { dbEpochMs } from "@core/sqlite-date";
import { filamentFiyatHaritasi } from "@core/filament-karisimi";
import { satirMaliyetiHaritaAnahtari, type SatirMaliyetKaydi } from "@core/order-line-cost";
import { satirBaglariHaritasi, type SatirBagiKaydi } from "@core/order-line-link";
import { kargoDesiAnahtari } from "@core/kargo-desi";
import { batch, query } from "@/lib/turso";
import type {
  CommissionRuleInput,
  CargoRuleInput,
  ExpenseRuleInput,
} from "@core/types";
import type { Rules, TelefonFinansKaydi } from "@/lib/profit";
import { ensureCargoVatSchema, ensureCommissionPlatformSchema } from "@/lib/db/schema";

function parseRuleDate(value: unknown): Date | null {
  if (value == null || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;

  // libSQL/Prisma sürümüne göre DATETIME ISO metni veya epoch olarak gelebilir.
  const numeric = typeof value === "number" ? value : /^\d+$/.test(String(value)) ? Number(value) : null;
  const date = new Date(numeric == null ? String(value) : numeric < 100_000_000_000 ? numeric * 1000 : numeric);
  return Number.isNaN(date.getTime()) ? null : date;
}

function normalizeRuleDates<T extends CommissionRuleInput | CargoRuleInput>(row: T): T {
  return {
    ...row,
    validFrom: parseRuleDate(row.validFrom as unknown),
    validTo: parseRuleDate(row.validTo as unknown),
    ...("cargoCost" in row
      ? { vatIncluded: row.vatIncluded == null ? true : Number(row.vatIncluded) !== 0 }
      : {}),
  };
}

/**
 * Üç kural setini TEK round-trip'te getir (batch). Ekranlardaki ["rules"] sorgusu bunu kullanır —
 * eski hali 3 ARDIŞIK round-trip'ti (~100-400ms boşa; açılışın kritik yolunda).
 */
/**
 * Reklam bütçesi okunamadığında kurallara eklenen işaret. Veride durur (önbellek ve kalıcı
 * önbellekte kaybolmaz); `Rules` tipine ait değildir, yalnız aşağıdaki yardımcıyla okunur.
 */
export type ReklamIsareti = { reklamBilinmiyor?: true };

/**
 * Bu kurallarla hesaplanan kâr reklam payını BİLMİYOR mu? (bütçe okunamadı — oran 0 değil.)
 * Finans geçmişini yazan yol bu durumda turu atlar; masaüstünde de aynı kural var.
 */
export function kurallarReklamBilinmiyor(rules: Rules | null | undefined): boolean {
  return (rules as (Rules & ReklamIsareti) | null | undefined)?.reklamBilinmiyor === true;
}

export async function getRules(): Promise<Rules> {
  await Promise.all([ensureCargoVatSchema(), ensureCommissionPlatformSchema()]);
  const [c, k, e, f, ft] = await batch([
    {
      // platform + dönem: kural yalnız kendi pazaryerine ve kendi tarih aralığına uyar (masaüstüyle aynı).
      sql: `SELECT id, name, categoryName, minPrice, maxPrice, commissionRate,
                   fixedCommission, validFrom, validTo, priority, isActive, platform
              FROM CommissionRule WHERE isActive = 1
             ORDER BY priority DESC, name ASC`,
    },
    {
      sql: `SELECT id, name, platform, cargoProvider, categoryName, minPrice, maxPrice,
                   minDesi, maxDesi, cargoCost, vatIncluded, validFrom, validTo, priority, isActive
              FROM CargoRule WHERE isActive = 1`,
    },
    {
      sql: `SELECT id, name, platform, type, value, categoryName, minPrice, maxPrice,
                   priority, isActive
              FROM ExpenseRule WHERE isActive = 1`,
    },
    {
      // Pazaryerinin GERÇEK kayıtları: Trendyol komisyonu + Hepsiburada kesintileri (hizmet bedeli,
      // tahsilat, kargo). Aynı batch'te → ekstra round-trip YOK.
      // ⚠️ Kolonlar ADLA SEÇİLMEZ: Hepsiburada kolonları masaüstü şeması v58 ile geldi; telefon
      // masaüstünden önce güncellenirse adla seçim "no such column" ile TÜM batch'i düşürürdü
      // (kurallar hiç yüklenmez). `*` var olan kolonları verir, eksik olan boş kalır.
      sql: `SELECT * FROM PlatformOrderFinancial WHERE platform IN ('trendyol', 'hepsiburada')`,
    },
    {
      // Filament gram fiyatları — çoklu filamentli ürünlerin ek filamentleri (masaüstüyle aynı).
      sql: `SELECT id, costPerGram FROM FilamentType`,
    },
  ]);

  // Settlement haritaları — masaüstü /api/orders ile aynı iki anahtar (kimlik + tekil sipariş no).
  const financialByExternalId = new Map<string, TelefonFinansKaydi>();
  const financialByOrderNumber = new Map<string, TelefonFinansKaydi[]>();
  type FinancialRow = {
    platform?: string;
    externalOrderId: string;
    orderNumber: string;
    commissionKurus: number;
    grossRevenueKurus: number;
    serviceFeeKurus?: number | null;
    paymentFeeKurus?: number | null;
    cargoKurus?: number | null;
    returnCargoKurus?: number | null;
    chargedDesi?: number | null;
  };
  const tlYaDaNull = (kurus: number | null | undefined) =>
    kurus == null || !Number.isFinite(Number(kurus)) ? null : Number(kurus) / 100;
  for (const row of (f?.rows ?? []) as unknown as FinancialRow[]) {
    const hepsiburada = row.platform === "hepsiburada";
    const entry: TelefonFinansKaydi = {
      actualCommission: Number(row.commissionKurus) / 100,
      settlementRevenue: Number(row.grossRevenueKurus) / 100,
      // Komisyon dışındaki gerçek kesintiler (masaüstü /api/orders ile aynı alanlar): Hepsiburada'da
      // hizmet bedeli + tahsilat + kargo, Trendyol'da kargo faturası kalemi.
      actualOrderFee: hepsiburada ? tlYaDaNull(row.serviceFeeKurus) : null,
      actualPaymentFee: hepsiburada ? tlYaDaNull(row.paymentFeeKurus) : null,
      actualCargo: tlYaDaNull(row.cargoKurus),
      // İade edilen siparişin gerçek dönüş kargosu (masaüstü şema v61; eski kayıtta yok → null).
      actualReturnCargo: tlYaDaNull(row.returnCargoKurus),
      // Pazaryerinin kestiği desi (masaüstü şema v62) — dökümdeki "fazla desi" satırı için.
      kesilenDesi: row.chargedDesi == null || !Number.isFinite(Number(row.chargedDesi)) ? null : Number(row.chargedDesi),
    };
    financialByExternalId.set(String(row.externalOrderId), entry);
    // Sipariş numarasıyla yedek eşleşme yalnız Trendyol içindir.
    if (hepsiburada) continue;
    const list = financialByOrderNumber.get(String(row.orderNumber));
    if (list) list.push(entry);
    else financialByOrderNumber.set(String(row.orderNumber), [entry]);
  }

  // --- REKLAM PAYI ---
  // Her bütçe DÖNEMİNİN oranı KENDİ cirosundan hesaplanır ve kayda yazılır. Tek bir
  // "son 30 gün" oranı kullanılsaydı pencere her gün kayacağı için GEÇMİŞ siparişlerin
  // payı da her gün değişirdi (masaüstünde ölçüldü: 2,5 kat fark).
  let adBudgets: DonemliButce[] = [];
  let reklamIsareti: ReklamIsareti = {};
  try {
    const rows = await query<Record<string, unknown>>(
      `SELECT platform, dailyAmount, ${dbEpochMs("validFrom")} AS bas, ${dbEpochMs("validTo")} AS bit
         FROM AdBudget WHERE isActive = 1 ORDER BY bas, id`
    );
    const simdi = Date.now();
    const donemler = rows.map(r => ({
      platform: String(r.platform ?? ""),
      dailyAmount: Number(r.dailyAmount) || 0,
      bas: r.bas == null ? NaN : Number(r.bas),
      bit: r.bit == null ? null : Number(r.bit),
    })).filter(b => Number.isFinite(b.bas));
    const cirolar = await reklamCirolari(donemler, simdi, (sql, args) => query<Record<string, unknown>>(sql, args));
    adBudgets = donemler.map((d, i) => ({
      platform: d.platform,
      dailyAmount: d.dailyAmount,
      validFrom: d.bas,
      validTo: d.bit,
      isActive: true,
      oran: reklamOrani({
        gunlukTutar: d.dailyAmount,
        gunSayisi: donemGunSayisi(d.bas, d.bit, simdi),
        pencereCirosu: cirolar[i],
      }).oran,
    }));
  } catch {
    // Reklam payı okunamadı: ekranlar reklamsız gösterebilir ama oran 0 DEĞİL, BİLİNMİYOR —
    // kurallar işaretlenir, finans geçmişi bu kurallarla YAZILMAZ (bkz. kurallarReklamBilinmiyor).
    adBudgets = [];
    reklamIsareti = { reklamBilinmiyor: true };
  }

  // SİPARİŞE ÖZEL MALİYETLER (masaüstü Siparişler → "Maliyet gir"). Ayrı sorgu: tablo masaüstü
  // güncellenene kadar yok → okunamazsa boş kalır, kurallar yine gelir.
  const satirMaliyetleri = new Map<string, SatirMaliyetKaydi>();
  try {
    const satirlar = await query<SatirMaliyetKaydi>(
      `SELECT platform, externalOrderId, lineKey, lineName, costJson, desi FROM OrderLineCost`
    );
    for (const s of satirlar) {
      satirMaliyetleri.set(satirMaliyetiHaritaAnahtari(s.platform, s.externalOrderId, s.lineKey), s);
    }
  } catch {
    /* tablo henüz yok (masaüstü eski sürüm) → siparişe özel maliyet yok */
  }

  // ELLE ÜRÜN BAĞLARI (masaüstü Siparişler → "Ürüne bağla"): eşleşmeyen satır adı → ürün.
  // Tablo masaüstü güncellenene kadar yok → okunamazsa boş, eşleştirme eskisi gibi.
  let satirBaglari = new Map<string, string>();
  try {
    satirBaglari = satirBaglariHaritasi(
      await query<SatirBagiKaydi>(`SELECT platform, lineKey, productId FROM OrderLineLink`)
    );
  } catch {
    /* tablo henüz yok → elle bağ yok */
  }

  // ELLE GİRİLEN KARGO DESİLERİ (Shopify — masaüstü/telefon "Desi"). Tablo masaüstü v65'e geçene
  // kadar olmayabilir → okunamazsa boş, kargo ürün desilerinden hesaplanır.
  const kargoDesileri = new Map<string, number>();
  try {
    const satirlar = await query<{ platform: string; externalOrderId: string; desi: number }>(
      `SELECT platform, externalOrderId, desi FROM OrderCargoDesi`
    );
    for (const s of satirlar) kargoDesileri.set(kargoDesiAnahtari(s.platform, s.externalOrderId), Number(s.desi));
  } catch {
    /* tablo henüz yok → elle desi yok */
  }

  return {
    commission: (c.rows as unknown as CommissionRuleInput[]).map(normalizeRuleDates),
    cargo: (k.rows as unknown as CargoRuleInput[]).map(normalizeRuleDates),
    expense: e.rows as unknown as ExpenseRuleInput[],
    financialByExternalId,
    financialByOrderNumber,
    adBudgets,
    ...reklamIsareti,
    filamentFiyatlari: filamentFiyatHaritasi(
      (ft?.rows ?? []) as unknown as { id: string; costPerGram: number }[]
    ),
    satirMaliyetleri,
    satirBaglari,
    kargoDesileri,
  };
}

/** Aktif komisyon kuralları (öncelik sırasıyla). */
export async function getCommissionRules(): Promise<CommissionRuleInput[]> {
  await ensureCommissionPlatformSchema();
  const rows = await query<CommissionRuleInput>(
    `SELECT id, name, categoryName, minPrice, maxPrice, commissionRate,
            fixedCommission, validFrom, validTo, priority, isActive, platform
       FROM CommissionRule WHERE isActive = 1
      ORDER BY priority DESC, name ASC`
  );
  return rows.map(normalizeRuleDates);
}

/** Aktif kargo kuralları. */
export async function getCargoRules(): Promise<CargoRuleInput[]> {
  await ensureCargoVatSchema();
  const rows = await query<CargoRuleInput>(
    `SELECT id, name, platform, cargoProvider, categoryName, minPrice, maxPrice,
            minDesi, maxDesi, cargoCost, vatIncluded, validFrom, validTo, priority, isActive
       FROM CargoRule WHERE isActive = 1`
  );
  return rows.map(normalizeRuleDates);
}

/** Aktif ek gider kuralları (KDV, platform bedeli vb.). */
export async function getExpenseRules(): Promise<ExpenseRuleInput[]> {
  return query<ExpenseRuleInput>(
    `SELECT id, name, platform, type, value, categoryName, minPrice, maxPrice,
            priority, isActive
       FROM ExpenseRule WHERE isActive = 1`
  );
}

/** Tüm uygulama ayarları → key/value haritası (KDV oranı, paketleme fiyatları vb.). */
export async function getSettingsMap(): Promise<Record<string, string>> {
  const rows = await query<{ key: string; value: string }>(
    `SELECT key, value FROM AppSetting`
  );
  const map: Record<string, string> = {};
  for (const r of rows) map[r.key] = r.value;
  return map;
}
