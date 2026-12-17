"use client";

import { useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { ArrowUpToLine, CheckCheck, Clock3, GripVertical, ListOrdered, PackagePlus, Plus, Search, X } from "lucide-react";
import { toast } from "sonner";
import {
  baskiSuresi, gorunenIsler, hazirlikFiltreler, hazirlikPlani, hazirlikSiralar,
  hazirlikTasi, ONERI_ACIKLAMA, tahminiBaskiSaati, uretimGunu, type HazirlikFiltre, type HazirlikSira,
} from "@/core/hazirlik-plan";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fetchJson } from "@/lib/fetch-json";
import { useKaliciSecim } from "@/lib/kalici-secim";
import { cn } from "@/lib/utils";
import type { HazirlikDetayi, HazirlikKalemiYaniti } from "@/lib/ozel-hazirlik";

const siralar = Object.keys(hazirlikSiralar) as HazirlikSira[];
const filtreler = Object.keys(hazirlikFiltreler) as HazirlikFiltre[];
const makineler = Array.from({ length: 32 }, (_, i) => String(i + 1));
const saatler = makineler.slice(0, 24);
const secim = "h-8 rounded-lg border border-white/10 bg-white/[0.03] px-2 text-xs tabular-nums outline-offset-2";
type Satir = ReturnType<typeof hazirlikPlani<HazirlikKalemiYaniti>>["satirlar"][number];
type Props = {
  listeId: string;
  kalemler: HazirlikKalemiYaniti[];
  ekleniyor: boolean;
  onUrunEkle: () => void;
  onCustomEkle: () => void;
  children: (satir: Satir) => ReactNode;
};

export function HazirlikPlan({ listeId, kalemler, ekleniyor, onUrunEkle, onCustomEkle, children }: Props) {
  const qc = useQueryClient();
  const anahtar = ["hazirlik", listeId];
  const tercih = "mlhub-hazirlik-" + listeId;
  const [sira, sirala] = useKaliciSecim<HazirlikSira>(tercih + "-sira", "elle", siralar);
  const [yazici, yaziciSec] = useKaliciSecim(tercih + "-yazici", "1", makineler);
  const [gunluk, gunlukSec] = useKaliciSecim(tercih + "-gun", "24", saatler);
  const [filtre, filtrele] = useState<HazirlikFiltre>("hepsi");
  const [ara, arama] = useState("");
  const hedef = useRef<HTMLTableRowElement | null>(null);
  const kaynak = useRef<string | null>(null);
  const plan = useMemo(() => hazirlikPlani(kalemler, sira), [kalemler, sira]);
  const sure = useMemo(() => tahminiBaskiSaati(plan.satirlar, +yazici), [plan, yazici]);
  const gorunen = useMemo(() => gorunenIsler(plan.satirlar, filtre, ara), [plan, filtre, ara]);
  const { gruplar, yerler } = useMemo(() => {
    const map = { eksik: [] as string[], hedefsiz: [] as string[], hazir: [] as string[] };
    const yerler = new Map<string, number>();
    for (const s of gorunen) {
      yerler.set(s.kalem.id, map[s.durum].length);
      map[s.durum].push(s.kalem.id);
    }
    return { gruplar: map, yerler };
  }, [gorunen]);
  const kaydet = useMutation({
    mutationFn: (girdi: { eski: string[]; yeni: string[] }) => fetchJson("/api/planner/hazirlik/" + encodeURIComponent(listeId) + "/sira", {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(girdi),
    }),
    onMutate: async ({ yeni }) => {
      await qc.cancelQueries({ queryKey: anahtar });
      const onceki = qc.getQueryData<HazirlikDetayi>(anahtar);
      const siraNo = new Map(yeni.map((id, i) => [id, i]));
      qc.setQueryData<HazirlikDetayi>(anahtar, d => d && ({
        ...d, kalemler: [...d.kalemler].sort((a, b) => (siraNo.get(a.id) ?? Infinity) - (siraNo.get(b.id) ?? Infinity)),
      }));
      return onceki;
    },
    onError: (e: Error, _g, onceki) => {
      if (onceki) {
        const yer = new Map(onceki.kalemler.map((k, i) => [k.id, i]));
        qc.setQueryData<HazirlikDetayi>(anahtar, d => d && ({
          ...d, kalemler: [...d.kalemler].sort((a, b) => (yer.get(a.id) ?? Infinity) - (yer.get(b.id) ?? Infinity)),
        }));
      }
      toast.error(e.message);
    },
    onSettled: () => qc.invalidateQueries({ queryKey: anahtar }),
  });
  function tasi(grup: string[], id: string, yerine: string) {
    if (sira !== "elle" || kaydet.isPending) return;
    const eski = kalemler.map(k => k.id);
    const yeni = hazirlikTasi(eski, grup, id, yerine);
    if (yeni) kaydet.mutate({ eski, yeni });
  }
  // Uzun listelerde sürükleme sırasında her satırı yeniden çizmeden çizgiyi taşı.
  function hedefle(satir: HTMLTableRowElement | null, alta = false) {
    if (hedef.current === satir) return;
    if (hedef.current) delete hedef.current.dataset.birak;
    if (satir) satir.dataset.birak = alta ? "alt" : "ust";
    hedef.current = satir;
  }
  const suruklemeyiBitir = () => { kaynak.current = null; hedefle(null); };
  const temizle = () => { arama(""); filtrele("hepsi"); };
  const kalan = plan.sayilar.suresiz > 0;
  return (
    <section className="rounded-2xl bg-card ring-1 ring-white/[0.07]">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-t-2xl border-b border-white/[0.06] bg-gradient-to-r from-indigo-500/[0.09] to-transparent px-4 py-3">
        <div className="flex items-center gap-3">
          <Clock3 className="size-5 text-[#AEB4FF]" />
          <div>
            <div className="text-[11px] text-muted-foreground">Tahmini üretim{ kalan && " · bilinen süreler"}</div>
            <div className="text-sm font-semibold tabular-nums" aria-live="polite">
              {!plan.hedef ? "Hedef bekleniyor" : !plan.eksik ? "Üretim tamamlandı" : !sure ? "Süre girilmedi" :
                (kalan ? "En az " : "") + baskiSuresi(sure) + " · " + uretimGunu(sure, +gunluk) + " üretim günü"}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-1.5 text-xs text-muted-foreground" title="Her adedi ilk boşalan yazıcı alır. Yazıcıların eşdeğer ve başlangıçta boş olduğu varsayılır. Gün sayısı günlük ortalama kapasiteye göredir.">
          <select aria-label="Yazıcı sayısı" value={yazici} onChange={e => yaziciSec(e.target.value)} className={cn(secim, "text-foreground")}>
            {makineler.map(n => <option key={n} value={n}>{n} yazıcı</option>)}
          </select>
          ×
          <select aria-label="Yazıcı başına günlük saat" value={gunluk} onChange={e => gunlukSec(e.target.value)} className={cn(secim, "text-foreground")}>
            {saatler.map(n => <option key={n} value={n}>{n} sa/gün</option>)}
          </select>
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={ekleniyor} onClick={() => { temizle(); onCustomEkle(); }}>
            <Plus className="mr-1 size-4" /> Özel ürün
          </Button>
          <Button size="sm" disabled={ekleniyor} onClick={() => { temizle(); onUrunEkle(); }}>
            <PackagePlus className="mr-1 size-4" /> Ürün ekle
          </Button>
        </div>
      </div>
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 bg-card p-3 shadow-[0_1px_0_0_rgba(255,255,255,0.05)]">
        <div className="relative min-w-40 flex-1">
          <Search className="absolute left-2.5 top-2 size-4 text-muted-foreground" />
          <Input aria-label="Listede ürün ara" placeholder="Listede ara" className="h-8 pl-8 pr-7 text-xs" value={ara} onChange={e => arama(e.target.value)} />
          {ara && <button onClick={() => arama("")} className="absolute right-2 top-2 text-muted-foreground" aria-label="Aramayı temizle"><X className="size-4" /></button>}
        </div>
        {filtreler.map(f => (!plan.sayilar[f] && f !== filtre && (f === "hedefsiz" || f === "suresiz")) ? null :
          <button key={f} type="button" onClick={() => filtrele(f)} aria-pressed={filtre === f}
            className={cn("flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs transition-colors",
              filtre === f ? "bg-indigo-400/15 text-indigo-200 ring-1 ring-indigo-400/30" : "text-muted-foreground hover:bg-white/5 hover:text-foreground")}>
            {hazirlikFiltreler[f]} <span className={cn("tabular-nums", f === "suresiz" ? "text-amber-300" : f === "hazir" ? "text-emerald-400" : "opacity-75")}>{plan.sayilar[f]}</span>
          </button>)}
        <label className="ml-auto flex items-center gap-2">
          <ListOrdered className="size-4 text-muted-foreground" />
          <select className={secim} aria-label="Üretim sırası" value={sira} onChange={e => sirala(e.target.value as HazirlikSira)}>
            {siralar.map(k => <option key={k} value={k}>{hazirlikSiralar[k]}</option>)}
          </select>
        </label>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pb-2 text-[11px] text-muted-foreground">
        <span>{sira === "oneri" ? ONERI_ACIKLAMA : sira === "elle" ? "Tutamacı sürükle veya ok tuşlarını kullan. Tamamlananlar en alta gider." : "Sürüklemek için “Kendi sıram” seçeneğine dön."}</span>
        <span aria-live="polite">{kaydet.isPending ? "Sıra kaydediliyor…" : gorunen.length + " ürün"}</span>
      </div>
      <div className="overflow-x-auto rounded-b-2xl">
        <table className="w-full min-w-[1020px] text-sm [&_td]:px-2">
          <thead className="whitespace-nowrap bg-white/[0.035] text-right text-[11px] text-muted-foreground [&_th]:px-2 [&_th]:py-2 [&_th]:font-medium [&_span]:block [&_span]:font-normal [&_span]:opacity-70">
            <tr><th aria-label="Sıra" /><th className="text-left">Foto</th><th className="text-left">Ürün</th>
              <th>Kalan süre<span>tek yazıcı</span></th><th>Üretim<span>+ paketleme</span></th>
              <th>Satış fiyatı<span>KDV dahil</span></th><th>Nakit kâr<span>faturasız</span></th><th>Kart kâr<span>KDV + POS</span></th>
              <th>Gereken</th><th>Hazır<span>stant için</span></th><th aria-label="İşlem" /></tr>
          </thead>
          <tbody>
            {!gorunen.length && <tr><td colSpan={11} className="py-12 text-center text-muted-foreground">
              {kalemler.length ? <>Eşleşen ürün yok. <button onClick={temizle} className="text-indigo-300 hover:underline">Filtreleri temizle</button></> : "Hazırlık için ilk ürününü ekle."}
            </td></tr>}
            {gorunen.map((s, i) => {
              const id = s.kalem.id, grup = gruplar[s.durum], yer = yerler.get(id)!;
              const elle = sira === "elle" && s.durum !== "hazir" && grup.length > 1;
              const aktif = elle && !kaydet.isPending;
              const tamam = s.durum === "hazir";
              const ayir = i > 0 && gorunen[i - 1].durum !== s.durum;
              return <FragmentSatir key={id} baslik={ayir ? tamam ? "Tamamlananlar" : "Hedef bekleyenler" : null} adet={grup.length}>
                <tr className={cn("group scroll-mt-24 border-b border-white/[0.045] last:border-0 hover:bg-white/[0.02]", tamam && "bg-emerald-500/[0.035]",
                  "data-[birak=alt]:shadow-[inset_0_-2px_#969aff] data-[birak=ust]:shadow-[inset_0_2px_#969aff]")}
                  onDragOver={e => {
                    if (aktif && kaynak.current && grup.includes(kaynak.current)) {
                      e.preventDefault(); e.dataTransfer.dropEffect = "move";
                      hedefle(kaynak.current === id ? null : e.currentTarget, yerler.get(kaynak.current)! < yer);
                    } else hedefle(null);
                  }}
                  onDrop={e => {
                    if (!kaynak.current) return;
                    e.preventDefault(); tasi(grup, kaynak.current, id); suruklemeyiBitir();
                  }}>
                  <td className="w-8 text-center">
                    {elle ? <div className="flex flex-col items-center">
                      <button type="button" draggable={aktif} aria-disabled={!aktif}
                        className="cursor-grab rounded p-1 text-muted-foreground hover:bg-indigo-400/15 hover:text-indigo-200 active:cursor-grabbing"
                        aria-label={s.kalem.ad + " sırasını değiştir"} title="Sürükle veya ↑ ↓ Home End kullan"
                        onDragStart={e => {
                          kaynak.current = id; e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("application/x-hazirlik", id);
                        }}
                        onDragEnd={suruklemeyiBitir}
                        onKeyDown={e => {
                          const idx = { ArrowUp: yer - 1, ArrowDown: yer + 1, Home: 0, End: grup.length - 1 }[e.key];
                          if (idx == null) return;
                          e.preventDefault(); if (grup[idx]) tasi(grup, id, grup[idx]);
                        }}><GripVertical className="size-4" /></button>
                      {yer > 0 && <button className="rounded p-1 text-muted-foreground opacity-0 hover:text-indigo-200 focus:opacity-100 group-hover:opacity-100"
                        disabled={!aktif} onClick={() => tasi(grup, id, grup[0])} title="En üste taşı" aria-label={s.kalem.ad + " en üste taşı"}><ArrowUpToLine className="size-3.5" /></button>}
                    </div> : tamam ? <CheckCheck className="mx-auto size-4 text-emerald-400" /> : <span className="text-xs tabular-nums text-muted-foreground">{i + 1}</span>}
                  </td>
                  {children(s)}
                </tr>
              </FragmentSatir>;
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function FragmentSatir({ baslik, adet, children }: { baslik: string | null; adet: number; children: ReactNode }) {
  return <>{baslik && <tr><th colSpan={11} className="bg-white/[0.04] px-4 py-2 text-left text-xs font-medium text-muted-foreground">{baslik} · {adet}</th></tr>}{children}</>;
}
