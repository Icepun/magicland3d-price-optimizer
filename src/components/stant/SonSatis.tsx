"use client";
/* eslint-disable @next/next/no-img-element */

import { useEffect } from "react";
import { Undo2 } from "lucide-react";
import { stantAdiParcala, type StantOdeme, type StantSatisi } from "@/core/stant-satis";
import { thumbUrl } from "@/lib/image";
import { OdemeSecici } from "./OdemeSecici";
import { lira } from "./ortak";

const GORUNME_MS = 12_000;

/** Az önce yapılan satış: ödeme türünü değiştir ya da geri al. */
export function SonSatis({
  satis,
  foto,
  onOdeme,
  onGeriAl,
  onKapan,
}: {
  satis: StantSatisi;
  foto: string | null;
  onOdeme: (o: StantOdeme) => void;
  onGeriAl: () => void;
  onKapan: () => void;
}) {
  useEffect(() => {
    const t = setTimeout(onKapan, GORUNME_MS);
    return () => clearTimeout(t);
  }, [satis.id, satis.odeme, onKapan]);
  const { ad, secenek } = stantAdiParcala(satis.ad);

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      <div
        role="status"
        className="pointer-events-auto w-full max-w-xl animate-in overflow-hidden rounded-3xl border border-white/10 bg-[#131720]/95 shadow-2xl shadow-black/60 backdrop-blur-xl slide-in-from-bottom-6 fade-in duration-300 motion-reduce:animate-none"
      >
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3">
          {foto && <img src={thumbUrl(foto, 128) ?? foto} alt="" className="size-12 shrink-0 rounded-xl object-cover" />}
          <div className="min-w-0 flex-1 basis-32">
            <p className="text-xs font-semibold text-emerald-400">Satıldı · {lira(satis.birimFiyat)}</p>
            <p className="flex items-center gap-1.5 text-sm text-foreground">
              {secenek && <b className="shrink-0 rounded-md bg-white/90 px-1.5 text-xs leading-5 text-[#131720]">{secenek}</b>}
              <span className="truncate">{ad}</span>
            </p>
          </div>
          <div className="flex w-full items-center justify-between gap-2 sm:w-auto">
            <OdemeSecici deger={satis.odeme} onSec={onOdeme} />
            <button
              type="button"
              onClick={onGeriAl}
              className="inline-flex h-11 touch-manipulation items-center gap-1.5 rounded-xl px-3 text-sm font-semibold text-rose-300 transition hover:bg-rose-400/10 active:scale-95"
            >
              <Undo2 className="size-4" /> Geri al
            </button>
          </div>
        </div>
        <div
          key={`${satis.id}-${satis.odeme}`}
          className="h-0.5 origin-left bg-gradient-to-r from-[#9B5CFF] to-[#4F8CFF] motion-reduce:hidden"
          style={{ animation: `stant-geri-sayim ${GORUNME_MS}ms linear forwards` }}
        />
      </div>
    </div>
  );
}
