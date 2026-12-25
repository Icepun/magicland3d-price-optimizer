"use client";

import { use, useState, useEffect, useMemo, memo, useCallback, useDeferredValue, useRef } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { patchProductsInCache, urunAlaniniDegistir, urunListesiniYamala } from "@/lib/products-cache";
import { useProductAlias } from "@/lib/use-product-alias";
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
import { ShopifySecModal } from "@/components/products/ShopifySecModal";
import { komisyonTamamla } from "@/lib/komisyon-tamamla-istemci";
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
import { ilanDegisikligi, ilanFormu } from "@/lib/listing-edit";
import { maliyetDurumu, type MaliyetDurumu } from "@/core/cost-snapshot";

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
      desi: number | null;
      cost: MaliyetDurumu["cost"];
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

interface VariantCostAttempt {
  productId: string;
  values: CostValues;
  memberIds: string[];
  expectedCosts: MaliyetDurumu[];
}

function maliyetIstegi(v: CostValues) {
  const { desi, filamentTypeId, packagingOptionId, ...fields } = v;
  return {
    desi,
    cost: {
      ...fields,
      costMode: "detailed",
      filamentTypeId: filamentTypeId || null,
      packagingOptionId: packagingOptionId || null,
    },
  };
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
  // Eski üründeki kayıt sırası ve açık onay, yeni varyanta taşınmasın.
  return <ProductDetailView key={id} id={id} />;
}

function ProductDetailView({ id }: { id: string }) {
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
    queryFn: ({ signal }) => fetchJson(`/api/products/${id}`, { signal }),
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

  const { data: filaments, isError: filamentsFailed } = useQuery<FilamentType[]>({
    queryKey: ["filament-types"],
    queryFn: () => fetchJson("/api/filament-types"),
    // Filament türleri nadir değişir → uzun taze; ekleme/düzenleme mutasyonları invalidate eder.
    staleTime: 10 * 60_000,
  });

  const { data: globalSettings, isError: settingsFailed } = useQuery<Record<string, string>>({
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
  const [aliasDraft, setAliasDraft] = useState<{ productId: string; value: string; original: string } | null>(null);
  const aliasInput = aliasDraft?.productId === productKey ? aliasDraft.value : aliasSource;
  const [imageEditorOpen, setImageEditorOpen] = useState(false);
  // Ürün adı yerinde düzenlenir (başlığa tıkla → yaz → Enter). Shopify'dan eklenen ürünün adı da
  // burada değiştirilir; fiyat tazelemesi adı ezmez.
  const [adTaslak, setAdTaslak] = useState<string | null>(null);
  const router = useRouter();
  const [kaldirSor, setKaldirSor] = useState(false);

  // Paketleme ayarları — globalSettings değişmedikçe yeniden parse etme (her render'da JSON.parse YOK).
  const packagingSettings = useMemo(() => parsePackagingSettings(globalSettings ?? {}), [globalSettings]);

  // ── İzole maliyet formu ⇄ parent köprüsü ──
  // CostEditor tüm input state'ini LOCAL tutar; 250ms debounce'la buraya bildirir. Böylece tuşa
  // basınca yalnız o küçük kart render olur; bu dev sayfa (3 platform kartı + grafikler) DEĞİL.
  // FORM NESLİ: sunucudan taze maliyet geldiğinde (Yenile / açılış tazelemesi) ve yazılmamış yerel
  // değişiklik YOKSA form yeniden tohumlanır. Eskiden form yalnız ürün kimliği değişince doluyordu:
  // telefonda değişen maliyet görünmüyor, tek alana dokunmak telefondaki düzenlemeyi eziyordu.
  const [formNesli, setFormNesli] = useState(0);
  const sonOnay = useRef<MaliyetDurumu | null>(null);
  const cakisma = useRef(false);
  const [cakismaMesaji, setCakismaMesaji] = useState("");
  const cakismayiBildir = (mesaj: string) => {
    cakisma.current = true;
    setCakismaMesaji(mesaj);
  };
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
  const pendingInput = useRef(false);
  const handleCostEdit = useCallback(() => { pendingInput.current = true; }, []);
  const handleCostChange = useCallback((v: CostValues) => {
    pendingInput.current = false;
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

  // Aynı ürüne sunucudan yeni veri geldiğinde revizyon geriye gitmemeli.
  // Farklı ürüne geçişte bileşenin anahtarı değişir ve sayaçlar yeniden başlar.
  useEffect(() => {
    latestCostRef.current = seededCostValues;
    attemptedCostRevisionRef.current = costRevisionRef.current;
    sonOnay.current = product ? maliyetDurumu(product) : null;
    // Formun açılışı dışında yalnız sunucunun onayladığı yazma başlangıcı değiştirir.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productKey, seededCostValues]);

  // En son GÖNDERİLEN kayıt revizyonu. Tekrar denemesi bekleyen eski bir kayıt (A), sayfadan
  // çıkarken gönderilen yeni kayıttan (B) sonra varırsa eski değerleri yazıyordu (denetim).
  const sonGonderilenRevizyonRef = useRef(0);
  const sonKayitBasarisizRef = useRef(false);
  const saveCostMutation = useMutation({
    scope: { id: `product-cost:${id}` },
    mutationFn: async ({ productId, values: v, revision }: CostSaveAttempt) => {
      if (cakisma.current || !sonOnay.current || revision < sonGonderilenRevizyonRef.current) {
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
          body: JSON.stringify({ ...maliyetIstegi(v), expectedCost: sonOnay.current }),
        });
        if (!r.ok) {
          // Sunucu reddettiyse SEBEBİ kullanıcıya göster (eskiden yalnız "HTTP 500" vardı ve
          // formdaki hiçbir alanın kaydedilmediği ekranda hiç görünmüyordu).
          const j = (await r.json().catch(() => null)) as { error?: string } | null;
          throw Object.assign(new Error(j?.error || "Kaydedilemedi"), { status: r.status });
        }
        const data = await r.json() as { saved?: MaliyetDurumu };
        if (!data.saved || data.saved.id !== productId) throw new Error("Maliyet doğrulanamadı.");
        sonOnay.current = data.saved;
        return data;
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
      // Beklerken gelen stok, görsel ve kimlik güncellemelerini geri alma.
      const prev = ctx?.prev;
      if (prev) queryClient.setQueryData<ProductDetail>(["product", ctx.productId], old =>
        old ? { ...old, cost: prev.cost, desi: prev.desi } : old
      );
      const status = (e as { status?: number })?.status ?? 0;
      if (status === 409) {
        cakismayiBildir(e.message);
        void patchProductsInCache(queryClient, [vars.productId]);
      }
      toast.error(
        status >= 400 && status < 500
          ? e.message // sunucunun kısa açıklaması ("Fire en fazla %100 olabilir")
          : "Kaydedilemedi — alanlardaki değişiklikler korunuyor"
      );
    },
    onSuccess: (_data, { productId }) => {
      sonKayitBasarisizRef.current = false;
      void queryClient.invalidateQueries({ queryKey: ["orders"], refetchType: "none" });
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
    // Aynı ürünün otomatik kaydı ve grup kaydı birbirini geçemez.
    scope: { id: `product-cost:${id}` },
    mutationFn: async ({ productId, values, memberIds, expectedCosts }: VariantCostAttempt) => {
      const onay = sonOnay.current;
      if (cakisma.current || !onay) throw new Error("Önce güncel maliyeti yükle.");
      // Aynı sırada tamamlanan otomatik kaydı yalnız kaynak üründe kullan.
      const data = await fetchJson<{ count: number; ids: string[]; saved: MaliyetDurumu[] }>(
        `/api/products/${productId}/apply-cost-to-variants`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...maliyetIstegi(values), memberIds,
            expectedCosts: expectedCosts.map(m => m.id === productId ? onay : m) }),
        });
      sonOnay.current = data.saved.find(m => m.id === productId) ?? null;
      return data;
    },
    meta: { blocking: true },
    onSuccess: ({ count, ids, saved }, { productId, values }) => {
      void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      void queryClient.invalidateQueries({ queryKey: ["orders"], refetchType: "none" });
      // Onay anındaki formu aynı üründe de hemen göster. Yeni bir düzenleme varsa onu koru.
      const { desi, cost: { ekFilamentler, ...cost } } = maliyetIstegi(values);
      const durumlar = new Map(saved.map(m => [m.id, m]));
      queryClient.setQueryData<ProductDetail>(["product", productId], old => old ? {
        ...old, desi,
        variantGroup: old.variantGroup && { ...old.variantGroup,
          products: old.variantGroup.products.map(m => ({ ...m, ...durumlar.get(m.id) })) },
        cost: { ...old.cost, ...cost, ekFilamentlerJson: ekFilamentleriYaz(ekFilamentler) } as ProductDetail["cost"],
      } : old);
      const group = new Set(ids);
      queryClient.removeQueries({
        type: "inactive",
        predicate: ({ queryKey: [key, pid] }) =>
          group.has(String(pid)) && (key === "profit-preview" || key === "price-lab" || (key === "product" && pid !== productId)),
      });
      void patchProductsInCache(queryClient, ids);
      toast.success(`Maliyet ${count} varyanta uygulandı`);
    },
    onError: (error: Error) => {
      if ((error as { status?: number }).status === 409) cakismayiBildir(error.message);
      toast.error(error.message || "Varyantlara uygulanamadı");
    },
  });

  // Takma ad, listedekiyle aynı karşılaştırmalı kaydı kullanır.
  const saveIdentityMutation = useProductAlias();

  const adKaydetMutation = useMutation({
    mutationFn: (name: string) =>
      fetchJson(`/api/products/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      }),
    onMutate: async (name) => {
      await queryClient.cancelQueries({ queryKey: ["product", id] });
      return { geriAl: urunAlaniniDegistir(queryClient, id, "name", name) };
    },
    onError: (e: Error, _v, ctx) => {
      ctx?.geriAl();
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
      return { geriAl: urunAlaniniDegistir(queryClient, id, "madeToOrder", madeToOrder) };
    },
    onError: (_e, _v, ctx) => {
      ctx?.geriAl();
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
  // Stok, görsel ve iyimser maliyet kaydı ürün nesnesini değiştirir. Bunlar
  // aynı form ve aynı fiyat girdileriyle yeniden hedef fiyat hesabı başlatmasın.
  const { name, categoryName, currentSalePrice, commissionRate, listings } = product ?? {};
  const pricingInputs = useMemo(() => {
    if (pricingRulesFailed || !productKey || !listings || name == null || categoryName == null ||
        currentSalePrice == null || !filaments || !globalSettings || !adBudgetData ||
        !commissionRules || !cargoRules || !expenseRules) return undefined;
    return {
      product: { id: productKey, name, categoryName, currentSalePrice, commissionRate, listings },
      filaments,
      settings: globalSettings,
      commissionRules,
      cargoRules,
      adRates: Object.fromEntries(Object.entries(adBudgetData.oranlar ?? {}).map(([p, o]) => [p, o.oran])),
      expenseRules,
    };
  }, [pricingRulesFailed, productKey, listings, name, categoryName, currentSalePrice, commissionRate,
    filaments, globalSettings, adBudgetData, commissionRules, cargoRules, expenseRules]);
  const preview: ProfitPreview | undefined = useMemo(() => {
    if (!pricingInputs || !costValues) return undefined;
    return computeProfitPreview({ ...pricingInputs, cost: costValues });
  }, [pricingInputs, costValues]);

  // Kâr hangi VARSAYIMLARLA çıktı? Fiyatı bu ekranda belirlediğimiz için eksik girdiyi burada
  // söylemek şart: desi boşken kargo 1 desi kabul edilir, ürüne uyan kargo fiyatı yoksa kargo 0₺
  // sayılır — iki durumda da kâr olduğundan yüksek görünür. (Hesap DEĞİŞMEZ, yalnız uyarılır.)
  // Desi 0 bilinçli bir değerdir → uyarı üretmez; yalnız hiç girilmemişse (null) uyarılır.
  const desiMissing = costValues ? costValues.desi == null : false;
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
    if (!pricingInputs || !deferredCost) return undefined;
    return computePriceLab({ ...pricingInputs, cost: deferredCost });
  }, [pricingInputs, deferredCost]);

  // Maliyet OTOMATİK kaydedilir (costValues değişince 800ms sonra) — optimistic, "Kaydet" butonu yok.
  // Form, ürünün kayıtlı maliyetiyle aynıysa kaydetmez (ilk yükleme / değişiklik yok → gereksiz yazma yok).
  useEffect(() => {
    if (cakisma.current || !product || !costValues || applyCostToVariantsMutation.isPending) return;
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
      if (cakisma.current || !values || pendingInput.current || latestRevision <= attemptedCostRevisionRef.current || saveCostMutation.isPending) return;
      attemptedCostRevisionRef.current = latestRevision;
      saveCostMutation.mutate({ productId: id, values, revision: latestRevision });
    }, 800);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [costValues, product, saveCostMutation.isPending, applyCostToVariantsMutation.isPending]);

  // Bekleyen kaydı HEMEN yaz — form sökülürken (varyant değişimi / sayfadan çıkış) çağrılır.
  // Yazma zinciri ~1sn sürüyordu (250ms form → 800ms otomatik kayıt); o süre dolmadan çıkanın
  // değişikliği kayboluyordu. Kıyas cache'teki KAYITLI değerle yapılır: sayfa o an başka bir
  // ürüne geçmiş olabilir, bu yüzden render'daki `product` kullanılamaz.
  const saveCostMutate = saveCostMutation.mutate;
  const flushCostSave = useCallback(
    (productId: string, values: CostValues) => {
      // Sunucudan yeni değer geldiğinde eski form sökülür. Önceden kaydedilen
      // formu tekrar göndermek diğer cihazdaki daha yeni maliyeti ezerdi.
      if (cakisma.current) return;
      if (!pendingInput.current && !sonKayitBasarisizRef.current &&
          costRevisionRef.current <= attemptedCostRevisionRef.current) return;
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
      pendingInput.current ||
      savePendingRef.current ||
      sonKayitBasarisizRef.current ||
      costRevisionRef.current > attemptedCostRevisionRef.current;
    if (yazilmamis || cakisma.current) return;
    const form = latestCostRef.current;
    if (form && costValuesEqual(costValuesOf(taze), form)) return;
    setCostDraft(null);
    setFormNesli((n) => n + 1);
  }, []);
  useEffect(() => {
    // Hızlı yanıtta React iki çizim arasında hem çekime başlar hem bitirir.
    // Her yeni veriyi denetle. Form kirliyken veya yazma sürerken üstüne yazılmaz.
    if (detayAlindi && !detayCekiliyor) formuTazeVeriyleEsle(product);
  }, [detayAlindi, detayCekiliyor, formuTazeVeriyleEsle, product]);

  // Tıklama anındaki değerleri ve onaylanan üyeleri sabitle. Formun 250 ms'lik
  // önizleme gecikmesi, son düzenlemeden hemen sonra verilen onayı etkilemez.
  const [applyDraft, setApplyDraft] = useState<VariantCostAttempt | null>(null);
  const members = product?.variantGroup?.products;
  const handleApplyToVariants = useCallback((values: CostValues) => {
    if (!members || members.length < 2) return;
    if (members.some(m => m.cost === undefined || m.desi === undefined)) {
      toast.error("Varyant bilgileri eksik. Ürünü yenile.");
      return;
    }
    setApplyDraft({ productId: id, values, memberIds: members.map(m => m.id),
      expectedCosts: members.map(maliyetDurumu) });
  }, [id, members]);

  const guncelMaliyetiYukle = async () => {
    const r = await refetchProduct();
    if (!r.isSuccess || !r.data) { toast.error("Ürün yenilenemedi. Form korundu."); return; }
    pendingInput.current = false;
    sonKayitBasarisizRef.current = false;
    attemptedCostRevisionRef.current = costRevisionRef.current;
    sonOnay.current = maliyetDurumu(r.data);
    cakisma.current = false;
    setCakismaMesaji("");
    setCostDraft(null);
    setFormNesli(n => n + 1);
  };

  // Bu ürünü elle tazele (her ihtimale karşı) — uygulama mount'ta otomatik refetch yapmaz, bu yüzden
  // başka cihazdaki değişiklik veya kargo/komisyon kuralı güncellemesi için manuel yenileme.
  const [refreshing, setRefreshing] = useState(false);
  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const anahtarlar = [
        ["product", id], ["commission-rules"], ["cargo-rules"], ["expense-rules"],
        ["app-settings"], ["filament-types"], ["ad-budgets"], ["price-history", id], ["product-models", id],
      ];
      await Promise.all(anahtarlar.map(queryKey =>
        queryClient.refetchQueries({ queryKey, type: "active" }, { throwOnError: true })
      ));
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

  // Yenileme hatası önceden yüklenmiş formu sökmemeli. Taslak CostEditor içinde.
  if (!product) {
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
      {isError && (
        <p role="alert" className="rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-500">
          Ürün yenilenemedi. Ekrandaki bilgiler güncel olmayabilir.
        </p>
      )}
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
                onFocus={() => setAliasDraft({ productId: productKey, original: aliasSource, value: aliasSource })}
                onChange={(e) => setAliasDraft({
                  productId: productKey, original: aliasDraft?.original ?? aliasSource, value: e.target.value,
                })}
                onBlur={() => {
                  setAliasDraft(null);
                  if (aliasDraft?.productId !== productKey || aliasInput.trim() === aliasDraft.original.trim()) return;
                  saveIdentityMutation.mutate({
                    id, alias: aliasInput.trim() || null, expectedAlias: aliasDraft.original || null,
                  }, { onSuccess: () => toast.success("Kaydedildi") });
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
                    onCommit={(next, initial) => setStock(id, next, initial)}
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
          {filaments && globalSettings ? (
            <CostEditor
              key={`${id}:${formNesli}`}
              productId={id}
              initial={initialCost}
              filaments={filaments}
              packagingSettings={packagingSettings}
              globalSettings={globalSettings}
              savePending={saveCostMutation.isPending}
              conflict={cakismaMesaji}
              onReload={() => void guncelMaliyetiYukle()}
              reloading={detayCekiliyor}
              variantCount={product.variantGroup?.products?.length ?? 0}
              applyPending={applyCostToVariantsMutation.isPending}
              onApply={handleApplyToVariants}
              onEdit={handleCostEdit}
              onChange={handleCostChange}
              onFlush={flushCostSave}
            />
          ) : filamentsFailed || settingsFailed ? (
            <ProfitUnavailable onRetry={retryPricingRules} />
          ) : (
            <Skeleton className="h-[560px] rounded-xl" />
          )}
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
                    key={listing?.id ?? "new"}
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
        open={applyDraft !== null}
        onOpenChange={(open) => !open && setApplyDraft(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Tüm varyantlara uygulansın mı?</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            Bu maliyet ve desi, gruptaki{" "}
            <strong className="text-foreground tabular-nums">
              {applyDraft?.memberIds.length ?? 0} ürünün
            </strong>{" "}
            hepsine yazılacak. Eski maliyetleri geri getiremezsin.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setApplyDraft(null)}>
              Vazgeç
            </Button>
            <Button
              disabled={!applyDraft || applyCostToVariantsMutation.isPending}
              onClick={() => {
                if (!applyDraft) return;
                applyCostToVariantsMutation.mutate(applyDraft);
                setApplyDraft(null);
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

  const [matchOpen, setMatchOpen] = useState(false);
  const [listingDraft, setListingDraft] = useState<ReturnType<typeof ilanFormu> | null>(null);
  const editing = listingDraft !== null;
  const setEditing = (open: boolean) => setListingDraft(open ? ilanFormu(listing) : null);
  const activeDraft = listingDraft ?? ilanFormu(listing);
  const { salePrice, commissionRate, listingBarcode } = activeDraft;
  const updateListingDraft = (patch: Partial<Omit<typeof activeDraft, "ilan">>) =>
    setListingDraft(current => current ? { ...current, ...patch } : current);
  const ilanHatasi = (error: Error) => {
    if ([404, 409].includes((error as { status?: number }).status ?? 0)) {
      setEditing(false);
      void queryClient.invalidateQueries({ queryKey: ["product", productId] });
      void patchProductsInCache(queryClient, [productId]);
    }
    toast.error(error.message);
  };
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
          ...ilanDegisikligi(activeDraft, showBarcodeField),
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
      toast.success(`${info.label} ilanı eklendi`);
      if (platform === "trendyol" || platform === "hepsiburada") void komisyonTamamla(queryClient, [productId]);
      setEditing(false);
    },
    onError: ilanHatasi,
  });

  const updateListing = useMutation({
    mutationFn: async () => {
      const body = ilanDegisikligi(activeDraft, showBarcodeField);
      if (!body) return false;
      await fetchJson(`/api/listings/${activeDraft.ilan!.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      return true;
    },
    onSuccess: changed => {
      if (!changed) { setEditing(false); return; }
      queryClient.invalidateQueries({ queryKey: ["product", productId] });
      // Canlı kâr önizlemesini de tazele → yeni komisyon/fiyat/kargo ANINDA hesaba girsin
      // (yoksa oran etiketi güncellenir ama komisyon tutarı sayfaya tekrar girilene dek 0 kalır).
      queryClient.invalidateQueries({ queryKey: ["profit-preview", productId] });
      queryClient.invalidateQueries({ queryKey: ["price-lab", productId] });
      patchProductsInCache(queryClient, [productId]); // listede yalnız bu ürün (tüm liste değil)
      // Panel'in ilan sağlığı da bu ürünün kârını içeriyor (staleTime: Infinity → işaretlenmezse eski kalır).
      void queryClient.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      void queryClient.invalidateQueries({ queryKey: ["price-history", productId] });
      toast.success("Güncellendi");
      setEditing(false);
    },
    onError: ilanHatasi,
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
          ) : (
            // Her platformda önce listeden seçilir; listede yoksa elle girilir.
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
          )}
          {matchOpen && platform === "shopify" && (
            <ShopifySecModal
              productId={productId}
              productName={productName}
              onClose={() => setMatchOpen(false)}
              onManuel={() => {
                setMatchOpen(false);
                setEditing(true);
              }}
            />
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
              onClick={() => setEditing(!editing)}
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
