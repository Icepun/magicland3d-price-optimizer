"use client";

import { gizlilikAbone, pencereGizliMi } from "./pencere-gorunur";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { refreshChangedStocks } from "@/lib/products-cache";

/** Pencereye her dönüşte değil, en fazla bu sıklıkla sorulur (alt-tab'lar arka arkaya gelebiliyor). */
const EN_SIK_MS = 5_000;

/**
 * Ekran açılınca, yeni bir liste gelince ve pencereye dönülünce DEĞİŞEN stokları çeker
 * (bkz. `refreshChangedStocks`).
 *
 * Ürün listesi bilinçli olarak kendiliğinden yeniden çekilmiyor (kullanıcı isteği: "Yenile
 * demedikçe veri çekme"). Bu kanca o kuralı bozmaz: ağır liste hesabı yerine yalnız son
 * okumadan beri değişen ürünlerin STOĞU gelir — telefondan düşülen stok listeye dönünce görünür.
 *
 * - `baslangic`: stokların hangi andan sonrası sorulacak (listenin hesaplandığı / alındığı an).
 * - `yeniListe`: YALNIZ tam liste çekilince değişen değer (gövdenin hesaplandığı an).
 *
 * ⚠️ Kanca `dataUpdatedAt`'e BAĞLANMAZ: her stok yaması o değeri değiştiriyor, kanca yeniden
 * kuruluyor, 5 sn sınırı sıfırlanıp hemen yeni istek gidiyordu — son yazımdan sonra ~15 sn
 * boyunca arka arkaya istek (Ürünler denetimi, 23 Kas 2026). Başlangıç bir ref'te güncel tutulur.
 */
export function useFreshStocks(baslangic: number | undefined, yeniListe?: number): void {
  const qc = useQueryClient();
  const baslangicRef = useRef(baslangic);
  useEffect(() => {
    baslangicRef.current = baslangic;
  }, [baslangic]);
  const hazir = !!baslangic;
  useEffect(() => {
    if (!hazir) return;
    return stokOkumalariniIzle(() => refreshChangedStocks(qc, baslangicRef.current!));
  }, [qc, hazir, yeniListe]);
}

/** Kesinti devam eden okumayı da etkileyebilir. Bağlantı geri geldiğinde en fazla
 * bir takip okuması yap. Gizli pencere ve beş saniye kuralı bu olayda da geçerli. */
export function stokOkumalariniIzle(oku: () => Promise<number>): () => void {
  let son = -Infinity;
  let suruyor = false;
  let bekleyen = false;
  let kapandi = false;
  let sayac: ReturnType<typeof setTimeout> | undefined;

  const tazele = () => {
    if (kapandi || suruyor || pencereGizliMi()) return;
    const kalan = son + EN_SIK_MS - Date.now();
    if (kalan > 0 && kalan <= EN_SIK_MS) {
      if (bekleyen && !sayac) {
        sayac = setTimeout(() => {
          sayac = undefined;
          tazele();
        }, kalan);
      }
      return;
    }
    son = Date.now();
    bekleyen = false;
    suruyor = true;
    void oku().finally(() => {
      suruyor = false;
      if (bekleyen) tazele();
    });
  };
  const baglandi = () => {
    bekleyen = true;
    tazele();
  };
  tazele();
  window.addEventListener("focus", tazele);
  window.addEventListener("online", baglandi);
  const birak = gizlilikAbone(tazele);
  return () => {
    kapandi = true;
    clearTimeout(sayac);
    window.removeEventListener("focus", tazele);
    window.removeEventListener("online", baglandi);
    birak();
  };
}
