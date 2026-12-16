import type { QueryClient } from "@tanstack/react-query";

import {
  isCancelledOrder,
  isIncompleteOrder,
  isUnknownStatusOrder,
  type OrdersResult,
} from "@/lib/api/orders";
import { syncOrderFinanceSnapshots, type ReklamZorlama } from "@/lib/db/finance";
// Yalnız TİP: çalışma anında kural modülünü (ağır, Turso'ya bağlı) bu dosyaya çekmez.
import type { ReklamIsareti } from "@/lib/db/rules";
import { computeOrderProfit, getProductMap, type OrderProfit } from "@/lib/order-profit";
import type { Rules } from "@/lib/profit";
import type { ProductDetail } from "@/lib/db/product-detail";
import { isPersistableOrderId } from "@core/trendyol-order-id";
import { orderPrepKind } from "./prep";

/**
 * AYLIK FİNANS GEÇMİŞİNİN YAZILMASI — artık Raporlar EKRANINA bağlı değil.
 *
 * ⚠️ NEDEN TAŞINDI: geçmişi yazan TEK tetikleyici Raporlar ekranının açılmasıydı. Kullanıcı
 * Raporlar'a nadiren (masa başında) bakıyor ve o sekme sekme çubuğundan çıkarılacak; ekran
 * açılmayınca geçmiş HİÇ yazılmaz, Raporlar'daki aylık rakamlar sessizce eksik kalırdı.
 *
 * TASARIM: bu senkron KENDİ BAŞINA AĞ İSTEĞİ AÇMAZ. React Query önbelleğinde zaten duran veriyi
 * okur (Panel açıldığında hepsi yükleniyor); veri yoksa hiçbir şey yapmadan döner. Yani açılışı
 * yavaşlatmaz, yalnız eldeki veriyi kalıcı hale getirir.
 */

export type FinanceSnapshotInput = Parameters<typeof syncOrderFinanceSnapshots>[0];

/**
 * Siparişlerden kalıcı finans satırlarını üret (saf dönüşüm).
 * Manuel siparişler HARİÇ: onların kaydı kendi tablosunda tutuluyor.
 */
export function buildFinanceSnapshots(
  orders: OrdersResult["orders"],
  products: ProductDetail[],
  rules: Rules,
  settings: Record<string, string>
): FinanceSnapshotInput {
  const pm = getProductMap(products);
  const out: FinanceSnapshotInput = [];
  for (const o of orders) {
    if (o.date == null || o.platform === "manual") continue;
    // Trendyol'un henüz paket id'si vermediği sipariş geçici kimlik taşır; yazılırsa gerçek id
    // gelince ikinci satır açılır ve Raporlar siparişi İKİ KEZ sayar (masaüstüyle aynı kural).
    if (!isPersistableOrderId(o.platform, o.id)) continue;
    // Durumu tanınmayan sipariş HİÇ yazılmaz: satış mı iade mi bilmiyoruz. Eskiden "aktif" satış
    // olarak yazılıyordu; masaüstü bu siparişi yazmıyor, varsa önceki kaydına dokunmuyor.
    if (isUnknownStatusOrder(o)) continue;
    // İade bilgisi okunamayan turdaki Trendyol siparişi yazılmaz: iade edilmiş paket "teslim"
    // diye geçmişe girip Raporlar'da ciro salınıyordu (masaüstüyle aynı kural).
    if (o.platform === "trendyol" && o.iadeBilinmiyor) continue;
    // Tutarı alınamamış sipariş YAZILMAZ: ₺0 ciroyla yazılırsa masaüstünün (ya da önceki turun)
    // doğru kaydını ezer — yazma ciroyu koşulsuz günceller. Doğru kayıt olduğu gibi kalır,
    // bilgi gelince normal akışta güncellenir. İSTİSNA iptal/iade: "satıldı"da kalmasın diye
    // iptal bilgisi yine yazılır; raporlar iptali tutarına bakmadan eler (masaüstüyle aynı kural).
    const iptal = isCancelledOrder(o);
    if (isIncompleteOrder(o) && !iptal) continue;
    const op: OrderProfit = computeOrderProfit(o, pm, rules, settings);
    out.push({
      platform: o.platform,
      externalOrderId: o.id,
      orderNumber: o.orderNumber,
      orderedAt: o.date,
      revenue: op.revenue,
      profit: op.profit,
      profitPartial: op.partial,
      // Masaüstünün açık/kargoda/teslim bilgisini genel bir "active" değeriyle ezme.
      statusKind: iptal ? "cancelled" : orderPrepKind(o),
      currency: o.currency ?? "TRY",
      // Gerçek komisyon bilgisi de yazılır — masaüstünün "platform kaynaklı" kârı korunur.
      profitSource: op.profitSource,
      estimatedCommission: op.estimatedCommission,
      actualCommission: op.actualCommission,
      cargoContext: op.cargoContext,
      cargo: op.dokum?.kargo,
      actualFees: op.actualFees,
      inputVatCredit: op.dokum?.kdvIadesi,
      outputVat: op.dokum?.satisKdv,
      // İade geçmişini eksik verili turda silme.
      returnLoss: op.dokum?.iade ?? undefined,
      // KALEMLER: ürün bazlı satış geçmişi (`OrderItemSnapshot`). Telefonla çalışılan günlerde
      // masaüstü kapalıysa bu satırlar hiç yazılmıyordu; pazaryeri penceresi kayınca o gün bir
      // daha geri gelmiyor ve "satış hızı" ile ürün kırılımı eksik kalıyordu.
      items: o.items.map((it) => ({
        productId: it.productId ?? null,
        productName: it.name,
        quantity: it.quantity,
        unitPrice: it.unitPrice,
        // Siparişte kesilen oran — "yeniden hesapla" pencere kapandıktan sonra da onu kullansın.
        commissionRate: it.commissionRate ?? null,
        vatRate: it.saleVatRate ?? null,
        dispatchDays: it.dispatchDays ?? null,
      })),
    });
  }
  return out;
}

/** İki senkron arası en kısa süre — aynı veriyi dakikada bir yeniden yazmanın anlamı yok. */
const MIN_ARALIK_MS = 10 * 60_000;
const sonYazim = new WeakMap<QueryClient, { zaman: number; imza: string; siparisZamani: number }>();
const suren = new WeakMap<QueryClient, Promise<void>>();
const girdiler = ["orders", "match-products", "rules", "settings"];

/** Uzayan açılışta veya bağlantı dönüşünde son başarılı okumanın ardından bir kez dene. */
export function finansOkumalariniIzle(qc: QueryClient): () => void {
  let bekleyen: ReturnType<typeof setTimeout> | undefined;
  const birak = qc.getQueryCache().subscribe(olay => {
    if (olay.type !== "updated" || olay.action.type !== "success" || olay.action.manual ||
        !girdiler.includes(String(olay.query.queryKey[0]))) return;
    clearTimeout(bekleyen);
    bekleyen = setTimeout(() => void syncFinanceFromCache(qc), 1_500);
  });
  return () => {
    clearTimeout(bekleyen);
    birak();
  };
}

/**
 * Önbellekteki veriyle finans geçmişini yaz. Eksik girdileri kendisi indirmez.
 * `zorla` yalnız Raporlar ekranı için: kullanıcı oradayken beklemesin.
 * `zorlaKarYaz` reklam bütçesi değiştiğinde: donmuş kârlar yeni reklam payıyla yeniden yazılır,
 * yoksa Raporlar eski (reklamsız, yüksek) kârı göstermeye devam eder. YALNIZ bütçe aralığındaki
 * siparişler (başlangıçtan sonrası, platformu tutan) — eskiden önbellekteki TÜM siparişler bugünkü
 * maliyetle yeniden donuyordu (denetim, 23 Kas 2026).
 */
export async function syncFinanceFromCache(
  qc: QueryClient,
  { zorla = false, zorlaKarYaz = false }: { zorla?: boolean; zorlaKarYaz?: ReklamZorlama | false } = {}
): Promise<void> {
  // Eşzamanlı tetiklemede önceki yazımı bekle, sonra güncel önbelleği yeniden kontrol et.
  while (suren.has(qc)) await suren.get(qc)?.catch(() => {});
  const simdi = Date.now();
  for (const kok of girdiler) {
    const durum = qc.getQueryState([kok]);
    // Diskten alınan veri gösterilebilir. Başarılı bir tazelemeden önce geçmişe yazılamaz.
    if (!durum || durum.isInvalidated || durum.status !== "success" || durum.fetchStatus !== "idle") return;
  }
  const siparisZamani = qc.getQueryState(["orders"])!.dataUpdatedAt;
  // Ekran uzun süre açık kaldığında zamanlayıcı eski bir satışı yeni iadenin üzerine yazmasın.
  if (simdi - siparisZamani > MIN_ARALIK_MS || siparisZamani > simdi + 60_000) return;
  const son = sonYazim.get(qc);
  const sonCalisma = son?.siparisZamani === siparisZamani ? son.zaman : -Infinity;
  const sonImza = son?.imza;
  if (!zorla && !zorlaKarYaz && simdi - sonCalisma < MIN_ARALIK_MS) return;

  const orders = qc.getQueryData<OrdersResult>(["orders"]);
  const products = qc.getQueryData<ProductDetail[]>(["match-products"]);
  const rules = qc.getQueryData<Rules>(["rules"]);
  const settings = qc.getQueryData<Record<string, string>>(["settings"]);
  if (!orders || !products || !rules || !settings) return; // veri yok → ağ açma, bekle
  // Reklam bütçesi OKUNAMADI → oran 0 değil, bilinmiyor. Bu turda yazılan kârlar reklamsız donardı;
  // yazmadan çıkılır, kurallar bir sonraki tazelemede yeniden okunur (masaüstüyle aynı kural).
  // İşareti `getRules` koyar (db/rules.ts → kurallarReklamBilinmiyor ile aynı alan).
  if ((rules as Rules & ReklamIsareti).reklamBilinmiyor === true) return;

  const snapshots = buildFinanceSnapshots(orders.orders, products, rules, settings);
  if (snapshots.length === 0) return;

  // İade zararı ve kutu bilgisi, satış kârı toplamı aynı kalırken değişebilir.
  const imza = JSON.stringify(snapshots.map(s => [
    s.platform, s.externalOrderId, s.statusKind, s.revenue, s.profit, s.profitPartial,
    s.profitSource, s.actualCommission, s.actualFees, s.cargoContext, s.returnLoss, s.items?.length,
  ]));
  if (!zorla && !zorlaKarYaz && imza === sonImza) {
    sonYazim.set(qc, { zaman: simdi, imza, siparisZamani });
    return;
  }

  const istek = syncOrderFinanceSnapshots(snapshots, { zorlaKarYaz });
  suren.set(qc, istek);
  try {
    await istek;
    sonYazim.set(qc, { zaman: Date.now(), imza, siparisZamani });
    void qc.invalidateQueries({ queryKey: ["monthly-finance"] });
  } catch (hata) {
    // Raporlar ekranının uyarısı çalışsın. Arka plan turunda imza ilerlemez.
    if (zorla) throw hata;
  } finally {
    suren.delete(qc);
  }
}
