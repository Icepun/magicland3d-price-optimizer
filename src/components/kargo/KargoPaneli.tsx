"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, ChevronDown, Loader2, RefreshCw, Store, Truck, X } from "lucide-react";
import { fetchJson } from "@/lib/fetch-json";
import { cn } from "@/lib/utils";
import { siparisKimligi } from "@/core/order-line-cost";
import {
  KARGO_DURUM_ETIKETI,
  kargoIptalEdilebilir,
  barkodKullanilabilir,
  type KargoGonderiOzeti,
} from "@/core/kargo-gonderisi";
import { KargoOlusturDialog } from "./KargoOlusturDialog";
import { KARGO_DURUM_STILI, saatYaz } from "./kargo-stil";

export const KARGO_GONDERILERI_ANAHTARI = ["kargo-gonderileri"] as const;

/** Otomatik kargonun açamadığı, kullanıcının onayını bekleyen sipariş. */
export interface KargoOnayi {
  siparisId: string;
  no: string;
  neden: string;
  an: number;
}

interface KargoVerisi {
  gonderiler: Record<string, KargoGonderiOzeti>;
  onaylar?: Record<string, KargoOnayi>;
}

/**
 * Shopify siparişlerinin HepsiJet gönderileri ("sh-<no>" → özet) ve onay bekleyen siparişler.
 * Sipariş listesinden AYRI, sık tazelenir.
 */
export function useKargoGonderileri(etkin: boolean) {
  const q = useQuery<KargoVerisi>({
    queryKey: KARGO_GONDERILERI_ANAHTARI,
    queryFn: () => fetchJson("/api/kargo/gonderiler"),
    enabled: etkin,
    staleTime: 30_000,
    refetchInterval: 60_000,
    refetchOnWindowFocus: true,
  });
  return { gonderiler: q.data?.gonderiler, onaylar: q.data?.onaylar };
}

interface KargoluSiparis {
  platform: string;
  id: string;
  trackingNumber: string | null;
  cargoProvider: string | null;
  hepsijetBarkodu?: string | null;
  kargoGonderisi?: KargoGonderiOzeti | null;
  kargoOnayi?: KargoOnayi | null;
}

/**
 * Gönderiyi siparişe işle: etiket anahtarı (barkod) ve — Shopify'da henüz takip yoksa — takip
 * numarası/firma. İptal edilen gönderinin barkodu etikete ve takibe girmez.
 */
export function kargoyuSipariseEkle<T extends KargoluSiparis>(
  o: T,
  gonderiler: Record<string, KargoGonderiOzeti> | undefined,
  onaylar?: Record<string, KargoOnayi>
): T {
  if (o.platform !== "shopify" || !gonderiler) return o;
  const kimlik = siparisKimligi("shopify", o.id);
  const g = gonderiler[kimlik];
  if (!g) {
    const onay = onaylar?.[kimlik];
    return onay ? { ...o, kargoOnayi: onay } : o;
  }
  const gecerli = barkodKullanilabilir(g.durum);
  return {
    ...o,
    kargoGonderisi: g,
    hepsijetBarkodu: gecerli ? g.barkod : null,
    trackingNumber: o.trackingNumber ?? (gecerli ? g.barkod : null),
    cargoProvider: o.cargoProvider ?? (gecerli ? "HepsiJet" : null),
  };
}

/** Satır başlığındaki küçük durum rozeti. Gönderi yok ama otomatik kargo onay bekliyorsa sarı "Kargo onayı". */
export function KargoDurumRozeti({ gonderi, onay }: { gonderi?: KargoGonderiOzeti | null; onay?: KargoOnayi | null }) {
  if ((!gonderi || gonderi.durum === "iptal") && onay) {
    return (
      <span
        className="inline-flex items-center gap-1 rounded-full bg-yellow-400/12 px-1.5 py-px text-[9px] font-semibold text-yellow-300 ring-1 ring-yellow-400/30 animate-in fade-in zoom-in-95 duration-300"
        title={onay.neden}
      >
        <AlertTriangle className="h-2.5 w-2.5" />
        Kargo onayı
      </span>
    );
  }
  if (!gonderi || gonderi.durum === "iptal") return null;
  const stil = KARGO_DURUM_STILI[gonderi.durum];
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-1.5 py-px text-[9px] font-semibold ring-1 animate-in fade-in zoom-in-95 duration-300",
        stil.rozet
      )}
      title={`HepsiJet · ${gonderi.metin}`}
    >
      <span className="relative flex h-1.5 w-1.5">
        {stil.canli && <span className={cn("absolute inline-flex h-full w-full rounded-full opacity-70 animate-ping motion-reduce:animate-none", stil.nokta)} />}
        <span className={cn("relative inline-flex h-1.5 w-1.5 rounded-full", stil.nokta)} />
      </span>
      {KARGO_DURUM_ETIKETI[gonderi.durum]}
      {gonderi.ortam === "test" && <span className="opacity-70">· test</span>}
    </span>
  );
}

/**
 * Açılır paneldeki kargo bölümü (Shopify): gönderi yoksa "Kargo oluştur"; varsa durum, hareketler,
 * Shopify'a yazılma durumu, yenile ve (kurye almadan önce) iptal. Etiket düğmesi ortak etiket
 * bileşeninden gelir (barkod siparişe işlendiği için).
 */
export function KargoPaneli({
  siparis,
}: {
  siparis: { id: string; orderNumber: string; statusKind: string; kargoGonderisi?: KargoGonderiOzeti | null; kargoOnayi?: KargoOnayi | null };
}) {
  const qc = useQueryClient();
  const [acik, setAcik] = useState(false);
  const [gecmisAcik, setGecmisAcik] = useState(false);
  const [iptalOnay, setIptalOnay] = useState(false);
  const [kontrol, setKontrol] = useState<string | null>(null);
  const g = siparis.kargoGonderisi ?? null;

  const guncelle = (yeni: KargoGonderiOzeti | null) => {
    if (!yeni) return;
    qc.setQueryData<KargoVerisi>(KARGO_GONDERILERI_ANAHTARI, (eski) =>
      eski ? { ...eski, gonderiler: { ...eski.gonderiler, [siparisKimligi("shopify", siparis.id)]: yeni } } : eski
    );
  };

  const yenile = useMutation({
    mutationFn: () =>
      fetchJson<{ gonderi: KargoGonderiOzeti | null }>("/api/kargo/takip", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ barkod: g?.barkod }),
      }),
    onSuccess: (d) => {
      guncelle(d.gonderi);
      void qc.invalidateQueries({ queryKey: KARGO_GONDERILERI_ANAHTARI });
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const dogrula = useMutation({
    mutationFn: (paneldeYok: boolean) =>
      fetchJson<{ gonderi: KargoGonderiOzeti }>("/api/kargo/gonderi", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ barkod: g?.barkod, paneldeYok }),
      }),
    onSuccess: ({ gonderi }) => {
      guncelle(gonderi);
      setKontrol(null);
      toast.success(gonderi.durum === "iptal" ? "Bekleyen kayıt kapatıldı" : "Gönderi doğrulandı");
    },
    onError: (e: Error) => toast.error(e.message),
    onSettled: () => { void qc.invalidateQueries({ queryKey: KARGO_GONDERILERI_ANAHTARI }); },
  });

  const iptal = useMutation({
    mutationFn: () =>
      fetchJson<{ gonderi: KargoGonderiOzeti }>("/api/kargo/gonderi", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ barkod: g?.barkod }),
      }),
    onSuccess: (d) => {
      guncelle(d.gonderi);
      setIptalOnay(false);
      toast.success("Kargo iptal edildi");
    },
    onError: (e: Error) => {
      setIptalOnay(false);
      toast.error(e.message);
    },
  });

  const olusturulabilir = siparis.statusKind !== "cancelled" && siparis.statusKind !== "delivered" && (!g || g.durum === "iptal");

  return (
    <div className="space-y-1.5 pt-1">
      {g && g.durum !== "iptal" ? (
        <div className="space-y-1.5 rounded-lg border border-white/[0.06] bg-muted/20 p-2 animate-in fade-in slide-in-from-bottom-1 duration-300">
          <div className="flex items-center gap-1.5">
            <Truck className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <KargoDurumRozeti gonderi={g} />
            <button
              type="button"
              onClick={() => yenile.mutate()}
              disabled={yenile.isPending}
              className="ml-auto rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-60"
              title="Durumu yenile"
            >
              <RefreshCw className={cn("h-3 w-3", yenile.isPending && "animate-spin")} />
            </button>
          </div>
          {g.metin !== KARGO_DURUM_ETIKETI[g.durum] && <p className="text-[11px] leading-snug text-foreground/85">{g.metin}</p>}
          {g.durum === "dogrulama" ? (
            <div className="space-y-1.5 text-[11px] leading-snug">
              <p>HepsiJet yanıtı bekleniyor. Barkod <strong className="select-text">{g.barkod}</strong></p>
              <button type="button" disabled={dogrula.isPending || yenile.isPending}
                onClick={() => dogrula.mutate(false)}
                className="rounded bg-yellow-400/10 px-2 py-1 font-medium text-yellow-300 disabled:opacity-50">
                {dogrula.isPending ? "Kontrol ediliyor…" : "Barkodu doğrula"}
              </button>
              <details className="text-muted-foreground">
                <summary className="cursor-pointer">HepsiJet panelinde gönderi yoksa</summary>
                <p className="py-1">En az 10 dakika bekle. Panelde siparişi ve bu barkodu kontrol et. Kayıt varsa kapatma.</p>
                <label className="flex items-center gap-1">
                  <input type="checkbox" checked={kontrol === g.barkod} disabled={dogrula.isPending}
                    onChange={(e) => setKontrol(e.target.checked ? g.barkod : null)} />
                  Paneli kontrol ettim, gönderi yok
                </label>
                <button type="button" disabled={kontrol !== g.barkod || dogrula.isPending || yenile.isPending}
                  className="mt-1 underline disabled:opacity-40" onClick={() => dogrula.mutate(true)}>
                  Yeniden kontrol et ve yoksa kaydı kapat
                </button>
              </details>
            </div>
          ) : <ShopifySatiri g={g} />}

          {g.olaylar.length > 0 && (
            <div>
              <button
                type="button"
                onClick={() => setGecmisAcik((v) => !v)}
                className="flex items-center gap-1 text-[10px] text-muted-foreground transition-colors hover:text-foreground"
              >
                <ChevronDown className={cn("h-3 w-3 transition-transform duration-200", gecmisAcik && "rotate-180")} />
                Hareketler ({g.olaylar.length})
              </button>
              {gecmisAcik && (
                <ol className="mt-1.5 space-y-1.5 border-l border-border/60 pl-2.5">
                  {[...g.olaylar].reverse().map((o, i) => (
                    <li
                      key={`${o.an}-${i}`}
                      className="relative text-[10px] animate-in fade-in slide-in-from-left-1 duration-300 motion-reduce:animate-none"
                      style={{ animationDelay: `${i * 40}ms`, animationFillMode: "both" }}
                    >
                      <span className={cn("absolute -left-[13px] top-1 h-1.5 w-1.5 rounded-full", i === 0 ? KARGO_DURUM_STILI[g.durum].nokta : "bg-muted-foreground/50")} />
                      <span className="text-foreground/85">{o.metin}</span>
                      <span className="ml-1 text-muted-foreground tabular-nums">{saatYaz(o.an)}</span>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          )}

          {kargoIptalEdilebilir(g) &&
            (iptalOnay ? (
              <div className="flex items-center gap-1.5 pt-0.5 animate-in fade-in duration-200">
                <span className="text-[10px] text-muted-foreground">Kargo iptal edilsin mi?</span>
                <button
                  type="button"
                  onClick={() => iptal.mutate()}
                  disabled={iptal.isPending}
                  className="ml-auto inline-flex items-center gap-1 rounded-md bg-destructive/15 px-2 py-0.5 text-[10px] font-semibold text-destructive transition-colors hover:bg-destructive/25 disabled:opacity-60"
                >
                  {iptal.isPending && <Loader2 className="h-3 w-3 animate-spin" />}
                  Evet, iptal et
                </button>
                <button type="button" onClick={() => setIptalOnay(false)} className="rounded p-0.5 text-muted-foreground hover:bg-muted" title="Vazgeç">
                  <X className="h-3 w-3" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setIptalOnay(true)}
                className="text-[10px] text-muted-foreground underline-offset-2 transition-colors hover:text-destructive hover:underline"
              >
                Kargoyu iptal et
              </button>
            ))}
        </div>
      ) : null}

      {olusturulabilir && (
        <>
          {g?.durum === "iptal" && <p className="text-[10px] text-muted-foreground">{g.metin === "Panelde gönderi bulunamadı" ? g.metin : "Önceki kargo iptal edildi."}</p>}
          {!g && siparis.kargoOnayi && (
            <p className="flex items-start gap-1 text-[10px] leading-snug text-yellow-300 animate-in fade-in slide-in-from-bottom-1 duration-300">
              <AlertTriangle className="mt-px h-3 w-3 shrink-0" />
              <span className="min-w-0">{siparis.kargoOnayi.neden}</span>
            </p>
          )}
          <button
            type="button"
            onClick={() => setAcik(true)}
            className={cn(
              "group inline-flex w-full items-center justify-center gap-1.5 rounded-md bg-gradient-to-r from-[#9B5CFF]/20 to-[#4F8CFF]/20 px-2.5 py-1.5 text-xs font-semibold text-foreground ring-1 ring-[#7A7EFF]/30 transition-all duration-200 hover:from-[#9B5CFF]/30 hover:to-[#4F8CFF]/30 hover:ring-[#7A7EFF]/50 active:scale-[0.98]",
              !g && siparis.kargoOnayi && "ring-yellow-400/50 hover:ring-yellow-400/70"
            )}
          >
            <Truck className="h-3.5 w-3.5 transition-transform duration-300 group-hover:translate-x-0.5" />
            {!g && siparis.kargoOnayi ? "Kontrol et ve oluştur" : "Kargo oluştur"}
          </button>
        </>
      )}
      {acik && <KargoOlusturDialog siparisId={siparis.id} siparisNo={siparis.orderNumber} onClose={() => setAcik(false)} />}
    </div>
  );
}

function ShopifySatiri({ g }: { g: KargoGonderiOzeti }) {
  const metin =
    g.ortam === "test"
      ? "Test gönderisi · Shopify'a yazılmaz"
      : g.shopifyTeslim
        ? `Shopify'da teslim edildi · ${saatYaz(g.shopifyTeslim)}`
        : g.shopifyGonderildi
          ? `Shopify'da gönderildi · ${saatYaz(g.shopifyGonderildi)}`
          : g.shopifyHata ?? "Kurye alınca Shopify'da gönderildi işaretlenecek";
  return (
    <p className={cn("flex items-center gap-1 text-[10px]", g.shopifyHata && !g.shopifyGonderildi ? "text-amber-400" : "text-muted-foreground")}>
      <Store className="h-3 w-3 shrink-0" />
      <span className="min-w-0">{metin}</span>
    </p>
  );
}

/**
 * Siparişler'in üstünde: otomatik kargonun açamadığı, onayını bekleyen siparişler. "Kontrol et" iki
 * sütunlu kargo ekranını açar; gönderi açılınca satır kendiliğinden kalkar.
 */
export function KargoOnayBandi({ siparisler }: { siparisler: { id: string; orderNumber: string; kargoOnayi: KargoOnayi }[] }) {
  const [acik, setAcik] = useState<{ id: string; no: string } | null>(null);
  if (siparisler.length === 0 && !acik) return null;
  return (
    <>
      {siparisler.length > 0 && (
        <div className="overflow-hidden rounded-xl border border-yellow-400/25 bg-yellow-400/[0.06] animate-in fade-in slide-in-from-top-2 duration-300 motion-reduce:animate-none">
          <div className="flex items-center gap-2 px-3 pt-2.5 pb-1.5">
            <span className="relative flex h-2 w-2">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-yellow-400 opacity-60 motion-reduce:animate-none" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-yellow-400" />
            </span>
            <p className="text-xs font-semibold text-yellow-200">Kargo için onayın gerekiyor</p>
            <span className="rounded-full bg-yellow-400/15 px-1.5 text-[10px] font-semibold tabular-nums text-yellow-200">{siparisler.length}</span>
          </div>
          <ul className="divide-y divide-yellow-400/10">
            {siparisler.map((s, i) => (
              <li
                key={s.id}
                className="flex items-center gap-3 px-3 py-1.5 animate-in fade-in slide-in-from-left-1 duration-300 motion-reduce:animate-none"
                style={{ animationDelay: `${i * 50}ms`, animationFillMode: "both" }}
              >
                <span className="w-14 shrink-0 text-xs font-semibold tabular-nums">{s.orderNumber}</span>
                <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground" title={s.kargoOnayi.neden}>
                  {s.kargoOnayi.neden}
                </span>
                <button
                  type="button"
                  onClick={() => setAcik({ id: s.id, no: s.orderNumber })}
                  className="group inline-flex shrink-0 items-center gap-1 rounded-md bg-yellow-400/15 px-2 py-1 text-[11px] font-semibold text-yellow-100 ring-1 ring-yellow-400/30 transition-all duration-200 hover:bg-yellow-400/25 hover:ring-yellow-400/50 active:scale-[0.97]"
                >
                  <Truck className="h-3 w-3 transition-transform duration-300 group-hover:translate-x-0.5" />
                  Kontrol et
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {acik && <KargoOlusturDialog siparisId={acik.id} siparisNo={acik.no} onClose={() => setAcik(null)} />}
    </>
  );
}
