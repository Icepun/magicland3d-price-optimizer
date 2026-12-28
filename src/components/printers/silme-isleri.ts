/**
 * Süren depolama silmeleri — pencereden bağımsız yaşar: pencere kapansa da silme sürer,
 * ilerleme yazıcı kartında görünür, pencere yeniden açılınca kaldığı yerden izlenir.
 */
import { useSyncExternalStore } from "react";

export interface SilmeIsi { tur: "dosya" | "kayit"; biten: number; toplam: number }

const isler = new Map<string, SilmeIsi>();
const dinleyenler = new Set<() => void>();
const yaz = (id: string, is: SilmeIsi | null) => {
  if (is) isler.set(id, is);
  else isler.delete(id);
  dinleyenler.forEach((f) => f());
};

export const silmeIsi = (printerId: string): SilmeIsi | null => isler.get(printerId) ?? null;

/** Silmeyi başlat ve ilerlemesini tut. Aynı yazıcıda ikinci silme, ilki bitmeden başlamaz. */
export async function silmeyiYurut<T>(
  printerId: string, tur: SilmeIsi["tur"], toplam: number,
  sil: (ilerle: (biten: number, toplam: number) => void) => Promise<T>,
): Promise<T> {
  if (isler.has(printerId)) throw new Error("Bu yazıcıda silme sürüyor.");
  yaz(printerId, { tur, biten: 0, toplam });
  try {
    return await sil((biten, t) => yaz(printerId, { tur, biten, toplam: t }));
  } finally {
    yaz(printerId, null);
  }
}

const abone = (f: () => void) => { dinleyenler.add(f); return () => { dinleyenler.delete(f); }; };

export function useSilmeIsi(printerId: string): SilmeIsi | null {
  return useSyncExternalStore(abone, () => silmeIsi(printerId), () => null);
}
