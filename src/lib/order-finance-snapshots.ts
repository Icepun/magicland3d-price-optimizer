import { adRateSnapshot, adRateFor, reklamOraniYakindaOkunamadi } from "@/lib/ad-rate";
import { prisma } from "@/lib/prisma";
import { profitProductSelect, readOrderSettings } from "@/lib/order-queries";
import { PROFIT_SETTING_KEYS } from "@/lib/pricing-inputs";
import { resolveProductCost } from "@/core/product-cost";
import type { FilamentFiyatlari } from "@/core/filament-karisimi";
import {
  satirMaliyetiBul,
  satirMaliyetliUrun,
  siparisKimligi,
} from "@/core/order-line-cost";
import { bagliUrunKimligi } from "@/core/order-line-link";
import { filamentFiyatlariOku } from "./filament-fiyatlari";
import { satirMaliyetleriniOku } from "./order-line-costs";
import { kargoDesileriniOku } from "./kargo-desileri";
import { kargoDesiBul } from "@/core/kargo-desi";
import { satirBaglariniOku } from "./order-line-links";
import {
  computeReturnLoss,
  gercekKesintiToplami,
  resolveOrderProfit,
  type OrderProfitFinancial,
  type OrderProfitInput,
  type OrderProfitLine,
  type OrderProfitProduct,
  type ResolvedOrderProfit,
  type ReturnLossActual,
} from "@/core/order-profit";
import type { KargoBaglami } from "@/core/kargo-tarife";
import { kargoBedeliDegisti } from "@/core/hizmet-bedeli";
import { hepsiburadaKargoBaglami, kargoBaglamiOku, kargoBaglamiYaz } from "@/core/siparis-kargo";
export { kargoBaglamiOku, kargoBaglamiYaz };
import type {
  CargoRuleInput,
  CommissionRuleInput,
  ExpenseRuleInput,
} from "@/core/types";
import { batchUpdateCount } from "./libsql-batch";
import { parseDbDate, toDbDate } from "./sqlite-date";
import {
  FINANCE_CALCULATION_VERSION,
  kurusToTl,
  monthKey,
  tlToKurus,
} from "./monthly-finance";
// "Bu satır güncel hesapla mı yazılmış?" — karşılaştırma TEK yerde (bkz. core/finance-version.ts).
import { isFinanceSnapshotOutdated } from "@/core/finance-version";
import { isPersistableOrderId } from "@/core/trendyol-order-id";
import { gecerliSiparisOrani, gecerliSiparisOraniSifirDahil } from "@/core/order-commission";
import { n11KayitliKalemEk } from "@/core/n11-siparis";
import { hbHizmetBedeli, hbKalemHesabi } from "@/core/hb-kesinti";
import { tyKalemHesabi } from "@/core/ty-kesinti";
import { bustCache } from "./route-cache";

/**
 * Geçersiz kimlikle yazılmış HAYALET satırları temizler (yalnız Trendyol, gerçek paket id'si
 * olmayanlar — ör. "ty-0").
 *
 * NEDEN: Trendyol yeni siparişi ilk saniyelerde paket id'si 0 ile veriyor; eski kod bunu "ty-0"
 * diye kaydediyordu, gerçek id gelince aynı sipariş İKİNCİ kez yazılıyordu → Raporlar'da çift
 * sayım (23 Eyl 2026: #11563168410, 779,99 TL). Yazıcılar artık bu kimlikleri yazmıyor
 * (`isPersistableOrderId`), ama eski satırlar ve güncellenmemiş bir telefonun yazdıkları için
 * temizlik SÜREKLİ ama seyrek koşar. Ucuz: iki DELETE, çoğu turda 0 satır.
 */
const HAYALET_TEMIZLIK_ARALIK_MS = 6 * 60 * 60_000;
const hayaletTemizlik = ((globalThis as unknown as { __mlhub_hayaletTemizlik?: { sonMs: number } })
  .__mlhub_hayaletTemizlik ??= { sonMs: 0 });

/**
 * Test ve tanı için dışa açık: bozuk kimlikli Trendyol satırlarını eşleyen koşul.
 * `isPersistableOrderId` ile AYNI küme — bilerek dar (yalnız bilinen bozuk kimlikler).
 */
export const HAYALET_TRENDYOL_KOSULU =
  `"platform" = 'trendyol' AND ("externalOrderId" IN ('ty-', 'ty-0', 'ty-null', 'ty-undefined', 'ty-NaN') OR "externalOrderId" LIKE 'ty-gecici-%')`;

export async function purgeInvalidOrderSnapshots(options: { force?: boolean } = {}): Promise<number> {
  // Yalnız temizlik sıklığı için saat — veritabanına yazılmaz.
  const turMs = Date.now();
  if (!options.force && turMs - hayaletTemizlik.sonMs < HAYALET_TEMIZLIK_ARALIK_MS) return 0;
  hayaletTemizlik.sonMs = turMs;
  try {
    const kalem = await prisma.$executeRawUnsafe(`DELETE FROM "OrderItemSnapshot" WHERE ${HAYALET_TRENDYOL_KOSULU}`);
    const siparis = await prisma.$executeRawUnsafe(`DELETE FROM "OrderFinanceSnapshot" WHERE ${HAYALET_TRENDYOL_KOSULU}`);
    const toplam = Number(kalem) + Number(siparis);
    // Aylık finans gövdesi bu satırlarla hesaplanmıştı → tazelensin.
    if (toplam > 0) bustCache("finance-monthly:");
    return toplam;
  } catch {
    hayaletTemizlik.sonMs = 0; // bir sonraki yazımda yeniden dene
    return 0;
  }
}

/**
 * Siparişin TEK BİR kaleminin kalıcı geçmişe yazılan hâli.
 * Sipariş düzeyi özet "hangi üründen kaç adet sattık" sorusunu yanıtlamıyordu ve pazaryeri
 * penceresi (30-60 gün) dolunca bu bilgi geri getirilemez biçimde kayboluyordu.
 */
export interface FinanceSnapshotItem {
  /** Eşleşen ürün (eşleşmediyse null — satır yine de kaydedilir, adıyla). */
  productId: string | null;
  productName: string;
  quantity: number;
  /** Adet fiyatı (TL). */
  unitPrice: number;
  /**
   * Siparişte kesilen komisyon oranı — KESİR. Kalıcı geçmişe yazılır ki pazaryeri penceresi
   * kapandıktan sonra da "yeniden hesapla" o siparişin KENDİ oranını kullanabilsin.
   * Verilmezse/boşsa kayıtlı değer KORUNUR (bilgiyi taşımayan bir çağrı onu silmez).
   */
  commissionRate?: number | null;
  /** Satırın satış KDV oranı (%) — pazaryeri bildirdiyse. Boşsa kayıtlı değer korunur. */
  vatRate?: number | null;
  /** Kargoya verme süresi (gün) — Hepsiburada hizmet bedeli tahmini için. Boşsa kayıtlı korunur. */
  dispatchDays?: number | null;
}

export interface FinanceSnapshotOrder {
  platform: string;
  id: string;
  orderNumber: string;
  date: string | null;
  total: number;
  profit: number | null;
  profitPartial: boolean;
  profitSource?: "calculated" | "platform" | "manual";
  estimatedCommission?: number;
  actualCommission?: number | null;
  statusKind: string;
  currency: string;
  /**
   * Satıştan doğan (hesaplanan) KDV — TL. Kâr motorunun (resolveOrderProfit) KENDİ çıktısı;
   * burada yeniden hesaplanmaz. Verilmezse "bilinmiyor" olarak kaydedilir ve KDV özetine girmez.
   */
  outputVat?: number | null;
  /** Girdilerden indirilecek KDV — TL. Aynı motor çıktısı. */
  inputVatCredit?: number | null;
  /**
   * Komisyon dışındaki GERÇEK kesintilerin toplamı (hizmet bedeli + tahsilat + kargo, TL) — pazaryeri
   * kaydından geldiyse; yoksa null. Bu tutar değişince (ör. kargo faturası komisyondan sonra geldi)
   * yakalanmış kâr yenilenir. undefined = çağıran bilmiyor (karşılaştırmaya girmez).
   */
  actualFees?: number | null;
  /**
   * Kâra giren kargo (brüt TL) — tahmin ya da gerçek. Saklanır ki kargo faturası sipariş listeden
   * düştükten SONRA gelirse kayıtlı kâra yalnız FARK işlenebilsin (lib/trendyol-finance).
   */
  cargoCost?: number | null;
  /**
   * Mikro ihracat (Trendyol `micro`): `{ ulke }` ya da null (yurt içi). VERİLMEZSE (undefined)
   * kayıtlı değer korunur — Shopify/HB ya da bilgiyi taşımayan çağrı yeri onu silmesin.
   */
  microExport?: { ulke: string | null } | null;
  /**
   * İade edilen (kargolanıp geri gelen) siparişin zararı — `loss` net TL (pozitif), `inputVatCredit`
   * içindeki KDV. null = iade zararı yok; undefined = çağıran bilmiyor (kayıtlı değer korunur).
   */
  returnLoss?: { loss: number; inputVatCredit: number } | null;
  /**
   * Kargo tarifesinin fiyat seçtiği bilgiler — yeniden hesap aynı fiyatı seçebilsin diye saklanır.
   * undefined = çağıran bilmiyor (kayıtlı değer korunur).
   */
  cargoContext?: KargoBaglami | null;
  /**
   * Kârdan düşülen ceza (Trendyol termin gecikme bedeli, TL). Değişince kayıtlı kâr yenilenir —
   * gecikme sipariş yakalandıktan sonra ortaya çıkıyor. undefined = çağıran bilmiyor.
   */
  penalty?: number | null;
  /** Gecikme bilgisi (Kargo → Denetim listesi için). undefined = çağıran bilmiyor. */
  delayInfo?: Record<string, unknown> | null;
}

/** Tek kaynak çekirdekte (telefon ve siparişe özel maliyet de aynı biçimi kullanıyor). */
export function canonicalFinanceOrderId(platform: string, externalOrderId: string): string {
  return siparisKimligi(platform, externalOrderId);
}

export function shouldReplaceCapturedProfit(
  existing: {
    revenueKurus: number;
    profitKurus: number | null;
    profitPartial: boolean;
    profitSource?: string;
    actualCommissionKurus?: number | null;
    /** Satırın yazıldığı hesap sürümü — eskiyse formül/girdi değişmiş demektir. */
    calculationVersion?: number;
    microExportCountry?: string | null;
    actualFeesKurus?: number | null;
    penaltyKurus?: number | null;
    outputVatKurus?: number | null;
  } | null,
  incoming: {
    revenueKurus: number;
    profitKurus: number | null;
    profitPartial: boolean;
    profitSource?: string;
    actualCommissionKurus?: number | null;
    /** undefined = çağıran bilmiyor (karşılaştırmaya girmez). */
    microExportCountry?: string | null;
    /** undefined = çağıran bilmiyor (karşılaştırmaya girmez). */
    actualFeesKurus?: number | null;
    /** undefined = çağıran bilmiyor (karşılaştırmaya girmez). */
    penaltyKurus?: number | null;
    /** Satış KDV'si — null/undefined karşılaştırmaya girmez. */
    outputVatKurus?: number | null;
  }
): boolean {
  // Tam hesap ilk kez yakalandıktan sonra maliyet/rule düzenlemeleri geçmiş ayı
  // geriye dönük oynatmasın. Gelir değişirse (iade/order edit) veya eksik hesap
  // daha sonra tamamlanırsa yeni değeri kabul ederiz.
  if (!existing || existing.revenueKurus !== incoming.revenueKurus) return true;
  if (existing.profitKurus == null && incoming.profitKurus != null) return true;
  /**
   * MİKRO İHRACAT bilgisi değişti → yeniden hesapla. Satış KDV'den istisna olduğu için kâr
   * farklıdır; bu bilgi gelmeden yakalanmış kâr (KDV düşülmüş) kalıcı olurdu. Yalnız bu
   * siparişleri açar — genel hesap sürümünü artırmak TÜM geçmişi bugünkü maliyetle yazardı.
   */
  if (
    incoming.microExportCountry !== undefined &&
    (existing.microExportCountry ?? null) !== incoming.microExportCountry
  ) {
    return true;
  }
  /**
   * ESKİ HESAP SÜRÜMÜYLE yazılmış satır → yeniden hesapla.
   *
   * Diğer dört madde yalnız VERİ değişince tetikleniyor; hesabın KENDİSİ düzeltildiğinde
   * hiçbiri ateşlenmiyordu. Telefonun reklam payı düşülmeden kaydettiği kârlar bu yüzden
   * kalıcı olacaktı (bkz. core/finance-version.ts v4 notu). Sürüm damgası tek seferlik
   * düzeltmeyi açar; damga güncellendikten sonra bu koşul bir daha tetiklenmez.
   */
  if (isFinanceSnapshotOutdated(existing.calculationVersion ?? 0)) return true;
  // Platformun gerçek komisyonu sonradan oluşur (genelde teslimden sonra). Bu bilgi
  // hesaplanan değerden daha güçlüdür ve tutar değişirse geçmiş snapshot da yenilenmelidir.
  if (
    incoming.profitSource === "platform" &&
    (existing.profitSource !== "platform" ||
      existing.actualCommissionKurus !== incoming.actualCommissionKurus)
  ) {
    return true;
  }
  // Komisyon dışındaki gerçek kesintiler (kargo faturası, hizmet bedeli…) sonradan gelebilir —
  // Trendyol kargo faturası haftalık kesiliyor, komisyondan günler sonra. Tutar değişince yenile.
  if (
    incoming.profitSource === "platform" &&
    incoming.actualFeesKurus !== undefined &&
    incoming.actualFeesKurus !== null &&
    (existing.actualFeesKurus ?? null) !== incoming.actualFeesKurus
  ) {
    return true;
  }
  /**
   * SATIŞ KDV'Sİ DEĞİŞTİ → yenile. Kalemin KDV oranı sonradan gelebiliyor (ölçüldü 23 Kas 2026:
   * Hepsiburada'nın %10'luk ürünü ilk yazımda oran bilinmediği için %20 sayılmış, 20 siparişte
   * kayıtlı kâr ~₺29 düşük kalmıştı; ciro ve gerçek kesintiler aynı olduğu için hiçbir kural
   * tetiklenmiyordu). Satış KDV'si yalnız ciroya ve orana bağlıdır, maliyet düzenlemesi onu
   * oynatmaz — "geçmiş ay maliyetle kaymasın" ilkesi korunur.
   */
  if (
    incoming.outputVatKurus != null &&
    existing.outputVatKurus != null &&
    Math.abs(existing.outputVatKurus - incoming.outputVatKurus) > 1
  ) {
    return true;
  }
  // Gecikme bedeli sipariş yakalandıktan SONRA ortaya çıkıyor (geç kargolanınca, fatura haftalar sonra) —
  // tutarı değişince kayıtlı kâr yenilenir; bedelsiz satırda (0/boş) eşit sayılır.
  if (
    incoming.penaltyKurus !== undefined &&
    (existing.penaltyKurus ?? 0) !== (incoming.penaltyKurus ?? 0)
  ) {
    return true;
  }
  return (
    existing.profitPartial &&
    !incoming.profitPartial &&
    incoming.profitKurus != null
  );
}

function snapshotKey(platform: string, externalOrderId: string): string {
  return JSON.stringify([platform, externalOrderId]);
}

/** Snapshot satırına yazılan alanlar (syncedAt dahil). */
type SnapshotWriteData = {
  orderNumber: string;
  orderedAt: Date;
  revenueKurus: number;
  profitKurus: number | null;
  profitPartial: boolean;
  profitSource: string;
  estimatedCommissionKurus: number | null;
  actualCommissionKurus: number | null;
  outputVatKurus: number | null;
  inputVatCreditKurus: number | null;
  microExportCountry: string | null;
  actualFeesKurus: number | null;
  cargoKurus: number | null;
  returnLossKurus: number | null;
  returnLossVatKurus: number | null;
  cargoContext: string | null;
  penaltyKurus: number | null;
  delayInfo: string | null;
  statusKind: string;
  currency: string;
  calculationVersion: number;
  syncedAt: Date;
};

/** Snapshot satırında yazmayı gerektiren bir alan değişmiş mi? (syncedAt HARİÇ — o yalnız
 *  "en son ne zaman bakıldı" damgası; tek başına değişmesi yeniden yazmayı haklı çıkarmaz.) */
type SnapshotComparable = Omit<SnapshotWriteData, "syncedAt">;

/**
 * DEĞİŞEN alanların adları (boş dizi = yazmaya gerek yok).
 *
 * NEDEN alan ADI dönüyoruz: "değişen-only" kuralı çalışırken bile bir tur 414 satır
 * yazabiliyor ve tur sonucu yalnız SAYIYI söylediği için hangi alanın oynadığı hiçbir yerden
 * okunamıyordu — sebebi bulmak elle veritabanı arkeolojisi gerektirdi. Artık her tur
 * "hangi alan yüzünden kaç satır yazıldı" bilgisini taşır; aynı sorun bir daha çıkarsa
 * TEK yenilemede görünür.
 */
export function snapshotChangedFields(
  existing: SnapshotComparable,
  next: SnapshotComparable
): string[] {
  const changed: string[] = [];
  if (existing.orderNumber !== next.orderNumber) changed.push("orderNumber");
  if (existing.orderedAt.getTime() !== next.orderedAt.getTime()) changed.push("orderedAt");
  if (existing.revenueKurus !== next.revenueKurus) changed.push("revenueKurus");
  if (existing.profitKurus !== next.profitKurus) changed.push("profitKurus");
  if (existing.profitPartial !== next.profitPartial) changed.push("profitPartial");
  if (existing.profitSource !== next.profitSource) changed.push("profitSource");
  if (existing.estimatedCommissionKurus !== next.estimatedCommissionKurus) {
    changed.push("estimatedCommissionKurus");
  }
  if (existing.actualCommissionKurus !== next.actualCommissionKurus) {
    changed.push("actualCommissionKurus");
  }
  if (existing.outputVatKurus !== next.outputVatKurus) changed.push("outputVatKurus");
  if (existing.inputVatCreditKurus !== next.inputVatCreditKurus) {
    changed.push("inputVatCreditKurus");
  }
  if ((existing.microExportCountry ?? null) !== (next.microExportCountry ?? null)) {
    changed.push("microExportCountry");
  }
  if ((existing.actualFeesKurus ?? null) !== (next.actualFeesKurus ?? null)) {
    changed.push("actualFeesKurus");
  }
  if ((existing.cargoKurus ?? null) !== (next.cargoKurus ?? null)) changed.push("cargoKurus");
  if ((existing.returnLossKurus ?? null) !== (next.returnLossKurus ?? null)) changed.push("returnLossKurus");
  if ((existing.returnLossVatKurus ?? null) !== (next.returnLossVatKurus ?? null)) {
    changed.push("returnLossVatKurus");
  }
  if ((existing.cargoContext ?? null) !== (next.cargoContext ?? null)) changed.push("cargoContext");
  if ((existing.penaltyKurus ?? null) !== (next.penaltyKurus ?? null)) changed.push("penaltyKurus");
  if ((existing.delayInfo ?? null) !== (next.delayInfo ?? null)) changed.push("delayInfo");
  if (existing.statusKind !== next.statusKind) changed.push("statusKind");
  if (existing.currency !== next.currency) changed.push("currency");
  if (existing.calculationVersion !== next.calculationVersion) {
    changed.push("calculationVersion");
  }
  return changed;
}

/** Kalem satırına yazılan alanlar (syncedAt hariç — o yalnız damga). */
type ItemWriteData = {
  orderedAt: Date;
  productId: string | null;
  productName: string;
  quantity: number;
  unitPriceKurus: number;
  lineRevenueKurus: number;
  statusKind: string;
  currency: string;
  /** Siparişte kesilen komisyon oranı (kesir); bilinmiyorsa null. */
  commissionRate: number | null;
  /** Satırın satış KDV oranı (%); bilinmiyorsa null. */
  vatRate: number | null;
  /** Kargoya verme süresi (gün); bilinmiyorsa null. */
  dispatchDays: number | null;
};

const kdvYaDaNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 100 ? v : null;
const gunYaDaNull = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;

type ExistingItemRow = ItemWriteData & { lineIndex: number };

type WriteStatement = { sql: string; args: unknown[] };

/** Kalem satırında DEĞİŞEN alanların adları (boş dizi = yazmaya gerek yok). */
function itemChangedFields(existing: ExistingItemRow, next: ItemWriteData): string[] {
  const changed: string[] = [];
  if (existing.orderedAt.getTime() !== next.orderedAt.getTime()) changed.push("orderedAt");
  if (existing.productId !== next.productId) changed.push("productId");
  if (existing.productName !== next.productName) changed.push("productName");
  if (existing.quantity !== next.quantity) changed.push("quantity");
  if (existing.unitPriceKurus !== next.unitPriceKurus) changed.push("unitPriceKurus");
  if (existing.lineRevenueKurus !== next.lineRevenueKurus) changed.push("lineRevenueKurus");
  if (existing.statusKind !== next.statusKind) changed.push("statusKind");
  if (existing.currency !== next.currency) changed.push("currency");
  // Oran yalnız GELDİĞİNDE karşılaştırılır: boş gelen (eski önbellek, Shopify) kayıtlıyı silmez
  // ve her turda "değişti" sayılıp boşuna yazım üretmez.
  if (
    next.commissionRate != null &&
    (existing.commissionRate == null ||
      Math.abs(existing.commissionRate - next.commissionRate) > 1e-9)
  ) {
    changed.push("commissionRate");
  }
  if (next.vatRate != null && existing.vatRate !== next.vatRate) changed.push("vatRate");
  if (next.dispatchDays != null && existing.dispatchDays !== next.dispatchDays) {
    changed.push("dispatchDays");
  }
  return changed;
}

// ⚠️ TARİHLER `toDbDate()` İLE YAZILIR — bu süreçteki Prisma motorunun kolona yazacağı değerin
// AYNISI (Turso/libSQL adapter → ISO metin, klasik yerel motor → epoch-ms tamsayı). Eski kod
// koşulsuz `getTime()` yazıyordu; telefon ve Prisma ise Turso'da ISO metin yazıyordu. SQLite'ta
// tamsayı her zaman metinden küçük sayıldığı için Raporlar'ın `orderedAt >= …` filtresi
// satırların çoğunu SESSİZCE eliyordu. Gerekçe ve ölçüm: src/lib/sqlite-date.ts.
function snapshotStatement(
  platform: string,
  externalOrderId: string,
  data: SnapshotWriteData
): WriteStatement {
  return {
    sql: `INSERT INTO "OrderFinanceSnapshot" (
            "id","platform","externalOrderId","orderNumber","orderedAt","revenueKurus","profitKurus",
            "profitPartial","profitSource","estimatedCommissionKurus","actualCommissionKurus",
            "outputVatKurus","inputVatCreditKurus","microExportCountry",
            "statusKind","currency","calculationVersion","syncedAt","actualFeesKurus","cargoKurus",
            "returnLossKurus","returnLossVatKurus","cargoContext","penaltyKurus","delayInfo"
          ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT("platform","externalOrderId") DO UPDATE SET
            "orderNumber" = excluded."orderNumber",
            "orderedAt" = excluded."orderedAt",
            "revenueKurus" = excluded."revenueKurus",
            "profitKurus" = excluded."profitKurus",
            "profitPartial" = excluded."profitPartial",
            "profitSource" = excluded."profitSource",
            "estimatedCommissionKurus" = excluded."estimatedCommissionKurus",
            "actualCommissionKurus" = excluded."actualCommissionKurus",
            "outputVatKurus" = excluded."outputVatKurus",
            "inputVatCreditKurus" = excluded."inputVatCreditKurus",
            "microExportCountry" = excluded."microExportCountry",
            "statusKind" = excluded."statusKind",
            "currency" = excluded."currency",
            "calculationVersion" = excluded."calculationVersion",
            "syncedAt" = excluded."syncedAt",
            "actualFeesKurus" = excluded."actualFeesKurus",
            "cargoKurus" = excluded."cargoKurus",
            "returnLossKurus" = excluded."returnLossKurus",
            "returnLossVatKurus" = excluded."returnLossVatKurus",
            "cargoContext" = excluded."cargoContext",
            "penaltyKurus" = excluded."penaltyKurus",
            "delayInfo" = excluded."delayInfo"`,
    args: [
      `finance:${platform}:${externalOrderId}`,
      platform,
      externalOrderId,
      data.orderNumber,
      toDbDate(data.orderedAt),
      data.revenueKurus,
      data.profitKurus,
      data.profitPartial ? 1 : 0,
      data.profitSource,
      data.estimatedCommissionKurus,
      data.actualCommissionKurus,
      data.outputVatKurus,
      data.inputVatCreditKurus,
      data.microExportCountry,
      data.statusKind,
      data.currency,
      data.calculationVersion,
      toDbDate(data.syncedAt),
      data.actualFeesKurus,
      data.cargoKurus,
      data.returnLossKurus,
      data.returnLossVatKurus,
      data.cargoContext,
      data.penaltyKurus,
      data.delayInfo,
    ],
  };
}

function itemStatement(
  platform: string,
  externalOrderId: string,
  lineIndex: number,
  data: ItemWriteData,
  syncedAt: Date
): WriteStatement {
  return {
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
            "productId" = excluded."productId",
            "productName" = excluded."productName",
            "quantity" = excluded."quantity",
            "unitPriceKurus" = excluded."unitPriceKurus",
            "lineRevenueKurus" = excluded."lineRevenueKurus",
            "statusKind" = excluded."statusKind",
            "currency" = excluded."currency",
            "syncedAt" = excluded."syncedAt"`,
    args: [
      `item:${platform}:${externalOrderId}:${lineIndex}`,
      platform,
      externalOrderId,
      lineIndex,
      toDbDate(data.orderedAt),
      data.productId,
      data.productName,
      data.quantity,
      data.unitPriceKurus,
      data.lineRevenueKurus,
      data.statusKind,
      data.currency,
      toDbDate(syncedAt),
      data.commissionRate,
      data.vatRate,
      data.dispatchDays,
    ],
  };
}

/** Sipariş küçüldüyse (iade/iptal ile kalem düştü) artık olmayan satırları temizle. */
function itemTrimStatement(
  platform: string,
  externalOrderId: string,
  lineCount: number
): WriteStatement {
  return {
    sql: `DELETE FROM "OrderItemSnapshot"
           WHERE "platform" = ? AND "externalOrderId" = ? AND "lineIndex" >= ?`,
    args: [platform, externalOrderId, lineCount],
  };
}

/** Her siparişi kalemleriyle aynı işlemde tut. Uzak sunucu yazmış olabilir,
 * bağlantı hatası tekil tekrar denemelerine dönüşmesin. */
async function flushWrites(gruplar: Iterable<WriteStatement[]>): Promise<void> {
  const yaz = async (ifadeler: WriteStatement[]) => {
    if (await batchUpdateCount(ifadeler) !== null) return;
    // Toplu istemci olmayan yerel kurulumda da ya bütün grup yazılır ya hiçbiri.
    await prisma.$transaction(ifadeler.map(i => prisma.$executeRawUnsafe(i.sql, ...i.args)));
  };
  let dilim: WriteStatement[] = [];
  for (const grup of gruplar) {
    if (dilim.length && dilim.length + grup.length > 500) {
      await yaz(dilim);
      dilim = [];
    }
    dilim.push(...grup);
  }
  if (dilim.length) await yaz(dilim);
}

/**
 * Bir yazma turunun sonucu — arka planda çalışırken de ölçülebilsin diye döner.
 *
 * `writeReasons` / `itemWriteReasons`: hangi alan yüzünden kaç satır yazıldı.
 * "new" = satır ilk kez oluştu, "trim" = küçülen siparişin fazla kalemleri silindi.
 * Sağlıklı bir yenilemede ikisi de boştur; dolu çıkıyorsa hangi alanın oynadığı
 * doğrudan görünür (eskiden bu bilgi hiçbir yerde yoktu).
 */
export interface FinanceSnapshotWriteResult {
  /** Kaydedilmeye uygun (manuel olmayan, tarihi olan) sipariş sayısı. */
  eligibleOrders: number;
  /** Gerçekten yazılan sipariş özeti sayısı — değişmeyenler yazılmaz. */
  writtenOrders: number;
  /** Gerçekten yazılan/silinen kalem ifadesi sayısı. */
  writtenItems: number;
  /** Alan adı → o alan değiştiği için yazılan sipariş özeti sayısı. */
  writeReasons: Record<string, number>;
  /** Alan adı → o alan değiştiği için yazılan kalem satırı sayısı. */
  itemWriteReasons: Record<string, number>;
}

/** Boş bir yazma sonucu (hata/erken çıkış yollarında tek kaynak). */
function emptyWriteResult(eligibleOrders = 0): FinanceSnapshotWriteResult {
  return {
    eligibleOrders,
    writtenOrders: 0,
    writtenItems: 0,
    writeReasons: {},
    itemWriteReasons: {},
  };
}

function countReason(into: Record<string, number>, keys: string[]): void {
  for (const key of keys) into[key] = (into[key] ?? 0) + 1;
}

/**
 * Kalem geçmişindeki komisyon oranı. n11'de %0 GERÇEK bir orandır (kampanya); null yazılsaydı yeniden
 * hesap ilanın/ürünün varsayılan oranına (Trendyol %21) düşerdi. Diğer pazaryerlerinde 0 = bilinmiyor.
 */
function kalemOrani(platform: string, oran: unknown): number | null {
  return platform === "n11" ? gecerliSiparisOraniSifirDahil(oran) : gecerliSiparisOrani(oran);
}

/** Ham sorgu sonucu tamsayıları sürücüye göre BigInt gelebilir — karşılaştırmadan önce sadeleştir. */
function toInt(value: unknown): number {
  return typeof value === "bigint" ? Number(value) : Number(value ?? 0);
}

/** Bu siparişler için kayıtlı kalem satırlarını oku (tek okuma turu, 500'lük dilimler). */
async function readExistingItems(
  externalIds: string[]
): Promise<Map<string, ExistingItemRow[]>> {
  const byOrder = new Map<string, ExistingItemRow[]>();
  for (let offset = 0; offset < externalIds.length; offset += READ_CHUNK) {
    const slice = externalIds.slice(offset, offset + READ_CHUNK);
    const rows = await prisma.$queryRawUnsafe<Array<Record<string, unknown>>>(
      `SELECT "platform","externalOrderId","lineIndex","orderedAt","productId","productName",
              "quantity","unitPriceKurus","lineRevenueKurus","statusKind","currency","commissionRate",
              "vatRate","dispatchDays"
         FROM "OrderItemSnapshot"
        WHERE "externalOrderId" IN (${slice.map(() => "?").join(",")})`,
      ...slice
    );
    for (const row of rows) {
      const key = snapshotKey(String(row.platform), String(row.externalOrderId));
      const list = byOrder.get(key) ?? [];
      list.push({
        lineIndex: toInt(row.lineIndex),
        // Depolama tipi ne olursa olsun (eski epoch-ms tamsayı / kanonik ISO metin) çözülür.
        orderedAt: parseDbDate(row.orderedAt) ?? new Date(0),
        productId: row.productId == null ? null : String(row.productId),
        productName: String(row.productName ?? ""),
        quantity: toInt(row.quantity),
        unitPriceKurus: toInt(row.unitPriceKurus),
        lineRevenueKurus: toInt(row.lineRevenueKurus),
        statusKind: String(row.statusKind ?? ""),
        currency: String(row.currency ?? "TRY"),
        commissionRate:
          row.commissionRate == null ? null : kalemOrani(String(row.platform), Number(row.commissionRate)),
        vatRate: row.vatRate == null ? null : kdvYaDaNull(Number(row.vatRate)),
        dispatchDays: row.dispatchDays == null ? null : gunYaDaNull(toInt(row.dispatchDays)),
      });
      byOrder.set(key, list);
    }
  }
  return byOrder;
}

// IN(...) parametre sayısı SQLite'ın değişken sınırına (999) dayanmasın: sipariş hacmi
// büyüdükçe 60 günlük pencere binlerce satıra çıkabilir.
const READ_CHUNK = 500;

export interface PersistOrderFinanceSnapshotsOptions {
  /**
   * Yakalanmış kârı KOŞULSUZ yenile.
   *
   * Normal yenilemede tam hesaplanmış bir sipariş bir daha oynatılmaz (geçmiş ay kendiliğinden
   * kaymasın diye). Ama kullanıcı maliyeti düzeltip "yeniden hesapla" dediğinde eski rakamda
   * donmak yanlış: Siparişler ekranı düzelirken Raporlar eski kalıyordu. Bu bayrak SADECE o
   * kullanıcı eyleminde açılır; "yalnız değişeni yaz" kuralı yine geçerlidir.
   */
  replaceCapturedProfit?: boolean;
}

/** Kayıtlı satırın karşılaştırmaya giren hâli (yalnız gerekli alanlar). */
export type ExistingSnapshotRow = SnapshotComparable;

/** Siparişin kuruşa çevrilmiş hâli — TL→kuruş dönüşümü TEK yerde kalsın diye ayrı. */
function toIncomingSnapshot(order: FinanceSnapshotOrder) {
  return {
    revenueKurus: tlToKurus(order.total),
    profitKurus: order.profit == null ? null : tlToKurus(order.profit),
    profitPartial: order.profitPartial,
    profitSource: order.profitSource ?? "calculated",
    estimatedCommissionKurus:
      order.estimatedCommission == null ? null : tlToKurus(order.estimatedCommission),
    actualCommissionKurus:
      order.actualCommission == null ? null : tlToKurus(order.actualCommission),
    // KDV motorun çıktısından AYNEN taşınır; verilmediyse "bilinmiyor" (null) kalır.
    outputVatKurus: order.outputVat == null ? null : tlToKurus(order.outputVat),
    inputVatCreditKurus:
      order.inputVatCredit == null ? null : tlToKurus(order.inputVatCredit),
    // undefined = bilgi yok (kayıtlı korunur); null = yurt içi; "XX" = mikro ama ülke bilinmiyor.
    microExportCountry:
      order.microExport === undefined
        ? undefined
        : order.microExport === null
          ? null
          : order.microExport.ulke ?? "XX",
    actualFeesKurus:
      order.actualFees === undefined ? undefined : order.actualFees === null ? null : tlToKurus(order.actualFees),
    cargoKurus:
      order.cargoCost == null || !Number.isFinite(order.cargoCost) ? null : tlToKurus(order.cargoCost),
    // undefined = bilgi yok (kayıtlı korunur); null = iade zararı yok.
    returnLossKurus:
      order.returnLoss === undefined
        ? undefined
        : order.returnLoss === null || !Number.isFinite(order.returnLoss.loss)
          ? null
          : tlToKurus(order.returnLoss.loss),
    returnLossVatKurus:
      order.returnLoss === undefined
        ? undefined
        : order.returnLoss === null || !Number.isFinite(order.returnLoss.inputVatCredit)
          ? null
          : tlToKurus(order.returnLoss.inputVatCredit),
    cargoContext: order.cargoContext === undefined ? undefined : kargoBaglamiYaz(order.cargoContext),
    penaltyKurus:
      order.penalty === undefined
        ? undefined
        : order.penalty == null || !Number.isFinite(order.penalty) || order.penalty <= 0
          ? null
          : tlToKurus(order.penalty),
    delayInfo:
      order.delayInfo === undefined ? undefined : order.delayInfo === null ? null : JSON.stringify(order.delayInfo),
  };
}

/**
 * Kayıtlı satır + gelen sipariş → satıra YAZILACAK son hâl.
 *
 * TEK KAYNAK: hem gerçek yazım hem de "yazsaydık ne değişirdi" provası (kuru tur) bunu
 * çağırır. İki yerde ayrı ayrı kurulursa prova ile gerçek tur sessizce ayrışır ve
 * kullanıcıya yanlış bir "şu kadar sipariş değişecek" sayısı gösterilir.
 */
export function resolveSnapshotWriteData(
  existing: ExistingSnapshotRow | null,
  order: FinanceSnapshotOrder,
  orderedAt: Date,
  options: PersistOrderFinanceSnapshotsOptions = {}
): SnapshotComparable {
  const incoming = toIncomingSnapshot(order);
  const replaceProfit =
    options.replaceCapturedProfit === true ||
    shouldReplaceCapturedProfit(existing, incoming) ||
    // Firma ya da kargoya veriliş günü sonradan belli oldu ve bedeli değiştirdi. Gerçek kesintiyle
    // yazılmış kâr tahminle ezilmez.
    (incoming.cargoContext !== undefined &&
      !(existing?.profitSource === "platform" && incoming.profitSource !== "platform") &&
      kargoBedeliDegisti(
        order.platform,
        orderedAt,
        kargoBaglamiOku(existing?.cargoContext),
        kargoBaglamiOku(incoming.cargoContext)
      ));
  return {
    orderNumber: order.orderNumber,
    orderedAt,
    revenueKurus: incoming.revenueKurus,
    profitKurus: replaceProfit ? incoming.profitKurus : existing?.profitKurus ?? null,
    profitPartial: replaceProfit
      ? incoming.profitPartial
      : existing?.profitPartial ?? incoming.profitPartial,
    profitSource: replaceProfit
      ? incoming.profitSource
      : existing?.profitSource ?? incoming.profitSource,
    estimatedCommissionKurus: replaceProfit
      ? incoming.estimatedCommissionKurus
      : existing?.estimatedCommissionKurus ?? incoming.estimatedCommissionKurus,
    actualCommissionKurus: replaceProfit
      ? incoming.actualCommissionKurus
      : existing?.actualCommissionKurus ?? incoming.actualCommissionKurus,
    // Bilinen bir KDV değerini "bilinmiyor" ile EZME: değeri taşımayan bir çağrı yeri
    // kayıtlı geçmişi silmemeli. Yeni değer varsa (yenileme/yeniden hesap) o kazanır.
    outputVatKurus: replaceProfit
      ? incoming.outputVatKurus ?? existing?.outputVatKurus ?? null
      : existing?.outputVatKurus ?? incoming.outputVatKurus,
    inputVatCreditKurus: replaceProfit
      ? incoming.inputVatCreditKurus ?? existing?.inputVatCreditKurus ?? null
      : existing?.inputVatCreditKurus ?? incoming.inputVatCreditKurus,
    microExportCountry:
      incoming.microExportCountry !== undefined
        ? incoming.microExportCountry
        : existing?.microExportCountry ?? null,
    // Kâr yenilendiyse o kârın dayandığı gerçek kesinti toplamı; yenilenmediyse kayıtlı değer.
    actualFeesKurus: replaceProfit
      ? incoming.actualFeesKurus ?? null
      : existing?.actualFeesKurus ?? incoming.actualFeesKurus ?? null,
    // Kârla BİRLİKTE yazılır: kayıtlı kâr hangi kargoyla hesaplandıysa o (fark işlemenin dayanağı).
    // Kâr yenilenmediyse bugünkü kargo tahmini YAZILMAZ: donmuş kâr eski tahminle hesaplandı; yeni
    // tahmini dayanak saymak, sonradan gelen gerçek kargonun farkını yanlış işletirdi.
    cargoKurus: replaceProfit
      ? incoming.cargoKurus ?? existing?.cargoKurus ?? null
      : existing?.cargoKurus ?? null,
    // İade zararı dondurulmaz: tahminden gerçek kayda geçtiğinde (kargo faturası haftalar sonra
    // geliyor) güncellenir. Bilgiyi taşımayan çağrı (undefined) kayıtlıyı silmez.
    returnLossKurus:
      incoming.returnLossKurus !== undefined ? incoming.returnLossKurus : existing?.returnLossKurus ?? null,
    returnLossVatKurus:
      incoming.returnLossVatKurus !== undefined
        ? incoming.returnLossVatKurus
        : existing?.returnLossVatKurus ?? null,
    cargoContext:
      incoming.cargoContext !== undefined ? incoming.cargoContext : existing?.cargoContext ?? null,
    // Kârla BİRLİKTE yazılır (kayıtlı kâr hangi bedelle hesaplandıysa o).
    penaltyKurus: replaceProfit
      ? incoming.penaltyKurus !== undefined
        ? incoming.penaltyKurus
        : existing?.penaltyKurus ?? null
      : existing?.penaltyKurus ?? null,
    delayInfo: incoming.delayInfo !== undefined ? incoming.delayInfo : existing?.delayInfo ?? null,
    statusKind: order.statusKind,
    currency: order.currency || "TRY",
    calculationVersion: replaceProfit
      ? FINANCE_CALCULATION_VERSION
      : existing?.calculationVersion ?? FINANCE_CALCULATION_VERSION,
  };
}

export async function persistOrderFinanceSnapshots(
  orders: FinanceSnapshotOrder[],
  /** Sipariş kimliği → kalemler. Verilmeyen siparişin kalem geçmişine DOKUNULMAZ. */
  itemsByOrderId?: ReadonlyMap<string, FinanceSnapshotItem[]>,
  options: PersistOrderFinanceSnapshotsOptions = {}
): Promise<FinanceSnapshotWriteResult> {
  const valid = orders.flatMap((order) => {
    // Manuel siparişin captured finansı ManualOrder satırındadır. Buraya da yazılırsa
    // aylık finans aynı satışı iki kez sayar ve mobilde atomik olmayan çift yazım doğar.
    if (order.platform === "manual") return [];
    if (!order.date) return [];
    const orderedAt = new Date(order.date);
    if (!Number.isFinite(orderedAt.getTime())) return [];
    const externalOrderId = canonicalFinanceOrderId(order.platform, order.id);
    // Trendyol'un henüz paket id'si vermediği sipariş GEÇİCİ kimlik taşır — yazılırsa gerçek id
    // gelince ikinci satır açılır ve Raporlar siparişi iki kez sayar. Birkaç saniye sonraki
    // turda gerçek kimlikle yazılır.
    if (!isPersistableOrderId(order.platform, externalOrderId)) return [];
    return [{ order, orderedAt, externalOrderId }];
  });

  await purgeInvalidOrderSnapshots();

  if (valid.length === 0) return emptyWriteResult();

  const syncedAt = new Date();

  // TEK OKUMA: eskiden 50'lik OR blokları hâlinde ayrı ayrı sorgulanıyordu (180 sipariş = 4 sorgu).
  // externalOrderId listesiyle tek sorgu yeter; platform ayrımı anahtar eşleşmesinde yapılır.
  const externalIds = [...new Set(valid.map((v) => v.externalOrderId))];
  const existingRows: Array<{
    platform: string;
    externalOrderId: string;
    orderNumber: string;
    orderedAt: Date;
    revenueKurus: number;
    profitKurus: number | null;
    profitPartial: boolean;
    calculationVersion: number;
    profitSource: string;
    actualCommissionKurus: number | null;
    estimatedCommissionKurus: number | null;
    outputVatKurus: number | null;
    inputVatCreditKurus: number | null;
    microExportCountry: string | null;
    actualFeesKurus: number | null;
    cargoKurus: number | null;
    returnLossKurus: number | null;
    returnLossVatKurus: number | null;
    cargoContext: string | null;
    penaltyKurus: number | null;
    delayInfo: string | null;
    statusKind: string;
    currency: string;
  }> = [];
  for (let offset = 0; offset < externalIds.length; offset += READ_CHUNK) {
    const rows = await prisma.orderFinanceSnapshot.findMany({
      where: { externalOrderId: { in: externalIds.slice(offset, offset + READ_CHUNK) } },
      select: {
        returnLossKurus: true,
        returnLossVatKurus: true,
        cargoContext: true,
        penaltyKurus: true,
        delayInfo: true,
        platform: true,
        externalOrderId: true,
        orderNumber: true,
        orderedAt: true,
        revenueKurus: true,
        profitKurus: true,
        profitPartial: true,
        calculationVersion: true,
        profitSource: true,
        actualCommissionKurus: true,
        estimatedCommissionKurus: true,
        outputVatKurus: true,
        inputVatCreditKurus: true,
        microExportCountry: true,
        actualFeesKurus: true,
        cargoKurus: true,
        statusKind: true,
        currency: true,
      },
    });
    existingRows.push(...rows);
  }
  const existingByKey = new Map(
    existingRows.map((row) => [snapshotKey(row.platform, row.externalOrderId), row])
  );

  // DEĞİŞEN-ONLY: tipik yenilemede 180 satırın tamamı zaten aynıdır. Hepsini yeniden yazmak
  // uzak-HTTP'de ~180 ardışık round-trip (~18sn) demekti ve libSQL adapter'ın süreç genelindeki
  // tek kilidini o süre boyunca tutarak TÜM uygulamayı bekletiyordu. Artık yalnız gerçekten
  // değişen satırlar yazılır (tipik: 0-3).
  const pending: Array<{
    platform: string;
    externalOrderId: string;
    data: SnapshotWriteData;
  }> = [];
  const writeReasons: Record<string, number> = {};

  for (const { order, orderedAt, externalOrderId } of valid) {
    const existing = existingByKey.get(snapshotKey(order.platform, externalOrderId)) ?? null;
    const data = resolveSnapshotWriteData(existing, order, orderedAt, options);

    // Satır zaten birebir aynıysa yazma (syncedAt damgası tek başına yazmayı haklı çıkarmaz).
    const changed = existing ? snapshotChangedFields(existing, data) : ["new"];
    if (changed.length === 0) continue;
    countReason(writeReasons, changed);

    pending.push({
      platform: order.platform,
      externalOrderId,
      data: { ...data, syncedAt },
    });
  }

  // ── Kalem geçmişi ────────────────────────────────────────────────────────────────────
  // Sipariş düzeyi özet "hangi üründen kaç adet sattık" sorusunu yanıtlamıyor; pazaryeri
  // penceresi dolunca o bilgi kalıcı olarak kayboluyordu. İptal edilen siparişlerin kalemleri
  // de yazılır — raporlar statusKind ile ayıklar.
  const itemPlans: Array<{
    platform: string;
    externalOrderId: string;
    rows: ItemWriteData[];
  }> = [];
  if (itemsByOrderId) {
    for (const { order, orderedAt, externalOrderId } of valid) {
      const lines = itemsByOrderId.get(order.id);
      // Kalem verilmediyse dokunma: "kalem yok" ile "bilgi gelmedi" aynı şey değil.
      if (!lines) continue;
      const rows: ItemWriteData[] = [];
      for (const line of lines) {
        const quantity = Math.round(line.quantity);
        if (!Number.isFinite(quantity) || quantity <= 0) continue;
        if (!Number.isFinite(line.unitPrice)) continue;
        const unitPriceKurus = tlToKurus(line.unitPrice);
        rows.push({
          orderedAt,
          productId: line.productId ?? null,
          productName: (line.productName || "Ürün").slice(0, 300),
          quantity,
          unitPriceKurus,
          // Satır cirosu adet fiyatının tam katıdır → kuruş toplamları her zaman tutar.
          lineRevenueKurus: unitPriceKurus * quantity,
          statusKind: order.statusKind,
          currency: order.currency || "TRY",
          commissionRate: kalemOrani(order.platform, line.commissionRate),
          vatRate: kdvYaDaNull(line.vatRate),
          dispatchDays: gunYaDaNull(line.dispatchDays),
        });
      }
      itemPlans.push({ platform: order.platform, externalOrderId, rows });
    }
  }

  const gruplar = new Map<string, WriteStatement[]>();
  for (const { platform, externalOrderId, data } of pending) {
    gruplar.set(snapshotKey(platform, externalOrderId), [snapshotStatement(platform, externalOrderId, data)]);
  }
  let kalemSayisi = 0;
  const itemWriteReasons: Record<string, number> = {};
  if (itemPlans.length > 0) {
    const existingItems = await readExistingItems([
      ...new Set(itemPlans.map((plan) => plan.externalOrderId)),
    ]);
    for (const plan of itemPlans) {
      const anahtar = snapshotKey(plan.platform, plan.externalOrderId);
      const itemStatements: WriteStatement[] = [];
      const stored = existingItems.get(anahtar) ?? [];
      const storedByIndex = new Map(stored.map((row) => [row.lineIndex, row]));
      plan.rows.forEach((row, lineIndex) => {
        const existing = storedByIndex.get(lineIndex);
        // Değişmeyen satıra HİÇ yazma (yenilemelerin çoğunda hiçbir şey değişmez).
        const changed = existing ? itemChangedFields(existing, row) : ["new"];
        if (changed.length === 0) return;
        countReason(itemWriteReasons, changed);
        itemStatements.push(
          itemStatement(plan.platform, plan.externalOrderId, lineIndex, row, syncedAt)
        );
      });
      const maxStoredIndex = stored.reduce((max, row) => Math.max(max, row.lineIndex), -1);
      // Kalem sayısı azaldıysa fazlalığı sil. Ama TÜM kalemleri silmeyiz: satırların geçici olarak
      // hiç gelmemesi (pazaryeri yanıtı eksik döndü) kalıcı geçmişi yok etmemeli.
      if (plan.rows.length > 0 && maxStoredIndex >= plan.rows.length) {
        countReason(itemWriteReasons, ["trim"]);
        itemStatements.push(
          itemTrimStatement(plan.platform, plan.externalOrderId, plan.rows.length)
        );
      }
      if (itemStatements.length) {
        kalemSayisi += itemStatements.length;
        const grup = gruplar.get(anahtar);
        if (grup) grup.push(...itemStatements);
        else gruplar.set(anahtar, itemStatements);
      }
    }
  }

  await flushWrites(gruplar.values());

  // Sağlıklı bir yenilemede burası hiç çalışmaz. Çalışıyorsa sebebi TEK satırda görünsün:
  // "hangi alan yüzünden kaç satır" bilgisi olmadan bu sorunun kaynağını bulmak elle
  // veritabanı arkeolojisi gerektiriyordu.
  if (pending.length > 0 || kalemSayisi > 0) {
    console.info(
      `[finance-snapshot] ${valid.length} siparişten ${pending.length} özet + ` +
        `${kalemSayisi} kalem yazıldı. Sipariş sebepleri: ` +
        `${JSON.stringify(writeReasons)} · Kalem sebepleri: ${JSON.stringify(itemWriteReasons)}`
    );
  }

  return {
    eligibleOrders: valid.length,
    writtenOrders: pending.length,
    writtenItems: kalemSayisi,
    writeReasons,
    itemWriteReasons,
  };
}

// ── Arka plan yazımı ────────────────────────────────────────────────────────────────────
// NEDEN: yazım sipariş listesi YANITININ içindeydi. İlk dolumda veya toplu statü değişen
// günlerde yüzlerce satır yazılıyor, libSQL'in süreç genelindeki tek kilidi o süre boyunca
// tutuluyor ve uygulama yarım-bir dakika donuyordu. Artık yanıt ANINDA gider, yazım arkada
// sürer. Hata YUTULMAZ: günlüğe yazılır ve son tur durumu okunabilir kalır (arayüz bir
// sonraki yenilemede kullanıcıyı uyarabilsin).

export interface FinanceSnapshotWriteStatus extends FinanceSnapshotWriteResult {
  ok: boolean;
  /** Hata varsa ham mesaj (arayüzde "Ayrıntı" altında gösterilir). */
  error?: string;
  startedAt: Date;
  finishedAt: Date;
  durationMs: number;
}

type SnapshotJob = {
  orders: FinanceSnapshotOrder[];
  itemsByOrderId?: ReadonlyMap<string, FinanceSnapshotItem[]>;
};

/** Bekleyen iş üst sınırı. Aşılırsa EN ESKİ iş düşer: aynı pencereyi tazeleyen daha yeni
 *  bir tur zaten kuyrukta demektir, eskisini yazmak boşuna kilit tutar. */
const MAX_QUEUED_JOBS = 2;

const queue: SnapshotJob[] = [];
let running: Promise<void> | null = null;
let lastStatus: FinanceSnapshotWriteStatus | null = null;
let droppedJobs = 0;
/** Reklam bütçesi okunamadığı için yazılmadan bırakılan tur sayısı. */
let reklamBekleyenTurlar = 0;

/**
 * Süreç ömrü boyunca ARTAN yazım sayaçları.
 *
 * ⚠️ NEDEN SAYAÇ, NEDEN "son tur durumu" DEĞİL: her tur `lastStatus`'ü EZER. Önbellek
 * düşürücü son duruma bakıp karar verdiğinde, aynı örnekleme aralığında biten iki turdan
 * yalnız sonuncusu görülüyordu — "A turu 12 satır yazdı, B turu 0 yazdı" durumunda düşürme
 * sessizce kaçıyordu (kullanıcı yeni siparişi listede görüyor, "Ciro (bu ay)" kartı eski
 * rakamda kalıyordu). Sayaç monotonik olduğu için hiçbir tur kaçmaz: çağıran başta okur,
 * sonda karşılaştırır.
 */
let writeTotals = { orders: 0, items: 0, rounds: 0 };

async function drainQueue(): Promise<void> {
  while (queue.length > 0) {
    const job = queue.shift()!;
    const startedAt = new Date();
    try {
      const result = await persistOrderFinanceSnapshots(job.orders, job.itemsByOrderId);
      const finishedAt = new Date();
      writeTotals = {
        orders: writeTotals.orders + result.writtenOrders,
        items: writeTotals.items + result.writtenItems,
        rounds: writeTotals.rounds + 1,
      };
      lastStatus = {
        ok: true,
        ...result,
        startedAt,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
      };
    } catch (error) {
      const finishedAt = new Date();
      // Tur bitti sayılır ama HİÇBİR yazım sayılmaz: yarım kalmış bir turu "yazdı" saymak
      // önbelleği yarım veriyle tazelerdi.
      writeTotals = { ...writeTotals, rounds: writeTotals.rounds + 1 };
      // Hata YUTULMAZ: hem günlüğe düşer hem de son durum olarak saklanır.
      console.error("[finance-snapshot] Arka plan yazımı başarısız:", error);
      lastStatus = {
        ok: false,
        ...emptyWriteResult(job.orders.length),
        error:
          error instanceof Error
            ? error.message
            : "Sipariş finans geçmişi kaydedilemedi.",
        startedAt,
        finishedAt,
        durationMs: finishedAt.getTime() - startedAt.getTime(),
      };
    }
  }
}

function startRunner(): void {
  if (running) return;
  running = new Promise<void>((resolve) => {
    // Yanıt akışı serbest kalsın diye bir sonraki tur'a bırakılır.
    setTimeout(() => {
      void drainQueue().finally(() => {
        running = null;
        resolve();
        // Boşaltma biterken araya iş girmiş olabilir → sahipsiz kalmasın.
        if (queue.length > 0) startRunner();
      });
    }, 0);
  });
}

/**
 * Finans geçmişini ARKA PLANDA yazar — "ateşle ve unut".
 *
 * Çağıran beklemez, hiçbir koşulda hata fırlatmaz (reddedilen bir söz de üretmez).
 * Aynı anda tek tur çalışır; üst üste gelen istekler sıraya girer.
 */
export function scheduleOrderFinanceSnapshots(
  orders: FinanceSnapshotOrder[],
  itemsByOrderId?: ReadonlyMap<string, FinanceSnapshotItem[]>
): void {
  if (orders.length === 0) return;
  // Reklam bütçesi az önce OKUNAMADIYSA bu siparişlerin kârı reklamsız hesaplanmış olabilir: ilk kez
  // yakalanan kâr donduğu için öyle kalırdı. Tur yazılmadan bırakılır; sipariş ekranı bir sonraki
  // turda (≈1 dk) yeniden hesaplayıp yazar. Bilinmeyen ≠ sıfır.
  if (reklamOraniYakindaOkunamadi()) {
    reklamBekleyenTurlar++;
    console.warn("[finance-snapshot] reklam bütçesi okunamadı; bu tur yazılmadı, sonraki turda denenecek.");
    return;
  }
  // Çağıranın dizisi/haritası biz yazarken değişebilir → anlık kopya alınır (sığ kopya yeter,
  // satır nesneleri bu noktadan sonra değişmiyor).
  queue.push({
    orders: orders.slice(),
    itemsByOrderId: itemsByOrderId ? new Map(itemsByOrderId) : undefined,
  });
  while (queue.length > MAX_QUEUED_JOBS) {
    queue.shift();
    droppedJobs++;
  }
  startRunner();
}

/** Son TAMAMLANAN arka plan turunun durumu (henüz tur bitmediyse null). */
export function lastOrderFinanceSnapshotWrite(): FinanceSnapshotWriteStatus | null {
  return lastStatus;
}

/**
 * Süreç açıldığından beri yazılan TOPLAM özet/kalem sayısı ve biten tur sayısı.
 *
 * Önbellek düşürücü bunu kullanır: başta okur, yazım bitince yeniden okur. Aradaki fark
 * "bu bekleyiş boyunca gerçekten satır yazıldı mı" sorusunu KAÇIRMADAN yanıtlar — turların
 * arasına sıkışmış bir yazımı örnekleme yöntemi görmüyordu.
 */
export function orderFinanceSnapshotWriteTotals(): {
  orders: number;
  items: number;
  rounds: number;
} {
  return writeTotals;
}

/** Arka planda yazım sürüyor mu? */
export function orderFinanceSnapshotWriteInFlight(): boolean {
  return running !== null;
}

/** Kuyruk boşalana kadar bekler. Yalnız testler ve kapanış akışı için. */
export async function flushOrderFinanceSnapshots(): Promise<void> {
  while (running) await running;
}

/** Yer darlığından düşürülen tur sayısı (tanılama). */
export function droppedOrderFinanceSnapshotJobs(): number {
  return droppedJobs;
}

/** Reklam bütçesi okunamadığı için yazılmadan bırakılan tur sayısı (tanılama). */
export function adRateDeferredSnapshotJobs(): number {
  return reklamBekleyenTurlar;
}

// ── Bir ayı yeniden hesaplama ───────────────────────────────────────────────────────────
// NEDEN: bir sipariş bir kez TAM hesaplandıktan sonra kârı bilerek donduruluyor (geçmiş ay
// kendiliğinden kaymasın). Ama kullanıcı maliyeti/komisyonu/kargoyu DÜZELTTİĞİNDE Siparişler
// ekranı yeni rakamı gösterirken Raporlar eskisinde kalıyordu ve bunu düzeltmenin hiçbir yolu
// yoktu. Burası o düzeltmeyi kullanıcının isteğiyle geçmişe taşır.
//
// Girdi pazaryerinden DEĞİL, kalıcı kalem geçmişinden (OrderItemSnapshot) okunur: pazaryeri
// penceresi 30-60 günle sınırlı, oysa düzeltilmek istenen ay çoğunlukla daha eski. Ciro, sipariş
// numarası, tarih ve durum kayıtlı özetten AYNEN korunur — yeniden hesap yalnız maliyet/komisyon/
// kargo/gider tarafını günceller.

/** Yeniden hesap turunun sonucu. */
export interface FinanceMonthRecalcResult {
  /** "YYYY-MM". Çok aylı turda TÜM kapsam için "YYYY-MM…YYYY-MM" biçiminde olabilir. */
  month: string;
  /** Ayda bulunan (manuel olmayan) sipariş sayısı. */
  totalOrders: number;
  /** Yeniden hesaplanabilen sipariş sayısı. */
  recalculatedOrders: number;
  /**
   * DOKUNULMAYAN sipariş sayısı = `blockedOrders + protectedOrders`.
   * (Eski alan adı korunuyor; ayrıntı aşağıdaki iki alanda.)
   */
  skippedOrders: number;
  /**
   * ÜRÜN GEÇMİŞİ KAYITLI OLMADIĞI için ASLA yeniden hesaplanamayacak sipariş sayısı.
   * Bu siparişler pazaryeri penceresi kapandıktan sonra kalem geçmişi olmadan kalmış;
   * "yeniden hesapla" onlar için hiçbir zaman bir şey değiştiremez. Arayüz uyarıyı ve
   * düğmeyi buna göre kurmalı — yoksa düğme basılıyor ve HİÇBİR ŞEY olmuyor.
   */
  blockedOrders: number;
  /**
   * Yeniden hesap "maliyet bilinmiyor" dediği için KORUNAN (eski rakamı silinmeyen) sipariş
   * sayısı. Genelde ürün katalogdan silinmiştir; ürün geri gelirse düzelebilir.
   */
  protectedOrders: number;
  /** Rakamı gerçekten değiştiği için yazılan sipariş sayısı (kuru turda: değişecek sayısı). */
  changedOrders: number;
  /** Ayın toplam kâr farkı — kuruş. */
  profitDeltaKurus: number;
  /** Bu tur veritabanına hiç yazmadı mı? (prova turu) */
  dryRun: boolean;
}

const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * Ay penceresini KABA olarak daraltır (okunan satır sayısı sabit kalsın diye).
 * Kesin ayıklama monthKey ile yapılır — ay sınırı saat dilimine bağlı ve o bilgi TEK yerde.
 */

// Kayıtlı satırın TAMAMI okunur: kuru tur (prova) "yazsaydık ne değişirdi" sorusunu ancak
// gerçek yazımla AYNI alanları karşılaştırarak dürüstçe yanıtlayabilir.
export type RecalcSnapshotRow = {
  platform: string;
  externalOrderId: string;
  orderNumber: string;
  orderedAt: Date;
  revenueKurus: number;
  profitKurus: number | null;
  profitPartial: boolean;
  profitSource: string;
  estimatedCommissionKurus: number | null;
  actualCommissionKurus: number | null;
  outputVatKurus: number | null;
  inputVatCreditKurus: number | null;
  microExportCountry: string | null;
  actualFeesKurus: number | null;
  cargoKurus: number | null;
  returnLossKurus: number | null;
  returnLossVatKurus: number | null;
  cargoContext: string | null;
  penaltyKurus: number | null;
  delayInfo: string | null;
  calculationVersion: number;
  statusKind: string;
  currency: string;
};

/** Sipariş kârı için gereken ürün alanları — güncel maliyetle çözülmüş hâli. */
type RecalcProduct = OrderProfitProduct & {
  listingByPlatform: Record<string, OrderProfitProduct["listing"]>;
};

async function readRecalcProducts(
  productIds: string[],
  settings: Record<string, string | undefined>,
  filamentFiyatlari: FilamentFiyatlari
): Promise<Map<string, RecalcProduct>> {
  const byId = new Map<string, RecalcProduct>();
  for (let offset = 0; offset < productIds.length; offset += READ_CHUNK) {
    const products = await prisma.product.findMany({
      where: { id: { in: productIds.slice(offset, offset + READ_CHUNK) } },
      select: profitProductSelect,
    });
    for (const product of products) {
      const resolved = resolveProductCost(
        product.cost,
        settings,
        product.cost?.filamentType?.costPerGram ?? 0,
        filamentFiyatlari
      );
      const listingByPlatform: RecalcProduct["listingByPlatform"] = {};
      for (const listing of product.listings) {
        listingByPlatform[listing.platform] = {
          platform: listing.platform,
          commissionRate: listing.commissionRate,
          commissionFixed: listing.commissionFixed,
          cargoCost: listing.cargoCost,
        };
      }
      byId.set(product.id, {
        id: product.id,
        name: product.name,
        categoryName: product.categoryName,
        desi: product.desi,
        commissionRate: product.commissionRate,
        productionCost: resolved?.productionCost ?? 0,
        packagingCost: resolved?.packagingCost ?? 0,
        packagingComponents: resolved?.packagingBreakdown?.components ?? null,
        filamentCost: resolved?.filamentCost ?? 0,
        productionCostKnown: resolved?.productionCostKnown ?? false,
        listing: null,
        listingByPlatform,
      });
    }
  }
  return byId;
}

/**
 * Trendyol'un bildirdiği GERÇEK komisyon — sipariş kimliğiyle, yoksa tekil sipariş numarasıyla.
 * `iade`: iade edilen siparişlerin gerçek gidiş/dönüş kargosu ve (Hepsiburada) hizmet bedeli.
 */
async function readRecalcFinancials(rows: RecalcSnapshotRow[]): Promise<
  Map<string, OrderProfitFinancial> & { iade: Map<string, ReturnLossActual> }
> {
  const result = Object.assign(new Map<string, OrderProfitFinancial>(), {
    iade: new Map<string, ReturnLossActual>(),
  });
  const tl = (k: number | null | undefined) => (k == null ? null : kurusToTl(k));

  // ── Hepsiburada: muhasebe kaydı sipariş kimliğiyle birebir eşleşir (`hb-<sipariş no>`).
  // Komisyonla birlikte hizmet bedeli, tahsilat ve kargo da gerçek kayıttan gelir.
  const hepsiburada = rows.filter((row) => row.platform === "hepsiburada");
  for (let offset = 0; offset < hepsiburada.length; offset += READ_CHUNK) {
    const slice = hepsiburada.slice(offset, offset + READ_CHUNK);
    const kayitlar = await prisma.platformOrderFinancial.findMany({
      where: { platform: "hepsiburada", externalOrderId: { in: slice.map((row) => row.externalOrderId) } },
      select: {
        externalOrderId: true,
        grossRevenueKurus: true,
        commissionKurus: true,
        serviceFeeKurus: true,
        paymentFeeKurus: true,
        cargoKurus: true,
        returnCargoKurus: true,
      },
    });
    for (const kayit of kayitlar) {
      const anahtar = snapshotKey("hepsiburada", kayit.externalOrderId);
      result.set(anahtar, {
        actualCommission: kurusToTl(kayit.commissionKurus),
        settlementRevenue: kurusToTl(kayit.grossRevenueKurus),
        actualOrderFee: tl(kayit.serviceFeeKurus),
        actualPaymentFee: tl(kayit.paymentFeeKurus),
        actualCargo: tl(kayit.cargoKurus),
      });
      result.iade.set(anahtar, {
        outboundCargo: tl(kayit.cargoKurus),
        returnCargo: tl(kayit.returnCargoKurus),
        serviceFee: tl(kayit.serviceFeeKurus),
      });
    }
  }

  const trendyol = rows.filter((row) => row.platform === "trendyol");
  if (trendyol.length === 0) return result;

  const orderNumberCounts = new Map<string, number>();
  for (const row of trendyol) {
    orderNumberCounts.set(row.orderNumber, (orderNumberCounts.get(row.orderNumber) ?? 0) + 1);
  }

  const financials: Array<{
    externalOrderId: string;
    orderNumber: string;
    grossRevenueKurus: number;
    commissionKurus: number;
    cargoKurus: number | null;
    returnCargoKurus: number | null;
  }> = [];
  for (let offset = 0; offset < trendyol.length; offset += READ_CHUNK) {
    const slice = trendyol.slice(offset, offset + READ_CHUNK);
    financials.push(
      ...(await prisma.platformOrderFinancial.findMany({
        where: {
          platform: "trendyol",
          OR: [
            { externalOrderId: { in: slice.map((row) => row.externalOrderId) } },
            { orderNumber: { in: slice.map((row) => row.orderNumber) } },
          ],
        },
        select: {
          externalOrderId: true,
          orderNumber: true,
          grossRevenueKurus: true,
          commissionKurus: true,
          cargoKurus: true,
          returnCargoKurus: true,
        },
      }))
    );
  }

  const byExternalId = new Map(financials.map((row) => [row.externalOrderId, row]));
  const byOrderNumber = new Map<string, typeof financials>();
  for (const row of financials) {
    const list = byOrderNumber.get(row.orderNumber) ?? [];
    list.push(row);
    byOrderNumber.set(row.orderNumber, list);
  }

  for (const row of trendyol) {
    // Sipariş listesi hattıyla AYNI kural: kimlik eşleşmesi öncelikli, yoksa sipariş numarası
    // iki tarafta da TEKİLSE güvenli yedek eşleşme.
    let financial = byExternalId.get(row.externalOrderId) ?? null;
    if (!financial && orderNumberCounts.get(row.orderNumber) === 1) {
      const candidates = byOrderNumber.get(row.orderNumber) ?? [];
      if (candidates.length === 1) financial = candidates[0];
    }
    if (!financial) continue;
    const anahtar = snapshotKey(row.platform, row.externalOrderId);
    result.set(anahtar, {
      actualCommission: kurusToTl(financial.commissionKurus),
      settlementRevenue: kurusToTl(financial.grossRevenueKurus),
      // Gerçek kargo (kargo faturası kalemi) — yoksa tahmin kalır.
      actualCargo: tl(financial.cargoKurus),
      actualReturnCargo: tl(financial.returnCargoKurus),
    });
    // Trendyol hizmet bedeli sipariş başına kayıtta yok → kuraldan (null).
    result.iade.set(anahtar, { outboundCargo: tl(financial.cargoKurus), returnCargo: tl(financial.returnCargoKurus) });
  }
  return result;
}

/** Yeniden hesap ilerlemesi — arayüz X/Y gösterebilsin diye adım adım bildirilir. */
export type FinanceRecalcPhase =
  | "reading"
  | "calculating"
  | "writing"
  | "done"
  | "error";

type RecalcProgress = (phase: FinanceRecalcPhase, processed: number, total: number) => void;

/** Hesap turu arada nefes alsın: durum sorgusu bekleyen istemci donmuş görünmemeli. */
const RECALC_CHUNK = 25;

export interface FinanceRecalcOptions {
  /** İlerleme bildirimi (arayüz X/Y gösterebilsin diye). */
  onProgress?: RecalcProgress;
  /**
   * PROVA turu: hesap yapılır, sonuç raporlanır ama VERİTABANINA HİÇ YAZILMAZ.
   * Toplu (çok aylı) düzeltmeden önce "kaç sipariş değişecek, net kâr ne kadar oynayacak"
   * sorusunu yazmadan yanıtlamak için. Kullanıcı rakamı görmeden geçmişi değiştirmemeli.
   */
  dryRun?: boolean;
  /**
   * Yalnız BU siparişler (ay filtresine ek olarak). Elle ürün bağı gibi birkaç siparişi ilgilendiren
   * düzeltmede kullanılır: ayın tamamını hesaplamak başka siparişlerin rakamına da dokunurdu.
   */
  yalnizSiparisler?: readonly { platform: string; externalOrderId: string }[];
  /**
   * "Maliyet bilinmiyor" sonucu kayıtlı kârı EZSİN. Normalde ezmez (silinmiş ürün yüzünden bilgi
   * kaybolmasın); ama kullanıcı yanlış ürün bağını KALDIRDIYSA eski kâr o yanlış ürünle
   * hesaplanmıştır — korunursa sipariş sonsuza dek yanlış kârla ve "eski hesap" uyarısıyla kalırdı.
   */
  bilinmeyenKariYaz?: boolean;
  /**
   * Hesaplanan her sipariş için çağrılır — Raporlar'ın "Kâr nereye gitti" dökümü motorun KENDİ
   * kalemlerinden toplansın diye (yeni formül kurulmaz). Kalem geçmişi olmayan sipariş `null`
   * sonuçla gelir. Yazma kararını ETKİLEMEZ; genelde `dryRun` ile kullanılır.
   */
  dokum?: (row: RecalcSnapshotRow, sonuc: ResolvedOrderProfit | null) => void;
}

function emptyRecalcResult(month: string, dryRun: boolean): FinanceMonthRecalcResult {
  return {
    month,
    totalOrders: 0,
    recalculatedOrders: 0,
    skippedOrders: 0,
    blockedOrders: 0,
    protectedOrders: 0,
    changedOrders: 0,
    profitDeltaKurus: 0,
    dryRun,
  };
}

/** TEK ay — mevcut çağrı yerlerinin (Raporlar'daki "Bu ayı yeniden hesapla") imzası. */
export async function recalculateFinanceMonth(
  month: string,
  onProgress?: RecalcProgress
): Promise<FinanceMonthRecalcResult> {
  return recalculateFinanceMonths([month], { onProgress });
}

/**
 * BİR VEYA DAHA ÇOK ayı yeniden hesapla.
 *
 * NEDEN çok aylı tek tur: her ay için ayrı tur açmak kuralları, ayarları, ürünleri ve
 * komisyon kayıtlarını ay sayısı kadar yeniden okur. Uzak-HTTP'de her sorgu ~96ms ve HEPSİ
 * süreç genelinde SIRALI — 4 aylık bir düzeltme yalnız okuma yüzünden onlarca saniye
 * uygulamayı kilitlerdi. Burada ortak veriler BİR KEZ okunur, değişiklikler sipariş bazında
 * gruplanarak topluca yazılır.
 *
 * İdempotent: ikinci kez çalıştırmak hiçbir şey yazmaz (değişen-only kuralı).
 */
export async function recalculateFinanceMonths(
  months: string[],
  options: FinanceRecalcOptions = {}
): Promise<FinanceMonthRecalcResult> {
  const wanted = [...new Set(months)].sort();
  if (wanted.length === 0) throw new Error("Yeniden hesaplanacak ay verilmedi.");
  for (const month of wanted) {
    if (!MONTH_PATTERN.test(month)) throw new Error("Geçersiz ay.");
  }
  const dryRun = options.dryRun === true;
  const scope =
    wanted.length === 1 ? wanted[0] : `${wanted[0]}…${wanted[wanted.length - 1]}`;
  const report: RecalcProgress = (phase, processed, total) =>
    options.onProgress?.(phase, processed, total);

  report("reading", 0, 0);
  const wantedSet = new Set(wanted);
  const yalniz = options.yalnizSiparisler
    ? new Set(options.yalnizSiparisler.map((s) => snapshotKey(s.platform, s.externalOrderId)))
    : null;
  const rows: RecalcSnapshotRow[] = (
    await prisma.orderFinanceSnapshot.findMany({
      // Manuel siparişin finansı ManualOrder satırında DONDURULMUŞTUR (kendi KDV oranı ve kalem
      // maliyetiyle) — yeniden hesap ona asla dokunmaz.
      // ⚠️ TARİH FİLTRESİ YOK — bilerek. Prisma'nın `gte/lt` filtresi karışık depolama
      // tipinde satırları SESSİZCE eler (bkz. src/lib/sqlite-date.ts). Bu, "Bu ayı yeniden
      // hesapla" düğmesinin 0 kayıt güncelleyip "tamamlandı" demesine ve uyarının sonsuza
      // kadar takılı kalmasına yol açıyordu. Ay süzmesi aşağıda `monthKey` ile yapılır.
      where: { platform: { not: "manual" } },
      select: {
        platform: true,
        externalOrderId: true,
        orderNumber: true,
        orderedAt: true,
        revenueKurus: true,
        profitKurus: true,
        profitPartial: true,
        profitSource: true,
        estimatedCommissionKurus: true,
        actualCommissionKurus: true,
        outputVatKurus: true,
        inputVatCreditKurus: true,
        microExportCountry: true,
        actualFeesKurus: true,
        cargoKurus: true,
        returnLossKurus: true,
        returnLossVatKurus: true,
        cargoContext: true,
        penaltyKurus: true,
        delayInfo: true,
        calculationVersion: true,
        statusKind: true,
        currency: true,
      },
    })
  ).filter(
    (row) =>
      wantedSet.has(monthKey(row.orderedAt)) &&
      (!yalniz || yalniz.has(snapshotKey(row.platform, row.externalOrderId)))
  );

  if (rows.length === 0) {
    report("done", 0, 0);
    return emptyRecalcResult(scope, dryRun);
  }
  report("reading", 0, rows.length);

  const itemsByOrder = await readExistingItems([
    ...new Set(rows.map((row) => row.externalOrderId)),
  ]);
  // Elle ürün bağı (Siparişler → "Ürüne bağla"): kalem geçmişi bağlanırken güncelleniyor, ama bağdan
  // SONRA eşleşmemiş olarak yazılmış bir kalem (ör. telefonun yazdığı) de aynı ürüne gitsin.
  const satirBaglari = await satirBaglariniOku();
  const kalemUrunu = (platform: string, line: { productId: string | null; productName: string }) =>
    line.productId ?? bagliUrunKimligi(satirBaglari, platform, line.productName);
  const productIds = new Set<string>();
  for (const row of rows) {
    for (const line of itemsByOrder.get(snapshotKey(row.platform, row.externalOrderId)) ?? []) {
      const id = kalemUrunu(row.platform, line);
      if (id) productIds.add(id);
    }
  }

  // Kurallar ve ayarlar sipariş listesi hattıyla AYNI kaynaktan okunur (aktif olanlar).
  // Sorgular sırayla gider: uzak bağlantıda hepsi zaten süreç genelinde sıralanıyor.
  // Reklam oranı BİR KEZ okunur (5dk önbellekli) — sipariş başına çağrılsaydı yeniden
  // hesap turu yüzlerce ek sorgu açardı.
  const adSnap = await adRateSnapshot();
  // Reklam bütçesi OKUNAMADI → oran 0 değil, BİLİNMİYOR. Bu tur yazılsaydı seçilen ayların bütün
  // kârları reklamsız (yüksek) donardı. Hiçbir şey yazmadan durulur; tur yeniden denenebilir.
  if (adSnap.bilinmiyor) {
    throw new Error("Reklam bütçesi okunamadı; yeniden hesap yapılmadı. Biraz sonra tekrar dene.");
  }
  const commissionRules = await prisma.commissionRule.findMany({ where: { isActive: true } });
  const cargoRules = await prisma.cargoRule.findMany({ where: { isActive: true } });
  const expenseRules = await prisma.expenseRule.findMany({ where: { isActive: true } });
  const settings = await readOrderSettings(PROFIT_SETTING_KEYS);
  const filamentFiyatlari = await filamentFiyatlariOku();
  const productById = await readRecalcProducts([...productIds], settings, filamentFiyatlari);
  const financialByOrder = await readRecalcFinancials(rows);
  // Siparişe özel maliyetler — Siparişler ekranıyla AYNI kural (yoksa Raporlar farklı kâr gösterirdi).
  const satirMaliyetleri = await satirMaliyetleriniOku(
    rows.map((row) => ({ platform: row.platform, id: row.externalOrderId }))
  );
  // Elle girilen kargo desileri (Shopify) — Siparişler ekranıyla AYNI kural.
  const kargoDesileri = await kargoDesileriniOku(
    rows.map((row) => ({ platform: row.platform, id: row.externalOrderId }))
  );

  const updates: FinanceSnapshotOrder[] = [];
  /** Kuru turda "yazsaydık değişirdi" sayımı için: güncelleme ↔ kayıtlı satır eşlemesi. */
  const existingByUpdateKey = new Map<string, RecalcSnapshotRow>();
  let recalculatedOrders = 0;
  let blockedOrders = 0;
  let protectedOrders = 0;
  let profitDeltaKurus = 0;
  let processed = 0;

  for (let offset = 0; offset < rows.length; offset += RECALC_CHUNK) {
    for (const row of rows.slice(offset, offset + RECALC_CHUNK)) {
      const key = snapshotKey(row.platform, row.externalOrderId);
      const lines = (itemsByOrder.get(key) ?? [])
        .slice()
        .sort((a, b) => a.lineIndex - b.lineIndex);
      // Kalem geçmişi yoksa siparişin neyden oluştuğunu bilmiyoruz → kayıtlı rakama DOKUNMA.
      // Bu siparişler ASLA yeniden hesaplanamaz: pazaryeri penceresi kapandı, ürün geçmişi
      // hiç kaydedilmemiş. Ayrı sayılır ki arayüz "düğmeye bas, hiçbir şey olmaz" tuzağına
      // düşmesin (uyarı 18 sipariş diyordu, düğme hiçbirini düzeltemiyordu).
      if (lines.length === 0) {
        blockedOrders++;
        options.dokum?.(row, null);
        continue;
      }
      const profitLines: OrderProfitLine[] = lines.map((line) => {
        // Siparişte kesilen oran kalem geçmişinde kayıtlıysa yeniden hesap da ONU kullanır;
        // kayıtlı değilse (eski kalem) ilanın/ürünün bugünkü varsayılan oranına düşülür.
        // Hepsiburada: tahsilat ve stopaj kayıtlı kalemden yeniden türetilir (kayıtlı birim fiyat
        // satıcının geliridir; indirim payı ayrıca saklanmadığı için taban olarak o kullanılır).
        const hbEk =
          row.platform === "hepsiburada"
            ? hbKalemHesabi(
                line.vatRate == null ? {} : { vatRate: line.vatRate },
                line.quantity,
                kurusToTl(line.unitPriceKurus)
              )
            : null;
        // Trendyol: stopaj ve (mikro ihracatta) uluslararası hizmet bedeli kayıtlı kalemden türetilir.
        const tyEk =
          row.platform === "trendyol"
            ? tyKalemHesabi(
                { vatRate: line.vatRate },
                kurusToTl(line.unitPriceKurus) * line.quantity,
                { mikroIhracat: row.microExportCountry != null }
              )
            : null;
        // n11: pazarlama + pazaryeri hizmet bedeli ve stopaj kayıtlı kalemden, sabit oranlarla.
        const n11Ek =
          row.platform === "n11"
            ? n11KayitliKalemEk({ unitPrice: kurusToTl(line.unitPriceKurus), quantity: line.quantity, vatRate: line.vatRate })
            : null;
        const satirEk = {
          orderCommissionRate: line.commissionRate,
          saleVatRate: tyEk ? tyEk.saleVatRate : line.vatRate,
          paymentFee: hbEk?.paymentFee ?? n11Ek?.paymentFee ?? null,
          internationalFee: tyEk?.internationalFee ?? null,
          stoppage: hbEk?.stoppage ?? tyEk?.stoppage ?? n11Ek?.stoppage ?? null,
        };
        const urunId = kalemUrunu(row.platform, line);
        const match = urunId ? productById.get(urunId) ?? null : null;
        // Kalem geçmişinde eşleşen üründe ürün kimliği, eşleşmeyende satır adı tutuluyor — sipariş
        // listesinin satır anahtarıyla birebir aynı (bkz. core/order-line-cost).
        const ozelKayit = satirMaliyetiBul(satirMaliyetleri, row.platform, row.externalOrderId, {
          productId: urunId,
          name: line.productName,
        })?.kayit;
        const ozelUrun = ozelKayit
          ? satirMaliyetliUrun(
              ozelKayit,
              match
                ? {
                    id: match.id,
                    name: match.name,
                    categoryName: match.categoryName,
                    desi: match.desi,
                    commissionRate: match.commissionRate,
                    listing: match.listingByPlatform[row.platform] ?? null,
                  }
                : null,
              settings,
              filamentFiyatlari
            )
          : null;
        if (ozelUrun) {
          return { unitPrice: kurusToTl(line.unitPriceKurus), quantity: line.quantity, product: ozelUrun, ...satirEk };
        }
        if (!match) {
          return { unitPrice: kurusToTl(line.unitPriceKurus), quantity: line.quantity, product: null, ...satirEk };
        }
        const { listingByPlatform, ...product } = match;
        return {
          unitPrice: kurusToTl(line.unitPriceKurus),
          quantity: line.quantity,
          ...satirEk,
          // Komisyon/kargo override'ı siparişin platformundaki ilandan gelir (Ürünler ile aynı kaynak).
          product: { ...product, listing: listingByPlatform[row.platform] ?? null },
        };
      });

      // Kargo tarifesinin fiyatı seçtiği bilgiler: kayıtlıysa o; yoksa (eski satır) Hepsiburada'da
      // kalemlerin kargoya verme süresinden, Trendyol'da standart tablo (tedbirli).
      const kargo: KargoBaglami | null =
        kargoBaglamiOku(row.cargoContext) ??
        (row.platform === "hepsiburada" ? hepsiburadaKargoBaglami(lines, null) : null);
      const profitInput: OrderProfitInput = {
        platform: row.platform,
        // Ciro kayıtlı özetten gelir; yeniden hesap ciroyu DEĞİŞTİRMEZ.
        orderTotal: kurusToTl(row.revenueKurus),
        lines: profitLines,
        commissionRules: commissionRules as CommissionRuleInput[],
        cargoRules: cargoRules as CargoRuleInput[],
        expenseRules: expenseRules as ExpenseRuleInput[],
        settings,
        // Yeniden hesapta da siparişin kendi tarihi: geçmiş özetler güncel tarifeye kaymasın.
        orderedAt: row.orderedAt ?? null,
        // Reklam payı — Siparişler ekranıyla AYNI kaynak; yoksa Raporlar farklı kâr gösterirdi.
        adRate: adRateFor(adSnap, row.platform, row.orderedAt ?? null),
        // Mikro ihracat satışı KDV'den istisna — kayıtlı bilgiyle (Siparişler ekranıyla aynı kâr).
        saleVatExempt: row.microExportCountry != null,
        // Hepsiburada hizmet bedeli: kayıtlı kargoya verme süresine göre (Siparişler ekranıyla aynı kural).
        orderFee: row.platform === "hepsiburada" ? hbHizmetBedeli(lines, settings) : undefined,
        kargo,
        // Kayıtlı gecikme bedeli (Siparişler ekranının hesapladığı; yeniden hesap gecikmeyi bilmez).
        penalty: row.penaltyKurus == null ? 0 : kurusToTl(row.penaltyKurus),
        // Shopify: kullanıcının girdiği gerçek kargo desisi (Siparişler ekranıyla aynı).
        kargoDesi: kargoDesiBul(kargoDesileri, row.platform, row.externalOrderId),
      };
      const resolved = resolveOrderProfit(profitInput, {
        statusKind: row.statusKind,
        financial: financialByOrder.get(key) ?? null,
      });
      options.dokum?.(row, resolved);
      // İade zararı yalnız canlı listede "kargolanıp geri geldi" diye işaretlenmiş (zararı kayıtlı)
      // siparişlerde yeniden hesaplanır — iptalin kargolu iade olup olmadığını kalem geçmişi söylemez.
      const iadeZarari =
        row.statusKind === "cancelled" && row.returnLossKurus != null
          ? computeReturnLoss(profitInput, financialByOrder.iade.get(key) ?? null)
          : undefined;

      // Ürün katalogdan silinmişse yeni hesap "maliyet bilinmiyor" der. Daha önce yakalanmış
      // gerçek bir kârı bu yüzden SİLMEYİZ — yeniden hesap bilgi kaybettirmemeli.
      if (resolved.profit == null && row.profitKurus != null && !options.bilinmeyenKariYaz) {
        protectedOrders++;
        continue;
      }

      recalculatedOrders++;
      profitDeltaKurus +=
        (resolved.profit == null ? 0 : tlToKurus(resolved.profit)) - (row.profitKurus ?? 0);
      existingByUpdateKey.set(key, row);
      updates.push({
        platform: row.platform,
        id: row.externalOrderId,
        orderNumber: row.orderNumber,
        date: row.orderedAt.toISOString(),
        total: kurusToTl(row.revenueKurus),
        profit: resolved.profit,
        // Shopify'da "kısmi" işareti satır kırpılması / kısmi iadeden de gelebilir; bu bilgi
        // kalem geçmişinde YOK. Yanlışlıkla "hesap tam" demektense kayıtlı işareti koruruz.
        profitPartial:
          row.platform === "shopify"
            ? resolved.profitPartial || row.profitPartial
            : resolved.profitPartial,
        profitSource: resolved.profitSource,
        estimatedCommission: resolved.estimatedCommission,
        actualCommission: resolved.actualCommission,
        // KDV: motorun bu turdaki çıktısı. Geçmiş ayların KDV'si kapsama böyle girer.
        outputVat: resolved.outputVat,
        inputVatCredit: resolved.inputVatCredit,
        microExport: row.microExportCountry == null ? null : { ulke: row.microExportCountry },
        actualFees: gercekKesintiToplami(resolved),
        cargoCost: resolved.cargoCost,
        ...(iadeZarari ? { returnLoss: { loss: iadeZarari.loss, inputVatCredit: iadeZarari.inputVatCredit } } : {}),
        statusKind: row.statusKind,
        currency: row.currency,
      });
    }
    processed = Math.min(rows.length, offset + RECALC_CHUNK);
    report("calculating", processed, rows.length);
    // Olay döngüsüne dönmeden ilerleme sorgusu yanıtlanamaz.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  report("writing", rows.length, rows.length);
  // PROVA turu hiçbir şey yazmaz; "kaç satır değişirdi" sorusunu gerçek yazımla AYNI
  // karşılaştırmayı (resolveSnapshotWriteData + snapshotChangedFields) kullanarak yanıtlar.
  const changedOrders = dryRun
    ? countDryRunChanges(updates, existingByUpdateKey)
    : (
        await persistOrderFinanceSnapshots(updates, undefined, {
          replaceCapturedProfit: true,
        })
      ).writtenOrders;
  report("done", rows.length, rows.length);

  return {
    month: scope,
    totalOrders: rows.length,
    recalculatedOrders,
    skippedOrders: blockedOrders + protectedOrders,
    blockedOrders,
    protectedOrders,
    changedOrders,
    profitDeltaKurus,
    dryRun,
  };
}

/** Kuru tur: hiçbir şey yazmadan "kaç sipariş özeti değişirdi" sayısını üretir. */
function countDryRunChanges(
  updates: FinanceSnapshotOrder[],
  existingByKey: ReadonlyMap<string, RecalcSnapshotRow>
): number {
  let changed = 0;
  for (const order of updates) {
    const externalOrderId = canonicalFinanceOrderId(order.platform, order.id);
    const existing = existingByKey.get(snapshotKey(order.platform, externalOrderId));
    if (!existing) {
      changed++;
      continue;
    }
    const next = resolveSnapshotWriteData(existing, order, existing.orderedAt, {
      replaceCapturedProfit: true,
    });
    if (snapshotChangedFields(existing, next).length > 0) changed++;
  }
  return changed;
}

/** Arayüzün yokladığı ilerleme durumu (JSON'a olduğu gibi konur). */
export interface FinanceRecalcState {
  /** Tur kapsamı, tek satırlık gösterim için ("2026-08" ya da "2026-05…2026-08"). */
  month: string;
  /** Kapsamdaki ayların tamamı — arayüz "4 ay" diyebilsin diye. */
  months: string[];
  phase: FinanceRecalcPhase;
  processed: number;
  total: number;
  startedAt: string;
  finishedAt: string | null;
  result: FinanceMonthRecalcResult | null;
  /** Bu tur PROVA mı? (hiçbir şey yazılmaz) */
  dryRun: boolean;
  error: string | null;
}

let recalcState: FinanceRecalcState | null = null;
let recalcRunning: Promise<void> | null = null;
/** Süren turun sipariş süzgecinin imzası ("" = ayların tamamı) — "aynı istek mi" kararı için. */
let recalcYalnizImza = "";

/** Sipariş süzgecinin sıradan bağımsız imzası. */
function yalnizSiparisImzasi(list: FinanceRecalcOptions["yalnizSiparisler"]): string {
  if (!list) return "";
  return [...new Set(list.map((s) => snapshotKey(s.platform, s.externalOrderId)))].sort().join("|");
}

/**
 * "Şu an başka bir tur sürüyor" hatası.
 *
 * ⚠️ NEDEN AYRI BİR HATA: eskiden süren tur varsa İSTENEN turun bayrağına bakılmadan mevcut
 * durum dönüyordu. Kullanıcı Prova'ya basıp beklemeden "Uygula"ya bastığında gerçek tur hiç
 * açılmıyor, PROVA durumu geri dönüyordu: arayüz `phase:"done"` + `changedOrders:245` görüp
 * "245 sipariş düzeltildi" diyordu — oysa veritabanına tek satır yazılmamıştı.
 */
export class FinanceRecalcBusyError extends Error {
  constructor(readonly running: FinanceRecalcState) {
    super(
      running.dryRun
        ? "Prova hesabı sürüyor; bitmesini bekleyin."
        : "Yeniden hesaplama sürüyor; bitmesini bekleyin."
    );
    this.name = "FinanceRecalcBusyError";
  }
}

/** Son (veya süren) yeniden hesap turunun durumu. */
export function financeRecalcState(): FinanceRecalcState | null {
  return recalcState;
}

/** Şu anda bir ay yeniden hesaplanıyor mu? */
export function financeRecalcInFlight(): boolean {
  return recalcRunning !== null;
}

/**
 * Yeniden hesabı BAŞLAT ve anında durumu döndür (istemci ilerlemeyi yoklar).
 * Aynı anda tek tur çalışır: sürüyorsa mevcut durum döner, yeni tur açılmaz.
 */
export function startFinanceMonthRecalc(
  month: string,
  options: { onDone?: () => void } = {}
): FinanceRecalcState {
  return startFinanceRecalc([month], options);
}

/**
 * Çok aylı (ya da tek aylı) yeniden hesabı başlat.
 *
 * `dryRun: true` ile PROVA turu açılır: rakamlar hesaplanır, sonuç durumdan okunur ve
 * veritabanına HİÇBİR ŞEY yazılmaz. Toplu düzeltmede kullanıcıya "şu kadar sipariş
 * değişecek, net kâr şu kadar oynayacak" demeden geçmişi değiştirmeyiz.
 */
export function startFinanceRecalc(
  months: string[],
  options: {
    onDone?: () => void;
    dryRun?: boolean;
    /** Yalnız bu siparişler (ör. reklam bütçesi aralığı) — ayların geri kalanına dokunulmaz. */
    yalnizSiparisler?: FinanceRecalcOptions["yalnizSiparisler"];
  } = {}
): FinanceRecalcState {
  const scope = [...new Set(months)].sort();
  if (scope.length === 0) throw new Error("Yeniden hesaplanacak ay verilmedi.");
  const dryRun = options.dryRun === true;
  const yalnizImza = yalnizSiparisImzasi(options.yalnizSiparisler);
  if (recalcRunning && recalcState) {
    // AYNI istek yeniden geldiyse (arayüz yeniden yoklamış olabilir) mevcut durum döner.
    // FARKLI bir istek — özellikle prova sürerken gelen GERÇEK tur — sessizce başkasının
    // durumunu almamalı; yoksa hiç yazılmamış bir tur "bitti" sanılır. Sipariş süzgeci de
    // kapsamın parçasıdır: aynı aylardaki başka bir sipariş kümesi aynı istek sayılmaz.
    const ayniKapsam =
      recalcState.months.length === scope.length &&
      recalcState.months.every((month, index) => month === scope[index]) &&
      recalcYalnizImza === yalnizImza;
    if (ayniKapsam && recalcState.dryRun === dryRun) return recalcState;
    throw new FinanceRecalcBusyError(recalcState);
  }
  recalcYalnizImza = yalnizImza;
  const startedAt = new Date().toISOString();
  recalcState = {
    month: scope.length === 1 ? scope[0] : `${scope[0]}…${scope[scope.length - 1]}`,
    months: scope,
    phase: "reading",
    processed: 0,
    total: 0,
    startedAt,
    finishedAt: null,
    result: null,
    dryRun,
    error: null,
  };
  recalcRunning = (async () => {
    try {
      const result = await recalculateFinanceMonths(scope, {
        dryRun,
        ...(options.yalnizSiparisler ? { yalnizSiparisler: options.yalnizSiparisler } : {}),
        onProgress: (phase, processed, total) => {
          if (!recalcState) return;
          recalcState = { ...recalcState, phase, processed, total };
        },
      });
      recalcState = {
        ...recalcState!,
        phase: "done",
        processed: result.totalOrders,
        total: result.totalOrders,
        finishedAt: new Date().toISOString(),
        result,
      };
    } catch (error) {
      console.error("[finance-recalc] Ay yeniden hesaplanamadı:", error);
      recalcState = {
        ...recalcState!,
        phase: "error",
        finishedAt: new Date().toISOString(),
        error:
          error instanceof Error ? error.message : "Ay yeniden hesaplanamadı.",
      };
    } finally {
      recalcRunning = null;
      options.onDone?.();
    }
  })();
  return recalcState;
}

/** Tur bitene kadar bekler. Yalnız testler için. */
export async function flushFinanceMonthRecalc(): Promise<void> {
  while (recalcRunning) await recalcRunning;
}
