import {
  simulatePrice,
  calculateExpenses,
  splitExpenseRulesByScope,
  resolveVatableCost,
} from "./pricing-engine";
import { vatRateOf } from "./vat";
import { withProductCommissionRule, resolveListingCommissionOnly } from "./product-commission";
import { applyActualCommissionToProfit } from "./platform-financials";
import { gecerliSiparisOrani, gecerliSiparisOraniSifirDahil } from "./order-commission";
import { baremDesisi, filterRulesByPlatform, findCargoRule } from "./cargo-calculator";
import { findCommissionRule } from "./commission-calculator";
import { donemliAyarlar } from "./donemli-oran";
import { giderKurallariTarihli } from "./hizmet-bedeli";
import {
  fiyatDesisi,
  iadeKargoTahmini,
  kargoTahmini,
  kargoTahminiEtiketi,
  kesintiTarihi,
  type KargoBaglami,
  type IadeKutusu,
  gecerliIadeKutusu,
  type KargoTahmini,
} from "./kargo-tarife";
import type { CommissionRuleInput, CargoRuleInput, ExpenseRuleInput } from "./types";
import type {
  PackagingComponentKey,
  PackagingScope,
} from "./packaging";

/**
 * SİPARİŞ KÂRI — masaüstü (/api/orders) ve mobil için TEK kaynak.
 *
 * Kapsam kuralı (kullanıcı teyidi: Trendyol hizmet bedelini SİPARİŞ başına kesiyor):
 *   • Adet başına : ürün + paketleme + komisyon + YÜZDESEL gider
 *   • Siparişe BİR KEZ : kargo + SABİT / sipariş-başına gider (Platform Hizmet Bedeli)
 *
 * Eski hata: her satır için simulatePrice çağrıldığından sabit gider her FARKLI üründe tekrar
 * kesiliyordu (aynı üründen N adet ise bir kez) → 3 kalemli siparişte kâr ~₺22 eksik görünüyordu.
 */

export interface OrderProfitListing {
  platform: string;
  commissionRate: number | null;
  commissionFixed: number | null;
  cargoCost: number | null;
}

export interface OrderProfitProduct {
  id: string;
  name: string;
  categoryName: string;
  desi: number | null;
  commissionRate: number | null;
  productionCost: number;
  packagingCost: number;
  packagingComponents?: {
    key: PackagingComponentKey;
    scope: PackagingScope;
    cost: number;
  }[] | null;
  filamentCost: number;
  /**
   * Üretim maliyeti gerçekten girilmiş mi (resolveProductCost.productionCostKnown).
   * Paketleme her üründe otomatik eklendiği için "maliyet var mı" kararı tutara BAKAMAZ.
   */
  productionCostKnown: boolean;
  /** Siparişin platformundaki listing (yoksa null) — komisyon + elle girilen kargo kaynağı. */
  listing: OrderProfitListing | null;
}

export interface OrderProfitLine {
  unitPrice: number;
  /** İade sonrası KALAN adet. 0 = satır tamamen iade edildi → kâra hiç girmez. */
  quantity: number;
  /**
   * KARGOYA ÇIKIP GERİ GELEN adet (Trendyol kısmi iadesi, `core/trendyol-iade.ts`). Ciroya,
   * komisyona ve ürün maliyetine GİRMEZ (ürün geri geldi, parası iade edildi) ama gidiş kargosunun
   * kutusundaydı → desisi kargoya eklenir; gidiş kargosu iadeyle ucuzlamaz. Verilmezse 0.
   * Kargolanmadan iade/iptal edilen adet (Shopify) buraya YAZILMAZ — o kutuya hiç girmedi.
   */
  iadeAdet?: number | null;
  /** null = ürün eşleşmedi / maliyeti girilmemiş → kâra girmez. */
  product: OrderProfitProduct | null;
  /**
   * SİPARİŞTE KESİLEN komisyon oranı — KESİR (0.132). Pazaryeri siparişin kendisinde bildirir
   * (`core/order-commission.ts`). Varsa ilana elle girilen oranın, ürün oranının ve kategori
   * kurallarının ÖNÜNE geçer: kampanya günü ya da tarife değişikliği o siparişe aynen yansır.
   * null/undefined/geçersiz → eski sıra (ilan → ürün → kural) aynen çalışır.
   */
  orderCommissionRate?: number | null;
  /**
   * Satırın KENDİ satış KDV oranı — YÜZDE (10, 20). Pazaryeri sipariş kaleminde bildirir; ilanın
   * KDV oranıdır ve faturaya o yansır. Verilmezse genel oran (ayarlardaki KDV) kullanılır.
   * Ölçüldü (22 Kas 2026): Hepsiburada'da 152 kalemin 48'i %10; hepsini %20 saymak o satışlarda
   * kârı fiyatın ~%7,6'sı kadar eksik gösteriyordu. Girdilerin KDV'si bundan ETKİLENMEZ.
   */
  saleVatRate?: number | null;
  /**
   * Bu satır için pazaryerinin kestiği tahsilat (ödeme hizmeti) bedeli — BRÜT TL, satırın tamamı.
   * Platforma özel kural çağıran tarafta hesaplanır (core/hb-kesinti.ts); çekirdek yalnız düşer.
   * Maliyeti bilinmeyen satırınki kâra girmez (komisyonla aynı kural).
   */
  paymentFee?: number | null;
  /**
   * Uluslararası hizmet bedeli (brüt TL, satırın tamamı) — Trendyol mikro ihracat siparişi.
   * Kural çağıran tarafta (`core/ty-kesinti.ts`); çekirdek yalnız düşer (fatura KDV'li, KDV'si indirilir).
   */
  internationalFee?: number | null;
  /**
   * Bu satırdan kesilen stopaj (TL) — YALNIZ BİLGİ. Vergiden mahsup edilen bir ön ödemedir;
   * kârdan DÜŞÜLMEZ (Berke'nin kararı, 22 Kas 2026), dökümde ayrı satırda gösterilir.
   */
  stoppage?: number | null;
}

export interface OrderProfitInput {
  platform: string;
  orderTotal: number;
  lines: OrderProfitLine[];
  commissionRules: CommissionRuleInput[];
  cargoRules: CargoRuleInput[];
  expenseRules: ExpenseRuleInput[];
  settings: Record<string, string | undefined>;
  /**
   * Siparişin verildiği an — kargo kuralı BU tarihe göre seçilir.
   *
   * ⚠️ NEDEN ŞART: kargo tarifeleri dönem dönem değişiyor ve kural tablosunda `validFrom` /
   * `validTo` alanları zaten var. Bu tarih geçilmezse arama `new Date()` ile, yani HEP BUGÜNLE
   * yapılır: tarife değiştiği anda GEÇMİŞ siparişlerin kargo maliyeti ve kârı da yeni fiyata
   * göre yeniden hesaplanır. Aynı şey barem düğmesi için de geçerliydi — düğmeyi çevirmek
   * tüm geçmişi anında değiştiriyordu.
   *
   * Boş bırakılırsa bugüne düşer (eski davranış) — çağıranların hepsi geçmeli.
   */
  orderedAt?: Date | null;
  /**
   * Reklam payı oranı (0.1871 = ciro'nun %18,71'i). Çağıran, siparişin platformu ve KENDİ
   * tarihine göre geçerli reklam bütçesinden hesaplayıp geçer (`core/ad-cost.ts`).
   * Geçilmezse 0 — reklam bütçesi olmayan dönem/platform etkilenmez.
   */
  adRate?: number;
  /**
   * Satış KDV'den İSTİSNA mı (mikro ihracat — Trendyol `micro: true`)? Öyleyse cironun içinden
   * KDV ayrılmaz ve hesaplanan KDV 0 olur; komisyon/kargo/paketleme gibi girdilerin içindeki KDV
   * yine indirilecek KDV sayılır (ihracatta yüklenilen KDV indirilir/iade alınır).
   * Berke'nin onayıyla, 15 Kas 2026. Verilmezse false (eski davranış).
   */
  saleVatExempt?: boolean;
  /**
   * Siparişe BİR KEZ kesilen sabit bedel (brüt TL) — verilirse gider KURALLARINDAKİ sabit bedelin
   * YERİNE geçer (0 = bu siparişte kesilmiyor). Hepsiburada hizmet bedelini her siparişe değil,
   * yalnız bazılarına kesiyor (ölçüldü: 152 kalemin 34'ü); kural "her siparişe" dediği için
   * çoğu siparişte fazladan gider düşülüyordu. Verilmezse (undefined/null) kurallar aynen çalışır.
   */
  orderFee?: number | null;
  /**
   * Siparişin kargo bilgileri (firma, hızlı teslimat, kargoya verme süresi, barem tutarı).
   * Trendyol ve Hepsiburada'da kargo pazaryerinin TARİFESİNDEN hesaplanır (`core/kargo-tarife.ts`);
   * bu bilgiler fiyatın hangi tablodan geleceğini belirler. Verilmezse tarife yine kullanılır ama
   * tedbirli varsayımlarla (standart tablo; Hepsiburada'da süre bilinmiyorsa desi listesi).
   */
  kargo?: KargoBaglami | null;
  /**
   * Pazaryerinin bu siparişe kestiği ceza (TL) — Trendyol termin gecikme bedeli
   * (`core/trendyol-gecikme.ts`). "Tazmin bedeli" olarak faturalanır, KDV indirimi yoktur.
   */
  penalty?: number | null;
  /**
   * İÇ KULLANIM (resolveOrderProfit): komisyonu hiçbir kaynaktan bulunamayan satırları 0
   * komisyonla kâra kat. Yalnız pazaryerinin gerçek komisyon kaydı siparişin TAMAMINI
   * düzeltebildiğinde kullanılır; çağıranlar geçmez.
   */
  bilinmeyenKomisyonSifir?: boolean;
  /**
   * Kargonun GERÇEKTE çıktığı desi (elle girilen — Shopify, `core/kargo-desi.ts`). Verilirse kargo
   * bedeli ürün desilerinin toplamı yerine bununla hesaplanır; ilana elle girilen kargo devre dışı.
   */
  kargoDesi?: number | null;
}

export interface OrderProfitResult {
  /** null = hiçbir satırın maliyeti bilinmiyor → kâr gösterilmemeli. */
  profit: number | null;
  /** Bu siparişe düşen reklam payı (brüt TL). 0 = reklam bütçesi yok. */
  adCost: number;
  /** Siparişe düşen kargo bedeli (brüt TL) — dökümde satır olarak gösterilir. */
  cargoCost: number;
  /** Ürün + paketleme maliyeti toplamı (brüt TL) — dökümde satır olarak gösterilir. */
  productAndPackagingCost: number;
  /** Dökümde ayrı satırlar: ürün (üretim) maliyeti ve paketleme (sipariş başına kalemler dahil). Toplamları yukarıdaki. */
  productCost: number;
  packagingCost: number;
  /** Yüzdesel gider kurallarının bu siparişe düşen tutarı (brüt TL); kural yoksa 0. */
  variableExpense: number;
  /** Girdilerin (komisyon, kargo, bedeller, paketleme, filament) KDV oranı (%) — KDV iadesi dökümü için. */
  inputVatRate: number;
  /** Kural/listing üzerinden siparişe düşülen brüt komisyon. */
  estimatedCommission: number;
  /**
   * Komisyonu SİPARİŞTE KESİLEN orandan hesaplanan (kâra giren) satır sayısı.
   * `matchedLines` ile eşitse siparişin komisyonu tamamen pazaryerinin bildirdiği orandandır.
   */
  orderRateLines: number;
  /** Düşülen kargonun içindeki indirilecek KDV (gerçek kargo geldiğinde yer değiştirmek için). */
  cargoInputVat: number;
  /** Siparişe bir kez düşülen sabit bedel (brüt) — kuraldan ya da orderFee girdisinden. */
  fixedExpense: number;
  /** Düşülen tahsilat bedeli toplamı (brüt) — yalnız kâra giren satırlar. */
  paymentFee: number;
  /** Düşülen uluslararası hizmet bedeli toplamı (brüt) — yalnız kâra giren satırlar. */
  internationalFee: number;
  /** Stopaj toplamı — BİLGİ; kâra girmedi. */
  stoppage: number;
  /** Düşülen ceza (gecikme bedeli, TL). */
  penalty: number;
  /** true = bazı satırlar kâra girmedi (kısmi hesap). */
  partial: boolean;
  /**
   * true = bu siparişin desi/tutarına uyan bir kargo kuralı YOK; kargo 0 sayıldı.
   * Kâr bu yüzden olduğundan yüksek. Arayüz kısmi kâr uyarısını buna da bakarak gösterir.
   */
  cargoRuleMissing: boolean;
  /** Kargo pazaryeri tarifesinden hesaplandıysa nasıl (tablo, firma, desi); kuraldan geldiyse null. */
  cargoDetail: KargoTahmini | null;
  /**
   * Kargonun hesaplandığı desi (paketin toplam desisi, barem için yuvarlanmış). İlana elle girilen
   * kargo kullanıldıysa null. Dökümde "kaç desiden hesaplandı" sorusunun cevabı.
   */
  cargoDesi: number | null;
  /** Kargo bir KURALDAN geldiyse (Shopify, tarife öncesi siparişler) o kuralın desi bandı. */
  cargoBand: { minDesi: number; maxDesi: number } | null;
  /** Kargo desisi elle girildi (siparişin gerçekte çıktığı desi). */
  cargoDesiManual: boolean;
  /** Kısmi iadede gidiş desisini yeniden kurmak için, satış miktarından ayrı saklanır. */
  iadeKutusu?: IadeKutusu;
  matchedLines: number;
  unmatchedLines: number;
  unmatchedQty: number;
  /** Maliyeti bilinmeyen satırların cirosu — kâra GİRMEDİ (UI uyarısı için). */
  unmatchedRevenue: number;
  /**
   * Komisyonu BİLİNMEYEN satır sayısı (Trendyol/Hepsiburada: ne siparişte oran, ne ilanda oran,
   * ne de uyan bir kural var). Bu satırlar 0 komisyonla kâra katılmaz; sipariş kısmi sayılır
   * (bilinmeyen ≠ sıfır — Berke'nin onayı, 23 Kas 2026). Gerçek komisyon kaydı geldiyse sıfırlanır.
   */
  commissionUnknownLines: number;
  totalQty: number;
  missingDesiLines: number;
  missingDesiQty: number;
  desiEstimated: boolean;
  /** Sipariş toplamı ile ürün satırları toplamı arasındaki kargo geliri / sipariş indirimi (brüt). */
  orderRevenueAdjustment: number;
  orderRevenueAdjustmentNet: number;
  /**
   * Satıştan doğan (hesaplanan) KDV — sipariş cirosunun İÇİNDEKİ KDV.
   * Motorun satır başına yaptığı ayrıştırmanın (fiyat / vatMultiplier) sipariş düzeyindeki
   * aynısıdır; yeni bir oran uygulanmaz. Maliyeti bilinmeyen satırlar da satılmıştır → bu
   * tutar kâr hesabının kapsamına DEĞİL, cironun tamamına dayanır.
   */
  outputVat: number;
  /**
   * Girdilerin (paketleme, komisyon, kargo, gider, KDV'li malzeme) içinden indirilecek KDV.
   * Kâra ARTI olarak yansıyan payların TOPLAMIDIR — burada yeniden hesaplanmaz, taşınır.
   * Kâr kısmi ise (bazı satırların maliyeti bilinmiyor) bu tutar da eksik kalır.
   */
  inputVatCredit: number;
}

/** Ceza girdisi → geçerli tutar (negatif/bozuk → 0). */
function cezaTutari(v: number | null | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
}

export function computeOrderProfit(input: OrderProfitInput): OrderProfitResult {
  const { platform, orderTotal, lines, commissionRules, cargoRules, expenseRules } = input;
  // Kural seçimi siparişin KENDİ tarihine göre; geçilmediyse bugün (eski davranış).
  const kuralTarihi = input.orderedAt ?? new Date();
  // KDV ve Shopify komisyonu da siparişin tarihindeki değerle (dönemli ayar; geçmiş yoksa aynı harita).
  const settings = donemliAyarlar(input.settings, input.orderedAt ?? null);
  const vatRate = vatRateOf(settings);
  // Bir maliyetin içindeki KDV payı (indirilecek KDV) — kargo/gider için aynı formül.
  const vatFactor = vatRate > 0 ? vatRate / (100 + vatRate) : 0;
  // SATIŞIN KDV oranı — mikro ihracatta 0 (istisna); girdilerin KDV'si `vatRate`/`vatFactor` ile kalır.
  const saleVatRate = input.saleVatExempt ? 0 : vatRate;
  // Fiyatın içindeki KDV'yi ayıran çarpan — simulatePrice ile AYNI (salePriceExVat = fiyat / bu).
  const vatMultiplier = 1 + (saleVatRate > 0 ? saleVatRate / 100 : 0);
  // Satırın KENDİ satış KDV oranı (pazaryeri bildirdiyse); ihracat istisnası her şeyin önündedir.
  const satirKdvOrani = (line: OrderProfitLine): number => {
    if (input.saleVatExempt) return 0;
    const oran = line.saleVatRate;
    return typeof oran === "number" && Number.isFinite(oran) && oran >= 0 && oran < 100
      ? oran
      : saleVatRate;
  };
  // En az bir satır genel orandan FARKLI oran taşıyorsa sipariş düzeyi KDV ayrıştırması satır
  // toplamından yapılır; taşımıyorsa eski formül BİREBİR çalışır (eşitlik).
  let ozelKdvVar = false;
  let lineOutputVat = 0;
  let paymentFee = 0;
  let internationalFee = 0;
  let stoppage = 0;

  const platCargo = filterRulesByPlatform(cargoRules, platform);
  // SABİT gider satır hesabından ÇIKARILIR → aşağıda siparişe bir kez uygulanır.
  const { perUnit, perOrder } = splitExpenseRulesByScope(
    giderKurallariTarihli(filterRulesByPlatform(expenseRules, platform), kesintiTarihi(kuralTarihi, input.kargo?.kargolanma))
  );

  let profit = 0;
  let matchedLines = 0;
  let matchedQty = 0;
  let unmatchedLines = 0;
  let unmatchedQty = 0;
  let unmatchedRevenue = 0;
  let commissionUnknownLines = 0;
  let commissionUnknownDesi = 0;
  let totalQty = 0;
  let lineRevenueGross = 0;
  let matchedRevenueGross = 0;
  let commissionRateRevenue = 0;
  let estimatedCommission = 0;
  let orderRateLines = 0;
  let missingDesiLines = 0;
  let missingDesiQty = 0;
  let totalDesi = 0;
  let soloCargo: number | null = null;
  // Kargoya çıkıp geri gelen adetler (`iadeAdet`): yalnız gidiş kutusunun desisine girer.
  let maliyetsizDesi = 0;
  let desisizAdet = 0;
  let iadeToplamAdet = 0;
  let iadeDesi = 0;
  let iadeBilinmeyenAdet = 0;
  // Sipariş dökümünde gösterilecek kalem toplamı (kâr hesabına EKSTRA girmez — yalnız rapor).
  let urunVePaketleme = 0;
  let urunToplami = 0;
  let paketlemeToplami = 0;
  let degiskenGider = 0;
  // İndirilecek KDV: kâra "+" olarak eklenen KDV paylarının aynısı, ayrıca toplanır.
  let inputVatCredit = 0;
  const matchedCategories = new Set<string>();
  const sharedPackaging = new Map<
    string,
    { scope: "per_order" | "per_shipment"; cost: number }
  >();

  for (const line of lines) {
    // TAMAMEN İADE EDİLMİŞ SATIR (kalan adet 0) → ne cirosu ne maliyeti vardır; hesaba HİÇ girmez.
    //
    // Eleme neden ÇEKİRDEKTE: adet zaten çekirdeğin girdisi ve "0 adetten 0 ciro, 0 maliyet çıkar"
    // aritmetik bir gerçek — platforma özel bir bilgi değil (forceProfitPartial gibi dışarıda
    // kalması gerekmiyor). Çağırana bırakılsaydı masaüstü ve mobil aynı sipariş için farklı kâr
    // gösterme riski doğardı. Ayrıca çekirdek 0 adetli satırı eskiden ya "maliyeti bilinmiyor"
    // sayıp siparişi boş yere kısmi işaretliyor ya da eşleşmişse motorun qty = max(1, …) tabanı
    // yüzünden İADE EDİLEN ürünün TAM maliyetini kesmeye devam ediyordu.
    const quantity = Number.isFinite(line.quantity) ? line.quantity : 0;
    const desi = line.product?.desi;
    const desiVar = desi != null && Number.isFinite(desi) && desi >= 0;
    const iadeAdet = line.iadeAdet ?? 0;
    if (Number.isSafeInteger(iadeAdet) && iadeAdet > 0) {
      iadeToplamAdet += iadeAdet;
      if (desiVar) iadeDesi += desi * iadeAdet;
      else iadeBilinmeyenAdet += iadeAdet;
    }
    if (quantity <= 0) continue;
    totalQty += quantity;
    const p = line.product;
    // Promosyon/hediye satırının satış fiyatı 0 olabilir; ürün eşleşmişse üretim ve paketleme
    // maliyeti yine vardır ve kârdan düşülmelidir. Geçersiz/negatif fiyatı da güvenli tarafta
    // kalarak 0 gelir kabul et; "maliyet eksik" yalnız ürün veya maliyet gerçekten yokken denir.
    const unitPrice = Number.isFinite(line.unitPrice) ? Math.max(0, line.unitPrice) : 0;
    const lineGross = unitPrice * quantity;
    lineRevenueGross += lineGross;
    const satirKdv = satirKdvOrani(line);
    if (satirKdv !== saleVatRate) ozelKdvVar = true;
    lineOutputVat += lineGross - lineGross / (1 + satirKdv / 100);
    // Stopaj bilgi amaçlıdır → kâra girmez; siparişin TAMAMI için toplanır (maliyetsiz satır dahil).
    if (typeof line.stoppage === "number" && Number.isFinite(line.stoppage)) {
      stoppage += Math.max(0, line.stoppage);
    }
    // "Maliyet eksik" kararı ÜRETİM payına bakar: paketleme her üründe otomatik eklendiği için
    // tutarların toplamı hiçbir zaman 0 olmuyor ve maliyeti girilmemiş satır kâra dahil oluyordu.
    if (!p || !p.productionCostKnown) {
      unmatchedLines++;
      unmatchedQty += quantity;
      unmatchedRevenue += lineGross;
      if (desiVar) maliyetsizDesi += desi * quantity;
      else desisizAdet += quantity;
      continue;
    }
    // desi = 0 GEÇERLİ bir değerdir (çok küçük ürünler için bilerek girilir) → "girilmemiş"
    // sayılmaz, uyarı üretmez. Yalnız desi HİÇ girilmemişse (null) uyarılır ve 1 varsayılır.
    // Kâr etkisi yok: kargo baremlerinin tamamı 0'dan başlıyor, yani 0 ile 1 aynı barime düşer.
    const lineDesi = desiVar ? desi : 1;
    if (!desiVar) {
      missingDesiLines++;
      missingDesiQty += quantity;
    }
    const lst = p.listing ?? { platform, commissionRate: null, commissionFixed: null, cargoCost: null };
    matchedCategories.add(p.categoryName);
    const scopedPackaging = p.packagingComponents?.length
      ? p.packagingComponents
      : null;
    const unitPackaging = scopedPackaging
      ? scopedPackaging.reduce(
          (sum, component) =>
            sum + (component.scope === "per_unit" ? component.cost : 0),
          0
        )
      : p.packagingCost;
    for (const component of scopedPackaging ?? []) {
      if (component.scope === "per_unit") continue;
      const current = sharedPackaging.get(component.key);
      if (!current || component.cost > current.cost) {
        sharedPackaging.set(component.key, {
          scope: component.scope,
          cost: component.cost,
        });
      }
    }
    // KOMİSYON ÖNCELİĞİ: siparişte kesilen oran > ilana elle girilen > ürün oranı > kategori kuralı.
    // Siparişin kendi oranı o satışta GERÇEKTEN uygulanan orandır; diğerleri satış öncesi tahmindir.
    // n11 oranı her kalemde açıkça bildirir ve kampanyada GERÇEKTEN %0'dır → sıfır geçerli. Diğer
    // pazaryerlerinde 0 "alan boş gelmiş" demektir; eski güvence aynen kalır.
    const siparisOrani =
      platform === "n11"
        ? gecerliSiparisOraniSifirDahil(line.orderCommissionRate)
        : gecerliSiparisOrani(line.orderCommissionRate);
    const commissionOverride =
      siparisOrani != null
        ? { commissionRateOverride: siparisOrani }
        : resolveListingCommissionOnly(lst, settings);
    const satirKurallari = withProductCommissionRule(p, commissionRules);
    // KOMİSYON BİLİNMİYOR (Trendyol/Hepsiburada): siparişte, ilanda ve kurallarda hiçbir oran yok.
    // Eskiden 0 sayılıp kâr şişiyordu; artık bu satır kâra katılmaz, sipariş kısmi olur. Desisi
    // bilindiği için kargo hesabına yine girer. Ücretsiz (0 ₺) satırın komisyonu zaten 0'dır.
    if (
      !input.bilinmeyenKomisyonSifir &&
      (platform === "trendyol" || platform === "hepsiburada" || platform === "n11") &&
      unitPrice > 0 &&
      commissionOverride.commissionRateOverride === undefined &&
      commissionOverride.commissionFixedOverride === undefined &&
      !findCommissionRule(satirKurallari, unitPrice, p.categoryName, kuralTarihi, platform)
    ) {
      commissionUnknownLines++;
      commissionUnknownDesi += lineDesi * quantity;
      continue;
    }
    if (siparisOrani != null) orderRateLines++;
    const sim = simulatePrice({
      salePrice: unitPrice,
      productCost: p.productionCost,
      packagingCost: unitPackaging,
      categoryName: p.categoryName,
      desi: lineDesi,
      commissionRules: satirKurallari,
      // Kural seçimi siparişin tarihine ve pazaryerine göre (dönemli + platforma özel kurallar).
      simulationDate: kuralTarihi,
      commissionPlatform: platform,
      cargoRules: platCargo,
      expenseRules: perUnit, // YALNIZ yüzdesel — sabit gider siparişe bir kez
      vatRate,
      saleVatRate: satirKdv,
      ...commissionOverride,
      cargoCostOverride: 0, // kargo sipariş düzeyinde
      minOrderQty: quantity, // adet motorun İÇİNDE (dıştan × qty YOK)
      vatableProductCost: p.filamentCost,
    });
    profit += sim.netProfit;
    inputVatCredit += sim.inputVatCredit;
    // Döküm için: ürün + paketleme maliyeti (sipariş ölçeğinde).
    urunVePaketleme += sim.productCost + sim.packagingCost;
    urunToplami += sim.productCost;
    paketlemeToplami += sim.packagingCost;
    // Yüzdesel gider kuralları (sabit gider siparişe bir kez, aşağıda) — dökümde görünsün.
    degiskenGider += sim.variableExpenses;
    estimatedCommission += sim.commissionCost;
    if (typeof line.paymentFee === "number" && Number.isFinite(line.paymentFee)) {
      paymentFee += Math.max(0, line.paymentFee);
    }
    if (typeof line.internationalFee === "number" && Number.isFinite(line.internationalFee)) {
      internationalFee += Math.max(0, line.internationalFee);
    }
    matchedRevenueGross += lineGross;
    commissionRateRevenue +=
      lineGross *
      (commissionOverride.commissionRateOverride ??
        sim.appliedCommissionRule?.commissionRate ??
        0);
    matchedQty += quantity;
    totalDesi += lineDesi * quantity;
    if (matchedLines === 0) {
      soloCargo = lst.cargoCost;
    }
    matchedLines++;
  }

  // Canlı satırlar varsa kayıtlı özeti tekrar ekleme. Sıfır desi de pakette bir üründür.
  const kayitliKutu = input.kargo?.iadeKutusu;
  const iadeKutusu = iadeToplamAdet > 0
    ? { adet: iadeToplamAdet, desi: iadeDesi, bilinmeyenAdet: iadeBilinmeyenAdet }
    : platform === "trendyol" && gecerliIadeKutusu(kayitliKutu) ? kayitliKutu : undefined;

  // HESAPLANAN KDV: cironun tamamı üzerinden, motorun kendi ayrıştırmasıyla. Maliyeti
  // bilinmeyen satırlar da müşteriye satılmıştır; satış KDV'si maliyet bilgisine bağlı değildir.
  const grossRevenue = Number.isFinite(orderTotal) ? orderTotal : lineRevenueGross;
  // Satırlar kendi oranlarını taşıyorsa: satır KDV'leri toplanır, sipariş toplamı ile satırlar
  // arasındaki fark (kargo geliri / sipariş indirimi) satırların ORTALAMA çarpanıyla ayrılır.
  const etkinCarpan =
    ozelKdvVar && lineRevenueGross > 0 && lineRevenueGross > lineOutputVat
      ? lineRevenueGross / (lineRevenueGross - lineOutputVat)
      : vatMultiplier;
  const outputVat = ozelKdvVar
    ? lineOutputVat + (grossRevenue - lineRevenueGross) * (1 - 1 / etkinCarpan)
    : grossRevenue - grossRevenue / vatMultiplier;

  if (matchedLines === 0) {
    return {
      profit: null,
      adCost: 0,
      cargoCost: 0,
      cargoInputVat: 0,
      productAndPackagingCost: 0,
      productCost: 0,
      packagingCost: 0,
      variableExpense: 0,
      inputVatRate: vatRate,
      estimatedCommission: 0,
      orderRateLines: 0,
      fixedExpense: 0,
      paymentFee: 0,
      internationalFee: 0,
      stoppage,
      penalty: cezaTutari(input.penalty),
      partial: false,
      // Hiçbir satırın maliyeti bilinmiyor → kâr zaten gösterilmiyor; kargo kuralı aranmadı bile.
      cargoRuleMissing: false,
      cargoDetail: null,
      cargoDesi: null,
      cargoBand: null,
      cargoDesiManual: false,
      iadeKutusu,
      matchedLines: 0,
      unmatchedLines,
      unmatchedQty,
      unmatchedRevenue,
      commissionUnknownLines,
      totalQty,
      missingDesiLines,
      missingDesiQty,
      desiEstimated: missingDesiLines > 0 || unmatchedQty > 0,
      orderRevenueAdjustment: 0,
      orderRevenueAdjustmentNet: 0,
      outputVat,
      // Hiçbir satırın maliyeti bilinmiyor → indirilebilecek bir girdi KDV'si de yok.
      inputVatCredit: 0,
    };
  }

  // Desi maliyetten bağımsızdır. Sadece desisi eksik ürünler için ortalamaya başvur.
  const ortalamaDesi = totalDesi / matchedQty;
  totalDesi += maliyetsizDesi + commissionUnknownDesi + Math.ceil(ortalamaDesi * desisizAdet);
  if (iadeKutusu) totalDesi += iadeKutusu.desi + Math.ceil(ortalamaDesi * iadeKutusu.bilinmeyenAdet);

  // Shopify gibi platformlarda müşteri tarafından ödenen kargo, satır fiyatlarına değil sipariş
  // toplamına girer. Tersine sipariş-geneli indirim de satır toplamını aşağı çekebilir. Farkı KDV
  // hariç gelire bir kez ekle/çıkar; yüzde komisyonu da aynı fark üzerinde düzelt.
  const orderRevenueAdjustment = Number.isFinite(orderTotal)
    ? orderTotal - lineRevenueGross
    : 0;
  const adjustmentRevenueExVat = orderRevenueAdjustment / etkinCarpan;
  const adjustmentCommissionRate =
    matchedRevenueGross > 0 ? commissionRateRevenue / matchedRevenueGross : 0;
  const adjustmentCommission = orderRevenueAdjustment * adjustmentCommissionRate;
  estimatedCommission += adjustmentCommission;
  const orderRevenueAdjustmentNet =
    adjustmentRevenueExVat -
    adjustmentCommission +
    adjustmentCommission * vatFactor;
  profit += orderRevenueAdjustmentNet;
  inputVatCredit += adjustmentCommission * vatFactor;

  // SABİT GİDER — siparişe BİR KEZ (kargoyla simetrik: aynı taban, aynı KDV formülü).
  const categories = [...matchedCategories];
  // orderFee verildiyse (pazaryerine özel bilgi: bu siparişte kesiliyor mu, ne kadar) kuralın
  // YERİNE geçer; verilmediyse kurallar eskisi gibi çalışır.
  const orderFixed =
    typeof input.orderFee === "number" && Number.isFinite(input.orderFee)
      ? Math.max(0, input.orderFee)
      : Math.max(
          0,
          ...categories.map(
            (categoryName) => calculateExpenses(perOrder, orderTotal, categoryName).fixed
          )
        );
  profit -= orderFixed;
  profit += orderFixed * vatFactor;
  inputVatCredit += orderFixed * vatFactor;

  // TAHSİLAT BEDELİ — pazaryerinin ödeme hizmeti kesintisi (brüt). Fatura KDV'lidir → içindeki KDV
  // indirilir; sabit giderle aynı formül.
  profit -= paymentFee;
  profit += paymentFee * vatFactor;
  inputVatCredit += paymentFee * vatFactor;

  // ULUSLARARASI HİZMET BEDELİ — Trendyol'un mikro ihracat gönderisi başına faturası; aynı formül.
  profit -= internationalFee;
  profit += internationalFee * vatFactor;
  inputVatCredit += internationalFee * vatFactor;

  // Kart/sticker gibi sipariş ve kutu/bant gibi gönderi kalemleri, aynı bileşen için
  // siparişte yalnız bir kez uygulanır. Farklı ürün seçimlerinde pahalı olan kazanır.
  const sharedPackagingCost = [...sharedPackaging.values()].reduce(
    (sum, component) => sum + component.cost,
    0
  );
  profit -= sharedPackagingCost;
  profit += sharedPackagingCost * vatFactor;
  inputVatCredit += sharedPackagingCost * vatFactor;

  /**
   * BAREM DESİSİ — barem araması TAM SAYIYA yuvarlanmış desiyle yapılır (4,1 → 4; 4,5 → 5).
   *
   * NEDEN (kullanıcı kararı): küçük ürünlere 0,1 gibi kesirli desi giriliyor ki toplu siparişte
   * desi şişmesin. Ama bu, toplamın kesirli çıkmasına yol açıyor: 41 anahtarlık = 4,1 desi.
   * Shopify baremleri 0-4 / 5-10 diye tanımlı, yani 4,1 HİÇBİR barem'e uymuyordu → kargo
   * sessizce 0 sayılırdı. Yuvarlama bu boşluğu tamamen kapatır.
   *
   * Yuvarlama YUKARI değil, en yakına: kullanıcı "4,1 ise 4, 4,5 ise 5" dedi.
   * Sonuç 0'a düşerse (tek 0,1 desilik ürün) en az 1 sayılır — kargo bedava değildir.
   */
  // Elle girilen gerçek desi varsa ürün toplamının yerine geçer (Shopify'da paket daha küçük çıkabilir).
  const elleDesi =
    typeof input.kargoDesi === "number" && Number.isFinite(input.kargoDesi) && input.kargoDesi > 0 ? input.kargoDesi : null;
  const baremDesi = baremDesisi(elleDesi ?? totalDesi);

  // KARGO — siparişe BİR KEZ. Tek ürünlü ve eksiksiz siparişte listing'e ELLE girilen bedel kazanır
  // (Ürünler ekranı da onu kullanıyor → iki ekran aynı rakamı gösterir).
  const canUseSoloCargo =
    matchedLines === 1 &&
    matchedQty === 1 &&
    unmatchedLines === 0 &&
    commissionUnknownLines === 0 &&
    elleDesi == null &&
    // Kutuda iade edilen başka ürün de vardı → tek ürünün ilan kargosu geçerli değil.
    !iadeKutusu &&
    soloCargo != null;
  // PAZARYERİ TARİFESİ (Trendyol / Hepsiburada) — siparişin tarihinde tarife varsa kural tablosunun
  // yerine geçer: fiyat; tutar bandı, desi, firma, hızlı teslimat ve kargoya verme süresine göre
  // pazaryerinin kendi listesinden gelir. Tarife öncesi siparişler ve Shopify eski kurallarla.
  const cargoDetail = canUseSoloCargo
    ? null
    : kargoTahmini(platform, orderTotal, baremDesi, kuralTarihi, input.kargo);
  const appliedCargoRule = canUseSoloCargo || cargoDetail
    ? null
    : categories
        .map((categoryName) =>
          findCargoRule(platCargo, orderTotal, categoryName, baremDesi, kuralTarihi)
        )
        .filter((rule): rule is CargoRuleInput => rule != null)
        .reduce<CargoRuleInput | null>((selected, rule) => {
          if (!selected) return rule;
          const selectedCost = resolveVatableCost(
            selected.cargoCost,
            selected.vatIncluded !== false,
            vatRate
          );
          const ruleCost = resolveVatableCost(
            rule.cargoCost,
            rule.vatIncluded !== false,
            vatRate
          );
          return ruleCost.gross - ruleCost.inputVat >
            selectedCost.gross - selectedCost.inputVat
            ? rule
            : selected;
        }, null);
  /**
   * KARGO KURALI BULUNAMADI — sessizce 0 sayma.
   *
   * Eskiden eşleşme yoksa `?? 0` ile kargo sıfır kabul ediliyordu: sipariş başına 77-94 ₺
   * gider düşülmüyor, kâr o kadar YÜKSEK görünüyordu ve hiçbir uyarı çıkmıyordu. "Bilinmeyen
   * sıfır değildir" kuralının uygulanmadığı tek yer burasıydı.
   *
   * Artık kâr KISMİ işaretlenir; arayüz zaten kısmi kârı ayrı gösteriyor. Rakam yine 0 kargoyla
   * hesaplanır (elde başka veri yok) ama artık "bu rakam eksik" bilgisi taşınır.
   *
   * Bugün pratikte hiç tetiklenmemeli: Trendyol ve Hepsiburada baremleri 0-999 desiyi kesintisiz
   * kapsıyor, Shopify'da ise ölçüldüğünde 40 hesaplanabilir siparişin hiçbiri bant boşluğuna
   * düşmüyordu. Bu bir emniyet ağı: tarife değişip bir bant açıkta kalırsa sessiz kalmasın.
   */
  const cargoRuleMissing = !canUseSoloCargo && !cargoDetail && appliedCargoRule == null;
  const rawCargoCost =
    canUseSoloCargo
      ? (soloCargo ?? 0)
      : cargoDetail
        ? cargoDetail.fiyat
        : (appliedCargoRule?.cargoCost ?? 0);
  const cargo = resolveVatableCost(
    rawCargoCost,
    // Tarife fiyatları KDV HARİÇ.
    cargoDetail ? false : appliedCargoRule?.vatIncluded !== false,
    vatRate
  );
  profit -= cargo.gross;
  profit += cargo.inputVat;
  inputVatCredit += cargo.inputVat;

  /**
   * REKLAM PAYI — dönem gideri olan reklam bütçesinin bu siparişe düşen kısmı.
   *
   * Ciroya ORANTILI dağıtılır (`core/ad-cost.ts` gerekçeyi anlatıyor: günlük tutarı gün içi
   * sipariş sayısına bölmek ölçüldüğünde 15 kat dalgalanma üretiyordu).
   *
   * ⚠️ TABAN: `matchedRevenueGross` — yani maliyeti BİLİNEN satırların cirosu. Kâr zaten yalnız
   * o satırlar üzerinden hesaplanıyor; reklam payını tüm ciroya uygulasaydık, kâra hiç girmemiş
   * bir satırın reklam maliyeti kârdan düşülür ve rakam tutarsız olurdu.
   *
   * Oran çağıran tarafından geçilir (platform + siparişin KENDİ tarihi ile seçilmiş bütçeden).
   * Geçilmezse 0 — reklam bütçesi tanımlanmamış dönemler ve platformlar etkilenmez.
   */
  const adRate = Number.isFinite(input.adRate) ? Math.max(0, input.adRate ?? 0) : 0;
  const adCost = adRate > 0 ? matchedRevenueGross * adRate : 0;
  //
  // ⚠️ REKLAMDA KDV İNDİRİMİ YOK (kullanıcı teyidi): reklam yurt dışından alınıyor
  // (Meta/Google), faturada Türk KDV'si yok → indirilecek KDV'ye HİÇ girmez. Diğer
  // maliyet kalemlerinden (kargo, komisyon, paketleme) ayrıldığı tek nokta budur; oradaki
  // deseni kopyalayıp KDV eklemek kârı yapay olarak yükseltirdi.
  profit -= adCost;

  // CEZA (gecikme bedeli) — tazmin bedeli; KDV'si yok, tamamı kârdan düşer.
  const penalty = cezaTutari(input.penalty);
  profit -= penalty;

  return {
    profit,
    adCost,
    cargoCost: cargo.gross,
    cargoInputVat: cargo.inputVat,
    productAndPackagingCost: urunVePaketleme + sharedPackagingCost,
    productCost: urunToplami,
    packagingCost: paketlemeToplami + sharedPackagingCost,
    variableExpense: degiskenGider,
    inputVatRate: vatRate,
    estimatedCommission,
    orderRateLines,
    fixedExpense: orderFixed,
    paymentFee,
    internationalFee,
    stoppage,
    penalty,
    // `partial`ın anlamı korunuyor: "bazı SATIRLARIN maliyeti bilinmiyor". Kargo kuralının
    // bulunamaması ayrı bir eksiklik ve ayrı bayrakla taşınır — `partial`a bağlansaydı kargo
    // kuralı hiç tanımlanmamış bir platformdaki TÜM siparişler kısmi görünür, anlam bulanırdı.
    // Komisyonu bilinmeyen satır da kâra girmediği için kısmidir.
    partial: unmatchedLines > 0 || commissionUnknownLines > 0,
    cargoRuleMissing,
    cargoDetail,
    cargoDesi: canUseSoloCargo ? null : baremDesi,
    cargoBand: appliedCargoRule ? { minDesi: appliedCargoRule.minDesi, maxDesi: appliedCargoRule.maxDesi } : null,
    cargoDesiManual: elleDesi != null,
    iadeKutusu,
    matchedLines,
    unmatchedLines,
    unmatchedQty,
    unmatchedRevenue,
    commissionUnknownLines,
    totalQty,
    missingDesiLines,
    missingDesiQty,
    // Desi elle girildiyse kargo tahmine dayanmıyor.
    desiEstimated: elleDesi == null && (missingDesiLines > 0 || desisizAdet > 0 || (iadeKutusu?.bilinmeyenAdet ?? 0) > 0),
    orderRevenueAdjustment,
    orderRevenueAdjustmentNet,
    outputVat,
    inputVatCredit,
  };
}

/**
 * Dökümdeki KARGO satırının kısa açıklaması — masaüstü Siparişler ve telefon AYNI metni gösterir.
 * Her durumda kargonun KAÇ DESİDEN hesaplandığı yazar (Berke, 24 Kas 2026: "kargoyu kaç desi
 * hesapladığını anlamıyorum").
 *   • Pazaryeri faturası geldiyse ("gerçek" rozeti ayrıca): pazaryerinin kestiği desi, biliniyorsa.
 *   • Tarifeden: firma + fiyat türü + desi.
 *   • Kuraldan (Shopify): desi + kuralın bandı.
 *   • İlana elle girilen kargo: bunu söyler.
 * Desi tahmin edildiyse (eksik desi / eşleşmeyen ürün) başına "~" konur.
 */
export function kargoSatiriEtiketi(
  r: Pick<OrderProfitResult, "cargoDetail" | "cargoDesi" | "cargoBand" | "desiEstimated"> & {
    actualCargo?: number | null;
    cargoDesiManual?: boolean;
  },
  secenek: { kesilenDesi?: number | null } = {}
): string | null {
  const desiMetni = (n: number) => `${n.toLocaleString("tr-TR", { maximumFractionDigits: 1 })} desi`;
  if (r.actualCargo != null) {
    const k = secenek.kesilenDesi;
    return typeof k === "number" && Number.isFinite(k) && k > 0 ? `${desiMetni(k)} kesildi` : null;
  }
  const yaklasik = r.desiEstimated ? "~" : "";
  if (r.cargoDetail) return kargoTahminiEtiketi(r.cargoDetail).replace(/(\d[\d.,]*) desi$/, `${yaklasik}$1 desi`);
  if (r.cargoDesi == null) return "ilana girilen kargo";
  const bant = r.cargoBand
    ? ` · ${r.cargoBand.minDesi.toLocaleString("tr-TR")}–${r.cargoBand.maxDesi.toLocaleString("tr-TR")} desi baremi`
    : "";
  return `${yaklasik}${desiMetni(r.cargoDesi)}${bant}${r.cargoDesiManual ? " · elle girildi" : ""}`;
}

/** Pazaryerinin settlement kaydı (TL) — Trendyol gerçek komisyonu. */
export interface OrderProfitFinancial {
  /** Gerçek (kesilen) komisyon. */
  actualCommission: number;
  /** Settlement'taki brüt ciro — sipariş cirosuyla uyuşmazsa uygulanmaz. */
  settlementRevenue: number;
  /**
   * Komisyon DIŞINDAKİ gerçek kesintiler (brüt TL, KDV dahil) — pazaryerinin muhasebe kaydından.
   * Verilen her biri (0 dahil: "bu siparişte kesilmedi") TAHMİNİ karşılığının yerine geçer;
   * verilmeyen (null/undefined) kalem tahmininde kalır. Yalnız gerçek komisyon uygulanabildiğinde
   * (ciro tutuyor, maliyet tam) devreye girer — aynı kaydın parçalarıdır.
   */
  actualOrderFee?: number | null;
  actualPaymentFee?: number | null;
  actualCargo?: number | null;
  /** Gerçek dönüş kargosu (brüt TL). Tam iadede iade zararına, kısmi iadede kalan satışa aittir. */
  actualReturnCargo?: number | null;
}

export interface ResolveOrderProfitOptions {
  /** Platforma özel kısmi işareti (Shopify: satır kırpıldı / kısmi iade). Çekirdek bunu türetemez. */
  forceProfitPartial?: boolean;
  /** İptal siparişe gerçek komisyon UYGULANMAZ. */
  statusKind?: string;
  /** Settlement kaydı yoksa null. */
  financial?: OrderProfitFinancial | null;
}

export interface ResolvedOrderProfit extends OrderProfitResult {
  /** partial || forceProfitPartial — snapshot ve UI bunu kullanır. */
  profitPartial: boolean;
  /** "platform" = kâr gerçek komisyonla düzeltildi. */
  profitSource: "calculated" | "platform";
  /** Uygulanan gerçek komisyon; uygulanmadıysa null. */
  actualCommission: number | null;
  /** Uygulanan gerçek hizmet bedeli / tahsilat bedeli / kargo; uygulanmadıysa null (tahmin geçerli). */
  actualOrderFee: number | null;
  actualPaymentFee: number | null;
  actualCargo: number | null;
  actualReturnCargo: number | null;
  /** Gerçek kargo gelmeden önceki tahmin (brüt TL) — fazla desi karşılaştırması için. */
  estimatedCargoCost: number;
}

/** İade edilen siparişin pazaryeri kayıtları (brüt TL) — verilen her biri tahminin yerine geçer. */
export interface ReturnLossActual {
  outboundCargo?: number | null;
  returnCargo?: number | null;
  serviceFee?: number | null;
}

export interface ReturnLoss {
  /** Kâra etkisi: bu kadar ZARAR (pozitif TL, indirilecek KDV düşülmüş). */
  loss: number;
  /** Gidiş kargosu (brüt TL). */
  outboundCargo: number;
  /** Dönüş kargosu (brüt TL). */
  returnCargo: number;
  /** Geri verilmeyen sabit hizmet bedeli (brüt TL). */
  serviceFee: number;
  /** Kesilen gecikme bedeli (TL, KDV'siz) — iade edilse de geri verilmez. */
  penalty: number;
  /** Bu kalemlerin içindeki indirilecek KDV. */
  inputVatCredit: number;
  outboundActual: boolean;
  returnActual: boolean;
  serviceFeeActual: boolean;
  /** Tarifeden hesaplandıysa nasıl (tahminde); yoksa null. */
  outboundDetail: KargoTahmini | null;
  returnDetail: KargoTahmini | null;
  /** Gidiş yönünde ne gerçek kayıt ne fiyat kuralı var. */
  cargoRuleMissing: boolean;
  /** Dönüş kargosu bilinmiyor. Kesilmediği doğrulanmış sıfır tutar bu uyarıyı vermez. */
  returnCargoMissing: boolean;
}

/**
 * İADE EDİLEN SİPARİŞİN ZARARI — kargoya verilmiş, sonra geri gelmiş sipariş.
 *
 * Ölçüldü (22 Kas 2026): pazaryeri satış tutarını ve komisyonu geri veriyor (iade kaydı), ama
 * GİDİŞ ve DÖNÜŞ kargosunu ve sabit hizmet bedelini kesiyor. Trendyol panelinde iade edilen bir
 * sipariş: Kargo −98,34 + İade Kargo −98,34 + Platform Hizmet Bedeli −13,19 = net −209,87.
 * Hepsiburada'da da komisyon/tahsilat/stopaj iade, iki kargo kaydı kalıyor.
 *
 * Ürün geri geldiği için ürün maliyeti zarar sayılmaz. Kargo pazaryeri tarifesinden (iade bacağı
 * Trendyol'da desi listesinden, Hepsiburada'da gidişle aynı); tarife yoksa kargo kuralından.
 * Fatura kalemleri KDV'lidir → zarar indirilecek KDV düşülmüş tutardır (kâr hesabıyla aynı ölçü).
 */
export function computeReturnLoss(input: OrderProfitInput, actual?: ReturnLossActual | null): ReturnLoss {
  const { platform, orderTotal } = input;
  const kuralTarihi = input.orderedAt ?? new Date();
  const settings = donemliAyarlar(input.settings, input.orderedAt ?? null);
  const vatRate = vatRateOf(settings);
  const vatFactor = vatRate > 0 ? vatRate / (100 + vatRate) : 0;
  const tutar = Number.isFinite(orderTotal) ? orderTotal : 0;

  // Paketin desisi: ürün desisi biliniyorsa o, bilinmiyorsa adet başına 1.
  let toplamDesi = 0;
  const kategoriler = new Set<string>();
  for (const line of input.lines) {
    const adet = Number.isFinite(line.quantity) && line.quantity > 0 ? line.quantity : 0;
    if (adet <= 0) continue;
    const d = line.product?.desi;
    toplamDesi += (d != null && d >= 0 ? d : 1) * adet;
    if (line.product?.categoryName) kategoriler.add(line.product.categoryName);
  }
  const elleDesi =
    typeof input.kargoDesi === "number" && Number.isFinite(input.kargoDesi) && input.kargoDesi > 0 ? input.kargoDesi : null;
  const desi = fiyatDesisi(elleDesi ?? toplamDesi);
  const kategoriListesi = kategoriler.size > 0 ? [...kategoriler] : [""];

  const gidisDetay = kargoTahmini(platform, tutar, desi, kuralTarihi, input.kargo);
  let gidisTahmini = 0;
  let kuralBulundu = gidisDetay != null;
  if (gidisDetay) {
    gidisTahmini = resolveVatableCost(gidisDetay.fiyat, false, vatRate).gross;
  } else {
    const kurallar = filterRulesByPlatform(input.cargoRules, platform);
    for (const kategori of kategoriListesi) {
      const kural = findCargoRule(kurallar, tutar, kategori, desi, kuralTarihi);
      if (!kural) continue;
      kuralBulundu = true;
      gidisTahmini = Math.max(gidisTahmini, resolveVatableCost(kural.cargoCost, kural.vatIncluded !== false, vatRate).gross);
    }
  }
  const donusDetay = iadeKargoTahmini(platform, tutar, desi, kuralTarihi, input.kargo);
  const donusTahmini = donusDetay ? resolveVatableCost(donusDetay.fiyat, false, vatRate).gross : gidisTahmini;

  const { perOrder } = splitExpenseRulesByScope(
    giderKurallariTarihli(
      filterRulesByPlatform(input.expenseRules, platform),
      kesintiTarihi(kuralTarihi, input.kargo?.kargolanma)
    )
  );
  const hizmetTahmini =
    typeof input.orderFee === "number" && Number.isFinite(input.orderFee)
      ? Math.max(0, input.orderFee)
      : Math.max(0, ...kategoriListesi.map((k) => calculateExpenses(perOrder, tutar, k).fixed));

  const gercek = (v: number | null | undefined): number | null =>
    typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  const gidisGercek = gercek(actual?.outboundCargo);
  const donusGercek = gercek(actual?.returnCargo);
  const hizmetGercek = gercek(actual?.serviceFee);
  const outboundCargo = gidisGercek ?? gidisTahmini;
  const returnCargo = donusGercek ?? donusTahmini;
  const serviceFee = hizmetGercek ?? hizmetTahmini;
  const brut = outboundCargo + returnCargo + serviceFee;
  const penalty = cezaTutari(input.penalty);
  return {
    loss: brut * (1 - vatFactor) + penalty,
    outboundCargo,
    returnCargo,
    serviceFee,
    penalty,
    inputVatCredit: brut * vatFactor,
    outboundActual: gidisGercek != null,
    returnActual: donusGercek != null,
    serviceFeeActual: hizmetGercek != null,
    outboundDetail: gidisGercek != null ? null : gidisDetay,
    returnDetail: donusGercek != null ? null : donusDetay,
    // Gerçek gidiş kaydı varsa kural gerekmez; yoksa ve hiçbir kural/tarife uymadıysa eksik.
    cargoRuleMissing: gidisGercek == null && !kuralBulundu,
    returnCargoMissing: donusGercek == null && !donusDetay && !kuralBulundu,
  };
}

/**
 * KDV İADESİ NEREDEN GELİYOR — dökümde "KDV iadesi" satırının altına yazılır (Berke, 10 Ara 2026:
 * "nasıl hesaplanıyorsa her şeyi görmemiz lazım"). Her fatura kaleminin içindeki KDV: komisyon,
 * kargo, hizmet/tahsilat/uluslararası bedeller ve gider kuralları; kalan pay ürün (KDV'li malzeme)
 * ve paketlemenin içindeki KDV'dir. Reklamın KDV'si yoktur (yurt dışı fatura). Toplam = inputVatCredit.
 */
export function kdvIadesiKalemleri(r: {
  inputVatCredit: number;
  inputVatRate?: number;
  estimatedCommission: number;
  actualCommission?: number | null;
  cargoInputVat?: number;
  actualReturnCargo?: number | null;
  fixedExpense: number;
  paymentFee: number;
  internationalFee: number;
  variableExpense?: number;
}): { anahtar: "komisyon" | "kargo" | "bedeller" | "gider" | "urun"; tutar: number }[] {
  const oran = typeof r.inputVatRate === "number" && r.inputVatRate > 0 ? r.inputVatRate : 0;
  if (!(r.inputVatCredit > 0) || oran <= 0) return [];
  const pay = oran / (100 + oran);
  const komisyon = (r.actualCommission ?? r.estimatedCommission) * pay;
  const kargo = (r.cargoInputVat ?? 0) + (r.actualReturnCargo ?? 0) * pay;
  const bedeller = (r.fixedExpense + r.paymentFee + r.internationalFee) * pay;
  const gider = (r.variableExpense ?? 0) * pay;
  const urun = r.inputVatCredit - komisyon - kargo - bedeller - gider;
  return (
    [
      { anahtar: "komisyon" as const, tutar: komisyon },
      { anahtar: "kargo" as const, tutar: kargo },
      { anahtar: "bedeller" as const, tutar: bedeller },
      { anahtar: "gider" as const, tutar: gider },
      { anahtar: "urun" as const, tutar: urun },
    ]
      .map((k) => ({ ...k, tutar: Math.round(k.tutar * 100) / 100 }))
      .filter((k) => k.tutar >= 0.01)
  );
}

/** Komisyon dışındaki uygulanmış gerçek kesintilerin toplamı (TL); hiçbiri yoksa null. */
export function gercekKesintiToplami(r: {
  actualOrderFee: number | null;
  actualPaymentFee: number | null;
  actualCargo: number | null;
  actualReturnCargo?: number | null;
}): number | null {
  if (r.actualOrderFee == null && r.actualPaymentFee == null && r.actualCargo == null && r.actualReturnCargo == null) return null;
  return Math.round(((r.actualOrderFee ?? 0) + (r.actualPaymentFee ?? 0) + (r.actualCargo ?? 0) + (r.actualReturnCargo ?? 0)) * 100) / 100;
}

/**
 * SİPARİŞ KÂRI (TAM) — masaüstü ve mobilin ORTAK giriş noktası.
 *
 * computeOrderProfit yalnız kural-tabanlı kârı verir. Gerçek hayatta Trendyol teslimden sonra
 * GERÇEK komisyonu bildirir (PlatformOrderFinancial) ve kâr ona göre düzeltilmelidir. Bu düzeltme
 * masaüstünde /api/orders içinde yapılıyordu; mobil aynı adımı hiç yapmadığından iki cihaz aynı
 * sipariş için FARKLI kâr gösteriyordu. Artık iki taraf da bu fonksiyonu çağırır.
 *
 * ⚠️ forceProfitPartial ve statusKind çekirdeğin göremediği platform bilgileridir; computeOrderProfit
 * içine gömülemezler (kısmi/iptal siparişe yanlış komisyon uygulanır). Bu yüzden ayrı seçenekler.
 */
export function resolveOrderProfit(
  input: OrderProfitInput,
  options: ResolveOrderProfitOptions = {}
): ResolvedOrderProfit {
  const financial = options.financial ?? null;
  let base = computeOrderProfit(input);
  // Komisyonu bilinmeyen satır var ama pazaryerinin GERÇEK komisyon kaydı geldiyse: kayıt siparişin
  // tamamının komisyonudur → satırlar 0 komisyonla katılıp gerçek tutarla düzeltilir (eski davranış).
  // Kayıt uygulanamıyorsa (ciro tutmuyor, maliyet eksik, iptal) satırlar bilinmiyor olarak kalır.
  if (base.commissionUnknownLines > 0 && financial != null && options.statusKind !== "cancelled") {
    const tam = computeOrderProfit({ ...input, bilinmeyenKomisyonSifir: true });
    const deneme = applyActualCommissionToProfit({
      profit: tam.profit,
      profitPartial: tam.partial || Boolean(options.forceProfitPartial),
      orderRevenue: input.orderTotal,
      estimatedCommission: tam.estimatedCommission,
      actualCommission: financial.actualCommission,
      settlementRevenue: financial.settlementRevenue,
      vatRate: vatRateOf(donemliAyarlar(input.settings, input.orderedAt ?? null)),
    });
    if (deneme.applied) base = tam;
  }
  const profitPartial = base.partial || Boolean(options.forceProfitPartial);

  // Settlement yok veya sipariş iptal → kural-tabanlı kâr aynen kalır.
  if (financial == null || options.statusKind === "cancelled") {
    return {
      ...base,
      profitPartial,
      profitSource: "calculated",
      actualCommission: null,
      actualOrderFee: null,
      actualPaymentFee: null,
      actualCargo: null,
      actualReturnCargo: null,
      estimatedCargoCost: base.cargoCost,
    };
  }

  const vatRate = vatRateOf(donemliAyarlar(input.settings, input.orderedAt ?? null));
  const applied = applyActualCommissionToProfit({
    profit: base.profit,
    profitPartial,
    orderRevenue: input.orderTotal,
    estimatedCommission: base.estimatedCommission,
    actualCommission: financial.actualCommission,
    settlementRevenue: financial.settlementRevenue,
    vatRate,
  });

  // Kâr gerçek komisyonla düzeltildiyse, o komisyonun içindeki indirilecek KDV de gerçek
  // tutara göre değişir — kârın düzeltmesiyle AYNI pay, aynı yönde taşınır.
  const vatFactor = vatRate > 0 ? vatRate / (100 + vatRate) : 0;
  let inputVatCredit = applied.applied
    ? base.inputVatCredit +
      (financial.actualCommission - base.estimatedCommission) * vatFactor
    : base.inputVatCredit;

  // KOMİSYON DIŞINDAKİ GERÇEK KESİNTİLER — tahmini gider geri alınır, gerçek tutar düşülür.
  // Faturaları KDV'lidir: içlerindeki KDV indirilir (tahminle aynı formül), fark kâra yansır.
  let profit = applied.profit;
  let fixedExpense = base.fixedExpense;
  let paymentFee = base.paymentFee;
  let cargoCost = base.cargoCost;
  let cargoInputVat = base.cargoInputVat;
  let cargoRuleMissing = base.cargoRuleMissing;
  let actualOrderFee: number | null = null;
  let actualPaymentFee: number | null = null;
  let actualCargo: number | null = null;
  let actualReturnCargo: number | null = null;
  if (applied.applied && profit != null) {
    const yerineKoy = (gercek: number | null | undefined, tahminiBrut: number, tahminiKdv: number) => {
      if (typeof gercek !== "number" || !Number.isFinite(gercek) || gercek < 0) return null;
      const gercekKdv = gercek * vatFactor;
      profit = (profit as number) + (tahminiBrut - tahminiKdv) - (gercek - gercekKdv);
      inputVatCredit += gercekKdv - tahminiKdv;
      return gercek;
    };
    actualOrderFee = yerineKoy(financial.actualOrderFee, base.fixedExpense, base.fixedExpense * vatFactor);
    if (actualOrderFee != null) fixedExpense = actualOrderFee;
    actualPaymentFee = yerineKoy(financial.actualPaymentFee, base.paymentFee, base.paymentFee * vatFactor);
    if (actualPaymentFee != null) paymentFee = actualPaymentFee;
    // Satış cirosu doğrulanmış bir kısmi iadede yalnız faturalanan dönüşü düş.
    // Gidiş kargosunun gerçek/tahmini farkına ve tam iade zararına karıştırma.
    if (input.platform === "trendyol" && base.iadeKutusu) {
      actualReturnCargo = yerineKoy(financial.actualReturnCargo, 0, 0);
    }
    actualCargo = yerineKoy(financial.actualCargo, base.cargoCost, base.cargoInputVat);
    if (actualCargo != null) {
      cargoCost = actualCargo;
      cargoInputVat = actualCargo * vatFactor;
      // Gerçek kargo biliniyor → "kargo kuralı yok, 0 sayıldı" uyarısı artık geçersiz.
      cargoRuleMissing = false;
    }
  }

  return {
    ...base,
    profit,
    inputVatCredit,
    fixedExpense,
    paymentFee,
    cargoCost,
    cargoInputVat,
    cargoRuleMissing,
    profitPartial,
    profitSource: applied.applied ? "platform" : "calculated",
    actualCommission: applied.applied ? financial.actualCommission : null,
    actualOrderFee,
    actualPaymentFee,
    actualCargo,
    actualReturnCargo,
    estimatedCargoCost: base.cargoCost,
  };
}
