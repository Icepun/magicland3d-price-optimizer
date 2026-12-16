"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { fetchJson } from "@/lib/fetch-json";

/** Etkin sekmenin ayarını yükle. İlk okuma başarısızsa boş bir kayıt düzenletme. */
export function useBaglantiAyari<T>(ad: "shopify" | "trendyol" | "hepsiburada" | "n11" | "hepsijet") {
  const qc = useQueryClient();
  const key = [ad + "-settings"];
  const q = useQuery<T>({
    queryKey: key,
    queryFn: ({ signal }) => fetchJson<T>("/api/" + ad + "/settings", { signal, cache: "no-store" }),
    retry: 1,
    refetchOnWindowFocus: false,
  });
  const bekleme = q.isError ? (
    <div role="alert" className="rounded-xl border border-rose-500/30 p-4 text-sm text-rose-300">
      Bağlantı bilgileri okunamadı.{" "}
      <button type="button" className="underline" disabled={q.isFetching} onClick={() => void q.refetch()}>
        {q.isFetching ? "Yenileniyor…" : "Tekrar dene"}
      </button>
    </div>
  ) : !q.data ? <p role="status" className="text-sm text-muted-foreground">Bağlantı bilgileri yükleniyor…</p> : null;

  function kaydedildi(veri: T) {
    // POST yanıtı güncel, maskelenmiş formu içerir. Eski bir GET geriden yetişmesin.
    void qc.cancelQueries({ queryKey: key });
    qc.setQueryData(key, veri);
    if (ad !== "hepsijet") {
      void qc.invalidateQueries({ queryKey: ["integrations-status"] });
      qc.removeQueries({ queryKey: ["orders"], type: "inactive" });
      void qc.invalidateQueries({ queryKey: ["orders"] });
    }
  }
  return { data: q.data, bekleme, kaydedildi, yenileniyor: q.isFetching };
}
