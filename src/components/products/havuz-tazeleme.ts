"use client";

import { useEffect } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { fetchJson } from "@/lib/fetch-json";
import { HAVUZ_DENEME_ARASI_MS, havuzBayatMi } from "@/lib/havuz-bayatlik";

type Pazaryeri = "trendyol" | "hepsiburada" | "n11";

/** Pencere her açılışta yeniden denemesin (liste boşsa ya da Hepsiburada yanıt vermiyorsa). */
let sonOtomatikDeneme = 0;

/**
 * Eşleşmemiş ilan listesini pazaryerinden tazeler ("Tazele" düğmesi) ve HEPSİBURADA'da pencere eski
 * bir listeyle açıldıysa bunu kendisi yapar: liste yalnız düğmeye basılınca yenilendiği için bir ay
 * eski fiyatla ve resimsiz duruyordu (25 Ara 2026).
 *
 * Trendyol bilerek dışarıda: oradaki tazeleme ürünlerin komisyon oranını da yazar, kâr rakamı
 * kullanıcı istemeden değişirdi. n11 zaten arka planda eşitleniyor.
 */
export function useHavuzTazeleme({
  platform,
  liste,
  aramaBos,
  basariMetni,
}: {
  platform: Pazaryeri;
  liste: readonly { lastSeenAt?: string | null }[] | undefined;
  aramaBos: boolean;
  basariMetni: string;
}) {
  const qc = useQueryClient();
  const tazele = useMutation({
    mutationFn: ({ platform: p }: { platform: Pazaryeri; otomatik: boolean }) =>
      fetchJson<{ linked?: number; commission?: number }>(`/api/${p}/sync-products`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "add-new" }),
      }),
    onSuccess: (sonuc, { otomatik }) => {
      void qc.invalidateQueries({ queryKey: ["unmatched-listings"] });
      // Ürün listesi yalnız gerçekten değiştiyse yeniden çekilir (soğuk çekim uzun sürer).
      if (Number(sonuc?.linked) > 0 || Number(sonuc?.commission) > 0) {
        void qc.invalidateQueries({ queryKey: ["products"] });
        void qc.invalidateQueries({ queryKey: ["product"] });
      }
      if (!otomatik) toast.success(basariMetni);
    },
    // Otomatik denemenin hatası kullanıcıyı bölmez: eski liste durur, düğmeyle yeniden denenir.
    onError: (e: Error, { otomatik }) => {
      if (!otomatik) toast.error(e.message);
    },
  });

  const { mutate, isPending } = tazele;
  useEffect(() => {
    if (platform !== "hepsiburada" || !liste || !aramaBos || isPending) return;
    const simdi = Date.now();
    if (simdi - sonOtomatikDeneme < HAVUZ_DENEME_ARASI_MS || !havuzBayatMi(liste, simdi)) return;
    sonOtomatikDeneme = simdi;
    mutate({ platform, otomatik: true });
  }, [platform, liste, aramaBos, isPending, mutate]);

  return {
    tazeleniyor: isPending,
    tazele: () => mutate({ platform, otomatik: false }),
  };
}
