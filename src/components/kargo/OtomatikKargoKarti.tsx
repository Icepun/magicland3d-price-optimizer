"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Sparkles } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { fetchJson } from "@/lib/fetch-json";
import { cn } from "@/lib/utils";

const ANAHTAR = ["kargo-otomatik"] as const;

/** Yeni Shopify siparişine HepsiJet kargosunu kendiliğinden aç (Entegrasyonlar → HepsiJet). */
export function OtomatikKargoKarti() {
  const qc = useQueryClient();
  const { data, isLoading } = useQuery<{ acik: boolean }>({
    queryKey: ANAHTAR,
    queryFn: () => fetchJson("/api/kargo/otomatik"),
  });
  const ayarla = useMutation({
    mutationFn: (acik: boolean) =>
      fetchJson<{ acik: boolean }>("/api/kargo/otomatik", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ acik }),
      }),
    onMutate: async (acik) => {
      await qc.cancelQueries({ queryKey: ANAHTAR });
      const onceki = qc.getQueryData<{ acik: boolean }>(ANAHTAR);
      qc.setQueryData(ANAHTAR, { acik });
      return { onceki };
    },
    onError: (e: Error, _acik, baglam) => {
      if (baglam?.onceki) qc.setQueryData(ANAHTAR, baglam.onceki);
      toast.error(e.message);
    },
    onSuccess: (d) => toast.success(d.acik ? "Otomatik kargo açıldı" : "Otomatik kargo kapatıldı"),
  });
  const acik = data?.acik ?? false;

  return (
    <Card className="animate-in fade-in slide-in-from-bottom-2 duration-300 motion-reduce:animate-none">
      <CardContent className="flex items-center gap-3 py-4">
        <span
          className={cn(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg transition-colors duration-300",
            acik ? "bg-gradient-to-br from-[#9B5CFF]/25 to-[#4F8CFF]/25 text-foreground" : "bg-muted/60 text-muted-foreground"
          )}
        >
          <Sparkles className={cn("h-4 w-4 transition-transform duration-500", acik && "rotate-12 scale-110")} />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium">Yeni siparişe otomatik kargo</p>
          <p className="text-[11px] text-muted-foreground">
            Shopify siparişi gelince kargo kendiliğinden açılır. Adres net değilse Siparişler&apos;de sana sorulur.
          </p>
        </div>
        {isLoading ? (
          <div className="h-5 w-9 animate-pulse rounded-full bg-muted/60" />
        ) : (
          <Switch checked={acik} disabled={ayarla.isPending} onCheckedChange={(v) => ayarla.mutate(v)} aria-label="Yeni siparişe otomatik kargo" />
        )}
      </CardContent>
    </Card>
  );
}
