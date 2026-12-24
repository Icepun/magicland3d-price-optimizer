import type { HazirlikKarSonucu } from "@/core/ozel-hazirlik";
import type { HazirlikKalemiYaniti } from "@/lib/ozel-hazirlik";
import { formatCurrency } from "@/lib/format";

/** Satış ekranındaki bir ürün: listedeki satır + stanttaki güncel durumu. */
export interface StantUrunu {
  kalem: HazirlikKalemiYaniti;
  /** Seçenekle birlikte tam ad ("… Pasta · 15 cm"). */
  ad: string;
  /** Kart başlığı ve ayrı gösterilen seçenek. */
  baslik: string;
  secenek: string | null;
  fiyat: number | null;
  kalan: number;
  satilan: number;
  /** Maliyeti ya da fiyatı bilinmiyorsa null. */
  kar: HazirlikKarSonucu | null;
}

/** Stant fiyatları tam lira: kuruş yalnız varsa yazılır. */
export const lira = (tutar: number | null | undefined) =>
  formatCurrency(tutar, { decimals: tutar != null && Number.isInteger(tutar) ? 0 : 2 });

export const KART_ZEMIN =
  "rounded-3xl border border-white/[0.07] bg-card shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]";
