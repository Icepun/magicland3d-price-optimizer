/**
 * Yazma sonrası önbellek düşürme — TEK kaynak.
 *
 * Sunucu tarafında iki ayrı önbellek katmanı var:
 *   1) route-cache (swr)  → products / dashboard / models / settings / finance-monthly
 *   2) orders-cache       → /api/orders gövdesi (3 pazaryeri canlı çekim + kâr, PAHALI)
 *
 * SORUN (denetimde bulundu): senkron rotaları ikisini de düşürmüyordu → "Yenile" bitiyor,
 * pazaryerinden yeni fiyatlar DB'ye yazılıyor, ama Ürünler listesi 2 dakika boyunca ESKİ
 * fiyatı göstermeye devam ediyordu. Kullanıcıya "Yenile çalışmıyor" gibi görünüyordu.
 *
 * ⚠️ Yeni bir swr() anahtarı eklersen BURAYA da ekle; yoksa o ekran sessizce bayat kalır.
 * Karşı tuzak da gerçek: aşırı-geniş bust pahalı önbelleği işlevsiz bırakır (bkz. pricing-inputs.ts
 * — kâr-etkileyen değişiklik ayrımı). Bu yüzden her yardımcı DAR ve amaca özel.
 */
import { bustCache, bustCaches, swrBayatla } from "@/lib/route-cache";
import { invalidateOrdersCache } from "@/lib/orders-cache";
import { warmRoute } from "@/lib/route-warmup";
import { bayatOnbellegiDusur, BAYAT_ONBELLEK } from "@/core/printers/bayat-onbellek";

/**
 * Ürün verisi toplu değişti (pazaryeri senkronu, içe aktarma, toplu düzenleme).
 * Fiyat/stok/ad/listing değiştiği için ürün görünümleri + sipariş eşleşmesi/kârı tazelenmeli.
 */
export function bustProductCaches(): void {
  // Tek tarama: dört ön ek ayrı ayrı verilseydi önbellek klasörü dört kez baştan gezilirdi.
  bustCaches([
    "products:",
    "dashboard:",
    "order-name-index:", // yeni/silinen ürün veya değişen ad
    "notifications-inventory:",
    "models:", // kütüphane TÜM ürünleri listeliyor: yeni/silinen/gizlenen ürün, ad, varyant grubu
    "planner-queue:", // yazıcı kuyruğu ürün/stok listesinden kuruluyor
  ]);
  invalidateOrdersCache(); // fiyat + eşleşme değişimi kâr gövdesini etkiler
}

/**
 * KÂR GİRDİSİ değişti: komisyon / kargo / gider kuralı, KDV oranı, filament ₺/g, listing fiyatı
 * veya komisyon override'ı.
 *
 * SORUN (denetimde bulundu): bu rotalar yalnız invalidateOrdersCache() çağırıyordu. Oysa ürün
 * maliyeti ve kârı bu girdilerden HESAPLANIYOR → products:/dashboard: gövdeleri de eski kuralla
 * hesaplanmış kârı taşıyor. Üstelik bu gövdeler DİSKE yazıldığı için uygulamayı kapatıp açmak
 * bile düzeltmiyordu: kullanıcı komisyonu değiştiriyor, Ürün Detayı yeni rakamı gösteriyor ama
 * liste ve Panel eskisinde kalıyordu.
 *
 * Ürün adı, barkod veya ilan kodu değiştiğinde eşleştirme dizinini de yenile.
 * Salt maliyet, komisyon ve fiyat yazımları dizini korur.
 */
export function bustProfitInputCaches({
  inventoryChanged = false, matchKeysChanged = false,
}: { inventoryChanged?: boolean; matchKeysChanged?: boolean } = {}): void {
  // Kuyruk da düşer: baskı süresi/gramaj maliyet kaydıyla değişiyor (eski süre görünmesin).
  // Kategori/desiyle beraber stok veya sipariş üzerine üretim de değişmiş olabilir.
  const prefixes = ["products:", "dashboard:", "planner-queue:"];
  if (inventoryChanged) prefixes.push("notifications-inventory:");
  if (matchKeysChanged) prefixes.push("order-name-index:");
  bustCaches(prefixes);
  invalidateOrdersCache();
  // Düşen Panel ve Ürünler gövdeleri arkada yeniden hesaplanır — kayıttan sonraki ilk ziyaret soğuk
  // hesabı (Panel ~4 sn, Ürünler ~2,6 sn) beklemesin (denetim, 23 Kas 2026).
  arkadaYenidenDoldur();
}

/** Yalnız ürün GÖRÜNÜMLERİ değişti (kâr/eşleşme etkilenmiyor) — ör. görsel, sıralama. */
export function bustProductViewCaches(): void {
  // stok değiştiyse zildeki "stok kritik" uyarısı da tazelensin — hepsi tek taramada.
  // Üretim Planı'nın yazıcı kuyruğu da stoğa göre hesaplanıyor (talep modu) — eski stokla kalmasın.
  bustCaches(["products:", "dashboard:", "notifications-inventory:", "models:", "planner-queue:"]);
}

/**
 * YALNIZ STOK değişti (Ürünler'deki +/-, telefondan gelen stok, iade).
 *
 * `bustProductViewCaches`'ten iki farkı var (19 Kas 2026 denetimi):
 *   1) Model Kütüphanesi gövdesine (`models:`) DOKUNMAZ — orada stok yok; en sık yazma olan
 *      stok değişikliği o pahalı gövdeyi boşuna yeniden hesaplatıyordu.
 *   2) Düşen Panel ve Ürünler gövdeleri birkaç saniye sonra ARKADA yeniden doldurulur.
 *      Silinen kayıt bayat servis edilemediği için sonraki ziyaret soğuk hesabı bekliyordu
 *      (ölçüm: Panel 4,0 sn, Ürünler 2,6 sn). Art arda +/- tıklamaları tek dolduruşta birleşir.
 */
export function bustStockCaches(): void {
  bustCaches(["products:", "dashboard:", "notifications-inventory:", "planner-queue:"]);
  arkadaYenidenDoldur();
}

const YENIDEN_DOLDURULACAK = ["/api/dashboard", "/api/products?filter=active"] as const;
const DOLDURMA_GECIKMESI_MS = 3_000;
type Doldurma = { timer?: ReturnType<typeof setTimeout>; running?: boolean; pending?: boolean };
const doldurma = ((globalThis as unknown as { __mlhub_stok_doldur?: Doldurma })
  .__mlhub_stok_doldur ??= {} as Doldurma);

/** Yavaş bir tur sürerken yeni stok yazımları yalnız bir takip turu gerektirir. */
async function doldur(port: string): Promise<void> {
  if (doldurma.running) {
    doldurma.pending = true;
    return;
  }
  doldurma.running = true;
  try {
    for (const yol of YENIDEN_DOLDURULACAK) {
      try {
        if (await warmRoute(port, yol, 60_000) === null) break;
      } catch {
        /* doldurma yalnız hızlandırmadır; düşerse ilk ziyaret kendisi hesaplar */
      }
    }
  } finally {
    doldurma.running = false;
    if (doldurma.pending && !doldurma.timer) {
      doldurma.pending = false;
      void doldur(port);
    }
  }
}

function arkadaYenidenDoldur(): void {
  const port = process.env.MLHUB_PORT;
  if (!port || process.env.MLHUB_DISABLE_BACKGROUND_TASKS === "1") return;
  if (doldurma.timer) clearTimeout(doldurma.timer);
  doldurma.pending = false;
  doldurma.timer = setTimeout(() => {
    doldurma.timer = undefined;
    void doldur(port);
  }, DOLDURMA_GECIKMESI_MS);
  doldurma.timer.unref?.();
}

/**
 * Stok / filament UYARI taraması değişti (bildirim zilinin beslediği tarama).
 *
 * Bu tarama 90 saniyelik kısa ömürlü bir önbellekten geliyor — zil 20 saniyede bir yokladığı
 * için her yoklamada üç tabloyu taramak gereksizdi. Ama kullanıcı stoğu ELLE değiştirdiğinde
 * uyarının 90 saniye eski kalması yanlış: düzelttiği bir uyarıyı hâlâ görür.
 */
export function bustInventoryAlertCaches(): void {
  // Kuyruktaki filament yeterlilik hesabı da aynı makaraları okuyor.
  bustCaches(["notifications-inventory:", "planner-queue:"]);
}

/** Finans geçmişi değişti (gerçek gider, manuel sipariş, komisyon senkronu). */
export function bustFinanceCaches(satisDegisti = false): void {
  bustCache("finance-monthly:");
  if (satisDegisti) bustCaches(["satis-hizi:", "planner-queue:"]);
}

/**
 * Trendyol'un GERÇEK (fatura edilmiş) komisyonları indi.
 *
 * Tahmini komisyon yerine gerçeği geçtiği için hem sipariş kârı hem aylık finans gövdesi
 * eskir. Ürün görünümleri BİLEREK dışarıda: komisyon oranı kuralı değişmedi, yalnız geçmiş
 * siparişlerin gerçek kesintisi doldu — `products:`/`dashboard:` gövdelerini de düşürmek
 * pahalı hesabı boşuna baştan koşturur.
 */
export function bustActualCommissionCaches(): void {
  invalidateOrdersCache();
  bustFinanceCaches();
}

/**
 * Sipariş senkronunun ARKA PLAN finans yazımı bitince önbelleği düşür.
 *
 * SORUN (ölçüldü): sipariş özetleri (`OrderFinanceSnapshot`) yanıt yolundan çıkarılıp arka
 * plana alındı, ama yazım bitince kimse finans önbelleğini düşürmüyordu. Yeni sipariş
 * listede görünüyor, "Ciro (bu ay)" ve "Net kâr (bu ay)" kartları ESKİ rakamda kalıyordu;
 * sayfadan çıkıp geri gelince düzeliyordu. Düşürme yalnız gider/manuel sipariş/yeniden hesap
 * yollarından çağrılıyordu — sipariş senkronundan HİÇ.
 *
 * ⚠️ KOŞULSUZ DÜŞÜRMEK YANLIŞ OLURDU: Siparişler ekranı 60 saniyede bir arka planda tazeleniyor
 * ve turların çoğunda HİÇBİR ŞEY değişmiyor (yazım tarafı satırları diff'liyor). Her turda
 * düşürmek aylık finans gövdesini sürekli baştan hesaplatır — uzak-HTTP tek mutex'inde bu,
 * önbelleğin varlık sebebini yok eder. Bu yüzden yalnız GERÇEKTEN satır yazıldıysa düşürülür.
 *
 * Beklemez, hata fırlatmaz: çağıran `void` ile ateşleyip yoluna devam eder.
 */
export async function bustFinanceCachesAfterOrderSnapshots(
  options: { pollMs?: number; timeoutMs?: number } = {}
): Promise<boolean> {
  const pollMs = options.pollMs ?? 200;
  const timeoutMs = options.timeoutMs ?? 120_000;
  try {
    // Dinamik import: bu modül ~20 rotadan çekiliyor, finans yazım modülünü (prisma + kâr
    // çekirdeği) hepsinin paketine sokmanın anlamı yok.
    //
    // ⚠️ Çağıran, yazımı ZATEN başlatmış olmalı (aynı modülü statik import eden rota). O
    // durumda bu import modül önbelleğinden mikro-görevde döner; yazım turu ise setTimeout(0)
    // ile makro-görevde başlar → başlangıç sayacı hep yazımdan ÖNCE okunur.
    const mod = await import("@/lib/order-finance-snapshots");

    // ⚠️ NEDEN SADECE "bitince son duruma bak" DEĞİL: yazım kuyruğunda birden çok tur olabilir
    // ve her turun sonucu bir öncekini EZER. "A turu 10 satır yazdı, B turu 0 yazdı" durumunda
    // sona bakmak 0 görür ve düşürmeyi KAÇIRIRDI.
    //
    // ⚠️ ÖRNEKLEME DE YETMEZ: bekleme boyunca her 200 ms'de bir son duruma bakan bir tur, aynı
    // aralıkta biten iki turdan yalnız SONUNCUSUNU görür (paketlenmiş uygulamada sorgular
    // gömülü replikadan gelir, alt-milisaniye sürer). Aradaki turun yazdığı satırlar hiç fark
    // edilmez ve "Ciro (bu ay)" kartı yine 60 saniye eski kalırdı. Bu yüzden SÜREÇ ÖMRÜ BOYUNCA
    // ARTAN sayaçlar okunur: başlangıç ile bitiş farkı hiçbir turu kaçırmaz.
    const baslangic = mod.orderFinanceSnapshotWriteTotals();

    const sonAn = Date.now() + timeoutMs;
    while (mod.orderFinanceSnapshotWriteInFlight() && Date.now() < sonAn) {
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }

    const bitis = mod.orderFinanceSnapshotWriteTotals();
    const yazildi =
      bitis.orders > baslangic.orders || bitis.items > baslangic.items;

    if (!yazildi) return false;
    bustFinanceCaches(bitis.items > baslangic.items);
    return true;
  } catch {
    // Önbellek tazeliği bir kolaylık; başarısızlığı sipariş akışını ASLA bozmamalı.
    return false;
  }
}

/**
 * Model dosyaları değişti (yükleme / silme / ad / dosya bilgisi).
 *
 * ⚠️ Her yazan uç çağırmalı. Eskiden yalnız kopya temizliği çağırıyordu: kütüphanede bir parçayı
 * silip yeniden adlandırınca liste 2 dakika boyunca ESKİ hâlini gösteriyordu.
 */
/**
 * Yalnız GÖSTERİM bilgisi değişti (dosyadan okunan gramaj / süre / önizleme): liste silinmez,
 * bayat sayılır — sonraki açılış eldeki listeyi hemen gösterir, arkada tazeler.
 */
export function modelListesiniBayatla(): void {
  swrBayatla("models:");
}

export function bustModelCaches(): void {
  bustCache("models:");
  // Dosya yüklendi/silindi ya da yazıcı değişti → kuyruğun "dosya yok" / yazıcı ataması tazelensin.
  bustCache("planner-queue:");
  // Yazıcı kartının "basılan dosya → kütüphanedeki model" haritası (status-cache). Eskiden
  // geçersiz kılınmıyor, 30 sn'de bir tablonun tamamı yeniden okunuyordu; artık yalnız burada
  // düşüyor. Ağır modülü içe aktarmamak için adla düşürülür.
  bayatOnbellegiDusur(BAYAT_ONBELLEK.modelDosyalari);
}
