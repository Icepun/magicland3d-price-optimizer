"use client";

import { Banknote, CreditCard } from "lucide-react";
import type { StantOdeme } from "@/core/stant-satis";
import { cn } from "@/lib/utils";

export function OdemeSecici({ deger, onSec, kucuk }: { deger: StantOdeme; onSec: (o: StantOdeme) => void; kucuk?: boolean }) {
  return (
    <div role="group" aria-label="Ödeme" className="inline-flex shrink-0 rounded-xl bg-white/[0.06] p-1 ring-1 ring-inset ring-white/[0.08]">
      {([["nakit", "Nakit", Banknote], ["kart", "Kart", CreditCard]] as const).map(([o, ad, Ikon]) => (
        <button
          key={o}
          type="button"
          aria-pressed={deger === o}
          onClick={() => deger !== o && onSec(o)}
          className={cn(
            "inline-flex touch-manipulation items-center gap-1.5 rounded-lg font-semibold transition active:scale-95",
            kucuk ? "h-7 px-2 text-xs" : "h-9 px-3 text-sm",
            deger === o ? "bg-[#7A7EFF] text-white shadow" : "text-muted-foreground hover:text-foreground"
          )}
        >
          <Ikon className={kucuk ? "size-3.5" : "size-4"} /> {ad}
        </button>
      ))}
    </div>
  );
}
