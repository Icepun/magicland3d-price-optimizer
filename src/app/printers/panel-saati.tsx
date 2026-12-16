"use client";

import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import { gorunurSaat } from "@/lib/gorunur-saat";

const saniye = gorunurSaat(1000);
const bosta = gorunurSaat(5000);
const aboneOlma = () => () => {};
const sunucu = () => 0;
const Saat = createContext(0);

export function bayatVeriYasi(veriAni: number, simdi: number, aktif: boolean, hata: boolean): number | null {
  if (veriAni <= 0) return null;
  const yas = Math.max(0, simdi - veriAni);
  return hata || yas > (aktif ? 12_000 : 45_000) ? yas : null;
}

/** Sayfa sağlıklıyken saniye değişse de sonuç null kalır. Yalnız uyarı gösteriliyorsa
 * yaş metni de ilerler. Aktif baskıda geri sayımla aynı zamanlayıcı kullanılır. */
export function useBayatVeriYasi(veriAni: number, aktif: boolean, hata: boolean) {
  const saat = aktif ? saniye : bosta;
  return useSyncExternalStore(
    veriAni > 0 ? saat.abone : aboneOlma,
    () => bayatVeriYasi(veriAni, saat.oku(), aktif, hata),
    () => null,
  );
}

/** Zamanı yalnız süre gösteren küçük bileşenlere ilet. Kartların kendisi ve
 * canlı 3B ölçümler yalnız yeni bir rapor veya kullanıcı işlemiyle güncellensin. */
export function PanelSaati({ veriAni, ilerle, children }: {
  veriAni: number; ilerle: boolean; children: ReactNode;
}) {
  const simdi = useSyncExternalStore(ilerle ? saniye.abone : aboneOlma, ilerle ? saniye.oku : sunucu, sunucu);
  return <Saat.Provider value={ilerle ? Math.max(simdi, veriAni) : veriAni}>{children}</Saat.Provider>;
}

export function usePanelSaati() {
  return useContext(Saat);
}
