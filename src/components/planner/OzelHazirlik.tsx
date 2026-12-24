"use client";
/* eslint-disable @next/next/no-img-element */

/**
 * Üretim → "Özel Hazırlık" sekmesi: fuar/stant gibi yüz yüze satış için ürün hazırlığı.
 *
 * Her satır bir ürün: sistemdeki ürün (foto, fiyat, maliyet ürünün kendi kaydından) ya da custom
 * ürün (foto, filament, gram, süre burada girilir). Nakit ve kart kârı `src/core/ozel-hazirlik.ts`
 * ile İSTEMCİDE hesaplanır — fiyat/adet yazarken rakamlar anında değişsin. Üretim maliyeti
 * sunucudan gelir (katalogla aynı motor).
 */

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import {
  AlertTriangle,
  Banknote,
  Boxes,
  Check,
  ChevronDown,
  CreditCard,
  ImagePlus,
  Package,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  Search,
  Store,
  Trash2,
} from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { formatCurrency, formatNumber, formatPercent } from "@/lib/format";
import { fileToResizedDataUrl } from "@/lib/image-resize";
import { thumbUrl } from "@/lib/image";
import { urunListesiGetir } from "@/lib/products-cache";
import { cn } from "@/lib/utils";
import { parsePackagingSettings } from "@/core/packaging";
import { baskiSuresi, hazirlikPlani } from "@/core/hazirlik-plan";
import { HazirlikPlan } from "./HazirlikPlan";
import {
  hazirlikKarHesapla,
  hazirlikOzeti,
  hazirlikPaketlemeMaliyeti,
  type HazirlikKarSonucu,
  type HazirlikPaketleme,
} from "@/core/ozel-hazirlik";
import type { HazirlikDetayi, HazirlikKalemiYaniti, HazirlikListeOzeti } from "@/lib/ozel-hazirlik";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/ui/empty-state";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

const KART = "rounded-2xl bg-card ring-1 ring-white/[0.07] shadow-[0_1px_0_0_rgba(255,255,255,0.04)_inset,0_18px_40px_-28px_rgba(0,0,0,0.8)]";
const GIRDI = "h-8 rounded-lg border-white/[0.08] bg-white/[0.03] tabular-nums dark:bg-white/[0.03] focus-visible:border-[#7A7EFF]/50 focus-visible:ring-[#7A7EFF]/25";
const SECIM = "h-8 rounded-lg border border-white/[0.08] bg-white/[0.03] px-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[#7A7EFF]/40";
const SECILI_LISTE_ANAHTARI = "mlhub-hazirlik-liste";
const URUN_LISTESI = ["products", "active"] as const;

interface UrunSecenegi {
  id: string;
  name: string;
  variantLabel?: string | null;
  imageUrl: string | null;
  currentSalePrice: number | null;
  stock: number;
}

/** "12,5" / "12.5" / "" → sayı ya da null. Arada boşluk ("40 40") geçersiz sayılır, birleştirilmez. */
function sayiOku(metin: string): number | null {
  const temiz = metin.trim().replace(",", ".");
  if (temiz === "") return null;
  const n = Number(temiz);
  return Number.isFinite(n) ? n : null;
}

const etkinFiyat = (k: HazirlikKalemiYaniti) => k.satisFiyati ?? k.urunFiyati ?? 0;

type KalemIslemi = {
  id: string;
  alanlar: Partial<HazirlikKalemiYaniti>;
  beklenen?: Pick<HazirlikKalemiYaniti, "gerekenAdet" | "hazirAdet">;
};

const kalemiKaydet = ({ id, alanlar, beklenen }: KalemIslemi) =>
  fetchJson(`/api/planner/hazirlik/kalem/${id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...alanlar, beklenen }),
  });

// ── Satır içi sayı alanı: yazarken yerel, odaktan çıkınca kaydeder ───────────

function SayiAlani({
  deger,
  yerTutucu,
  tamSayi,
  onKaydet,
  className,
  title,
}: {
  deger: number | null;
  yerTutucu?: string;
  tamSayi?: boolean;
  onKaydet: (yeni: number | null) => void;
  className?: string;
  title?: string;
}) {
  const [taslak, setTaslak] = useState<{ metin: string; onceki: number | null } | null>(null);
  const goster = taslak?.metin ?? (deger == null ? "" : String(deger).replace(".", ","));
  const bitir = () => {
    if (!taslak) return;
    const { metin, onceki } = taslak;
    setTaslak(null);
    if (onceki !== deger) {
      toast.error("Bu değer sen yazarken değişti. Güncel değeri kontrol edip yeniden dene.");
      return;
    }
    const n = sayiOku(metin);
    if (metin.trim() !== "" && n == null) {
      toast.error("Geçerli bir sayı gir.");
      return;
    }
    const son = n == null ? null : tamSayi ? Math.max(0, Math.round(n)) : Math.max(0, n);
    if (son !== deger) onKaydet(son);
  };
  return (
    <Input
      inputMode={tamSayi ? "numeric" : "decimal"}
      value={goster}
      placeholder={yerTutucu}
      title={title}
      aria-label={title}
      onChange={(e) => setTaslak({ metin: e.target.value, onceki: taslak ? taslak.onceki : deger })}
      onBlur={bitir}
      onKeyDown={(e) => {
        if (e.key === "Enter") (e.target as HTMLInputElement).blur();
        if (e.key === "Escape") setTaslak(null);
      }}
      className={cn(GIRDI, "text-right", className)}
    />
  );
}

function KarHucresi({ tutar, marj, biliniyor }: { tutar: number; marj: number; biliniyor: boolean }) {
  return (
    <div className="text-right tabular-nums">
      <div className={cn("text-sm font-semibold", tutar >= 0 ? "text-emerald-400" : "text-red-400")}>
        {formatCurrency(tutar)}
        {!biliniyor && <span className="ml-1 text-amber-400" title="Üretim maliyeti eksik — kâr olduğundan yüksek görünebilir">*</span>}
      </div>
      <div className="text-[11px] text-muted-foreground">{formatPercent(marj, 0)} marj</div>
    </div>
  );
}

function OzetKutu({ ikon, baslik, children }: { ikon: React.ReactNode; baslik: string; children: React.ReactNode }) {
  return (
    <div className={cn(KART, "p-4 min-w-0")}>
      <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <span className="grid size-7 place-items-center rounded-lg bg-white/[0.05] text-[#C9D2F2] ring-1 ring-white/[0.08]">{ikon}</span>
        {baslik}
      </span>
      <div className="mt-3 min-w-0">{children}</div>
    </div>
  );
}

// ── Ana bileşen ──────────────────────────────────────────────────────────────

export function OzelHazirlik() {
  const qc = useQueryClient();
  const [seciliId, setSeciliIdHam] = useState<string | null>(() =>
    typeof window === "undefined" ? null : window.localStorage.getItem(SECILI_LISTE_ANAHTARI)
  );
  const setSeciliId = (id: string | null) => {
    setSeciliIdHam(id);
    try {
      if (id) window.localStorage.setItem(SECILI_LISTE_ANAHTARI, id);
      else window.localStorage.removeItem(SECILI_LISTE_ANAHTARI);
    } catch {
      /* depolama kapalı — seçim yalnız bu oturumda kalır */
    }
  };

  const [urunSeciciAcik, setUrunSeciciAcik] = useState(false);
  const [duzenlenen, setDuzenlenen] = useState<string | null>(null);
  const [adMetni, setAdMetni] = useState<string | null>(null);

  const listelerSorgusu = useQuery({
    queryKey: ["hazirlik-listeleri"],
    queryFn: () => fetchJson<{ listeler: HazirlikListeOzeti[] }>("/api/planner/hazirlik"),
    refetchOnWindowFocus: "always",
    refetchOnMount: "always",
  });
  const listeler = useMemo(() => listelerSorgusu.data?.listeler ?? [], [listelerSorgusu.data]);
  const aktifId = listeler.some((l) => l.id === seciliId) ? seciliId : listeler[0]?.id ?? null;

  const detayAnahtari = ["hazirlik", aktifId] as const;
  const detaySorgusu = useQuery({
    queryKey: detayAnahtari,
    queryFn: ({ signal }) => fetchJson<HazirlikDetayi>(`/api/planner/hazirlik/${aktifId}`, { signal }),
    enabled: !!aktifId,
    refetchOnWindowFocus: "always",
    refetchOnMount: "always",
  });
  const detay = detaySorgusu.data;

  const ayarSorgusu = useQuery({
    queryKey: ["app-settings"],
    queryFn: () => fetchJson<Record<string, string>>("/api/settings"),
    staleTime: 60_000,
  });

  const tazele = () => {
    void qc.invalidateQueries({ queryKey: ["hazirlik-listeleri"] });
    void qc.invalidateQueries({ queryKey: ["hazirlik"] });
  };

  // ── Liste işlemleri ──
  const listeOlustur = useMutation({
    mutationFn: (ad: string) =>
      fetchJson<{ id: string }>("/api/planner/hazirlik", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ad }),
      }),
    onSuccess: (r) => {
      setSeciliId(r.id);
      tazele();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const listeGuncelle = useMutation({
    mutationFn: (alanlar: { ad?: string; posOrani?: number; paketleme?: HazirlikPaketleme }) =>
      fetchJson(`/api/planner/hazirlik/${aktifId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(alanlar),
      }),
    onMutate: (alanlar) => {
      qc.setQueryData<HazirlikDetayi>(detayAnahtari, (eski) =>
        eski ? { ...eski, liste: { ...eski.liste, ...alanlar } } : eski
      );
    },
    onError: (e: Error) => toast.error(e.message),
    onSettled: tazele,
  });

  const listeSil = useMutation({
    mutationFn: (id: string) => fetchJson(`/api/planner/hazirlik/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      setSeciliId(null);
      tazele();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  // ── Satır işlemleri ──
  const kalemEkle = useMutation({
    mutationFn: (govde: { productIds: string[] } | { custom: { ad: string } }) =>
      fetchJson<{ id?: string; eklenen?: number; atlanan?: number }>(`/api/planner/hazirlik/${aktifId}/kalemler`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(govde),
      }),
    onSuccess: (r) => {
      if (r.atlanan) toast.message(`${r.atlanan} ürün zaten listedeydi.`);
      if (r.id) setDuzenlenen(r.id);
    },
    onError: (e: Error) => toast.error(e.message),
    onSettled: tazele,
  });

  const kalemGuncelle = useMutation({
    scope: { id: "hazirlik-kalem-" + aktifId },
    mutationKey: ["hazirlik-kalem", aktifId],
    mutationFn: kalemiKaydet,
    onMutate: async ({ id, alanlar }) => {
      await qc.cancelQueries({ queryKey: detayAnahtari });
      const onceki = qc.getQueryData<HazirlikDetayi>(detayAnahtari)?.kalemler.find(k => k.id === id);
      qc.setQueryData<HazirlikDetayi>(detayAnahtari, (eski) =>
        eski ? { ...eski, kalemler: eski.kalemler.map((k) => (k.id === id ? { ...k, ...alanlar } : k)) } : eski
      );
      return { onceki, anahtar: detayAnahtari };
    },
    onSuccess: (_r, { id, alanlar, beklenen }, ctx) => {
      if (!ctx || !beklenen || beklenen.hazirAdet >= beklenen.gerekenAdet ||
          alanlar.hazirAdet == null || alanlar.hazirAdet < beklenen.gerekenAdet) return;
      const sonrasi = { gerekenAdet: beklenen.gerekenAdet, hazirAdet: alanlar.hazirAdet };
      toast.success("Ürün tamamlandı", {
        description: ctx.onceki?.ad,
        duration: 6500,
        action: {
          label: "Geri al",
          onClick: async () => {
            try {
              await kalemiKaydet({ id, alanlar: { hazirAdet: beklenen.hazirAdet }, beklenen: sonrasi });
            } catch (e) {
              toast.error(e instanceof Error ? e.message : "Geri alınamadı.");
            } finally {
              void qc.invalidateQueries({ queryKey: ctx.anahtar });
            }
          },
        },
      });
    },
    onError: (e: Error, { id }, ctx) => {
      const onceki = ctx?.onceki;
      if (onceki) qc.setQueryData<HazirlikDetayi>(ctx.anahtar, eski =>
        eski && { ...eski, kalemler: eski.kalemler.map(k => k.id === id ? onceki : k) });
      toast.error(e.message);
    },
    onSettled: (_d, _e, _v, ctx) => {
      if (ctx && qc.isMutating({ mutationKey: ["hazirlik-kalem", ctx.anahtar[1]] }) === 1) {
        void qc.invalidateQueries({ queryKey: ctx.anahtar });
      }
    },
  });

  const kalemSil = useMutation({
    mutationFn: (id: string) => fetchJson(`/api/planner/hazirlik/kalem/${id}`, { method: "DELETE" }),
    onMutate: (id) => {
      qc.setQueryData<HazirlikDetayi>(detayAnahtari, (eski) =>
        eski ? { ...eski, kalemler: eski.kalemler.filter((k) => k.id !== id) } : eski
      );
    },
    onError: (e: Error) => toast.error(e.message),
    onSettled: tazele,
  });

  // ── Hesap ──
  const paketleme = useMemo(() => {
    if (!detay || !ayarSorgusu.data) return null;
    return hazirlikPaketlemeMaliyeti(detay.liste.paketleme, parsePackagingSettings(ayarSorgusu.data));
  }, [detay, ayarSorgusu.data]);

  const satirlar = useMemo(() => {
    if (!detay) return [];
    return detay.kalemler.map((k) => ({
      kalem: k,
      kar: hazirlikKarHesapla({
        satisFiyati: etkinFiyat(k),
        uretimMaliyeti: k.uretimMaliyeti,
        filamentMaliyeti: k.filamentMaliyeti,
        paketlemeMaliyeti: paketleme?.toplam ?? 0,
        kdvOrani: detay.kdvOrani,
        posOrani: detay.liste.posOrani,
      }),
    }));
  }, [detay, paketleme]);

  const karlar = useMemo(() => new Map(satirlar.map(s => [s.kalem.id, s.kar])), [satirlar]);
  const stok = useMemo(() => hazirlikPlani(detay?.kalemler ?? [], "elle"), [detay?.kalemler]);
  const ozet = useMemo(
    () =>
      hazirlikOzeti(
        satirlar.map(({ kalem, kar }) => ({
          gerekenAdet: kalem.gerekenAdet,
          hazirAdet: kalem.hazirAdet,
          gram: kalem.gram,
          saat: kalem.saat,
          nakitKar: kar.nakitKar,
          kartKar: kar.kartKar,
          maliyetBiliniyor: kalem.maliyetBiliniyor,
        }))
      ),
    [satirlar]
  );

  // ── Görünüm ──
  if (listelerSorgusu.isLoading) return <Skeleton className="h-64 w-full rounded-2xl" />;
  if (listelerSorgusu.isError) {
    return (
      <div className={cn(KART, "p-6 text-sm text-red-300")}>
        Hazırlık listeleri okunamadı. {(listelerSorgusu.error as Error).message}
        <Button size="sm" variant="outline" className="ml-3" onClick={tazele}>Tekrar dene</Button>
      </div>
    );
  }
  if (listeler.length === 0) {
    return (
      <div className={KART}>
        <EmptyState
          icon={Store}
          title="Henüz hazırlık listesi yok"
          description="Fuar ya da stant için ürünleri tek tek seç; maliyetini, nakit ve kartlı kârını, kaç adet hazırlaman gerektiğini burada takip et."
          action={
            <Button onClick={() => listeOlustur.mutate("Stant hazırlığı")} disabled={listeOlustur.isPending}>
              <Plus className="mr-1.5 h-4 w-4" /> İlk listeyi oluştur
            </Button>
          }
        />
      </div>
    );
  }

  const duzenlenenKalem = detay?.kalemler.find((k) => k.id === duzenlenen) ?? null;

  return (
    <div className="space-y-4">
      {/* Liste seçimi */}
      <div className="flex flex-wrap items-center gap-2">
        <select
          value={aktifId ?? ""}
          onChange={(e) => {
            setSeciliId(e.target.value);
            setAdMetni(null);
          }}
          className={cn(SECIM, "h-9 min-w-[180px]")}
          aria-label="Hazırlık listesi"
        >
          {listeler.map((l) => (
            <option key={l.id} value={l.id}>
              {l.ad} ({l.kalemSayisi})
            </option>
          ))}
        </select>
        {detay && (
          <Input
            value={adMetni ?? detay.liste.ad}
            onChange={(e) => setAdMetni(e.target.value)}
            onBlur={() => {
              const ad = adMetni?.trim();
              setAdMetni(null);
              if (ad && ad !== detay.liste.ad) listeGuncelle.mutate({ ad });
            }}
            onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()}
            className={cn(GIRDI, "h-9 w-56 text-left")}
            aria-label="Liste adı"
            title="Liste adını değiştir"
          />
        )}
        <Button
          variant="outline"
          size="sm"
          className="h-9 rounded-xl border-white/[0.1] bg-white/[0.03]"
          onClick={() => listeOlustur.mutate(`Hazırlık ${listeler.length + 1}`)}
          disabled={listeOlustur.isPending}
        >
          <Plus className="mr-1.5 h-4 w-4" /> Yeni liste
        </Button>
        <Button variant="ghost" size="sm" onClick={tazele} disabled={detaySorgusu.isFetching || kalemGuncelle.isPending}
          title="Diğer cihazlardaki değişiklikleri getir" aria-label="Listeyi yenile">
          <RefreshCw className={cn("size-4", detaySorgusu.isFetching && "animate-spin")} />
        </Button>
        <Link
          href="/stant"
          onClick={() => aktifId && setSeciliId(aktifId)}
          className="order-last ml-auto inline-flex h-10 items-center gap-2 rounded-xl bg-gradient-to-r from-[#9B5CFF] to-[#4F8CFF] px-4 text-sm font-semibold text-white shadow-lg shadow-[#7A7EFF]/20 transition hover:brightness-110 active:scale-95"
        >
          <Store className="size-4" /> Satış modu
        </Link>
        {detay && (
          <Button
            variant="ghost"
            size="sm"
            className="h-9 rounded-xl text-muted-foreground hover:text-red-400"
            onClick={() => {
              if (window.confirm(`"${detay.liste.ad}" listesi ve içindeki ${detay.kalemler.length} satır, varsa stant satışlarıyla birlikte silinsin mi?`)) {
                listeSil.mutate(detay.liste.id);
              }
            }}
          >
            <Trash2 className="mr-1.5 h-4 w-4" /> Listeyi sil
          </Button>
        )}
      </div>

      {detaySorgusu.isLoading || !detay ? (
        detaySorgusu.isError ? (
          <div className={cn(KART, "p-6 text-sm text-red-300")}>{(detaySorgusu.error as Error).message}</div>
        ) : (
          <Skeleton className="h-64 w-full rounded-2xl" />
        )
      ) : (
        <>
          {/* Varsayımlar */}
          <details className={KART}>
            <summary className="flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-xs text-muted-foreground marker:hidden">
              <span className="font-semibold text-foreground">Satış ve paketleme</span>
              <span>POS %{formatNumber(detay.liste.posOrani, 2)}</span>
              <span>KDV %{formatNumber(detay.kdvOrani)}</span>
              <span>{paketleme ? formatCurrency(paketleme.toplam) : "—"} / adet</span>
              <ChevronDown className="ml-auto size-4" />
            </summary>
          <div className="flex flex-wrap items-end gap-x-6 gap-y-3 border-t border-white/[0.06] p-4">
            <div>
              <Label className="text-[11px] text-muted-foreground">POS komisyonu %</Label>
              <SayiAlani
                deger={detay.liste.posOrani}
                onKaydet={(v) => listeGuncelle.mutate({ posOrani: v ?? 0 })}
                className="mt-1 w-20"
                title="Kartlı satışta POS cihazının kestiği oran (brüt tutardan)"
              />
            </div>
            <div>
              <Label className="text-[11px] text-muted-foreground">KDV</Label>
              <div className="mt-1 flex h-8 items-center text-sm tabular-nums" title="Ayarlar → KDV oranı">
                %{formatNumber(detay.kdvOrani)}
              </div>
            </div>
            <div className="min-w-0">
              <Label className="text-[11px] text-muted-foreground">Paketleme (kutu/poşet yok)</Label>
              <div className="mt-1 flex flex-wrap items-center gap-3 text-sm">
                <select
                  value={detay.liste.paketleme.nylonLevel}
                  onChange={(e) =>
                    listeGuncelle.mutate({
                      paketleme: { ...detay.liste.paketleme, nylonLevel: e.target.value as HazirlikPaketleme["nylonLevel"] },
                    })
                  }
                  className={SECIM}
                  aria-label="Naylon"
                >
                  <option value="none">Naylon yok</option>
                  <option value="low">Naylon az</option>
                  <option value="medium">Naylon orta</option>
                  <option value="high">Naylon çok</option>
                </select>
                {([
                  ["bant", "Bant"],
                  ["kart", "Kartvizit"],
                  ["sticker", "Sticker"],
                  ["sakiz", "Sakız"],
                ] as const).map(([alan, ad]) => (
                  <label key={alan} className="flex cursor-pointer items-center gap-1.5 select-none">
                    <input
                      type="checkbox"
                      checked={detay.liste.paketleme[alan]}
                      onChange={(e) =>
                        listeGuncelle.mutate({ paketleme: { ...detay.liste.paketleme, [alan]: e.target.checked } })
                      }
                      className="size-4 accent-[#7A7EFF]"
                    />
                    {ad}
                  </label>
                ))}
              </div>
            </div>
            <div className="ml-auto text-right">
              <div className="text-[11px] text-muted-foreground">Paketleme / adet</div>
              <div
                className="text-lg font-semibold tabular-nums"
                title={paketleme?.kalemler.map((k) => `${k.ad}: ${formatCurrency(k.tutar)}`).join("\n") || "Paketleme yok"}
              >
                {paketleme ? formatCurrency(paketleme.toplam) : "—"}
              </div>
            </div>
          </div>

          </details>
          {/* Özet */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <OzetKutu ikon={<Boxes className="size-4" />} baslik="Stant için hazır">
              <div className="text-xl font-semibold tabular-nums">
                {formatNumber(stok.hazir)} <span className="text-sm font-normal text-muted-foreground">/ {formatNumber(stok.hedef)} adet</span>
              </div>
              <div className="my-1.5 h-1.5 overflow-hidden rounded-full bg-white/[0.07]">
                <div className="h-full rounded-full bg-gradient-to-r from-indigo-400 to-emerald-400" style={{ width: stok.oran * 100 + "%" }} />
              </div>
              <div className="text-xs text-muted-foreground">
                {!stok.hedef ? "Hedef girilmedi" : stok.eksik ? `${formatNumber(stok.eksik)} adet eksik` : "Hedefler tamam"} · {stok.sayilar.hazir} ürün hazır
              </div>
            </OzetKutu>
            <OzetKutu ikon={<Printer className="size-4" />} baslik="Kalan baskı süresi">
              <div className="text-xl font-semibold tabular-nums">
                {!stok.hedef ? "—" : stok.sayilar.suresiz && !stok.saat ? "Süre yok" :
                  (stok.sayilar.suresiz ? "≥ " : "") + baskiSuresi(stok.saat)}
              </div>
              <div className="text-xs text-muted-foreground">
                {formatNumber(stok.gram / 1000, 2)} kg filament
                {stok.gramsiz > 0 && <span className="text-amber-400"> · {stok.gramsiz} üründe gram eksik</span>}
                {stok.sayilar.suresiz > 0 && <span className="text-amber-400"> · {stok.sayilar.suresiz} üründe süre eksik</span>}
              </div>
            </OzetKutu>
            <OzetKutu ikon={<Banknote className="size-4" />} baslik="Hepsi nakit satılırsa">
              <div className="text-xl font-semibold tabular-nums text-emerald-400">{formatCurrency(ozet.nakitKarToplam, { decimals: 0 })}</div>
              <div className="text-xs text-muted-foreground">gereken adetlerin tamamı</div>
            </OzetKutu>
            <OzetKutu ikon={<CreditCard className="size-4" />} baslik="Hepsi kartla satılırsa">
              <div className="text-xl font-semibold tabular-nums text-emerald-400">{formatCurrency(ozet.kartKarToplam, { decimals: 0 })}</div>
              <div className="text-xs text-muted-foreground">
                KDV + %{formatNumber(detay.liste.posOrani, 1)} POS düşülmüş
                {ozet.maliyetiBilinmeyen > 0 && <span className="text-amber-400"> · {ozet.maliyetiBilinmeyen} ürünün maliyeti eksik</span>}
              </div>
            </OzetKutu>
          </div>

          <HazirlikPlan key={detay.liste.id} listeId={detay.liste.id} kalemler={detay.kalemler}
            onUrunEkle={() => setUrunSeciciAcik(true)} onCustomEkle={() => kalemEkle.mutate({ custom: { ad: "" } })}
            ekleniyor={kalemEkle.isPending}>
            {({ kalem, kalanSaat, oran }) => (
              <Satir kalem={kalem} kalanSaat={kalanSaat} oran={oran} kar={karlar.get(kalem.id)!}
                paketlemeTutari={paketleme?.toplam ?? 0}
                onGuncelle={(alanlar) => kalemGuncelle.mutate({
                  id: kalem.id, alanlar,
                  beklenen: alanlar.gerekenAdet != null || alanlar.hazirAdet != null
                    ? { gerekenAdet: kalem.gerekenAdet, hazirAdet: kalem.hazirAdet } : undefined,
                })}
                onDuzenle={() => setDuzenlenen(kalem.id)}
                onSil={() => {
                  if (window.confirm(`"${kalem.ad || "Adsız ürün"}" listeden çıkarılsın mı?`)) kalemSil.mutate(kalem.id);
                }} />
            )}
          </HazirlikPlan>
        </>
      )}

      {urunSeciciAcik && detay && (
        <UrunSecici
          mevcut={new Set(detay.kalemler.map((k) => k.productId).filter((v): v is string => !!v))}
          onKapat={() => setUrunSeciciAcik(false)}
          onEkle={(ids) => {
            kalemEkle.mutate({ productIds: ids });
            setUrunSeciciAcik(false);
          }}
        />
      )}

      {duzenlenenKalem && detay && (
        <CustomDuzenle
          kalem={duzenlenenKalem}
          filamentTurleri={detay.filamentTurleri}
          onKapat={() => setDuzenlenen(null)}
          onKaydet={(alanlar) => {
            kalemGuncelle.mutate({ id: duzenlenenKalem.id, alanlar });
            setDuzenlenen(null);
          }}
        />
      )}
    </div>
  );
}

// ── Satır ────────────────────────────────────────────────────────────────────

function Satir({
  kalem,
  kalanSaat,
  oran,
  kar,
  paketlemeTutari,
  onGuncelle,
  onDuzenle,
  onSil,
}: {
  kalem: HazirlikKalemiYaniti;
  kalanSaat: number | null;
  oran: number;
  kar: HazirlikKarSonucu;
  paketlemeTutari: number;
  onGuncelle: (alanlar: Partial<HazirlikKalemiYaniti>) => void;
  onDuzenle: () => void;
  onSil: () => void;
}) {
  const eksik = Math.max(0, kalem.gerekenAdet - kalem.hazirAdet);
  const foto = thumbUrl(kalem.imageUrl, 128) ?? kalem.imageUrl;
  const custom = kalem.kaynak === "custom";
  const uretimDokumu = [
    kalem.filamentAdi && `Filament: ${kalem.filamentAdi}`,
    kalem.gram != null && `${formatNumber(kalem.gram)} g`,
    kalem.saat != null && `${formatNumber(kalem.saat, 1)} saat`,
    `Malzeme payı: ${formatCurrency(kalem.filamentMaliyeti)}`,
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <>
      <td className="py-2 pl-1 pr-2">
        <button
          type="button"
          onClick={custom ? onDuzenle : undefined}
          className={cn(
            "grid size-14 place-items-center overflow-hidden rounded-xl bg-white/[0.04] ring-1 ring-white/[0.08]",
            custom && "cursor-pointer hover:ring-[#7A7EFF]/50"
          )}
          title={custom ? "Fotoğraf ve maliyeti düzenle" : undefined}
          tabIndex={custom ? 0 : -1}
        >
          {foto ? (
            <img src={foto} alt="" draggable={false} loading="lazy" className="size-full object-cover" />
          ) : (
            <ImagePlus className="size-5 text-muted-foreground" />
          )}
        </button>
      </td>
      <td className="px-3 py-2">
        <div className="flex min-w-[170px] items-center gap-2">
          {custom ? (
            <button type="button" onClick={onDuzenle} className="text-left font-medium hover:underline">
              {kalem.ad || <span className="text-muted-foreground">Adsız özel ürün</span>}
            </button>
          ) : (
            <Link href={`/products/${kalem.productId}`} className="font-medium hover:underline line-clamp-2">
              {kalem.ad}
            </Link>
          )}
        </div>
        <div className="mt-0.5 flex flex-wrap gap-x-2 text-[11px] text-muted-foreground">
          {custom ? <span className="text-[#AEB4FF]">Özel ürün</span> : <span>Online stok: {kalem.urunStok ?? "—"}</span>}
          {kalem.urunBulunamadi && (
            <span className="flex items-center gap-1 text-red-400">
              <AlertTriangle className="size-3" /> Ürün sistemde bulunamadı
            </span>
          )}
        </div>
        {kalem.gerekenAdet > 0 && (
          <div className="mt-1.5 h-1 w-full max-w-44 overflow-hidden rounded-full bg-white/[0.07]">
            <div className={cn("h-full rounded-full", eksik ? "bg-indigo-400" : "bg-emerald-400")} style={{width: oran * 100 + "%"}} />
          </div>
        )}
      </td>
      <td className="whitespace-nowrap px-2 py-2 text-right tabular-nums">
        <div className={cn("font-medium", !kalem.gerekenAdet ? "text-muted-foreground" :
          !eksik ? "text-emerald-400" : kalanSaat == null ? "text-amber-400" : "text-[#BBC3FF]")}>
          {!kalem.gerekenAdet ? "Hedef yok" : !eksik ? "Tamam" : baskiSuresi(kalanSaat)}
        </div>
        {!!kalem.saat && <span className="text-[11px] text-muted-foreground">{baskiSuresi(kalem.saat)} / adet</span>}
      </td>
      <td className="px-3 py-2 text-right tabular-nums" title={uretimDokumu}>
        <span className={cn(!kalem.maliyetBiliniyor && "text-amber-400")}>{formatCurrency(kalem.uretimMaliyeti)}</span>
        {custom && (
          <button type="button" onClick={onDuzenle} className="ml-1.5 text-muted-foreground hover:text-foreground" title="Filament, gram, süre">
            <Pencil className="inline size-3.5" />
          </button>
        )}
        <div className="text-[11px] text-muted-foreground" title="Paketleme / adet">+ {formatCurrency(paketlemeTutari)}</div>
      </td>
      <td className="px-3 py-2">
        <div className="flex justify-end">
          <SayiAlani
            deger={kalem.satisFiyati}
            yerTutucu={kalem.urunFiyati != null ? String(kalem.urunFiyati).replace(".", ",") : "0"}
            onKaydet={(v) => onGuncelle({ satisFiyati: v })}
            className="w-20"
            title={kalem.urunFiyati != null ? `Boş bırakırsan ürünün fiyatı: ${formatCurrency(kalem.urunFiyati)}` : undefined}
          />
        </div>
      </td>
      <td className="px-3 py-2">
        <KarHucresi tutar={kar.nakitKar} marj={kar.nakitMarj} biliniyor={kalem.maliyetBiliniyor} />
      </td>
      <td
        className="px-3 py-2"
        title={`KDV −${formatCurrency(kar.kdv)}\nKDV indirimi +${formatCurrency(kar.kdvIadesi)}\nPOS −${formatCurrency(kar.posKesintisi)}\nMaliyet −${formatCurrency(kar.toplamMaliyet)}`}
      >
        <KarHucresi tutar={kar.kartKar} marj={kar.kartMarj} biliniyor={kalem.maliyetBiliniyor} />
      </td>
      <td className="px-3 py-2">
        <div className="flex justify-end">
          <SayiAlani deger={kalem.gerekenAdet} tamSayi title={kalem.ad + " gereken adet"} onKaydet={(v) => onGuncelle({ gerekenAdet: v ?? 0 })} className="w-16" />
        </div>
      </td>
      <td className="px-3 py-2">
        <div className="flex flex-col items-end gap-1">
          <SayiAlani deger={kalem.hazirAdet} tamSayi title={kalem.ad + " hazır adet"} onKaydet={(v) => onGuncelle({ hazirAdet: v ?? 0 })} className="w-16" />
          {kalem.gerekenAdet > 0 &&
            (eksik > 0 ? (
              <button type="button" title="Kalanların hepsini hazır işaretle" aria-label={kalem.ad + " için kalan " + eksik + " adedi tamamla"} onClick={() => onGuncelle({ hazirAdet: kalem.gerekenAdet })}
                className="group/bitir inline-flex min-w-16 items-center justify-center gap-0.5 rounded-full bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-amber-300 hover:bg-emerald-500/20 hover:text-emerald-300">
                <Check className="size-3" /> <span className="group-hover/bitir:hidden">{eksik} eksik</span>
                <span className="hidden group-hover/bitir:inline">Tamamla</span>
              </button>
            ) : (
              <span className="rounded-full bg-emerald-500/15 px-1.5 text-[10px] text-emerald-300">tamam</span>
            ))}
        </div>
      </td>
      <td className="px-2 py-2 text-right">
        <button type="button" onClick={onSil} className="rounded-lg p-1.5 text-muted-foreground hover:bg-red-500/10 hover:text-red-400" title="Listeden çıkar">
          <Trash2 className="size-4" />
        </button>
      </td>
    </>
  );
}

// ── Sistemden ürün seçici ────────────────────────────────────────────────────

function UrunSecici({
  mevcut,
  onKapat,
  onEkle,
}: {
  mevcut: Set<string>;
  onKapat: () => void;
  onEkle: (ids: string[]) => void;
}) {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery<UrunSecenegi[]>({
    // Ürünler ve Üretim sayfasıyla AYNI anahtar/okuma — çoğu zaman önbellekten gelir.
    queryKey: URUN_LISTESI,
    queryFn: ({ signal }) => urunListesiGetir<UrunSecenegi[]>(qc, URUN_LISTESI, "/api/products?filter=active", signal),
    staleTime: Infinity,
    networkMode: "always",
  });
  const [arama, setArama] = useState("");
  const [secili, setSecili] = useState<Set<string>>(new Set());

  const sonuclar = useMemo(() => {
    const q = arama.trim().toLocaleLowerCase("tr");
    return (data ?? [])
      .filter((u) => !mevcut.has(u.id))
      .filter((u) => !q || `${u.name} ${u.variantLabel ?? ""}`.toLocaleLowerCase("tr").includes(q))
      .slice(0, 200);
  }, [data, arama, mevcut]);

  const degistir = (id: string) =>
    setSecili((eski) => {
      const yeni = new Set(eski);
      if (yeni.has(id)) yeni.delete(id);
      else yeni.add(id);
      return yeni;
    });

  return (
    <Dialog open onOpenChange={(o) => !o && onKapat()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Sistemden ürün ekle</DialogTitle>
        </DialogHeader>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input autoFocus value={arama} onChange={(e) => setArama(e.target.value)} placeholder="Ürün ara…" className="pl-8" />
        </div>
        <div className="max-h-[50vh] space-y-0.5 overflow-y-auto pr-1">
          {isLoading && <Skeleton className="h-40 w-full" />}
          {!isLoading && sonuclar.length === 0 && (
            <p className="py-8 text-center text-sm text-muted-foreground">Eşleşen ürün yok.</p>
          )}
          {sonuclar.map((u) => {
            const foto = thumbUrl(u.imageUrl, 80) ?? u.imageUrl;
            return (
              <label
                key={u.id}
                className={cn(
                  "flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 hover:bg-white/[0.04]",
                  secili.has(u.id) && "bg-[#7A7EFF]/10"
                )}
              >
                <input type="checkbox" checked={secili.has(u.id)} onChange={() => degistir(u.id)} className="size-4 accent-[#7A7EFF]" />
                <span className="grid size-9 shrink-0 place-items-center overflow-hidden rounded-lg bg-white/[0.04]">
                  {foto ? <img src={foto} alt="" className="size-full object-cover" /> : <Package className="size-4 text-muted-foreground" />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm">
                    {u.name}
                    {u.variantLabel ? <span className="text-muted-foreground"> · {u.variantLabel}</span> : null}
                  </span>
                  <span className="text-[11px] text-muted-foreground tabular-nums">
                    {formatCurrency(u.currentSalePrice)} · stok {u.stock}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
        <DialogFooter>
          <Button variant="ghost" onClick={onKapat}>
            Vazgeç
          </Button>
          <Button disabled={secili.size === 0} onClick={() => onEkle([...secili])}>
            {secili.size ? `${secili.size} ürünü ekle` : "Ürün seç"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ── Custom ürün düzenleme ────────────────────────────────────────────────────

function CustomDuzenle({
  kalem,
  filamentTurleri,
  onKapat,
  onKaydet,
}: {
  kalem: HazirlikKalemiYaniti;
  filamentTurleri: HazirlikDetayi["filamentTurleri"];
  onKapat: () => void;
  onKaydet: (alanlar: Partial<HazirlikKalemiYaniti>) => void;
}) {
  const [ad, setAd] = useState(kalem.ad);
  const [foto, setFoto] = useState<string | null>(kalem.imageUrl);
  const [filamentTypeId, setFilamentTypeId] = useState(kalem.filamentTypeId ?? "");
  const [gram, setGram] = useState(kalem.filamentWeight == null ? "" : String(kalem.filamentWeight).replace(".", ","));
  const [saat, setSaat] = useState(kalem.printTimeHours == null ? "" : String(kalem.printTimeHours).replace(".", ","));
  const [fire, setFire] = useState(kalem.wasteRate == null ? "" : String(Math.round(kalem.wasteRate * 1000) / 10).replace(".", ","));
  const [yukleniyor, setYukleniyor] = useState(false);
  const dosyaRef = useRef<HTMLInputElement>(null);

  const tur = filamentTurleri.find((t) => t.id === filamentTypeId);
  const gramSayi = sayiOku(gram);
  const malzeme = tur && gramSayi ? tur.costPerGram * gramSayi : null;

  const kaydet = () => {
    const saatSayi = sayiOku(saat);
    const fireSayi = sayiOku(fire);
    if ((gram.trim() && gramSayi == null) || (saat.trim() && saatSayi == null) || (fire.trim() && fireSayi == null)) {
      toast.error("Gram, süre ve fire sayı olmalı.");
      return;
    }
    onKaydet({
      ad: ad.trim(),
      imageUrl: foto,
      filamentTypeId: filamentTypeId || null,
      filamentWeight: gramSayi,
      printTimeHours: saatSayi,
      wasteRate: fireSayi == null ? null : fireSayi / 100,
    });
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !yukleniyor && onKapat()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Custom ürün</DialogTitle>
        </DialogHeader>
        <div className="flex gap-4">
          <button
            type="button"
            onClick={() => dosyaRef.current?.click()}
            className="grid size-24 shrink-0 place-items-center overflow-hidden rounded-xl bg-white/[0.04] ring-1 ring-white/[0.1] hover:ring-[#7A7EFF]/50"
            title="Fotoğraf seç"
          >
            {foto ? <img src={foto} alt="" className="size-full object-cover" /> : <ImagePlus className="size-6 text-muted-foreground" />}
          </button>
          <input
            ref={dosyaRef}
            type="file"
            accept="image/*"
            hidden
            onChange={async (e) => {
              const dosya = e.target.files?.[0];
              e.target.value = "";
              if (!dosya) return;
              setYukleniyor(true);
              try {
                setFoto(await fileToResizedDataUrl(dosya));
              } catch {
                toast.error("Fotoğraf okunamadı.");
              } finally {
                setYukleniyor(false);
              }
            }}
          />
          <div className="min-w-0 flex-1 space-y-1.5">
            <Label>Ürün adı</Label>
            <Input autoFocus value={ad} onChange={(e) => setAd(e.target.value)} placeholder="Örn. Esnek ejderha (orta)" />
            {foto && (
              <button type="button" onClick={() => setFoto(null)} className="text-xs text-muted-foreground hover:text-red-400">
                Fotoğrafı kaldır
              </button>
            )}
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3">
          <div className="col-span-2 space-y-1.5">
            <Label>Filament</Label>
            <select value={filamentTypeId} onChange={(e) => setFilamentTypeId(e.target.value)} className={cn(SECIM, "h-9 w-full")}>
              <option value="">Seç…</option>
              {filamentTurleri.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} — {formatCurrency(t.costPerGram * 1000, { decimals: 0 })}/kg
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <Label>Filament (gram)</Label>
            <Input inputMode="decimal" value={gram} onChange={(e) => setGram(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Baskı süresi (saat)</Label>
            <Input inputMode="decimal" value={saat} onChange={(e) => setSaat(e.target.value)} placeholder="1,5" />
          </div>
          <div className="space-y-1.5">
            <Label>Fire %</Label>
            <Input inputMode="decimal" value={fire} onChange={(e) => setFire(e.target.value)} placeholder="10" />
          </div>
          <div className="space-y-1.5">
            <Label className="text-muted-foreground">Malzeme (firesiz)</Label>
            <div className="flex h-9 items-center text-sm tabular-nums">{malzeme == null ? "—" : formatCurrency(malzeme)}</div>
          </div>
        </div>
        <p className="text-[11px] text-muted-foreground">
          Elektrik, makine aşınması ve işçilik Maliyet Ayarları&apos;ndaki saatlik oranlardan eklenir — katalog ürünleriyle aynı hesap.
        </p>
        <DialogFooter>
          <Button variant="ghost" onClick={onKapat} disabled={yukleniyor}>
            Vazgeç
          </Button>
          <Button onClick={kaydet} disabled={yukleniyor}>
            Kaydet
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
