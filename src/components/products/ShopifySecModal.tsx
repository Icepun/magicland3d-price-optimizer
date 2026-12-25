"use client";

import { useDeferredValue, useMemo, useState, type UIEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Loader2, Plus, RefreshCw, Search } from "lucide-react";
import { toast } from "sonner";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { fetchJson } from "@/lib/fetch-json";
import { formatCurrency } from "@/lib/format";
import { patchProductsInCache } from "@/lib/products-cache";
import {
  SHOPIFY_KATALOG_ANAHTARI,
  SHOPIFY_OZET_ANAHTARI,
  baglamaAdaylari,
  sadeMetin,
  type BaglamaAdayi,
  type KatalogFarki,
} from "@/lib/shopify-katalog";
import { cn } from "@/lib/utils";
import { PazaryeriGorseli } from "./pazaryeri-gorseli";

type KatalogYaniti = { bagli: false } | ({ bagli: true; magaza: string } & KatalogFarki);

const SAYFA = 60;

/**
 * Var olan ürüne Shopify ilanı seç: tek tıkla bağlanır, fiyat ve stok Shopify'dan gelir.
 * Diğer pazaryerlerindeki `MatchListingModal`ın karşılığı; Shopify'ın ayrı havuzu yoktur, liste
 * mağaza kataloğundan (başka ürüne bağlı olmayanlar) gelir.
 */
export function ShopifySecModal({
  productId,
  productName,
  onClose,
  onManuel,
}: {
  productId: string;
  productName: string;
  onClose: () => void;
  /** Verilirse "elle gir" seçeneği de görünür. */
  onManuel?: () => void;
}) {
  const qc = useQueryClient();
  const [arama, setArama] = useState("");
  const aranan = useDeferredValue(sadeMetin(arama.trim()));
  const [pencere, setPencere] = useState({ aranan: "", adet: SAYFA });
  const [baglandi, setBaglandi] = useState<string | null>(null);

  const { data, isLoading, error, refetch, isFetching } = useQuery<KatalogYaniti>({
    queryKey: SHOPIFY_KATALOG_ANAHTARI,
    queryFn: () => fetchJson("/api/shopify/katalog"),
    staleTime: 60_000,
    refetchOnMount: true,
  });

  const adaylar = useMemo(
    () => (data?.bagli ? baglamaAdaylari(data, { id: productId, ad: productName }) : []),
    [data, productId, productName]
  );
  const suzulen = useMemo(() => {
    if (!aranan) return adaylar;
    const parcalar = aranan.split(/\s+/);
    return adaylar.filter((a) => {
      const metin = sadeMetin(`${a.ad} ${a.sku ?? ""} ${a.barkod ?? ""}`);
      return parcalar.every((p) => metin.includes(p));
    });
  }, [adaylar, aranan]);

  const adet = pencere.aranan === aranan ? pencere.adet : SAYFA;
  const gorunen = suzulen.slice(0, adet);
  const benzerler = gorunen.filter((a) => a.benzer);
  const digerleri = gorunen.filter((a) => !a.benzer);

  const bagla = useMutation({
    // Yan etkiler mutationFn içinde: pencere istek sürerken kapatılsa da ekran tazelenir.
    mutationFn: async (aday: BaglamaAdayi) => {
      try {
        await fetchJson("/api/shopify/bagla", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ varyantId: aday.varyantId, urunId: productId }),
        });
      } catch (e) {
        toast.error("Eklenemedi", { description: e instanceof Error ? e.message : undefined });
        void qc.invalidateQueries({ queryKey: SHOPIFY_KATALOG_ANAHTARI });
        throw e;
      }
      // Önce satırda onay işareti görünsün; ürün tazelenince kart değişir ve pencere onunla kapanır.
      setBaglandi(aday.varyantId);
      await new Promise((r) => window.setTimeout(r, 400));
      onClose();
      toast.success("Shopify'a eklendi", { description: `${aday.ad} · ${formatCurrency(aday.fiyat)}` });
      void qc.invalidateQueries({ queryKey: ["product", productId] });
      void qc.invalidateQueries({ queryKey: ["profit-preview", productId] });
      void qc.invalidateQueries({ queryKey: ["price-lab", productId] });
      void qc.invalidateQueries({ queryKey: SHOPIFY_OZET_ANAHTARI });
      void qc.invalidateQueries({ queryKey: ["dashboard"], refetchType: "none" });
      void qc.invalidateQueries({ queryKey: SHOPIFY_KATALOG_ANAHTARI });
      void patchProductsInCache(qc, [productId]);
    },
  });

  const tazele = useMutation({
    mutationFn: () => fetchJson<KatalogYaniti>("/api/shopify/katalog?tazele=1"),
    onSuccess: (yeni) => {
      qc.setQueryData(SHOPIFY_KATALOG_ANAHTARI, yeni);
      void qc.invalidateQueries({ queryKey: SHOPIFY_OZET_ANAHTARI });
    },
    onError: (e) => toast.error("Shopify'a ulaşılamadı", { description: e instanceof Error ? e.message : undefined }),
  });

  const kaydirildi = (e: UIEvent<HTMLDivElement>) => {
    const el = e.currentTarget;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 240 && adet < suzulen.length) {
      setPencere({ aranan, adet: adet + SAYFA });
    }
  };

  const mesgul = bagla.isPending || baglandi !== null;
  const satir = (a: BaglamaAdayi, sira: number) => (
    <Satir
      key={a.varyantId}
      aday={a}
      sira={sira}
      durum={
        baglandi === a.varyantId
          ? "tamam"
          : bagla.isPending && bagla.variables?.varyantId === a.varyantId
            ? "suruyor"
            : "bos"
      }
      kapali={mesgul}
      onSec={() => bagla.mutate(a)}
    />
  );

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="flex max-h-[80vh] max-w-2xl flex-col">
        <DialogHeader>
          <DialogTitle>Shopify ürününü seç</DialogTitle>
          <p className="mt-1 line-clamp-1 text-xs text-muted-foreground">
            <strong className="text-foreground">{productName}</strong>
          </p>
        </DialogHeader>

        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              placeholder="Ürün adı, SKU veya barkod"
              value={arama}
              onChange={(e) => setArama(e.target.value)}
              className="pl-9"
              autoFocus
            />
          </div>
          <Button variant="outline" size="sm" disabled={tazele.isPending || mesgul} onClick={() => tazele.mutate()}>
            <RefreshCw
              className={cn("mr-1.5 h-4 w-4", tazele.isPending && "animate-spin motion-reduce:animate-none")}
            />
            {tazele.isPending ? "Tazeleniyor…" : "Tazele"}
          </Button>
        </div>

        <div className="-mx-2 min-h-[240px] flex-1 overflow-y-auto px-2" onScroll={kaydirildi}>
          {isLoading ? (
            <div className="space-y-1" aria-label="Yükleniyor">
              {Array.from({ length: 6 }, (_, i) => (
                <div key={i} className="flex items-center gap-3 p-3">
                  <Skeleton className="h-10 w-10 rounded-lg" />
                  <Skeleton className="h-4 flex-1" />
                  <Skeleton className="h-4 w-16" />
                </div>
              ))}
            </div>
          ) : error && !data ? (
            <Bos metin="Shopify ürünleri alınamadı">
              <Button variant="outline" size="sm" disabled={isFetching} onClick={() => void refetch()}>
                Tekrar dene
              </Button>
            </Bos>
          ) : data && !data.bagli ? (
            <Bos metin="Shopify hesabı bağlı değil" />
          ) : suzulen.length === 0 ? (
            <Bos
              metin={aranan ? `"${arama.trim()}" bulunamadı` : "Eklenecek Shopify ürünü yok"}
              alt="Başka bir ürüne bağlı olanlar burada görünmez."
            />
          ) : (
            <>
              {benzerler.length > 0 && (
                <section className="mb-3">
                  <Baslik>Bu ürüne benzeyenler</Baslik>
                  <div className="space-y-1">{benzerler.map((a, i) => satir(a, i))}</div>
                </section>
              )}
              {digerleri.length > 0 && (
                <section>
                  {benzerler.length > 0 && <Baslik>Diğer ürünler</Baslik>}
                  <div className="space-y-1">{digerleri.map((a, i) => satir(a, benzerler.length + i))}</div>
                </section>
              )}
            </>
          )}
        </div>

        {onManuel && (
          <button
            type="button"
            onClick={onManuel}
            disabled={mesgul}
            className="w-full text-xs text-muted-foreground transition-colors hover:text-foreground disabled:opacity-50"
          >
            Listede yok mu? Manuel gir
          </button>
        )}
      </DialogContent>
    </Dialog>
  );
}

function Baslik({ children }: { children: string }) {
  return <p className="px-3 pb-1 text-[11px] font-semibold text-muted-foreground">{children}</p>;
}

function Bos({ metin, alt, children }: { metin: string; alt?: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 py-12 text-center animate-in fade-in duration-300 motion-reduce:animate-none">
      <p className="text-sm">{metin}</p>
      {alt && <p className="text-xs text-muted-foreground">{alt}</p>}
      {children}
    </div>
  );
}

function Satir({
  aday,
  sira,
  durum,
  kapali,
  onSec,
}: {
  aday: BaglamaAdayi;
  sira: number;
  durum: "bos" | "suruyor" | "tamam";
  kapali: boolean;
  onSec: () => void;
}) {
  const kod = [aday.barkod, aday.sku].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      onClick={onSec}
      disabled={kapali}
      style={{ animationDelay: `${Math.min(sira, 10) * 25}ms` }}
      className={cn(
        "group flex w-full items-center gap-3 rounded-lg border p-3 text-left transition-[background-color,border-color,opacity,transform] duration-200",
        "animate-in fade-in slide-in-from-bottom-1 fill-mode-backwards motion-reduce:animate-none",
        "active:scale-[0.99] motion-reduce:active:scale-100",
        durum === "bos" && kapali && "opacity-40",
        durum === "bos"
          ? aday.benzer
            ? "border-emerald-400/25 bg-emerald-400/[0.05] hover:border-emerald-400/50 hover:bg-emerald-400/[0.1]"
            : "border-transparent hover:border-emerald-400/30 hover:bg-muted/60"
          : "border-emerald-400/60 bg-emerald-400/[0.12]"
      )}
    >
      <PazaryeriGorseli src={aday.gorsel} alt="" />
      <span className="min-w-0 flex-1">
        <span className="line-clamp-2 text-sm font-medium">{aday.ad}</span>
        {kod && <span className="block truncate font-mono text-[10px] text-muted-foreground">{kod}</span>}
      </span>
      <span className="shrink-0 text-right">
        <span className="block text-sm font-semibold tabular-nums">{formatCurrency(aday.fiyat)}</span>
        {/* Sipariş üzerine satılanlar Shopify'da 0 ya da eksi stokla durur — yazmak yanıltır. */}
        {aday.stok > 0 && (
          <span className="block text-[10px] tabular-nums text-muted-foreground">Stok: {aday.stok}</span>
        )}
      </span>
      <span
        className={cn(
          "flex h-7 w-7 shrink-0 items-center justify-center rounded-full transition-colors duration-200",
          durum === "tamam"
            ? "bg-emerald-400 text-black"
            : "bg-white/[0.06] text-muted-foreground group-hover:bg-emerald-400/20 group-hover:text-emerald-300"
        )}
      >
        {durum === "suruyor" ? (
          <Loader2 className="h-4 w-4 animate-spin" />
        ) : durum === "tamam" ? (
          <Check className="h-4 w-4 animate-in zoom-in-50 duration-200 motion-reduce:animate-none" />
        ) : (
          <Plus className="h-4 w-4" />
        )}
      </span>
    </button>
  );
}
