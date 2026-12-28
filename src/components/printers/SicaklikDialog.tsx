"use client";
/** SICAKLIK — boştaki yazıcıyı önceden ısıt ya da soğut. Unutulursa kendiliğinden soğur (lib/on-isitma). */
import { useState } from "react";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Flame, Loader2, Snowflake } from "lucide-react";
import { cn } from "@/lib/utils";
import { NOZUL_ISI, TABLA_ISI } from "@/core/printers/controls";

/** Tabla baskı ısısında; nozul damlatmayacak kadar altında (baskı başlayınca kendisi tamamlar). */
const HAZIR = [
  { ad: "PLA", tabla: 60, nozul: 150 },
  { ad: "PETG", tabla: 75, nozul: 170 },
  { ad: "ABS / ASA", tabla: 100, nozul: 180 },
] as const;

export function SicaklikDialog({ printerName, temps, meskul, onUygula, onClose }: {
  printerName: string;
  temps: { nozzle: number; nozzleTarget: number; bed: number; bedTarget: number };
  meskul: boolean;
  onUygula: (isi: { nozul: number; tabla: number }) => void;
  onClose: () => void;
}) {
  const [tabla, setTabla] = useState<number>(temps.bedTarget || 60);
  const [nozul, setNozul] = useState<number>(temps.nozzleTarget || 0);
  const sicak = temps.bedTarget > 0 || temps.nozzleTarget > 0 || temps.bed > 45 || temps.nozzle > 60;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base"><Flame className="h-4 w-4 text-amber-500" /> Sıcaklık — {printerName}</DialogTitle>
          <p className="text-xs text-muted-foreground tabular-nums">Şu an tabla {Math.round(temps.bed)}°, nozul {Math.round(temps.nozzle)}°</p>
        </DialogHeader>
        <div className="space-y-4">
          <div className="grid grid-cols-3 gap-1.5">
            {HAZIR.map((h, i) => {
              const sec = tabla === h.tabla && nozul === h.nozul;
              return (
                <button key={h.ad} type="button" aria-pressed={sec} onClick={() => { setTabla(h.tabla); setNozul(h.nozul); }}
                  style={{ animationDelay: `${i * 50}ms` }}
                  className={cn("rounded-xl border px-2 py-2 text-center transition-all duration-200 active:scale-95 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1",
                    sec ? "border-amber-500/60 bg-amber-500/10 ring-1 ring-amber-500/30" : "hover:border-amber-500/40")}>
                  <span className="block text-xs font-semibold">{h.ad}</span>
                  <span className="block text-[11px] text-muted-foreground tabular-nums">{h.tabla}° / {h.nozul}°</span>
                </button>
              );
            })}
          </div>
          <Kaydirici ad="Tabla" deger={tabla} sinir={TABLA_ISI} onDegis={setTabla} />
          <Kaydirici ad="Nozul" deger={nozul} sinir={NOZUL_ISI} onDegis={setNozul} />
          <p className="text-[11px] text-muted-foreground">Baskı başlamazsa 30 dakika sonra kendiliğinden soğur.</p>
        </div>
        <DialogFooter className="gap-2">
          <Button size="sm" variant="outline" className="mr-auto" disabled={!sicak || meskul} onClick={() => onUygula({ nozul: 0, tabla: 0 })}>
            <Snowflake className="mr-1 h-3.5 w-3.5 text-sky-400" /> Soğut
          </Button>
          <Button size="sm" disabled={meskul || (!tabla && !nozul)} onClick={() => onUygula({ nozul, tabla })}>
            {meskul ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <Flame className="mr-1 h-3.5 w-3.5" />} Isıt
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Kaydirici({ ad, deger, sinir, onDegis }: {
  ad: string; deger: number; sinir: { min: number; max: number }; onDegis: (v: number) => void;
}) {
  const alt = sinir.min - 5; // en sol = kapalı
  return (
    <label className="block space-y-1">
      <span className="flex items-center justify-between text-xs">
        <span className="font-medium">{ad}</span>
        <span className={cn("tabular-nums transition-colors", deger ? "font-semibold text-amber-500" : "text-muted-foreground")}>{deger ? `${deger}°` : "kapalı"}</span>
      </span>
      <input type="range" min={alt} max={sinir.max} step={5} value={deger || alt}
        onChange={(e) => { const v = Number(e.target.value); onDegis(v < sinir.min ? 0 : v); }}
        className="w-full accent-amber-500" />
    </label>
  );
}
