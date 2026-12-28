"use client";
/**
 * FİLAMENT (Snapmaker U1) — boşalt ya da renk değiştir; yazıcı başında beklemeden, bilgisayardan.
 *
 * Kafaları seç → canlı ilerleme. İş sunucuda arka planda yürür (lib/filament-bosaltma-isi); pencere yalnız
 * izler, kapatılıp yeniden açılınca kaldığı yerden gösterir. Baskı sürerken seçilen kafalar baskı
 * bitince boşaltılır (lib/bitince-bosalt).
 */
import { useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import {
  AlertTriangle, ArrowDownToLine, ArrowUpFromLine, Check, Clock, Hand, Loader2, Palette, Repeat2, Thermometer,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  kafaYuzdesi, type BitincePlani, type BosaltmaGorunumu, type FilamentIsTuru, type KafaAsamasi,
} from "@/core/printers/bosaltma-durumu";

const FilamentRenkDialog = dynamic(() => import("./FilamentRenkDialog").then((m) => m.FilamentRenkDialog), { ssr: false });

interface Slot { slot: number; color: string; type: string; empty?: boolean }
interface Yanit { is: BosaltmaGorunumu | null; bitince: BitincePlani | null }

async function istek(printerId: string, method = "GET", body?: object): Promise<Yanit> {
  const r = await fetch(`/api/printers/${printerId}/filament`, {
    method, ...(body ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error || "İşlem başlatılamadı.");
  return j as Yanit;
}

const TURLER: { tur: FilamentIsTuru; ad: string; aciklama: string; ikon: typeof Repeat2 }[] = [
  { tur: "degistir", ad: "Renk değiştir", aciklama: "Boşaltır, yeni makarayı takınca kendisi yükler.", ikon: Repeat2 },
  { tur: "bosalt", ad: "Yalnız boşalt", aciklama: "Filamenti geri çeker, makarayı çıkarabilirsin.", ikon: ArrowUpFromLine },
];

export function FilamentBosaltDialog({ printerId, printerName, basiyor, onClose }: {
  printerId: string;
  printerName: string;
  /** Baskı sürüyor: seçim baskı bitince uygulanır. */
  basiyor: boolean;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const slotsQ = useQuery<{ slots: Slot[] }>({
    queryKey: ["printer-slots", printerId],
    queryFn: async () => {
      const r = await fetch(`/api/printers/${printerId}/slots`);
      if (!r.ok) throw new Error("Kafalar okunamadı");
      return r.json();
    },
    staleTime: 0,
  });
  const slots = useMemo(() => slotsQ.data?.slots ?? [], [slotsQ.data]);
  const isAnahtari = useMemo(() => ["filament-bosaltma", printerId], [printerId]);
  const isQ = useQuery({
    queryKey: isAnahtari,
    queryFn: () => istek(printerId),
    staleTime: 0,
    gcTime: 0,
    refetchInterval: (q) => (["suruyor", "bekliyor"].includes(q.state.data?.is?.durum ?? "") ? 1000 : false),
  });
  const is = isQ.data?.is ?? null;
  const plan = isQ.data?.bitince ?? null;
  const [secimYerel, setSecili] = useState<number[] | null>(null);
  const [turYerel, setTur] = useState<FilamentIsTuru | null>(null);
  const [hizli, setHizli] = useState(false);
  const [renkKafasi, setRenkKafasi] = useState<number | null>(null);
  const secili = secimYerel ?? plan?.kafalar ?? [];
  const tur = turYerel ?? plan?.tur ?? "degistir";
  const suruyor = is?.durum === "suruyor" || is?.durum === "bekliyor";
  // Biten işin sonucu yalnız bu pencere onu izlediyse gösterilir; yeniden açılınca seçim gelir.
  const [izledi, setIzledi] = useState(false);
  if (suruyor && !izledi) setIzledi(true);

  const yenile = () => void qc.invalidateQueries({ queryKey: ["printers"] });
  const baslat = useMutation({
    mutationFn: () => istek(printerId, "POST", { kafalar: secili, tur, zaman: basiyor ? "bitince" : "simdi", hizli: hizliOlur && hizli }),
    onSuccess: (d) => {
      yenile();
      if (basiyor) return onClose();
      setIzledi(true);
      qc.setQueryData(isAnahtari, d);
    },
  });
  const durdur = useMutation({
    mutationFn: () => istek(printerId, "DELETE"),
    onSuccess: (d) => { if (d.is) qc.setQueryData(isAnahtari, d); },
  });

  // Makara çıkmadıysa: sonucu kapat, yalnız çıkmayan kafa yazıcının kendi (yavaş) yöntemiyle yeniden çekilsin.
  const [yeniden, setYeniden] = useState(false);
  const yenidenCek = useMutation({
    mutationFn: () => istek(printerId, "DELETE"),
    onSuccess: () => {
      qc.setQueryData(isAnahtari, { is: null, bitince: null });
      setIzledi(false);
      setTur("bosalt");
      setHizli(false);
      setSecili([]);
      setYeniden(true);
      yenile();
    },
  });

  const bitti = !!is && !suruyor;
  useEffect(() => {
    if (!bitti || !izledi) return;
    void qc.invalidateQueries({ queryKey: ["printer-slots", printerId] });
    void qc.invalidateQueries({ queryKey: ["printers"] });
  }, [bitti, izledi, printerId, qc]);

  const adim: "sec" | "calisiyor" | "tamam" | "hata" =
    !is || (bitti && !izledi) ? "sec" : suruyor ? "calisiyor" : is.durum === "hata" ? "hata" : "tamam";
  const dolu = slots.filter((s) => !s.empty);
  // Art arda hızlı dokunuşta da son seçimden devam et (çizimdeki eski listeden değil).
  const degistir = (k: number) =>
    setSecili((o) => {
      const l = o ?? plan?.kafalar ?? [];
      return l.includes(k) ? l.filter((x) => x !== k) : [...l, k].sort((a, b) => a - b);
    });
  const kapat = () => {
    if (adim === "tamam" || adim === "hata") void istek(printerId, "DELETE").then(yenile).catch(() => {});
    onClose();
  };
  const slotu = (k: number) => slots.find((s) => s.slot === k);
  const hizliOlur = !basiyor && !yeniden && secili.length > 0 && secili.some((k) => slotu(k)?.type === "PLA");
  const planKaldir = basiyor && !!plan && !secili.length;
  const bekleyen = is?.kafalar.filter((k) => k.durum.asama === "bekliyor").length ?? 0;
  const biten = is?.kafalar.filter((k) => (is.tur === "degistir" ? k.durum.asama === "yuklendi" : k.durum.asama === "bitti")).length ?? 0;
  const hata = adim === "hata" ? is?.mesaj : baslat.error?.message;
  const altBaslik = adim === "sec"
    ? basiyor ? "Baskı bitince yapılacak. Rengi değişecek kafaları seç." : yeniden ? "Çıkmayan kafayı seç." : "Kafaları seç."
    : adim !== "calisiyor" ? ""
    : is?.durum === "bekliyor" ? "Makaraları değiştir, takınca kendiliğinden yüklenir."
    : "Pencereyi kapatabilirsin, işlem sürer.";

  return (
    <Dialog open onOpenChange={(o) => !o && kapat()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <Repeat2 className="h-4 w-4 text-primary" /> Filament — {printerName}
          </DialogTitle>
          <p className="text-xs text-muted-foreground">{altBaslik}</p>
        </DialogHeader>

        {adim === "sec" && (
          slotsQ.isLoading || isQ.isLoading ? (
            <div className="py-10 text-center"><Loader2 className="h-5 w-5 mx-auto animate-spin text-muted-foreground" /></div>
          ) : slots.length === 0 ? (
            <p className="py-6 text-center text-sm text-muted-foreground">Kafalar okunamadı. Yazıcı açık mı?</p>
          ) : (
            <div className="space-y-3">
              <div role="radiogroup" className="grid grid-cols-2 gap-1 rounded-xl bg-muted/60 p-1">
                {TURLER.map((t) => (
                  <button
                    key={t.tur} type="button" role="radio" aria-checked={tur === t.tur}
                    onClick={() => setTur(t.tur)}
                    className={cn(
                      "flex items-center justify-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium transition-all duration-200 active:scale-[0.98]",
                      tur === t.tur ? "bg-background text-foreground shadow-sm ring-1 ring-primary/30" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    <t.ikon className="h-3.5 w-3.5" /> {t.ad}
                  </button>
                ))}
              </div>
              <p key={tur} className="text-[11px] text-muted-foreground motion-safe:animate-in motion-safe:fade-in duration-300">
                {TURLER.find((t) => t.tur === tur)!.aciklama}
              </p>
              <div className="grid grid-cols-2 gap-2">
                {slots.map((s, i) => {
                  const sec = secili.includes(s.slot);
                  return (
                    <button
                      key={s.slot}
                      disabled={!!s.empty}
                      aria-pressed={sec}
                      onClick={() => degistir(s.slot)}
                      style={{ animationDelay: `${i * 45}ms` }}
                      className={cn(
                        "relative flex items-center gap-2.5 rounded-xl border p-2.5 text-left transition-all duration-200",
                        "motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 active:scale-[0.98]",
                        s.empty ? "opacity-40 cursor-not-allowed" : "hover:border-primary/50",
                        sec && "border-primary bg-primary/10 ring-1 ring-primary/30",
                      )}
                    >
                      <span className="h-9 w-9 rounded-full border border-black/20 shadow-inner shrink-0" style={{ background: s.empty ? "transparent" : s.color }} />
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold tabular-nums">{s.slot + 1}. kafa</span>
                        <span className="block text-[11px] text-muted-foreground truncate">{s.empty ? "boş" : s.type || "—"}</span>
                      </span>
                      <span className={cn(
                        "absolute right-2 top-2 flex h-5 w-5 items-center justify-center rounded-full border transition-all duration-200",
                        sec ? "bg-primary border-primary scale-100" : "border-border scale-90",
                      )}>
                        {sec && <Check className="h-3 w-3 text-primary-foreground" />}
                      </span>
                    </button>
                  );
                })}
              </div>
              <div className="flex items-center justify-between gap-3">
                {dolu.length > 1 ? (
                  <button
                    onClick={() => setSecili(secili.length === dolu.length ? [] : dolu.map((s) => s.slot))}
                    className="text-xs text-muted-foreground hover:text-foreground transition-colors"
                  >
                    {secili.length === dolu.length ? "Seçimi temizle" : "Hepsini seç"}
                  </button>
                ) : <span />}
                {hizliOlur && (
                  <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground hover:text-foreground motion-safe:animate-in motion-safe:fade-in duration-300">
                    <input type="checkbox" checked={hizli} onChange={(e) => setHizli(e.target.checked)} />
                    PLA’yı hızlı çek (deneysel)
                  </label>
                )}
              </div>
            </div>
          )
        )}

        {adim === "sec" && hata && <Uyari metin={hata} />}

        {adim !== "sec" && is && (
          <div className="space-y-2">
            {adim === "calisiyor" && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
                  <span>
                    {is.durduruluyor ? "Bu kafa bitince duracak" : is.durum === "bekliyor" ? "Makara bekleniyor" : is.tur === "degistir" ? "Renk değişiyor" : "Boşaltılıyor"}
                    {" · "}{biten} / {is.kafalar.length} kafa
                  </span>
                  <span className="font-semibold text-foreground">%{is.yuzde}</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-muted">
                  <div className="h-full rounded-full bg-primary transition-[width] duration-1000 ease-linear" style={{ width: `${is.yuzde}%` }} />
                </div>
              </div>
            )}
            {is.kafalar.map(({ kafa: k, durum: d, renk }, i) => {
              const seninSiran = d.asama === "cikar" || d.asama === "tak";
              const renkSecilir = is.tur === "degistir" && ["cikar", "tak", "aliniyor", "hazir", "yukleniyor"].includes(d.asama);
              return (
                <div
                  key={k}
                  style={{ animationDelay: `${i * 60}ms`, ...(seninSiran ? { borderColor: "var(--status-paused-line)", backgroundColor: "var(--status-paused-soft)" } : {}) }}
                  className="rounded-xl border p-2.5 space-y-2 transition-colors duration-300 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="h-7 w-7 rounded-full border border-black/20 shrink-0 transition-colors duration-500" style={{ background: renk ?? slotu(k)?.color ?? "#9ca3af" }} />
                    <span className="text-sm font-semibold tabular-nums">{k + 1}. kafa</span>
                    <span className="ml-auto flex items-center gap-2 text-xs">
                      <AsamaMetni d={d} durduruluyor={is.durduruluyor} />
                      {renkSecilir && (
                        <button type="button" onClick={() => setRenkKafasi(k)}
                          className="inline-flex items-center gap-1 rounded-md border bg-background px-1.5 py-1 text-[11px] font-medium transition-all hover:border-primary/50 active:scale-95">
                          <Palette className="h-3 w-3" /> {renk ? "Değiştir" : "Yeni renk"}
                        </button>
                      )}
                    </span>
                  </div>
                  <AsamaCubugu d={d} />
                </div>
              );
            })}

            {adim === "tamam" && (
              <div className="flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 p-2.5 text-sm motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-95">
                <Check className="h-4 w-4 text-emerald-500 shrink-0" />
                {is.tur === "degistir"
                  ? biten === is.kafalar.length ? "Yeni filamentler yüklendi. Baskı beklemeden başlar." : "Bitti. Yüklenmeyen kafalar baskı başında yüklenir."
                  : biten ? "Filament boşaltıldı. Makarayı çıkarabilirsin." : "Boşaltma durduruldu."}
              </div>
            )}
            {adim === "hata" && hata && <Uyari metin={hata} />}
          </div>
        )}

        <DialogFooter className="gap-2">
          {adim === "sec" ? (
            <>
              <Button variant="outline" size="sm" onClick={onClose}>Vazgeç</Button>
              <Button size="sm" variant={planKaldir ? "destructive" : "default"} disabled={(!secili.length && !planKaldir) || baslat.isPending} onClick={() => baslat.mutate()}>
                {baslat.isPending ? <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />
                  : basiyor ? <Clock className="h-3.5 w-3.5 mr-1" /> : <Repeat2 className="h-3.5 w-3.5 mr-1" />}
                {planKaldir ? "Planı kaldır"
                  : `${basiyor ? "Baskı bitince yap" : "Başlat"}${secili.length ? ` (${secili.length} kafa)` : ""}`}
              </Button>
            </>
          ) : (
            <>
              {is?.durum === "bekliyor" && !is.durduruluyor ? (
                <Button size="sm" variant="ghost" className="mr-auto" disabled={durdur.isPending} onClick={() => durdur.mutate()}>Beklemeyi bitir</Button>
              ) : adim === "calisiyor" && bekleyen > 0 && !is?.durduruluyor && (
                <Button size="sm" variant="ghost" className="mr-auto" disabled={durdur.isPending} onClick={() => durdur.mutate()}>Kalanları iptal et</Button>
              )}
              {adim === "tamam" && is?.tur === "bosalt" && biten > 0 && !basiyor && (
                <Button size="sm" variant="ghost" className="mr-auto" disabled={yenidenCek.isPending} onClick={() => yenidenCek.mutate()}>
                  {yenidenCek.isPending && <Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" />}Çıkmayan var
                </Button>
              )}
              <Button size="sm" variant={adim === "calisiyor" ? "outline" : "default"} onClick={kapat}>
                {adim === "calisiyor" ? "Arka planda devam etsin" : "Kapat"}
              </Button>
            </>
          )}
        </DialogFooter>

        {renkKafasi != null && (
          <FilamentRenkDialog
            printerId={printerId}
            isBambu={false}
            slot={renkKafasi}
            mevcut={{
              color: is?.kafalar.find((k) => k.kafa === renkKafasi)?.renk ?? slotu(renkKafasi)?.color ?? "#9CA3AF",
              type: is?.kafalar.find((k) => k.kafa === renkKafasi)?.tip ?? slotu(renkKafasi)?.type ?? "PLA",
            }}
            onKaydet={async (renk, tip) => {
              qc.setQueryData(isAnahtari, await istek(printerId, "PATCH", { kafa: renkKafasi, renk, tip }));
            }}
            onClose={() => setRenkKafasi(null)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function Uyari({ metin }: { metin: string }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-destructive/45 bg-destructive/10 p-2.5 text-sm text-destructive motion-safe:animate-in motion-safe:fade-in">
      <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" /> {metin}
    </div>
  );
}

function AsamaMetni({ d, durduruluyor }: { d: KafaAsamasi; durduruluyor: boolean }) {
  const donen = (metin: string) => <span className="flex items-center gap-1 text-primary"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {metin}</span>;
  const isi = (s: number | null, h: number | null) => (
    <span className="flex items-center gap-1 text-amber-500 tabular-nums">
      <Thermometer className="h-3.5 w-3.5" /> {s != null ? `${s}°` : "Isınıyor"}{h ? ` / ${h}°` : ""}
    </span>
  );
  const senin = (metin: string) => (
    <span className="flex items-center gap-1 font-medium" style={{ color: "var(--status-paused)" }}>
      <Hand className="h-3.5 w-3.5 motion-safe:animate-bounce" /> {metin}
    </span>
  );
  const oldu = (metin: string) => (
    <span className="flex items-center gap-1 text-emerald-500 motion-safe:animate-in motion-safe:zoom-in-75"><Check className="h-3.5 w-3.5" /> {metin}</span>
  );
  switch (d.asama) {
    case "bekliyor": return <span className="text-muted-foreground">{durduruluyor ? "Boşaltılmayacak" : "Sırada"}</span>;
    case "isiniyor": return isi(d.sicaklik, d.hedef);
    case "cekiliyor": return donen(d.yeniden ? "Takıldı, yeniden çekiliyor" : "Geri çekiliyor");
    case "bitti": return oldu("Boşaldı");
    case "cikar": return senin("Makarayı çıkar");
    case "tak": return senin(d.tekrar ? "Çıkarıp yeniden tak" : "Yeni makarayı tak");
    case "aliniyor": return donen("İçeri alınıyor");
    case "hazir": return <span className="text-muted-foreground">Yükleme sırasında</span>;
    case "yukleniyor":
      return d.adim === "isiniyor" ? isi(d.sicaklik, d.hedef)
        : donen(d.adim === "besleniyor" ? "Kafaya sürülüyor" : d.adim === "itiliyor" ? "Yükleniyor" : "Eski renk temizleniyor");
    case "yuklendi": return oldu("Yüklendi");
    case "yuklenemedi": return <span className="flex items-center gap-1 text-destructive"><AlertTriangle className="h-3.5 w-3.5" /> Yüklenemedi</span>;
    case "atlandi": return <span className="text-muted-foreground">Yapılmadı</span>;
  }
}

function AsamaCubugu({ d }: { d: KafaAsamasi }) {
  // Pencere saniyede bir yeniden çizilir; yüzde ölçülen süreden akar.
  const [simdi, setSimdi] = useState(() => Date.now());
  const akiyor = d.asama === "cekiliyor" || d.asama === "yukleniyor";
  useEffect(() => {
    if (!akiyor) return;
    const t = setInterval(() => setSimdi(Date.now()), 1000);
    return () => clearInterval(t);
  }, [akiyor]);
  if (d.asama === "cikar" || d.asama === "tak" || d.asama === "atlandi" || d.asama === "yuklenemedi") return null;
  const yukleme = d.asama === "yukleniyor" || d.asama === "yuklendi";
  const bitti = d.asama === "bitti" || d.asama === "yuklendi";
  const belirsiz = d.asama === "aliniyor" || (d.asama === "isiniyor" && d.sicaklik == null);
  const isiniyor = d.asama === "isiniyor" || (d.asama === "yukleniyor" && d.adim === "isiniyor");
  return (
    <div className="flex items-center gap-2">
      {yukleme ? <ArrowDownToLine className="h-3 w-3 shrink-0 text-muted-foreground" /> : null}
      <div className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
        {belirsiz ? (
          <div className="absolute inset-y-0 w-1/3 rounded-full bg-primary/70 motion-safe:[animation:indeterminate-bar_1.5s_ease-in-out_infinite]" />
        ) : (
          <div
            className={cn("absolute inset-y-0 left-0 rounded-full transition-[width,background-color] duration-1000 ease-linear", bitti ? "bg-emerald-500" : isiniyor ? "bg-amber-500" : "bg-primary")}
            style={{ width: `${Math.max(d.asama === "bekliyor" || d.asama === "hazir" ? 0 : 3, kafaYuzdesi(d, simdi))}%` }}
          />
        )}
      </div>
    </div>
  );
}
