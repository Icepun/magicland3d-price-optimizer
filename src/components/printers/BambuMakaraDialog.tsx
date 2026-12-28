"use client";
/**
 * FİLAMENT (Bambu) — kafadaki filamenti boşalt ya da AMS'ten makara yükle.
 * Hareketi yazıcı kendisi yürütür (lib/bambu-makara-isi); pencere kapansa da biter, kartta görünür.
 */
import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Check, Loader2, Repeat2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { BambuMakaraIsi, MakaraAdimi } from "@/core/printers/bambu-makara";

interface Slot { slot: number; color: string; type: string; empty?: boolean }

async function istek(id: string, method = "GET", body?: object): Promise<{ is: BambuMakaraIsi | null }> {
  const r = await fetch(`/api/printers/${id}/makara`, {
    method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error || "İşlem başlatılamadı.");
  return j as { is: BambuMakaraIsi | null };
}

const BOSALT: { adim: MakaraAdimi; ad: string }[] = [
  { adim: "isiniyor", ad: "Nozul ısınıyor" }, { adim: "kesiliyor", ad: "Filament kesiliyor" }, { adim: "cekiliyor", ad: "Geri çekiliyor" },
];
const YUKLE: { adim: MakaraAdimi; ad: string }[] = [
  ...BOSALT, { adim: "suruluyor", ad: "Yeni filament sürülüyor" }, { adim: "temizleniyor", ad: "Eski renk temizleniyor" },
];

export function BambuMakaraDialog({ printerId, printerName, kafadaki, kafadaFilament, onClose }: {
  printerId: string;
  printerName: string;
  /** Kafadaki filamentin makarası; dış makara ya da bilinmiyorsa null. */
  kafadaki: number | null;
  kafadaFilament: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const slotsQ = useQuery<{ slots: Slot[] }>({
    queryKey: ["printer-slots", printerId],
    queryFn: async () => {
      const r = await fetch(`/api/printers/${printerId}/slots`);
      if (!r.ok) throw new Error("Makaralar okunamadı");
      return r.json();
    },
    staleTime: 0,
  });
  const slots = slotsQ.data?.slots ?? [];
  const anahtar = useMemo(() => ["bambu-makara", printerId], [printerId]);
  const isQ = useQuery({
    queryKey: anahtar, queryFn: () => istek(printerId), staleTime: 0, gcTime: 0,
    refetchInterval: (q) => (q.state.data?.is?.durum === "suruyor" ? 1000 : false),
  });
  const is = isQ.data?.is ?? null;
  const [izledi, setIzledi] = useState(false);
  if (is?.durum === "suruyor" && !izledi) setIzledi(true);
  const [istenen, setIstenen] = useState<number | null | undefined>(undefined);
  const baslat = useMutation({
    mutationFn: (hedef: number | null) => { setIstenen(hedef); return istek(printerId, "POST", { hedef }); },
    onSuccess: (d) => { setIzledi(true); qc.setQueryData(anahtar, d); void qc.invalidateQueries({ queryKey: ["printers"] }); },
  });
  const bitti = !!is && is.durum !== "suruyor";
  useEffect(() => {
    if (bitti && izledi) void qc.invalidateQueries({ queryKey: ["printers"] });
  }, [bitti, izledi, qc]);

  const izleniyor = !!is && (is.durum === "suruyor" || izledi);
  const kapat = () => {
    if (bitti && izledi) void istek(printerId, "DELETE").then(() => qc.invalidateQueries({ queryKey: ["printers"] })).catch(() => {});
    onClose();
  };
  const adimlar = is?.hedef == null ? BOSALT : YUKLE;
  const sira = is ? adimlar.findIndex((a) => a.adim === is.adim) : -1;
  const [enIleri, setEnIleri] = useState(-1);
  if (sira > enIleri) setEnIleri(sira);
  const hata = is?.durum === "hata" && izledi ? is.mesaj : baslat.error?.message;

  return (
    <Dialog open onOpenChange={(o) => !o && kapat()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base"><Repeat2 className="h-4 w-4 text-primary" /> Filament — {printerName}</DialogTitle>
          <p className="text-xs text-muted-foreground">
            {izleniyor ? (is!.durum === "suruyor" ? "Pencereyi kapatabilirsin, yazıcı kendisi bitirir." : "") : "Yüklemek istediğin makaraya dokun."}
          </p>
        </DialogHeader>

        {!izleniyor ? (
          slotsQ.isLoading || isQ.isLoading ? (
            <div className="py-10 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin text-muted-foreground" /></div>
          ) : (
            <div className="space-y-2.5">
              <div className="grid grid-cols-2 gap-2">
                {slots.map((s, i) => {
                  const takili = kafadaki === s.slot;
                  return (
                    <button
                      key={s.slot} type="button" disabled={!!s.empty || takili || baslat.isPending}
                      onClick={() => baslat.mutate(s.slot)}
                      style={{ animationDelay: `${i * 45}ms` }}
                      className={cn(
                        "flex items-center gap-2.5 rounded-xl border p-2.5 text-left transition-all duration-200 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1",
                        s.empty ? "cursor-not-allowed opacity-40" : takili ? "border-primary bg-primary/10 ring-1 ring-primary/30" : "hover:border-primary/50 active:scale-[0.98]",
                      )}
                    >
                      <span className="h-9 w-9 shrink-0 rounded-full border border-black/20 shadow-inner" style={{ background: s.empty ? "transparent" : s.color }} />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm font-semibold tabular-nums">{s.slot + 1}. makara</span>
                        <span className="block truncate text-[11px] text-muted-foreground">{s.empty ? "boş" : takili ? `${s.type} · kafada` : s.type || "—"}</span>
                      </span>
                      {baslat.isPending && istenen === s.slot ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                        : !s.empty && !takili && <ArrowDownToLine className="h-4 w-4 shrink-0 text-muted-foreground" />}
                    </button>
                  );
                })}
              </div>
              {!slots.length && <p className="py-3 text-center text-sm text-muted-foreground">Takılı makara görünmüyor.</p>}
              {hata && <Uyari metin={hata} />}
            </div>
          )
        ) : (
          <div className="space-y-2">
            <ol className="space-y-1.5">
              {adimlar.map((a, i) => {
                const oldu = is!.durum === "tamam" || i < enIleri;
                const simdi = is!.durum === "suruyor" && i === enIleri;
                return (
                  <li key={a.adim} style={{ animationDelay: `${i * 60}ms` }}
                    className={cn("flex items-center gap-2.5 rounded-lg border px-3 py-2 text-sm transition-all duration-300 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-left-1",
                      simdi ? "border-primary/50 bg-primary/[0.07]" : oldu ? "border-emerald-500/30" : "opacity-55")}>
                    {oldu ? <Check className="h-4 w-4 shrink-0 text-emerald-500 motion-safe:animate-in motion-safe:zoom-in-50" />
                      : simdi ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" />
                      : <span className="h-4 w-4 shrink-0 rounded-full border border-border" />}
                    <span className={cn(simdi && "font-medium")}>{a.ad}</span>
                    {simdi && a.adim === "isiniyor" && is!.sicaklik != null && (
                      <span className="ml-auto text-xs tabular-nums text-amber-500">{is!.sicaklik}°{is!.hedefIsi ? ` / ${is!.hedefIsi}°` : ""}</span>
                    )}
                  </li>
                );
              })}
            </ol>
            {is!.durum === "tamam" && (
              <div className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-sm motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95">
                <Check className="h-4 w-4 shrink-0 text-emerald-500" />
                {is!.hedef == null ? "Filament boşaltıldı." : `${is!.hedef + 1}. makara yüklendi.`}
              </div>
            )}
            {hata && <Uyari metin={hata} />}
          </div>
        )}

        <DialogFooter className="gap-2">
          {!izleniyor && (
            <Button variant="outline" size="sm" className="mr-auto" disabled={!kafadaFilament || baslat.isPending} onClick={() => baslat.mutate(null)}>
              {baslat.isPending && istenen === null ? <Loader2 className="mr-1 h-3.5 w-3.5 animate-spin" /> : <ArrowUpFromLine className="mr-1 h-3.5 w-3.5" />}
              {kafadaFilament ? "Kafayı boşalt" : "Kafa boş"}
            </Button>
          )}
          <Button size="sm" variant={bitti && izledi ? "default" : "outline"} onClick={kapat}>
            {is?.durum === "suruyor" ? "Arka planda devam etsin" : "Kapat"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Uyari({ metin }: { metin: string }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/45 bg-destructive/10 p-2.5 text-sm text-destructive motion-safe:animate-in motion-safe:fade-in">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {metin}
    </div>
  );
}
