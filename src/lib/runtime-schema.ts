import { prisma } from "@/lib/prisma";
import { STOK_ZAMANI } from "@/core/stock-sync";
import { FIYAT_ZAMANI } from "@/core/price-history";
import { AKTIF_KOMUT } from "@/core/printers/command-queue";
import {
  canonicalDateSql,
  dbDateStorage,
  repairDateColumnSql,
  toDbDate,
  type DbDateStorage,
} from "@/lib/sqlite-date";
import fs from "node:fs";
import path from "node:path";
import { migrateTexTariff2026Agustos, fixTexSinirBoslugu } from "@/lib/runtime-schema-tex";

let schemaReady: Promise<void> | null = null;

/**
 * Şema sürümü. Şema değiştiğinde ARTIR → tüm CREATE/ALTER bir kez daha çalışıp
 * damgayı günceller; aksi halde fast-path ile atlanır.
 */
// v19: Product.alias + Listing.barcode (0.19.15/0.19.16). v20: Product.madeToOrder (0.19.21).
// v21: Notification tablosu (0.19.30) — olay-anı bildirimleri (stoğu biten/sipariş-üzerine ürüne sipariş).
// v22: Product.imageManual (0.19.31) — elle seçilen/yüklenen görseli sync (Yenile) ezmesin.
// v25: ProductModelFile.r2Key — model dosyaları Cloudflare R2'de (çok-cihaz baskı, yerel disk boşaltma).
// v26: PushToken tablosu — baskı-bitti mobil push (Expo) bildirimleri.
// v27: Ayrılmış sürüm. Eski otomatik yerel-model temizliği kaldırıldı; yerel fallback kayıtları korunur.
// v28: ProductModelFile.colorsJson/sliced/plateJson — dosya meta bir kez parse edilip saklanır
//      (SlotStep'te R2 indirme + baskıda 3× senkron unzip donması biter).
// v29: ProductModelFile.thumbnail — dilimleyici önizleme görseli (Özel Baskılar arşivinde küçük görsel).
// v30: ProductModelFile.contentMd5 — içerik kimliği; yazıcıda "zaten var" tespiti (indirme/yükleme atlama).
// v31: CargoRule.vatIncluded — KDV hariç kargo tarifelerinde çift KDV düşümünü önler.
// v32: ActualExpense + OrderFinanceSnapshot — gerçek giderler ve kalıcı aylık finans geçmişi.
// v33: ManualOrder — ürünlü/serbest manuel sipariş ve versioned hesap snapshot'ı.
// v34: PlatformOrderFinancial + snapshot komisyon kaynağı — Trendyol gerçek komisyonu.
// v35: Ayrılmış sürüm; gerçek kargo faturası entegrasyonu geri alındı.
// v36: Geri alma damgası — v35 veritabanlarını standart CargoRule hesabıyla güvenle ileri taşır.
// v37: ⚠️ ÇAKIŞAN SÜRÜM — iki dal aynı numarayı FARKLI DDL için kullandı, ikisi de bu dosyada:
//      (a) OrderItemSnapshot — sipariş kalemlerinin kalıcı geçmişi (ürün bazlı satış tarihçesi);
//      (b) FilamentSpool.colorKey + openedAt — filament sekmesi "kapalı makara envanteri"ne geçti
//      (gruplama tür ailesi + renk tonu; uyarı gram değil KAPALI MAKARA SAYISI eşiğine bakıyor).
//      colorKey/openedAt NULLABLE olmalı: telefonun INSERT'ü kolonları elle sayıyor, NOT NULL
//      eklersek telefondan makara ekleme anında kırılır.
// v38: OrderFinanceSnapshot.outputVatKurus/inputVatCreditKurus — pazaryeri siparişlerinin KDV'si
//      artık kayıtlı; aylık KDV özeti yalnız manuel siparişleri kapsamaktan çıkar.
// v39: Birleştirme damgası — v37/v38 çakışmasını temizler. Fast-path damgayı TAM EŞİTLİKLE
//      karşılaştırdığı için sahada "37" ya da "38" damgalı bir veritabanı iki dalın DDL'ini
//      birden görmemiş olabilir; 39 her iki numaradan da büyük olduğundan tam tarama bir kez
//      daha koşar. CREATE IF NOT EXISTS + ensureColumn idempotent, tekrar zararsız.
// v40: Tarih kolonu ONARIMI — aynı kolona iki farklı depolama tipi yazılmıştı (masaüstünün ham
//      SQL yolu epoch-ms TAMSAYI, telefon ve Prisma ISO METİN). SQLite'ta tamsayı her zaman
//      metinden küçük sayıldığı için `orderedAt >= …` filtreleri satırların çoğunu SESSİZCE
//      eliyor, `ORDER BY` "en eski kayıt"ı yanlış veriyordu (Raporlar 359 siparişin ~280'ini
//      göstermiyordu). Yazma yolları tek biçime çekildi; bu göç MEVCUT veriyi onarır.
//      Onarım BİLEREK her tam göçte yeniden koşar (idempotent): güncellenmemiş bir cihaz
//      araya tamsayı damga yazarsa bir sonraki sürüm bunu tekrar düzeltir.
// v41: Tarih onarımı GERÇEKTEN koşsun + kapsamı genişledi. v40 sahada hiç tamamlanmadı:
//      onarımın introspection sorgusu o sürümde geçersiz SQL üretiyordu, her açılışta düşüyordu
//      (perf.log'da beş açılış). Ayrıca v40'ın "bozuk" tanımı yalnız TAMSAYI/metin ayrımına
//      bakıyordu; METİN İÇİNDEKİ iki biçim (`2026-08-13 07:00:00` ile `…T07:00:00.000+00:00`)
//      aynı sayılıyordu. Metin sıralamasında boşluk 'T'den küçük olduğu için karışık kolonda
//      `>= '…T…'` filtresi bir grubu KOMPLE eliyor. ÖLÇÜLDÜ (canlı Turso, 13 Ağu 2026):
//      47 tarih kolonunun 8'inde toplam 2.922 satır bu durumda (Product.updatedAt,
//      Listing.createdAt/updatedAt/lastSyncedAt, UnmatchedListing×2, Notification.createdAt,
//      PushToken.createdAt). Sürüm artırılmazsa fast-path TAM EŞİTLİK aradığı için onarım
//      hiç koşmaz. Bu göç tüm makinelerde bir kez tam tarama yapar (ölçülen ~2-3,5 sn).
// v63: Model önizleme görseli AYRI TABLODA — `ProductModelFileThumb` (fileId PK, thumbnail).
//      Görsel `ProductModelFile` satırını büyütünce orta kolonlar taşma sayfasına düşüyor, sunucu
//      soğukken "Baskı Başlat" listesi 52 sn sürüp zaman aşımına uğruyordu. Var olan görseller
//      açılış bakımında taşınır (lib/model-gorseli.ts `gorselleriTasi`); eski kolon eski sürüm
//      cihazlar için kalır. Yeni tablo → eski sürümler etkilenmez (görselsiz görünürler).
// v62: Kargo denetimi — `PlatformOrderFinancial.chargedDesi` + `parcelNo` (itiraz için paket no) (pazaryerinin kestiği desi: Trendyol kargo
//      faturası kalemi, Hepsiburada tutardan), `OrderFinanceSnapshot.penaltyKurus` (Trendyol termin gecikme
//      bedeli, kârdan düşülür) ve `delayInfo` (gecikme bilgisi, JSON). NULLABLE.
// v61: Kargo tarifesi + iade zararı — `PlatformOrderFinancial.returnCargoKurus` (gerçek dönüş kargosu),
//      `OrderFinanceSnapshot.returnLossKurus` / `returnLossVatKurus` (kargolanıp geri gelen siparişin
//      zararı; ciroya girmez, kârdan düşer) ve `cargoContext` (yeniden hesapta tarifenin aynı fiyatı
//      seçebilmesi için firma / hızlı teslimat / süre). NULLABLE → telefonun eski INSERT'ü kırılmaz.
// v60: Trendyol gerçek kargo + yeniden yakalama — `OrderFinanceSnapshot.actualFeesKurus` (kârın dayandığı
//      komisyon dışı gerçek kesinti toplamı) ve `cargoKurus` (kâra giren kargo; fatura sipariş listeden
//      düştükten sonra gelirse yalnız fark işlenir). Kargo faturası komisyondan günler sonra geldiğinde
//      yakalanmış kâr bununla yenilenir. NULLABLE → telefonun eski INSERT'ü kırılmaz.
// v59: Satış öncesi Hepsiburada kârı — `Listing.dispatchDays` (kargoya verme süresi) ve
//      `Listing.vatRate` (ilanın satış KDV oranı). Arka plandaki finans turu Hepsiburada'dan doldurur;
//      Ürünler ekranı hizmet bedelini ve KDV'yi sipariş kârıyla AYNI kuralla hesaplar. NULLABLE.
// v58: Hepsiburada GERÇEK kesintileri — `PlatformOrderFinancial`'a serviceFeeKurus, paymentFeeKurus,
//      cargoKurus, stoppageKurus, platformDiscountKurus. Teslimden sonra muhasebe servisinden gelen
//      hizmet bedeli / tahsilat / kargo / stopaj / HB indirimi; kâr tahmin yerine bunlarla hesaplanır.
//      Hepsi NULLABLE (Trendyol satırlarında boş kalır) → eski sürüm cihazlar etkilenmez.
// v57: Hepsiburada kesinti doğruluğu — `OrderItemSnapshot.vatRate` (satırın satış KDV oranı, %) ve
//      `OrderItemSnapshot.dispatchDays` (kargoya verme süresi). Pazaryeri kalemde bildiriyor; satış
//      KDV'si artık ilanın kendi oranıyla ayrılıyor, hizmet bedeli de yalnız kesildiği siparişte
//      düşülüyor. "Yeniden hesapla" aynı sonucu versin diye kalemle saklanır. İkisi de NULLABLE.
// v56: Siparişte kesilen komisyon oranı — `OrderItemSnapshot.commissionRate` (KESİR). Trendyol
//      sipariş satırında, Hepsiburada sipariş kaleminde o satışa uygulanan oranı bildiriyor;
//      sipariş kârı artık ondan hesaplanıyor ve "yeniden hesapla" pazaryeri penceresi kapandıktan
//      sonra da aynı oranı kullanabilsin diye kalemle birlikte saklanıyor. NULLABLE, varsayılansız
//      → telefonun INSERT'ü kolonu saymasa da kırılmaz, eski kalemlerde değer uydurulmaz.
// v55: Telefondan kargo etiketi — `LabelPrintRequest`. Telefon isteği yazar, etiket yazıcısı bağlı
//      masaüstü koşullu güncellemeyle SAHİPLENİP basar (iki masaüstü açıkken çift baskı olmaz);
//      masaüstünden basılanlar da buraya "done" yazılır → telefon "basıldı" işaretini görür.
//      Yeni tablo → eski sürüm cihazlar etkilenmez.
// v54: Mikro ihracat — `OrderFinanceSnapshot.microExportCountry` (Trendyol `micro`, müşterinin
//      ülkesi). Satış KDV'den istisna; yeniden hesap da bunu bilsin diye saklanır. NULLABLE,
//      varsayılansız → telefonun INSERT'ü kolonu saymasa da kırılmaz, eski sürüm cihaz okumaz.
// v53: Telefondan parça iptali — `PrintCommand.param` (exclude komutunun parça adı). Eski sürüm
//      masaüstü bu kolonu okumaz; telefon kolonu yalnız `exclude` komutunda yazar.
// v52: Yazıcı doluluğu — `PrinterStatusSample` (yazıcı × 5 dakikalık dilim → durum). Relay
//      `INSERT OR IGNORE` yazar; iki masaüstü aynı dilimi yazsa da tek satır kalır. Yeni tablo →
//      eski sürüm cihazlar etkilenmez (yalnız yazmazlar).
// v51: Elle ürün bağı — `OrderLineLink` (platform + eşleşmeyen satır ADI → ürün). Ürün yenilenince
//      eski siparişler eski adla kalıyor, hiçbir anahtar tutmuyordu; bağ o adla gelen TÜM siparişleri
//      seçilen ürüne eşler (bkz. core/order-line-link). Yeni tablo → eski sürüm cihazlar etkilenmez.
// v50: Çoklu filament + siparişe özel maliyet. `ProductCost.ekFilamentlerJson` (ana filamente EK
//      filamentler, bkz. core/filament-karisimi) ve `OrderLineCost` (katalogda olmayan / maliyeti
//      girilmemiş ürünün YALNIZ o siparişteki maliyeti, bkz. core/order-line-cost).
// v49: Cihaz başına bildirim tercihi — `PushToken.cihazId/cihazAdi/kapali`. `kapali` KAPATILAN
//      türlerin virgüllü listesi (`src/core/bildirim-turleri.ts`): yeni tür eklenince varsayılanı
//      açık. cihazId telefonun kendi ürettiği kalıcı kimlik — token yenilenince tercih taşınır.
// v48: Telefon yazıcı ekranı — `PrinterSnapshot.detail` (katman, kafalar, filament, uyarılar;
//      JSON, biçimi `src/core/printer-detail.ts`) ve `PrinterCamera` (telefonun kamera isteği +
//      masaüstünün R2'ye koyduğu son karenin imzalı adresi). İkisi de NULLABLE/yeni tablo →
//      eski sürüm cihazlar etkilenmez (kolonu yazmaz, tabloya bakmaz).
// v47: Parça başına KAYNAK MODEL (`ProductModelFile.meshR2Key/meshName/meshType/meshSizeBytes`).
//      Baskı dosyaları dilimlenmiş olduğu için içlerinde geometri YOK (ölçüldü: 157/157 dosyada
//      sıfır üçgen) — modeli dilimleyicideki gibi gölgeli çizebilmek için ayrı bir STL/OBJ/proje
//      .3mf gerekiyor. Hepsi NULLABLE ve yalnız görüntüleme için; eski sürüm cihazlar etkilenmez.
// v46: `PrepDone` — paketleme "hazırlandı" işaretleri artık MASAÜSTÜ VE TELEFON ORTAK.
//      Kullanıcı kararı: masaüstünde başlayıp telefonda bitirebilmek. Eskiden işaret tarayıcının
//      oturum deposundaydı (yalnız o cihaz, yalnız o oturum). Tablo tek kolonlu ve NULLABLE
//      olmayan tek alanı varsayılanlı → eski sürüm cihazlar etkilenmez.
// ⚠️ ensureColumn/CREATE değiştirince BURAYI ARTIR — yoksa fast-path migration'ı atlar,
//     yeni kolon eklenmez ve Prisma "no such column" ile TÜM sorguları patlatır.
// v45: Reklam bütçesi (`AdBudget`) — platform başına günlük reklam harcaması, dönemli.
//      Ciroya oranlanarak ürün/sipariş maliyetine yedirilir; günlük tutarı gün içi sipariş
//      sayısına bölmek 15 kat dalgalanma ürettiği için KULLANILMAZ (ölçüldü).
// v44: TEX kargo tarifesinin kapanış anı 23:59:59.000 → .999. Eski kapanışla yeni tarifenin
//      başlangıcı arasında 999 ms'lik kuralsız boşluk vardı; o ana düşen siparişin kargo
//      maliyeti bulunamıyordu. Veri düzeltmesi: `fixTexSinirBoslugu`.
// v42: Gider Ödemeleri — tekrarlayan sabit giderler (`RecurringExpense`), kullanıcının kendi
//      kategori listesi (`ExpenseCategory`) ve `ActualExpense`'e `recurringId`/`periodKey`.
//      Son ikisi otomatik üretilen satırı kaynağına bağlar; üzerlerindeki KISMİ UNIQUE indeks
//      aynı kuralın aynı ayı iki kez eklemesini engeller (otomatik üretim her açılışta koşuyor,
//      koruma olmadan o ayın gideri her açılışta bir kat daha artardı).
// v64: Onaylanan kâr düzeltmeleri (23 Kas 2026) — `CommissionRule.platform` (kural hangi pazaryerinin;
//      boş = eski kural, Trendyol sayılır; Hepsiburada ilanı Trendyol kuralını devralmasın),
//      `RecurringExpenseSkip` (silinen otomatik sabit gider dönemi bir sonraki açılışta geri gelmesin),
//      `ActualExpense.vatRate` / `RecurringExpense.vatRate` (giderin KDV oranı; boş = indirilmez, eski
//      kayıtların rakamı değişmez). Kargo platform/TEX göçü tek seferlik bayrağa bağlandı.
//      Hepsi NULLABLE / yeni tablo → eski sürüm cihazlar etkilenmez.
// v65: `OrderCargoDesi` — Shopify siparişinin gerçekte çıktığı kargo desisi (elle girilen, Berke 24 Kas
//      2026: "8 desi hesaplanan kargoyu 4 desiyle çıkarsam düzenleyebilmeliyim"). Kargo bedeli ürün
//      desilerinin toplamı yerine bununla hesaplanır. Yeni tablo → eski sürüm cihazlar etkilenmez.
// v67: `IntegrationSecret` — entegrasyon bilgilerinin bütün cihazlarda ortak, şifreli kopyası
//      (lib/ortak-kimlik-deposu). Yeni tablo → eski sürümler etkilenmez (yerel dosyayla devam eder).
// v66: `CargoShipment` — uygulamadan açılan HepsiJet gönderisi (barkod, durum, hareket geçmişi,
//      Shopify'a yazılma durumu). Müşteri adresi tutulmaz. Yeni tablo → eski sürümler etkilenmez.
// v68: Özel hazırlık (fuar/stant) — HazirlikListesi ve HazirlikKalemi (0.19.325).
// v69: Stok değişikliği sayfalama indeksi ve tekrar iletilen yazmalar için StockOperation.
// v70: Ürün fiyat geçmişi için zaman indeksi ve yalnız aktif telefon komutları için kısmi indeks.
// v71: Sipariş ve stok bildirimi eşleştirmesi için ürün adı, stok kodları ve ilan barkodu.
// v72: PrintCommand sahipliğini ve özel hazırlık tablolarını birlikte doğrula.
//      Yerel v68–71 test kopyalarında özel hazırlık, yayımlanan v68'de sahiplik eksik olabilir.
// v73: Stant satış modu — `StantSatis` (satış başına bir satır; fiyat ve maliyet satış anındaki değer).
//      Yeni tablo → eski sürüm cihazlar etkilenmez.
const CURRENT_SCHEMA_VERSION = "73";

/** Kargo kuralı platform/TEX göçü bir kez koştu mu (iç durum; yedekten geri yüklenmez). */
export const KARGO_PLATFORM_GOCU_ANAHTARI = "gocKargoPlatformTamam";

/** Açılış/perf ölçümünü userData/perf.log'a yaz (packaged app'te görünür). */
function logPerf(msg: string) {
  try {
    const settingsFile =
      process.env.TURSO_SETTINGS_FILE || process.env.SHOPIFY_SETTINGS_FILE;
    const dir = settingsFile ? path.dirname(settingsFile) : process.cwd();
    fs.appendFileSync(
      path.join(dir, "perf.log"),
      `[${new Date().toISOString()}] ${msg}\n`
    );
  } catch {
    /* ignore */
  }
}

/** İşaretçi uzak sorgudan tasarruf içindir. Yerel dosya aynı yolda yeniden
 * oluşmuş olabilir. Sürümünü her başlangıçta doğrudan dosyadan oku. */
function markerEnabled(): boolean {
  return Boolean(process.env.TURSO_DATABASE_URL?.trim() &&
    (process.env.TURSO_SETTINGS_FILE || process.env.SHOPIFY_SETTINGS_FILE));
}

const APP_SETTING_DDL = `CREATE TABLE IF NOT EXISTS "AppSetting" (
  "key" TEXT NOT NULL PRIMARY KEY,
  "value" TEXT NOT NULL
)`;

/** Ayar dizinindeki yerel şema işaretçisi. Bu cihazın kurulu sürümü hangi şemayı kurduğunu tutar. */
function schemaMarkerPath(): string {
  const settingsFile =
    process.env.TURSO_SETTINGS_FILE || process.env.SHOPIFY_SETTINGS_FILE;
  const dir = settingsFile ? path.dirname(settingsFile) : process.cwd();
  return path.join(dir, ".schema-version");
}

/** DB kimliği parmak izi — kullanıcı başka bir (boş) Turso'ya geçerse işaretçi EŞLEŞMESİN
 *  ve yeni DB migrate edilsin (aksi halde "aynı sürüm" sanılıp migration atlanırdı). */
function dbFingerprint(): string {
  const u =
    process.env.TURSO_DATABASE_URL?.trim() || process.env.DATABASE_URL?.trim() || "local";
  let h = 0;
  for (let i = 0; i < u.length; i++) h = (Math.imul(h, 31) + u.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

/** İşaretçinin beklenen içeriği: şema sürümü + DB parmak izi. */
function expectedSchemaMarker(): string {
  return `${CURRENT_SCHEMA_VERSION}:${dbFingerprint()}`;
}

/** Yerel işaretçiyi oku (ağ YOK). Devre dışıysa (test/dev) veya yoksa null. */
function readLocalSchemaMarker(): string | null {
  if (!markerEnabled()) return null;
  try {
    return fs.readFileSync(schemaMarkerPath(), "utf8").trim();
  } catch {
    return null;
  }
}

function writeLocalSchemaMarker(): void {
  if (!markerEnabled()) return;
  try {
    fs.writeFileSync(schemaMarkerPath(), expectedSchemaMarker(), "utf8");
  } catch {
    /* ignore */
  }
}

/** Uzak schemaVersion damgasını oku. Tablo yoksa (yeni DB) null → tam kuruluma geç. */
async function readRemoteSchemaVersion(): Promise<string | null> {
  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ value: string }>>(
      `SELECT value FROM AppSetting WHERE key = 'schemaVersion' LIMIT 1`
    );
    return rows?.[0]?.value ?? null;
  } catch {
    return null;
  }
}

// ── Migration kilidi ─────────────────────────────────────────────────────
// Next her rota bundle'ında modül örneği tekrar yüklenebildiğinden modül-içi
// `schemaReady` guard'ı bundle'lar (ve cihazlar) arası eşzamanlı kurulumu
// engellemez. AppSetting'te bir kilit satırı ile tam kurulumu SERİLEŞTİR:
// aynı anda yalnızca bir kurulum çalışır, diğerleri bekleyip fast-path'e düşer.
const SCHEMA_LOCK_KEY = "schemaMigrationLock";
const SCHEMA_LOCK_STALE_MS = 180_000; // 3 dk — en yavaş gözlenen kurulum (~68sn) üstünde güvenli pay
const SCHEMA_LOCK_HOLDER = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`;

/** Kilidi al. Yoksa/bayatsa alır ve true döner; başkası taze tutuyorsa false. */
async function acquireSchemaLock(): Promise<boolean> {
  try {
    const staleCutoff = new Date(Date.now() - SCHEMA_LOCK_STALE_MS).toISOString();
    const value = JSON.stringify({
      holder: SCHEMA_LOCK_HOLDER,
      at: new Date().toISOString(),
    });
    // Kilit yoksa ekle; varsa yalnızca BAYATSA devral (json_extract ISO string karşılaştırması).
    await prisma.$executeRawUnsafe(
      `INSERT INTO AppSetting (key, value) VALUES ('${SCHEMA_LOCK_KEY}', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE json_extract(AppSetting.value, '$.at') < ?`,
      value,
      staleCutoff
    );
    const rows = await prisma.$queryRawUnsafe<Array<{ value: string }>>(
      `SELECT value FROM AppSetting WHERE key = '${SCHEMA_LOCK_KEY}' LIMIT 1`
    );
    let held: string | null = null;
    try {
      held = rows?.[0]?.value ? JSON.parse(rows[0].value)?.holder : null;
    } catch {
      held = null;
    }
    return held === SCHEMA_LOCK_HOLDER;
  } catch {
    // AppSetting yok (yepyeni DB) → eşzamanlı kilitli kurulum olamaz; devam et.
    return true;
  }
}

/** Kilidi yalnızca biz tutuyorsak bırak. */
async function releaseSchemaLock(): Promise<void> {
  try {
    await prisma.$executeRawUnsafe(
      `DELETE FROM AppSetting WHERE key = '${SCHEMA_LOCK_KEY}'
       AND json_extract(value, '$.holder') = ?`,
      SCHEMA_LOCK_HOLDER
    );
  } catch {
    /* ignore */
  }
}

/** Başka kurulumun damgayı yazmasını bekle. Süre dolarsa false → çağıran devralır. */
async function waitForSchemaVersion(
  target: string,
  timeoutMs = 200_000
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if ((await readRemoteSchemaVersion()) === target) return true;
    await new Promise((r) => setTimeout(r, 750));
  }
  return false;
}

// ── DDL batch + şema snapshot ────────────────────────────────────────────
// Uzak-HTTP modunda her CREATE/ALTER/PRAGMA ayrı round-trip'ti (~100 CREATE +
// ~40 ensureColumn okuması → 30-68sn). Çözüm: (1) baştaki TEK introspection ile
// tüm tablo/kolonları snapshot'la (okuma round-trip'lerini keser), (2) CREATE/ALTER
// ifadelerini tamponla, bağımlılık checkpoint'lerinde TEK atomik libSQL batch ile
// gönder (yazma round-trip'lerini keser). Herhangi bir aşama başarısızsa buffer modu
// KAPANIR ve orijinal sıralı yol (prisma, canlı okuma) güvenle kullanılır.
let _bufferMode = false;
let _ddlBuf: string[] = [];
const _schemaTables = new Set<string>(); // var olan + bu turda oluşturulan tablolar (küçük harf)
const _schemaColumns = new Map<string, Set<string>>(); // tablo → kolonlar (küçük harf; CREATE + introspection)

type MiniBatchClient = {
  batch: (
    stmts: unknown[],
    mode?: string
  ) => Promise<Array<{ rows: Array<Record<string, unknown>> }>>;
};
let _batchClient: MiniBatchClient | null = null;
let _batchClientTried = false;

/** Uzak primary'ye doğrudan libSQL client (atomik batch). Yalnız uzak-HTTP modunda
 *  güvenli: embedded replica modunda ayrı client'ın yazdığını Prisma'nın yerel
 *  replica'sı görmez → o modda null → sequential fallback. */
async function getBatchClient(): Promise<MiniBatchClient | null> {
  if (_batchClientTried) return _batchClient;
  _batchClientTried = true;
  // Operasyonel güvenlik valfi: batch alanda beklenmedik davranırsa env ile kapatılır
  // → tampon sequential (prisma) gönderilir (yavaş ama kanıtlı).
  if (process.env.MLHUB_SCHEMA_NO_BATCH === "1") {
    _batchClient = null;
    return null;
  }
  try {
    const usingReplica =
      Boolean(process.env.TURSO_REPLICA_PATH?.trim()) &&
      process.env.TURSO_DISABLE_EMBEDDED_REPLICA?.trim() !== "1";
    const url = process.env.TURSO_DATABASE_URL?.trim();
    if (usingReplica || !url) {
      _batchClient = null;
      return null;
    }
    const remoteUrl = url
      .replace(/^libsql:\/\//i, "https://")
      .replace(/^wss?:\/\//i, "https://");
    const mod = await import("@libsql/client");
    _batchClient = mod.createClient({
      url: remoteUrl,
      authToken: process.env.TURSO_AUTH_TOKEN?.trim() || undefined,
    }) as unknown as MiniBatchClient;
  } catch {
    _batchClient = null;
  }
  return _batchClient;
}

/** Baştaki tek introspection: tüm tablo + kolonları snapshot'la. Başarısızsa false
 *  (→ buffer modu açılmaz, orijinal canlı yol çalışır). */
async function loadSchemaSnapshot(): Promise<boolean> {
  _schemaTables.clear();
  _schemaColumns.clear();
  _ddlBuf = [];
  try {
    const tbls = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
      `SELECT name FROM sqlite_master WHERE type = 'table'`
    );
    const client = await getBatchClient();
    if (client && tbls.length > 0) {
      const res = await client.batch(
        tbls.map((t) => `PRAGMA table_info("${t.name}")`),
        "read"
      );
      tbls.forEach((t, i) => {
        const lc = t.name.toLowerCase();
        _schemaTables.add(lc);
        const cols = new Set<string>();
        for (const row of res[i]?.rows ?? []) cols.add(String(row.name).toLowerCase());
        _schemaColumns.set(lc, cols);
      });
    } else {
      // Batch client yok → PRAGMA'ları sırayla oku (yine snapshot'la, yazmaları batch'le).
      for (const t of tbls) {
        const lc = t.name.toLowerCase();
        _schemaTables.add(lc);
        const cols = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
          `PRAGMA table_info("${t.name}")`
        );
        _schemaColumns.set(lc, new Set(cols.map((c) => c.name.toLowerCase())));
      }
    }
    return true;
  } catch {
    return false;
  }
}

/** Tamponu TEK atomik batch ile gönder; başarısızsa sequential (prisma) fallback. */
async function flushSchemaBuffer(): Promise<void> {
  if (_ddlBuf.length === 0) return;
  const stmts = _ddlBuf;
  _ddlBuf = [];
  const client = await getBatchClient();
  if (client) {
    try {
      await client.batch(stmts, "write"); // atomik: hata → rollback → fallback temiz
      return;
    } catch (e) {
      logPerf(`schema batch fallback (${String(e).slice(0, 100)})`);
    }
  }
  for (const st of stmts) {
    try {
      await prisma.$executeRawUnsafe(st);
    } catch (e) {
      // IF NOT EXISTS CREATE'ler idempotent; zaten eklenmiş kolon ALTER'ı "duplicate
      // column" verebilir — yalnız onu tolere et, gerçek hatayı yükselt.
      if (!/duplicate column|already exists/i.test(String(e))) throw e;
    }
  }
}

/** CREATE/ALTER tamponla (buffer modu). Buffer kapalıysa anında çalıştır (orijinal). */
async function bufDDL(sql: string): Promise<void> {
  if (!_bufferMode) {
    await prisma.$executeRawUnsafe(sql);
    return;
  }
  const s = sql.trim();
  _ddlBuf.push(s);
  const m = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?["'`]?(\w+)/i.exec(s);
  if (m) {
    const lc = m[1].toLowerCase();
    // GERÇEKTEN yeni tablo (introspection'da yok). CREATE'in TANIMLADIĞI kolonları snapshot'a
    // ekle → ensureColumn bunları ATLAR (zaten var), ama CREATE'de OLMAYAN sonraki-sürüm
    // kolonlarını (madeToOrder/variantGroupId gibi) EKLER. Aksi halde fresh DB'de o kolonlar
    // hiç oluşmaz ve onlara index/sorgu patlar. Var olan tabloda CREATE ... IF NOT EXISTS
    // no-op'tur → snapshot introspection'dan gelen gerçek kolonlarda kalmalı (dokunma).
    if (!_schemaTables.has(lc)) {
      _schemaTables.add(lc);
      const cols = new Set<string>();
      const colRe = /"(\w+)"\s+(?:TEXT|INTEGER|REAL|BOOLEAN|DATETIME|BLOB|NUMERIC)/gi;
      let cm: RegExpExecArray | null;
      while ((cm = colRe.exec(s)) !== null) cols.add(cm[1].toLowerCase());
      _schemaColumns.set(lc, cols);
    }
  }
}

async function tableExists(tableName: string) {
  if (_bufferMode) return _schemaTables.has(tableName.toLowerCase());
  const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    tableName
  );
  return tables.length > 0;
}

async function ensureColumn(tableName: string, columnName: string, definition: string) {
  if (_bufferMode) {
    const t = tableName.toLowerCase();
    const c = columnName.toLowerCase();
    if (!_schemaTables.has(t)) return; // tablo yok (orijinal: tableExists false → return)
    const cols = _schemaColumns.get(t);
    // Kolon zaten varsa (CREATE'de tanımlı VEYA introspection'da mevcut) ATLA; yoksa ALTER'la
    // ekle. Bu, hem var olan tabloya eksik kolon ekler hem fresh tabloda CREATE'de olmayan
    // sonraki-sürüm kolonlarını ekler.
    if (cols && cols.has(c)) return;
    _ddlBuf.push(`ALTER TABLE "${tableName}" ADD COLUMN "${columnName}" ${definition}`);
    cols?.add(c); // snapshot'ı güncelle (sonraki ensureColumn/index kontrolleri için)
    return;
  }
  if (!(await tableExists(tableName))) return;

  const columns = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `PRAGMA table_info("${tableName}")`
  );
  if (!columns.some((column) => column.name === columnName)) {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "${tableName}" ADD COLUMN "${columnName}" ${definition}`
    );
  }
}

/**
 * v0.5.1 migration: mevcut Trendyol source ürünler için otomatik Trendyol Listing oluştur.
 * Bir kez çalışır (AppSetting flag).
 */
async function migrateTrendyolProductsToListings() {
  if (!(await tableExists("Listing"))) return;
  if (!(await tableExists("Product"))) return;

  const migrationKey = "trendyolListingsMigratedAt";
  const existing = await prisma.appSetting.findUnique({ where: { key: migrationKey } });
  if (existing) return;

  // Trendyol source ürünleri al — listing'i olmayanlar için listing oluştur
  const products = await prisma.$queryRawUnsafe<
    Array<{
      id: string;
      source: string;
      currentSalePrice: number;
      listPrice: number | null;
      stock: number;
      trendyolId: string | null;
      sku: string;
      commissionRate: number | null;
    }>
  >(
    `SELECT p.id, p.source, p.currentSalePrice, p.listPrice, p.stock, p.trendyolId, p.sku, p.commissionRate
     FROM Product p
     WHERE p.source = 'trendyol'
       AND NOT EXISTS (SELECT 1 FROM Listing l WHERE l.productId = p.id AND l.platform = 'trendyol')`
  );

  for (const p of products) {
    const id = `listing_${p.id}_trendyol`;
    // Tarihler toDbDate ile: SQLite'ın CURRENT_TIMESTAMP değeri ("2026-08-13 07:00:00")
    // Prisma'nın yazdığı ISO metinden FARKLI biçimde ve aynı kolonda ikisi karışınca
    // sıralama/filtre sessizce bozuluyor (bkz. sqlite-date.ts).
    const simdi = toDbDate(new Date());
    await prisma.$executeRawUnsafe(
      `INSERT INTO Listing (id, productId, platform, externalId, externalSku, salePrice, listPrice, stock, commissionRate, isActive, createdAt, updatedAt)
       VALUES (?, ?, 'trendyol', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      id,
      p.id,
      p.trendyolId,
      p.sku,
      p.currentSalePrice,
      p.listPrice,
      p.stock,
      p.commissionRate,
      simdi,
      simdi
    );
  }

  await prisma.appSetting.upsert({
    where: { key: migrationKey },
    create: { key: migrationKey, value: new Date().toISOString() },
    update: { value: new Date().toISOString() },
  });
}

/**
 * v40 ONARIMI — tarih kolonlarını TEK depolama biçimine çeker.
 *
 * NEDEN: SQLite dinamik tiplidir; aynı kolona hem epoch-ms TAMSAYI hem ISO METİN yazıldı
 * (masaüstünün ham SQL yazımı vs. Prisma/telefon). SQLite'ta TAMSAYI her zaman METİN'den
 * küçük sayıldığından karışık kolonda `>= <tarih>` filtresi bir grubu KOMPLE eler ve
 * `ORDER BY` önce tüm tamsayıları sıralar. Hata verilmez, rapor sessizce eksilir.
 *
 * Kanonik biçim, bu süreçteki Prisma motorunun KENDİ yazdığı biçimdir (Turso/libSQL adapter
 * → ISO metin, klasik yerel motor → epoch-ms tamsayı). Ölçüm ve kural: `src/lib/sqlite-date.ts`.
 *
 * Idempotent: yalnız yabancı biçimli satırlara dokunur, çözülemeyen değeri hiç değiştirmez.
 * Bilerek her tam göçte yeniden koşar — eski sürümde kalmış bir cihaz araya yanlış biçim
 * yazarsa bir sonraki sürüm bunu tekrar düzeltir.
 */
/**
 * Tarih kolonlarını bulan introspection SQL'i — TEK gidiş-dönüş (tablo-değerli PRAGMA).
 *
 * ⚠️ SABİT OLARAK DIŞA AÇILIYOR ÇÜNKÜ TESTİ BUNU ÇALIŞTIRIR. Önceki turda test SQL'in
 * bir KOPYASINI koşuyordu; kod ile kopya ayrışınca test yeşil kalıp uygulama patladı.
 * Kopyalama yok: `runtime-schema-sql.test.ts` bu sabiti gerçek libSQL'e gönderir.
 *
 * ÖLÇÜM (13 Ağu 2026, canlı Turso — uzak HTTP): çalışıyor, 47 tarih kolonu, ~80ms.
 * Yani tablo-değerli PRAGMA uzak motorda DESTEKLENİYOR; sahadaki "Raw query failed.
 * Code: 1" hatası bu sorgudan değil, bir sürüm önceki `ESCAPE '\'` yazım hatasından
 * geliyordu (e07a28a ile düzeldi). Yine de yedek yol duruyor (aşağıda).
 */
export const DATE_COLUMN_INTROSPECTION_SQL = `SELECT m.name AS tbl, p.name AS col
     FROM sqlite_master m
     JOIN pragma_table_info(m.name) p
    WHERE m.type = 'table'
      AND m.name NOT LIKE 'sqlite_%'
      AND substr(m.name, 1, 1) <> '_'
      AND m.name <> 'Recommendation'
      AND UPPER(p.type) = 'DATETIME'`;

/** Yedek yolun tablo listesi — tablo-değerli PRAGMA çalışmazsa tablolar tek tek gezilir. */
export const DATE_COLUMN_TABLE_LIST_SQL = `SELECT name FROM sqlite_master
    WHERE type = 'table'
      AND name NOT LIKE 'sqlite_%'
      AND substr(name, 1, 1) <> '_'
      AND name <> 'Recommendation'`;

function q(identifier: string): string {
  return `"${identifier.replace(/"/g, "")}"`;
}

/**
 * Kanonik OLMAYAN (onarım kapsamındaki) satırları seçen WHERE koşulu.
 *
 * ⚠️ "Kanonik mi?" koşulu `sqlite-date.ts`'ten İÇE AKTARILIR, burada KOPYALANMAZ. Bir tur
 * boyunca burada bir kopya yaşadı; iki taraf ayrışınca kolonlar her göçte "bozuk" bulunup
 * hiçbir satıra dokunulmadan "onarıldı" raporlandı. Biçim bilgisi tek dosyada durur.
 */
export function nonCanonicalDateWhereSql(column: string, storage: DbDateStorage): string {
  return `${q(column)} IS NOT NULL AND NOT (${canonicalDateSql(column, storage)})`;
}

/** "Bu kolonda kanonik olmayan satır VAR MI?" — ucuz ön eleme (kolonların çoğu temiz). */
export function nonCanonicalDateProbeSql(
  table: string,
  column: string,
  storage: DbDateStorage
): string {
  return `SELECT EXISTS(SELECT 1 FROM ${q(table)} WHERE ${nonCanonicalDateWhereSql(column, storage)}) AS v`;
}

/** Onarımın kaç satıra dokunacağı — yalnız bozuk kolonlar için sorulur (raporlama). */
export function nonCanonicalDateCountSql(
  table: string,
  column: string,
  storage: DbDateStorage
): string {
  return `SELECT COUNT(*) AS n FROM ${q(table)} WHERE ${nonCanonicalDateWhereSql(column, storage)}`;
}

/**
 * Tarih kolonlarını bul. Önce tek sorguluk tablo-değerli PRAGMA; o motor tarafından
 * desteklenmiyorsa tabloları tek tek `PRAGMA table_info` ile gez.
 *
 * Yedek yol pahalı DEĞİL: yalnız sürüm yükseltmesindeki göç anında koşar ve varsa toplu
 * batch okumasıyla tek gidiş-dönüşe iner (loadSchemaSnapshot'ta kanıtlanmış yol).
 */
async function findDateColumns(): Promise<Array<{ table: string; column: string }> | null> {
  try {
    const rows = await prisma.$queryRawUnsafe<Array<{ tbl: string; col: string }>>(
      DATE_COLUMN_INTROSPECTION_SQL
    );
    return rows.map((row) => ({ table: String(row.tbl), column: String(row.col) }));
  } catch (error) {
    logPerf(`normalizeDateColumns: tablo-değerli PRAGMA çalışmadı, yedek yola geçiliyor (${String(error).slice(0, 120)})`);
  }
  try {
    const tables = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
      DATE_COLUMN_TABLE_LIST_SQL
    );
    const out: Array<{ table: string; column: string }> = [];
    const client = await getBatchClient();
    if (client && tables.length > 0) {
      // ⚠️ KENDİ try/catch'i ŞART: batch atomiktir, tek bir okunamayan tablo (ya da PRAGMA'yı
      // kabul etmeyen bir sürücü) hepsini düşürür. Eskiden istisna dıştaki catch'e düşüyor,
      // fonksiyon `null` dönüyor ve hemen aşağıdaki SIRALI yol HİÇ denenmiyordu — yani
      // "yedeğin yedeği" ölü koddu ve o cihazda onarım komple atlanıyordu.
      try {
        const res = await client.batch(
          tables.map((t) => `PRAGMA table_info(${q(t.name)})`),
          "read"
        );
        tables.forEach((t, i) => {
          for (const row of res[i]?.rows ?? []) {
            if (String(row.type ?? "").toUpperCase() === "DATETIME") {
              out.push({ table: t.name, column: String(row.name) });
            }
          }
        });
        return out;
      } catch (error) {
        out.length = 0;
        logPerf(
          `normalizeDateColumns: PRAGMA batch'i düştü, sıralı yola geçiliyor (${String(error).slice(0, 80)})`
        );
      }
    }
    for (const t of tables) {
      const cols = await prisma.$queryRawUnsafe<Array<{ name: string; type: string }>>(
        `PRAGMA table_info(${q(t.name)})`
      );
      for (const col of cols) {
        if (String(col.type ?? "").toUpperCase() === "DATETIME") {
          out.push({ table: t.name, column: String(col.name) });
        }
      }
    }
    return out;
  } catch (error) {
    logPerf(`normalizeDateColumns introspection failed (${String(error).slice(0, 120)})`);
    return null;
  }
}

/** Ön eleme sorgularını TEK batch ile sor; batch yoksa/patlarsa sırayla sor. */
async function probeNonCanonicalColumns(
  dateColumns: Array<{ table: string; column: string }>,
  storage: DbDateStorage
): Promise<Array<{ table: string; column: string }>> {
  const stmts = dateColumns.map((d) => nonCanonicalDateProbeSql(d.table, d.column, storage));
  const client = await getBatchClient();
  if (client) {
    try {
      const res = await client.batch(stmts, "read");
      return dateColumns.filter((_, i) => Number(res[i]?.rows?.[0]?.v ?? 0) === 1);
    } catch (error) {
      // Batch atomiktir: tek bir okunamayan tablo hepsini düşürür → sıralı yola geç.
      logPerf(`normalizeDateColumns: ön eleme batch'i düştü, sıralı yola geçiliyor (${String(error).slice(0, 80)})`);
    }
  }
  const out: Array<{ table: string; column: string }> = [];
  for (const d of dateColumns) {
    try {
      const [row] = await prisma.$queryRawUnsafe<Array<{ v: number }>>(
        nonCanonicalDateProbeSql(d.table, d.column, storage)
      );
      if (Number(row?.v) === 1) out.push(d);
    } catch {
      // Okunamayan tabloyu atla; onarım zorunlu değil, okuma tarafı zaten tip-bağımsız.
    }
  }
  return out;
}

/**
 * Onarılacak satır sayısı — YALNIZ günlük metni için.
 *
 * ⚠️ Zorunlu açılış yolunda KOŞMAZ: bozuk kolonların her birinde ikinci bir TAM TABLO
 * taraması demek ve tablolar büyüdükçe (Notification, Listing, OrderItemSnapshot) doğrudan
 * açılış süresine biniyor. "İsteğe bağlı adım zorunlu hızlı yolu bloklamamalı" dersinin küçük
 * hâli: bir günlük satırı için açılış süresi ödenmez. Tanı gerekince valfle açılır.
 */
async function countNonCanonicalRows(
  bozuk: Array<{ table: string; column: string }>,
  storage: DbDateStorage
): Promise<number | null> {
  try {
    const stmts = bozuk.map((d) => nonCanonicalDateCountSql(d.table, d.column, storage));
    const client = await getBatchClient();
    if (client) {
      const res = await client.batch(stmts, "read");
      return res.reduce((sum, r) => sum + Number(r?.rows?.[0]?.n ?? 0), 0);
    }
    let sum = 0;
    for (const s of stmts) {
      const [row] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(s);
      sum += Number(row?.n ?? 0);
    }
    return sum;
  } catch {
    return null; // sayım yalnız günlük içindir; başarısızlığı onarımı engellemez
  }
}

async function normalizeDateColumns(): Promise<boolean> {
  const storage = dbDateStorage();
  const dateColumns = await findDateColumns();
  if (dateColumns === null) return false;
  if (dateColumns.length === 0) return true;

  // ÖN KONTROL: yalnız GERÇEKTEN kanonik olmayan kolonlar onarılır. Her onarım uzak bir
  // yazma demek; 47 kolonu koşulsuz güncellemek açılışı saniyelerce uzatıyordu. Ucuz bir
  // EXISTS sorgusu kolonların neredeyse tamamını eler (ölçüm: 47 ifade tek batch'te ~420ms).
  const bozuk = await probeNonCanonicalColumns(dateColumns, storage);
  if (bozuk.length === 0) {
    logPerf(`normalizeDateColumns: ${dateColumns.length} kolon tarandı, onarılacak kolon yok`);
    return true;
  }
  // Satır sayısı yalnız tanı valfi açıkken ölçülür (yukarıdaki nota bak).
  const satirSayisi = process.env.MLHUB_SCHEMA_VERBOSE
    ? await countNonCanonicalRows(bozuk, storage)
    : null;

  // TEK ifade yeter: `repairDateColumnSql` hem TAMSAYI→ISO hem METİN→METİN durumunu kapsıyor.
  // Yanına konan ikinci UPDATE hiçbir satırla eşleşemiyor, yalnız kolon başına boş bir uzak
  // yazma ekliyordu — ve biçim bilgisini ikinci bir dosyada yaşatıyordu.
  for (const { table, column } of bozuk) {
    _ddlBuf.push(repairDateColumnSql(table, column, storage));
  }
  try {
    // YAZMA SÜRESİ AYRI ÖLÇÜLÜR: bu adım şema kilidi elde tutulurken koşuyor ve onu bekleyen
    // her istek bloklu. Kilit 180 sn'de bayat sayıldığı için süre oraya yaklaşırsa ikinci bir
    // eşzamanlı göç başlayabilir — riski görmek için ölçüm günlüğe ayrı alan olarak düşer.
    const yazmaT0 = Date.now();
    await flushSchemaBuffer();
    const yazmaMs = Date.now() - yazmaT0;

    // ⚠️ DOĞRULAMA TURU YALNIZ TANI VALFİYLE KOŞAR: onarım başarılıysa kolonlar temiz olduğu
    // için `EXISTS` erken çıkamaz ve onarılan her tabloyu (Notification, Listing,
    // OrderItemSnapshot) BAŞTAN SONA tarar — hem de şema kilidi elde tutulurken, bekleyen her
    // istek bloklu. Bu, `countNonCanonicalRows`'un valf arkasına alınma gerekçesinin ta
    // kendisi: bir günlük satırı için açılış süresi ödenmez. Sonucu zaten hiçbir karara
    // girmiyor — teşhis gerekince `MLHUB_SCHEMA_VERBOSE` ile açılır.
    const kalan = process.env.MLHUB_SCHEMA_VERBOSE
      ? await probeNonCanonicalColumns(bozuk, storage)
      : null;
    const kalanMetni =
      kalan == null
        ? "doğrulama kapalı"
        : kalan.length === 0
          ? "kalan yok"
          : `KALAN ${kalan.length} kolon: ${kalan.map((k) => `${k.table}.${k.column}`).join(", ")}`;
    logPerf(
      `normalizeDateColumns: ${dateColumns.length} kolon tarandı, ${bozuk.length} kolon onarıldı` +
        `${satirSayisi == null ? "" : `, ${satirSayisi} satır`} (${storage}, yazım ${yazmaMs}ms)` +
        ` — ${bozuk.map((b) => `${b.table}.${b.column}`).join(", ")} · ${kalanMetni}`
    );
    return true;
  } catch (error) {
    // Onarım başarısızsa göç DÜŞMEZ (uygulama açılır, okuma tarafı tip-bağımsız).
    // ⚠️ Sürüm YİNE DE damgalanır — bkz. ensureRuntimeSchema sonundaki uzun not: bunu
    // damgaya bağlamak uygulamayı her açılışta 205 saniye bekletmişti.
    _ddlBuf = [];
    logPerf(`normalizeDateColumns failed (${String(error).slice(0, 120)})`);
    return false;
  }
}

async function cleanupPdfCommissionRules() {
  if (!(await tableExists("CommissionRule"))) return;

  const cleanupKey = "cleanupPdfCommissionRulesAt";
  const existing = await prisma.appSetting.findUnique({ where: { key: cleanupKey } });
  if (existing) return;

  await prisma.commissionRule.deleteMany({
    where: {
      name: {
        startsWith: "Trendyol PDF - ",
      },
    },
  });

  await prisma.appSetting.upsert({
    where: { key: cleanupKey },
    create: { key: cleanupKey, value: new Date().toISOString() },
    update: { value: new Date().toISOString() },
  });
}

/**
 * v0.14 migration: v0.13'teki parentProductId tabanlı varyant bağlarını VariantGroup'a taşı.
 * Her ana ürün (çocuğu olan) için bir grup oluşturulur; ana ürün + tüm çocukları o gruba bağlanır.
 * Hiçbir üye artık "ana" değil — hepsi eşit. Bir kez çalışır (AppSetting flag).
 */
async function migrateParentVariantsToGroups() {
  if (!(await tableExists("Product"))) return;
  if (!(await tableExists("VariantGroup"))) return;

  const flag = "variantGroupsMigratedAt";
  const existing = await prisma.appSetting.findUnique({ where: { key: flag } });
  if (existing) return;

  // Çocuğu olan (parent olarak referans verilen) ürünler
  const parents = await prisma.$queryRawUnsafe<Array<{ parentProductId: string }>>(
    `SELECT DISTINCT "parentProductId" FROM "Product" WHERE "parentProductId" IS NOT NULL`
  );

  for (const { parentProductId } of parents) {
    if (!parentProductId) continue;
    const prow = await prisma.$queryRawUnsafe<Array<{ name: string; variantGroupId: string | null }>>(
      `SELECT "name", "variantGroupId" FROM "Product" WHERE "id" = ? LIMIT 1`,
      parentProductId
    );
    if (!prow?.[0]) continue;
    if (prow[0].variantGroupId) continue; // zaten gruplu
    const groupId = `vg_${parentProductId}`;
    const groupName = prow[0].name || "Varyant Grubu";
    const simdi = toDbDate(new Date()); // CURRENT_TIMESTAMP karışık biçim üretiyor (yukarıdaki nota bak)
    await prisma.$executeRawUnsafe(
      `INSERT OR IGNORE INTO "VariantGroup" (id, name, createdAt, updatedAt)
       VALUES (?, ?, ?, ?)`,
      groupId,
      groupName,
      simdi,
      simdi
    );
    // Ana ürünü + tüm çocuklarını gruba bağla (hepsi eşit üye)
    await prisma.$executeRawUnsafe(
      `UPDATE "Product" SET "variantGroupId" = ? WHERE "id" = ? OR "parentProductId" = ?`,
      groupId,
      parentProductId,
      parentProductId
    );
  }

  await prisma.appSetting.upsert({
    where: { key: flag },
    create: { key: flag, value: new Date().toISOString() },
    update: { value: new Date().toISOString() },
  });
}

export function ensureRuntimeSchema(): Promise<void> {
  if (schemaReady) return schemaReady;

  const attempt = (async () => {
    const __t0 = Date.now();
    // FAST-PATH #1 — YEREL İŞARETÇİ (ağ YOK): replica kapalı olduğundan her şema
    // kontrolü uzak HTTP round-trip'iydi (32 rota → açılışta birikmiş gecikme). Bu
    // cihaz zaten CURRENT sürüme migrate ettiyse yerel dosyadan anında dön.
    if (readLocalSchemaMarker() === expectedSchemaMarker()) {
      logPerf(`ensureRuntimeSchema FAST-PATH local (${Date.now() - __t0}ms)`);
      return;
    }
    // Temiz yerel kurulumda sürüm ve kurulum kilidi aynı tabloda tutulur.
    // İlk iki sorgunun tablo bulunamadı hatasına düşmesini önle.
    const local = !process.env.TURSO_DATABASE_URL?.trim();
    if (local) await prisma.$executeRawUnsafe(APP_SETTING_DDL);
    // FAST-PATH #2 — UZAK DAMGA: işaretçi yok/eski (yeni kurulum veya güncelleme
    // sonrası) ama DB'yi başka bir cihaz/bundle zaten migrate etmiş olabilir. Bir
    // okumayla doğrula; güncelse işaretçiyi yaz (sonraki kontroller ağa gitmez).
    if ((await readRemoteSchemaVersion()) === CURRENT_SCHEMA_VERSION) {
      writeLocalSchemaMarker();
      logPerf(`ensureRuntimeSchema FAST-PATH remote (${Date.now() - __t0}ms)`);
      return;
    }

    // Gerçek migration gerekiyor → KİLİT al (bundle'lar/cihazlar arası serileştir).
    const gotLock = await acquireSchemaLock();
    if (!gotLock) {
      logPerf("ensureRuntimeSchema WAIT (başka kurulum sürüyor)");
      if (await waitForSchemaVersion(CURRENT_SCHEMA_VERSION)) {
        writeLocalSchemaMarker();
        logPerf(`ensureRuntimeSchema FAST-PATH after-wait (${Date.now() - __t0}ms)`);
        return;
      }
      // Süre doldu → kilit bu noktada bayat sayılır, devralıp kendimiz kuralım.
      // (Migration IF NOT EXISTS ile idempotent; en kötü ihtimalle bir kez daha çalışır.)
      await acquireSchemaLock();
    }

    // Buffer modu: baştaki tek introspection başarılıysa CREATE/ALTER tamponlanır ve
    // atomik batch'lerle gönderilir (30-68sn → ~2sn). Başarısızsa kapalı kalır →
    // aşağıdaki tüm ifadeler orijinal sıralı yolla (prisma) çalışır. Env valfi ile
    // tamamen kapatılabilir (orijinal ifade-ifade yol).
    _bufferMode =
      process.env.MLHUB_SCHEMA_NO_BUFFER === "1" ? false : await loadSchemaSnapshot();

    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "Product" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "barcode" TEXT NOT NULL,
        "sku" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "categoryName" TEXT NOT NULL,
        "currentSalePrice" REAL NOT NULL,
        "listPrice" REAL,
        "stock" INTEGER NOT NULL DEFAULT 0,
        "desi" REAL,
        "weight" REAL,
        "imageUrl" TEXT,
        "isActive" BOOLEAN NOT NULL DEFAULT true,
        "source" TEXT NOT NULL DEFAULT 'manual',
        "trendyolId" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL
      )
    `);
    await bufDDL(`
      CREATE UNIQUE INDEX IF NOT EXISTS "Product_barcode_key" ON "Product"("barcode")
    `);
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "ProductCost" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "productId" TEXT NOT NULL,
        "costMode" TEXT NOT NULL DEFAULT 'manual',
        "templateId" TEXT,
        "filamentTypeId" TEXT,
        "filamentWeight" REAL,
        "printTimeHours" REAL,
        "wasteRate" REAL,
        "packagingPoset" REAL,
        "packagingNaylon" REAL,
        "packagingBant" REAL,
        "packagingKart" REAL,
        "manualCost" REAL,
        "materialWeight" REAL,
        "materialCost" REAL,
        "electricityCost" REAL,
        "machineWearCost" REAL,
        "laborCost" REAL,
        "packagingCost" REAL,
        "otherCost" REAL,
        "totalCost" REAL,
        "updatedAt" DATETIME NOT NULL
      )
    `);
    await bufDDL(`
      CREATE UNIQUE INDEX IF NOT EXISTS "ProductCost_productId_key" ON "ProductCost"("productId")
    `);

    // FilamentType table
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "FilamentType" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "costPerGram" REAL NOT NULL,
        "isActive" BOOLEAN NOT NULL DEFAULT true
      )
    `);

    if (!local) await bufDDL(APP_SETTING_DDL);

    // Kural / şablon / fiyat geçmişi tabloları — eskiden sadece bundled dev.db'de
    // vardı; boş Turso (bulut) DB'de de kurulabilmeleri için burada da yaratılır.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "CommissionRule" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "categoryName" TEXT,
        "minPrice" REAL NOT NULL DEFAULT 0,
        "maxPrice" REAL NOT NULL DEFAULT 999999,
        "commissionRate" REAL NOT NULL,
        "fixedCommission" REAL NOT NULL DEFAULT 0,
        "validFrom" DATETIME,
        "validTo" DATETIME,
        "priority" INTEGER NOT NULL DEFAULT 10,
        "isActive" BOOLEAN NOT NULL DEFAULT true
      )
    `);
    // v64: kuralın pazaryeri ("trendyol" | "hepsiburada"). Boş = eski kural → Trendyol sayılır.
    await ensureColumn("CommissionRule", "platform", "TEXT");
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "CargoRule" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "platform" TEXT,
        "cargoProvider" TEXT,
        "categoryName" TEXT,
        "minPrice" REAL NOT NULL DEFAULT 0,
        "maxPrice" REAL NOT NULL DEFAULT 999999,
        "minDesi" REAL NOT NULL DEFAULT 0,
        "maxDesi" REAL NOT NULL DEFAULT 999,
        "cargoCost" REAL NOT NULL,
        "vatIncluded" BOOLEAN NOT NULL DEFAULT true,
        "validFrom" DATETIME,
        "validTo" DATETIME,
        "priority" INTEGER NOT NULL DEFAULT 10,
        "isActive" BOOLEAN NOT NULL DEFAULT true
      )
    `);
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "ExpenseRule" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "platform" TEXT,
        "type" TEXT NOT NULL,
        "value" REAL NOT NULL,
        "categoryName" TEXT,
        "minPrice" REAL NOT NULL DEFAULT 0,
        "maxPrice" REAL NOT NULL DEFAULT 999999,
        "priority" INTEGER NOT NULL DEFAULT 10,
        "isActive" BOOLEAN NOT NULL DEFAULT true
      )
    `);
    // v32: Sipariş kurallarından bağımsız gerçek gider ödemeleri ve kalıcı sipariş finans geçmişi.
    // Para alanları kayan nokta hatalarını önlemek için INTEGER kuruş olarak saklanır.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "ActualExpense" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "category" TEXT,
        "amountKurus" INTEGER NOT NULL,
        "paidAt" DATETIME NOT NULL,
        "note" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "ActualExpense_paidAt_idx" ON "ActualExpense"("paidAt")`
    );
    // v42: Tekrarlayan sabit giderler + kullanıcının kendi kategori listesi.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "RecurringExpense" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "category" TEXT,
        "amountKurus" INTEGER NOT NULL,
        "dayOfMonth" INTEGER NOT NULL DEFAULT 1,
        "startsAt" DATETIME NOT NULL,
        "endsAt" DATETIME,
        "isActive" BOOLEAN NOT NULL DEFAULT true,
        "note" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "RecurringExpense_isActive_idx" ON "RecurringExpense"("isActive")`
    );
    // v45: Reklam bütçesi — platform başına günlük tutar, dönemli (kargo tarifeleri gibi).
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "PrepDone" (
        "key" TEXT NOT NULL PRIMARY KEY,
        "doneAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(`
CREATE TABLE IF NOT EXISTS "AdBudget" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL,
        "dailyAmount" REAL NOT NULL,
        "vatIncluded" BOOLEAN NOT NULL DEFAULT true,
        "validFrom" DATETIME NOT NULL,
        "validTo" DATETIME,
        "isActive" BOOLEAN NOT NULL DEFAULT true,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "AdBudget_platform_validFrom_idx" ON "AdBudget"("platform", "validFrom")`
    );
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "ExpenseCategory" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "color" TEXT,
        "sortOrder" INTEGER NOT NULL DEFAULT 0,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(
      `CREATE UNIQUE INDEX IF NOT EXISTS "ExpenseCategory_name_key" ON "ExpenseCategory"("name")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "ExpenseCategory_sortOrder_idx" ON "ExpenseCategory"("sortOrder")`
    );
    // Mevcut ActualExpense satırlarına yeni kolonlar.
    await ensureColumn("ActualExpense", "recurringId", "TEXT");
    await ensureColumn("ActualExpense", "periodKey", "TEXT");
    // ⚠️ Mükerrer koruması: aynı kural + aynı dönem için İKİNCİ satır açılamasın.
    // Otomatik üretim her açılışta çalıştığı için bu indeks olmadan her açılış bir kopya
    // daha ekler ve o ayın gideri sessizce katlanır. Kısmi indeks: elle girilen satırlarda
    // iki alan da NULL olur ve UNIQUE onları kapsamamalı.
    await bufDDL(
      `CREATE UNIQUE INDEX IF NOT EXISTS "ActualExpense_recurring_period_key"
         ON "ActualExpense"("recurringId","periodKey")
       WHERE "recurringId" IS NOT NULL AND "periodKey" IS NOT NULL`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "ActualExpense_category_idx" ON "ActualExpense"("category")`
    );
    // v64: giderin KDV oranı (%). Boş = KDV indirilmez → eski kayıtların rakamı değişmez.
    await ensureColumn("ActualExpense", "vatRate", "REAL");
    await ensureColumn("RecurringExpense", "vatRate", "REAL");
    // v64: kullanıcının SİLDİĞİ otomatik sabit gider dönemi. Üretim bu dönemi bir daha açmaz.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "RecurringExpenseSkip" (
        "recurringId" TEXT NOT NULL,
        "periodKey" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY ("recurringId", "periodKey")
      )
    `);
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "OrderFinanceSnapshot" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL,
        "externalOrderId" TEXT NOT NULL,
        "orderNumber" TEXT NOT NULL,
        "orderedAt" DATETIME NOT NULL,
        "revenueKurus" INTEGER NOT NULL,
        "profitKurus" INTEGER,
        "profitPartial" BOOLEAN NOT NULL DEFAULT false,
        "statusKind" TEXT NOT NULL,
        "currency" TEXT NOT NULL DEFAULT 'TRY',
        "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "calculationVersion" INTEGER NOT NULL DEFAULT 1,
        "profitSource" TEXT NOT NULL DEFAULT 'calculated',
        "estimatedCommissionKurus" INTEGER,
        "actualCommissionKurus" INTEGER,
        "outputVatKurus" INTEGER,
        "inputVatCreditKurus" INTEGER
      )
    `);
    await bufDDL(
      `CREATE UNIQUE INDEX IF NOT EXISTS "OrderFinanceSnapshot_platform_externalOrderId_key"
       ON "OrderFinanceSnapshot"("platform", "externalOrderId")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "OrderFinanceSnapshot_orderedAt_idx"
       ON "OrderFinanceSnapshot"("orderedAt")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "OrderFinanceSnapshot_statusKind_orderedAt_idx"
       ON "OrderFinanceSnapshot"("statusKind", "orderedAt")`
    );
    await ensureColumn(
      "OrderFinanceSnapshot",
      "profitSource",
      "TEXT NOT NULL DEFAULT 'calculated'"
    );
    await ensureColumn("OrderFinanceSnapshot", "estimatedCommissionKurus", "INTEGER");
    await ensureColumn("OrderFinanceSnapshot", "actualCommissionKurus", "INTEGER");
    // v38: KDV. Nullable ve VARSAYILANSIZ — eski satırlarda değer YOKTUR ve uydurulmaz.
    await ensureColumn("OrderFinanceSnapshot", "outputVatKurus", "INTEGER");
    await ensureColumn("OrderFinanceSnapshot", "inputVatCreditKurus", "INTEGER");
    // v54: Mikro ihracat ülkesi. Nullable, varsayılansız (yurt içi = null).
    await ensureColumn("OrderFinanceSnapshot", "microExportCountry", "TEXT");
    // v60: komisyon dışı gerçek kesinti toplamı (kuruş). Nullable, varsayılansız.
    await ensureColumn("OrderFinanceSnapshot", "actualFeesKurus", "INTEGER");
    await ensureColumn("OrderFinanceSnapshot", "cargoKurus", "INTEGER");
    // v61: iade edilen siparişin kargo zararı (net + içindeki KDV) ve yeniden hesap için kargo
    // bağlamı (JSON). Nullable, varsayılansız — eski satırlar boş kalır.
    await ensureColumn("OrderFinanceSnapshot", "returnLossKurus", "INTEGER");
    await ensureColumn("OrderFinanceSnapshot", "returnLossVatKurus", "INTEGER");
    await ensureColumn("OrderFinanceSnapshot", "cargoContext", "TEXT");
    // v62: gecikme bedeli (kuruş) ve gecikme bilgisi (JSON). Nullable, varsayılansız.
    await ensureColumn("OrderFinanceSnapshot", "penaltyKurus", "INTEGER");
    await ensureColumn("OrderFinanceSnapshot", "delayInfo", "TEXT");
    // v37: Sipariş KALEMLERİ. Sipariş düzeyi özet "hangi üründen kaç adet sattık" sorusunu
    // yanıtlamıyordu ve platform penceresi (30-60 gün) dolunca o bilgi kalıcı olarak kayboluyordu.
    // Tekilleştirme (platform, externalOrderId, lineIndex) → aynı sipariş tekrar işlenince çoğalmaz.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "OrderItemSnapshot" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL,
        "externalOrderId" TEXT NOT NULL,
        "lineIndex" INTEGER NOT NULL,
        "orderedAt" DATETIME NOT NULL,
        "productId" TEXT,
        "productName" TEXT NOT NULL,
        "quantity" INTEGER NOT NULL,
        "unitPriceKurus" INTEGER NOT NULL,
        "lineRevenueKurus" INTEGER NOT NULL,
        "statusKind" TEXT NOT NULL,
        "currency" TEXT NOT NULL DEFAULT 'TRY',
        "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "commissionRate" REAL,
        "vatRate" REAL,
        "dispatchDays" INTEGER
      )
    `);
    // v56: siparişte kesilen komisyon oranı (kesir). Nullable, varsayılansız — eski kalemlerde
    // değer YOKTUR ve uydurulmaz (o satırlar ilanın varsayılan oranıyla hesaplanmaya devam eder).
    await ensureColumn("OrderItemSnapshot", "commissionRate", "REAL");
    // v57: satırın satış KDV oranı ve kargoya verme süresi. Nullable; eski kalemlerde uydurulmaz.
    await ensureColumn("OrderItemSnapshot", "vatRate", "REAL");
    await ensureColumn("OrderItemSnapshot", "dispatchDays", "INTEGER");
    await bufDDL(
      `CREATE UNIQUE INDEX IF NOT EXISTS "OrderItemSnapshot_platform_externalOrderId_lineIndex_key"
       ON "OrderItemSnapshot"("platform", "externalOrderId", "lineIndex")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "OrderItemSnapshot_orderedAt_idx"
       ON "OrderItemSnapshot"("orderedAt")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "OrderItemSnapshot_productId_orderedAt_idx"
       ON "OrderItemSnapshot"("productId", "orderedAt")`
    );
    // v50: Siparişe özel maliyet — (platform, sipariş, satır) başına TEK kayıt.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "OrderLineCost" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL,
        "externalOrderId" TEXT NOT NULL,
        "lineKey" TEXT NOT NULL,
        "lineName" TEXT NOT NULL DEFAULT '',
        "costJson" TEXT NOT NULL,
        "desi" REAL,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(
      `CREATE UNIQUE INDEX IF NOT EXISTS "OrderLineCost_platform_externalOrderId_lineKey_key"
       ON "OrderLineCost"("platform", "externalOrderId", "lineKey")`
    );
    // v68: Özel hazırlık listeleri (fuar/stant) ve satırları.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "HazirlikListesi" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "ad" TEXT NOT NULL,
        "posOrani" REAL NOT NULL DEFAULT 3,
        "paketlemeJson" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(`CREATE INDEX IF NOT EXISTS "HazirlikListesi_createdAt_idx" ON "HazirlikListesi"("createdAt")`);
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "HazirlikKalemi" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "listeId" TEXT NOT NULL,
        "productId" TEXT,
        "ad" TEXT NOT NULL DEFAULT '',
        "imageUrl" TEXT,
        "filamentTypeId" TEXT,
        "filamentWeight" REAL,
        "printTimeHours" REAL,
        "wasteRate" REAL,
        "satisFiyati" REAL,
        "gerekenAdet" INTEGER NOT NULL DEFAULT 0,
        "hazirAdet" INTEGER NOT NULL DEFAULT 0,
        "sira" INTEGER NOT NULL DEFAULT 0,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(`CREATE INDEX IF NOT EXISTS "HazirlikKalemi_listeId_idx" ON "HazirlikKalemi"("listeId")`);
    // v73: Stantta yapılan satışlar.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "StantSatis" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "listeId" TEXT NOT NULL,
        "kalemId" TEXT NOT NULL,
        "ad" TEXT NOT NULL DEFAULT '',
        "adet" INTEGER NOT NULL DEFAULT 1,
        "birimFiyat" REAL NOT NULL,
        "odeme" TEXT NOT NULL DEFAULT 'nakit',
        "satisAniMs" REAL NOT NULL,
        "uretimMaliyeti" REAL NOT NULL DEFAULT 0,
        "filamentMaliyeti" REAL NOT NULL DEFAULT 0,
        "paketlemeMaliyeti" REAL NOT NULL DEFAULT 0,
        "maliyetBiliniyor" BOOLEAN NOT NULL DEFAULT false,
        "kdvOrani" REAL NOT NULL DEFAULT 20,
        "posOrani" REAL NOT NULL DEFAULT 0
      )
    `);
    await bufDDL(`CREATE INDEX IF NOT EXISTS "StantSatis_listeId_satisAniMs_idx" ON "StantSatis"("listeId", "satisAniMs")`);
    await bufDDL(`CREATE INDEX IF NOT EXISTS "StantSatis_kalemId_idx" ON "StantSatis"("kalemId")`);
    // v65: Siparişin gerçekte ÇIKTIĞI kargo desisi (elle girilen, Shopify) — sipariş başına tek kayıt.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "OrderCargoDesi" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL,
        "externalOrderId" TEXT NOT NULL,
        "desi" REAL NOT NULL,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(
      `CREATE UNIQUE INDEX IF NOT EXISTS "OrderCargoDesi_platform_externalOrderId_key"
       ON "OrderCargoDesi"("platform", "externalOrderId")`
    );
    // v51: Elle ürün bağı — eşleşmeyen satır ADI (platform başına) → ürün. Tek kayıt/ad.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "OrderLineLink" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL,
        "lineKey" TEXT NOT NULL,
        "lineName" TEXT NOT NULL DEFAULT '',
        "productId" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(
      `CREATE UNIQUE INDEX IF NOT EXISTS "OrderLineLink_platform_lineKey_key"
       ON "OrderLineLink"("platform", "lineKey")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "OrderLineLink_productId_idx"
       ON "OrderLineLink"("productId")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "OrderItemSnapshot_statusKind_orderedAt_idx"
       ON "OrderItemSnapshot"("statusKind", "orderedAt")`
    );
    // v34: Pazaryeri finans hareketi ana sipariş hattından ayrı senkronlanır. Böylece
    // Siparişler ekranı hiçbir zaman settlement API'sini beklemez.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "PlatformOrderFinancial" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL,
        "externalOrderId" TEXT NOT NULL,
        "orderNumber" TEXT NOT NULL,
        "grossRevenueKurus" INTEGER NOT NULL,
        "commissionKurus" INTEGER NOT NULL,
        "sellerRevenueKurus" INTEGER NOT NULL,
        "transactionCount" INTEGER NOT NULL DEFAULT 0,
        "sourceUpdatedAt" DATETIME,
        "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "serviceFeeKurus" INTEGER,
        "paymentFeeKurus" INTEGER,
        "cargoKurus" INTEGER,
        "stoppageKurus" INTEGER,
        "platformDiscountKurus" INTEGER,
        "returnCargoKurus" INTEGER,
        "chargedDesi" REAL,
        "parcelNo" TEXT
      )
    `);
    // v58: komisyon dışındaki gerçek kesintiler. Nullable, varsayılansız (boş = bilinmiyor).
    await ensureColumn("PlatformOrderFinancial", "serviceFeeKurus", "INTEGER");
    await ensureColumn("PlatformOrderFinancial", "paymentFeeKurus", "INTEGER");
    await ensureColumn("PlatformOrderFinancial", "cargoKurus", "INTEGER");
    await ensureColumn("PlatformOrderFinancial", "stoppageKurus", "INTEGER");
    await ensureColumn("PlatformOrderFinancial", "platformDiscountKurus", "INTEGER");
    // v61: iade edilen siparişin gerçek DÖNÜŞ kargosu (Trendyol iade kargo faturası / Hepsiburada
    // ikinci kargo kaydı). Nullable — boş = kayıt yok, tahmin geçerli.
    await ensureColumn("PlatformOrderFinancial", "returnCargoKurus", "INTEGER");
    // v62: pazaryerinin kestiği desi (fazla desi itirazı için). Nullable.
    await ensureColumn("PlatformOrderFinancial", "chargedDesi", "REAL");
    await ensureColumn("PlatformOrderFinancial", "parcelNo", "TEXT");
    await bufDDL(
      `CREATE UNIQUE INDEX IF NOT EXISTS "PlatformOrderFinancial_platform_externalOrderId_key"
       ON "PlatformOrderFinancial"("platform", "externalOrderId")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "PlatformOrderFinancial_platform_orderNumber_idx"
       ON "PlatformOrderFinancial"("platform", "orderNumber")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "PlatformOrderFinancial_platform_syncedAt_idx"
       ON "PlatformOrderFinancial"("platform", "syncedAt")`
    );
    // v33: Manuel sipariş, kalem + hesap snapshot'ıyla tek atomik satırdır.
    // OrderFinanceSnapshot'a kopyalanmaz; aylık finans iki kaynağı çift saymadan birleştirir.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "ManualOrder" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "orderNumber" TEXT NOT NULL,
        "mode" TEXT NOT NULL,
        "orderedAt" DATETIME NOT NULL,
        "statusKind" TEXT NOT NULL DEFAULT 'processing',
        "customerName" TEXT,
        "currency" TEXT NOT NULL DEFAULT 'TRY',
        "revenueKurus" INTEGER NOT NULL,
        "netRevenueKurus" INTEGER NOT NULL,
        "totalCostKurus" INTEGER NOT NULL,
        "inputVatCreditKurus" INTEGER NOT NULL,
        "profitKurus" INTEGER,
        "profitPartial" BOOLEAN NOT NULL DEFAULT false,
        "itemsJson" TEXT NOT NULL,
        "breakdownJson" TEXT NOT NULL,
        "calculationVersion" INTEGER NOT NULL DEFAULT 1,
        "note" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(
      `CREATE UNIQUE INDEX IF NOT EXISTS "ManualOrder_orderNumber_key"
       ON "ManualOrder"("orderNumber")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "ManualOrder_orderedAt_idx"
       ON "ManualOrder"("orderedAt")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "ManualOrder_statusKind_orderedAt_idx"
       ON "ManualOrder"("statusKind", "orderedAt")`
    );
    // CostTemplate KALDIRILDI (arayüzü hiç yoktu, motor okumuyordu). Yeni kurulumlarda tablo
    // yaratılmaz; mevcut veritabanlarında boş tablo kalır — düşürmek SQLite'ta tablo yeniden
    // kurmayı gerektirir ve hiçbir kazancı yoktur.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "PriceHistory" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "productId" TEXT NOT NULL,
        "oldPrice" REAL NOT NULL,
        "newPrice" REAL NOT NULL,
        "changeSource" TEXT NOT NULL,
        "changedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "note" TEXT
      )
    `);

    // İfade indeksi Prisma şemasında tanımlanamıyor. Tarihleri yerinde dönüştürmeden
    // hem eski SQLite kayıtlarını hem de ISO tarihli hareketleri aynı sırada oku.
    await bufDDL(`CREATE INDEX IF NOT EXISTS "PriceHistory_product_time_id_idx"
      ON "PriceHistory"("productId", ${FIYAT_ZAMANI}, "id")`);

    // Filament makara envanteri + kullanım kaydı (v0.12)
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "FilamentSpool" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "material" TEXT NOT NULL DEFAULT 'PLA',
        "colorName" TEXT,
        "colorHex" TEXT NOT NULL DEFAULT '#9ca3af',
        "brand" TEXT,
        "totalGrams" REAL NOT NULL DEFAULT 1000,
        "remainingGrams" REAL NOT NULL DEFAULT 1000,
        "spoolCost" REAL,
        "reorderGrams" REAL NOT NULL DEFAULT 200,
        "vendorUrl" TEXT,
        "colorKey" TEXT,
        "openedAt" DATETIME,
        "isActive" BOOLEAN NOT NULL DEFAULT true,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // v37: MEVCUT veritabanları için (CREATE TABLE IF NOT EXISTS onlara dokunmaz).
    // İkisi de NULLABLE — NOT NULL olsaydı varsayılan zorunlu olur ve telefonun elle yazılmış
    // INSERT kolon listesi yüzünden telefondan makara ekleme kırılırdı.
    await ensureColumn("FilamentSpool", "colorKey", "TEXT");
    await ensureColumn("FilamentSpool", "openedAt", "DATETIME");
    await bufDDL(`
      CREATE INDEX IF NOT EXISTS "FilamentSpool_material_colorKey_idx"
        ON "FilamentSpool"("material", "colorKey")
    `);
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "FilamentUsage" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "spoolId" TEXT NOT NULL,
        "productId" TEXT,
        "productName" TEXT,
        "grams" REAL NOT NULL,
        "note" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(`
      CREATE INDEX IF NOT EXISTS "FilamentUsage_spoolId_idx" ON "FilamentUsage"("spoolId")
    `);

    // Varyant grubu — aynı ürünün renk/boy seçeneklerini tek genel başlık altında toplar (v0.14)
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "VariantGroup" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Ensure new columns on existing tables
    await ensureColumn("Product", "trendyolId", "TEXT");
    await ensureColumn("Product", "source", "TEXT NOT NULL DEFAULT 'manual'");
    await ensureColumn("Product", "createdAt", "DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP");
    await ensureColumn("Product", "updatedAt", "DATETIME");
    // İfade indeksi Prisma şemasında tanımlanamıyor. Stok sorgusuyla aynı ifadeyi kullan.
    await bufDDL(`CREATE INDEX IF NOT EXISTS "Product_stockTime_id_idx" ON "Product"(${STOK_ZAMANI}, "id")`);
    await bufDDL(`CREATE TABLE IF NOT EXISTS "StockOperation" (
      "id" TEXT NOT NULL PRIMARY KEY,
      "productId" TEXT NOT NULL,
      "kind" TEXT NOT NULL,
      "amount" INTEGER NOT NULL,
      "applied" BOOLEAN NOT NULL DEFAULT false,
      "createdAtMs" REAL NOT NULL
    )`);
    await bufDDL(`CREATE INDEX IF NOT EXISTS "StockOperation_createdAtMs_idx" ON "StockOperation"("createdAtMs")`);
    await ensureColumn("Product", "desi", "REAL");
    await ensureColumn("Product", "weight", "REAL");
    await ensureColumn("Product", "listPrice", "REAL");
    await ensureColumn("Product", "isActive", "BOOLEAN NOT NULL DEFAULT true");
    await ensureColumn("Product", "imageUrl", "TEXT");
    await ensureColumn("Product", "commissionRate", "REAL");
    await ensureColumn("Product", "commissionSource", "TEXT");
    await ensureColumn("Product", "commissionUpdatedAt", "DATETIME");
    await ensureColumn("Product", "productMainId", "TEXT");
    await ensureColumn("Product", "hidden", "BOOLEAN NOT NULL DEFAULT false");
    await ensureColumn("Product", "parentProductId", "TEXT"); // legacy (v13) — migration kaynağı, artık kullanılmıyor
    await ensureColumn("Product", "variantLabel", "TEXT");
    await ensureColumn("Product", "alias", "TEXT");
    await ensureColumn("Product", "madeToOrder", "BOOLEAN NOT NULL DEFAULT false");
    await ensureColumn("Product", "imageManual", "BOOLEAN NOT NULL DEFAULT false");
    await ensureColumn("Product", "variantGroupId", "TEXT");
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "Product_variantGroupId_idx" ON "Product"("variantGroupId")`
    );
    // Varyant grubu model paylaşımı (v0.19.62): açıksa yüklenen dosya tüm varyantlara fan-out edilir.
    await ensureColumn("VariantGroup", "shareModels", "BOOLEAN NOT NULL DEFAULT false");

    // CargoRule platform alanı (Trendyol/Shopify ayrı baremi)
    await ensureColumn("CargoRule", "platform", "TEXT");
    await ensureColumn("CargoRule", "vatIncluded", "BOOLEAN NOT NULL DEFAULT true");
    // Eski kurallar (platform yok) Trendyol baremiydi — Shopify'a bulaşmasın diye
    // platform'u 'trendyol' olarak işaretle. platform dolu olanlar etkilenmez.
    // CHECKPOINT: canlı UPDATE, tamponlanan CargoRule.platform/vatIncluded ALTER'larına
    // bağımlı → önce tamponu boşalt (kolonlar primary'de var olsun).
    await flushSchemaBuffer();
    // v64: TEK SEFERLİK. Eskiden her sürüm artışında koşuyordu: kullanıcının sonradan eklediği
    // platformsuz kural Trendyol'a taşınıp Shopify siparişleri kargosuz kalıyordu, adında "TEX"
    // geçen her kural da zorla "KDV hariç" yapılıyordu (denetim, 23 Kas 2026).
    if (
      (await tableExists("CargoRule")) &&
      (await prisma.appSetting.findUnique({ where: { key: KARGO_PLATFORM_GOCU_ANAHTARI } })) == null
    ) {
      await prisma.$executeRawUnsafe(
        `UPDATE "CargoRule" SET "platform" = 'trendyol' WHERE "platform" IS NULL`
      );
      await prisma.$executeRawUnsafe(
        `UPDATE "CargoRule"
            SET "vatIncluded" = false
          WHERE ("cargoProvider" LIKE '%TEX%' OR "name" LIKE '%TEX%')`
      );
      await prisma.appSetting.upsert({
        where: { key: KARGO_PLATFORM_GOCU_ANAHTARI },
        create: { key: KARGO_PLATFORM_GOCU_ANAHTARI, value: "1" },
        update: { value: "1" },
      });
    }

    // ExpenseRule platform alanı. NOT: backfill YOK — null = tüm platformlar
    // (KDV gibi giderler her platforma uygulanır). Kullanıcı platform-spesifik
    // giderleri (Platform Hizmet Bedeli) manuel olarak Trendyol'a atar.
    await ensureColumn("ExpenseRule", "platform", "TEXT");

    // New ProductCost columns
    await ensureColumn("ProductCost", "filamentTypeId", "TEXT");
    await ensureColumn("ProductCost", "filamentWeight", "REAL");
    await ensureColumn("ProductCost", "printTimeHours", "REAL");
    await ensureColumn("ProductCost", "wasteRate", "REAL");
    await ensureColumn("ProductCost", "packagingPoset", "REAL");
    await ensureColumn("ProductCost", "packagingNaylon", "REAL");
    await ensureColumn("ProductCost", "packagingBant", "REAL");
    await ensureColumn("ProductCost", "packagingKart", "REAL");
    // Seçim bazlı paketleme (fiyat Maliyet Ayarları'ndan dinamik çekilir)
    await ensureColumn("ProductCost", "packagingOptionId", "TEXT");
    await ensureColumn("ProductCost", "nylonLevel", "TEXT");
    await ensureColumn("ProductCost", "tapeUsed", "BOOLEAN");
    // v50: Çoklu filament — boş = tek filament (eski davranış, eski sürümler etkilenmez).
    await ensureColumn("ProductCost", "ekFilamentlerJson", "TEXT");

    // Listing tablosu — 3 platform için ayrı satış kaydı
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "Listing" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "productId" TEXT NOT NULL,
        "platform" TEXT NOT NULL,
        "externalId" TEXT,
        "externalSku" TEXT,
        "barcode" TEXT,
        "salePrice" REAL NOT NULL DEFAULT 0,
        "listPrice" REAL,
        "stock" INTEGER NOT NULL DEFAULT 0,
        "commissionRate" REAL,
        "commissionFixed" REAL,
        "cargoCost" REAL,
        "dispatchDays" INTEGER,
        "vatRate" REAL,
        "isActive" BOOLEAN NOT NULL DEFAULT true,
        "lastSyncedAt" DATETIME,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE CASCADE
      )
    `);
    // v59: kargoya verme süresi + ilanın KDV oranı (Hepsiburada). Nullable; boş = bilinmiyor.
    await ensureColumn("Listing", "dispatchDays", "INTEGER");
    await ensureColumn("Listing", "vatRate", "REAL");
    await bufDDL(`
      CREATE UNIQUE INDEX IF NOT EXISTS "Listing_productId_platform_key" ON "Listing"("productId", "platform")
    `);
    await bufDDL(`
      CREATE INDEX IF NOT EXISTS "Listing_platform_isActive_idx" ON "Listing"("platform", "isActive")
    `);
    await bufDDL(`
      CREATE INDEX IF NOT EXISTS "Listing_externalId_idx" ON "Listing"("externalId")
    `);
    await ensureColumn("Listing", "barcode", "TEXT");
    await bufDDL(`CREATE INDEX IF NOT EXISTS "Product_sku_idx" ON "Product"("sku")`);
    await bufDDL(`CREATE INDEX IF NOT EXISTS "Product_name_idx" ON "Product"("name")`);
    await bufDDL(`CREATE INDEX IF NOT EXISTS "Listing_externalSku_idx" ON "Listing"("externalSku")`);
    await bufDDL(`CREATE INDEX IF NOT EXISTS "Listing_barcode_idx" ON "Listing"("barcode")`);

    // UnmatchedListing — Shopify ana ürününe bağlanmamış Trendyol/HB ürünleri
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "UnmatchedListing" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL,
        "externalId" TEXT,
        "externalSku" TEXT,
        "barcode" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "categoryName" TEXT,
        "price" REAL NOT NULL DEFAULT 0,
        "stock" INTEGER NOT NULL DEFAULT 0,
        "imageUrl" TEXT,
        "lastSeenAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(`
      CREATE UNIQUE INDEX IF NOT EXISTS "UnmatchedListing_platform_externalId_key" ON "UnmatchedListing"("platform", "externalId")
    `);
    await bufDDL(`
      CREATE INDEX IF NOT EXISTS "UnmatchedListing_platform_barcode_idx" ON "UnmatchedListing"("platform", "barcode")
    `);

    // 3D yazıcı bağlantıları (v0.15) — Moonraker (Elegoo/Snapmaker) + Bambu
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "PrinterConfig" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "brand" TEXT NOT NULL,
        "model" TEXT,
        "type" TEXT NOT NULL DEFAULT 'moonraker',
        "host" TEXT NOT NULL,
        "port" INTEGER NOT NULL DEFAULT 7125,
        "accent" TEXT,
        "accessCode" TEXT,
        "serial" TEXT,
        "enabled" BOOLEAN NOT NULL DEFAULT true,
        "sortOrder" INTEGER NOT NULL DEFAULT 0,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "PrintFileProduct" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "printerConfigId" TEXT NOT NULL,
        "filename" TEXT NOT NULL,
        "productId" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await bufDDL(
      `CREATE UNIQUE INDEX IF NOT EXISTS "PrintFileProduct_printerConfigId_filename_key" ON "PrintFileProduct"("printerConfigId", "filename")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "PrintFileProduct_productId_idx" ON "PrintFileProduct"("productId")`
    );

    // Ürün baskı modelleri (v0.16) — ürün+yazıcı başına dilimlenmiş dosyalar (v0.17: çoklu parça)
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "ProductModelFile" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "productId" TEXT NOT NULL,
        "printerConfigId" TEXT NOT NULL,
        "label" TEXT,
        "originalName" TEXT NOT NULL,
        "storedPath" TEXT NOT NULL,
        "fileType" TEXT NOT NULL,
        "sizeBytes" INTEGER NOT NULL DEFAULT 0,
        "gramaj" REAL,
        "estPrintMin" INTEGER,
        "sortOrder" INTEGER NOT NULL DEFAULT 0,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // v0.17: çoklu parça → eski (product+printer) TEKİL index'ini kaldır + yeni kolonlar
    await prisma.$executeRawUnsafe(`DROP INDEX IF EXISTS "ProductModelFile_productId_printerConfigId_key"`);
    await ensureColumn("ProductModelFile", "label", "TEXT");
    await ensureColumn("ProductModelFile", "sortOrder", "INTEGER NOT NULL DEFAULT 0");
    await ensureColumn("ProductModelFile", "r2Key", "TEXT"); // v25: Cloudflare R2 nesne anahtarı
    // v28: dosya metası bir kez parse edilip saklanır (SlotStep R2 indirmesi + baskıda senkron unzip biter)
    await ensureColumn("ProductModelFile", "colorsJson", "TEXT");
    await ensureColumn("ProductModelFile", "sliced", "BOOLEAN");
    await ensureColumn("ProductModelFile", "plateJson", "TEXT");
    await ensureColumn("ProductModelFile", "contentMd5", "TEXT"); // v30: içerik kimliği (reuse)
    // v47: parça başına KAYNAK MODEL (görüntüleme için; baskıya gönderilmez).
    await ensureColumn("ProductModelFile", "meshR2Key", "TEXT");
    await ensureColumn("ProductModelFile", "meshName", "TEXT");
    await ensureColumn("ProductModelFile", "meshType", "TEXT");
    await ensureColumn("ProductModelFile", "meshSizeBytes", "INTEGER");
    // v29: dilimleyici önizleme görseli (Özel Baskılar arşivi).
    //
    // ⚠️ BU SATIR HEP EN SONDA KALMALI — bu tabloya yeni kolon eklersen ÜSTÜNE ekle.
    // Görsel büyük (toplam 24 MB) ve SQLite, bir kolonu okumak için ondan önceki bütün baytları
    // geçer. Görsel satırın ortasında kalırsa arkasındaki her kolonu okuyan sorgu, baktığı her
    // satırda görselin tamamını okur (19 Kas 2026: eşleştirme sorgusu 40 sn, uygulama kullanılamaz).
    // Bu sıra yalnız YENİ kurulan veritabanını korur; var olan veritabanında yeni kolon yine
    // sona eklenir — onu açılıştaki bakım düzeltir (bkz. lib/buyuk-kolon-sonda.ts).
    // v63: kolon artık YAZILMIYOR (görsel `ProductModelFileThumb`'ta). Eski sürüm cihazlar hâlâ
    // yazabildiği için duruyor; oraya düşeni açılış bakımı yeni tabloya taşır (lib/model-gorseli.ts).
    await ensureColumn("ProductModelFile", "thumbnail", "TEXT");
    // v63: önizleme görseli kendi tablosunda — satır = tek görsel, "var mı" PK dizininden okunur.
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "ProductModelFileThumb" (
        "fileId" TEXT NOT NULL PRIMARY KEY,
        "thumbnail" TEXT NOT NULL
      )
    `);
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "ProductModelFile_productId_printerConfigId_idx" ON "ProductModelFile"("productId", "printerConfigId")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "ProductModelFile_printerConfigId_idx" ON "ProductModelFile"("printerConfigId")`
    );

    // Telefon relay'i (v0.17) — yazıcı durum snapshot'ı + uzaktan komut kuyruğu
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "PrinterSnapshot" (
        "printerConfigId" TEXT NOT NULL PRIMARY KEY,
        "name" TEXT NOT NULL,
        "brand" TEXT NOT NULL,
        "status" TEXT NOT NULL,
        "online" BOOLEAN NOT NULL DEFAULT false,
        "productName" TEXT,
        "productImage" TEXT,
        "progress" REAL NOT NULL DEFAULT 0,
        "nozzle" INTEGER NOT NULL DEFAULT 0,
        "bed" INTEGER NOT NULL DEFAULT 0,
        "currentFilename" TEXT,
        "etaSec" INTEGER,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // v23: baskı bitti/hata bildirimi için hata-nedeni kolonu (mevcut kurulumlara)
    await ensureColumn("PrinterSnapshot", "statusMessage", "TEXT");
    // v48: telefonun yazıcı ekranı için ayrıntı (JSON — src/core/printer-detail.ts)
    await ensureColumn("PrinterSnapshot", "detail", "TEXT");
    /**
     * v48: TELEFONDAN KAMERA. Telefon yazıcıya ulaşamaz; `wantedUntilMs`'i ileri yazar, LAN'daki
     * masaüstü kareyi R2'ye koyup imzalı adresini buraya yazar (src/core/printers/camera-relay.ts).
     * Zamanlar EPOCH-MS SAYI: iki cihaz da aynı biçimi yazsın, tarih metni/sayı karışıklığı
     * (bkz. sqlite-date.ts) bu tabloda hiç doğmasın.
     */
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "PrinterCamera" (
        "printerConfigId" TEXT NOT NULL PRIMARY KEY,
        "wantedUntilMs" REAL NOT NULL DEFAULT 0,
        "owner" TEXT,
        "ownerAtMs" REAL,
        "frameUrl" TEXT,
        "frameAtMs" REAL,
        "error" TEXT,
        "updatedAtMs" REAL
      )
    `);
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "PrinterStatusSample" (
        "printerConfigId" TEXT NOT NULL,
        "bucketMs" REAL NOT NULL,
        "status" TEXT NOT NULL,
        PRIMARY KEY ("printerConfigId", "bucketMs")
      )
    `);
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "PrinterStatusSample_bucketMs_idx" ON "PrinterStatusSample"("bucketMs")`
    );
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "PrintCommand" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "printerConfigId" TEXT NOT NULL,
        "action" TEXT NOT NULL,
        "modelFileId" TEXT,
        "param" TEXT,
        "claimToken" TEXT,
        "leaseUntilMs" REAL,
        "status" TEXT NOT NULL DEFAULT 'pending',
        "error" TEXT,
        "source" TEXT,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "processedAt" DATETIME
      )
    `);
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "PrintCommand_status_idx" ON "PrintCommand"("status")`
    );
    // v53: telefondan parça iptali — `exclude` komutunun parça adı.
    await ensureColumn("PrintCommand", "param", "TEXT");
    await ensureColumn("PrintCommand", "claimToken", "TEXT");
    await ensureColumn("PrintCommand", "leaseUntilMs", "REAL");
    // Tüm komut geçmişini çoğaltma. Üç saniyelik kontrol için gerekli alanlar
    // yalnız işlem sürdüğü sürece bu indekste bulunur.
    await bufDDL(`CREATE INDEX IF NOT EXISTS "PrintCommand_active_idx"
      ON "PrintCommand"("status", "createdAt", "leaseUntilMs") WHERE ${AKTIF_KOMUT}`);
    // v55: telefondan kargo etiketi (bkz. lib/etiket/telefon-istekleri).
    // v67: entegrasyon bilgilerinin ortak şifreli kopyası (bkz. lib/ortak-kimlik-deposu).
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "IntegrationSecret" (
        "name" TEXT NOT NULL PRIMARY KEY,
        "payload" TEXT NOT NULL,
        "updatedAtMs" REAL NOT NULL,
        "updatedBy" TEXT
      )
    `);
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "LabelPrintRequest" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL,
        "orderNumber" TEXT NOT NULL,
        "labelKey" TEXT NOT NULL,
        "trackingNumber" TEXT,
        "packageNumber" TEXT,
        "status" TEXT NOT NULL DEFAULT 'pending',
        "error" TEXT,
        "source" TEXT,
        "printedBy" TEXT,
        "createdAtMs" REAL NOT NULL,
        "processedAtMs" REAL
      )
    `);
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "LabelPrintRequest_status_idx" ON "LabelPrintRequest"("status")`
    );
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "LabelPrintRequest_labelKey_idx" ON "LabelPrintRequest"("labelKey")`
    );
    // v66: uygulamadan açılan kargo gönderisi (bkz. lib/kargo/kargo-gonderileri).
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "CargoShipment" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL,
        "externalOrderId" TEXT NOT NULL,
        "orderNumber" TEXT NOT NULL,
        "carrier" TEXT NOT NULL,
        "environment" TEXT NOT NULL,
        "kind" TEXT NOT NULL DEFAULT 'STD',
        "barcode" TEXT NOT NULL,
        "status" TEXT NOT NULL DEFAULT 'olusturuldu',
        "statusText" TEXT,
        "carrierStatus" TEXT,
        "lastEventAtMs" REAL,
        "lastCheckedAtMs" REAL,
        "shopifyFulfillmentId" TEXT,
        "shopifyShippedAtMs" REAL,
        "shopifyDeliveredAtMs" REAL,
        "shopifyError" TEXT,
        "createdAtMs" REAL NOT NULL,
        "updatedAtMs" REAL NOT NULL,
        "cancelledAtMs" REAL,
        "eventsJson" TEXT
      )
    `);
    await bufDDL(`CREATE UNIQUE INDEX IF NOT EXISTS "CargoShipment_barcode_key" ON "CargoShipment"("barcode")`);
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "CargoShipment_platform_externalOrderId_idx" ON "CargoShipment"("platform", "externalOrderId")`
    );
    await bufDDL(`CREATE INDEX IF NOT EXISTS "CargoShipment_status_idx" ON "CargoShipment"("status")`);

    // Kalıcı bildirimler (v21) — olay-anı uyarıları (stoğu biten/sipariş-üzerine ürüne sipariş).
    // id = tekilleştirme anahtarı (createMany skipDuplicates ile tekrar yazılmaz).
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "Notification" (
        "id" TEXT NOT NULL PRIMARY KEY,
        "type" TEXT NOT NULL,
        "severity" TEXT NOT NULL,
        "title" TEXT NOT NULL,
        "body" TEXT NOT NULL,
        "href" TEXT NOT NULL,
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "acknowledgedAt" DATETIME
      )
    `);
    await bufDDL(
      `CREATE INDEX IF NOT EXISTS "Notification_acknowledgedAt_idx" ON "Notification"("acknowledgedAt")`
    );

    // v26: Expo push token'ları (mobil yazar, masaüstü relay'i baskı bitince push gönderir)
    await bufDDL(`
      CREATE TABLE IF NOT EXISTS "PushToken" (
        "token" TEXT NOT NULL PRIMARY KEY,
        "platform" TEXT NOT NULL DEFAULT '',
        "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // v49: cihaz başına bildirim tercihi. Hepsi NULLABLE/varsayılanlı: eski telefon sürümleri
    // yalnız (token, platform, createdAt, updatedAt) yazıyor.
    await ensureColumn("PushToken", "cihazId", "TEXT");
    await ensureColumn("PushToken", "cihazAdi", "TEXT");
    await ensureColumn("PushToken", "kapali", "TEXT NOT NULL DEFAULT ''");

    // CHECKPOINT: kalan tampon (CargoRule sonrası CREATE/ALTER'lar) primary'ye yazılsın,
    // sonra buffer modunu KAPAT → guarded migration'lar + sürüm damgası canlı prisma ile.
    await flushSchemaBuffer();
    _bufferMode = false;

    await cleanupPdfCommissionRules();
    await migrateTrendyolProductsToListings();
    await migrateParentVariantsToGroups();
    // v43: TEX kargo tarifesi 1 Ağu 2026 zammı — eskiler validTo ile kapanır, yeniler validFrom ile başlar.
    await migrateTexTariff2026Agustos();
    // v44: TEX sınır boşluğu — eski tarifenin kapanışı .000 idi, yeni tarife .000'da başlıyordu;
    // aradaki 999 ms'ye düşen siparişe hiçbir kural uymuyordu. Kapanış .999'a çekiliyor.
    await fixTexSinirBoslugu();
    // v40: karışık tipli tarih damgalarını tek biçime çek (Raporlar'daki kayıp siparişler).
    const tarihOnarimiTamam = await normalizeDateColumns();

    // Şema sürümünü damgala → sonraki açılışlar fast-path'ten anında döner.
    // MONOTONİK: depodaki damga sayısal olarak DAHA BÜYÜKSE üzerine yazma. Kullanıcının Windows'u
    // ve Mac'i AYNI bulut veritabanını kullanıyor; biri v37'ye geçip diğeri v36'da kalırsa damga
    // sürekli ileri-geri yazılır ve İKİ makine de her açılışta tam şema taraması + kilit beklemesi
    // yapar (veri bozulmaz, ama açılış yavaşlar). Bu koşulla yalnız geride kalan makine yeniden
    // göç koşar; güncel makine fast-path'te kalır.
    //
    // ⚠️ SÜRÜM HER HÂLÜKÂRDA DAMGALANIR — tarih onarımı başarısız olsa bile.
    //
    // Bir tur bunu "onarım başarısızsa damgalama" diye yazdım ve uygulamayı KULLANILAMAZ hale
    // getirdi: onarımın introspection sorgusu geçersiz SQL üretiyordu, sürüm hiç damgalanmadı
    // ve her açılış tam şema göçünü baştan koştu — ölçülen 205 SANİYE, her istek onu bekliyor.
    // Ders: isteğe bağlı bir bakım adımının başarısızlığı, zorunlu hızlı yolu ASLA bloklamamalı.
    //
    // Onarım atlanırsa rapor doğruluğu bozulmaz: okuma tarafı zaten tip-bağımsız (`dbEpochMs`),
    // bu yüzden onarım "ikinci emniyet kemeri". Başarısızlık perf.log'a düşer ve bir sonraki
    // SÜRÜM yükseltmesinde yeniden denenir.
    if (!tarihOnarimiTamam) {
      logPerf("tarih onarımı atlandı (sürüm yine damgalandı — okuma tarafı tip-bağımsız)");
    }
    await prisma.$executeRawUnsafe(
      `INSERT INTO AppSetting (key, value) VALUES ('schemaVersion', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE CAST(excluded.value AS INTEGER) >= CAST(AppSetting.value AS INTEGER)`,
      CURRENT_SCHEMA_VERSION
    );
    // Yerel işaretçiyi yaz → bu cihazda sonraki kontroller ağa hiç gitmez.
    writeLocalSchemaMarker();
    // Kilidi bırak (biz tuttuysak). Hata olursa kilit bayatlayıp devralınır.
    await releaseSchemaLock();
    logPerf(`ensureRuntimeSchema FULL setup (${Date.now() - __t0}ms)`);
  })();

  schemaReady = attempt;
  // İlk deneme geçici ağ/DB hatasıyla reddedilirse aynı rejected Promise'i süreç boyunca
  // zehirli halde tutma. Eşitlik kontrolü, daha yeni concurrent denemeyi yanlışlıkla silmez.
  void attempt.catch(() => {
    if (schemaReady === attempt) schemaReady = null;
    // Kurulum yarıda hata verdiyse kilidi bırak (yalnızca bizim tuttuğumuz silinir).
    void releaseSchemaLock();
  });
  return attempt;
}
