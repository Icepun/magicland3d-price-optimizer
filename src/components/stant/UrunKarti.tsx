"use client";
/* eslint-disable @next/next/no-img-element */

import { memo, useEffect, useState } from "react";
import { Check, Package, Pencil } from "lucide-react";
import { AnimatedNumber } from "@/components/ui/animated-number";
import { formatPercent } from "@/lib/format";
import { thumbUrl } from "@/lib/image";
import { cn } from "@/lib/utils";
import { KART_ZEMIN, lira, type StantUrunu } from "./ortak";

/** Büyük ürün kartı: fotoğraf, fiyat, tek dokunuşla satış. */
export const UrunKarti = memo(function UrunKarti({
  urun,
  karAcik,
  onSat,
  onDuzenle,
}: {
  urun: StantUrunu;
  karAcik: boolean;
  onSat: (u: StantUrunu) => void;
  onDuzenle: (u: StantUrunu) => void;
}) {
  const { kalem, ad, baslik, secenek, fiyat, kalan, satilan, kar } = urun;
  // Her dokunuşta artar: "+1" ve onay işareti baştan oynasın diye.
  const [vurus, setVurus] = useState(0);
  const [onay, setOnay] = useState(false);
  useEffect(() => {
    if (!onay) return;
    const t = setTimeout(() => setOnay(false), 1_400);
    return () => clearTimeout(t);
  }, [onay, vurus]);
  const tukendi = kalan === 0;
  const foto = thumbUrl(kalem.imageUrl, 640);

  return (
    <article
      className={cn(
        KART_ZEMIN,
        "group flex min-w-0 flex-col overflow-hidden transition-[border-color,transform] duration-300 [content-visibility:auto] [contain-intrinsic-size:auto_420px] hover:border-[#7A7EFF]/40"
      )}
    >
      <div className="relative aspect-square overflow-hidden bg-white/[0.04]">
        {foto ? (
          <img
            src={foto}
            alt=""
            loading="lazy"
            decoding="async"
            className={cn(
              "size-full object-cover transition duration-500 group-hover:scale-[1.03] motion-reduce:transition-none",
              tukendi && "opacity-45 grayscale"
            )}
          />
        ) : (
          <Package className="absolute inset-0 m-auto size-12 text-muted-foreground/40" />
        )}
        <button
          type="button"
          onClick={() => onDuzenle(urun)}
          aria-label={`${ad}: stok ve fiyatı düzenle`}
          className={cn(
            "absolute left-2 top-2 inline-flex h-9 items-center gap-1.5 rounded-full px-3 text-[13px] font-semibold tabular-nums shadow-lg ring-1 ring-inset backdrop-blur-md transition active:scale-95 sm:left-3 sm:top-3 sm:text-sm",
            tukendi ? "bg-rose-950/80 text-rose-200 ring-rose-300/30" : "bg-[#0B101B]/75 text-white ring-white/15 hover:bg-[#0B101B]/90"
          )}
        >
          {tukendi ? "Tükendi" : <><AnimatedNumber value={kalan} durationMs={300} /> adet</>}
          <Pencil className="size-3 opacity-60" />
        </button>
        {secenek && (
          <span className="absolute bottom-2 left-2 max-w-[calc(100%-1rem)] truncate rounded-xl bg-white/95 px-2.5 py-1 text-sm font-extrabold text-[#131720] shadow-lg sm:bottom-3 sm:left-3 sm:text-lg">
            {secenek}
          </span>
        )}
        {satilan > 0 && (
          <span
            key={satilan}
            className="absolute right-2 top-2 inline-flex h-9 animate-in items-center gap-1 rounded-full bg-emerald-500/90 px-3 text-[13px] font-bold tabular-nums text-white shadow-lg zoom-in-75 duration-300 motion-reduce:animate-none sm:right-3 sm:top-3"
          >
            <Check className="size-3.5" strokeWidth={3} /> {satilan}
          </span>
        )}
      </div>

      <div className="flex flex-1 flex-col p-3 sm:p-5">
        <h3 title={ad} className="line-clamp-2 min-h-[2.6em] text-[13px] leading-[1.3] text-foreground/75 sm:text-base">{baslik}</h3>
        <p className="mt-1 text-[30px] font-extrabold leading-tight tracking-tight tabular-nums text-white sm:text-5xl">
          {fiyat == null ? <span className="text-lg font-semibold text-muted-foreground">Fiyat yok</span> : lira(fiyat)}
        </p>
        <div
          className={cn(
            "grid transition-[grid-template-rows,opacity] duration-300 motion-reduce:transition-none",
            karAcik ? "grid-rows-[1fr] opacity-100" : "grid-rows-[0fr] opacity-0"
          )}
          aria-hidden={!karAcik}
        >
          <div className="overflow-hidden">
            {karAcik && (kar ? (
              <dl className="mt-2 grid gap-1 text-xs tabular-nums sm:text-sm">
                {([["Nakit", kar.nakitKar], ["Kart", kar.kartKar]] as const).map(([tur, tutar]) => (
                  <div key={tur} className="flex items-baseline justify-between gap-2">
                    <dt className="text-muted-foreground">{tur} kârı</dt>
                    <dd className={cn("font-semibold", tutar >= 0 ? "text-emerald-400" : "text-rose-400")}>
                      {lira(Math.round(tutar))}
                      <span className="ml-1 font-normal text-muted-foreground">{formatPercent(tutar / (fiyat || 1), 0)}</span>
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <p className="mt-2 text-xs text-muted-foreground">Maliyeti girilmemiş</p>
            ))}
          </div>
        </div>
        <div className="relative mt-auto pt-3">
          <button
            type="button"
            disabled={fiyat == null}
            onClick={() => {
              setVurus((v) => v + 1);
              setOnay(true);
              onSat(urun);
            }}
            className="flex h-13 w-full touch-manipulation select-none items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-[#9B5CFF] to-[#4F8CFF] text-base font-bold text-white shadow-lg shadow-[#7A7EFF]/20 transition duration-150 hover:brightness-110 active:scale-[0.96] disabled:opacity-40 sm:h-14 sm:text-lg"
          >
            {onay && (
              <Check key={vurus} className="size-5 animate-in zoom-in-0 duration-300 motion-reduce:animate-none" strokeWidth={3} />
            )}
            Satıldı
          </button>
          {vurus > 0 && (
            <span
              key={vurus}
              aria-hidden
              className="pointer-events-none absolute inset-x-0 top-1 text-center text-2xl font-extrabold text-emerald-300 animate-out fade-out slide-out-to-top-12 fill-mode-forwards duration-700 motion-reduce:hidden"
            >
              +1
            </span>
          )}
        </div>
      </div>
    </article>
  );
});
