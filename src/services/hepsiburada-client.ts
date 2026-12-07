/**
 * Hepsiburada Marketplace API istemcisi.
 *
 * Auth (DOĞRULANDI, 2026-06 test hesabıyla canlı): HTTP Basic Auth = base64(merchantId:secretKey)
 * + ZORUNLU `User-Agent: <developerUsername>` header. merchantId ayrıca path param.
 * Ortam: "test" (SIT) veya "prod" (canlı) — host'lar buna göre seçilir.
 *
 * Kanonik bilgi: docs/hepsiburada/ (README/test-certification/business-rules-faq).
 */
import { hbPaketSorgusu, hbTalepSayfasi, type HbTalepTuru } from "@/core/hb-siparis";

export type HbEnvironment = "test" | "prod";

export interface HepsiburadaCredentials {
  merchantId: string;
  secretKey: string;
  developerUsername: string;
  environment: HbEnvironment;
}

export interface HepsiburadaListing {
  merchantSku?: string;
  hepsiburadaSku?: string;
  listingId?: string;
  sku?: string;
  barcode?: string;
  productBarcode?: string;
  productName?: string;
  productId?: string;
  price?: number;
  availableStock?: number;
  stock?: number;
  images?: Array<string | { url?: string }>;
  image?: string;
  [k: string]: unknown;
}

export interface HepsiburadaOrderItem {
  merchantSku?: string;
  sku?: string;
  barcode?: string;
  productName?: string;
  quantity?: number;
  totalPrice?: number | { amount?: number };
  price?: number | { amount?: number };
  [k: string]: unknown;
}

export interface HepsiburadaOrder {
  orderNumber?: string;
  id?: string;
  status?: string;
  orderDate?: string | number;
  items?: HepsiburadaOrderItem[];
  details?: HepsiburadaOrderItem[];
  [k: string]: unknown;
}

/** Ortam bazlı host'lar. test = SIT (-sit), prod = canlı. (README §0) */
export function hepsiburadaHosts(env: HbEnvironment) {
  return env === "prod"
    ? {
        oms: "https://oms-external.hepsiburada.com",
        omsStub: "https://oms-external.hepsiburada.com", // canlıda test sipariş üretimi yok
        listing: "https://listing-external.hepsiburada.com",
        mpop: "https://mpop.hepsiburada.com",
        finance: "https://mpfinance-external.hepsiburada.com", // muhasebe kayıtları (DOĞRULANDI canlı)
      }
    : {
        oms: "https://oms-external-sit.hepsiburada.com",
        omsStub: "https://oms-stub-external-sit.hepsiburada.com", // sadece TEST sipariş üretimi (DOĞRULANDI)
        listing: "https://listing-external-sit.hepsiburada.com", // DOĞRULANDI
        mpop: "https://mpop-sit.hepsiburada.com",
        finance: "https://mpfinance-external-sit.hepsiburada.com",
      };
}

export class HepsiburadaApiError extends Error {
  constructor(public readonly status: number, message: string, public readonly details?: unknown) {
    super(message);
    this.name = "HepsiburadaApiError";
  }
}

/**
 * İptal mi iade mi — iki ayrı liste, aynı deneme mantığı. Aday yollar ve "yol yok" kuralı
 * telefonla ORTAK çekirdekte (`core/hb-siparis.ts`): doğrulanan yol tek yerde güncellensin.
 */
export type HbClaimKind = HbTalepTuru;

/**
 * Kapanmış siparişlerin detay belleği (süreç ömrü boyunca).
 *
 * Teslim edilmiş / iptal / iade bir siparişin kalemleri ve tutarları BİR DAHA DEĞİŞMEZ; buna
 * rağmen her yenilemede hepsi tek tek yeniden indiriliyordu. Anahtar ortam + mağaza + sipariş
 * numarası: farklı hesap ya da test/canlı geçişinde birbirine karışmaz. Yalnız çağıran
 * "bu sipariş kapandı" dediğinde (reuseCached) kullanılır — hareketli siparişler hep canlı çekilir.
 */
const HB_ORDER_DETAIL_CACHE_MAX = 4000;
/**
 * Süre sınırı: kapanmış sipariş de sonradan DEĞİŞEBİLİR (fiyat düzeltmesi, kısmi iade sonrası
 * kalem güncellemesi). Süresiz hatırlanınca "Yenile"ye kaç kez basılırsa basılsın uygulama eski
 * tutarı ve tarihi göstermeye devam ediyordu — düzelmesi için uygulamayı kapatmak gerekiyordu.
 */
const HB_ORDER_DETAIL_CACHE_TTL_MS = 30 * 60_000;
const hbOrderDetailCache = new Map<string, { at: number; detail: unknown }>();

/** Tek bir Hepsiburada isteğinin tavan süresi (yanıt gövdesi dahil). */
const HB_ZAMAN_ASIMI_MS = 30_000;

export class HepsiburadaClient {
  private readonly hosts: ReturnType<typeof hepsiburadaHosts>;
  /** Denenmiş iptal/iade yolları: yol = çalışan aday, null = hiçbiri yok (bir daha deneme). */
  private readonly claimPath = new Map<HbClaimKind, string | null>();
  constructor(private readonly credentials: HepsiburadaCredentials) {
    this.hosts = hepsiburadaHosts(credentials.environment);
  }

  get environment(): HbEnvironment {
    return this.credentials.environment;
  }

  private headers(): HeadersInit {
    const token = Buffer.from(`${this.credentials.merchantId}:${this.credentials.secretKey}`, "utf8").toString("base64");
    return {
      Authorization: `Basic ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      // HB User-Agent'ı ZORUNLU tutuyor → developer username (entegratör adı). Eksikse 403.
      "User-Agent": this.credentials.developerUsername || "MagiclandHub",
    };
  }

  private parseBody(text: string): unknown {
    if (!text.trim()) return {};
    try { return JSON.parse(text); } catch { return text; }
  }

  private extractError(status: number, body: unknown, fallback: string): string {
    if (typeof body === "string") return body.slice(0, 400) || fallback;
    if (body && typeof body === "object") {
      const r = body as Record<string, unknown>;
      const cand = [r.message, r.error, r.detail, r.title, r.errorDescription].find(Boolean);
      if (Array.isArray(cand)) return cand.map(String).join(", ");
      if (cand) return String(cand);
    }
    if (status === 401) return "Yetkilendirme başarısız. merchantId / gizli anahtar (secret key) doğru mu?";
    if (status === 403) return "Hepsiburada isteği engelledi. Geliştirici kullanıcı adı (User-Agent) doğru mu, yetki tanımlı mı?";
    if (status === 404) return "Adres bulunamadı (endpoint). Ortam (Test/Canlı) seçimi doğru mu?";
    if (status === 429) return "Hepsiburada servis limitine takıldı. Biraz bekleyin.";
    return fallback;
  }

  private async request<T>(url: string, init?: RequestInit): Promise<T> {
    // ZAMAN AŞIMI (19 Kas 2026 denetimi): hiç yoktu. Yarı ölü bir soket sipariş hesabını ve
    // sipariş taramasını dakikalarca kilitliyordu → yeni sipariş bildirimi gecikiyordu.
    // Trendyol istemcisiyle aynı kalıp; çağıranın kendi sinyali (ör. etiket) korunur.
    const sureSinyali = AbortSignal.timeout(HB_ZAMAN_ASIMI_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, sureSinyali]) : sureSinyali;
    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        signal,
        cache: "no-store",
        headers: { ...this.headers(), ...(init?.headers ?? {}) },
      });
    } catch (error) {
      if (sureSinyali.aborted) {
        throw new HepsiburadaApiError(408, "Hepsiburada 30 saniye içinde yanıt vermedi. Biraz sonra tekrar deneyin.", null);
      }
      throw error;
    }
    const text = await res.text();
    const body = this.parseBody(text);
    if (!res.ok) {
      throw new HepsiburadaApiError(res.status, `Hepsiburada API ${res.status}: ${this.extractError(res.status, body, res.statusText)}`, body);
    }
    return body as T;
  }

  /** Bağlantı testi: az veriyle listing uç noktasına vurur. Auth + ortam + erişim doğrulanır. */
  async test(): Promise<{ ok: true; environment: HbEnvironment; sample: unknown }> {
    const sample = await this.request<unknown>(
      `${this.hosts.listing}/listings/merchantid/${encodeURIComponent(this.credentials.merchantId)}?offset=0&limit=1`
    );
    return { ok: true, environment: this.credentials.environment, sample };
  }

  /** Mağaza listing'leri (fiyat/stok/sku). Sayfalı. (DOĞRULANDI şema: README §0) */
  async listListings(params: { offset?: number; limit?: number } = {}): Promise<unknown> {
    const offset = params.offset ?? 0;
    const limit = params.limit ?? 100;
    return this.request<unknown>(
      `${this.hosts.listing}/listings/merchantid/${encodeURIComponent(this.credentials.merchantId)}?offset=${offset}&limit=${limit}`
    );
  }

  /** Ödemesi tamamlanmış siparişler (OMS · "Open"/Paketlenecek). Sayfalı. */
  async listOrders(params: { offset?: number; limit?: number } = {}): Promise<unknown> {
    const offset = params.offset ?? 0;
    const limit = params.limit ?? 50;
    return this.request<unknown>(
      `${this.hosts.oms}/orders/merchantid/${encodeURIComponent(this.credentials.merchantId)}?offset=${offset}&limit=${limit}`
    );
  }

  /**
   * MUHASEBE KAYITLARI (kayıt bazlı) — sipariş teslim edildikten sonra oluşan kesintiler:
   * Payment, Commission, ProcessingFeeExpense (hizmet bedeli), ShipmentCostSharingExpense (kargo),
   * PaymentServiceCostReflection (tahsilat), Stoppage, CampaignDiscount (HB indirimi) …
   * Yanıt `{ count, items:[{ id, transactionType, orderNumber, amount:{value}, taxAmount, … }] }`;
   * gider tutarları NEGATİF. Sipariş tarihi aralığı en çok ~7 gün (35 gün 400 döner), sayfa ≤ 100.
   * (DOĞRULANDI canlı, 22 Kas 2026 — panelin "Sipariş kayıtları" ekranıyla kuruşu kuruşuna aynı.)
   */
  async listTransactions(params: {
    offset?: number;
    limit?: number;
    /** YYYY-AA-GG */
    orderDateStart: string;
    orderDateEnd: string;
  }): Promise<unknown> {
    const offset = params.offset ?? 0;
    const limit = Math.min(100, params.limit ?? 100);
    return this.request<unknown>(
      `${this.hosts.finance}/transactions/merchantid/${encodeURIComponent(this.credentials.merchantId)}` +
        `?Offset=${offset}&Limit=${limit}` +
        `&OrderDateStart=${encodeURIComponent(params.orderDateStart)}&OrderDateEnd=${encodeURIComponent(params.orderDateEnd)}`
    );
  }

  /**
   * Katalog: mağazanın TÜM ürünleri — ürün ADI, görsel(ler) (sadece dosya adı), **barkod (HB barkodu)**,
   * varyant grubu, kategori. Listing API'si bunları döndürmez → isim/barkod buradan zenginleştirilir.
   * Yanıt: `{ success, data:[{ merchantSku, barcode, hbSku, productName, images:[...], variantGroupId,
   * categoryName, status }], totalPages, totalElements }`. (DOĞRULANDI canlı.)
   */
  async listCatalogProducts(params: { page?: number; size?: number } = {}): Promise<unknown> {
    const page = params.page ?? 0;
    const size = params.size ?? 100;
    // Spring-pageable: page (0-tabanlı) + size. offset/limit YOK SAYILIR (DOĞRULANDI canlı).
    return this.request<unknown>(
      `${this.hosts.mpop}/product/api/products/all-products-of-merchant/${encodeURIComponent(this.credentials.merchantId)}?page=${page}&size=${size}`
    );
  }

  /**
   * HB kataloğuyla EŞLEŞMİŞ ürünler — `matchedHbProductInfo[].images` görselin CDN şablonunu verir
   * (`…/s/777/{size}/….jpg`). Katalog listesi görseli yalnız dosya adıyla verdiği için görsel buradan
   * alınır (bkz. lib/hepsiburada-gorsel). Spring-pageable (page 0-tabanlı + size).
   */
  async listMatchedProducts(params: { page?: number; size?: number } = {}): Promise<unknown> {
    const page = params.page ?? 0;
    const size = params.size ?? 100;
    return this.request<unknown>(
      `${this.hosts.mpop}/product/api/products/products-by-merchant-and-status?merchantId=${encodeURIComponent(this.credentials.merchantId)}&productStatus=MATCHED&page=${page}&size=${size}`
    );
  }

  /**
   * Paket statü listesi — `/orders` (Open) DIŞINDAKİ siparişler. status: "" = paketlenmiş/yolda,
   * "shipped" | "delivered" | "undelivered". **ÖZET döner (OrderNumber + tarih; tutar/kalem YOK)** →
   * tutarlar `getOrderDetail` ile çekilir. (DOĞRULANDI canlı: delivered 35, shipped 4, undelivered 1.)
   */
  async listPackages(
    status: "" | "shipped" | "delivered" | "undelivered" = "",
    params: { offset?: number; limit?: number } = {}
  ): Promise<unknown> {
    const offset = params.offset ?? 0;
    const limit = params.limit ?? 100;
    const mid = encodeURIComponent(this.credentials.merchantId);
    const path = status ? `/packages/merchantid/${mid}/${status}` : `/packages/merchantid/${mid}`;
    // Statüsüz ("Gönderime hazır") uç zaman pencereli — pencere çekirdekte (hbPaketSorgusu).
    return this.request<unknown>(`${this.hosts.oms}${path}${hbPaketSorgusu(status, offset, limit)}`);
  }

  /**
   * KARGO ETİKETİ ("Ortak Barkod") — paketlenmiş paket için, HepsiJET/Aras.
   * `GET /packages/merchantid/{mid}/packagenumber/{pn}/labels?format=png|zpl|base64zpl|pdf`
   * Yanıt `{ format, data: string[] (koli başına), hasMerchantMutualBarcode }`.
   *
   * Ölçüldü 13 Kas 2026 (paket 5543138988, hepsiJET): zpl → ^PW/^LL YOK, içerik y≈1180'e
   * iniyor; png → 812×1218 RGBA = 203 dpi'da 100×150 mm. Yani 100×100 etikete DOĞRUDAN
   * basılamaz, küçültülmesi gerekir (bkz. lib/etiket/zpl-resim.ts). Paketin durumunu değiştirmez.
   */
  async getPackageLabel(
    packageNumber: string,
    format: "png" | "zpl" = "png"
  ): Promise<{ format: string; data: string[] }> {
    const mid = encodeURIComponent(this.credentials.merchantId);
    const body = await this.request<{ format?: unknown; data?: unknown }>(
      `${this.hosts.oms}/packages/merchantid/${mid}/packagenumber/${encodeURIComponent(packageNumber)}/labels?format=${format}`,
      { signal: AbortSignal.timeout(30_000) }
    );
    const data = Array.isArray(body?.data) ? body.data.filter((d): d is string => typeof d === "string" && d.length > 0) : [];
    return { format: typeof body?.format === "string" ? body.format : format, data };
  }

  /**
   * İPTAL / İADE edilen siparişler.
   *
   * NEDEN: teslim edilmiş bir sipariş sonradan iade edilince diğer listelerden düşüyor, bizim
   * kalıcı kaydımızda ise "satıldı" olarak kalıp ciroda sonsuza kadar duruyordu.
   *
   * ⚠️ Uç yolu doğrulanmadı: aday yollar sırayla denenir. Yol yoksa (404/403…) `null` döner ve
   * bir daha denenmez; geçici hata (500/limit/ağ) olursa yalnız bu tur `null` döner, aday
   * "yok" sayılmaz. HİÇBİR koşulda hata fırlatmaz — sipariş çekimi bu uca bağlı değildir.
   */
  async listClaimPackages(
    kind: HbClaimKind,
    params: { offset?: number; limit?: number } = {}
  ): Promise<unknown | null> {
    // HepsiburadaApiError HTTP durumunu `status` alanında taşır — çekirdek yalnız ona bakar.
    return hbTalepSayfasi(
      kind,
      { offset: params.offset ?? 0, limit: params.limit ?? 100 },
      {
        merchantId: this.credentials.merchantId,
        hafiza: this.claimPath,
        iste: (yol) => this.request<unknown>(`${this.hosts.oms}${yol}`),
      }
    );
  }

  /**
   * Sipariş detayı (kalem + tutarlar). Özet paket uçlarının döndürmediği fiyatlar buradan.
   *
   * `reuseCached`: sipariş kapandıysa (teslim/iptal/iade) detayı bir kez indirilir ve süreç
   * boyunca hatırlanır — sonraki yenilemelerde ağa hiç çıkılmaz.
   */
  async getOrderDetail(
    orderNumber: string,
    options: { reuseCached?: boolean } = {}
  ): Promise<unknown> {
    const cacheKey = `${this.credentials.environment}:${this.credentials.merchantId}:${orderNumber}`;
    if (options.reuseCached) {
      const hit = hbOrderDetailCache.get(cacheKey);
      if (hit && Date.now() - hit.at < HB_ORDER_DETAIL_CACHE_TTL_MS) return hit.detail;
      if (hit) hbOrderDetailCache.delete(cacheKey); // bayat: yeniden çekilecek
    }
    const detail = await this.request<unknown>(
      `${this.hosts.oms}/orders/merchantid/${encodeURIComponent(this.credentials.merchantId)}/ordernumber/${encodeURIComponent(orderNumber)}`
    );
    if (options.reuseCached) {
      // En eski kayıt düşer: bellek sınırsız büyümesin.
      if (hbOrderDetailCache.size >= HB_ORDER_DETAIL_CACHE_MAX) {
        const oldest = hbOrderDetailCache.keys().next();
        if (!oldest.done) hbOrderDetailCache.delete(oldest.value);
      }
      hbOrderDetailCache.set(cacheKey, { at: Date.now(), detail });
    }
    return detail;
  }
}
