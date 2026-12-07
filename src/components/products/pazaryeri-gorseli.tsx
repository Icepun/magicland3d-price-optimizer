"use client";

import { useState } from "react";
import { Package } from "lucide-react";
import { thumbUrl } from "@/lib/image";

/**
 * Pazaryeri ilanının küçük görseli (eşleştirme penceresi + eşleşmemiş ilan havuzu).
 * CDN'den kutucuk boyunda ister, yüklenene dek hafif nabız, gelince yumuşak belirme;
 * adres yoksa ya da görsel açılmazsa paket simgesi.
 */
export function PazaryeriGorseli({ src, alt }: { src: string | null; alt: string }) {
  const [durum, setDurum] = useState<"yukleniyor" | "hazir" | "hata">("yukleniyor");
  const adres = thumbUrl(src, 80);

  if (!adres || durum === "hata") {
    return (
      <div className="w-10 h-10 rounded-lg bg-muted shrink-0 flex items-center justify-center">
        <Package className="h-5 w-5 text-muted-foreground/60" />
      </div>
    );
  }

  return (
    <div
      className={`w-10 h-10 rounded-lg shrink-0 overflow-hidden ring-1 ring-white/10 transition-colors duration-300 motion-reduce:transition-none ${
        durum === "hazir" ? "bg-white" : "bg-white/[0.06] animate-pulse motion-reduce:animate-none"
      }`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={adres}
        alt={alt}
        width={40}
        height={40}
        loading="lazy"
        decoding="async"
        onLoad={() => setDurum("hazir")}
        onError={() => setDurum("hata")}
        className={`w-full h-full object-contain transition-[opacity,transform] duration-300 ease-out motion-reduce:transition-none ${
          durum === "hazir" ? "opacity-100 scale-100" : "opacity-0 scale-95"
        }`}
      />
    </div>
  );
}
