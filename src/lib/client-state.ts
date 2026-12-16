"use client";

import { gizlilikAbone, pencereGizliMi } from "./pencere-gorunur";
import { gorunurSaat } from "./gorunur-saat";
import { useSyncExternalStore } from "react";

const subscribeClient = () => () => {};
const getClientSnapshot = () => true;
const getServerSnapshot = () => false;

/** Hydration ile uyumlu biçimde yalnız istemciye geçildikten sonra true döner. */
export function useIsClient(): boolean {
  return useSyncExternalStore(subscribeClient, getClientSnapshot, getServerSnapshot);
}

// matchMedia her çağrıda yeni bir nesne oluşturur. Tüm kartlar tek sorguyu izlesin.
let hareketTercihi: MediaQueryList | undefined;
const hareketSorgusu = () => hareketTercihi ??= window.matchMedia("(prefers-reduced-motion: reduce)");
const hareketAboneleri = new Set<() => void>();

function tercihDegisti() {
  for (const fn of [...hareketAboneleri]) fn();
}

function subscribeReducedMotion(onChange: () => void): () => void {
  const query = hareketSorgusu();
  if (!hareketAboneleri.size) query.addEventListener("change", tercihDegisti);
  hareketAboneleri.add(onChange);
  return () => {
    if (hareketAboneleri.delete(onChange) && !hareketAboneleri.size) {
      query.removeEventListener("change", tercihDegisti);
    }
  };
}

function getReducedMotionSnapshot(): boolean {
  return hareketSorgusu().matches;
}

/** Sistem hareket tercihini React'in harici-store sözleşmesiyle izler. */
export function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getServerSnapshot,
  );
}

function subscribePageHidden(onChange: () => void): () => void {
  return gizlilikAbone(onChange);
}

function getPageHiddenSnapshot(): boolean {
  return pencereGizliMi();
}

/**
 * Pencere şu an gizli mi (arka planda / küçültülmüş)?
 *
 * ⚠️ NEDEN GEREKLİ — ÖLÇÜLDÜ: gizli pencerede tarayıcı `requestAnimationFrame` karesi HİÇ
 * vermez. rAF ile sürülen her animasyon başlangıç değerinde donar: sayaçlar 0'da kalmıştı
 * (bkz. `AnimatedNumber`), grafik çubukları da sıfır yükseklikte çizilir. Böyle yerlerde
 * animasyon KAPATILIR ve sonuç doğrudan çizilir; pencere öne gelince zaten doğru durur.
 */
export function usePageHidden(): boolean {
  return useSyncExternalStore(
    subscribePageHidden,
    getPageHiddenSnapshot,
    getServerSnapshot,
  );
}

// ── Dakika saati ──────────────────────────────────────────────────────────────────────
// "Şimdi başlarsa 17:42'de biter" gibi saat hesapları render sırasında `Date.now()` çağıramaz
// (her çizimde farklı sonuç). Saat harici depodan okunur ve dakikada bir yenilenir.
const dakika = gorunurSaat(60_000);

/** İçinde bulunulan dakikanın başlangıcı (ms). Sunucuda 0 — saat gösteren yer onu gizlemeli. */
export function useDakika(): number {
  return useSyncExternalStore(dakika.abone, dakika.oku, () => 0);
}
