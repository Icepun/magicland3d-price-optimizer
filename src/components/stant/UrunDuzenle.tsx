"use client";

import { useState } from "react";
import { Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { STANT_AZAMI_ADET, STANT_AZAMI_FIYAT } from "@/core/stant-satis";
import type { StantUrunu } from "./ortak";

const ALAN =
  "h-14 min-w-0 flex-1 rounded-2xl border border-white/10 bg-white/[0.04] text-center text-2xl font-bold tabular-nums text-foreground outline-none transition focus:border-[#7A7EFF]/60 focus:ring-2 focus:ring-[#7A7EFF]/25";
const ADIM = "grid size-14 shrink-0 touch-manipulation place-items-center rounded-2xl bg-white/[0.07] text-foreground transition hover:bg-white/[0.12] active:scale-90 disabled:opacity-30";

/** Stantta kalan adet ve stant fiyatı. */
export function UrunDuzenle({
  urun,
  onKapat,
  onKaydet,
}: {
  urun: StantUrunu;
  onKapat: () => void;
  onKaydet: (d: { kalan?: number; fiyat?: number }) => void;
}) {
  const [adet, setAdet] = useState(String(urun.kalan));
  const [fiyat, setFiyat] = useState(urun.fiyat == null ? "" : String(urun.fiyat).replace(".", ","));
  const adetSayi = /^\d+$/.test(adet.trim()) ? Number(adet) : null;
  const fiyatSayi = /^\d+([.,]\d{1,2})?$/.test(fiyat.trim()) ? Number(fiyat.trim().replace(",", ".")) : null;
  const gecerli =
    adetSayi != null && adetSayi <= STANT_AZAMI_ADET && (fiyatSayi != null ? fiyatSayi <= STANT_AZAMI_FIYAT : fiyat.trim() === "" && urun.fiyat == null);
  const degistir = (fark: number) => setAdet(String(Math.max(0, (adetSayi ?? urun.kalan) + fark)));

  const kaydet = () => {
    if (!gecerli || adetSayi == null) return;
    onKaydet({
      ...(adetSayi !== urun.kalan ? { kalan: adetSayi } : {}),
      ...(fiyatSayi != null && fiyatSayi !== urun.fiyat ? { fiyat: fiyatSayi } : {}),
    });
    onKapat();
  };

  return (
    <Dialog open onOpenChange={(acik) => !acik && onKapat()}>
      <DialogContent className="max-w-md grid-cols-1 gap-5 rounded-3xl p-5" showCloseButton={false}>
        <DialogTitle className="line-clamp-2 text-base leading-snug">{urun.ad}</DialogTitle>
        <form
          className="grid grid-cols-1 gap-5"
          onSubmit={(e) => {
            e.preventDefault();
            kaydet();
          }}
        >
          <label className="grid grid-cols-1 gap-2 text-sm text-muted-foreground">
            Stantta kalan
            <span className="flex items-center gap-2">
              <button type="button" className={ADIM} onClick={() => degistir(-1)} disabled={adetSayi === 0} aria-label="Bir azalt"><Minus /></button>
              <input value={adet} onChange={(e) => setAdet(e.target.value)} onFocus={(e) => e.target.select()} inputMode="numeric" className={ALAN} aria-label="Stantta kalan adet" />
              <button type="button" className={ADIM} onClick={() => degistir(1)} aria-label="Bir artır"><Plus /></button>
            </span>
          </label>
          <label className="grid grid-cols-1 gap-2 text-sm text-muted-foreground">
            Fiyat (₺)
            <input value={fiyat} onChange={(e) => setFiyat(e.target.value)} onFocus={(e) => e.target.select()} inputMode="decimal" className={ALAN} aria-label="Stant fiyatı" />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <Button type="button" variant="outline" className="h-12 rounded-2xl" onClick={onKapat}>Vazgeç</Button>
            <Button type="submit" className="h-12 rounded-2xl" disabled={!gecerli}>Kaydet</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
