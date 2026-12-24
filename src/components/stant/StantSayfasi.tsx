"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChartNoAxesColumn, CloudOff, Eye, EyeOff, Search, ShoppingBag, Store, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { harfler } from "@/core/hazirlik-plan";
import { hazirlikKarHesapla } from "@/core/ozel-hazirlik";
import { stantAdi, stantAdiParcala, stantKalan, stantKimlik, stantSatilanlar, type StantSatisi } from "@/core/stant-satis";
import { useIsClient } from "@/lib/client-state";
import { fetchJson } from "@/lib/fetch-json";
import type { HazirlikDetayi, HazirlikListeOzeti } from "@/lib/ozel-hazirlik";
import { cn } from "@/lib/utils";
import { KART_ZEMIN, type StantUrunu } from "./ortak";
import { SonSatis } from "./SonSatis";
import { StantOzet } from "./StantOzet";
import { UrunDuzenle } from "./UrunDuzenle";
import { UrunKarti } from "./UrunKarti";
import { useStant } from "./use-stant";

/** Özel Hazırlık ekranıyla ortak: orada seçili liste burada da açılır. */
const SECILI_LISTE_ANAHTARI = "mlhub-hazirlik-liste";
type Sekme = "satis" | "ozet";
type Filtre = "hepsi" | "stokta" | "tukendi";
const FILTRELER = [["hepsi", "Tümü"], ["stokta", "Stokta"], ["tukendi", "Tükendi"]] as const;

function kayitliListe(): string | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage.getItem(SECILI_LISTE_ANAHTARI);
  } catch {
    return null;
  }
}

export function StantSayfasi() {
  const qc = useQueryClient();
  const [seciliId, setSeciliId] = useState(kayitliListe);
  const [sekme, setSekme] = useState<Sekme>("satis");
  const [filtre, setFiltre] = useState<Filtre>("hepsi");
  const [ara, setAra] = useState("");
  // Müşteri ekranı görebilir → kâr her açılışta kapalı başlar.
  const [karAcik, setKarAcik] = useState(false);
  const [sonSatisId, setSonSatisId] = useState<string | null>(null);
  const [duzenlenen, setDuzenlenen] = useState<string | null>(null);

  const listeler = useQuery({
    queryKey: ["hazirlik-listeleri"],
    queryFn: () => fetchJson<{ listeler: HazirlikListeOzeti[] }>("/api/planner/hazirlik"),
  });
  const secenekler = listeler.data?.listeler ?? [];
  const listeId = secenekler.some((l) => l.id === seciliId) ? seciliId : secenekler[0]?.id ?? null;

  const detaySorgusu = useQuery({
    queryKey: ["hazirlik", listeId],
    queryFn: ({ signal }) => fetchJson<HazirlikDetayi>(`/api/planner/hazirlik/${listeId}`, { signal }),
    enabled: !!listeId,
    refetchOnMount: "always",
  });
  const detay = detaySorgusu.data;
  const stant = useStant(listeId);
  const { durum, isle } = stant;

  const paketleme = detay?.paketlemeTutari ?? 0;
  const uzak = useIsClient() && !["localhost", "127.0.0.1"].includes(window.location.hostname);
  // Telefonda: internet yokken sayfa kapanıp açılsa da son hâliyle açılsın.
  useEffect(() => {
    if (uzak && "serviceWorker" in navigator) void navigator.serviceWorker.register("/stant-sw.js", { scope: "/stant" }).catch(() => {});
  }, [uzak]);

  const urunler = useMemo<StantUrunu[]>(() => {
    if (!detay || !durum) return [];
    const satilanlar = stantSatilanlar(durum.satislar);
    return detay.kalemler.map((kalem) => {
      const fiyat = kalem.satisFiyati ?? kalem.urunFiyati;
      const satilan = satilanlar.get(kalem.id) ?? 0;
      const { ad: baslik, secenek } = stantAdiParcala(kalem.ad || "Adsız ürün");
      return {
        kalem,
        ad: stantAdi(kalem.ad || "Adsız ürün"),
        baslik,
        secenek,
        fiyat,
        satilan,
        kalan: stantKalan(durum.getirilen[kalem.id] ?? kalem.hazirAdet, satilan),
        kar: fiyat == null || !kalem.maliyetBiliniyor ? null : hazirlikKarHesapla({
          satisFiyati: fiyat,
          uretimMaliyeti: kalem.uretimMaliyeti,
          filamentMaliyeti: kalem.filamentMaliyeti,
          paketlemeMaliyeti: paketleme,
          kdvOrani: detay.kdvOrani,
          posOrani: detay.liste.posOrani,
        }),
      };
    });
  }, [detay, durum, paketleme]);
  const urunHaritasi = useMemo(() => new Map(urunler.map((u) => [u.kalem.id, u])), [urunler]);

  const sayilar = useMemo(() => {
    const stokta = urunler.filter((u) => u.kalan > 0).length;
    return { hepsi: urunler.length, stokta, tukendi: urunler.length - stokta };
  }, [urunler]);
  const gorunen = useMemo(() => {
    const kelimeler = harfler(ara).trim().split(/\s+/).filter(Boolean);
    return urunler.filter((u) => {
      if (filtre !== "hepsi" && (filtre === "stokta") !== u.kalan > 0) return false;
      if (!kelimeler.length) return true;
      const ad = harfler(u.kalem.ad);
      return kelimeler.every((k) => ad.includes(k));
    });
  }, [urunler, filtre, ara]);

  const sat = useCallback(
    ({ kalem, fiyat }: StantUrunu) => {
      if (fiyat == null || !detay) return;
      const satis: StantSatisi = {
        id: stantKimlik(),
        kalemId: kalem.id,
        ad: kalem.ad,
        adet: 1,
        birimFiyat: fiyat,
        odeme: "nakit",
        satisAniMs: Date.now(),
        uretimMaliyeti: kalem.uretimMaliyeti,
        filamentMaliyeti: kalem.filamentMaliyeti,
        paketlemeMaliyeti: paketleme,
        maliyetBiliniyor: kalem.maliyetBiliniyor,
        kdvOrani: detay.kdvOrani,
        posOrani: detay.liste.posOrani,
      };
      isle({ tur: "sat", satis });
      setSonSatisId(satis.id);
    },
    [detay, isle, paketleme]
  );
  const duzenle = useCallback((u: StantUrunu) => setDuzenlenen(u.kalem.id), []);
  const sonSatisKapat = useCallback(() => setSonSatisId(null), []);

  const fiyatYaz = useMutation({
    mutationFn: ({ kalemId, fiyat }: { kalemId: string; fiyat: number }) =>
      fetchJson(`/api/planner/hazirlik/kalem/${kalemId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ satisFiyati: fiyat }),
      }),
    onSuccess: (_r, { kalemId, fiyat }) => {
      qc.setQueryData<HazirlikDetayi>(["hazirlik", listeId], (d) =>
        d && { ...d, kalemler: d.kalemler.map((k) => (k.id === kalemId ? { ...k, satisFiyati: fiyat } : k)) });
      toast.success("Fiyat güncellendi");
    },
    onError: (e: Error) => toast.error(e.message),
  });

  const hata = (listeler.error ?? (detay ? null : detaySorgusu.error) ?? stant.hata) as Error | null;
  const hazir = !!detay && !!durum;
  const sonSatis = durum?.satislar.find((s) => s.id === sonSatisId) ?? null;
  const duzenlenenUrun = duzenlenen ? urunHaritasi.get(duzenlenen) : undefined;

  return (
    <div className="min-h-full">
      <header className="sticky top-0 z-30 border-b border-white/[0.06] bg-background/85 backdrop-blur-xl">
        <div className="mx-auto grid w-full max-w-4xl grid-cols-1 gap-3 px-3 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))] sm:px-6">
          <div className="flex items-center gap-2">
            {!uzak && (
              <Link href="/planner" aria-label="Hazırlığa dön" className="grid size-11 shrink-0 place-items-center rounded-2xl text-muted-foreground transition hover:bg-white/[0.06] hover:text-foreground active:scale-90">
                <ArrowLeft className="size-5" />
              </Link>
            )}
            <div className="min-w-0 flex-1 overflow-hidden">
              {secenekler.length > 1 ? (
                <select
                  value={listeId ?? ""}
                  onChange={(e) => {
                    setSeciliId(e.target.value);
                    setSonSatisId(null);
                    try {
                      window.localStorage.setItem(SECILI_LISTE_ANAHTARI, e.target.value);
                    } catch {
                      /* seçim yalnız bu oturumda */
                    }
                  }}
                  aria-label="Stant listesi"
                  className="w-full truncate bg-transparent text-lg font-bold outline-none"
                >
                  {secenekler.map((l) => <option key={l.id} value={l.id} className="bg-[#131720]">{l.ad}</option>)}
                </select>
              ) : (
                <h1 className="truncate text-base font-bold sm:text-lg">{detay?.liste.ad ?? "Stant"}</h1>
              )}
            </div>
            <button
              type="button"
              onClick={() => setKarAcik((v) => !v)}
              aria-pressed={karAcik}
              aria-label={karAcik ? "Kârı gizle" : "Kârı göster"}
              title={karAcik ? "Kârı gizle" : "Kârı göster"}
              className={cn(
                "grid size-11 shrink-0 touch-manipulation place-items-center rounded-2xl ring-1 ring-inset transition active:scale-90",
                karAcik ? "bg-emerald-400/15 text-emerald-300 ring-emerald-300/30" : "bg-white/[0.05] text-muted-foreground ring-white/[0.08] hover:text-foreground"
              )}
            >
              {karAcik ? <Eye className="size-5" /> : <EyeOff className="size-5" />}
            </button>
            <div role="tablist" className="flex shrink-0 rounded-2xl bg-white/[0.05] p-1 ring-1 ring-inset ring-white/[0.08]">
              {([["satis", "Satış", ShoppingBag], ["ozet", "Özet", ChartNoAxesColumn]] as const).map(([id, ad, Ikon]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={sekme === id}
                  onClick={() => setSekme(id)}
                  className={cn(
                    "inline-flex h-9 touch-manipulation items-center gap-1.5 rounded-xl px-2.5 text-sm font-semibold transition active:scale-95 sm:px-4",
                    sekme === id ? "bg-gradient-to-r from-[#9B5CFF] to-[#4F8CFF] text-white shadow" : "text-muted-foreground hover:text-foreground"
                  )}
                >
                  <Ikon className="hidden size-4 sm:block" /> {ad}
                </button>
              ))}
            </div>
          </div>
          {sekme === "satis" && (
            <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
              <label className="relative block min-w-0 flex-1">
                <Search className="pointer-events-none absolute left-3.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
                <input
                  value={ara}
                  onChange={(e) => setAra(e.target.value)}
                  placeholder="Ürün ara"
                  aria-label="Ürün ara"
                  className="h-11 w-full rounded-2xl border border-white/[0.08] bg-white/[0.04] pl-10 pr-10 text-base outline-none transition placeholder:text-muted-foreground/70 focus:border-[#7A7EFF]/60 focus:ring-2 focus:ring-[#7A7EFF]/20"
                />
                {ara && (
                  <button type="button" onClick={() => setAra("")} aria-label="Aramayı temizle" className="absolute right-1 top-1 grid size-9 place-items-center rounded-xl text-muted-foreground hover:text-foreground">
                    <X className="size-4" />
                  </button>
                )}
              </label>
              <div className="flex gap-1.5" role="group" aria-label="Filtre">
                {FILTRELER.map(([id, ad]) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={filtre === id}
                    onClick={() => setFiltre(id)}
                    className={cn(
                      "h-10 flex-1 touch-manipulation whitespace-nowrap rounded-2xl px-3 text-sm font-semibold transition active:scale-95 sm:h-11 sm:flex-none",
                      filtre === id ? "bg-white/[0.12] text-foreground" : "bg-white/[0.04] text-muted-foreground hover:text-foreground"
                    )}
                  >
                    {ad} <span className="ml-0.5 text-xs font-normal tabular-nums opacity-70">{sayilar[id]}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
          {stant.baglantiYok && (
            <p role="status" className="flex animate-in items-center gap-2 rounded-xl bg-amber-400/10 px-3 py-2 text-sm text-amber-200 fade-in slide-in-from-top-1">
              <CloudOff className="size-4 shrink-0" />
              {stant.bekleyen ? `İnternet yok. ${stant.bekleyen} işlem saklandı, bağlanınca gönderilecek.` : "İnternet yok. Satışa devam edebilirsin."}
            </p>
          )}
        </div>
      </header>

      <div className={cn("mx-auto w-full max-w-4xl px-3 pt-3 sm:px-6 sm:pt-5", sonSatis ? "pb-40" : "pb-10")}>
        {hata && !hazir ? (
          <div className={cn(KART_ZEMIN, "grid place-items-center gap-3 p-10 text-center")}>
            <p className="font-semibold">Stant açılamadı</p>
            <p className="text-sm text-muted-foreground">{hata.message}</p>
            <Button onClick={() => { void listeler.refetch(); void detaySorgusu.refetch(); stant.yenile(); }}>Tekrar dene</Button>
          </div>
        ) : listeler.data && !listeId ? (
          <EmptyState icon={Store} title="Stant listesi yok" description="Önce Üretim → Özel Hazırlık'ta götüreceğin ürünleri seç."
            action={<Button render={<Link href="/planner" />} nativeButton={false}>Hazırlığa git</Button>} />
        ) : !hazir ? (
          <div className="grid grid-cols-2 gap-3 sm:gap-5" aria-label="Yükleniyor">
            {Array.from({ length: 6 }, (_, i) => <Skeleton key={i} className="h-80 rounded-3xl sm:h-[34rem]" />)}
          </div>
        ) : sekme === "ozet" ? (
          <StantOzet satislar={durum.satislar} urunler={urunHaritasi} karAcik={karAcik} onKarAc={() => setKarAcik(true)} isle={isle} />
        ) : gorunen.length === 0 ? (
          <div className="grid place-items-center gap-3 py-20 text-center">
            <p className="font-semibold">{urunler.length ? "Ürün bulunamadı" : "Liste boş"}</p>
            {urunler.length > 0 && <Button variant="outline" onClick={() => { setAra(""); setFiltre("hepsi"); }}>Tüm ürünleri göster</Button>}
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-3 sm:gap-5">
            {gorunen.map((u) => <UrunKarti key={u.kalem.id} urun={u} karAcik={karAcik} onSat={sat} onDuzenle={duzenle} />)}
          </div>
        )}
      </div>

      {sonSatis && sekme === "satis" && (
        <SonSatis
          key={sonSatis.id}
          satis={sonSatis}
          foto={urunHaritasi.get(sonSatis.kalemId)?.kalem.imageUrl ?? null}
          onOdeme={(odeme) => isle({ tur: "duzenle", id: sonSatis.id, odeme })}
          onGeriAl={() => {
            isle({ tur: "sil", id: sonSatis.id });
            setSonSatisId(null);
          }}
          onKapan={sonSatisKapat}
        />
      )}
      {duzenlenenUrun && (
        <UrunDuzenle
          key={duzenlenenUrun.kalem.id}
          urun={duzenlenenUrun}
          onKapat={() => setDuzenlenen(null)}
          onKaydet={({ kalan, fiyat }) => {
            if (kalan != null) isle({ tur: "stok", kalemId: duzenlenenUrun.kalem.id, kalan });
            if (fiyat != null) fiyatYaz.mutate({ kalemId: duzenlenenUrun.kalem.id, fiyat });
          }}
        />
      )}
    </div>
  );
}
