"use client";

import { use, useState, useEffect, useMemo, memo, useCallback, useDeferredValue, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { patchProductsInCache, urunListesiniYamala } from "@/lib/products-cache";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { PriceHistoryCard } from "@/components/products/PriceHistoryCard";
import { SalesHistoryCard } from "@/components/products/SalesHistoryCard";
import { PriceLabCard } from "@/components/products/PriceLabCard";
import { VariantsCard } from "@/components/products/VariantsCard";
import { StockInput } from "@/components/products/StockInput";
import { ModelFilesCard } from "@/components/products/ModelFilesCard";
import { ProductImageEditorDialog } from "@/components/products/ProductImageEditorDialog";
import { MatchListingModal } from "@/components/products/MatchListingModal";
import {
  CostEditor,
  costValuesEqual,
  costValuesOf,
  type CostValues,
  type CostInitial,
} from "@/components/products/CostEditor";
import { AnimatedNumber } from "@/components/ui/animated-number";
import { formatCurrency, formatPercent, cn } from "@/lib/utils";
import { useStockWriter } from "@/lib/use-stock-writer";
import { useFreshStocks } from "@/lib/use-fresh-stocks";
import { komisyonBilinmiyor } from "@/lib/komisyon-bilinmiyor";
import { ArrowLeft, Package, AlertTriangle, Plus, Trash2, Minus, Camera, RefreshCw, PauseCircle, Pencil, EyeOff, Eye, Store } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ilanGiderSatirlari } from "@/core/ilan-dokumu";
import type { SimulationResult, CommissionRuleInput, CargoRuleInput, ExpenseRuleInput } from "@/core/types";
import { parsePackagingSettings, type NylonLevel } from "@/core/packaging";
import { ekFilamentleriOku, ekFilamentleriYaz } from "@/core/filament-karisimi";
import { belowShopifyMinBasket } from "@/core/platform-rules";
import { computeProfitPreview, computePriceLab, type ProfitPreview } from "@/core/client-pricing";
import { fetchJson } from "@/lib/fetch-json";

interface FilamentType {
  id: string;
  name: string;
  costPerGram: number;
}

interface Listing {
  id: string;
  productId: string;
  platform: "shopify" | "trendyol" | "hepsiburada" | "n11";
  externalId: string | null;
  externalSku: string | null;
  barcode: string | null;
  salePrice: number;
  listPrice: number | null;
  stock: number;
  commissionRate: number | null;
  commissionFixed: number | null;
  cargoCost: number | null;
  isActive: boolean;
  lastSyncedAt: string | null;
}

interface ProductDetail {
  id: string;
  barcode: string;
  sku: string;
  name: string;
  alias: string | null;
  categoryName: string;
  currentSalePrice: number;
  commissionRate: number | null;
  stock: number;
  madeToOrder: boolean;
  hidden?: boolean;
  desi: number | null;
  imageUrl: string | null;
  imageManual?: boolean;
  source: string;
  cost: {
    costMode: string;
    manualCost: number | null;
    packagingCost: number | null;
    totalCost: number | null;
    filamentTypeId: string | null;
    filamentWeight: number | null;
    /** Çoklu filament — ana filamente EK türler (JSON). */
    ekFilamentlerJson?: string | null;
    printTimeHours: number | null;
    wasteRate: number | null;
    packagingPoset: number | null;
    packagingNaylon: number | null;
    packagingBant: number | null;
    packagingKart: number | null;
    packagingOptionId: string | null;
    nylonLevel: string | null;
    tapeUsed: boolean | null;
  } | null;
  listings: Listing[];
  variantLabel: string | null;
  variantGroupId: string | null;
  variantGroup: {
    id: string;
    name: string;
    shareModels: boolean;
    products: {
      id: string;
      name: string;
      variantLabel: string | null;
      imageUrl: string | null;
      stock: number;
      currentSalePrice: number;
    }[];
  } | null;
}

interface CostSaveAttempt {
  productId: string;
  values: CostValues;
  revision: number;
}

const PLATFORM_INFO = {
  shopify: { label: "Shopify", color: "#34D399" },
  trendyol: { label: "Trendyol", color: "#F27A1A" },
  hepsiburada: { label: "Hepsiburada", color: "#4F8CFF" },
  n11: { label: "n11", color: "#FF44EE" },
} as const;

/** Kâr hesabının durumu — "veri yok" ile "hesaplanamadı" ayrı ekranlar gösterir. */
type ProfitState = "hazir" | "yukleniyor" | "hesaplanamadi";

/**
 * Bu fiyata uyan bir kargo bareni bulunamadı mı? (Bulunamazsa kargo 0₺ sayılır ve kâr şişer.)
 *
 * Kargonun BİLEREK 0 olduğu iki durum uyarı DEĞİLDİR: listing'de elle girilmiş kargo, ve
 * Shopify'da sepet minimumunun altındaki ürün (kargo müşteride kalır, kural aranmaz).
 */
function cargoRuleMissingFor(
  platform: string,
  listing: Pick<Listing, "cargoCost"> | null,
  result: SimulationResult | null
): boolean {
  // Kargo pazaryeri tarifesinden geldiyse (Trendyol / Hepsiburada) eksik değildir.
  if (!result || result.appliedCargoRule || result.cargoDetail) return false;
  if (listing?.cargoCost != null) return false;
  return !belowShopifyMinBasket(platform, result.effectiveSalePrice);
}

/** Kâr rakamı çıkarılamadı — sessiz kalmak yerine durumu söyler ve tek tıkla tekrar dener. */
function ProfitUnavailable({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="space-y-2 animate-in fade-in duration-300">
      <div className="flex items-start gap-2 text-xs text-[#A9AEFF]">
        <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
        <span>Kâr hesaplanamadı.</span>
      </div>
      <Button
        variant="outline"
        size="sm"
        className="h-7 gap-1.5 text-xs transition-transform active:scale-95"
        onClick={onRetry}
      >
        <RefreshCw className="h-3 w-3" /> Tekrar dene
      </Button>
    </div>
  );
}

/** Kâr rakamının hangi eksik girdiyle hesaplandığını tek satırda söyler. */
function ProfitAssumptionNotes({
  desiMissing,
  cargoRuleMissing,
  className,
}: {
  desiMissing: boolean;
  cargoRuleMissing: boolean;
  className?: string;
}) {
  if (!desiMissing && !cargoRuleMissing) return null;
  return (
    <div
      className={cn(
        "space-y-1 animate-in fade-in slide-in-from-top-1 duration-300",
        className
      )}
    >
      {desiMissing && (
        <p className="flex items-start gap-1.5 text-[11px] leading-snug text-[#A9AEFF]">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" />
          <span>Desi girilmedi — kargo 1 desi sayıldı, kâr olduğundan yüksek olabilir.</span>
        </p>
      )}
      {cargoRuleMissing && (
        <p className="flex items-start gap-1.5 text-[11px] leading-snug text-rose-400 font-medium">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" />
          <span>Bu ürüne uyan kargo fiyatı yok — kargo ₺0 sayıldı, kâr gerçekte daha düşük.</span>
        </p>
      )}
    </div>
  );
}

export default function ProductDetailPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = use(params);
  const queryClient = useQueryClient();

  const {
    data: product,
    isLoading,
    isError,
    refetch: refetchProduct,
    dataUpdatedAt: detayAlindi,
    isFetching: detayCekiliyor,
  } = useQuery<ProductDetail>({
    queryKey: ["product", id],
    queryFn: () => fetchJson(`/api/products/${id}`),
    // Açılışta HER ZAMAN tazele (uç hafif: iki paralel sorgu). Önbellekten açılan detay telefonda
    // değişen maliyeti göstermiyor, form eski değerle açılıyordu (denetim, 23 Kas 2026).
    refetchOnMount: "always",
    networkMode: "always", // yerel sunucu — internet kopukken de ulaşılır
  });
  // n11 kartı hesap bağlıysa ilan olmasa da görünür ("Bu Platforma Ekle"); Ürünler sayfasıyla aynı anahtar.
  const { data: baglantilar } = useQuery<{ n11?: boolean }>({
    queryKey: ["integrations-status"],
    queryFn: () => fetchJson("/api/integrations/status"),
    networkMode: "always",
  });
  // Önbellekten açılan detay da telefonda değişen stoğu göstersin (tek küçük sorgu).
  useFreshStocks(detayAlindi || undefined);

  const { data: filaments = [], isError: filamentsFailed } = useQuery<FilamentType[]>({
    queryKey: ["filament-types"],
    queryFn: () => fetchJson("/api/filament-types"),
    // Filament türleri nadir değişir → uzun taze; ekleme/düzenleme mutasyonları invalidate eder.
    staleTime: 10 * 60_000,
  });

  const { data: globalSettings = {}, isError: settingsFailed } = useQuery<Record<string, string>>({
    queryKey: ["app-settings"],
    queryFn: () => fetchJson("/api/settings"),
  });

  // Kâr kuralları — bir kez çekilip uygulama genelinde cache'lenir (staleTime uzun, nadir değişir).
  // Maliyet önizlemesi + Fiyat Lab BUNLARLA İSTEMCİDE hesaplanır → maliyet değişince Electron ana
  // sürecine otomatik okuma gitmez (eskiden her değişimde profit-preview, her kayıtta price-lab
  // ana süreçte koşup pencereyi donduruyordu).
  const { data: commissionRules, isError: commissionRulesFailed } = useQuery<CommissionRuleInput[]>({
    queryKey: ["commission-rules"],
    queryFn: () => fetchJson("/api/commission-rules"),
    staleTime: 5 * 60_000,
  });
  const { data: cargoRules, isError: cargoRulesFailed } = useQuery<CargoRuleInput[]>({
    queryKey: ["cargo-rules"],
    queryFn: () => fetchJson("/api/cargo-rules"),
    staleTime: 5 * 60_000,
  });
  // Reklam payı oranı (platform → oran). Ürün ekranı ileriye dönük baktığı için BUGÜNKÜ bütçe.
  const { data: adBudgetData, isError: adBudgetsFailed } = useQuery<{ oranlar: Record<string, { oran: number }> }>({
    queryKey: ["ad-budgets"],
    queryFn: () => fetchJson("/api/ad-budgets"),
    staleTime: 5 * 60_000,
  });

  const { data: expenseRules, isError: expenseRulesFailed } = useQuery<ExpenseRuleInput[]>({
    queryKey: ["expense-rules"],
    queryFn: () => fetchJson("/api/expense-rules"),
    staleTime: 5 * 60_000,
  });
  // Kural sorgularında retry KAPALI (QueryProvider) → biri düşerse kâr/hedef fiyat asla
  // hesaplanamaz. Bu durumda kartlar "Hesaplanıyor" demeye devam etmemeli: gerçek durumu yazarız.
  // Ayarlar / filament fiyatları / reklam oranı da kârın girdisi: biri gelmezse eksik girdiyle
  // hesaplamak (elektrik, paketleme, reklam 0; filament "girilmedi") sessizce YANLIŞ kâr gösteriyordu
  // (denetim, 23 Kas 2026). Onlar da "hesaplanamadı · tekrar dene"ye düşer.
  const pricingRulesFailed =
    commissionRulesFailed || cargoRulesFailed || expenseRulesFailed || settingsFailed || filamentsFailed || adBudgetsFailed;
  const retryPricingRules = useCallback(() => {
    void queryClient.refetchQueries({ queryKey: ["commission-rules"] });
    void queryClient.refetchQueries({ queryKey: ["cargo-rules"] });
    void queryClient.refetchQueries({ queryKey: ["expense-rules"] });
    void queryClient.refetchQueries({ queryKey: ["app-settings"] });
    void queryClient.refetchQueries({ queryKey: ["filament-types"] });
    void queryClient.refetchQueries({ queryKey: ["ad-budgets"] });
  }, [queryClient]);

  // Kimlik formu state (maliyet formu artık izole CostEditor'da → yazarken bu dev sayfa render olmaz)
  const productKey = product?.id ?? "";
  const aliasSource = product?.alias ?? "";
  const [aliasDraft, setAliasDraft] = useState({ productId: "", value: "" });
  const aliasInput = aliasDraft.productId === productKey ? aliasDraft.value : aliasSource;
  const setAliasInput = (value: string) => setAliasDraft({ productId: productKey, value });
  const [imageEditorOpen, setImageEditorOpen] = useState(false);
  // Ürün adı yerinde düzenlenir (başlığa tıkla → yaz → Enter). Shopify'dan eklenen ürünün adı da
  // burada değiştirilir; fiyat tazelemesi adı ezmez.
  const [adTaslak, setAdTaslak] = useState<string | null>(null);
  const router = useRouter();
  const [kaldirSor, setKaldirSor] = useState(false);

  // Paketleme ayarları — globalSettings değişmedikçe yeniden parse etme (her render'da JSON.parse YOK).
  const packagingSettings = useMemo(() => parsePackagingSettings(globalSettings), [globalSettings]);

  // ── İzole maliyet formu ⇄ parent köprüsü ──
  // CostEditor tüm input state'ini LOCAL tutar; 250ms debounce'la buraya bildirir. Böylece tuşa
  // basınca yalnız o küçük kart render olur; bu dev sayfa (3 platform kartı + grafikler) DEĞİL.
  // FORM NESLİ: sunucudan taze maliyet geldiğinde (Yenile / açılış tazelemesi) ve yazılmamış yerel
  // değişiklik YOKSA form yeniden tohumlanır. Eskiden form yalnız ürün kimliği değişince doluyordu:
  // telefonda değişen maliyet görünmüyor, tek alana dokunmak telefondaki düzenlemeyi eziyordu.
  const [formNesli, setFormNesli] = useState(0);
  const seededCostValues = useMemo<CostValues | null>(() => {
    if (!product) return null;
    // Seed, "değişti mi?" karşılaştırması ve flush AYNI dönüşümü kullanır (costValuesOf) —
    // üçü ayrı yazıldığında desi 0 gibi kenar durumlar sessizce ayrışıyordu.
    return costValuesOf(product);
    // Yalnız ürün kimliği ya da form nesli değişince seed et; aynı üründeki cache güncellemesi
    // (iyimser kayıt) formu ezmemeli.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product?.id, formNesli]);
  const [costDraft, setCostDraft] = useState<{ productId: string; values: CostValues } | null>(null);
  const costValues = costDraft?.productId === productKey ? costDraft.values : seededCostValues;
  const latestCostRef = useRef<CostValues | null>(null);
  const costRevisionRef = useRef(0);
  const attemptedCostRevisionRef = useRef(0);
  const handleCostChange = useCallback((v: CostValues) => {
    latestCostRef.current = v;
    costRevisionRef.current += 1;
    setCostDraft({ productId: productKey, values: v });
  }, [productKey]);

  // CostEditor başlangıç değerleri — yalnız ürün kimliği değişince yeniden hesaplanır (sabit prop → memo tutar).
  const initialCost = useMemo<CostInitial>(() => {
    const c = product?.cost;
    return {
      filamentTypeId: c?.filamentTypeId || "",
      filamentWeight: c?.filamentWeight ? String(c.filamentWeight) : "",
      ekFilamentler: ekFilamentleriOku(c?.ekFilamentlerJson).map((e) => ({
        filamentTypeId: e.filamentTypeId,
        gram: String(e.gram),
      })),
      printTimeHours: c?.printTimeHours ? String(c.printTimeHours) : "",
      // Oran → yüzde çevriminin ondalık artığı ekrana yazılıyordu (0,07 → "7.000000000000001").
      wasteRate: c?.wasteRate ? String(Math.round(Number(c.wasteRate) * 10000) / 100) : "",
      packagingOptionId: c?.packagingOptionId || "",
      nylonLevel: (c?.nylonLevel as NylonLevel) || "none",
      tapeUsed: Boolean(c?.tapeUsed),
      // Desi 0 GEÇERLİ: `product.desi ? …` kutuyu boş bırakıyor, boş kutu da kaydedilince
      // desiyi siliyordu. Yalnız gerçekten girilmemişse (null) boş göster.
      desiInput: product?.desi != null ? String(product.desi) : "",
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [product?.id, formNesli]);

  // Ürün değişince autosave revizyonlarını sıfırla; form değeri render sırasında ürün anahtarından türetilir.
  useEffect(() => {
    latestCostRef.current = seededCostValues;
    costRevisionRef.current = 0;
    attemptedCostRevisionRef.current = 0;
  }, [productKey, seededCostValues]);

  // En son GÖNDERİLEN kayıt revizyonu. Tekrar denemesi bekleyen eski bir kayıt (A), sayfadan
  // çıkarken gönderilen yeni kayıttan (B) sonra varırsa eski değerleri yazıyordu (denetim).
  const sonGonderilenRevizyonRef = useRef(0);
  const sonKayitBasarisizRef = useRef(false);
  const saveCostMutation = useMutation({
    mutationFn: async ({ productId, values: v, revision }: CostSaveAttempt) => {
      if (revision < sonGonderilenRevizyonRef.current) {
        throw Object.assign(new Error("eskidi"), { eskidi: true, status: 409 });
      }
      sonGonderilenRevizyonRef.current = revision;
      // Timeout: ağ ölürse istek asılı kalmasın → başarısız say (sonra retry / rollback).
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 12_000);
      try {
        const r = await fetch(`/api/products/${productId}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          signal: ctrl.signal,
          body: JSON.stringify({
            desi: v.desi,
            cost: {
              costMode: "detailed",
              filamentTypeId: v.filamentTypeId || null,
              filamentWeight: v.filamentWeight,
              ekFilamentler: v.ekFilamentler,
              printTimeHours: v.printTimeHours,
              wasteRate: v.wasteRate,
              packagingOptionId: v.packagingOptionId || null,
              nylonLevel: v.nylonLevel,
              tapeUsed: v.tapeUsed,
            },
          }),
        });
        if (!r.ok) {
          // Sunucu reddettiyse SEBEBİ kullanıcıya göster (eskiden yalnız "HTTP 500" vardı ve
          // formdaki hiçbir alanın kaydedilmediği ekranda hiç görünmüyordu).
          const j = (await r.json().catch(() => null)) as { error?: string } | null;
          throw Object.assign(new Error(j?.error || "Kaydedilemedi"), { status: r.status });
        }
        return r.json();
      } finally {
        clearTimeout(to);
      }
    },
    // Geçici kopmada otomatik tekrar (PATCH idempotent → çift-yazma riski yok). Ama sunucu
    // "bu değer geçersiz" dediyse (4xx) tekrar denemek anlamsız — aynı cevap gelir.
    retry: (attempt, error) => {
      if ((error as { eskidi?: boolean })?.eskidi) return false;
      const status = (error as { status?: number })?.status ?? 0;
      if (status >= 400 && status < 500) return false;
      return attempt < 2;
    },
    retryDelay: (n) => Math.min(1000 * 2 ** n, 4000),
    // OPTIMISTIC: detay cache'ini anında güncelle → kullanıcı beklemez.
    onMutate: async ({ productId, values: v }) => {
      await queryClient.cancelQueries({ queryKey: ["product", productId] });
      const prev = queryClient.getQueryData<ProductDetail>(["product", productId]);
      queryClient.setQueryData<ProductDetail | undefined>(["product", productId], (old) =>
        old
          ? {
              ...old,
              desi: v.desi,
              cost: {
                ...(old.cost ?? {}),
                costMode: "detailed",
                filamentTypeId: v.filamentTypeId || null,
                filamentWeight: v.filamentWeight,
                ekFilamentlerJson: ekFilamentleriYaz(v.ekFilamentler),
                printTimeHours: v.printTimeHours,
                wasteRate: v.wasteRate,
                packagingOptionId: v.packagingOptionId || null,
                nylonLevel: v.nylonLevel,
                tapeUsed: v.tapeUsed,
              } as ProductDetail["cost"],
            }
          : old
      );
      return { prev, productId };
    },
    onError: (e: Error, vars, ctx) => {
      // Daha yeni bir kayıt zaten gönderildi → bu eski deneme sessizce bırakılır, geri alma YOK
      // (geri alma yeni kaydın iyimser değerini A öncesine çevirirdi).
      if ((e as { eskidi?: boolean }).eskidi || vars.revision < sonGonderilenRevizyonRef.current) return;
      sonKayitBasarisizRef.current = true;
      // Sunucudaki/cache'teki kayıtlı değeri geri al. CostEditor yerel alanları korur; kullanıcı
      // bağlantı geldikten sonra küçük bir düzenlemeyle tekrar kaydetmeyi tetikleyebilir.
      if (ctx?.prev) queryClient.setQueryData(["product", ctx.productId], ctx.prev);
      const status = (e as { status?: number })?.status ?? 0;
      toast.error(
        status >= 400 && status < 500
          ? e.message // sunucunun kısa açıklaması ("Fire en fazla %100 olabilir")
          : "Kaydedilemedi — alanlardaki değişiklikler korunuyor"
      );
    },
    onSuccess: (_data, { productId }) => {
      sonKayitBasarisizRef.current = false;
      // Panel'in ilan sağlığı da bu ürünün kârını içeriyor (staleTime: Infinity → işaretlenmezse eski kalır).
      void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      toast.success("Maliyet kaydedildi");
      // Önizleme + Fiyat Lab zaten İSTEMCİDE (optimistic cost'tan) günceldir → ekstra okuma YOK.
      // Listede yalnız bu ürünü tazele (tüm 368 değil → minimum okuma, donma yok).
      patchProductsInCache(queryClient, [productId]);
    },
  });

  // Bu maliyeti (ve desi) aynı varyant grubundaki TÜM ürünlere uygula
  const applyCostToVariantsMutation = useMutation({
    mutationFn: () => {
      const v = costValues;
      if (!v) return Promise.resolve({});
      return fetchJson<{ count?: number }>(`/api/products/${id}/apply-cost-to-variants`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          desi: v.desi,
          cost: {
            costMode: "detailed",
            filamentTypeId: v.filamentTypeId || null,
            filamentWeight: v.filamentWeight,
            ekFilamentler: v.ekFilamentler,
            printTimeHours: v.printTimeHours,
            wasteRate: v.wasteRate,
            packagingOptionId: v.packagingOptionId || null,
            nylonLevel: v.nylonLevel,
            tapeUsed: v.tapeUsed,
          },
        }),
      });
    },
    meta: { blocking: true }, // çok varyanta yayılan ağır yazma → bitene dek ekranı kibarca bloke et
    onSuccess: (d: { count?: number }) => {
      // Panel'in ilan sağlığı da bu ürünün kârını içeriyor (staleTime: Infinity → işaretlenmezse eski kalır).
      void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      // Maliyet grup üyelerine uygulandı.
      const groupIds = product?.variantGroup?.products.map((p) => p.id) ?? [];
      const siblingIds = groupIds.filter((gid) => gid !== id);
      // Mevcut varyant: aktif sorgu → hemen tazele.
      queryClient.invalidateQueries({ queryKey: ["price-lab", id] });
      // Diğer varyantların pasif detay/önizleme cache'lerini TEMİZLE → o varyanta girince taze çekilir.
      // (refetchOnMount:false olduğundan sadece "stale" işaretlemek yetmiyor; eski maliyet görünüyordu →
      //  "gir-çık edince geliyor" sorunu. removeQueries: veri silinince bir sonraki ziyarette zorunlu fetch.)
      for (const sid of siblingIds) {
        queryClient.removeQueries({ queryKey: ["product", sid] });
        queryClient.removeQueries({ queryKey: ["profit-preview", sid] });
        queryClient.removeQueries({ queryKey: ["price-lab", sid] });
      }
      // Listede SADECE grup üyelerini güncelle (tüm liste değil → minimum okuma).
      patchProductsInCache(queryClient, [id, ...groupIds]);
      toast.success(`Maliyet ${d?.count ?? ""} varyanta uygulandı`);
    },
    onError: () => toast.error("Varyantlara uygulanamadı"),
  });

  // Takma ad + barkod kaydet. Barkod siparişlerin ürünle eşleşmesini sağlar (UNIQUE);
  // çakışmada 409 → retry YOK (kalıcı hata). Geçici ağ kopmasında 2 kez tekrar dener.
  const saveIdentityMutation = useMutation({
    mutationFn: async () => {
      const ctrl = new AbortController();
      const to = setTimeout(() => ctrl.abort(), 12_000);
      try {
        const r = await fetch(`/api/products/${id}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          signal: ctrl.signal,
          body: JSON.stringify({ alias: aliasInput.trim() || null }),
        });
        if (!r.ok) {
          const j = (await r.json().catch(() => null)) as { error?: string } | null;
          throw new Error(j?.error || `HTTP ${r.status}`);
        }
        return r.json();
      } finally {
        clearTimeout(to);
      }
    },
    retry: 2,
    retryDelay: (n) => Math.min(1000 * 2 ** n, 4000),
    // Optimistic: cache'i anında yama → ["product",id] REFETCH YOK (yaz-sonrası donma yok).
    onMutate: async () => {
      await queryClient.cancelQueries({ queryKey: ["product", id] });
      const prev = queryClient.getQueryData<ProductDetail>(["product", id]);
      const alias = aliasInput.trim() || null;
      queryClient.setQueryData<ProductDetail | undefined>(["product", id], (old) =>
        old ? { ...old, alias } : old
      );
      // Alias listede gösterilir → orada da optimistic yamala (fetch YOK). Bayat işareti korunur.
      const eskiAlias = prev?.alias ?? null;
      urunListesiniYamala<{ id: string; alias?: string | null }>(queryClient, (old) =>
        old.map((p) => (p.id === id ? { ...p, alias } : p))
      );
      return { prev, eskiAlias };
    },
    onError: (e: Error, _v, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["product", id], ctx.prev);
      // Listedeki yama da geri alınır (eskiden detay geri dönüyor, liste yanlış kalıyordu).
      if (ctx) {
        urunListesiniYamala<{ id: string; alias?: string | null }>(queryClient, (old) =>
          old.map((p) => (p.id === id ? { ...p, alias: ctx.eskiAlias } : p))
        );
      }
      toast.error(e?.message || "Kaydedilemedi");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["products"], refetchType: "none" });
      toast.success("Kaydedildi");
    },
  });

  const adKaydetMutation = useMutation({
    mutationFn: (name: string) =>
      fetchJson(`/api/products/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      }),
    onMutate: async (name) => {
      await queryClient.cancelQueries({ queryKey: ["product", id] });
      const prev = queryClient.getQueryData<ProductDetail>(["product", id]);
      queryClient.setQueryData<ProductDetail | undefined>(["product", id], (old) => (old ? { ...old, name } : old));
      urunListesiniYamala<{ id: string; name?: string }>(queryClient, (old) =>
        old.map((p) => (p.id === id ? { ...p, name } : p))
      );
      return { prev };
    },
    onError: (e: Error, _v, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["product", id], ctx.prev);
      toast.error(e?.message || "Ad kaydedilemedi");
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["products"], refetchType: "none" });
      toast.success("Ad kaydedildi");
    },
  });
  // ÇIKARMA: gizle (geri alınabilir) ya da kalıcı sil. Shopify ürünü silinirse "Shopify'dan Ekle"
  // listesinde yeniden belirmez (gizlenenlere düşer).
  const kaldirMutation = useMutation({
    mutationFn: async (tur: "gizle" | "goster" | "sil") => {
      if (tur === "sil") await fetchJson(`/api/products/${id}`, { method: "DELETE" });
      else
        await fetchJson("/api/products/bulk-visibility", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: [id], hidden: tur === "gizle" }),
        });
      return tur;
    },
    onSuccess: (tur) => {
      setKaldirSor(false);
      urunListesiniYamala<{ id: string; hidden?: boolean }>(queryClient, (old) =>
        tur === "sil" ? old.filter((p) => p.id !== id) : old.map((p) => (p.id === id ? { ...p, hidden: tur === "gizle" } : p))
      );
      void queryClient.invalidateQueries({ queryKey: ["products"] });
      void queryClient.invalidateQueries({ queryKey: ["shopify-katalog-ozet"] });
      void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      if (tur === "goster") {
        queryClient.setQueryData<ProductDetail | undefined>(["product", id], (old) => (old ? { ...old, hidden: false } : old));
        toast.success("Ürün listeye geri getirildi");
        return;
      }
      toast.success(tur === "sil" ? "Ürün silindi" : "Ürün gizlendi — \"Gizlenenler\" sekmesinden geri getirebilirsin");
      router.push("/products");
      queryClient.removeQueries({ queryKey: ["product", id] });
    },
    onError: () => toast.error("İşlem yapılamadı"),
  });

  const adKaydet = () => {
    if (adTaslak === null) return;
    const yeni = adTaslak.trim();
    setAdTaslak(null);
    if (!yeni || yeni === product?.name) return;
    adKaydetMutation.mutate(yeni);
  };

  // "Sipariş üzerine üretilir" toggle — optimistic (anında, hata olursa geri al).
  const setMadeToOrderMutation = useMutation({
    mutationFn: async (madeToOrder: boolean) => {
      const r = await fetch(`/api/products/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ madeToOrder }),
      });
      if (!r.ok) throw new Error("Kaydedilemedi");
      return r.json();
    },
    onMutate: async (madeToOrder) => {
      await queryClient.cancelQueries({ queryKey: ["product", id] });
      const prev = queryClient.getQueryData<ProductDetail>(["product", id]);
      queryClient.setQueryData<ProductDetail | undefined>(["product", id], (old) =>
        old ? { ...old, madeToOrder } : old
      );
      // M2O kâr-etkilemez → listede de optimistic yamala (fetch YOK, anında doğru). Bayat işareti korunur.
      urunListesiniYamala<{ id: string; madeToOrder?: boolean }>(queryClient, (old) =>
        old.map((p) => (p.id === id ? { ...p, madeToOrder } : p))
      );
      return { prev };
    },
    onError: (_e, madeToOrder, ctx) => {
      if (ctx?.prev) queryClient.setQueryData(["product", id], ctx.prev);
      urunListesiniYamala<{ id: string; madeToOrder?: boolean }>(queryClient, (old) =>
        old.map((p) => (p.id === id ? { ...p, madeToOrder: !madeToOrder } : p))
      );
      toast.error("Kaydedilemedi — bağlantını kontrol et (geri alındı)");
    },
    onSuccess: (_d, madeToOrder) =>
      toast.success(madeToOrder ? "Sipariş üzerine üretilir olarak işaretlendi" : "Stok takibine alındı"),
    // Optimistic yeter → REFETCH YOK. Panel sadece bayat işaretlenir (o ekrana gidince tazelenir).
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
    },
  });

  // Stok güncelleme
  // Optimistic stok: UI anında güncellenir, yazma arka planda + debounce'lu + retry'lı.
  const { adjustStock, setStock } = useStockWriter();

  // Real-time kâr önizlemesi + Fiyat Lab — KAYDETMEDEN, İSTEMCİDE hesaplanır (ana sürece okuma YOK
  // → donma yok). costValues (CostEditor'dan 250ms debounce'lu), ürün veya kurallar değişince anında
  // yeniden hesaplanır. Sunucu profit-preview/price-lab route'larıyla BİREBİR aynı @/core mantığı.
  // ÖNİZLEME — UCUZ (~0.4ms): her maliyet değişiminde CANLI hesaplanır → platform kartları anında.
  const preview: ProfitPreview | undefined = useMemo(() => {
    if (!product || !costValues || !commissionRules || !cargoRules || !expenseRules) return undefined;
    return computeProfitPreview({
      product,
      cost: costValues,
      filaments,
      settings: globalSettings,
      commissionRules,
      cargoRules,
      adRates: Object.fromEntries(
        Object.entries(adBudgetData?.oranlar ?? {}).map(([p, o]) => [p, o.oran])
      ),
      expenseRules,
    });
  }, [product, costValues, filaments, globalSettings, commissionRules, cargoRules, expenseRules, adBudgetData]);

  // Kâr hangi VARSAYIMLARLA çıktı? Fiyatı bu ekranda belirlediğimiz için eksik girdiyi burada
  // söylemek şart: desi boşken kargo 1 desi kabul edilir, ürüne uyan kargo fiyatı yoksa kargo 0₺
  // sayılır — iki durumda da kâr olduğundan yüksek görünür. (Hesap DEĞİŞMEZ, yalnız uyarılır.)
  // Desi 0 bilinçli bir değerdir → uyarı üretmez; yalnız hiç girilmemişse (null) uyarılır.
  const desiMissing = costValues ? costValues.desi == null && product?.desi == null : false;
  const cargoRuleMissingAnywhere = useMemo(
    () =>
      (preview?.platforms ?? []).some((p) => {
        const listing = product?.listings.find((l) => l.id === p.listingId);
        return cargoRuleMissingFor(p.platform, listing ?? null, p.result);
      }),
    [preview, product]
  );

  // Uyarılar Fiyat Laboratuvarı'nın İÇİNE, önerilen fiyatların hemen üstüne verilir. useMemo şart:
  // kart memo'lu ve hesabı pahalı — her tuş vuruşunda yeni bir düğüm göndermek onu yeniden çizerdi.
  const priceLabNotes = useMemo(
    () => (
      <ProfitAssumptionNotes
        desiMissing={desiMissing}
        cargoRuleMissing={cargoRuleMissingAnywhere}
        className="mb-3"
      />
    ),
    [desiMissing, cargoRuleMissingAnywhere]
  );

  // Kâr rakamı hazır mı, hesaplanıyor mu, yoksa hiç hesaplanamıyor mu? (Platform kartları buna göre
  // iskelet / gerçek durum gösterir — "Hesaplanıyor" yazısında asılı kalmaz.)
  const profitState: ProfitState = pricingRulesFailed
    ? "hesaplanamadi"
    : preview
      ? "hazir"
      : "yukleniyor";

  // FİYAT LAB — PAHALI (~36ms, hedef-marj ikili araması): ERTELENMİŞ maliyetle hesaplanır. Böylece
  // poşet/naylon dropdown'larına tıklamak/yazı yazmak bu hesabı BEKLEMEZ (donma yok); kullanıcı
  // durunca lab boşta yetişir. (useDeferredValue: ara değerleri atlar, düşük öncelikte çalışır.)
  const deferredCost = useDeferredValue(costValues);
  const priceLab = useMemo(() => {
    if (!product || !deferredCost || !commissionRules || !cargoRules || !expenseRules) return undefined;
    return computePriceLab({
      product,
      cost: deferredCost,
      filaments,
      settings: globalSettings,
      commissionRules,
      cargoRules,
      // Platform kartlarıyla AYNI reklam payı — eksikken Lab kartlardan yüksek marj gösteriyordu.
      adRates: Object.fromEntries(
        Object.entries(adBudgetData?.oranlar ?? {}).map(([p, o]) => [p, o.oran])
      ),
      expenseRules,
    });
  }, [product, deferredCost, filaments, globalSettings, commissionRules, cargoRules, expenseRules, adBudgetData]);

  // Maliyet OTOMATİK kaydedilir (costValues değişince 800ms sonra) — optimistic, "Kaydet" butonu yok.
  // Form, ürünün kayıtlı maliyetiyle aynıysa kaydetmez (ilk yükleme / değişiklik yok → gereksiz yazma yok).
  useEffect(() => {
    if (!product || !costValues) return;
    const unchanged = costValuesEqual(costValuesOf(product), costValues);
    const revision = costRevisionRef.current;
    if (unchanged) {
      attemptedCostRevisionRef.current = Math.max(attemptedCostRevisionRef.current, revision);
      return;
    }
    // Devam eden istek bitince isPending değişir ve effect tekrar çalışır. Revision guard'ı,
    // başarısız bir snapshot'ı değişiklik yokken sonsuza kadar tekrar denemeyi engeller.
    if (revision <= attemptedCostRevisionRef.current || saveCostMutation.isPending) return;
    const t = setTimeout(() => {
      const values = latestCostRef.current;
      const latestRevision = costRevisionRef.current;
      if (!values || latestRevision <= attemptedCostRevisionRef.current || saveCostMutation.isPending) return;
      attemptedCostRevisionRef.current = latestRevision;
      saveCostMutation.mutate({ productId: id, values, revision: latestRevision });
    }, 800);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [costValues, product, saveCostMutation.isPending]);

  // Bekleyen kaydı HEMEN yaz — form sökülürken (varyant değişimi / sayfadan çıkış) çağrılır.
  // Yazma zinciri ~1sn sürüyordu (250ms form → 800ms otomatik kayıt); o süre dolmadan çıkanın
  // değişikliği kayboluyordu. Kıyas cache'teki KAYITLI değerle yapılır: sayfa o an başka bir
  // ürüne geçmiş olabilir, bu yüzden render'daki `product` kullanılamaz.
  const saveCostMutate = saveCostMutation.mutate;
  const flushCostSave = useCallback(
    (productId: string, values: CostValues) => {
      const saved = queryClient.getQueryData<ProductDetail>(["product", productId]);
      if (saved && costValuesEqual(costValuesOf(saved), values)) return;
      costRevisionRef.current += 1;
      attemptedCostRevisionRef.current = costRevisionRef.current;
      toast.info("Son değişiklikler kaydediliyor…");
      saveCostMutate({ productId, values, revision: costRevisionRef.current });
    },
    [queryClient, saveCostMutate]
  );

  /**
   * Sunucudan TAZE ürün geldi (açılış tazelemesi / Yenile): yazılmamış yerel değişiklik yoksa ve
   * kayıtlı maliyet formdakinden farklıysa (ör. telefonda değişti) formu yeniden tohumla.
   * Yerel değişiklik varsa dokunulmaz — kullanıcının yazdığı asla ezilmez.
   */
  const savePendingRef = useRef(false);
  useEffect(() => {
    savePendingRef.current = saveCostMutation.isPending;
  }, [saveCostMutation.isPending]);
  const formuTazeVeriyleEsle = useCallback((taze: ProductDetail | undefined) => {
    if (!taze) return;
    const yazilmamis =
      savePendingRef.current ||
      sonKayitBasarisizRef.current ||
      costRevisionRef.current > attemptedCostRevisionRef.current;
    if (yazilmamis) return;
    const form = latestCostRef.current;
    if (form && costValuesEqual(costValuesOf(taze), form)) return;
    setCostDraft(null);
    setFormNesli((n) => n + 1);
  }, []);
  const oncekiCekiliyorRef = useRef(false);
  useEffect(() => {
    // Bir çekim az önce BİTTİ (iyimser kayıt değil, gerçek sunucu yanıtı).
    if (oncekiCekiliyorRef.current && !detayCekiliyor) {
      formuTazeVeriyleEsle(queryClient.getQueryData<ProductDetail>(["product", id]));
    }
    oncekiCekiliyorRef.current = detayCekiliyor;
  }, [detayCekiliyor, formuTazeVeriyleEsle, queryClient, id]);

  // CostEditor'a STABİL onApply ver (memo bozulmasın) — mutate referansı zaten sabit.
  const applyMutate = applyCostToVariantsMutation.mutate;
  // Onaysız çalıştırılmıyor: tek tık 28 ürünün maliyetini birden değiştirebiliyor ve geri alınamıyor.
  const [applyConfirmOpen, setApplyConfirmOpen] = useState(false);
  const handleApplyToVariants = useCallback(() => setApplyConfirmOpen(true), []);

  // Bu ürünü elle tazele (her ihtimale karşı) — uygulama mount'ta otomatik refetch yapmaz, bu yüzden
  // başka cihazdaki değişiklik veya kargo/komisyon kuralı güncellemesi için manuel yenileme.
  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([
        queryClient.refetchQueries({ queryKey: ["product", id] }),
        // Kurallar/ayarlar da tazelensin → önizleme + Fiyat Lab (istemcide) güncel kurallarla yeniden hesaplanır.
        queryClient.refetchQueries({ queryKey: ["commission-rules"] }),
        queryClient.refetchQueries({ queryKey: ["cargo-rules"] }),
        queryClient.refetchQueries({ queryKey: ["expense-rules"] }),
        queryClient.refetchQueries({ queryKey: ["app-settings"] }),
        queryClient.refetchQueries({ queryKey: ["price-history", id] }),
        queryClient.refetchQueries({ queryKey: ["product-models", id] }),
      ]);
      toast.success("Ürün verileri tazelendi");
    } catch {
      toast.error("Tazelenemedi");
    } finally {
      setRefreshing(false);
    }
  }, [id, queryClient]);

  if (isLoading) {
    // İskelet GERÇEK düzeni taklit eder (sol maliyet · sağda üç platform + Fiyat Laboratuvarı) →
    // veri gelince kartlar yer değiştirmez, sayfa zıplamaz.
    return (
      <div
        className="p-6 space-y-6 mx-auto w-full max-w-[1600px] animate-in fade-in duration-300"
        aria-busy="true"
      >
        <div className="flex items-center gap-4">
          <Skeleton className="h-9 w-9 rounded-md" />
          <Skeleton className="h-16 w-16 rounded-lg" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-5 w-2/3" />
            <Skeleton className="h-3 w-1/3" />
          </div>
        </div>
        <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 items-start">
          <Skeleton className="h-[560px] rounded-xl xl:col-span-1" />
          <div className="xl:col-span-2 space-y-4">
            <div className="space-y-2">
              <Skeleton className="h-4 w-56" />
              <Skeleton className="h-3 w-80 max-w-full" />
            </div>
            <div className="grid grid-cols-1 xl:grid-cols-2 2xl:grid-cols-3 gap-3">
              {[0, 1, 2].map((i) => (
                <Skeleton
                  key={i}
                  className="h-64 rounded-xl animate-in fade-in duration-500"
                  style={{ animationDelay: `${i * 70}ms`, animationFillMode: "both" }}
                />
              ))}
            </div>
            <Skeleton className="h-[320px] rounded-xl" />
          </div>
        </div>
      </div>
    );
  }

  if (isError || !product) {
    return (
      <div className="p-6 max-w-xl">
        <Card>
          <CardContent className="py-10 text-center space-y-4">
            <AlertTriangle className="h-8 w-8 text-[#A9AEFF] mx-auto" />
            <div>
              <h1 className="font-semibold">Ürün yüklenemedi</h1>
              <p className="text-sm text-muted-foreground mt-1">
                Ürün bulunamadı veya bağlantı kurulamadı.
              </p>
            </div>
            <div className="flex items-center justify-center gap-2">
              <Button variant="outline" onClick={() => void refetchProduct()}>
                Tekrar dene
              </Button>
              <Link href="/products" className={buttonVariants()}>
                Ürünlere dön
              </Link>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="p-6 space-y-6 mx-auto w-full max-w-[1600px]">
      {/* Header */}
      <header className="relative flex items-start gap-4 overflow-hidden rounded-2xl bg-card p-4 ring-1 ring-white/[0.07] shadow-[0_24px_60px_-40px_rgba(0,0,0,0.85)] animate-in fade-in slide-in-from-top-2 duration-500 motion-reduce:animate-none">
        {/* Hafif marka ışıltısı — başlık kartı sayfanın geri kalanından ayrılsın. */}
        <span aria-hidden className="pointer-events-none absolute -left-24 -top-24 size-64 rounded-full bg-[#7A7EFF]/[0.08] blur-3xl" />
        <Link
          href="/products"
          title="Ürünlere dön"
          className={cn(buttonVariants({ variant: "ghost", size: "icon" }), "relative rounded-xl bg-white/[0.04] ring-1 ring-white/[0.08] hover:bg-white/[0.08]")}
        >
          <ArrowLeft className="h-4 w-4" />
        </Link>
        <button
          type="button"
          onClick={() => setImageEditorOpen(true)}
          title="Görseli düzenle"
          className="group relative w-16 h-16 rounded-2xl bg-white ring-1 ring-white/15 shadow-[0_12px_30px_-14px_rgba(122,126,255,0.8)] flex items-center justify-center flex-shrink-0 overflow-hidden transition-transform duration-200 hover:scale-[1.03] focus:outline-none focus:ring-2 focus:ring-[#7A7EFF]/60 motion-reduce:hover:scale-100"
        >
          {product.imageUrl ? (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={product.imageUrl}
              alt={product.name}
              className="max-w-full max-h-full object-contain"
            />
          ) : (
            <Package className="h-8 w-8 text-muted-foreground" />
          )}
          <span className="absolute inset-0 flex items-center justify-center bg-black/55 opacity-0 group-hover:opacity-100 transition-opacity">
            <Camera className="h-5 w-5 text-white" />
          </span>
        </button>
        <div className="min-w-0 flex-1">
          {adTaslak !== null ? (
            <Input
              autoFocus
              value={adTaslak}
              maxLength={200}
              onChange={(e) => setAdTaslak(e.target.value)}
              onBlur={adKaydet}
              onKeyDown={(e) => {
                if (e.key === "Enter") adKaydet();
                if (e.key === "Escape") setAdTaslak(null);
              }}
              className="h-9 text-lg font-bold animate-in fade-in zoom-in-[0.98] duration-150"
            />
          ) : (
            <h1
              onClick={() => setAdTaslak(product.name)}
              title="Adı değiştirmek için tıkla"
              className="group cursor-text text-xl font-semibold tracking-tight line-clamp-2 leading-tight rounded transition-colors hover:text-[#C9D2F2]"
            >
              {product.name}
              <Pencil className="ml-2 inline h-3.5 w-3.5 align-baseline opacity-0 transition-opacity duration-150 group-hover:opacity-60" />
            </h1>
          )}
          <p className="text-xs text-muted-foreground mt-0.5 truncate">
            <span className="font-mono">{product.sku}</span>
            <span className="mx-1.5">·</span>
            {product.categoryName}
          </p>
          {/* Hızlı kimlik + stok — eski "Ürün Bilgileri" kartından buraya taşındı (barkod artık platform kartlarında) */}
          <div className="flex flex-wrap items-center gap-x-5 gap-y-2 mt-3">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground">Takma ad</span>
              <Input
                value={aliasInput}
                onChange={(e) => setAliasInput(e.target.value)}
                onBlur={() => {
                  if (aliasInput.trim() !== (product.alias ?? "")) saveIdentityMutation.mutate();
                }}
                maxLength={80}
                placeholder="örn. kırmızı vazo"
                className="h-7 w-44 rounded-lg border-white/[0.08] bg-white/[0.03] text-xs dark:bg-white/[0.03]"
              />
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground">Stok</span>
              {product.madeToOrder ? (
                <span className="text-xs text-muted-foreground italic">takip edilmez</span>
              ) : (
                <>
                  <Button
                    variant="outline"
                    size="icon"
                    className="h-7 w-7 rounded-lg border-white/10 bg-white/[0.03] transition hover:bg-[#7A7EFF]/15 active:scale-90"
                    disabled={product.stock <= 0}
                    onClick={() => adjustStock(id, -1, product.stock)}
                  >
                    <Minus className="h-3.5 w-3.5" />
                  </Button>
                  {/* Elle giriş: 900 → 0 gibi büyük değişiklikler için (+/- ile tek tek imkânsızdı) */}
                  <StockInput
                    value={product.stock}
                    onCommit={(next) => setStock(id, next)}
                    className="text-sm w-[5ch] py-0.5"
                  />
                  <Button
                    variant="outline"
                    size="icon"
                    className="h-7 w-7 rounded-lg border-white/10 bg-white/[0.03] transition hover:bg-[#7A7EFF]/15 active:scale-90"
                    onClick={() => adjustStock(id, 1, product.stock)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </Button>
                  {product.stock <= 1 && (
                    <span
                      className={cn(
                        "text-[11px] ml-0.5",
                        product.stock === 0 ? "text-rose-400" : "text-[#A9AEFF]"
                      )}
                    >
                      {product.stock === 0 ? "⚠ tükendi" : "⚠ kritik"}
                    </span>
                  )}
                </>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-muted-foreground">Sipariş üzerine</span>
              <Button
                variant={product.madeToOrder ? "default" : "outline"}
                size="sm"
                className={cn(
                  "h-7 rounded-lg text-xs transition active:scale-95",
                  product.madeToOrder
                    ? "border-0 bg-gradient-to-br from-[#8B6CFF] to-[#5B8CFF] text-white"
                    : "border-white/10 bg-white/[0.03] hover:bg-white/[0.08]"
                )}
                disabled={setMadeToOrderMutation.isPending}
                onClick={() => setMadeToOrderMutation.mutate(!product.madeToOrder)}
              >
                {product.madeToOrder ? "Evet" : "Hayır"}
              </Button>
            </div>
          </div>
        </div>

        <Button
          variant="outline"
          size="sm"
          className="relative h-9 gap-1.5 shrink-0 rounded-xl border-0 bg-white/[0.04] px-3 ring-1 ring-white/[0.08] transition hover:bg-white/[0.08] active:scale-95"
          disabled={refreshing}
          onClick={handleRefresh}
          title="Bu ürünün verilerini sunucudan tazele"
        >
          <RefreshCw className={cn("h-3.5 w-3.5", refreshing && "animate-spin")} />
          Yenile
        </Button>
        {kaldirSor ? (
          <div className="relative flex shrink-0 items-center gap-1 rounded-xl bg-white/[0.04] p-1 ring-1 ring-white/[0.08] animate-in fade-in slide-in-from-right-1 duration-200">
            {product.hidden ? (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5"
                disabled={kaldirMutation.isPending}
                onClick={() => kaldirMutation.mutate("goster")}
              >
                <Eye className="h-3.5 w-3.5" />
                Geri getir
              </Button>
            ) : (
              <Button
                variant="ghost"
                size="sm"
                className="h-7 gap-1.5"
                disabled={kaldirMutation.isPending}
                onClick={() => kaldirMutation.mutate("gizle")}
                title="Listeden kaldır, bilgileri sakla"
              >
                <EyeOff className="h-3.5 w-3.5" />
                Gizle
              </Button>
            )}
            <Button
              variant="destructive"
              size="sm"
              className="h-7 gap-1.5 rounded-lg bg-rose-500/90 text-white hover:bg-rose-500"
              disabled={kaldirMutation.isPending}
              onClick={() => kaldirMutation.mutate("sil")}
              title="Kalıcı olarak sil"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Kalıcı sil
            </Button>
            <Button variant="ghost" size="sm" className="h-7" onClick={() => setKaldirSor(false)}>
              Vazgeç
            </Button>
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            className="relative h-9 gap-1.5 shrink-0 rounded-xl border-0 bg-white/[0.04] px-3 text-muted-foreground ring-1 ring-white/[0.08] transition hover:bg-rose-500/10 hover:text-rose-300 active:scale-95"
            onClick={() => setKaldirSor(true)}
            title="Ürünü gizle ya da sil"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Kaldır
          </Button>
        )}
      </header>

      {/* KARAR ÖNCE, AYRINTI SONRA: maliyet · her platformdaki kâr · kaça satmalı — hepsi tek ekranda.
          Fiyat Laboratuvarı sağ sütunun altındaki boşluğu doldurur (eskiden iki ekran aşağıdaydı). */}
      <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 items-start">
        {/* Sol: Maliyet formu (izole — yazarken sadece bu kart render olur) */}
        <div className="space-y-4 xl:col-span-1">
          <CostEditor
            key={`${id}:${formNesli}`}
            productId={id}
            initial={initialCost}
            filaments={filaments}
            packagingSettings={packagingSettings}
            globalSettings={globalSettings}
            savePending={saveCostMutation.isPending}
            variantCount={product.variantGroup?.products?.length ?? 0}
            applyPending={applyCostToVariantsMutation.isPending}
            onApply={handleApplyToVariants}
            onChange={handleCostChange}
            onFlush={flushCostSave}
          />
        </div>

        {/* Sağ: 3 Platform Yan Yana + hemen altında hedef fiyatlar */}
        <div className="xl:col-span-2 space-y-4">
          <div className="flex items-center gap-3 animate-in fade-in duration-500">
            <span className="grid size-9 shrink-0 place-items-center rounded-xl bg-gradient-to-br from-[#9B5CFF]/22 to-[#4F8CFF]/14 text-[#C9D2F2] ring-1 ring-white/10">
              <Store className="size-4" />
            </span>
            <div>
              <h2 className="text-base font-semibold">Platform kâr/zarar durumu</h2>
              <p className="text-xs text-muted-foreground">KDV, kargo ve komisyon dahil — her platform ayrı.</p>
            </div>
          </div>

          <div className="grid grid-cols-1 xl:grid-cols-2 2xl:grid-cols-3 gap-3">
            {([
              "shopify",
              "trendyol",
              "hepsiburada",
              ...(baglantilar?.n11 || product.listings.some((l) => l.platform === "n11") ? (["n11"] as const) : []),
            ] as const).map((platform, i) => {
              const listing = product.listings.find((l) => l.platform === platform);
              const platformPreview = preview?.platforms.find((p) => p.platform === platform);
              return (
                // h-full + [&>*]:h-full: kademeli giriş sarmalayıcısı kartların eşit yüksekliğini bozmasın.
                <div
                  key={platform}
                  className="h-full [&>*]:h-full animate-in fade-in slide-in-from-bottom-2 duration-500"
                  style={{ animationDelay: `${i * 70}ms`, animationFillMode: "both" }}
                >
                  <PlatformProfitCard
                    platform={platform}
                    listing={listing ?? null}
                    productId={product.id}
                    productName={product.name}
                    liveResult={platformPreview?.result ?? null}
                    hasCost={preview?.hasCost ?? null}
                    desiMissing={desiMissing}
                    profitState={profitState}
                    onRetryProfit={retryPricingRules}
                  />
                </div>
              );
            })}
          </div>

          {/* Hedef fiyatlar da aynı varsayımlarla çıkıyor → uyarılar kartın İÇİNDE, fiyatların yanında. */}
          <PriceLabCard
            data={priceLab}
            failed={pricingRulesFailed}
            onRetry={retryPricingRules}
            assumptionNotes={priceLabNotes}
          />
        </div>
      </div>

      <VariantsCard
        productId={product.id}
        productName={product.name}
        group={product.variantGroup}
      />

      <ModelFilesCard productId={product.id} variantGroup={product.variantGroup} />

      {/* Satış geçmişi + "stok kaç gün yeter" — fiyat geçmişinin hemen üstünde. */}
      <SalesHistoryCard productId={product.id} stok={product.madeToOrder ? null : product.stock} />
      <PriceHistoryCard productId={product.id} />

      {imageEditorOpen && (
        <ProductImageEditorDialog
          productId={product.id}
          productName={product.name}
          imageUrl={product.imageUrl}
          onClose={() => setImageEditorOpen(false)}
          onChanged={(url) => {
            queryClient.setQueryData<ProductDetail | undefined>(["product", id], (old) =>
              old ? { ...old, imageUrl: url, imageManual: url != null } : old
            );
            // Görsel kâr-etkilemez → listede de optimistic yamala (fetch YOK).
            urunListesiniYamala<{ id: string; imageUrl?: string | null }>(queryClient, (old) =>
              old.map((p) => (p.id === id ? { ...p, imageUrl: url } : p))
            );
          }}
        />
      )}

      <Dialog
        open={applyConfirmOpen}
        onOpenChange={(open) => !open && !applyCostToVariantsMutation.isPending && setApplyConfirmOpen(false)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Tüm varyantlara uygulansın mı?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Bu maliyet ve desi, gruptaki{" "}
            <strong className="text-foreground tabular-nums">
              {product.variantGroup?.products?.length ?? 0} ürünün
            </strong>{" "}
            hepsine yazılacak. Eski maliyetleri geri getiremezsin.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setApplyConfirmOpen(false)}>
              Vazgeç
            </Button>
            <Button
              disabled={applyCostToVariantsMutation.isPending}
              onClick={() => {
                setApplyConfirmOpen(false);
                applyMutate();
              }}
            >
              Uygula
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/**
 * Bir platform için listing kâr/zarar kartı. Listing yoksa "Ekle" formu gösterir.
 * memo: detay cache'i değişince (örn. madeToOrder/alias optimistic toggle — listings ref'i AYNI
 * kalır) bu ağır kart GEREKSİZ yere render olmasın → toggle anlık hisseder. (Impl hoist edilir.)
 */
const PlatformProfitCard = memo(PlatformProfitCardImpl);
function PlatformProfitCardImpl({
  platform,
  listing,
  productId,
  productName,
  liveResult,
  hasCost,
  desiMissing,
  profitState,
  onRetryProfit,
}: {
  platform: "shopify" | "trendyol" | "hepsiburada" | "n11";
  listing: Listing | null;
  productId: string;
  productName: string;
  /** Parent'tan gelen real-time kâr önizlemesi (kaydetmeden) */
  liveResult: SimulationResult | null;
  /** Maliyet girilmiş mi (preview yüklendiyse). null = preview henüz yüklenmedi */
  hasCost: boolean | null;
  /** Desi hiç girilmemiş → kargo 1 desi varsayıldı (kâr şişmiş olabilir). */
  desiMissing: boolean;
  /** Kâr hesabı hazır mı / hesaplanıyor mu / hiç hesaplanamıyor mu. */
  profitState: ProfitState;
  onRetryProfit: () => void;
}) {
  const info = PLATFORM_INFO[platform];
  const queryClient = useQueryClient();

  const [editing, setEditing] = useState(false);
  const [matchOpen, setMatchOpen] = useState(false);
  const listingSource = {
    key: `${productId}:${listing?.id ?? "new"}:${listing?.salePrice ?? ""}:${listing?.commissionRate ?? ""}:${listing?.barcode ?? ""}`,
    salePrice: listing?.salePrice ? String(listing.salePrice) : "",
    // %0 GEÇERLİ bir orandır: eskiden kutu boş görünüyor, kaydedilince "girilmemiş"e dönüyordu.
    commissionRate: listing?.commissionRate != null ? String(Math.round(listing.commissionRate * 10000) / 100) : "",
    listingBarcode: listing?.barcode ?? "",
  };
  const [listingDraft, setListingDraft] = useState(listingSource);
  const activeDraft = listingDraft.key === listingSource.key ? listingDraft : listingSource;
  const { salePrice, commissionRate, listingBarcode } = activeDraft;
  const updateListingDraft = (patch: Partial<Omit<typeof listingSource, "key">>) =>
    setListingDraft((current) => ({
      ...(current.key === listingSource.key ? current : listingSource),
      ...patch,
      key: listingSource.key,
    }));
  const setSalePrice = (value: string) => updateListingDraft({ salePrice: value });
  const setCommissionRate = (value: string) => updateListingDraft({ commissionRate: value });
  const setListingBarcode = (value: string) => updateListingDraft({ listingBarcode: value });

  // Barkod alanı pazaryeri kartlarında (Trendyol + Hepsiburada): her platformun sipariş-eşleşme
  // barkodu ayrı tutulur. Shopify ana ürün kaynağı → barkodu zaten oradan gelir, kartta gösterilmez.
  const showBarcodeField = platform !== "shopify";

  const createListing = useMutation({
    mutationFn: () =>
      fetchJson("/api/listings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          productId,
          platform,
          salePrice: parseFloat(salePrice) || 0,
          commissionRate: commissionRate.trim() !== "" && Number.isFinite(parseFloat(commissionRate)) ? parseFloat(commissionRate) / 100 : null,
          cargoCost: null, // kargo her zaman otomatik (manuel override kaldırıldı)
          ...(showBarcodeField ? { barcode: listingBarcode.trim() || null } : {}),
        }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["product", productId] });
      // Canlı kâr önizlemesini de tazele → yeni komisyon/fiyat/kargo ANINDA hesaba girsin
      // (yoksa oran etiketi güncellenir ama komisyon tutarı sayfaya tekrar girilene dek 0 kalır).
      queryClient.invalidateQueries({ queryKey: ["profit-preview", productId] });
      queryClient.invalidateQueries({ queryKey: ["price-lab", productId] });
      patchProductsInCache(queryClient, [productId]); // listede yalnız bu ürün (tüm liste değil)
      // Panel'in ilan sağlığı da bu ürünün kârını içeriyor (staleTime: Infinity → işaretlenmezse eski kalır).
      void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      toast.success(`${info.label} listing'i eklendi`);
      setEditing(false);
    },
    onError: () => toast.error("Eklenemedi"),
  });

  const updateListing = useMutation({
    mutationFn: () =>
      fetchJson(`/api/listings/${listing!.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          salePrice: parseFloat(salePrice) || 0,
          commissionRate: commissionRate.trim() !== "" && Number.isFinite(parseFloat(commissionRate)) ? parseFloat(commissionRate) / 100 : null,
          // cargoCost GÖNDERİLMEZ: her kayıtta null yazılıp ilandaki kargo bedeli siliniyordu (denetim).
          ...(showBarcodeField ? { barcode: listingBarcode.trim() || null } : {}),
        }),
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["product", productId] });
      // Canlı kâr önizlemesini de tazele → yeni komisyon/fiyat/kargo ANINDA hesaba girsin
      // (yoksa oran etiketi güncellenir ama komisyon tutarı sayfaya tekrar girilene dek 0 kalır).
      queryClient.invalidateQueries({ queryKey: ["profit-preview", productId] });
      queryClient.invalidateQueries({ queryKey: ["price-lab", productId] });
      patchProductsInCache(queryClient, [productId]); // listede yalnız bu ürün (tüm liste değil)
      // Panel'in ilan sağlığı da bu ürünün kârını içeriyor (staleTime: Infinity → işaretlenmezse eski kalır).
      void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      toast.success("Güncellendi");
      setEditing(false);
    },
    onError: () => toast.error("Güncellenemedi"),
  });

  // İlan silme geri alınamaz (komisyon ve barkod da gider) → iki adımlı onay.
  const [silmeSor, setSilmeSor] = useState(false);
  const deleteListing = useMutation({
    mutationFn: () => fetchJson(`/api/listings/${listing!.id}`, { method: "DELETE" }),
    onError: () => toast.error("İlan kaldırılamadı, tekrar dene"),
    onSettled: () => setSilmeSor(false),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["product", productId] });
      queryClient.invalidateQueries({ queryKey: ["profit-preview", productId] });
      queryClient.invalidateQueries({ queryKey: ["price-lab", productId] });
      patchProductsInCache(queryClient, [productId]); // listede yalnız bu ürün (tüm liste değil)
      // Panel'in ilan sağlığı da bu ürünün kârını içeriyor (staleTime: Infinity → işaretlenmezse eski kalır).
      void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      toast.success(`${info.label} listing kaldırıldı`);
    },
  });

  if (!listing) {
    return (
      <Card className="detay-kart rounded-2xl border-dashed border-white/[0.1] bg-transparent">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm flex items-center gap-2">
            <span
              className="inline-block w-2 h-2 rounded-full"
              style={{ backgroundColor: info.color }}
            />
            <span style={{ color: info.color }}>{info.label}</span>
          </CardTitle>
        </CardHeader>
        <CardContent>
          {editing ? (
            <div className="space-y-2">
              <div>
                <Label className="text-xs">Satış Fiyatı (TL)</Label>
                <Input
                  type="number"
                  min="0"
                  step="0.01"
                  value={salePrice}
                  onChange={(e) => setSalePrice(e.target.value)}
                  placeholder="0"
                />
              </div>
              <div>
                <Label className="text-xs">Komisyon (%) — boş bırak otomatik</Label>
                <Input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={commissionRate}
                  onChange={(e) => setCommissionRate(e.target.value)}
                  placeholder="örn. 14"
                />
              </div>
              {showBarcodeField && (
                <div>
                  <Label className="text-xs">{info.label} Barkodu</Label>
                  <Input
                    value={listingBarcode}
                    onChange={(e) => setListingBarcode(e.target.value)}
                    placeholder={`${info.label} siparişleri bununla eşleşir`}
                    className="font-mono"
                  />
                </div>
              )}
              <div className="flex gap-2 pt-1">
                <Button
                  size="sm"
                  className="flex-1"
                  onClick={() => createListing.mutate()}
                  disabled={createListing.isPending || !salePrice}
                >
                  Kaydet
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setEditing(false)}
                >
                  İptal
                </Button>
              </div>
            </div>
          ) : platform !== "shopify" ? (
            // Trendyol / HB: ürünler sayfasındaki gibi eşleştirme akışı (barkod yapıştır / listeden seç).
            <div className="space-y-2">
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={() => setMatchOpen(true)}
              >
                <Plus className="h-4 w-4 mr-1.5" /> Bu Platforma Ekle
              </Button>
              <button
                type="button"
                onClick={() => setEditing(true)}
                className="w-full text-[11px] text-muted-foreground hover:text-foreground transition-colors"
              >
                Listede yok mu? Manuel gir
              </button>
            </div>
          ) : (
            // Shopify ana ürün kaynağı — eşleştirme havuzu yok, manuel ekleme.
            <Button
              variant="outline"
              size="sm"
              className="w-full"
              onClick={() => setEditing(true)}
            >
              <Plus className="h-4 w-4 mr-1.5" /> Bu Platforma Ekle
            </Button>
          )}
          {matchOpen && platform !== "shopify" && (
            <MatchListingModal
              productId={productId}
              productName={productName}
              platform={platform}
              onClose={() => setMatchOpen(false)}
              onMatched={() => {
                queryClient.invalidateQueries({ queryKey: ["product", productId] });
                queryClient.invalidateQueries({ queryKey: ["profit-preview", productId] });
                queryClient.invalidateQueries({ queryKey: ["price-lab", productId] });
                patchProductsInCache(queryClient, [productId]);
              }}
            />
          )}
        </CardContent>
      </Card>
    );
  }

  const result = liveResult;
  const missingCost = hasCost === false;
  // Pasif ilan canlı önizlemeye HİÇ girmez (yalnız aktif ilanlar hesaplanır) → sonucu beklemek
  // sonsuza kadar "Hesaplanıyor" demek olurdu. Durumu açıkça yaz.
  const listingPaused = !listing.isActive;
  // Pazaryerinde (Trendyol/HB) komisyon kaynağı yok (override yok + kural eşleşmedi) → uyar ve
  // KÂR GÖSTERME; kart da şişkin kâra göre yeşil/kırmızı boyanmasın (lib/komisyon-bilinmiyor).
  const commissionMissing =
    Boolean(result) && komisyonBilinmiyor({ platform, commissionRate: listing?.commissionRate }, result ?? {});
  const isLoss = result && !commissionMissing && result.netProfit < 0;
  const isThin = result && !commissionMissing && !isLoss && result.profitMargin < 0.1;

  return (
    <Card
      className={cn(
        "detay-kart rounded-2xl transition-colors duration-300",
        isLoss && "border-rose-400/40 bg-[linear-gradient(180deg,rgba(244,63,94,0.07),transparent_45%),var(--card)]",
        !isLoss && isThin && "border-[#7A7EFF]/40 bg-[linear-gradient(180deg,rgba(122,126,255,0.07),transparent_45%),var(--card)]",
        result && !commissionMissing && !isLoss && !isThin && "border-emerald-400/30 bg-[linear-gradient(180deg,rgba(52,211,153,0.07),transparent_45%),var(--card)]",
        (!result || commissionMissing) && "border-white/[0.08]"
      )}
      style={
        result
          ? undefined
          : { borderTopColor: info.color, borderTopWidth: 3, borderTopStyle: "solid" }
      }
    >
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
          <CardTitle className="text-sm flex items-center gap-2">
            <span
              className="inline-block w-2 h-2 rounded-full"
              style={{ backgroundColor: info.color }}
            />
            <span style={{ color: info.color }}>{info.label}</span>
            {listingPaused && (
              <span className="text-[10px] uppercase tracking-wider text-muted-foreground/70">
                pasif
              </span>
            )}
          </CardTitle>
          <div className="flex gap-0.5">
            <Button
              variant="ghost"
              size="icon"
              className="h-6 w-6"
              onClick={() => setEditing((v) => !v)}
              title="Düzenle"
            >
              <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className={cn(
                "h-6 w-6 text-rose-400/70 hover:text-rose-400 transition-all",
                silmeSor && "w-auto px-2 text-[11px] font-medium text-rose-300 bg-rose-500/15 hover:bg-rose-500/25"
              )}
              disabled={deleteListing.isPending}
              onClick={() => (silmeSor ? deleteListing.mutate() : setSilmeSor(true))}
              onBlur={() => setSilmeSor(false)}
              title={silmeSor ? "Kaldırmak için tekrar tıkla" : "İlanı kaldır"}
            >
              <Trash2 className="h-3 w-3" />
              {silmeSor && <span className="animate-in fade-in duration-150">Emin misin?</span>}
            </Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {editing ? (
          <div className="space-y-2">
            <div>
              <Label className="text-xs">Satış Fiyatı</Label>
              <Input
                type="number"
                min="0"
                step="0.01"
                value={salePrice}
                onChange={(e) => setSalePrice(e.target.value)}
              />
            </div>
            <div>
              <Label className="text-xs">Komisyon (%)</Label>
              <Input
                type="number"
                min="0"
                max="100"
                step="0.01"
                value={commissionRate}
                onChange={(e) => setCommissionRate(e.target.value)}
                placeholder="otomatik"
              />
            </div>
            {showBarcodeField && (
              <div>
                <Label className="text-xs">{info.label} Barkodu</Label>
                <Input
                  value={listingBarcode}
                  onChange={(e) => setListingBarcode(e.target.value)}
                  placeholder={`${info.label} siparişleri bununla eşleşir`}
                  className="font-mono"
                />
              </div>
            )}
            <div className="flex gap-2">
              <Button
                size="sm"
                className="flex-1"
                onClick={() => updateListing.mutate()}
                disabled={updateListing.isPending}
              >
                Kaydet
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                İptal
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div>
              <p className="text-[10px] uppercase tracking-wider text-muted-foreground/80">
                Satış Fiyatı
              </p>
              <AnimatedNumber
                value={listing.salePrice}
                durationMs={420}
                format={(n) => formatCurrency(n)}
                className="block text-2xl font-bold tabular-nums mt-0.5"
              />
            </div>

            {showBarcodeField && (
              <div className="flex items-center gap-1.5 text-[11px]">
                <span className="uppercase tracking-wider text-[10px] text-muted-foreground/80">Barkod</span>
                {listing.barcode ? (
                  <span className="font-mono text-foreground">{listing.barcode}</span>
                ) : (
                  <span className="text-[#A9AEFF]">girilmedi — siparişler eşleşmeyebilir</span>
                )}
              </div>
            )}

            {commissionMissing && (
              <div className="flex items-start gap-2 text-xs text-rose-300 bg-rose-500/10 border border-rose-400/30 rounded-md px-2.5 py-2 font-medium">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>
                  {`${info.label} komisyonu girilmemiş, kâr hesaplanamıyor. `}
                  Düzenle&apos;den komisyon oranını gir veya Komisyon Kuralları&apos;na ekle.
                </span>
              </div>
            )}

            {listingPaused ? (
              <div className="flex items-start gap-2 text-xs text-muted-foreground animate-in fade-in duration-300">
                <PauseCircle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>İlan şu an pasif — bu ürün için kâr hesaplanmıyor.</span>
              </div>
            ) : profitState === "hesaplanamadi" ? (
              <ProfitUnavailable onRetry={onRetryProfit} />
            ) : profitState === "yukleniyor" || hasCost === null ? (
              <div className="space-y-2 pt-1" aria-busy="true">
                <Skeleton className="h-3 w-20" />
                <Skeleton className="h-6 w-28" />
                <Skeleton className="h-3 w-full" />
                <Skeleton className="h-3 w-2/3" />
              </div>
            ) : commissionMissing ? null : missingCost ? (
              // Komisyonu bilinmeyen ilanda kâr gösterilmez (lib/komisyon-bilinmiyor) — uyarı yukarıda.
              <div className="flex items-start gap-2 text-xs text-[#A9AEFF]">
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                <span>Üretim maliyeti girilmedi — net kâr hesaplanamaz</span>
              </div>
            ) : result ? (
              <>
                <Separator />
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <p className="text-[10px] uppercase tracking-wider text-muted-foreground/80">
                      Net Kâr
                    </p>
                    {/* Kâr AKARAK değişir: maliyeti kurcalarken rakam zıplamaz, yönü hissedilir. */}
                    <AnimatedNumber
                      value={result.netProfit}
                      durationMs={480}
                      format={(n) => formatCurrency(n)}
                      className={cn(
                        "block text-lg font-bold tabular-nums transition-colors",
                        isLoss
                          ? "text-rose-400"
                          : isThin
                            ? "text-[#A9AEFF]"
                            : "text-emerald-400"
                      )}
                    />
                  </div>
                  <div>
                    <p className="text-[10px] uppercase tracking-wider text-muted-foreground/80">
                      Marj
                    </p>
                    <AnimatedNumber
                      value={result.profitMargin}
                      durationMs={480}
                      format={(n) => formatPercent(n)}
                      className="block text-lg font-bold tabular-nums"
                    />
                  </div>
                </div>

                <ProfitAssumptionNotes
                  desiMissing={desiMissing}
                  cargoRuleMissing={cargoRuleMissingFor(platform, listing, result)}
                />

                {result.minOrderQty > 1 && (
                  <div
                    className="rounded-md bg-[#7A7EFF]/12 text-[#C9D2F2] px-2 py-1 text-[11px] font-medium"
                    title="Trendyol min sipariş adedi — kâr bu adetlik sipariş üzerinden hesaplandı"
                  >
                    Trendyol min sipariş: {result.minOrderQty} adet · kâr {formatCurrency(result.salePrice * result.minOrderQty)} ciro üzerinden
                  </div>
                )}

                <Separator />

                <div className="space-y-1 text-[11px] tabular-nums">
                  {result.minOrderQty > 1 && (
                    <p className="text-[10px] uppercase tracking-wider text-muted-foreground/80 pb-0.5">
                      {result.minOrderQty} adetlik sipariş üzerinden
                    </p>
                  )}
                  <div className="flex justify-between text-muted-foreground">
                    {/* Diğer satırlar SİPARİŞ toplamı (×adet); KDV tek adetti → satırlar toplanınca
                        net kâr çıkmıyordu. Hesap aynı, yalnız gösterim aynı ölçeğe getirildi. */}
                    <span>KDV (%{result.vatRate})</span>
                    <span>−{formatCurrency(result.vatAmount * result.minOrderQty)}</span>
                  </div>
                  <div className="flex justify-between text-muted-foreground">
                    <span>Ürün + Paketleme</span>
                    <span>
                      −{formatCurrency(result.productCost + result.packagingCost)}
                    </span>
                  </div>
                  <div className="flex justify-between text-muted-foreground">
                    <span>
                      Komisyon
                      {listing.commissionRate !== null && (
                        <span className="opacity-60 ml-1">
                          (%{(listing.commissionRate * 100).toFixed(1)})
                        </span>
                      )}
                    </span>
                    <span>−{formatCurrency(result.commissionCost)}</span>
                  </div>
                  <div className="flex justify-between text-muted-foreground">
                    <span>Kargo</span>
                    <span>−{formatCurrency(result.cargoCost)}</span>
                  </div>
                  {/* Reklam payı: günlük reklam bütçesinin bu ürünün cirosuna düşen kısmı.
                      Bütçe girilmemişse 0 → satır hiç görünmez. */}
                  {result.adCost > 0 && (
                    <div className="flex justify-between text-muted-foreground">
                      <span>
                        Reklam payı
                        <span className="opacity-60 ml-1">
                          (%{((result.adCost / (result.effectiveSalePrice * result.minOrderQty)) * 100).toFixed(1)})
                        </span>
                      </span>
                      <span>−{formatCurrency(result.adCost)}</span>
                    </div>
                  )}
                  {/* Gider kuralları + pazaryerinin kendi kesintileri (tahsilat / pazarlama ve hizmet
                      bedeli, kuralın yerine geçen hizmet bedeli) — satırların toplamı motorun düştüğü
                      tutar (core/ilan-dokumu). Sipariş ölçeğinde gösterilir. */}
                  {ilanGiderSatirlari(platform, result).map((satir) => (
                    <div key={satir.key} className="flex justify-between text-muted-foreground">
                      <span>{satir.ad}</span>
                      <span>−{formatCurrency(satir.tutar)}</span>
                    </div>
                  ))}
                  {result.inputVatCredit > 0 && (
                    <div
                      className="flex justify-between text-emerald-400 font-medium pt-0.5"
                      title="Komisyon, kargo, platform ve filament faturalarındaki indirilebilen KDV"
                    >
                      <span>KDV İadesi</span>
                      <span>+{formatCurrency(result.inputVatCredit)}</span>
                    </div>
                  )}
                </div>
              </>
            ) : (
              // Buraya düşmek "hesap hazır ama sonuç yok" demek → boş bırakma, durumu söyle.
              <ProfitUnavailable onRetry={onRetryProfit} />
            )}

            {listing.lastSyncedAt && (
              <div className="text-[10px] text-muted-foreground/70 flex justify-end pt-1">
                <span>
                  Sync: {new Date(listing.lastSyncedAt).toLocaleDateString("tr-TR")}
                </span>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
