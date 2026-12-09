import type { TrendyolTalepSayfasi } from "@/core/trendyol-iade";

export type TrendyolEnvironment = "prod" | "stage";

export interface TrendyolCredentials {
  sellerId: string;
  apiKey: string;
  apiSecret: string;
  environment: TrendyolEnvironment;
  integratorName: string;
}

export interface TrendyolProduct {
  id?: string;
  productCode?: number | string;
  approved?: boolean;
  archived?: boolean;
  /** Satışta mı (pasif/satışa-kapalı = false). Tükendi ürünlerde true kalır. */
  onSale?: boolean;
  rejected?: boolean;
  blacklisted?: boolean;
  barcode: string;
  title?: string;
  categoryName?: string;
  stockCode?: string;
  quantity?: number;
  salePrice?: number;
  listPrice?: number;
  dimensionalWeight?: number;
  productMainId?: string;
  images?: Array<{ url?: string }>;
  /** Trendyol'un bildirdiği komisyon oranı (v2). Biçimi yüzde (örn. 21.0) — kesire ÇEVRİLİR. */
  commission?: number;
  /** Termin — kargoya veriliş süresi (gün). Kargo tarifesinin avantajlı/standart seçimine girer. */
  deliveryDuration?: number;
}

/**
 * ÜRÜN V2 GÖVDESİ — `content[]` altında `variants[]`.
 * İki uç iki farklı biçim veriyor; ikisi de burada tanımlı.
 */
export interface TrendyolV2Page<T> {
  totalElements?: number;
  totalPages?: number;
  page?: number;
  size?: number;
  nextPageToken?: string;
  content?: T[];
}

interface TrendyolV2Variant {
  variantId?: number;
  barcode?: string;
  stockCode?: string;
  onSale?: boolean;
  archived?: boolean;
  blacklisted?: boolean;
  locked?: boolean;
  commission?: number;
  price?: { salePrice?: number; listPrice?: number; priceSeenByCustomer?: number };
  stock?: { quantity?: number };
  /** Termin (kargoya veriliş süresi, gün): 0 = bugün kargoda, 1 = en geç yarın. */
  deliveryOptions?: { deliveryDuration?: number; fastDeliveryType?: string };
}

export interface TrendyolV2Content {
  contentId?: number;
  productMainId?: string;
  title?: string;
  category?: { name?: string };
  images?: Array<{ url?: string }>;
  variants?: TrendyolV2Variant[];
}

/** Hafif uçta fiyat/stok DÜZ duruyor (price./stock. sarmalayıcısı yok). */
export interface TrendyolV2StokFiyat {
  contentId?: number;
  productMainId?: string;
  variants?: Array<{
    variantId?: number;
    barcode?: string;
    stockCode?: string;
    /** Düz biçim (dokümanda böyle yazıyor). */
    salePrice?: number;
    listPrice?: number;
    quantity?: number;
    /** İÇ İÇE biçim — sahada gerçekte bu geldi. */
    price?: { salePrice?: number; listPrice?: number };
    stock?: { quantity?: number };
  }>;
}

/**
 * v2 "onaylı ürün" → eski (v1) düz ürün biçimi.
 *
 * `id` alanı v2'de yok; eşleştirme `externalId` üzerinden yapıldığı için varyant kimliği
 * oraya konuyor — barkod zaten ayrıca taşınıyor ve eşleştirme öncelik sırasında barkoda da
 * bakıyor, yani kimlik biçimi değişse bile eşleşme barkoddan kurtarılabiliyor.
 */
function duzlestirOnayli(c: TrendyolV2Content): TrendyolProduct[] {
  const ortak = {
    title: c.title,
    categoryName: c.category?.name,
    productMainId: c.productMainId,
    images: c.images,
  };
  return (c.variants ?? [])
    .filter((v) => !!v.barcode)
    .map((v) => ({
      ...ortak,
      id: v.variantId != null ? String(v.variantId) : undefined,
      barcode: String(v.barcode),
      stockCode: v.stockCode,
      // Simetrik tolerans: bu uçta da biçim değişirse fiyat sessizce 0 olmasın.
      salePrice: v.price?.salePrice ?? (v as { salePrice?: number }).salePrice,
      listPrice: v.price?.listPrice ?? (v as { listPrice?: number }).listPrice,
      quantity: v.stock?.quantity ?? (v as { quantity?: number }).quantity,
      commission: v.commission,
      deliveryDuration: v.deliveryOptions?.deliveryDuration,
      onSale: v.onSale,
      archived: v.archived,
      blacklisted: v.blacklisted,
      // v2'nin onaylı ucunda "rejected" yok — reddedilenler ayrı uçta. Onaylı liste
      // tanımı gereği reddedilmemiş olduğu için sabit false doğru.
      rejected: false,
      approved: true,
    }));
}

/** v2 "stok ve fiyat" → eski düz biçim. Buradaki alanlar zaten düz. */
function duzlestirStokFiyat(c: TrendyolV2StokFiyat): TrendyolProduct[] {
  return (c.variants ?? [])
    .filter((v) => !!v.barcode)
    .map((v) => ({
      id: v.variantId != null ? String(v.variantId) : undefined,
      barcode: String(v.barcode),
      stockCode: v.stockCode,
      productMainId: c.productMainId,
      // İKİ BİÇİM DE KABUL EDİLİR. Doküman bu uçta fiyatı DÜZ gösteriyor ama sahada
      // İÇ İÇE geldi (17 Ağu 2026, kullanıcının hesabında ölçüldü) ve tüm fiyatlar
      // geçersiz sayıldı. Hangi biçim gelirse gelsin okunuyor.
      salePrice: v.price?.salePrice ?? v.salePrice,
      listPrice: v.price?.listPrice ?? v.listPrice,
      quantity: v.stock?.quantity ?? v.quantity,
      approved: true,
    }));
}

export interface TrendyolProductPage {
  totalElements?: number;
  totalPages?: number;
  page?: number;
  size?: number;
  content?: TrendyolProduct[];
}

export interface TrendyolSettlementItem {
  id?: string | number;
  barcode?: string;
  transactionDate?: number;
  orderDate?: number;
  commissionRate?: number;
  commissionAmount?: number;
  sellerRevenue?: number;
  credit?: number;
  debt?: number;
  orderNumber?: string | number;
  shipmentPackageId?: string | number;
  transactionType?: string;
  [key: string]: unknown;
}

export interface TrendyolSettlementPage {
  totalElements?: number;
  totalPages?: number;
  page?: number;
  size?: number;
  content?: TrendyolSettlementItem[];
}

export interface TrendyolOrderLine {
  /** Satır kimliği — iade talebindeki `orderLine.id` ile aynı (ölçüldü 9 Ara 2026). */
  id?: number | string;
  lineId?: number | string;
  productName?: string;
  barcode?: string;
  merchantSku?: string;
  sku?: string;
  quantity?: number;
  price?: number;
  amount?: number;
  /** Bu satışa uygulanan komisyon oranı — YÜZDE (21, 13.2). Kampanyada ürünün oranından farklıdır. */
  commission?: number;
  /** Satırın satış KDV oranı (%). */
  vatRate?: number;
  /**
   * SATIR bazlı durum (paket durumundan AYRI): çok kalemli bir siparişte tek kalem iade
   * edilirse paket "Delivered" kalır ama bu alan "Returned"/"Cancelled" olur. Paket tutarı
   * (totalPrice) bu durumda ne oluyor DOĞRULANMADI → tutara dokunulmaz, yalnız işaretlenir.
   */
  orderLineItemStatusName?: string;
}

export interface TrendyolOrder {
  id?: number | string;
  orderNumber?: string;
  /** shipmentPackageStatus: Created, Picking, Invoiced, Shipped, Delivered, Cancelled... */
  status?: string;
  orderDate?: number;
  grossAmount?: number;
  totalPrice?: number;
  totalDiscount?: number;
  customerFirstName?: string;
  customerLastName?: string;
  cargoTrackingNumber?: number | string;
  cargoProviderName?: string;
  lines?: TrendyolOrderLine[];
  [key: string]: unknown;
}

export interface TrendyolOrderPage {
  totalElements?: number;
  totalPages?: number;
  page?: number;
  size?: number;
  content?: TrendyolOrder[];
}

export class TrendyolApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
    this.name = "TrendyolApiError";
  }
}

export class TrendyolClient {
  private readonly baseUrl: string;

  constructor(private readonly credentials: TrendyolCredentials) {
    this.baseUrl =
      credentials.environment === "stage"
        ? "https://stageapigw.trendyol.com"
        : "https://apigw.trendyol.com";
  }

  private headers(): HeadersInit {
    const token = Buffer.from(
      `${this.credentials.apiKey}:${this.credentials.apiSecret}`,
      "utf8"
    ).toString("base64");
    const integratorName =
      this.credentials.integratorName.trim().replace(/[^a-zA-Z0-9]/g, "").slice(0, 30) ||
      "SelfIntegration";

    return {
      Authorization: `Basic ${token}`,
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": `${this.credentials.sellerId} - ${integratorName}`,
    };
  }

  private parseBody(text: string): unknown {
    if (!text.trim()) return {};

    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  private extractErrorMessage(status: number, body: unknown, fallback: string) {
    if (typeof body === "string") return body.slice(0, 500) || fallback;
    if (typeof body !== "object" || body === null) return fallback;

    const record = body as Record<string, unknown>;
    if (Array.isArray(record.errors)) {
      const messages = record.errors
        .map((item) => {
          if (typeof item === "object" && item !== null && "message" in item) {
            return String((item as { message?: unknown }).message);
          }
          return String(item);
        })
        .filter(Boolean);
      if (messages.length > 0) return messages.join(", ");
    }

    const candidates = [
      record.message,
      record.error,
      record.detail,
      record.exception,
    ];
    const first = candidates.find(Boolean);

    if (Array.isArray(first)) return first.map(String).join(", ");
    if (first && typeof first === "object") return JSON.stringify(first);
    if (first) return String(first);

    if (status === 401) {
      return "Authorization basarisiz. API Key, API Secret ve Satici ID bilgilerini kontrol edin.";
    }
    if (status === 403) {
      return "Trendyol istegi engelledi. User-Agent 'SaticiID - SelfIntegration' formatinda olmali ve hesabinizin API izni acik olmali.";
    }
    if (status === 429) {
      return "Trendyol servis limitine takildi. Biraz bekleyip tekrar deneyin.";
    }

    return fallback;
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const timeoutSignal = AbortSignal.timeout(20_000);
    const signal = init?.signal
      ? AbortSignal.any([init.signal, timeoutSignal])
      : timeoutSignal;
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        signal,
        cache: "no-store",
        headers: {
          ...this.headers(),
          ...(init?.headers ?? {}),
        },
      });
    } catch (error) {
      if (signal.aborted) {
        throw new TrendyolApiError(
          408,
          "Trendyol API isteği 20 saniye içinde yanıt vermedi."
        );
      }
      throw error;
    }

    const text = await response.text();
    const body = this.parseBody(text);

    if (!response.ok) {
      const message = this.extractErrorMessage(response.status, body, response.statusText);
      /**
       * PLANLI BAKIM (brownout) — kullanıcıya ham API metni gösterme.
       *
       * Trendyol eski uçları kapatmadan önce gün içinde birkaç kez kısa süreli (10–15 dk)
       * kapatıyor ve İngilizce bir göç uyarısı döndürüyor. Kullanıcı bunu "bazen çalışıyor,
       * bazen çalışmıyor" olarak yaşıyor. Durum kodu dokümanda garanti edilmediği için
       * gövdedeki metne de bakılıyor.
       */
      const ham = `${message} ${typeof body === "string" ? body : JSON.stringify(body ?? "")}`.toLowerCase();
      if (response.status === 426 || ham.includes("brownout") || ham.includes("product v2")) {
        throw new TrendyolApiError(
          response.status,
          "Trendyol tarafında kısa süreli bakım var, birkaç dakika sonra tekrar deneyin.",
          body
        );
      }
      throw new TrendyolApiError(response.status, `Trendyol API ${response.status}: ${message}`, body);
    }

    return body as T;
  }

  /**
   * ÜRÜN V2 GÖÇÜ (15 Eylül 2026'da eski uç kapanıyor; o tarihe kadar günde 3×15 dk brownout).
   *
   * Eski tek uç (`/products` + `approved` parametresi) DÖRDE bölündü. Bizim kullandıklarımız:
   *   • `/products/approved`                      → onaylı ürünler (başlık, görsel, kategori)
   *   • `/products/approved/inventory-and-price`  → yalnız stok+fiyat (çok daha hafif)
   *
   * Yanıt yapısı KÖKTEN değişti: `content[]` artık düz ürün değil, altında `variants[]` olan
   * bir "içerik". Fiyat/stok varyantta. Çağıranların hiçbiri değişmesin diye burada eski
   * (v1) biçime DÜZLEŞTİRİLİYOR — göçün yüzey alanı tek dosyada kalıyor.
   */
  async listApprovedProducts(params: { page?: number; size?: number; barcode?: string } = {}): Promise<TrendyolProductPage> {
    const sp = new URLSearchParams();
    sp.set("page", String(params.page ?? 0));
    sp.set("size", String(Math.min(100, params.size ?? 100)));
    if (params.barcode) sp.set("barcode", params.barcode);

    const raw = await this.request<TrendyolV2Page<TrendyolV2Content>>(
      `/integration/product/sellers/${this.credentials.sellerId}/products/approved?${sp.toString()}`
    );
    this.assertV2(raw, "onaylı ürün");
    return {
      totalElements: raw.totalElements,
      totalPages: raw.totalPages,
      page: raw.page,
      size: raw.size,
      content: (raw.content ?? []).flatMap((c) => duzlestirOnayli(c)),
    };
  }

  /**
   * Fiyat yenilemesi için HAFİF uç. Dikkat: burada `salePrice`/`listPrice`/`quantity`
   * varyantın ALTINDA DÜZ duruyor (onaylı üründeki `price.` / `stock.` sarmalayıcısı YOK).
   * Bu yüzden ayrı bir düzleştirici gerekiyor.
   */
  async listApprovedInventoryAndPrice(params: { page?: number; size?: number } = {}): Promise<TrendyolProductPage> {
    const sp = new URLSearchParams();
    sp.set("page", String(params.page ?? 0));
    sp.set("size", String(Math.min(100, params.size ?? 100)));

    const raw = await this.request<TrendyolV2Page<TrendyolV2StokFiyat>>(
      `/integration/product/sellers/${this.credentials.sellerId}/products/approved/inventory-and-price?${sp.toString()}`
    );
    this.assertV2(raw, "stok ve fiyat");
    return {
      totalElements: raw.totalElements,
      totalPages: raw.totalPages,
      page: raw.page,
      size: raw.size,
      content: (raw.content ?? []).flatMap((c) => duzlestirStokFiyat(c)),
    };
  }

  private assertV2(raw: unknown, ne: string): void {
    if (typeof raw !== "object" || raw === null || !("content" in raw)) {
      throw new TrendyolApiError(
        502,
        `Trendyol ${ne} listesi beklenen formatta dönmedi. API bilgilerini ve ortam seçimini kontrol edin.`,
        raw
      );
    }
  }

  async getBatchRequestResult(batchRequestId: string): Promise<unknown> {
    return this.request(
      `/integration/product/sellers/${this.credentials.sellerId}/products/batch-requests/${batchRequestId}`
    );
  }

  async listSettlements(params: {
    startDate: number;
    endDate: number;
    page?: number;
    size?: number;
    transactionType?: string;
  }): Promise<TrendyolSettlementPage> {
    const searchParams = new URLSearchParams();
    searchParams.set("startDate", String(params.startDate));
    searchParams.set("endDate", String(params.endDate));
    searchParams.set("transactionType", params.transactionType ?? "Sale");
    searchParams.set("supplierId", this.credentials.sellerId);
    searchParams.set("page", String(params.page ?? 0));
    searchParams.set("size", String(params.size ?? 1000));

    return this.request<TrendyolSettlementPage>(
      `/integration/finance/che/sellers/${this.credentials.sellerId}/settlements?${searchParams.toString()}`
    );
  }

  /**
   * Diğer finans kayıtları — kesinti faturaları (`DeductionInvoices`: Komisyon Faturası, Platform
   * Hizmet Bedeli, Kargo Fatura, Uluslararası Hizmet Bedeli, Reklam Bedeli …), stopaj, ödemeler.
   * Tarih aralığı en çok 14 gün. (DOĞRULANDI canlı, 22 Kas 2026.)
   */
  async listOtherFinancials(params: {
    startDate: number;
    endDate: number;
    transactionType: string;
    page?: number;
    size?: number;
  }): Promise<TrendyolSettlementPage> {
    const q = new URLSearchParams({
      startDate: String(params.startDate),
      endDate: String(params.endDate),
      transactionType: params.transactionType,
      page: String(params.page ?? 0),
      size: String(params.size ?? 500),
    });
    return this.request<TrendyolSettlementPage>(
      `/integration/finance/che/sellers/${this.credentials.sellerId}/otherfinancials?${q.toString()}`
    );
  }

  /**
   * Kargo faturasının kalemleri — sipariş başına gerçek kargo bedeli.
   * Yanıt `{ content: [{ shipmentPackageType: "Gönderi Kargo Bedeli" | …, parcelUniqueId, orderNumber,
   * amount, desi }] }`. `invoiceSerialNumber` = kesinti faturası kaydının `id`'si.
   */
  async listCargoInvoiceItems(
    invoiceSerialNumber: string,
    params: { page?: number; size?: number } = {}
  ): Promise<{ content?: Array<Record<string, unknown>>; totalPages?: number }> {
    return this.request(
      `/integration/finance/che/sellers/${this.credentials.sellerId}/cargo-invoice/${encodeURIComponent(invoiceSerialNumber)}/items?page=${params.page ?? 0}&size=${params.size ?? 500}`
    );
  }

  /**
   * İade talepleri (talep tarihine göre). Trendyol iade edilen siparişin paketini "Delivered"
   * bırakıyor; iade bilgisi YALNIZ burada duruyor — kural: `core/trendyol-iade.ts`.
   */
  async listClaims(params: {
    startDate: number;
    endDate: number;
    page?: number;
    size?: number;
  }): Promise<TrendyolTalepSayfasi> {
    const searchParams = new URLSearchParams();
    searchParams.set("startDate", String(params.startDate));
    searchParams.set("endDate", String(params.endDate));
    searchParams.set("page", String(params.page ?? 0));
    searchParams.set("size", String(params.size ?? 200));
    return this.request<TrendyolTalepSayfasi>(
      `/integration/order/sellers/${this.credentials.sellerId}/claims?${searchParams.toString()}`
    );
  }

  /** Son siparişler (shipmentPackages). Varsayılan: en son güncellenen 50 sipariş. */
  async listOrders(params: {
    page?: number;
    size?: number;
    status?: string;
    startDate?: number;
    endDate?: number;
    /**
     * null = sıralama gönderilmez. Ölçüldü (23 Kas 2026): `PackageLastModifiedDate` ile ~3 aydan eski
     * pencereler hep BOŞ dönüyor; sıralamasız istek sipariş tarihine göre eski siparişleri veriyor.
     */
    orderByField?: string | null;
    orderByDirection?: "ASC" | "DESC";
  } = {}): Promise<TrendyolOrderPage> {
    const searchParams = new URLSearchParams();
    searchParams.set("page", String(params.page ?? 0));
    searchParams.set("size", String(params.size ?? 50));
    if (params.orderByField !== null) {
      searchParams.set("orderByField", params.orderByField ?? "PackageLastModifiedDate");
      searchParams.set("orderByDirection", params.orderByDirection ?? "DESC");
    }
    if (params.status) searchParams.set("status", params.status);
    if (params.startDate) searchParams.set("startDate", String(params.startDate));
    if (params.endDate) searchParams.set("endDate", String(params.endDate));

    return this.request<TrendyolOrderPage>(
      `/integration/order/sellers/${this.credentials.sellerId}/v2/orders?${searchParams.toString()}`
    );
  }

  /**
   * ORTAK ETİKET (kargo etiketi, yalnız ZPL). Trendyol Express ve "Trendyol öder" Aras
   * gönderilerinde çalışır. Oluşturma GÖVDESİZ 200 döner; etiket ayrıca `getCommonLabel` ile
   * alınır. Pakete durum YAZMAZ (Berke'nin kararı: durum değişmesin).
   * Kaynak: developers.trendyol.com/reference/createcommonlabel · getcommonlabel
   */
  async createCommonLabel(cargoTrackingNumber: string, boxQuantity = 1): Promise<void> {
    await this.request<unknown>(
      `/integration/sellers/${this.credentials.sellerId}/common-label/${encodeURIComponent(cargoTrackingNumber)}`,
      { method: "POST", body: JSON.stringify({ format: "ZPL", boxQuantity }) }
    );
  }

  /** Oluşturulmuş etiket(ler) — koli başına bir ZPL. Henüz yoksa boş dizi gelebilir. */
  async getCommonLabel(cargoTrackingNumber: string): Promise<string[]> {
    const body = await this.request<{ data?: Array<{ label?: unknown; format?: unknown }> }>(
      `/integration/sellers/${this.credentials.sellerId}/common-label/${encodeURIComponent(cargoTrackingNumber)}`
    );
    const data = Array.isArray(body?.data) ? body.data : [];
    return data
      .map((d) => {
        const ham = typeof d?.label === "string" ? d.label : "";
        if (ham.includes("^XA")) return ham;
        // Doküman düz ZPL diyor; base64 gelirse de kaybetme.
        const cozulmus = ham ? Buffer.from(ham, "base64").toString("utf8") : "";
        return cozulmus.includes("^XA") ? cozulmus : "";
      })
      .filter(Boolean);
  }
}
