"use client";

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { StantKuyrugu, type StantKuyrukDurumu } from "@/core/stant-kuyrugu";
import { stantIslemleriUygula, type StantDurumu, type StantIslemi } from "@/core/stant-satis";
import { fetchJson } from "@/lib/fetch-json";

const TEMEL = "/api/planner/hazirlik";
const durumAnahtari = (listeId: string) => ["stant-satis", listeId] as const;
const YENILEME_MS = 8_000;

function gonder(listeId: string, i: StantIslemi): Promise<unknown> {
  const istek = (yol: string, method: string, govde?: unknown) =>
    fetchJson(`${TEMEL}/${yol}`, {
      method,
      headers: { "Content-Type": "application/json" },
      ...(govde === undefined ? {} : { body: JSON.stringify(govde) }),
    });
  switch (i.tur) {
    case "sat": {
      const { id, kalemId, odeme, birimFiyat, satisAniMs } = i.satis;
      return istek(`${listeId}/satis`, "POST", { id, kalemId, odeme, birimFiyat, satisAniMs });
    }
    case "sil":
      return istek(`satis/${i.id}`, "DELETE");
    case "duzenle":
      return istek(`satis/${i.id}`, "PATCH", { odeme: i.odeme, birimFiyat: i.birimFiyat });
    case "stok":
      return istek(`kalem/${i.kalemId}/stok`, "PUT", { kalan: i.kalan });
  }
}

/** Sayfa açık kaldıkça tek kuyruk: ekran değişse de sıradaki satışlar gönderilmeye devam eder. */
const kuyruklar = new Map<string, StantKuyrugu>();
function kuyrukAl(listeId: string, qc: QueryClient): StantKuyrugu {
  const mevcut = kuyruklar.get(listeId);
  if (mevcut) return mevcut;
  const saklama = `mlhub-stant-sira:${listeId}`;
  const kuyruk = new StantKuyrugu({
    oku: () => {
      try {
        return window.localStorage.getItem(saklama);
      } catch {
        return null;
      }
    },
    yaz: (metin) => {
      try {
        window.localStorage.setItem(saklama, metin);
      } catch {
        /* depolama kapalı → sıra yalnız bu oturumda */
      }
    },
    gonder: async (i) => void (await gonder(listeId, i)),
    kaliciHata: (e) => {
      const kod = (e as { status?: number }).status;
      return kod != null && kod >= 400 && kod < 500 && kod !== 408 && kod !== 429;
    },
    // Yoldaki eski bir yanıt yeni yazılanı ezmesin → önce iptal, sonra işle.
    gonderildi: async (i) => {
      await qc.cancelQueries({ queryKey: durumAnahtari(listeId) });
      qc.setQueryData<StantDurumu>(durumAnahtari(listeId), (d) => (d ? stantIslemleriUygula(d, [i]) : d));
    },
    reddedildi: (_i, e) => {
      toast.error(e instanceof Error ? e.message : "Kaydedilemedi.");
      void qc.invalidateQueries({ queryKey: durumAnahtari(listeId) });
    },
  });
  kuyruklar.set(listeId, kuyruk);
  return kuyruk;
}

const BOS: StantKuyrukDurumu = { islemler: [], bekliyor: false };

/** Stanttaki satışlar ve stok: sunucu + bu cihazda bekleyen işlemler. */
export function useStant(listeId: string | null) {
  const qc = useQueryClient();
  const kuyruk = useMemo(() => (listeId && typeof window !== "undefined" ? kuyrukAl(listeId, qc) : null), [listeId, qc]);
  const sira = useSyncExternalStore(
    useCallback((f: () => void) => kuyruk?.dinle(f) ?? (() => {}), [kuyruk]),
    () => kuyruk?.anlik() ?? BOS,
    () => BOS
  );

  useEffect(() => {
    if (!kuyruk) return;
    const uyan = () => kuyruk.baslat();
    uyan();
    window.addEventListener("online", uyan);
    return () => window.removeEventListener("online", uyan);
  }, [kuyruk]);

  const sorgu = useQuery({
    queryKey: durumAnahtari(listeId ?? ""),
    queryFn: ({ signal }) => fetchJson<StantDurumu & { cevrimdisi?: true }>(`${TEMEL}/${listeId}/satis`, { signal }),
    enabled: !!listeId,
    refetchInterval: YENILEME_MS,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });

  const durum = useMemo(
    () => (sorgu.data ? stantIslemleriUygula(sorgu.data, sira.islemler) : null),
    [sorgu.data, sira.islemler]
  );
  const isle = useCallback((...i: StantIslemi[]) => kuyruk?.ekle(...i), [kuyruk]);

  return {
    durum,
    isle,
    bekleyen: sira.islemler.length,
    // Telefon saklı kopyayı gösteriyorsa ya da son yenileme düştüyse de söyle.
    baglantiYok: sira.bekliyor || sorgu.isError || sorgu.data?.cevrimdisi === true,
    hata: sorgu.data ? null : (sorgu.error as Error | null),
    yenile: () => void sorgu.refetch(),
  };
}
