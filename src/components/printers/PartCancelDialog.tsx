"use client";
/**
 * BOZULAN PARÇAYI ATLA — tabladaki seçilen parçaları tek onayla iptal eder, diğerleri devam eder.
 *
 * ⚠️ GERİ ALINAMAZ SAYILIR. Geri alma yalnız BUNDAN SONRAKİ katmanları kurtarır; iptal
 * boyunca atlanan katmanlar geri gelmez. Bu yüzden tasarımın tamamı YANLIŞ PARÇA SEÇİMİNİ
 * önlemeye ayarlı:
 *
 *  • SEÇİM İSİMDEN DEĞİL YERDEN. Kopyaların adları birbirinin aynı olabiliyor
 *    (UNDERBODY.STL_ID_0/1/2_COPY_0). Ham ad ekranda HİÇ görünmez; parçalar tabladaki
 *    yerlerine göre numaralanır ve tepeden görünüşte tıklanır.
 *  • TIKLAMA = SEÇİM, İPTAL DEĞİL. İptal ayrı bir onaydan geçer; onayda seçilen parça
 *    vurgulu mini haritayla birlikte görünür, varsayılan odak "Vazgeç"tedir.
 *  • SON PARÇA KORUNUR. Klipper tüm nesneler dışlanınca baskıyı durdurmuyor — dosya sonuna
 *    kadar ısıtıcılar açık boşa çalışıyor. Tek parça kaldıysa iptal sunulmaz.
 *  • 3B (24 Eyl 2026): tepeden görünüşte yalnız kaba kutular vardı; üst üste binen kutularda
 *    hangi numaranın hangi parça olduğu anlaşılmıyordu. Dosya parçaları etiketlediyse harita
 *    3B'ye geçer (gerçek biçimler, üstüne gelince parlayan parça). Tepeden görünüş hazır olana
 *    dek ve 3B açılamazsa yedek olarak kalır.
 *  • BAMBU (6 Ara 2026): yazıcı basmıyorken (duraklatılmış, baskı başı hazırlığı) istenen iptal
 *    "sırada" diye bekler, yazıcı basmaya geçince gider; yazıcı iptal edilen parçayı basmaya devam ederse parça "atlanamadı" (kırmızı) olur —
 *    uygulama hiçbir zaman olmamış bir iptali "iptal edildi" diye göstermez.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import dynamic from "next/dynamic";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Loader2, AlertTriangle, Clock } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  cizimSirasi, parcalariSirala, poligonSvg, type Cerceve, type MappedPart, type PartPolygon,
} from "@/app/printers/part-map";
import type { ParsedGcode, VizPack } from "@/lib/gcode-viz/viz-pack";
import { partLayers, partStates, selectionImpact, type PartResult } from "@/app/printers/live-parts";

// three.js yalnız pencere 3B gösterecekse yüklenir.
const ParcaSecici3B = dynamic(() => import("./ParcaSecici3B").then((m) => m.ParcaSecici3B), { ssr: false });

export interface PartCancelDialogProps {
  printerId: string;
  /** Tabla çerçevesi (mm) — nozul noktasıyla AYNI kaynaktan gelir. */
  frame: Cerceve;
  /** Yazıcının o an bastığı parçanın HAM adı. */
  currentName: string | null;
  /** Zaten iptal edilmiş parçaların HAM adları. */
  excluded: string[];
  /** İptal istendi, yazıcıdan henüz onay gelmedi. */
  pending?: string[];
  unconfirmed?: string[];
  /** Yazıcının atlamadığı — iptal istendiği hâlde basılmaya devam eden parçalar. */
  failed?: string[];
  onClose: () => void;
  /** Parça listesini yazıcıdan çeker (poligonlar dahil). */
  fetchParts: () => Promise<{ parts: PartPolygon[]; jobKey?: string }>;
  panelJobKey?: string;
  pack?: VizPack | null;
  onExclude: (names: string[], jobKey: string) => Promise<PartResult[]>;
  onUndo: (name: string, jobKey?: string) => Promise<void>;
  /** İptal geri alınabilir mi? Bambu'da atlanan parça bir daha basılmaz → düğme gösterilmez. */
  geriAlinabilir?: boolean;
  /** Basılan dosyanın 3B kaydı (kütüphanede varsa). Dosya parçaları etiketlediyse harita 3B olur. */
  model3d?: { fileId: string; cacheKey: string } | null;
  /** Basılan katman (paket indeksi) — 3B'de basılan kısım katı, kalanı taslak görünür. */
  katmanIdx?: number | null;
  toolColors?: (string | null)[];
  reduceMotion?: boolean;
}

const BOS: string[] = [];

/** ["1.", "3.", "6."] → "1., 3. ve 6." */
function veIleBagla(l: string[]): string {
  return l.length > 1 ? `${l.slice(0, -1).join(", ")} ve ${l[l.length - 1]}` : (l[0] ?? "");
}

/** Tepeden görünüşte parça renkleri (durum → dolgu/çizgi). */
const POLIGON_RENGI: Record<"iptal" | "bekliyor" | "atlanmadi" | "secili" | "acik", { dolgu: string; cizgi: string }> = {
  iptal: { dolgu: "oklch(0.5 0 0 / 12%)", cizgi: "oklch(0.5 0 0 / 30%)" },
  bekliyor: { dolgu: "oklch(0.82 0.15 85 / 16%)", cizgi: "oklch(0.82 0.15 85)" },
  atlanmadi: { dolgu: "oklch(0.65 0.2 25 / 30%)", cizgi: "oklch(0.65 0.2 25)" },
  secili: { dolgu: "oklch(0.65 0.2 25 / 42%)", cizgi: "oklch(0.65 0.2 25)" },
  acik: { dolgu: "oklch(0.72 0.14 220 / 26%)", cizgi: "oklch(0.72 0.14 220 / 70%)" },
};

export function PartCancelDialog({
  printerId, frame, currentName, panelJobKey, pack, excluded, pending = BOS, failed: red = BOS,
  unconfirmed: belirsiz = BOS, onClose, fetchParts, onExclude, onUndo,
  geriAlinabilir = true, model3d, katmanIdx, toolColors, reduceMotion = false,
}: PartCancelDialogProps) {
  const [parts, setParts] = useState<MappedPart[] | null>(null);
  const [jobKey, setJobKey] = useState<string>();
  const [hata, setHata] = useState<string | null>(null);
  const [secili, setSecili] = useState<string[]>([]);
  const [onayda, setOnayda] = useState(false);
  const [calisiyor, setCalisiyor] = useState(false);
  const [yerel, setYerel] = useState<PartResult[]>([]);
  const [geriAlindi, setGeriAlindi] = useState<string | null>(null);
  // 3B: parça etiketli geometri gelince tepeden görünüşün yerine geçer.
  const [geom, setGeom] = useState<ParsedGcode | null>(null);
  const [ucHazir, setUcHazir] = useState(false);
  const [ucHata, setUcHata] = useState(false);
  const [uzerinde, setUzerinde] = useState<string | null>(null);
  const [listeUst, setListeUst] = useState<string | null>(null);
  const modelDosya = model3d?.fileId ?? null;
  const modelAnahtar = model3d?.cacheKey ?? null;

  useEffect(() => {
    if (!modelDosya || !modelAnahtar) return;
    let alive = true;
    import("@/lib/gcode-viz/viz-pipeline")
      .then((m) => m.loadGeometry(modelAnahtar, modelDosya))
      .then((g) => { if (alive && g.objects && g.objectKeys?.length) setGeom(g); })
      .catch(() => { /* 3B olmadan tepeden görünüşle devam */ });
    return () => { alive = false; };
  }, [modelDosya, modelAnahtar]);

  const ilerleme = useMemo(() => {
    if (!geom || katmanIdx == null || geom.layerRanges.length === 0) return null;
    return geom.layerRanges[Math.min(geom.layerRanges.length - 1, Math.max(0, katmanIdx))].end;
  }, [geom, katmanIdx]);

  useEffect(() => {
    let alive = true;
    fetchParts()
      .then((ham) => {
        if (!alive) return;
        if (ham.parts.length && (!ham.jobKey || (panelJobKey && panelJobKey !== ham.jobKey))) {
          throw new Error("Baskı değişti. Parça listesini yeniden aç.");
        }
        setJobKey(ham.jobKey);
        setParts(parcalariSirala(ham.parts));
      })
      // Sunucu parçanın neden olmadığını söyleyebiliyor (etiketsiz dosya vb.) — onu göster.
      .catch((e: unknown) => {
        if (alive) setHata(e instanceof Error && e.message ? e.message : "Parça listesi alınamadı.");
      });
    return () => { alive = false; };
  }, [fetchParts, printerId, panelJobKey]);

  const { accepted, waiting: bekleyenler, refused: failed, unknown: unconfirmed } = useMemo(
    () => partStates(yerel, excluded, pending, red, belirsiz),
    [yerel, excluded, pending, red, belirsiz],
  );
  const iptaller = useMemo(() => [...accepted, ...bekleyenler], [accepted, bekleyenler]);
  const kapaliAdlar = useMemo(() => new Set([
    ...iptaller, ...unconfirmed, ...(geriAlinabilir ? BOS : failed),
  ]), [iptaller, unconfirmed, geriAlinabilir, failed]);
  const kalan = (parts ?? []).filter(p => !kapaliAdlar.has(p.name)).length;
  const sonParca = kalan <= 1;
  // Başka bir ekrandan iptal gelirse onayda gösterilen grubu sessizce değiştirme.
  const cakisma = secili.some(ad => kapaliAdlar.has(ad));
  const uygun = !!jobKey && !calisiyor && !cakisma && secili.length > 0 && secili.length < kalan;

  const uygula = useCallback(async () => {
    if (!uygun || !jobKey) return;
    setCalisiyor(true);
    setHata(null);
    try {
      const results = await onExclude(secili, jobKey);
      const yeni = secili.map(name => results.find(r => r?.name === name) ?? { name, durum: "belirsiz" as const });
      setYerel(eski => [...eski.filter(r => !secili.includes(r.name)), ...yeni]);
      setSecili([]);
      setGeriAlindi(null);
    } catch (e) {
      setHata(e instanceof Error ? e.message : "İptal doğrulanamadı. Yazıcıyı kontrol et.");
    } finally {
      setOnayda(false);
      setCalisiyor(false);
    }
  }, [secili, uygun, onExclude, jobKey]);

  const geriAl = useCallback(async (ad: string) => {
    if (!jobKey || calisiyor) return;
    setCalisiyor(true);
    setHata(null);
    try {
      await onUndo(ad, jobKey);
      setYerel(eski => eski.filter(r => r.name !== ad));
      setGeriAlindi(ad);
    } catch {
      setHata("Geri alma doğrulanamadı. Yazıcıyı kontrol et.");
    } finally {
      setCalisiyor(false);
    }
  }, [jobKey, calisiyor, onUndo]);

  const iptalEdilmis = (p: MappedPart) => kapaliAdlar.has(p.name);
  const parcaDurumu = (p: MappedPart): "atlanmadi" | "bekliyor" | "iptal" | null =>
    failed.includes(p.name) || unconfirmed.includes(p.name) ? "atlanmadi" : bekleyenler.includes(p.name) ? "bekliyor" : iptalEdilmis(p) ? "iptal" : null;
  const parcaSec = useCallback((ad: string) => {
    if (calisiyor || kapaliAdlar.has(ad)) return;
    setSecili(eski => eski.includes(ad) ? eski.filter(a => a !== ad) : [...eski, ad]);
    setOnayda(false);
    setHata(null);
  }, [calisiyor, kapaliAdlar]);
  const numaralar = (adlar: string[]) =>
    veIleBagla((parts ?? []).filter((p) => adlar.includes(p.name)).map((p) => `${p.no}.`));
  const atlanmayanNo = numaralar(failed);
  const belirsizNo = numaralar(unconfirmed);
  const bekleyenNo = numaralar(bekleyenler);
  const secimNo = numaralar(secili);
  const teyitli = yerel.filter(r => accepted.includes(r.name)).map(r => r.name);
  const katmanlar = useMemo(() => partLayers(pack, parts?.map(p => p.name) ?? []), [pack, parts]);
  const etki = selectionImpact(katmanlar, [...secili, ...iptaller], katmanIdx ?? null);
  const uyari = geriAlinabilir
    ? "Kafa değişimleri ve boş hareketler sürebilir. Kafa, kalan parçaların yüzeyinden geçebilir."
    : "Atlama gecikebilir ve AMS geçişleri sürebilir. Bu işlem geri alınamaz.";
  const uc = !!geom && !ucHata && (parts?.length ?? 0) > 0;
  const ucGorunur = uc && ucHazir;

  return (
    <Dialog open onOpenChange={(o) => !o && !calisiyor && onClose()}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-base">Hangi parçalar atlansın?</DialogTitle>
        </DialogHeader>

        {parts === null && !hata && (
          <div className="py-10 text-center">
            <Loader2 className="h-5 w-5 mx-auto animate-spin text-muted-foreground" />
            <p className="text-xs text-muted-foreground mt-2">Parçalar okunuyor…</p>
          </div>
        )}

        {parts !== null && parts.length === 0 && (
          <div className="py-8 text-center space-y-1.5">
            <p className="text-sm">Bu baskıda parçalar ayrı ayrı işaretlenmemiş.</p>
            <p className="text-xs text-muted-foreground">
              Dilimleyicide &quot;Exclude objects&quot; seçeneğini açıp yeniden dilimle.
            </p>
          </div>
        )}

        {parts !== null && parts.length > 0 && (
          <div className="space-y-3">
            {/* TABLANIN TEPEDEN GÖRÜNÜŞÜ — büyük tıklama hedefleri, konumdan seçim. */}
            <div className="relative h-[380px] rounded-lg border bg-muted/20 overflow-hidden">
              <div className={cn("absolute inset-0", !reduceMotion && "transition-opacity duration-500", ucGorunur ? "pointer-events-none opacity-0" : "opacity-100")}>
              <svg viewBox="0 0 100 100" className="block w-full h-[380px]" preserveAspectRatio="xMidYMid meet">
                {/* Büyük parça ALTTA çizilir → küçük parça üstte ve tıklanabilir kalır. */}
                {cizimSirasi(parts).map((p) => {
                  const kapali = iptalEdilmis(p);
                  const durum = parcaDurumu(p);
                  const sec = secili.includes(p.name);
                  const basiliyor = p.name === currentName;
                  const renk = POLIGON_RENGI[durum ?? (sec ? "secili" : "acik")];
                  return (
                    <polygon
                      key={p.name}
                      points={poligonSvg(p.polygon, frame)}
                      className={cn(
                        "transition-[fill,stroke] duration-300",
                        kapali ? "pointer-events-none" : "cursor-pointer",
                        durum === "bekliyor" && !reduceMotion && "animate-pulse",
                      )}
                      fill={renk.dolgu}
                      stroke={!durum && !sec && basiliyor ? "oklch(0.75 0.16 155)" : renk.cizgi}
                      strokeWidth={sec || durum === "atlanmadi" ? 1.4 : 0.7}
                      strokeDasharray={durum === "bekliyor" ? "2 1.4" : undefined}
                      onClick={() => !kapali && parcaSec(p.name)}
                    />
                  );
                })}
                {parts.map((p) => {
                  const o = poligonSvg([p.center], frame).split(",");
                  return (
                    <text
                      key={`t-${p.name}`}
                      x={o[0]} y={o[1]}
                      textAnchor="middle" dominantBaseline="central"
                      fontSize="4.5" fontWeight="700"
                      fill={parcaDurumu(p) === "iptal" ? "oklch(0.6 0 0)" : "oklch(0.98 0 0)"}
                      className="pointer-events-none select-none"
                    >
                      {p.no}
                    </text>
                  );
                })}
              </svg>
              </div>
              {uc && geom && parts && (
                <ParcaSecici3B
                  geom={geom}
                  parcalar={parts}
                  iptaller={iptaller}
                  secili={secili}
                  basilan={currentName}
                  disVurgu={listeUst}
                  ilerleme={ilerleme}
                  toolColors={toolColors}
                  reduceMotion={reduceMotion}
                  onSec={parcaSec}
                  onUzerinde={setUzerinde}
                  onHazir={() => setUcHazir(true)}
                  onHata={() => setUcHata(true)}
                />
              )}
            </div>
            <p className="text-xs text-muted-foreground text-center">
              Birden fazla parça seçebilirsin. Seçimi kaldırmak için aynı parçaya tekrar tıkla.
            </p>

            {/* Liste — haritanın yedeği; aynı numaralar, aynı durumlar. */}
            <div className="flex flex-wrap gap-1.5">
              {parts.map((p) => {
                const kapali = iptalEdilmis(p);
                const durum = parcaDurumu(p);
                // Klipper'da atlanan parça her zaman geri alınabilir (bu pencereden iptal edilmese de).
                if (durum === "iptal" && geriAlinabilir) {
                  return (
                    <span key={p.name} className="inline-flex items-center overflow-hidden rounded-md border text-xs motion-safe:animate-in motion-safe:fade-in duration-300">
                      <span className="px-2 py-1 tabular-nums opacity-50"><span className="font-semibold line-through">{p.no}. parça</span> <span className="text-[10px]">atlandı</span></span>
                      <button type="button" disabled={calisiyor} onClick={() => geriAl(p.name)}
                        className="border-l px-2 py-1 text-[11px] font-medium text-primary transition-colors hover:bg-primary/10 active:scale-95 disabled:opacity-50">
                        Geri al
                      </button>
                    </span>
                  );
                }
                return (
                  <button
                    key={p.name}
                    disabled={kapali || calisiyor}
                    aria-pressed={secili.includes(p.name)}
                    onClick={() => parcaSec(p.name)}
                    onMouseEnter={() => setListeUst(p.name)}
                    onMouseLeave={() => setListeUst(null)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs transition-colors duration-300",
                      durum === "iptal" && "opacity-45 line-through",
                      durum === "atlanmadi" && "border-destructive/60 bg-destructive/10",
                      secili.includes(p.name) && "border-destructive/60 bg-destructive/10",
                      p.name === uzerinde && !secili.includes(p.name) && "border-[#3fd0ff]/60 bg-[#3fd0ff]/10",
                    )}
                    style={durum === "bekliyor" ? { borderColor: "var(--status-paused-line)", backgroundColor: "var(--status-paused-soft)" } : undefined}
                  >
                    <span className="font-semibold tabular-nums">{p.no}. parça</span>
                    {p.name === currentName && !kapali && (
                      <span className="text-[10px] text-muted-foreground">aktif bölüm</span>
                    )}
                    {durum === "iptal" && <span className="text-[10px] text-muted-foreground">atlandı</span>}
                    {durum === "bekliyor" && (
                      <span className="inline-flex items-center gap-1 text-[10px]" style={{ color: "var(--status-paused)" }}>
                        <Clock className={cn("h-3 w-3", !reduceMotion && "motion-safe:animate-pulse")} /> sırada
                      </span>
                    )}
                    {durum === "atlanmadi" && <span className="text-[10px] font-medium text-destructive">{unconfirmed.includes(p.name) ? "belirsiz" : "atlanamadı"}</span>}
                  </button>
                );
              })}
            </div>

            {secili.length > 0 && (
              <div className="flex items-center gap-2 text-xs">
                <p className="flex-1 font-medium">{secimNo} parça seçildi.</p>
                <Button variant="ghost" size="sm" disabled={calisiyor} onClick={() => { setSecili([]); setOnayda(false); }}>
                  Seçimi temizle
                </Button>
              </div>
            )}
            {etki && (etki.tail > 0 || etki.tools.length > 0) && (
              <div className="rounded-md border bg-muted/30 p-2.5 text-xs space-y-1">
                {etki.tools.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span>Önizlemede yalnızca atlanacak parçalarda kalan renkler</span>
                    {etki.tools.map(tool => {
                      const renk = pack?.filamentColors?.[tool];
                      return (
                        <span className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5" key={tool}>
                          {renk && /^#[\da-f]{6}$/i.test(renk) && (
                            <span className="size-3 rounded-full border border-black/20" style={{ backgroundColor: renk }} title={renk} />
                          )}
                          Filament {tool + 1}
                        </span>
                      );
                    })}
                  </div>
                )}
                {etki.tail > 0 && (
                  <p>{etki.tail === 1 ? `${etki.endLayer}. katmanda` : `${etki.endLayer - etki.tail + 1}–${etki.endLayer}. katmanlarda (${etki.tail} katman)`} yalnızca atlanacak parçaların model yolları var.</p>
                )}
                <p className="text-muted-foreground">
                  Temizleme kulesi ve renk geçişleri sürebilir. {geriAlinabilir
                    ? "İptal onaylandıktan sonra kalan süre baskı ilerledikçe güncellenir."
                    : "Kalan süre yazıcının raporuna göre güncellenir."}
                </p>
              </div>
            )}
            {(sonParca || secili.length >= kalan || cakisma) && (
              <div className="flex items-start gap-2 rounded-lg border p-2.5" style={{ borderColor: "color-mix(in oklch, var(--panel-amber) 40%, var(--border))" }}>
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" style={{ color: "var(--panel-amber)" }} />
                <p className="text-xs">
                  {cakisma ? "Seçilen parçaların durumu değişti. Seçimi temizleyip tekrar seç."
                    : "En az bir parça kalmalı. Tüm baskıyı durdurmak için karttaki “Baskıyı iptal et” düğmesini kullan."}
                </p>
              </div>
            )}

            {atlanmayanNo && (
              <div className="flex items-start gap-2 rounded-lg border border-destructive/50 bg-destructive/10 p-2.5 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 duration-300">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-destructive" />
                <p className="text-xs">
                  <span className="font-semibold">{atlanmayanNo} parça atlanamadı.</span>{" "}
                  {geriAlinabilir ? "Yazıcı parçayı basmaya devam edebilir." : "Bu baskıda yeniden iptal edilemez."}
                </p>
              </div>
            )}

            {belirsizNo && (
              <p role="alert" className="text-xs text-destructive">
                {belirsizNo} parça için iptal doğrulanamadı. Yazıcının ekranını kontrol et.
              </p>
            )}
            {bekleyenNo && (
              <div
                className="flex items-start gap-2 rounded-lg border p-2.5 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 duration-300"
                style={{ borderColor: "var(--status-paused-line)", backgroundColor: "var(--status-paused-soft)" }}
              >
                <Clock className="h-4 w-4 shrink-0 mt-0.5" style={{ color: "var(--status-paused)" }} />
                <p className="text-xs" role="status">{bekleyenNo} parça sırada. Yazıcı uygun ana gelince atlayacak.</p>
              </div>
            )}

            {teyitli.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 p-2.5">
                <p className="flex-1 text-xs" role="status">
                  {numaralar(teyitli)} parça atlandı. {uyari}
                </p>
              </div>
            )}
            {geriAlindi && (
              <p className="text-xs text-muted-foreground">
                {numaralar([geriAlindi])} parçanın iptali kaldırıldı. Atlanan katmanlarda iz kalabilir.
              </p>
            )}

            {/* ONAY (3B) — seçilen parça yukarıda kırmızı; varsayılan odak "Vazgeç". */}
            {onayda && secili.length > 0 && ucGorunur && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/45 bg-destructive/10 p-2.5 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 duration-200">
                <p className="flex-1 text-xs">
                  <span className="font-semibold">{secimNo} parça</span> yarım kalacak. {uyari}
                </p>
                <Button variant="outline" size="sm" className="h-7 text-xs" autoFocus disabled={calisiyor} onClick={() => setOnayda(false)}>Vazgeç</Button>
                <Button size="sm" variant="destructive" className="h-7 text-xs" disabled={!uygun} onClick={uygula}>
                  {calisiyor ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> Parça iptal ediliyor…</> : "Evet, iptal et"}
                </Button>
              </div>
            )}

          </div>
        )}
        {hata && <p role="alert" className="text-xs text-destructive">{hata}</p>}

        <DialogFooter className="gap-2">
          <Button variant="outline" size="sm" onClick={onClose} disabled={calisiyor}>Kapat</Button>
          <Button
            size="sm"
            variant="destructive"
            disabled={!uygun || onayda}
            onClick={() => setOnayda(true)}
          >
            {secili.length > 1 ? `${secili.length} parçayı iptal et` : "Parçayı iptal et"}
          </Button>
        </DialogFooter>
      </DialogContent>

      {/* ONAY (tepeden görünüş) — seçilen parça mini haritada VURGULU; varsayılan odak "Vazgeç". */}
      {onayda && secili.length > 0 && !ucGorunur && (
        <Dialog open onOpenChange={(o) => !o && !calisiyor && setOnayda(false)}>
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle className="text-base">{secimNo} parçayı iptal et?</DialogTitle>
            </DialogHeader>
            <div className="rounded-lg border bg-muted/20 overflow-hidden">
              <svg viewBox="0 0 100 100" className="block w-full h-[150px]" preserveAspectRatio="xMidYMid meet">
                {cizimSirasi(parts ?? []).map((p) => (
                  <polygon
                    key={p.name}
                    points={poligonSvg(p.polygon, frame)}
                    fill={secili.includes(p.name) ? "oklch(0.65 0.2 25 / 55%)" : "oklch(0.5 0 0 / 12%)"}
                    stroke={secili.includes(p.name) ? "oklch(0.65 0.2 25)" : "oklch(0.5 0 0 / 30%)"}
                    strokeWidth={secili.includes(p.name) ? 1.6 : 0.6}
                  />
                ))}
              </svg>
            </div>
            <p className="text-sm text-muted-foreground">
              {cakisma || secili.length >= kalan ? "Parça listesi değişti. Seçimi yeniden kontrol et." : `Seçilenler yarım kalacak. ${uyari}`}
            </p>
            <DialogFooter className="gap-2">
              <Button variant="outline" size="sm" autoFocus disabled={calisiyor} onClick={() => setOnayda(false)}>Vazgeç</Button>
              <Button size="sm" variant="destructive" disabled={!uygun} onClick={uygula}>
                {calisiyor ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> İptal gönderiliyor…</> : "Evet, iptal et"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </Dialog>
  );
}
