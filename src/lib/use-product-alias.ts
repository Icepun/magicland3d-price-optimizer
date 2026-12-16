"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { listeCekiminiDurdur, urunAlaniniDegistir } from "./products-cache";

type Giris = { id: string; alias: string | null; expectedAlias: string | null };
class AdCakismasi extends Error {
  constructor(readonly guncel: string | null) {
    super("Takma ad başka bir yerde değişti. Güncel değer gösteriliyor.");
  }
}

export function useProductAlias() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, ...veri }: Giris) => {
      const yanit = await fetch("/api/products/" + encodeURIComponent(id), {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(veri), signal: AbortSignal.timeout(12_000),
      });
      if (yanit.ok) return;
      if (yanit.status === 409) {
        const sonuc = await yanit.json();
        if (sonuc.code === "ALIAS_CONFLICT") throw new AdCakismasi(sonuc.alias);
      }
      throw new Error("Takma ad kaydedilemedi. Bağlantını kontrol et.");
    },
    retry: (n, hata) => !(hata instanceof AdCakismasi) && n < 2,
    onMutate: async ({ id, alias }) => {
      const [durduruldu] = await Promise.all([
        listeCekiminiDurdur(qc), qc.cancelQueries({ queryKey: ["product", id], exact: true }),
      ]);
      return { durduruldu, geriAl: urunAlaniniDegistir(qc, id, "alias", alias) };
    },
    onError: (hata, _v, ctx) => {
      ctx?.geriAl(hata instanceof AdCakismasi ? hata.guncel : undefined);
      toast.error(hata instanceof AdCakismasi ? hata.message : "Takma ad doğrulanamadı. Bağlantını kontrol et.");
    },
    onSettled: (_d, _e, _v, ctx) => {
      void qc.invalidateQueries({ queryKey: ["products"], refetchType: ctx?.durduruldu ? "active" : "none" });
    },
  });
}
