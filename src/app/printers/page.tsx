"use client";
/* eslint-disable @next/next/no-img-element */

import { PanelSaati, useBayatVeriYasi, usePanelSaati } from "./panel-saati";
import { TimelapseStrip } from "@/components/printers/TimelapseGallery";
import { samePrinterEndpoint } from "@/lib/printer-public";
import { ViewerLoadingShell } from "@/components/printers/ViewerLoadingShell";
import { DolulukSeridi } from "@/components/printers/DolulukSeridi";
import { silmeyiYurut, useSilmeIsi } from "@/components/printers/silme-isleri";
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import dynamic from "next/dynamic";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Printer, Box, Flame, Layers, Clock, CheckCircle2, Loader2, Sparkles, Power,
  RefreshCw, Settings2, Plus, Trash2, Pause, Play, Ban, Pencil, WifiOff,
  Check, X, Search, Package, Link2, ArrowRight, AlertTriangle,
  Upload, FileBox, Weight, ChevronLeft, ChevronRight, FolderOpen, HardDrive,
  Lightbulb, Gauge, Rotate3d, Minus, Hourglass, Eye, RectangleHorizontal, Activity, Scissors, Camera, Video,
  ArrowUpFromLine, Tag, Repeat2, Hand, Snowflake,
} from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from "@/components/ui/dialog";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { cn, formatCurrency } from "@/lib/utils";
import { usePageHidden, usePrefersReducedMotion } from "@/lib/client-state";
import { AnimatedNumber } from "@/components/ui/animated-number";
import { toast } from "sonner";
import { uploadCustomModel, type UploadProgress } from "@/lib/upload-model";
import { vizKeyForModel } from "@/lib/gcode-viz/viz-cache";
import { setUploadsActive } from "@/lib/gcode-viz/viz-uploads";
// Görselleştirme boru hattı three (~539KB) çeker → DİNAMİK yükle (Yazıcılar initial bundle'ında değil).
const vizPipe = () => import("@/lib/gcode-viz/viz-pipeline");
import {
  SlotStep, parcaBilgisi,
  type PrintableModel,
  type BaskiSecenekleri,
} from "@/components/printers/print-flow";
import { ParcaBilgiSatiri, ParcaGorseli, ParcaOzetKarti } from "@/components/printers/parca-gorunum";
import { bilgiyiIsle, useEksikBilgiyiTamamla } from "@/lib/dosya-bilgisi";
import { gorunenAd, grupOzeti, ozetMetni } from "@/lib/model-dosya-gorunum";
import { CustomPrintLibrary } from "@/components/printers/CustomPrintLibrary";
import { startBackgroundPrint, activePrintKey, type ActivePrint } from "@/lib/print-jobs";
import { useUcBoyutAcik, ucBoyutAyarla } from "@/lib/uc-boyut-ayari";
import type { VizPack, YolZamani } from "@/lib/gcode-viz/viz-pack";
import type { CanliOrnek } from "@/lib/gcode-viz/canli-konum";
// Ürün görselleri KÜÇÜK hâliyle çekilir: ham dosyalar 1,33 MB, küçüğü 21 KB (62 kat).
// Baskı Başlat seçicisinde 67 görsel var → ~89 MB yerine ~1,4 MB.
import { thumbUrl } from "@/lib/image";
// Kart görünümünün SAF kararları (durum tonu, kare seçimi, katman rozeti, nozul ölçeği…)
// test edilebilir tek yerde. Tipler API sözleşmesinin aynası — sapma testte tsc ile yakalanır.
import {
  bedFrameFor, buildSlotChips, connectionNotice, formatRemaining, intraLayerFraction,
  baskiYeniBittiMi, panelYoklamaMs,
  cardWarnings, jobImageCandidates, layerBadgeText, nozzleDot, pauseReasonText, pickBuildFrame, pickImage,
  CANCELLED_VISUAL, resolvePackLayerIndex, resolveRemaining, resolveStage, resolveStatusVisual, slotLabel,
  type NozzleDot, type PanelPrinter, type PrinterJob, type PrinterStatus, type SlotChip,
  type StageFrame, type StatusTone, type StatusVisual,
} from "./panel-view";
import { kisaNeden } from "@/core/yazici-uyari";
import type { PartPolygon } from "./part-map";
// Kontrol düğmelerinin kararları (hangi düğme etkin, hangi hız kademesi seçilebilir, iptal
// onayında ne yazacak…) — saf ve test edilebilir tek yerde.
import {
  PENDING_LABEL, cancelSummary, clampLayerValue, layerStepTarget, nextFinishing, pauseLayerRange,
  pausedReminder, pendingBadgeLabel, resolveSpeedView, slotToolColors, transportControls,
  troubleList, parcaIptalDurumu,
  type CancelSummary, type LayerRange, type SpeedView, type TroubleItem,
} from "./panel-controls";
// Komut durumu YAZICI BAŞINA tutulur — tek mutation gözlemcisi eşzamanlı komutları karıştırıyordu.
import {
  NO_PENDING, addPending, pendingFor, removePending, type PendingMap,
} from "./pending-actions";
import { aramaSuzgeci } from "@/core/arama";

// 3B izleyici three (~539KB) çeker → yalnız açıldığında yüklensin.
// Parça inerken ekran BOŞ kalmasın: tıklamanın işe yaradığı anında görünsün.
const GcodeViewerDialog = dynamic(
  () => import("@/components/printers/GcodeViewer").then((m) => m.GcodeViewerDialog),
  { ssr: false, loading: () => <ViewerLoadingShell /> },
);

/**
 * Kartın canlı 3B'si three çeker → yalnız modeli olan bir iş varken iner. Yüklenirken kart
 * dilimleyicinin görselini gösterir (boş kalmaz).
 */
const KartUcBoyut = dynamic(
  () => import("@/components/printers/KartUcBoyut").then((m) => m.KartUcBoyut),
  { ssr: false },
);

/** Parça seçici de ayrı parça — yalnız gerektiğinde iner. */
const PartCancelDialog = dynamic(
  () => import("@/components/printers/PartCancelDialog").then((m) => m.PartCancelDialog),
  { ssr: false },
);

interface PrintersResponse {
  printers: PanelPrinter[];
  refreshing?: boolean;
  vpnEngeli?: boolean;
  simulated: boolean;
  configured: boolean;
}
interface PrinterConfig {
  id: string;
  name: string;
  brand: string;
  model: string | null;
  type: string;
  host: string;
  port: number;
  enabled: boolean;
  hasAccessCode: boolean;
  serial: string | null;
}

const EMPTY_LAST_JOBS = new Map<string, PrinterJob>();

function samePrinterJob(left: PrinterJob | undefined, right: PrinterJob): boolean {
  return !!left &&
    left.productName === right.productName &&
    left.productImage === right.productImage &&
    left.startedAt === right.startedAt &&
    left.endsAt === right.endsAt &&
    left.progress === right.progress &&
    left.remainingSec === right.remainingSec &&
    left.layerCurrent === right.layerCurrent &&
    left.layerTotal === right.layerTotal &&
    left.filamentType === right.filamentType &&
    left.filamentColor === right.filamentColor;
}

function createLastJobsStore() {
  let snapshot = EMPTY_LAST_JOBS;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update: (printers: PanelPrinter[]) => {
      const next = new Map(snapshot);
      let changed = false;
      for (const printer of printers) {
        if (printer.online && printer.job && (printer.status === "printing" || printer.status === "paused")) {
          if (!samePrinterJob(next.get(printer.id), printer.job)) {
            next.set(printer.id, printer.job);
            changed = true;
          }
        } else if (printer.online && (printer.status === "idle" || printer.status === "finished")) {
          changed = next.delete(printer.id) || changed;
        }
      }
      if (!changed) return;
      snapshot = next;
      listeners.forEach((listener) => listener());
    },
  };
}

const EMPTY_PAUSED_SINCE: Record<string, number> = {};

/**
 * "Bu yazıcı ne zamandır duraklatılmış?" — hiçbir uçtan gelmiyor, ilk görüldüğü an damgalanıyor.
 * Bu yüzden metin ALT SINIR olarak yazılır (`pausedReminder`), kesin süre gibi değil.
 * Dış depo olarak tutulur (render sırasında ref okumadan, effect'te setState etmeden).
 */
/** Yazıcı başına son bilinen parça bilgisi — aynı dosya sürerken kısa boşlukları kapatır. */
type KaliciParca = { dosya: string | null; parts: NonNullable<PanelPrinter["parts"]> };
const EMPTY_KALICI_PARCA: ReadonlyMap<string, KaliciParca> = new Map();
function createKaliciParcaStore() {
  let snap: ReadonlyMap<string, KaliciParca> = EMPTY_KALICI_PARCA;
  const dinleyiciler = new Set<() => void>();
  return {
    subscribe: (f: () => void) => { dinleyiciler.add(f); return () => { dinleyiciler.delete(f); }; },
    getSnapshot: () => snap,
    update: (printers: PanelPrinter[]) => {
      let degisti = false;
      const sonraki = new Map(snap);
      for (const p of printers) {
        const basiyor = p.status === "printing" || p.status === "paused";
        const onceki = sonraki.get(p.id);
        if (p.parts && basiyor) {
          if (!onceki || onceki.parts !== p.parts || onceki.dosya !== p.currentFilename) {
            sonraki.set(p.id, { dosya: p.currentFilename, parts: p.parts });
            degisti = true;
          }
        } else if (onceki && (!basiyor || onceki.dosya !== p.currentFilename)) {
          sonraki.delete(p.id);
          degisti = true;
        }
      }
      if (!degisti) return;
      snap = sonraki;
      for (const f of dinleyiciler) f();
    },
  };
}

function createPausedSinceStore() {
  let snapshot = EMPTY_PAUSED_SINCE;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    update: (printers: PanelPrinter[]) => {
      const next: Record<string, number> = {};
      for (const p of printers) {
        // ÇEVRİMDIŞI olurken damga DÜŞMEZ: kısa bir ağ kesintisi 3 saatlik duraklamayı
        // sıfırdan başlatıyordu. Damga yalnız yazıcı çevrimiçiyken ve artık duraklamamışken silinir.
        if (p.online && p.status !== "paused") continue;
        if (p.status === "paused" || snapshot[p.id] != null) next[p.id] = snapshot[p.id] ?? Date.now();
      }
      const keys = Object.keys(next);
      const prevKeys = Object.keys(snapshot);
      if (keys.length === prevKeys.length && prevKeys.every((k) => snapshot[k] === next[k])) return;
      snapshot = keys.length ? next : EMPTY_PAUSED_SINCE;
      listeners.forEach((listener) => listener());
    },
  };
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
/** Rengin saydam hâli — oklch, onaltılık, rgb hepsiyle çalışır. */
const alpha = (renk: string, pct: number) => `color-mix(in oklch, ${renk} ${pct}%, transparent)`;

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    // Kullanıcıya adres/durum kodu düşmesin — sade bir mesaj yeter.
    throw new Error(body?.error || "İşlem tamamlanamadı");
  }
  return r.json() as Promise<T>;
}

// ── Komut ucu: POST /api/printers/<id>/action ──────────────────────────────
type ActionVars =
  | { id: string; action: "pause" | "resume" | "cancel" }
  | { id: string; action: "start"; filename?: string }
  | { id: string; action: "speed"; speedPercent?: number; speedLevel?: number }
  | { id: string; action: "light"; light: boolean | "toggle" }
  | { id: string; action: "pauseAtLayer"; layer: number | null }
  | { id: string; action: "temp"; nozul: number; tabla: number }
  | { id: string; action: "clearError" }
  | { id: string; action: "changeFilament" };

type ActionKind = ActionVars["action"];

interface ActionResult {
  ok?: boolean;
  /** Yazıcı yeni durumu ONAYLADI → iyimser gösterim güvenle korunur. */
  verified?: boolean;
  /** Yazıcı komutu aldı, elindeki işi bitirince uygulayacak. */
  bekliyor?: boolean;
  state?: string;
  light?: boolean | null;
  speedPercent?: number;
  speedLevel?: number;
  pauseAtLayer?: number | null;
}

const SUCCESS_LABEL: Record<ActionKind, string> = {
  pause: "Duraklatıldı",
  resume: "Devam ettirildi",
  cancel: "İptal edildi",
  start: "Baskı başlatıldı",
  speed: "Hız değişti",
  light: "Işık değişti",
  temp: "Sıcaklık ayarlandı",
  clearError: "Uyarı kapatıldı",
  pauseAtLayer: "Katman duraklatması güncellendi",
  changeFilament: "Filament değişimi için duraklatılıyor",
};

/** `layer: null` KORUNMALI (kaldırma komutu); undefined alanlar düşer. */
function actionBody(v: ActionVars): Record<string, unknown> {
  return { ...v, id: undefined };
}

/** Komut gönderilir gönderilmez kartta görünecek iyimser değişiklik (yoksa null). */
function optimisticPatch(v: ActionVars): ((p: PanelPrinter) => Partial<PanelPrinter>) | null {
  if (v.action === "pause") return () => ({ status: "paused" as PrinterStatus });
  if (v.action === "resume") return () => ({ status: "printing" as PrinterStatus });
  if (v.action === "cancel") return () => ({ status: "idle" as PrinterStatus, job: null });
  if (v.action === "light") {
    return (p) => (p.light.readable && typeof v.light === "boolean" ? { light: { ...p.light, on: v.light } } : {});
  }
  if (v.action === "speed") {
    return (p) =>
      v.speedLevel != null
        ? { speed: { ...p.speed, level: v.speedLevel } }
        : v.speedPercent != null
          ? { speed: { ...p.speed, percent: v.speedPercent } }
          : {};
  }
  if (v.action === "pauseAtLayer") return () => ({ pauseAtLayer: v.layer });
  return null;
}

export default function PrintersPage() {
  const qc = useQueryClient();
  const reduceMotion = usePrefersReducedMotion();
  // Komut YOLDAYKEN yoklama durur: iyimser durum (ör. "iptal edildi") 5 saniye sonra gelen
  // henüz-değişmemiş gerçekle EZİLİYOR, kart iki kez zıplıyordu (Moonraker iptali 65sn sürebilir).
  const [pendingMap, setPendingMap] = useState<PendingMap<ActionKind>>(NO_PENDING);
  /**
   * İYİMSER DURUM YAZICI BAŞINA ve verinin ÜSTÜNDE tutulur (önbelleğe yazılmaz).
   * Eskiden komut yoldayken TÜM yazıcıların yoklaması duruyordu (iptal 65 sn sürebilir; bu arada
   * başka yazıcıdaki filament-bitti duraklaması görünmüyordu) ve hata olunca tıklama anındaki
   * görüntü bütün listeye geri yazılıyordu (denetim, 23 Kas 2026). Artık yoklama sürer, gelen
   * henüz-değişmemiş veri iyimser durumu ezemez; komut bitince yama kalkar.
   */
  const [iyimserYamalar, setIyimserYamalar] = useState<Record<string, (p: PanelPrinter) => Partial<PanelPrinter>>>({});
  /** Bu mount'taki İLK çekim mi? Yalnız o istek sunucu önbelleğini atlar. */
  const ilkCekimRef = useRef(true);
  const panel = useQuery<PrintersResponse>({
    queryKey: ["printers"],
    // Yalnız açılışta ve elle yenilerken cihaz önbelleğini atla.
    queryFn: ({ signal }) => {
      const fresh = ilkCekimRef.current;
      ilkCekimRef.current = false;
      return fetchJson<PrintersResponse>(fresh ? "/api/printers?fresh=1" : "/api/printers", { signal });
    },
    refetchInterval: q => panelYoklamaMs(q.state.data?.printers, q.state.data?.refreshing),
    staleTime: 0,
    // ⚠️ Uygulamanın GENEL ayarı `refetchOnMount: false` (ekranlar arası geçiş önbellekten
    // anında gelsin diye). Bu sayfa için YANLIŞ: sayfayı açtığında son önbellek gösteriliyor
    // ve ilk tazeleme ancak 5 saniyelik sayaç dolunca geliyordu — kullanıcı "ekranı açıyorum,
    // son açık haliyle görüyorum, 5 saniye sonra kendine geliyor" dedi. Yazıcı durumu
    // saniyesi saniyesine doğru olmalı: burada genel ayar bilerek geçersiz kılınıyor.
    refetchOnMount: "always",
    refetchOnWindowFocus: true,
  });

  const { data, dataUpdatedAt, isLoading, isError, error, refetch } = panel;
  const anyActive = data?.printers.some(p => p.status === "printing" || p.status === "paused") ?? false;
  const veriYasiMs = useBayatVeriYasi(data ? dataUpdatedAt : 0, anyActive, isError);
  const bayat = veriYasiMs !== null;

  /**
   * BASKI BİTİNCE TIMELAPSE LİSTESİNİ TAZELE.
   *
   * Video listesi 5 dakikalık `staleTime` ile duruyor ve uygulamanın genel ayarı
   * `refetchOnMount: false` — yani bir kez çekildikten sonra onu yeniden çekecek HİÇBİR ŞEY
   * yoktu. Kullanıcı yeni videoyu ancak Hub'ı kapatıp açınca görüyordu (önbellek sıfırlanınca).
   *
   * ⚠️ Video baskı biter bitmez HAZIR OLMUYOR: yazıcı kareleri birleştirip dosyayı yazana
   * kadar birkaç saniye geçiyor. Tek seferlik tazeleme çoğu zaman boş dönerdi; bu yüzden
   * kısa aralıklarla birkaç kez deneniyor.
   */
  const oncekiDurum = useRef<Map<string, string>>(new Map());
  // Yeniden deneme zamanlayıcıları ETKİNİN DIŞINDA tutulur. Eskiden etkinin temizliği onları
  // siliyordu; etki her yoklamada (`data` değişince) yeniden çalıştığı için başka bir yazıcı
  // basarken 2 sn içinde üçü de iptal oluyor, geriye çoğu zaman boş dönen ilk deneme kalıyordu.
  const timelapseZamanlayicilari = useRef<Set<ReturnType<typeof setTimeout>>>(new Set());
  useEffect(() => {
    const kume = timelapseZamanlayicilari.current;
    return () => {
      for (const z of kume) clearTimeout(z);
      kume.clear();
    };
  }, []);
  useEffect(() => {
    const liste = data?.printers ?? [];
    for (const p of liste) {
      // Henüz yanıt gelmemesi işi bitirmez. Son gerçek durumla karşılaştır.
      if (!p.online) continue;
      const onceki = oncekiDurum.current.get(p.id);
      oncekiDurum.current.set(p.id, p.status);
      // Depolama şeridi baskı BAŞLAYINCA (dosya yazıcıya yüklendi) ve BİTİNCE (kamera kaydı)
      // değişir. Eskiden sayfa açılışında bir kez okunuyor, gün boyu sabahki değeri gösteriyordu.
      const basladi = onceki !== undefined && onceki !== "printing" && onceki !== "paused" && p.status === "printing";
      if (basladi || baskiYeniBittiMi(onceki, p.status)) {
        void qc.invalidateQueries({ queryKey: ["printer-storage", p.id] });
      }
      if (!baskiYeniBittiMi(onceki, p.status)) continue;
      // Şerit ekranda MONTELİ olduğu için `invalidateQueries` onu yeniden çeker
      // (pasif sorguda `removeQueries` gerekirdi — bkz. fiyat önbelleği dersi).
      const tazele = () => qc.invalidateQueries({ queryKey: ["timelapse", p.id] });
      tazele();
      for (const gecikme of [8_000, 30_000, 90_000]) {
        const z = setTimeout(() => {
          timelapseZamanlayicilari.current.delete(z);
          void tazele();
        }, gecikme);
        timelapseZamanlayicilari.current.add(z);
      }
    }
  }, [data, qc]);

  const [manualRefresh, setManualRefresh] = useState(false); // "Yenile" butonunun kendi durumu (arka-plan poll'undan bağımsız)
  // ?fresh=1 ile: çevrimdışı geri çekilmesini ve durum önbelleğini atlar — eskiden yazıcı açıldıktan
  // sonra basılan "Tekrar dene" 15-35 sn boyunca hâlâ "ulaşılamadı" gösteriyordu.
  const retryNow = () => {
    ilkCekimRef.current = true;
    setManualRefresh(true);
    refetch().finally(() => setManualRefresh(false));
  };
  const [manageOpen, setManageOpen] = useState(false);
  const [matchTarget, setMatchTarget] = useState<{ id: string; filename: string } | null>(null);
  const [startTarget, setStartTarget] = useState<{ id: string; name: string; brand: string } | null>(null);
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [customOpen, setCustomOpen] = useState(false);
  // Kartlarda canlı 3B (bu cihazda hatırlanır) — işlemci gerekince kapatılır.
  const ucAcik = useUcBoyutAcik();
  const [libraryOpen, setLibraryOpen] = useState(false);

  // Parça bilgisi (Moonraker) parçalar arasında / katman değişiminde bir yoklama boyunca gelmeyebiliyor;
  // düğme sönüp açık seçici kapanıyordu. Aynı dosyanın son bilinen parça bilgisi kısa boşlukları kapatır.
  const [kaliciParcaStore] = useState(createKaliciParcaStore);
  useEffect(() => { kaliciParcaStore.update(data?.printers ?? []); }, [data, kaliciParcaStore]);
  const kaliciParcalar = useSyncExternalStore(kaliciParcaStore.subscribe, kaliciParcaStore.getSnapshot, () => EMPTY_KALICI_PARCA);
  const printers = useMemo(() => {
    const liste = data?.printers ?? [];
    return liste.map((p) => {
      if (p.connection === "pending") return p;
      let q = p;
      const yama = iyimserYamalar[p.id];
      if (yama) q = { ...q, ...yama(q) };
      const kalici = kaliciParcalar.get(p.id);
      if (!q.parts && kalici && kalici.dosya === q.currentFilename && (q.status === "printing" || q.status === "paused")) {
        q = { ...q, parts: kalici.parts };
      }
      return q;
    });
  }, [data, iyimserYamalar, kaliciParcalar]);
  const simulated = data?.simulated ?? false;
  const waitingCount = printers.filter(p => p.connection === "pending").length;
  const offlineCount = printers.filter(p => !p.online && p.connection !== "pending").length;
  const printingCount = printers.filter((p) => p.status === "printing").length;
  const idleCount = printers.filter((p) => p.online && p.status === "idle").length;
  const pausedCount = printers.filter((p) => p.status === "paused").length;

  // MADDE 18: duraklatmanın NE ZAMAN başladığı hiçbir uçtan gelmiyor → ilk görüldüğü an damgalanır.
  const [pausedStore] = useState(createPausedSinceStore);
  useEffect(() => { pausedStore.update(data?.printers ?? []); }, [data, pausedStore]);
  const pausedSince = useSyncExternalStore(pausedStore.subscribe, pausedStore.getSnapshot, () => EMPTY_PAUSED_SINCE);

  const action = useMutation<ActionResult, Error, ActionVars, Record<string, never>>({
    mutationFn: (v) =>
      fetchJson<ActionResult>(`/api/printers/${v.id}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // ⚠️ `layer` AÇIKÇA null gönderilmeli (alan hiç yoksa sunucu 400 verir) → JSON.stringify
        // undefined alanları düşürür, null'ı korur. Bu yüzden payload olduğu gibi geçirilir.
        body: JSON.stringify(actionBody(v)),
      }),
    // OPTIMISTIC: kart durumu ANINDA yansır (eskiden 5sn poll'a kadar "Yazdırıyor" kalıyordu);
    // hata olursa eski durum geri gelir + zaten sonraki poll gerçeği getirir.
    onMutate: async (v) => {
      setPendingMap((m) => addPending(m, v.id, v.action));
      const patch = optimisticPatch(v);
      if (patch) setIyimserYamalar((m) => ({ ...m, [v.id]: patch }));
      return {};
    },
    onSuccess: (res, v) => {
      if (res?.bekliyor && (v.action === "pause" || v.action === "resume" || v.action === "cancel")) {
        toast.info("Komut sıraya alındı", { description: "Yazıcı ısınmayı bitirince uygulanacak." });
        return;
      }
      toast.success(SUCCESS_LABEL[v.action]);
    },
    onError: (e) => {
      toast.error(e.message);
    },
    // Kilit YALNIZ komutu gönderilen yazıcıda ve YALNIZ o komut bitince açılır. İyimser yama,
    // gerçek durum gelince (doğrulanmadıysa 1,5 sn sonraki ikinci yoklamada) kalkar; hata olunca
    // yalnız O yazıcınınki hemen kalkar — diğer yazıcıların taze verisine dokunulmaz.
    onSettled: (res, err, v) => {
      setPendingMap((m) => removePending(m, v.id, v.action));
      const yamayiKaldir = () =>
        setIyimserYamalar((m) => {
          if (!(v.id in m)) return m;
          const kalan = { ...m };
          delete kalan[v.id];
          return kalan;
        });
      if (err) {
        yamayiKaldir();
        void qc.invalidateQueries({ queryKey: ["printers"] });
        return;
      }
      // MADDE 6: sunucu komut sonrası kendi önbelleğini attı → paneli HEMEN tazele.
      void qc.invalidateQueries({ queryKey: ["printers"] }).finally(() => {
        if (res?.verified) return yamayiKaldir();
        setTimeout(() => { void qc.invalidateQueries({ queryKey: ["printers"] }).finally(yamayiKaldir); }, 1500);
      });
    },
  });

  const cancelTarget = cancelId ? printers.find((p) => p.id === cancelId) ?? null : null;
  const troubles = troubleList(printers);
  const focusCard = (id: string) => {
    if (typeof document === "undefined") return;
    const card = document.getElementById(`printer-card-${id}`);
    if (!card) return;
    card.scrollIntoView({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
    // Kaydırmak yetmez: klavye/ekran okuyucu kullanan kişi nereye gittiğini duymalı.
    card.focus({ preventScroll: true });
  };

  // Bağlantı KOPARSA son bilinen işi göster (eskiden kart tüm iş bilgisini kaybediyordu —
  // baskı yazıcıda çoğunlukla devam eder, kısa ağ kesintisi işi "yok" göstermemeli).
  const [lastJobsStore] = useState(createLastJobsStore);
  useEffect(() => {
    lastJobsStore.update(data?.printers ?? []);
  }, [data, lastJobsStore]);
  const lastJobs = useSyncExternalStore(
    lastJobsStore.subscribe,
    lastJobsStore.getSnapshot,
    () => EMPTY_LAST_JOBS,
  );

  return (
    <PanelSaati veriAni={dataUpdatedAt} ilerle={anyActive && !bayat}>
    <div className="p-4 sm:p-6 space-y-5 mx-auto w-full max-w-[1600px]">
      {/* Dar pencerede düğmeler EKRAN DIŞINA taşmasın: hem satır hem düğme grubu sarar,
          böylece yazıcı eklemenin tek yolu olan “Yönet” her genişlikte görünür kalır. */}
      <header className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 animate-in fade-in slide-in-from-top-2 duration-500 motion-reduce:animate-none">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-11 shrink-0 place-items-center rounded-2xl bg-gradient-to-br from-[#9B5CFF] to-[#4F8CFF] text-white shadow-[0_12px_30px_-12px_rgba(122,126,255,0.9)]">
            <Printer className="size-5" />
          </span>
          <div className="min-w-0">
            <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight">
              Yazıcılar
              {simulated && (
                <span className="rounded-md bg-[#7A7EFF]/15 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-[#C9D2F2] ring-1 ring-[#7A7EFF]/30">
                  Demo
                </span>
              )}
            </h1>
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
              {!simulated && (
                <span className="relative flex size-1.5">
                  <span className="absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60 motion-safe:animate-ping" />
                  <span className="relative inline-flex size-1.5 rounded-full bg-emerald-400" />
                </span>
              )}
              {simulated
                ? "Örnek görünüm — gerçek bağlantı için “Yönet”ten yazıcı ekleyin."
                : "Canlı baskı durumu"}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2 min-w-0">
          {/* Yalnız ELLE yenilemede döner/kilitler — eski isFetching her 5sn'lik arka-plan
              poll'unda butonu yanıp söndürüyordu. */}
          <Button variant="outline" size="sm" disabled={manualRefresh} onClick={retryNow} className={UST_DUGME}>
            <RefreshCw className={cn("h-4 w-4", manualRefresh && "animate-spin")} />
            Yenile
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              ucBoyutAyarla(!ucAcik);
              toast.success(ucAcik ? "3B çizimler kapatıldı" : "3B çizimler açıldı", {
                description: ucAcik ? "Kartlarda plaka görseli gösterilecek" : undefined,
                duration: 2500,
              });
            }}
            aria-pressed={ucAcik}
            title={ucAcik ? "Kartlardaki canlı 3B çizimleri kapat (işlemciyi rahatlatır)" : "Kartlardaki canlı 3B çizimleri aç"}
            className={cn(UST_DUGME, !ucAcik && "text-muted-foreground")}
          >
            <Rotate3d className={cn("h-4 w-4 transition-transform duration-300", ucAcik ? "text-[#A9AEFF]" : "opacity-60")} />
            3B
            <span
              className={cn(
                "relative inline-flex h-4 w-7 shrink-0 items-center rounded-full transition-colors duration-200",
                ucAcik ? "bg-gradient-to-r from-[#9B5CFF] to-[#4F8CFF]" : "bg-muted-foreground/30"
              )}
              aria-hidden
            >
              <span
                className={cn(
                  "absolute h-3 w-3 rounded-full bg-background shadow-sm transition-transform duration-200",
                  ucAcik ? "translate-x-3.5" : "translate-x-0.5"
                )}
              />
            </span>
          </Button>
          {!simulated && printers.length > 1 && (
            <TopluMenu printers={printers} mesgul={(id) => pendingFor(pendingMap, id) != null} onCommand={(v) => action.mutate(v)} />
          )}
          <Button variant="outline" size="sm" onClick={() => setCustomOpen(true)} className={UST_DUGME} disabled={simulated || printers.length === 0}>
            <Upload className="h-4 w-4" /> Özel Baskı
          </Button>
          <Button variant="outline" size="sm" onClick={() => setLibraryOpen(true)} className={UST_DUGME}>
            <FolderOpen className="h-4 w-4" /> Özel Baskılar
          </Button>
          <Button
            size="sm"
            onClick={() => setManageOpen(true)}
            className="h-9 gap-2 rounded-xl border-0 bg-gradient-to-br from-[#8B6CFF] to-[#5B8CFF] px-3.5 text-white shadow-[0_10px_24px_-12px_rgba(122,126,255,0.95)] transition hover:-translate-y-px hover:brightness-110 active:scale-[0.97] motion-reduce:hover:translate-y-0"
          >
            <Settings2 className="h-4 w-4" /> Yönet
          </Button>
        </div>
      </header>

      {isLoading ? (
        <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-[112px] w-full rounded-2xl" />
          ))}
        </div>
      ) : (
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
            <OzetKutusu sira={0} ikon={<Printer className="size-3.5" />} baslik="Yazıcılar">
              <p className="text-2xl font-semibold tracking-tight tabular-nums">
                <AnimatedNumber value={printers.length} />{" "}
                <span className="text-base font-medium text-muted-foreground">yazıcı</span>
              </p>
              <p className={cn("mt-0.5 text-xs", !simulated && offlineCount ? "text-rose-300" : "text-muted-foreground")}>
                {simulated ? "örnek görünüm" : [
                  offlineCount ? `${offlineCount} yazıcıya ulaşılamıyor` : null,
                  waitingCount ? `${waitingCount} yanıt bekleniyor` : null,
                ].filter(Boolean).join(" · ") || "hepsi çevrimiçi"}
              </p>
            </OzetKutusu>
            <OzetKutusu
              sira={1}
              ikon={<Loader2 className={cn("size-3.5", printingCount > 0 && !reduceMotion && "animate-spin")} />}
              baslik="Yazdırıyor"
              vurgu={printingCount > 0}
            >
              <p className="text-2xl font-semibold tracking-tight tabular-nums">
                <AnimatedNumber value={printingCount} />{" "}
                <span className="text-base font-medium text-muted-foreground">yazıcı</span>
              </p>
              <p
                className={cn("mt-0.5 text-xs", pausedCount > 0 ? "font-medium" : "text-muted-foreground")}
                style={pausedCount > 0 ? { color: "var(--status-paused)" } : undefined}
              >
                {pausedCount > 0 ? `${pausedCount} baskı duraklatıldı` : printingCount > 0 ? "şu an basıyor" : "basan yok"}
              </p>
            </OzetKutusu>
            <OzetKutusu sira={2} ikon={<Power className="size-3.5" />} baslik="Hazır">
              <p className="text-2xl font-semibold tracking-tight tabular-nums">
                <AnimatedNumber value={idleCount} />{" "}
                <span className="text-base font-medium text-muted-foreground">yazıcı</span>
              </p>
              <p className="mt-0.5 text-xs text-muted-foreground">{idleCount > 0 ? "yeni baskıya hazır" : "boşta yazıcı yok"}</p>
            </OzetKutusu>
            {/* MADDE 18: hangi yazıcı önce boşalacak — kartları okumadan, geri sayarak. Tıkla → o kart. */}
            <SiradakiBitis printers={printers} focusCard={focusCard} />
          </div>
          {/* Sorun varsa tıklanınca ilgili karta götürür. */}
          {troubles.length > 0 && (
            <div className="flex flex-wrap gap-2 text-xs">
              {troubles.map((t) => (
                <TroubleChip key={t.id} item={t} onClick={() => focusCard(t.id)} />
              ))}
            </div>
          )}
        </div>
      )}

      {simulated && !isLoading && (
        <div className="flex items-start gap-3 rounded-2xl bg-[#7A7EFF]/[0.06] px-4 py-3 text-sm ring-1 ring-[#7A7EFF]/25">
          <Link2 className="h-4 w-4 text-[#A9AEFF] mt-0.5 shrink-0" />
          <div>
            <p className="font-medium">Henüz gerçek yazıcı bağlı değil — bu kartlar örnektir.</p>
            <p className="text-muted-foreground text-xs mt-0.5">
              <strong>Yönet</strong> → yazıcını ekle. Eklediğin anda canlı duruma geçer.
            </p>
          </div>
        </div>
      )}

      {data?.vpnEngeli && (
        <div role="alert" className="flex items-start gap-3 rounded-2xl px-4 py-3 text-sm ring-1 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 duration-300"
          style={{ backgroundColor: "var(--status-paused-soft)", ["--tw-ring-color" as string]: "var(--status-paused-line)" }}>
          <WifiOff className="mt-0.5 h-4 w-4 shrink-0 motion-safe:animate-pulse" style={{ color: "var(--status-paused)" }} />
          <div>
            <p className="font-medium">VPN açık, yazıcılara ulaşılamıyor.</p>
            <p className="mt-0.5 text-xs text-muted-foreground">VPN’i kapatınca bağlantı kendiliğinden gelir. Süren baskılar etkilenmez.</p>
          </div>
        </div>
      )}

      {/* Veri eskidiyse SÖYLE — donmuş kart canlı gibi görünmesin. */}
      {bayat && (
        <div className="flex items-center justify-between gap-3 rounded-2xl bg-[#7A7EFF]/[0.06] px-4 py-2.5 ring-1 ring-[#7A7EFF]/25 animate-in fade-in slide-in-from-top-1 duration-300">
          <p className="flex min-w-0 items-center gap-2 text-xs font-medium text-[#C9D2F2]">
            <WifiOff className="h-3.5 w-3.5 shrink-0 text-[#A9AEFF]" />
            Yazıcı bilgisi güncellenemiyor — son güncelleme {formatRemaining(Math.max(1, veriYasiMs / 1000))} önce.
          </p>
          <Button variant="outline" size="sm" className="h-7 shrink-0 rounded-lg text-xs" disabled={manualRefresh} onClick={retryNow}>
            <RefreshCw className={cn("h-3.5 w-3.5", manualRefresh && "animate-spin")} /> Tekrar dene
          </Button>
        </div>
      )}

      {isLoading ? (
        // İskelet gerçek kart yüksekliğine yakın olmalı — 130 px kısa iskelet veri gelince
        // sayfayı zıplatıyordu.
        <div className="grid gap-4 grid-cols-1 xl:grid-cols-2 min-[1700px]:grid-cols-3">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-[392px] w-full rounded-2xl" />
          ))}
        </div>
      ) : isError && !data ? (
        // Hata "yazıcı yok" DEĞİLDİR: istek düşünce boş liste gösterilirse 4 yazıcısı olan
        // kullanıcı onları silinmiş sanıp yeniden eklemeye kalkar (9 Eki 2026 denetimi).
        <div className="rounded-2xl bg-rose-500/[0.05] py-16 text-center ring-1 ring-rose-400/25 animate-in fade-in duration-300">
          <AlertTriangle className="h-10 w-10 mx-auto text-rose-300/80" />
          <p className="mt-3 font-medium">Yazıcılara ulaşılamadı</p>
          <p className="text-sm text-muted-foreground mt-1 max-w-md mx-auto">
            {error instanceof Error && error.message && !/failed to fetch|load failed|networkerror/i.test(error.message)
              ? error.message
              : "Uygulamanın sunucusuna bağlanılamadı."}{" "}
            Yazıcıların kayıtlı, yalnızca şu an okunamıyor.
          </p>
          <Button size="sm" variant="outline" className="mt-4 gap-2" disabled={panel.isFetching} onClick={() => void refetch()}>
            <RefreshCw className={cn("h-4 w-4", panel.isFetching && "animate-spin")} /> Tekrar dene
          </Button>
        </div>
      ) : printers.length === 0 ? (
        <div className="rounded-2xl py-16 text-center ring-1 ring-white/[0.07] animate-in fade-in duration-300">
          <Printer className="h-10 w-10 mx-auto text-muted-foreground/30" />
          <p className="mt-3 font-medium">Yazıcı yok</p>
          <p className="text-sm text-muted-foreground mt-1">“Yönet”ten ilk yazıcını ekle.</p>
          <Button size="sm" className="mt-4 gap-2" onClick={() => setManageOpen(true)}>
            <Plus className="h-4 w-4" /> Yazıcı Ekle
          </Button>
        </div>
      ) : (
        <div className={cn("grid gap-4 grid-cols-1 xl:grid-cols-2 min-[1700px]:grid-cols-3 transition-[opacity,filter] duration-500", bayat && "opacity-70 saturate-[.6]")}>
          {printers.map((p, i) => (
            <PrinterCard
              key={p.id}
              printer={p}
              veriAni={dataUpdatedAt}
              index={i}
              pending={pendingFor(pendingMap, p.id)}
              pausedSince={pausedSince[p.id]}
              lastKnownJob={!p.online ? lastJobs.get(p.id) : undefined}
              onCommand={(v) => action.mutate(v)}
              onCancel={() => setCancelId(p.id)}
              onStart={() => setStartTarget({ id: p.id, name: p.name, brand: p.brand })}
              onMatch={() => p.currentFilename && setMatchTarget({ id: p.id, filename: p.currentFilename })}
              onManage={() => setManageOpen(true)}
              onRetry={retryNow}
              retrying={manualRefresh}
            />
          ))}
        </div>
      )}

      {/* Son 7 gün doluluk — sık bakılan bir yer değil, en altta (Berke, 23 Kas 2026).
          Yazıcıya bağlanmaz, relay'in örneklerini okur. */}
      <DolulukSeridi />

      {manageOpen && <ManageModal onClose={() => setManageOpen(false)} />}
      {matchTarget && <MatchModal target={matchTarget} onClose={() => setMatchTarget(null)} />}
      {startTarget && (
        <StartModal target={startTarget} onClose={() => setStartTarget(null)} />
      )}
      {customOpen && <CustomPrintModal printers={printers} onClose={() => setCustomOpen(false)} />}
      {libraryOpen && <CustomPrintLibrary printers={printers} onClose={() => setLibraryOpen(false)} />}

      {cancelTarget && (
        <CancelDialog
          key={JSON.stringify([cancelTarget.id, cancelTarget.connection, cancelTarget.currentFilename, cancelTarget.parts?.jobKey])}
          printer={cancelTarget}
          busy={pendingFor(pendingMap, cancelTarget.id) != null}
          onClose={() => setCancelId(null)}
          onConfirm={() => { action.mutate({ id: cancelTarget.id, action: "cancel" }); setCancelId(null); }}
        />
      )}
    </div>
    </PanelSaati>
  );
}

function SiradakiBitis({ printers, focusCard }: { printers: PanelPrinter[]; focusCard: (id: string) => void }) {
  const nextFinish = nextFinishing(printers, usePanelSaati());
  return (
    <OzetKutusu
      sira={3}
      ikon={<Hourglass className="size-3.5" />}
      baslik="Sıradaki bitiş"
      onClick={nextFinish ? () => focusCard(nextFinish.id) : undefined}
    >
      <p className="truncate text-2xl font-semibold tracking-tight tabular-nums">
        {nextFinish ? formatRemaining(nextFinish.remainingSec) : "—"}
      </p>
      <p className="mt-0.5 truncate text-xs text-muted-foreground">{nextFinish ? nextFinish.name : "süren baskı yok"}</p>
    </OzetKutusu>
  );
}

/** MADDE 18 — “nerede sorun var” çipi; tıklayınca o karta götürür. */
function TroubleChip({ item, onClick }: { item: TroubleItem; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-medium transition-all hover:brightness-125 active:scale-[0.97] motion-safe:animate-in motion-safe:fade-in duration-300"
      style={{
        color: item.severe ? "var(--panel-red)" : "var(--status-paused)",
        backgroundColor: item.severe ? "var(--panel-red-soft)" : "var(--status-paused-soft)",
        borderColor: item.severe ? "var(--panel-red-line)" : "var(--status-paused-line)",
      }}
      title="Karta git"
    >
      <AlertTriangle className="h-3.5 w-3.5" />
      <span className="truncate max-w-[10rem]">{item.name}</span>
      <span className="opacity-80">· {item.text}</span>
      <ArrowRight className="h-3 w-3 opacity-70" />
    </button>
  );
}

// ── MADDE 15: iptal onayı — neyin kaybedileceğini SÖYLE, yanlış tıklamayı KES ──

const HOLD_MS = 1400;

function CancelDialog({
  printer, busy, onClose, onConfirm,
}: {
  printer: PanelPrinter; busy: boolean; onClose: () => void; onConfirm: () => void;
}) {
  const nowMs = usePanelSaati();
  const reduceMotion = usePrefersReducedMotion();
  const job = printer.job;
  const s: CancelSummary = cancelSummary({ job, nowMs, paused: printer.status === "paused" });
  const images = jobImageCandidates(job);
  const [armed, setArmed] = useState(false); // reduced-motion yolu: ikinci onay
  // Pencere açıkken baskı bitebilir: boş bir kutuya dönüp yine de "iptal et" kabul etmesin.
  const bilinmiyor = !printer.online || printer.connection === "pending";
  const gone = bilinmiyor || !job || !transportControls(printer).canCancel;

  return (
    // Kapatmak yıkıcı değil → HİÇBİR koşulda kilitlenmez (ESC ve dışa tıklama dahil).
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            {bilinmiyor
              ? <><Clock className="h-4 w-4" /> Baskı durumu doğrulanamadı</>
              : gone
              ? <><CheckCircle2 className="h-4 w-4" style={{ color: "var(--status-done)" }} /> Baskı bitti</>
              : <><Ban className="h-4 w-4 text-destructive" /> Baskıyı iptal et?</>}
          </DialogTitle>
        </DialogHeader>

        <div className="flex gap-3.5">
          <div className="relative h-[104px] w-[104px] shrink-0 rounded-xl border overflow-hidden bg-muted/30">
            <FallbackImage
              candidates={images}
              alt=""
              className="absolute inset-0 h-full w-full object-contain p-1.5"
              fallback={<div className="absolute inset-0 flex items-center justify-center"><Box className="h-8 w-8 text-muted-foreground/30" /></div>}
            />
            {s.pct != null && (
              <span className="absolute inset-x-0 bottom-0 bg-background/80 px-1 py-0.5 text-center text-[10px] font-bold tabular-nums backdrop-blur-sm">
                %{s.pct}
              </span>
            )}
          </div>
          <div className="min-w-0 flex-1 space-y-1.5">
            <p className="text-sm font-medium leading-snug line-clamp-2">{job?.productName || printer.name}</p>
            <p className="text-[11px] text-muted-foreground truncate">{printer.name}</p>
            {s.pct != null && (
              <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full"
                  style={{ width: `${s.pct}%`, background: "linear-gradient(90deg, var(--status-printing-soft), var(--status-printing))" }}
                />
              </div>
            )}
            <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
              {s.elapsedText && <span className="inline-flex items-center gap-1"><Clock className="h-3.5 w-3.5" /> {s.elapsedText} geçti</span>}
              {s.gramsText && <span className="inline-flex items-center gap-1"><Weight className="h-3.5 w-3.5" /> {s.gramsText}</span>}
              {s.remainingText && <span className="inline-flex items-center gap-1"><Hourglass className="h-3.5 w-3.5" /> {s.remainingText} kaldı</span>}
            </div>
          </div>
        </div>

        {s.nearFinish && (
          <div
            className="flex items-start gap-2 rounded-lg border px-2.5 py-2 motion-safe:animate-in motion-safe:fade-in duration-300"
            style={{ borderColor: "var(--panel-amber-line)", backgroundColor: "var(--panel-amber-soft)" }}
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" style={{ color: "var(--panel-amber)" }} />
            <p className="text-[11px] leading-snug text-foreground/85">Baskı bitmek üzere — birkaç dakika beklemek yeterli olabilir.</p>
          </div>
        )}

        <p className="text-xs text-muted-foreground">
          {bilinmiyor ? "Yazıcıdan güncel durum gelene kadar iptal işlemi kullanılamaz."
            : gone ? "Bu baskı artık sürmüyor."
            : "Bu işlem geri alınamaz. Kullanılan filament boşa gider."}
        </p>

        <DialogFooter className="gap-2">
          {/* Vazgeç ASLA kilitlenmez — kullanıcı ilgisiz bir komut bitene kadar pencerede tutulmaz. */}
          <Button variant="outline" onClick={onClose}>{gone ? "Kapat" : "Vazgeç"}</Button>
          {gone ? null : reduceMotion ? (
            // Hareket azaltılmışsa basılı tutma yerine ikinci bir onay.
            <Button variant="destructive" disabled={busy} onClick={() => (armed ? onConfirm() : setArmed(true))}>
              {armed ? "Evet, iptal et" : "Baskıyı iptal et"}
            </Button>
          ) : (
            <HoldToConfirm busy={busy} onConfirm={onConfirm} />
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Yanlış tıklamayı keser: düğme BASILI TUTULDUKÇA dolar, dolunca iptal eder. */
function HoldToConfirm({ busy, onConfirm }: { busy: boolean; onConfirm: () => void }) {
  const [holding, setHolding] = useState(false);
  // Kısa basış (özellikle klavyede Enter) sessizce hiçbir şey yapıyordu → kullanıcı bozuk sanıyordu.
  const [hint, setHint] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stop = () => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
      setHint(true);
      if (hintTimer.current) clearTimeout(hintTimer.current);
      hintTimer.current = setTimeout(() => setHint(false), 2500);
    }
    setHolding(false);
  };
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
    if (hintTimer.current) clearTimeout(hintTimer.current);
  }, []);
  const start = () => {
    if (busy || timer.current) return;
    setHint(false);
    setHolding(true);
    timer.current = setTimeout(() => { timer.current = null; setHolding(false); onConfirm(); }, HOLD_MS);
  };

  const label = holding ? "Bırakma…" : hint ? "Basılı tutmalısın" : "Basılı tut, iptal olsun";
  return (
    <>
      {/* Ekran okuyucu da ne olduğunu duysun. */}
      <span role="status" aria-live="polite" className="sr-only">{holding ? "Basılı tutuluyor" : hint ? "Basılı tutmalısın" : ""}</span>
      <Button
        variant="destructive"
        disabled={busy}
        aria-describedby="hold-to-confirm-hint"
        className="relative overflow-hidden select-none touch-none"
        onPointerDown={start}
        onPointerUp={stop}
        onPointerLeave={stop}
        onPointerCancel={stop}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); start(); } }}
        onKeyUp={stop}
        onBlur={stop}
      >
        <span
          aria-hidden
          className="absolute inset-y-0 left-0 bg-white/25"
          style={{ width: holding ? "100%" : "0%", transition: `width ${holding ? HOLD_MS : 180}ms linear` }}
        />
        <span className="relative z-10">{label}</span>
      </Button>
      <span id="hold-to-confirm-hint" className="sr-only">Düğmeyi bir buçuk saniye basılı tut.</span>
    </>
  );
}

/**
 * Görsel zinciri: aday düşerse SIRADAKİNE geçer (plaka görüntüsü yazıcının LAN adresinden,
 * mağaza fotoğrafı buluttan gelir — biri gitti diye kart boş kalmasın).
 */
function FallbackImage({
  candidates, alt, className, fallback,
}: { candidates: readonly string[]; alt: string; className?: string; fallback: React.ReactNode }) {
  const [failed, setFailed] = useState<readonly string[]>([]);
  const src = pickImage(candidates, failed);
  if (!src) return <>{fallback}</>;
  return (
    <img
      key={src}
      src={src}
      alt={alt}
      className={className}
      onError={() => setFailed((f) => (f.includes(src) ? f : [...f, src]))}
    />
  );
}

/** Üst düğmeler — Siparişler/Ürünler ile aynı yüzey. */
const UST_DUGME =
  "h-9 gap-2 rounded-xl border-0 bg-white/[0.04] px-3.5 ring-1 ring-white/[0.08] transition hover:bg-white/[0.08] active:scale-[0.97]";

/** Kart içi düğmeler — sakin yüzey, basınca hafif çökme. */
const KART_DUGME =
  "rounded-lg border-white/[0.08] bg-white/[0.03] dark:bg-white/[0.03] transition-[background-color,transform,border-color] hover:border-white/[0.14] hover:bg-white/[0.07] active:scale-[0.97]";

/** Panel ve Siparişler'deki özet kutularıyla aynı görünüm. */
function OzetKutusu({
  sira, ikon, baslik, vurgu, onClick, children,
}: {
  sira: number; ikon: React.ReactNode; baslik: string; vurgu?: boolean; onClick?: () => void; children: React.ReactNode;
}) {
  const Kok = onClick ? "button" : "div";
  return (
    <Kok
      type={onClick ? "button" : undefined}
      onClick={onClick}
      className={cn(
        "group relative flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl p-4 text-left ring-1 outline-hidden",
        "transition-[transform,box-shadow] duration-300 hover:-translate-y-0.5 motion-reduce:hover:translate-y-0",
        "animate-in fade-in slide-in-from-bottom-3 fill-mode-both duration-500 motion-reduce:animate-none",
        "focus-visible:ring-2 focus-visible:ring-[#7A7EFF]/60",
        vurgu
          ? "bg-gradient-to-br from-[#9B5CFF]/20 to-[#4F8CFF]/10 ring-[#7A7EFF]/30 hover:shadow-[0_20px_40px_-30px_rgba(122,126,255,0.7)]"
          : "bg-card ring-white/[0.07] hover:ring-white/[0.12] hover:shadow-[0_20px_40px_-30px_rgba(122,126,255,0.55)]",
        onClick && "cursor-pointer active:scale-[0.98]",
      )}
      style={{ animationDelay: `${sira * 60}ms` }}
    >
      <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        <span className="grid size-7 place-items-center rounded-lg bg-white/[0.05] text-[#C9D2F2] ring-1 ring-white/[0.08] transition-colors group-hover:bg-[#7A7EFF]/15">
          {ikon}
        </span>
        {baslik}
        {onClick && (
          <ArrowRight className="ml-auto size-3.5 opacity-0 transition-all duration-200 group-hover:translate-x-0.5 group-hover:opacity-60" />
        )}
      </span>
      <div className="mt-3 min-w-0">{children}</div>
    </Kok>
  );
}

/** Renk TEK sinyal olmasın — her durumun kendi ikonu var (renk körlüğü + hızlı tarama). */
const TONE_ICON: Record<StatusTone, React.ElementType> = {
  printing: Loader2,
  paused: Pause,
  finished: Sparkles,
  error: AlertTriangle,
  idle: Power,
  pending: Clock,
  offline: WifiOff,
  unconfigured: Settings2,
  unsupported: Ban,
};

function StatusBadge({ visual, reduceMotion, override }: { visual: StatusVisual; reduceMotion: boolean; override?: string | null }) {
  // MADDE 6: komut yolda → rozet ARA durumda kalır, "oldu mu?" sorusu bırakmaz.
  const Icon = override ? Loader2 : TONE_ICON[visual.tone];
  // Komut yoldayken dönme "çalışıyor" bilgisinin tek kaynağı → hareket azaltmada da döner
  // (globals.css `.animate-spin` istisnası). Durum ikonunun dönmesi ise dekorasyon.
  const spin = override ? true : visual.tone === "printing" && !reduceMotion;
  return (
    <span
      className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-semibold border shrink-0 whitespace-nowrap transition-colors"
      style={{ backgroundColor: visual.soft, color: visual.color, borderColor: visual.line }}
    >
      <Icon className={cn("h-3 w-3", spin && "animate-spin")} />
      {override ?? visual.label}
    </span>
  );
}

// Konfeti — yalnız "accent" prop'una bağlı; memo ile her saniyelik render'da 18 düğüm YENİDEN kurulmaz.
const Confetti = memo(function Confetti({ accent }: { accent: string }) {
  const colors = ["#e23b3b", "#2b6cf0", "#15c47e", "#f5b400", "#9b5de5", accent];
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden z-10">
      {Array.from({ length: 18 }).map((_, i) => {
        const left = (i * 53) % 100;
        const delay = (i % 6) * 0.1;
        const dur = 1.2 + (i % 5) * 0.22;
        return <span key={i} className="absolute -top-2 h-2 w-1.5 rounded-[1px]" style={{ left: `${left}%`, background: colors[i % colors.length], animation: `confetti-fall ${dur}s ease-in ${delay}s infinite` }} />;
      })}
    </div>
  );
});

function DuraklamaMetni({ baslangic, urun }: { baslangic?: number; urun?: string | null }) {
  const simdi = usePanelSaati();
  return pausedReminder(baslangic, simdi) ?? (urun || "Yazıcıyı kontrol et");
}

function GecenSure({ baslangic, hazirlik = false }: { baslangic: string; hazirlik?: boolean }) {
  const saniye = (usePanelSaati() - Date.parse(baslangic)) / 1000;
  if (!Number.isFinite(saniye) || saniye <= (hazirlik ? 2 : 0)) return null;
  if (hazirlik) return ` · ${formatRemaining(saniye)}`;
  return <span className="inline-flex items-center gap-1"><Clock className="h-3.5 w-3.5" /> {formatRemaining(saniye)} geçti</span>;
}

function KalanSure({ job, status, pauseReason }: { job: PrinterJob; status: PrinterStatus; pauseReason: string | null }) {
  const now = usePanelSaati();
  const isPaused = status === "paused";
  const isFinished = status === "finished";
  const endMs = Date.parse(job.endsAt);
  // Duraklatılmışken bitiş saati ileri kayar. Kart yalnız son yazıcı ölçümünü gösterir.
  const remainingSec = isPaused || now <= 0 || !Number.isFinite(endMs)
    ? Math.max(0, job.remainingSec) : Math.max(0, (endMs - now) / 1000);
  const remainingView = resolveRemaining({
    remainingSec, remainingKnown: job.remainingKnown, nowMs: now,
    finished: isFinished, showClock: !isPaused,
  });
  const finishingNow = status === "printing" && remainingView.known && remainingSec <= 0.5;
  return (
    <span className="text-muted-foreground inline-flex items-center gap-1 min-w-0">
      {isFinished ? (<><CheckCircle2 className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--status-done)" }} /> Baskı bitti</>)
        : isPaused ? (
          <>
            <Pause className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--status-paused)" }} />
            <span className="truncate" title={pauseReason ?? undefined}>
              Duraklatıldı{pauseReason ? ` · ${pauseReason}` : remainingView.known ? ` · ${remainingView.text} kaldı` : ""}
            </span>
          </>
        )
          : finishingNow ? (<><Loader2 className={"h-3.5 w-3.5 shrink-0 animate-spin"} /> Tamamlanıyor…</>)
            : (
              <>
                <Clock className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">
                  {remainingView.known ? `${remainingView.text} kaldı` : "kalan süre —"}
                  {remainingView.clock ? ` · ~${remainingView.clock}` : ""}
                </span>
              </>
            )}
    </span>
  );
}

// Saniyelik değişiklik yalnız süre metinlerine gider. Kart, yazıcı raporu ya da
// kullanıcı işlemi değiştiğinde çizilir. Canlı 3B ölçümün zamanını da güncel tut.
const PrinterCard = memo(PrinterCardInner, (a, b) =>
  a.printer === b.printer &&
  a.pending === b.pending &&
  a.index === b.index &&
  a.retrying === b.retrying &&
  a.pausedSince === b.pausedSince &&
  a.lastKnownJob === b.lastKnownJob &&
  (!a.printer.job || a.veriAni === b.veriAni)
);

function PrinterCardInner({
  printer, veriAni, index, pending, retrying, pausedSince, lastKnownJob,
  onCommand, onCancel, onStart, onMatch, onManage, onRetry,
}: {
  printer: PanelPrinter;
  /** Yazıcı durumunun alındığı an (ms) — canlı ölçüm bununla damgalanır. */
  veriAni: number;
  index: number; pending: ActionKind | null; retrying: boolean;
  pausedSince?: number; lastKnownJob?: PrinterJob;
  onCommand: (v: ActionVars) => void; onCancel: () => void; onStart: () => void; onMatch: () => void;
  onManage: () => void; onRetry: () => void;
}) {
  const { job, status, accent, online } = printer;
  const isReal = printer.type !== "sim";
  const reduceMotion = usePrefersReducedMotion();

  const isFinished = status === "finished";
  const isPrinting = status === "printing";
  const isPaused = status === "paused";

  const endMs = job ? Date.parse(job.endsAt) : 0;
  const progress = isFinished ? 1 : clamp(job?.progress ?? 0, 0, 1);
  const layerCurrent = job?.layerCurrent ?? null;
  const pct = Math.round(progress * 100);
  // Isınma evresi: hedef var ama sıcaklık henüz uzak → "yazdırıyor ama %0 ve soğuk" kafa karışıklığını
  // "ısınıyor" rozetiyle açıkla.
  const heating =
    !isFinished && online &&
    ((printer.temps.nozzleTarget > 0 && printer.temps.nozzle < printer.temps.nozzleTarget - 3) ||
      (printer.temps.bedTarget > 0 && printer.temps.bed < printer.temps.bedTarget - 2));
  const notice = isReal ? connectionNotice(printer.connection, online, printer.note) : null;
  const offline = !!notice;
  const isError = status === "error" && !offline;

  // MADDE 2 — HAZIRLIK yalnız baskının GERÇEK başında. Snapmaker U1 her renk değişiminde kafayı
  // 70→220 ısıtıyor; eski kural yüzünden kart tek baskıda binlerce kez yüzdeyi/katmanı/kalan
  // süreyi gizleyip "Baskıya hazırlanıyor"a düşüyordu. Artık ilerleme/katman göründüyse bilgiler
  // KALIR, ısınma yalnız küçük bir çip olur.
  const stage = resolveStage({ status, heating, progress, layerCurrent });
  const preparing = stage.preparing;


  // İptal edilen baskı bir arıza değil: başlık bunu söyler, aynı cümle altta ikinci kez yazılmaz.
  const iptalEdildi = status === "error" && !offline && kisaNeden(printer.statusMessage) === "Baskı iptal edildi";
  const sv = iptalEdildi ? CANCELLED_VISUAL : resolveStatusVisual(printer);
  const warnings = cardWarnings(printer).filter((w) => !(iptalEdildi && kisaNeden(w.text) === "Baskı iptal edildi"));
  const slotChips = buildSlotChips(printer.slots, job?.activeSlots, {
    color: job?.filamentColor ?? "",
    type: job?.filamentType ?? "",
  });
  // Duraklama nedeni "Duraklatıldı"nın yanında (ilk cümle); tamamı üstteki uyarı bandında.
  const pauseReason = isPaused ? pauseReasonText(printer.statusMessage) : null;
  // MÜDAHALE BEKLİYOR (duraklatıldı ya da durdu): kart ilk bakışta ayrılsın — sarı/gül nabızlı
  // çerçeve, durum renginde üst çizgi ve parlama. İptal edilen baskı arıza değil, sakin kalır.
  const dikkat = !offline && (isPaused || (isError && !iptalEdildi));
  const dikkatParlama = isPaused ? "var(--status-paused-glow)" : "var(--status-error-glow)";

  // CANLI 3B MODEL: süren (ya da yeni biten) baskı hangi modele aitse — dosya adından çözülür,
  // yeniden yükleme GEREKMEZ — o modelin paketi yüklenir ve kart onu canlı çizer (KartUcBoyut).
  // Paket gelene dek kart dilimleyicinin görseline düşer.
  const printingNow = (isPrinting || isPaused) && online;
  const modelGoster = (printingNow || isFinished) && online;
  const live = useLiveBuildModel(printer.id, printer.currentFilename, modelGoster);

  // Yedek görsel (dilimleyici resmi) alttan bu orana kadar açılır — KATMAN oranından; bayt
  // ilerlemesi aynı anda 23 puana kadar sapabiliyor (canlı ölçüm: bayt %90 / katman %66,5).
  const framePick = pickBuildFrame({
    frameCount: 0,
    layerCurrent,
    layerTotal: job?.layerTotal ?? 0,
    progress,
  });

  // MADDE 7 — CANLI AŞAMA: o an basılan katmanın üstten görünümü + nozulun yeri.
  const bedFrame = bedFrameFor(printer.brand, printer.model);
  const vizPack = live.pack;
  const filePosition = job?.live.filePosition ?? null;
  const byteLayer = vizPack && filePosition != null
    ? vizPack.layerAt(vizPack.pack.layerByteOffset, filePosition)
    : null;
  const packLayerIndex = resolvePackLayerIndex({
    layerCurrent, byteLayer, layerCount: vizPack?.pack.layerZ.length ?? 0,
  });
  const intra = vizPack && packLayerIndex != null && filePosition != null
    ? intraLayerFraction(
        vizPack.pack.layerByteOffset[packLayerIndex] ?? null,
        vizPack.pack.layerByteOffset[packLayerIndex + 1] ?? vizPack.pack.fileSize,
        filePosition,
      )
    : null;
  const dot = nozzleDot(job?.live.nozzleX ?? null, job?.live.nozzleY ?? null, bedFrame);
  const showStage = printingNow && !!bedFrame && (!!dot || packLayerIndex != null);

  // CANLI ÖLÇÜM — kart ve 3B izleyici nozulu bununla akıtır (bkz. gcode-viz/canli-konum.ts).
  // Moonraker dosya baytı + gerçek nozul konumu verir; Bambu yalnız katmanı (satır numarası 0).
  const olcumX = job?.live.nozzleX ?? null;
  const olcumY = job?.live.nozzleY ?? null;
  const olcumZ = job?.live.zHeight ?? null;
  const canliOrnek = useMemo<CanliOrnek | null>(
    () =>
      printingNow
        ? {
            dosyaKonumu: filePosition,
            nozulX: olcumX,
            nozulY: olcumY,
            nozulZ: olcumZ,
            katmanIdx: packLayerIndex,
            duraklatildi: isPaused,
            an: veriAni,
          }
        : null,
    [printingNow, filePosition, olcumX, olcumY, olcumZ, packLayerIndex, isPaused, veriAni],
  );

  // ARKA PLAN BASKI: bu yazıcıya başlatılan yükleme/başlatma akışı (modal kapansa da sürer) →
  // kartta ilerleme/hata göster (kullanıcı ekranda kilitlenmez).
  const activePrint = useActivePrint(printer.id);

  // ── Kontroller (MADDE 6/10/16/17/22) ────────────────────────────────────
  const transport = transportControls(printer);
  const speedView = resolveSpeedView(printer);
  const layerRange = pauseLayerRange(job);
  const busy = pending != null || printer.siradaKomut != null;
  const badgeOverride = pendingBadgeLabel(
    pending === "pause" || pending === "resume" || pending === "cancel" ? pending : printer.siradaKomut ?? null,
  );
  const toolColors = useMemo(() => slotToolColors(printer.slots, printer.toolMap), [printer.slots, printer.toolMap]);

  // MADDE 11: süren baskının 3B görünümü karttan açılır (model dosyası varsa).
  // Açılışta model bilgisi KOPYALANIR: yazıcı bir yoklamada yanıt vermeyince dosya adı null
  // oluyordu → pencere kendiliğinden kapanıp (kamera açısı, katman, oynatma gider) bir sonraki
  // yoklamada kendiliğinden geri açılıyordu.
  const viewer = live.viewer;
  const [viewerSnap, setViewerSnap] = useState<{ fileId: string; cacheKey: string; name: string } | null>(null);
  const [partPicker, setPartPicker] = useState(false);
  // Takılı filamentin rengi/türü — yazıcı boştayken çipe tıklanınca (U1 kafası / Bambu AMS makarası).
  const [renkCipi, setRenkCipi] = useState<SlotChip | null>(null);
  const renkDuzenlenebilir =
    isReal && online && transport.canStart && (printer.type === "bambu" || printer.brand === "snapmaker");
  // Etiketli makara (U1): yazıcı çevrimiçiyse baskı sürerken bile tanıtılabilir — kayıt saklanır,
  // yazıcıya baskı bitince gider.
  const etiketVar = isReal && online && printer.brand === "snapmaker";
  const renkSec = renkDuzenlenebilir || etiketVar
    ? (c: SlotChip) => {
        if (c.etiket && etiketVar) setRenkCipi(c);
        else if (renkDuzenlenebilir && !c.empty) setRenkCipi(c);
      }
    : undefined;
  const kartQc = useQueryClient();
  // Pencereler KARTTA tutulur: eskiden düğmelerin içindeydi ve yazıcı tek bir yoklamada yanıt
  // vermeyince (kontrol bloğu sökülünce) açık kamera / filament / katman penceresi kapanıyordu.
  const [pencere, setPencere] = useState<"kamera" | "bosalt" | "makara" | "isi" | "katman" | null>(null);
  const baglantiTesti = useBaglantiTesti(printer.id);
  // "Parça seç" listesi: eskiden satır içi fonksiyondu → kart saniyede bir yeniden çizildikçe pencere
  // listeyi baştan istiyor, yavaş Wi-Fi'da yanıt hiç yerine ulaşmıyordu.
  const yaziciId = printer.id;
  const fetchParts = useCallback(async () => {
    const r = await fetch(`/api/printers/${yaziciId}/parts`);
    if (!r.ok) throw new Error("Parça listesi alınamadı.");
    const j = (await r.json()) as { parts?: PartPolygon[]; neden?: string; jobKey?: string };
    // Parça yoksa sunucu NEDENİNİ söyler (etiketsiz dosya, kütüphanede olmayan dosya…).
    if (!j.parts?.length && j.neden) throw new Error(j.neden);
    return { parts: j.parts ?? [], jobKey: j.jobKey };
  }, [yaziciId]);

  return (
    <Card
      id={`printer-card-${printer.id}`}
      // Üstteki sorun çipi buraya götürüyor; kaydırmanın yanında ODAK da taşınabilsin.
      tabIndex={-1}
      aria-label={printer.name}
      className={cn(
        "relative gap-0 py-0 overflow-hidden rounded-2xl border-white/[0.07] outline-none focus-visible:ring-2 focus-visible:ring-[#7A7EFF]/50 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-3 duration-500",
        "shadow-[0_1px_0_0_rgba(255,255,255,0.04)_inset,0_18px_40px_-28px_rgba(0,0,0,0.8)] transition-[border-color,box-shadow,transform] hover:-translate-y-px hover:border-white/[0.12] motion-reduce:hover:translate-y-0",
        offline && "opacity-80"
      )}
      style={{
        animationDelay: `${index * 80}ms`, animationFillMode: "both",
        // MADDE 5: çerçeve DURUM rengini taşır (kimlik rengi değil) — sağlıklı kart artık
        // arızalı karttan ilk bakışta ayrılıyor.
        borderColor: sv.emphasize ? sv.line : undefined,
        boxShadow: dikkat
          ? `0 14px 44px -12px ${dikkatParlama}`
          : sv.emphasize ? `0 10px 32px -14px ${sv.soft}` : undefined,
      }}
    >
      {/* Müdahale bekleyen kart: nabız gibi atan durum rengi çerçeve (hareket azaltılmışsa sabit). */}
      {dikkat && (
        <div
          aria-hidden
          className="pointer-events-none absolute inset-0 z-10 rounded-2xl"
          style={{
            boxShadow: `inset 0 0 0 2px ${sv.color}, inset 0 0 56px -22px ${sv.color}`,
            animation: reduceMotion ? undefined : "yazici-dikkat 1.6s ease-in-out infinite",
          }}
        />
      )}
      {/* Kimlik rengi yalnız burada ve ikonda: ince üst çizgi (baskıda akar). */}
      <div className="absolute inset-x-0 top-0 h-[2px] overflow-hidden">
        {dikkat
          ? <div className="h-full w-full" style={{ background: sv.color, boxShadow: `0 0 10px ${sv.color}` }} />
          : isPrinting && online && !reduceMotion
          ? <div className="h-full w-1/3" style={{ background: accent, animation: "indeterminate-bar 2.2s ease-in-out infinite", boxShadow: `0 0 8px ${accent}` }} />
          : <div className="h-full w-full" style={{ background: alpha(accent, offline ? 22 : 55) }} />}
      </div>
      {/* Konfeti yalnız YENİ biten baskıda (≤5dk) — eskiden finished kaldıkça saatlerce yağıyordu. */}
      {isFinished && online && !reduceMotion && endMs > 0 && veriAni - endMs < 5 * 60_000 && <Confetti accent={accent} />}

      <CardContent className="p-4 space-y-3.5">
        {/* ARKA PLAN BASKI ilerlemesi/hatası — modal kapansa da kullanıcı süreci burada görür */}
        {activePrint && <ActivePrintBanner ap={activePrint} accent={accent} printerId={printer.id} />}
        {printer.bosaltma && !offline && (
          <BosaltmaSeridi is={printer.bosaltma} accent={accent} printerId={printer.id} onAc={() => setPencere("bosalt")} />
        )}
        {printer.makaraIsi && !offline && (
          <MakaraSeridi is={printer.makaraIsi} accent={accent} printerId={printer.id} onAc={() => setPencere("makara")} />
        )}
        {/* İptal edilen Bambu baskısı makarayı geri çekmez; nozul sıcakken boşaltmak ısınmayı beklemez. */}
        {printer.type === "bambu" && transport.canStart && printer.kafadaFilament && !printer.makaraIsi && iptalEdildi && printer.temps.nozzle >= 150 && (
          <button type="button" onClick={() => setPencere("makara")}
            className="flex w-full items-center gap-2 rounded-lg border border-primary/25 bg-primary/[0.05] px-3 py-1.5 text-left text-xs transition-all hover:border-primary/45 active:scale-[0.99] motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 duration-300">
            <ArrowUpFromLine className="h-3.5 w-3.5 shrink-0" style={{ color: accent }} />
            <span className="min-w-0 truncate">Filament kafada kaldı. Nozul sıcakken boşalt.</span>
            <ChevronRight className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </button>
        )}
        {printer.bitince && !printer.bosaltma && !offline && (
          <button
            type="button"
            onClick={() => setPencere("bosalt")}
            className="flex w-full items-center gap-2 rounded-lg border border-primary/25 bg-primary/[0.05] px-3 py-1.5 text-left text-xs transition-all hover:border-primary/45 active:scale-[0.99] motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 duration-300"
          >
            <Repeat2 className="h-3.5 w-3.5 shrink-0" style={{ color: accent }} />
            <span className="min-w-0 truncate">
              Baskı bitince boşalacak: <span className="font-semibold tabular-nums">{printer.bitince.kafalar.map((k) => k + 1).join(", ")}. kafa</span>
            </span>
            <ChevronRight className="ml-auto h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          </button>
        )}

        {/* Acil: baskı durdu / yazıcı hatası (nedeni hemen altındaki uyarı satırında) */}
        {isError && (
          <div className="flex items-center gap-2.5 rounded-lg border px-3 py-2 motion-safe:animate-in motion-safe:fade-in duration-300"
            style={iptalEdildi
              ? { borderColor: "var(--panel-amber-line)", backgroundColor: "var(--panel-amber-soft)" }
              : { borderColor: "var(--status-error-line)", backgroundColor: "var(--status-error-soft)" }}>
            {iptalEdildi
              ? <Ban className="h-4 w-4 shrink-0" style={{ color: "var(--panel-amber)" }} />
              : <AlertTriangle className="h-4 w-4 shrink-0 motion-safe:animate-pulse" style={{ color: "var(--status-error)" }} />}
            <div className="min-w-0">
              <p className="text-xs font-bold leading-tight" style={{ color: iptalEdildi ? "var(--panel-amber)" : "var(--status-error)" }}>
                {iptalEdildi ? "Baskı iptal edildi" : "Baskı durdu — yazıcıyı kontrol et"}
              </p>
              <p className="text-[11px] truncate text-foreground/70">
                {job?.productName || "Yazıcı ekranındaki uyarıya bak"}
              </p>
            </div>
          </div>
        )}

        {/* Duraklatılan baskı: hatadaki gibi belirgin bant (nedeni varsa hemen altındaki uyarı satırında — başlıkta tekrarlanmaz).
            MADDE 18: uzun süredir duruyorsa ikinci satır bunu söyler. */}
        {isPaused && !offline && (
          <div
            className="flex items-center gap-2.5 rounded-lg border px-3 py-2 motion-safe:animate-in motion-safe:fade-in duration-300"
            style={{ borderColor: "var(--status-paused-line)", backgroundColor: "var(--status-paused-soft)" }}
          >
            <Pause className="h-4 w-4 shrink-0 motion-safe:animate-pulse" style={{ color: "var(--status-paused)" }} />
            <div className="min-w-0">
              <p className="text-xs font-bold leading-tight" style={{ color: "var(--status-paused)" }}>
                Baskı duraklatıldı{pauseReason && warnings.length === 0 ? ` — ${pauseReason}` : ""}
              </p>
              <p className="text-[11px] truncate text-foreground/70">
                <DuraklamaMetni baslangic={pausedSince} urun={job?.productName} />
              </p>
              {/* Duraklatılmışken istenen parça iptali devam edince uygulanır (Bambu). */}
              {(printer.parts?.pending?.length ?? 0) > 0 && (
                <p className="mt-0.5 flex items-center gap-1 text-[11px] text-foreground/80 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 duration-300">
                  <Clock className="h-3 w-3 shrink-0" style={{ color: "var(--status-paused)" }} />
                  {printer.parts!.pending!.length} parça atlanmak için sırada
                </p>
              )}
            </div>
          </div>
        )}

        {/* MADDE 14: yazıcının uyarıları (neden duraklattı, ne oldu) */}
        {warnings.length > 0 && !offline && (
          <div className="space-y-1">
            {warnings.map((w, i) => (
              <div
                key={`${w.code ?? "w"}-${i}`}
                className="flex items-start gap-2 rounded-lg border px-2.5 py-1.5 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 duration-300"
                style={{
                  borderColor: w.severe ? "var(--panel-red-line)" : "var(--status-paused-line)",
                  backgroundColor: w.severe ? "var(--panel-red-soft)" : "var(--status-paused-soft)",
                  animationDelay: `${i * 60}ms`, animationFillMode: "both",
                }}
              >
                <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-px" style={{ color: w.severe ? "var(--panel-red)" : "var(--status-paused)" }} />
                {/* Ne oldu (kalın) + ne yapmalı — yazıcının kendi açıklaması. */}
                <div className="min-w-0 text-[11px] leading-snug">
                  <p className="font-semibold text-foreground/90">{w.baslik}</p>
                  {w.aciklama && <p className="mt-0.5 text-foreground/65">{w.aciklama}</p>}
                </div>
              </div>
            ))}
          </div>
        )}


        {/* Üst: marka + durum */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex items-center justify-center h-9 w-9 rounded-xl shrink-0" style={{ background: `linear-gradient(135deg, ${alpha(accent, 22)}, ${alpha(accent, 8)})`, border: `1px solid ${alpha(accent, 32)}` }}>
              <Printer className="h-4 w-4" style={{ color: accent }} />
            </div>
            <div className="min-w-0">
              <p className="font-semibold text-sm truncate leading-tight">{printer.name}</p>
              <p className="text-[11px] text-muted-foreground truncate">{printer.model || printer.brand}</p>
            </div>
          </div>
          <StatusBadge visual={sv} reduceMotion={reduceMotion} override={badgeOverride} />
        </div>

        {/* Gövde */}
        {notice ? (
          <div className="flex items-center gap-3.5 py-3">
            <div className="flex items-center justify-center h-20 w-20 shrink-0 rounded-xl border border-dashed bg-muted/30">
              {printer.connection === "pending"
                ? <Loader2 className={cn("h-7 w-7 text-muted-foreground/60", !reduceMotion && "animate-spin")} />
                : notice.action === "manage"
                ? <Settings2 className="h-7 w-7 text-muted-foreground/35" />
                : <WifiOff className="h-7 w-7 text-muted-foreground/35" />}
            </div>
            <div className="flex-1 min-w-0 text-sm">
              <p className="font-medium text-foreground/80">{notice.title}</p>
              {/* NEYİN eksik olduğu yazsın — "Yazıcı bilgileri eksik." dört karttan hangisinde
                  IP mi, access code mu, seri no mu gerektiğini söylemiyordu. */}
              <p className="text-xs text-muted-foreground mt-0.5">{notice.detail}</p>
              {printer.connection === "pending" && printer.raporYasiSn != null && (
                <p className="text-xs text-muted-foreground mt-1">Son bilgi {formatRemaining(printer.raporYasiSn)} önce geldi.</p>
              )}
              {/* Kısa ağ kesintisinde iş bilgisi kaybolmasın — baskı yazıcıda genelde sürüyor. */}
              {lastKnownJob && (
                <p className="text-[11px] mt-1.5 text-muted-foreground/80 truncate">
                  Son bilinen: <span className="font-medium text-foreground/70">{lastKnownJob.productName}</span> · %{Math.round(clamp(lastKnownJob.progress, 0, 1) * 100)}
                </p>
              )}
              {/* Desteklenmeyen yazıcıda tamamlanacak bir kurulum YOK → düğme de çizilmez. */}
              <div className="flex flex-wrap items-center gap-2 mt-2">
                {notice.action !== "none" && (
                  <Button
                    size="sm" variant="outline" className="h-7 gap-1.5 text-xs"
                    disabled={notice.action === "retry" && retrying}
                    onClick={notice.action === "manage" ? onManage : onRetry}
                  >
                    {notice.action === "manage"
                      ? <><Settings2 className="h-3.5 w-3.5" /> Yönet</>
                      : <><RefreshCw className={cn("h-3.5 w-3.5", retrying && "animate-spin")} /> Tekrar dene</>}
                  </Button>
                )}
                {/* "Ulaşılamadı" tek cümlesi üç ayrı durumu birden anlatıyordu; test hangisi
                    olduğunu söyler. Hiçbir şeyi değiştirmez, yalnız okur. */}
                {isReal && printer.connection !== "pending" && <ConnectionTestButton test={baglantiTesti} />}
              </div>
            </div>
          </div>
        ) : job ? (
          <div className="flex gap-3.5">
            {/* MADDE 3 + 7: büyük gerçek plaka görseli, üstünde katman rozeti ve canlı aşama */}
            <JobVisual
              uc={
                modelGoster && live.pack
                  ? {
                      pack: live.pack.pack,
                      yz: live.pack.yz,
                      ornek: canliOrnek,
                      katmanIdx: packLayerIndex,
                      bitti: isFinished,
                      toolColors,
                    }
                  : null
              }
              plateSrc={job.plateThumbnail}
              ratio={framePick.ratio}
              images={jobImageCandidates(job, live.thumbnail)}
              productName={job.productName}
              accent={accent}
              badge={preparing ? null : layerBadgeText(layerCurrent, job.layerTotal)}
              reduceMotion={reduceMotion}
              stage={showStage && bedFrame ? { pack: live.pack, layerIndex: packLayerIndex, intra, dot, frame: bedFrame } : null}
              // MADDE 11: model dosyası varsa görsel tıklanabilir → 3B izleyici (yoksa ölü tık yok)
              onOpen3d={viewer ? () => setViewerSnap({ ...viewer, name: job.productName || printer.name }) : null}
            />
            <div className="flex-1 min-w-0 space-y-2">
              <p className="text-sm font-medium leading-snug line-clamp-2">{job.productName}</p>
              {/* MADDE 12: yüklü filamentler — bu baskıda kullanılanlar vurgulu */}
              <SlotStrip chips={slotChips} onSec={renkSec} />
              <CardBadges printer={printer} speedView={speedView} />
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
                {printingNow && (printer.raporYasiSn ?? 0) > 30 && (
                  <span className="inline-flex items-center gap-1 font-medium text-[#C9D2F2] motion-safe:animate-in motion-safe:fade-in duration-300" title="Yazıcı bir süredir yeni bilgi göndermiyor">
                    <WifiOff className="h-3.5 w-3.5 text-[#A9AEFF]" /> bilgi {formatRemaining(printer.raporYasiSn ?? 0)} önce
                  </span>
                )}
                {!preparing && isPrinting && <GecenSure baslangic={job.startedAt} />}
                {/* Dilimleyicinin bildirdiği TOPLAM ağırlık — "şimdiye kadar harcanan" sanılmasın. */}
                {job.filamentGrams != null && job.filamentGrams > 0 && (
                  <span className="inline-flex items-center gap-1"><Weight className="h-3.5 w-3.5" /> toplam {Math.round(job.filamentGrams)} g</span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <TempStrip temps={printer.temps} />
                {/* MADDE 2: ısınma artık bilgileri gizlemez — küçük bir çip */}
                {stage.heatingChip && (
                  <span className="inline-flex items-center gap-1 text-[11px] font-medium motion-safe:animate-in motion-safe:fade-in duration-300" style={{ color: "var(--panel-amber)" }}>
                    <Flame className="h-3 w-3 motion-safe:animate-pulse" /> Isınıyor
                  </span>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-3.5 py-2">
            <div className="flex items-center justify-center h-28 w-28 shrink-0 rounded-xl border border-dashed bg-muted/30">
              <Box className="h-9 w-9 text-muted-foreground/30" />
            </div>
            <div className="flex-1 min-w-0 text-sm text-muted-foreground">
              <p className="font-medium text-foreground/70">{iptalEdildi ? "İptal edildi" : isError ? "Hata" : "Hazır"}</p>
              <p className="text-xs mt-0.5">{iptalEdildi ? "Tablayı boşaltıp yeni baskı başlatabilirsin." : isError ? "Yazıcıda bir sorun var." : "Baskı bekleniyor…"}</p>
              <SlotStrip chips={slotChips} className="mt-2" onSec={renkSec} />
              <CardBadges printer={printer} speedView={speedView} className="mt-2" />
              <div className="flex flex-wrap items-center gap-1.5 mt-2">
                <TempStrip temps={printer.temps} />
              </div>
            </div>
          </div>
        )}

        {/* Progress — HAZIRLIKTA belirsiz bar + "hazırlanıyor" (çöp %/ETA gösterme); gerçek baskıda %/ETA */}
        {job && !offline && (
          <div className="space-y-1.5">
            <div className="relative h-2.5 w-full overflow-hidden rounded-full bg-white/[0.06]">
              {preparing ? (
                reduceMotion
                  ? <div className="absolute inset-y-0 left-0 h-full w-1/4 rounded-full" style={{ background: sv.color, opacity: 0.6 }} />
                  : <div className="absolute inset-y-0 h-full w-1/3 rounded-full" style={{ background: sv.color, animation: "indeterminate-bar 1.8s ease-in-out infinite" }} />
              ) : (
                <div
                  className="h-full rounded-full relative overflow-hidden transition-[width] duration-1000 ease-linear"
                  style={{
                    // Dolgu da DURUM rengini taşır — kimlik rengi kartın üst çizgisinde kalır.
                    width: `${pct}%`,
                    background: `linear-gradient(90deg, ${sv.soft}, ${sv.color})`,
                  }}
                >
                  {isPrinting && !reduceMotion && <div className="absolute inset-0" style={{ background: "linear-gradient(90deg, transparent, rgba(255,255,255,0.5), transparent)", animation: "printer-shimmer 1.6s linear infinite" }} />}
                </div>
              )}
            </div>
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
              {preparing ? (
                <>
                  <span className="font-semibold text-sm inline-flex items-center gap-1.5" style={{ color: sv.color }}>
                    {/* MADDE 21(e): hareket azaltılmışsa dönme YOK. */}
                    <Loader2 className={"h-3.5 w-3.5 animate-spin"} /> Baskıya hazırlanıyor…
                  </span>
                  <span className="text-muted-foreground inline-flex items-center gap-1">
                    {heating ? <><Flame className="h-3.5 w-3.5" style={{ color: "var(--panel-amber)" }} /> ısınıyor</> : "yerleşiyor"}
                    {isPrinting && <GecenSure baslangic={job.startedAt} hazirlik />}
                  </span>
                </>
              ) : (
                <>
                  <span className="font-bold text-sm shrink-0" style={{ color: sv.color }}>
                    {isFinished ? "Tamamlandı 🎉" : <>%<AnimatedNumber value={pct} durationMs={800} /></>}
                  </span>
                  {/* MADDE 1: kalan süre bilinmiyorsa "—"; bitiş saati AYNI kalan süreden üretilir. */}
                  <KalanSure job={job} status={status} pauseReason={pauseReason} />
                </>
              )}
            </div>
          </div>
        )}

        {/* Kontroller — sadece gerçek + çevrimiçi yazıcılarda */}
        {isReal && online && (
          <div className="pt-3 mt-1 border-t border-white/[0.06] space-y-2">
            {/* Birincil eylemler */}
            <div className="flex items-center gap-1.5 flex-wrap">
              {/* MADDE 6: duraklamışken düğme "Devam et" der; uygun olmayan yön ETKİSİZ. */}
              {(isPrinting || isPaused) && (
                <Button
                  size="sm" variant="outline" className={cn("h-7 gap-1 text-xs min-w-[6.5rem]", KART_DUGME)}
                  disabled={busy || !(transport.canPause || transport.canResume)}
                  onClick={() => onCommand({ id: printer.id, action: transport.canResume ? "resume" : "pause" })}
                  title={transport.canResume ? "Baskıya devam et" : "Baskıyı duraklat"}
                >
                  {pending === "pause" || pending === "resume" ? (
                    <><Loader2 className="h-3.5 w-3.5 animate-spin" /> {PENDING_LABEL[pending]}</>
                  ) : transport.canResume ? (
                    <><Play className="h-3.5 w-3.5" /> Devam et</>
                  ) : (
                    <><Pause className="h-3.5 w-3.5" /> Duraklat</>
                  )}
                </Button>
              )}
              {transport.canStart && (
                <Button size="sm" variant="outline" className={cn("h-7 gap-1 text-xs", KART_DUGME)} disabled={busy} onClick={onStart}>
                  <Play className="h-3.5 w-3.5" /> Baskı Başlat
                </Button>
              )}

              {/* MADDE 10 — hız: serbest sayı girişi YOK, yalnız komşu kademeler */}
              {speedView && (
                <SpeedControl
                  view={speedView}
                  busy={busy}
                  pending={pending === "speed"}
                  onPick={(v) =>
                    onCommand(
                      speedView.kind === "level"
                        ? { id: printer.id, action: "speed", speedLevel: v }
                        : { id: printer.id, action: "speed", speedPercent: v },
                    )
                  }
                />
              )}

              {/* MADDE 16 — ışık */}
              {printer.caps.light && (
                <LightControl
                  light={printer.light}
                  busy={busy}
                  pending={pending === "light"}
                  accent={accent}
                  onToggle={(next) => onCommand({ id: printer.id, action: "light", light: next })}
                />
              )}

              {/* FİLAMENT (Bambu): kafayı boşalt ya da AMS'ten makara yükle. */}
              {printer.type === "bambu" && transport.canStart && (
                <FilamentBosaltButton disabled={busy} onAc={() => setPencere("makara")} />
              )}
              {transport.canStart && (
                <Button size="sm" variant="outline" className={cn("h-7 gap-1 text-xs", KART_DUGME)} disabled={busy} onClick={() => setPencere("isi")} title="Önceden ısıt ya da soğut">
                  <Flame className={cn("h-3.5 w-3.5 transition-colors", printer.isitmaBitis && "text-amber-500 motion-safe:animate-pulse")} /> {printer.isitmaBitis ? "Isınıyor" : "Isıt"}
                </Button>
              )}
              {printer.hataTemizlenir && transport.canStart && (
                <Button size="sm" variant="outline" className={cn("h-7 gap-1 text-xs", KART_DUGME)} disabled={busy} onClick={() => onCommand({ id: printer.id, action: "clearError" })} title="Yazıcının ekranındaki uyarıyı kapat">
                  {pending === "clearError" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />} Uyarıyı kapat
                </Button>
              )}

              {/* KAMERA — yalnız gerçekten kamerası olan yazıcıda çizilir. */}
              <CameraButton printerId={printer.id} online={printer.online} onAc={() => setPencere("kamera")} />

              {/* FİLAMENT — U1'de boşalt / renk değiştir. Baskı sürerken seçilen kafalar bitince boşalır. */}
              {printer.brand === "snapmaker" && (transport.canStart || isPrinting || isPaused) && (
                <FilamentBosaltButton disabled={busy} onAc={() => setPencere("bosalt")} />
              )}

              {/* MADDE 17 — katmanda duraklat.
                  Kurulu duraklatma yazıcıda BASKIDAN BAĞIMSIZ kalıcı: baskı bitse de, katman
                  toplamı okunamasa da KALDIRILABİLMELİ (yoksa sonraki baskı yarıda duruyordu). */}
              {printer.caps.pauseAtLayer && (isPrinting || isPaused || printer.pauseAtLayer != null) && (
                <PauseAtLayerControl
                  range={layerRange}
                  current={printer.pauseAtLayer}
                  busy={busy}
                  pending={pending === "pauseAtLayer"}
                  onAc={() => setPencere("katman")}
                />
              )}

              {/* PARÇA İPTALİ — baskı sürerken HER ZAMAN görünür; kullanılamıyorsa sönük
                  ve nedenini söyler. Eskiden hiç çizilmiyordu ve özellik "sadece bir
                  yazıcıda var" gibi görünüyordu; oysa üç Moonraker yazıcının üçü de
                  destekliyor, eksik olan dilimleyicinin nesne etiketi. */}
              {(isPrinting || isPaused) && bedFrame && (() => {
                const pd = parcaIptalDurumu({
                  tip: printer.type,
                  basiyor: isPrinting || isPaused,
                  parcaVar: !!printer.parts,
                });
                // Sıradaki (yazıcı basmaya geçince gidecek) ve yazıcının atlamadığı iptaller düğmede de görünsün.
                const siradaki = printer.parts?.pending?.length ?? 0;
                const atlanmayan = (printer.parts?.failed?.length ?? 0) + (printer.parts?.unconfirmed?.length ?? 0);
                return (
                  <Button
                    size="sm" variant="outline" className={cn("h-7 gap-1 text-xs", KART_DUGME)}
                    disabled={busy || !pd.acik}
                    title={atlanmayan ? `${atlanmayan} parça atlanamadı` : siradaki ? `${siradaki} parça sırada` : pd.ipucu}
                    onClick={() => pd.acik && setPartPicker(true)}
                  >
                    <Scissors className="h-3.5 w-3.5" /> Parça seç
                    {atlanmayan > 0 ? (
                      <span className="ml-0.5 inline-flex items-center gap-0.5 rounded-full bg-destructive/15 px-1.5 text-[10px] font-semibold text-destructive motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-75 duration-300">
                        <AlertTriangle className="h-2.5 w-2.5" />{atlanmayan}
                      </span>
                    ) : siradaki > 0 ? (
                      <span
                        className="ml-0.5 inline-flex items-center gap-0.5 rounded-full px-1.5 text-[10px] font-semibold motion-safe:animate-in motion-safe:fade-in motion-safe:zoom-in-75 duration-300"
                        style={{ color: "var(--status-paused)", backgroundColor: "var(--status-paused-soft)" }}
                      >
                        <Clock className="h-2.5 w-2.5 motion-safe:animate-pulse" />{siradaki}
                      </span>
                    ) : null}
                  </Button>
                );
              })()}
            </div>

            {/* İkincil satır — yıkıcı eylem AYRI ve sağda, yanlış tıklama uzağında */}
            {((job && !printer.matchedProductId) || transport.canCancel) && (
              <div className="flex items-center gap-2">
                {/* Eşleştirme düğmesi YALNIZ eşleşme yokken. Eşleşen baskıda "Ürünü değiştir"
                    hiç kullanılmıyordu; eşleştirme akışının kendisi (onMatch) yerinde duruyor. */}
                {job && !printer.matchedProductId && (
                  <Button size="sm" variant="ghost" className="h-7 gap-1 text-xs" onClick={onMatch} title="Bu baskı hangi ürüne ait?">
                    <Link2 className="h-3.5 w-3.5" />
                    Ürünle eşleştir
                  </Button>
                )}
                {transport.canCancel && (
                  <div className="ml-auto pl-3 border-l border-border/50">
                    <Button
                      size="sm" variant="ghost"
                      className="h-7 gap-1 rounded-lg text-xs text-rose-400 hover:text-rose-300 hover:bg-rose-500/10 active:scale-[0.97]"
                      disabled={busy} onClick={onCancel}
                    >
                      {pending === "cancel"
                        ? <><Loader2 className="h-3.5 w-3.5 animate-spin" /> {PENDING_LABEL.cancel}</>
                        : <><Ban className="h-3.5 w-3.5" /> Baskıyı iptal et</>}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Yazıcı yerel depolaması: doluluk barı + temizleme (tıkla → dosya listesi) */}
        {isReal && online && <PrinterStorageStrip printerId={printer.id} accent={accent} activeFile={printer.currentFilename} />}
      </CardContent>

      {pencere === "kamera" && (
        <CameraDialog printerId={printer.id} printerName={printer.name} onClose={() => setPencere(null)} />
      )}
      {pencere === "bosalt" && (
        <FilamentBosaltDialog printerId={printer.id} printerName={printer.name} basiyor={isPrinting || isPaused} onClose={() => setPencere(null)} />
      )}
      {pencere === "makara" && (
        <BambuMakaraDialog
          printerId={printer.id} printerName={printer.name} kafadaki={printer.kafadakiMakara ?? null}
          kafadaFilament={!!printer.kafadaFilament} onClose={() => setPencere(null)}
        />
      )}
      {pencere === "isi" && (
        <SicaklikDialog
          printerName={printer.name} temps={printer.temps} meskul={pending === "temp"}
          onUygula={(isi) => { onCommand({ id: printer.id, action: "temp", ...isi }); setPencere(null); }}
          onClose={() => setPencere(null)}
        />
      )}
      {pencere === "katman" && (
        <KatmanDuraklatPenceresi
          range={layerRange}
          current={printer.pauseAtLayer}
          busy={busy}
          onSet={(layer) => onCommand({ id: printer.id, action: "pauseAtLayer", layer })}
          onClose={() => setPencere(null)}
        />
      )}
      <BaglantiTestiPenceresi test={baglantiTesti} />

      {renkCipi && (
        <FilamentRenkDialog
          printerId={printer.id}
          printerName={printer.name}
          isBambu={printer.type === "bambu"}
          slot={renkCipi.slot}
          mevcut={{ color: renkCipi.color, type: renkCipi.type }}
          etiket={renkCipi.etiket ? { uid: renkCipi.etiket.uid, yeni: renkCipi.etiket.durum === "yeni" } : undefined}
          onClose={() => setRenkCipi(null)}
        />
      )}

      {partPicker && printer.parts && bedFrame && (
        <PartCancelDialog
          key={printer.parts.jobKey ?? printer.currentFilename}
          printerId={printer.id}
          frame={bedFrame}
          currentName={printer.parts.current}
          panelJobKey={printer.parts.jobKey}
          pack={live.pack?.pack}
          excluded={printer.parts.excluded}
          pending={printer.parts.pending}
          failed={printer.parts.failed}
          unconfirmed={printer.parts.unconfirmed}
          onClose={() => setPartPicker(false)}
          fetchParts={fetchParts}
          // Bambu'da atlanan parça geri getirilemiyor — "Geri al" gösterilmez.
          geriAlinabilir={printer.type !== "bambu"}
          model3d={viewer}
          katmanIdx={packLayerIndex}
          toolColors={toolColors}
          reduceMotion={reduceMotion}
          onExclude={async (names, jobKey) => {
            const r = await fetch(`/api/printers/${printer.id}/action`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "excludeObject", objectNames: names, jobKey }),
            });
            const j = await r.json().catch(() => ({}));
            kartQc.invalidateQueries({ queryKey: ["printers"] });
            if (!r.ok) throw new Error(j.error || "Parça iptal edilemedi.");
            if (!Array.isArray(j.results)) throw new Error("İptal doğrulanamadı. Yazıcıyı kontrol et.");
            return j.results;
          }}
          onUndo={async (name: string, jobKey?: string) => {
            const r = await fetch(`/api/printers/${printer.id}/action`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ action: "unexcludeObject", objectName: name, jobKey }),
            });
            if (!r.ok) throw new Error("Geri alınamadı.");
            kartQc.invalidateQueries({ queryKey: ["printers"] });
          }}
        />
      )}

      {viewerSnap && (
        <GcodeViewerDialog
          fileId={viewerSnap.fileId}
          cacheKey={viewerSnap.cacheKey}
          name={viewerSnap.name}
          liveLayer={layerCurrent}
          canliOrnek={canliOrnek}
          toolColors={toolColors}
          onClose={() => setViewerSnap(null)}
        />
      )}
    </Card>
  );
}

// ── Kart rozetleri: hız / katman duraklatması / gözetim ────────────────────

function CardBadges({ printer, speedView, className }: { printer: PanelPrinter; speedView: SpeedView | null; className?: string }) {
  const items: { key: string; icon: React.ElementType; text: string }[] = [];
  // Hız rozeti YALNIZ varsayılan dışındayken: Moonraker hızı boştayken de bildirdiği için
  // "Hız %100" dört kartta da hiç değişmeden durup gerçek rozetleri bastırıyordu.
  // Etiket artık bir sözcük ("Çok hızlı"); başına "Hız" eklemek "Hız Çok hızlı" oluyordu.
  // Ham yüzde durumunda ("%137") sözcük olmadığı için "Hız" öneki korunur.
  if (speedView && !speedView.atDefault) {
    const t = speedView.label;
    items.push({ key: "speed", icon: Gauge, text: t.startsWith("%") ? `Hız ${t}` : t });
  }
  if (printer.pauseAtLayer != null) items.push({ key: "layer", icon: Layers, text: `${printer.pauseAtLayer}. katmanda duracak` });
  // MADDE 22 — yalnız Snapmaker U1
  if (printer.defectWatch?.enabled) items.push({ key: "watch", icon: Eye, text: "Gözetim açık" });
  if (items.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap items-center gap-1", className)}>
      {items.map((it) => (
        <span
          key={it.key}
          className="inline-flex items-center gap-1 rounded-full border border-border bg-muted/50 px-1.5 py-0.5 text-[10px] font-semibold text-foreground/75 tabular-nums motion-safe:animate-in motion-safe:fade-in duration-300"
        >
          <it.icon className="h-3 w-3 text-muted-foreground" />
          {it.text}
        </span>
      ))}
    </div>
  );
}

// ── Bağlantı testi ─────────────────────────────────────────────────────────
//
// "Yazıcıya ulaşılamadı" tek cümlesi üç ayrı durumu birden anlatıyordu: kutu ağda yok /
// kutu var ama yazılımı yanıt vermiyor / ikisi de çalışıyor ama isteğimiz düşüyor. Üçünün
// çaresi farklı. Test katman katman ilerler ve nerede koptuğunu gösterir.

interface TestAsamasi {
  ad: string;
  durum: "ok" | "hata" | "atlandi";
  sureMs: number;
  aciklama: string;
}
interface TestSonucu {
  asamalar: TestAsamasi[];
  sonuc: "calisiyor" | "yazilim-durmus" | "agda-yok" | "kismi";
  baslik: string;
  oneri: string;
}

/**
 * Bağlantı testi durumu KARTTA tutulur: düğme yalnız "ulaşılamadı" dalında çizilir; yazıcı geri
 * gelince o dal kalkıyor ve açık test penceresi de kapanıyordu.
 */
function useBaglantiTesti(printerId: string) {
  const [acik, setAcik] = useState(false);
  const [sonuc, setSonuc] = useState<TestSonucu | null>(null);
  const [calisiyor, setCalisiyor] = useState(false);

  const testEt = async () => {
    setCalisiyor(true);
    setSonuc(null);
    setAcik(true);
    try {
      const r = await fetch(`/api/printers/${printerId}/diagnose`, { method: "POST" });
      // Sunucu hata verirse gövde test sonucu değil ({ error }) — çizilirse ekran çöker.
      const j = (await r.json().catch(() => null)) as TestSonucu | null;
      if (!r.ok || !j || !Array.isArray(j.asamalar)) throw new Error("test");
      setSonuc(j);
    } catch {
      setSonuc({
        asamalar: [],
        sonuc: "agda-yok",
        baslik: "Test yapılamadı",
        oneri: "Uygulama yanıt vermedi.",
      });
    } finally {
      setCalisiyor(false);
    }
  };

  return { acik, setAcik, sonuc, calisiyor, testEt };
}
type BaglantiTesti = ReturnType<typeof useBaglantiTesti>;

function ConnectionTestButton({ test }: { test: BaglantiTesti }) {
  return (
    <Button
      size="sm" variant="outline" className={cn("h-7 gap-1.5 text-xs", KART_DUGME)}
      disabled={test.calisiyor}
      onClick={() => void test.testEt()}
    >
      {test.calisiyor
        ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
        : <Activity className="h-3.5 w-3.5" />}
      Bağlantıyı test et
    </Button>
  );
}

function BaglantiTestiPenceresi({ test }: { test: BaglantiTesti }) {
  const { acik, setAcik, sonuc, calisiyor } = test;
  const renk =
    sonuc?.sonuc === "calisiyor"
      ? "#34D399"
      : sonuc?.sonuc === "yazilim-durmus"
        ? "#A9AEFF"
        : "#FB7185";

  return (
    <>
      <Dialog open={acik} onOpenChange={(o) => !o && setAcik(false)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="text-base">Bağlantı testi</DialogTitle>
          </DialogHeader>

          {calisiyor && (
            <div className="py-6 text-center">
              <Loader2 className="h-5 w-5 mx-auto animate-spin text-muted-foreground" />
              <p className="text-xs text-muted-foreground mt-2">Yazıcı deneniyor…</p>
            </div>
          )}

          {sonuc && !calisiyor && (
            <div className="space-y-3">
              <div className="space-y-1.5">
                {sonuc.asamalar.map((a, i) => (
                  <div
                    key={a.ad}
                    className="flex items-center gap-2 text-sm motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-left-1"
                    style={{ animationDelay: `${i * 70}ms`, animationFillMode: "backwards" }}
                  >
                    {a.durum === "ok"
                      ? <Check className="h-4 w-4 shrink-0" style={{ color: "#34D399" }} />
                      : <X className="h-4 w-4 shrink-0 text-rose-400" />}
                    <span className="flex-1 min-w-0 truncate">{a.ad}</span>
                    <span className="text-xs text-muted-foreground tabular-nums shrink-0">
                      {a.aciklama} · {a.sureMs}ms
                    </span>
                  </div>
                ))}
              </div>

              <div
                className="rounded-lg border p-2.5"
                style={{ borderColor: `color-mix(in oklch, ${renk} 35%, var(--border))` }}
              >
                <p className="text-sm font-medium" style={{ color: renk }}>{sonuc.baslik}</p>
                <p className="text-xs text-muted-foreground mt-0.5">{sonuc.oneri}</p>
              </div>
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button variant="outline" size="sm" onClick={() => setAcik(false)}>Kapat</Button>
            <Button size="sm" disabled={calisiyor} onClick={() => void test.testEt()}>Yeniden test et</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

// ── Sıcaklık çipleri — nozul VE tabla aynı dilde ───────────────────────────
//
// Eskiden nozul ikonlu/renkliydi, tabla düz griydi; tablanın hedefe ulaşıp ulaşmadığı
// tek bakışta görünmüyordu. Artık ikisi de aynı çip: ikon + değer + hedef, renk duruma göre.
// Snapmaker U1'de dört kafanın hepsi ayrı çip olarak dizilir (aktif olan vurgulu).

/** Sıcaklığın DURUMU — renk buradan gelir. */
type TempPhase = "cold" | "heating" | "ready" | "cooling";

function tempPhase(temp: number, target: number): TempPhase {
  if (target > 0) return temp < target - 3 ? "heating" : "ready";
  return temp > 45 ? "cooling" : "cold";
}

const PHASE_COLOR: Record<TempPhase, string | undefined> = {
  heating: "#A9AEFF",
  ready: "#FB7185",
  cooling: "rgb(251 113 133 / 60%)",
  cold: undefined,
};

function TempChip({
  icon: Icon, label, temp, target, dim, active, title,
}: {
  icon: React.ElementType;
  label?: string;
  temp: number;
  target: number;
  dim?: boolean;
  /** Şu an basan kafa — halkayla işaretlenir (U1'de iki kafa aynı anda sıcak olabiliyor). */
  active?: boolean;
  title?: string;
}) {
  const phase = tempPhase(temp, target);
  const color = PHASE_COLOR[phase];
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center gap-1 rounded-full border border-white/[0.08] bg-white/[0.03] px-1.5 py-0.5",
        "text-[11px] font-medium tabular-nums transition-all duration-500",
        "motion-safe:animate-in motion-safe:fade-in",
        dim && "opacity-55",
        active && "ring-1 ring-current/45 font-semibold",
      )}
      style={color ? { color, borderColor: `color-mix(in oklch, ${color} 35%, var(--border))` } : undefined}
    >
      <Icon className={cn("h-3.5 w-3.5 shrink-0", phase === "heating" && "motion-safe:animate-pulse")} />
      {label && <span className="text-muted-foreground/80">{label}</span>}
      <AnimatedNumber value={temp} durationMs={500} />°
      {target > 0 && <span className="opacity-55">/ {target}</span>}
    </span>
  );
}

/** Kartın sıcaklık şeridi: kafa(lar) + tabla. */
function TempStrip({ temps }: { temps: PanelPrinter["temps"] }) {
  const heads = temps.nozzles ?? [];
  return (
    <>
      {heads.length > 1 ? (
        heads.map((n) => (
          <TempChip
            key={n.index}
            icon={Flame}
            label={`K${n.index + 1}`}
            temp={n.temp}
            target={n.target}
            dim={!n.active && n.target === 0 && n.temp <= 45}
            active={n.active}
            title={n.active ? `Kafa ${n.index + 1} — şu an basıyor` : `Kafa ${n.index + 1}`}
          />
        ))
      ) : (
        <TempChip icon={Flame} temp={temps.nozzle} target={temps.nozzleTarget} title="Nozul" />
      )}
      <TempChip icon={RectangleHorizontal} label="Tabla" temp={temps.bed} target={temps.bedTarget} title="Tabla" />
    </>
  );
}

// ── MADDE 10 — hız kademesi ────────────────────────────────────────────────

function SpeedControl({
  view, busy, pending, onPick,
}: { view: SpeedView; busy: boolean; pending: boolean; onPick: (value: number) => void }) {
  return (
    <div
      className="inline-flex items-center h-7 rounded-lg border border-white/[0.08] bg-white/[0.03] overflow-hidden"
      title={view.hint ? `Baskı hızı · ${view.hint}` : "Baskı hızı"}
    >
      <button
        className="h-full px-1.5 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-35 disabled:hover:bg-transparent transition-colors"
        disabled={busy || view.down == null}
        onClick={() => view.down != null && onPick(view.down)}
        aria-label="Hızı düşür"
      >
        <Minus className="h-3.5 w-3.5" />
      </button>
      {/* Beklerken de DEĞER görünür kalır: eskiden etiket tamamen dönen ikonla değişiyordu ve
          hareket azaltma açıkken ortada hareketsiz bir daireden başka bir şey kalmıyordu.
          Genişlik "Çok yavaş"a göre sabit — kademe değişince +/− düğmeleri yerinden oynamasın. */}
      <span className="px-1.5 text-xs font-semibold tabular-nums inline-flex items-center gap-1 min-w-[6rem] justify-center whitespace-nowrap">
        {pending
          ? <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />
          : <Gauge className="h-3.5 w-3.5 text-muted-foreground" />}
        {view.label}
      </span>
      <button
        className="h-full px-1.5 text-muted-foreground hover:text-foreground hover:bg-muted disabled:opacity-35 disabled:hover:bg-transparent transition-colors"
        disabled={busy || view.up == null}
        onClick={() => view.up != null && onPick(view.up)}
        aria-label="Hızı artır"
      >
        <Plus className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

// ── MADDE 16 — ışık ────────────────────────────────────────────────────────

function LightControl({
  light, busy, pending, accent, onToggle,
}: {
  light: PanelPrinter["light"]; busy: boolean; pending: boolean; accent: string;
  onToggle: (next: boolean | "toggle") => void;
}) {
  // Durumu okunamayan modelde (Neptune 4 Plus) açık/kapalı GÖSTERGESİ ÇİZİLMEZ — tek "değiştir".
  const on = light.readable ? light.on === true : null;
  return (
    <Button
      size="sm" variant="outline" className={cn("h-7 gap-1 text-xs", KART_DUGME)}
      disabled={busy}
      onClick={() => onToggle(light.readable ? !on : "toggle")}
      title={light.readable ? (on ? "Işığı kapat" : "Işığı aç") : "Işığı değiştir"}
    >
      {pending
        ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
        : <Lightbulb className="h-3.5 w-3.5 transition-colors" style={on ? { color: accent } : undefined} />}
      {light.readable ? (on ? "Işık açık" : "Işık kapalı") : "Işığı değiştir"}
    </Button>
  );
}

// ── KAMERA ─────────────────────────────────────────────────────────────────

/**
 * Kamera düğmesi + canlı pencere.
 *
 * Düğme YALNIZ kamerası olan yazıcıda çizilir: Bambu'da erişim kodu varsa, Moonraker'da ise
 * yazıcıya sorulup öğrenilir (U1'de kamera servisi baskı yokken kapalı olabiliyor — o zaman
 * düğme hiç görünmez, tıklayıp boş pencere açmaktansa hiç göstermemek dürüst olanı).
 *
 * Ağır pencere dinamik yükleniyor: kamera açılmadıkça hiçbir maliyeti yok.
 */
const CameraDialog = dynamic(
  () => import("@/components/printers/CameraDialog").then((m) => m.CameraDialog),
  { ssr: false },
);

const FilamentBosaltDialog = dynamic(
  () => import("@/components/printers/FilamentBosaltDialog").then((m) => m.FilamentBosaltDialog),
  { ssr: false },
);
const BambuMakaraDialog = dynamic(
  () => import("@/components/printers/BambuMakaraDialog").then((m) => m.BambuMakaraDialog),
  { ssr: false },
);
const SicaklikDialog = dynamic(
  () => import("@/components/printers/SicaklikDialog").then((m) => m.SicaklikDialog),
  { ssr: false },
);
const FilamentRenkDialog = dynamic(
  () => import("@/components/printers/FilamentRenkDialog").then((m) => m.FilamentRenkDialog),
  { ssr: false },
);

function FilamentBosaltButton({ disabled, onAc }: { disabled?: boolean; onAc: () => void }) {
  return (
    <Button
      size="sm" variant="outline" className={cn("h-7 gap-1 text-xs", KART_DUGME)}
      disabled={disabled}
      onClick={onAc}
      title="Filament boşalt ya da renk değiştir"
    >
      <Repeat2 className="h-3.5 w-3.5" /> Filament
    </Button>
  );
}

const MAKARA_ADIM: Record<NonNullable<PanelPrinter["makaraIsi"]>["adim"], string> = {
  bekliyor: "başlıyor", isiniyor: "ısınıyor", kesiliyor: "kesiliyor", cekiliyor: "geri çekiliyor",
  suruluyor: "sürülüyor", temizleniyor: "temizleniyor", konum: "hazırlanıyor",
};
/** Bambu boşalt/yükle işi — pencere kapalıyken. */
function MakaraSeridi({ is, accent, printerId, onAc }: {
  is: NonNullable<PanelPrinter["makaraIsi"]>; accent: string; printerId: string; onAc: () => void;
}) {
  const qc = useQueryClient();
  const suruyor = is.durum === "suruyor";
  const hata = is.durum === "hata";
  return (
    <div className={cn("flex items-center gap-2 rounded-lg border px-3 py-2 text-xs motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 duration-300",
      hata ? "border-destructive/45 bg-destructive/10 text-destructive" : "border-primary/30 bg-primary/[0.06]")}>
      {suruyor ? <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" style={{ color: accent }} />
        : hata ? <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> : <Check className="h-3.5 w-3.5 shrink-0 text-emerald-500 motion-safe:animate-in motion-safe:zoom-in-50" />}
      <button type="button" onClick={onAc} disabled={!suruyor} className="min-w-0 truncate text-left font-semibold enabled:hover:underline">
        {suruyor ? `${is.hedef == null ? "Filament boşaltılıyor" : `${is.hedef + 1}. makara yükleniyor`} · ${MAKARA_ADIM[is.adim]}`
          : hata ? is.mesaj : is.hedef == null ? "Filament boşaltıldı" : `${is.hedef + 1}. makara yüklendi`}
      </button>
      {!suruyor && (
        <button type="button" aria-label="Kapat" title="Kapat"
          onClick={() => void fetch(`/api/printers/${printerId}/makara`, { method: "DELETE" }).catch(() => {}).then(() => qc.invalidateQueries({ queryKey: ["printers"] }))}
          className="ml-auto shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground active:scale-90">
          <X className="h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

/** Birkaç yazıcıya aynı anda komut. Yalnız komutun uyduğu yazıcılara gider; sayısı yanında yazar. */
function TopluMenu({ printers, mesgul, onCommand }: {
  printers: PanelPrinter[]; mesgul: (id: string) => boolean; onCommand: (v: ActionVars) => void;
}) {
  const uygun = (f: (p: PanelPrinter) => boolean) => printers.filter((p) => p.online && !mesgul(p.id) && f(p));
  const basan = uygun((p) => p.status === "printing");
  const duran = uygun((p) => p.status === "paused");
  const bosta = uygun((p) => transportControls(p).canStart);
  const acik = uygun((p) => p.light.readable && p.light.on === true);
  const kapali = uygun((p) => p.light.readable && p.light.on === false);
  const sicak = bosta.filter((p) => p.isitmaBitis || p.temps.bedTarget > 0 || p.temps.nozzleTarget > 0);
  const satirlar: { ad: string; ikon: typeof Pause; liste: PanelPrinter[]; komut: (p: PanelPrinter) => ActionVars }[] = [
    { ad: "Hepsini duraklat", ikon: Pause, liste: basan, komut: (p) => ({ id: p.id, action: "pause" }) },
    { ad: "Hepsine devam et", ikon: Play, liste: duran, komut: (p) => ({ id: p.id, action: "resume" }) },
    { ad: "Işıkları aç", ikon: Lightbulb, liste: kapali, komut: (p) => ({ id: p.id, action: "light", light: true }) },
    { ad: "Işıkları kapat", ikon: Lightbulb, liste: acik, komut: (p) => ({ id: p.id, action: "light", light: false }) },
    { ad: "Boştakileri PLA için ısıt", ikon: Flame, liste: bosta, komut: (p) => ({ id: p.id, action: "temp", tabla: 60, nozul: 150 }) },
    { ad: "Isınanları soğut", ikon: Snowflake, liste: sicak, komut: (p) => ({ id: p.id, action: "temp", tabla: 0, nozul: 0 }) },
  ];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="outline" size="sm" className={UST_DUGME} />}>
        <Layers className="h-4 w-4" /> Toplu
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        {satirlar.map((s) => (
          <DropdownMenuItem key={s.ad} disabled={!s.liste.length} onClick={() => s.liste.forEach((p) => onCommand(s.komut(p)))}>
            <s.ikon className="h-4 w-4" /> {s.ad}
            <span className="ml-auto text-xs text-muted-foreground tabular-nums">{s.liste.length || ""}</span>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Pencere kapalıyken filament boşaltmanın durumu; dokununca ayrıntı açılır. */
function BosaltmaSeridi({ is, accent, printerId, onAc }: {
  is: NonNullable<PanelPrinter["bosaltma"]>; accent: string; printerId: string; onAc: () => void;
}) {
  const qc = useQueryClient();
  const suruyor = is.durum === "suruyor" || is.durum === "bekliyor";
  const hata = is.durum === "hata";
  const aktif = is.kafalar.find((k) => ["isiniyor", "cekiliyor", "yukleniyor"].includes(k.durum.asama));
  const elde = is.kafalar.filter((k) => k.durum.asama === "cikar" || k.durum.asama === "tak");
  const biten = is.kafalar.filter((k) => k.durum.asama === "bitti" || k.durum.asama === "yuklendi").length;
  const metin = is.durum === "bekliyor" && elde.length
    ? `Yeni makarayı tak: ${elde.map((k) => k.kafa + 1).join(", ")}. kafa`
    : suruyor ? `${aktif?.durum.asama === "yukleniyor" ? "Filament yükleniyor" : "Filament boşaltılıyor"}${aktif ? ` · ${aktif.kafa + 1}. kafa` : ""}`
    : hata ? is.mesaj
    : is.tur === "degistir" ? "Renk değişimi bitti" : biten ? "Filament boşaltıldı" : "Boşaltma durduruldu";
  const kapat = () => {
    void fetch(`/api/printers/${printerId}/filament`, { method: "DELETE" }).catch(() => {})
      .then(() => qc.invalidateQueries({ queryKey: ["printers"] }));
  };
  return (
    <div
      className={cn(
        "rounded-lg border px-3 py-2 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 duration-300",
        hata ? "border-destructive/45 bg-destructive/10" : "border-primary/30 bg-primary/[0.06]",
      )}
    >
      <div className="flex items-center gap-2 text-xs">
        {is.durum === "bekliyor" ? <Hand className="h-3.5 w-3.5 shrink-0 motion-safe:animate-bounce" style={{ color: "var(--status-paused)" }} />
          : suruyor ? <ArrowUpFromLine className="h-3.5 w-3.5 shrink-0 motion-safe:animate-pulse" style={{ color: accent }} />
          : hata ? <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-destructive" />
          : <Check className="h-3.5 w-3.5 shrink-0 text-emerald-500 motion-safe:animate-in motion-safe:zoom-in-50" />}
        <button
          type="button"
          onClick={onAc}
          disabled={!suruyor}
          className={cn("min-w-0 truncate text-left font-semibold enabled:hover:underline", hata && "text-destructive")}
        >
          {metin}
        </button>
        {suruyor ? <span className="ml-auto shrink-0 tabular-nums" style={{ color: accent }}>%{is.yuzde}</span> : (
          <button type="button" onClick={kapat} aria-label="Kapat" title="Kapat"
            className="ml-auto shrink-0 rounded p-0.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground active:scale-90">
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {suruyor && (
        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted">
          <div className="h-full rounded-full transition-[width] duration-[5000ms] ease-linear motion-reduce:transition-none"
            style={{ width: `${is.yuzde}%`, background: accent }} />
        </div>
      )}
    </div>
  );
}

function CameraButton({ printerId, online, onAc }: { printerId: string; online: boolean; onAc: () => void }) {
  const gizli = usePageHidden();
  const { data, isLoading } = useQuery({
    // `online` anahtarda: sayfa açılırken kapalı olan yazıcı açılınca kamera yeniden sorulur.
    // Eskiden tek sefer soruluyordu ve düğme gün boyu sönük kalabiliyordu.
    queryKey: ["camera-var", printerId, online],
    enabled: online && !gizli,
    queryFn: ({ signal }) => fetchJson<{ var: boolean; neden?: string | null; aktarim?: boolean }>(
      `/api/printers/${printerId}/camera?bilgi=1`, { signal },
    ),
    // Aktarım sırasında sunucu yazıcıyı yoklamaz. Bittiğinde düğme kendiliğinden açılır.
    refetchInterval: q => q.state.data?.aktarim ? 10_000 : false,
    // Kamera var/yok bilgisi sık değişmez; yazıcıyı boşuna yormayalım.
    staleTime: 5 * 60_000,
    retry: false,
  });

  /**
   * Düğme HER ZAMAN çizilir; kamera yoksa sönük durur ve üzerine gelince nedenini söyler.
   * (Kullanıcının isteği: "kamera butonu hep olmalı, baskı yokken inaktif olabilir.")
   * Yeri sabit kaldığı için kartlar arası geçişte düğmeler de zıplamıyor.
   */
  const kullanilabilir = online && data?.var === true;
  return (
    <Button
      size="sm" variant="outline" className={cn("h-7 gap-1 text-xs", KART_DUGME)}
      disabled={!kullanilabilir}
      onClick={onAc}
      title={!online ? "Yazıcı çevrimdışı" : kullanilabilir ? "Canlı kamera" : (data?.neden || "Kamera kontrol ediliyor…")}
    >
      {isLoading
        ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
        : <Camera className="h-3.5 w-3.5" />}
      Kamera
    </Button>
  );
}

// ── MADDE 17 — katmanda duraklat ───────────────────────────────────────────

function PauseAtLayerControl({
  range, current, busy, pending, onAc,
}: {
  range: LayerRange | null;
  current: number | null; busy: boolean; pending: boolean; onAc: () => void;
}) {
  // Kurulu duraklatmayı KALDIRMAK katman aralığı gerektirmez.
  const canOpen = !!range || current != null;
  return (
    <Button
      size="sm" variant="outline" className={cn("h-7 gap-1 text-xs", KART_DUGME)}
      disabled={busy || !canOpen} onClick={onAc}
      title={range ? "Seçilen katmanda duraklat" : current != null ? "Kurulu duraklatmayı kaldır" : "Katman bilgisi yok"}
    >
      {pending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Layers className="h-3.5 w-3.5" />}
      {current != null ? `${current}. katmanda dur` : "Katmanda duraklat"}
    </Button>
  );
}

/** Katmanda duraklat penceresi — kartta açılır (kontrol bloğu bir yoklamada sökülse de kapanmaz). */
function KatmanDuraklatPenceresi({
  range, current, busy, onSet, onClose,
}: {
  range: LayerRange | null;
  current: number | null; busy: boolean; onSet: (layer: number | null) => void; onClose: () => void;
}) {
  const [value, setValue] = useState(range?.suggested ?? 1);
  const setOpen = (acik: boolean) => { if (!acik) onClose(); };
  // Seçici açıkken baskı ilerliyor (`range.min` büyüyor). Değer render sırasında kırpılır ki
  // ekrandaki sayı ile kaydırıcının topuzu ayrılmasın ve sunucunun reddedeceği değer gönderilmesin.
  const safe = range ? clampLayerValue(value, range) : value;
  const canOpen = !!range || current != null;

  return (
    <>
      {canOpen && (
        <Dialog open onOpenChange={(o) => !o && setOpen(false)}>
          <DialogContent className="max-w-sm">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2 text-base">
                <Layers className="h-4 w-4 text-primary" /> Katmanda duraklat
              </DialogTitle>
            </DialogHeader>
            {range ? (
              <>
                <p className="text-xs text-muted-foreground">Baskı seçtiğin katmana gelince duracak.</p>
                <div className="flex items-baseline justify-center gap-1 py-1">
                  <span className="text-3xl font-bold tabular-nums">
                    <AnimatedNumber value={safe} durationMs={220} />
                  </span>
                  <span className="text-sm text-muted-foreground tabular-nums">/ {range.max}</span>
                </div>
                <input
                  type="range"
                  min={range.min}
                  max={range.max}
                  value={safe}
                  onChange={(e) => setValue(Number(e.target.value))}
                  className="w-full accent-[var(--panel-primary)]"
                />
                <div className="flex flex-wrap gap-1.5">
                  {/* GERÇEKTEN ekler (eskiden aralığın başına atıp değeri düşürüyordu). */}
                  {[5, 25, 100].map((step) => {
                    const target = layerStepTarget(safe, step, range);
                    return (
                      <Button
                        key={step} size="sm" variant="outline" className="h-7 text-xs"
                        disabled={target === safe}
                        onClick={() => setValue(target)}
                      >
                        +{step}
                      </Button>
                    );
                  })}
                  <Button
                    size="sm" variant="outline" className="h-7 text-xs"
                    disabled={safe === range.max}
                    onClick={() => setValue(range.max)}
                  >
                    Son katman
                  </Button>
                </div>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                Bu baskıda katman sayısı okunamıyor — kurulu duraklatmayı kaldırabilirsin.
              </p>
            )}
            <DialogFooter className="gap-2">
              {current != null && (
                // ⚠️ Kaldırmak için AÇIKÇA null gönderilir — alan hiç gönderilmezse sunucu reddeder.
                <Button variant="ghost" size="sm" className="mr-auto" disabled={busy} onClick={() => { onSet(null); setOpen(false); }}>
                  Duraklatmayı kaldır
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => setOpen(false)}>Vazgeç</Button>
              {range && (
                <Button size="sm" disabled={busy} onClick={() => { onSet(safe); setOpen(false); }}>Kur</Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

// ── Arka plan baskı: kartta yükleme/başlatma ilerlemesi + hata ──────────────
/** ["active-print", printerId] cache slot'unu REAKTİF oku (fetch YOK; startBackgroundPrint besler). */
function useActivePrint(printerId: string): ActivePrint | null {
  const { data } = useQuery<ActivePrint | null>({
    queryKey: activePrintKey(printerId),
    queryFn: () => null, // asla çağrılmaz (enabled:false); yalnız setQueryData ile güncellenir
    enabled: false,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  return data ?? null;
}

const AP_STAGE_LABEL: Record<string, string> = {
  download: "Buluttan indiriliyor",
  status: "Hazırlanıyor",
  pack: "Dosya sıkıştırılıyor",
  upload: "Yazıcıya yükleniyor",
  start: "Başlatılıyor",
  confirm: "Yazıcı onaylıyor",
  parts: "Seçilen parçalar iptal ediliyor",
};

/** Aktarımın kalan süresi — kısa: "~40 sn kaldı" / "~6 dk kaldı". */
function kalanKisa(sn: number): string {
  return sn < 60 ? `~${sn} sn kaldı` : `~${Math.round(sn / 60)} dk kaldı`;
}

function ActivePrintBanner({ ap, accent, printerId }: { ap: ActivePrint; accent: string; printerId: string }) {
  const qc = useQueryClient();
  const isErr = ap.stage === "error";
  const pct = typeof ap.pct === "number" ? Math.max(0, Math.min(100, Math.round(ap.pct))) : null;
  // MADDE 21(e): bu bantta dönen ikon ve belirsiz bar hareket ayarını hiç dinlemiyordu.
  const reduceMotion = usePrefersReducedMotion();
  return (
    <div
      className={cn(
        "rounded-lg border px-3 py-2 space-y-1.5 motion-safe:animate-in motion-safe:fade-in",
        isErr ? "border-destructive/45 bg-destructive/10" : "border-primary/30 bg-primary/[0.06]"
      )}
    >
      <div className="flex items-center gap-2 text-xs">
        {isErr ? <AlertTriangle className="h-3.5 w-3.5 text-destructive shrink-0" />
          : <Loader2 className={"h-3.5 w-3.5 shrink-0 animate-spin"} style={{ color: accent }} />}
        <span className={cn("font-semibold truncate", isErr && "text-destructive")}>{ap.label}</span>
        <span className="ml-auto tabular-nums shrink-0" style={{ color: isErr ? undefined : accent }}>
          {isErr ? (ap.belirsiz ? "kontrol et" : "başlatılamadı") : pct != null ? `${pct}%` : (AP_STAGE_LABEL[ap.stage] ?? "…")}
        </span>
        {isErr && (
          <button
            type="button"
            onClick={() => qc.setQueryData(activePrintKey(printerId), null)}
            className="shrink-0 rounded p-0.5 text-destructive/70 transition-colors hover:bg-destructive/15 hover:text-destructive active:scale-90"
            aria-label="Uyarıyı kapat"
            title="Kapat"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      {isErr ? (
        ap.belirsiz ? (
          <p className="text-[11px] text-destructive/90 leading-snug break-words">
            {ap.message || "Tekrar göndermeden önce yazıcıdaki işi kontrol et."}
          </p>
        ) : (
          <details>
            <summary className="cursor-pointer text-[11px] text-destructive/90">Ayrıntı</summary>
            <p className="mt-0.5 text-[11px] text-destructive/80 break-words">{ap.message}</p>
          </details>
        )
      ) : (
        <>
          <div className="relative h-1.5 w-full overflow-hidden rounded-full bg-muted">
            {pct != null ? (
              <div className="absolute inset-y-0 left-0 rounded-full transition-[width] duration-300" style={{ width: `${pct}%`, background: accent }} />
            ) : reduceMotion ? (
              <div className="absolute inset-y-0 left-0 h-full w-1/4 rounded-full" style={{ background: accent, opacity: 0.6 }} />
            ) : (
              <div className="absolute inset-y-0 h-full w-1/3 rounded-full" style={{ background: accent, animation: "indeterminate-bar 1.6s ease-in-out infinite" }} />
            )}
          </div>
          {ap.yeniden ? (
            <p className="text-[10px] font-medium text-amber-500 motion-safe:animate-in motion-safe:fade-in">
              Bağlantı koptu — yeniden deneniyor ({ap.yeniden.n}/{ap.yeniden.toplam})
            </p>
          ) : (
            <p className="text-[10px] text-muted-foreground tabular-nums">
              {AP_STAGE_LABEL[ap.stage] ?? "İşleniyor"}… · {ap.kalanSn != null ? kalanKisa(ap.kalanSn) : "bu arada başka işine bakabilirsin"}
            </p>
          )}
        </>
      )}
    </div>
  );
}

// ── Canlı 3B model: baskı kartında modelin canlı inşası ─────────────────────
interface PrintModelInfo {
  id: string;
  contentMd5: string | null;
  sizeBytes: number | null;
  /** Görselin KENDİSİ değil, var olup olmadığı — 285 KB'lık data-URL her yoklamada taşınıyordu. */
  thumbnailVar?: boolean;
}

/**
 * Kartın canlı çizimi için paket + yol zaman çizelgesi (görselleştirme modülü DİNAMİK yüklenir).
 * `layerAt`/`isBody` kartın küçük üstten görünümü (yedek) içindir.
 */
interface LivePack {
  pack: VizPack;
  yz: YolZamani;
  layerAt: (offsets: ArrayLike<number>, filePosition: number) => number;
  isBody: (feature: number) => boolean;
}

/**
 * Süren baskının modelini çöz → kompakt paketini yükle (önce cihazdaki önbellek, yoksa sunucu).
 * Yeniden yükleme gerekmez; var olan modellerde ve halihazırda süren baskılarda da çalışır.
 * Paket gelene dek `pack` null döner (kart dilimleyicinin görseline düşer).
 */
function useLiveBuildModel(
  printerId: string, filename: string | null, printing: boolean,
): {
  thumbnail: string | null;
  pack: LivePack | null;
  /** 3B izleyicinin ihtiyacı — model çözülmediyse null (kart tıklanamaz kalır). */
  viewer: { fileId: string; cacheKey: string } | null;
} {
  // 1) Baskı → model kaydı (dosya adından, hash-eki/uzantı toleranslı). Uzun cache: aynı iş boyu sabit.
  const modelQ = useQuery<{ model: PrintModelInfo | null }>({
    queryKey: ["print-model", printerId, filename],
    queryFn: () => fetchJson(`/api/printers/${printerId}/print-model?filename=${encodeURIComponent(filename || "")}`),
    enabled: printing && !!filename,
    staleTime: 10 * 60_000,
    retry: 1,
    refetchOnWindowFocus: false,
  });
  const model = modelQ.data?.model ?? null;
  const vizKey = model ? vizKeyForModel(model) : null;
  const paketAnahtari = model && vizKey ? `${model.id}|${vizKey}` : null;

  // 2) Paket. Sunucu ilk kez tarıyorsa (büyük dosya, eski biçim) birkaç saniye sürebilir →
  //    başarısız olursa artan aralıklarla yeniden denenir; bu sırada kart yedek görseli gösterir.
  const [livePack, setLivePack] = useState<{ key: string; value: LivePack } | null>(null);
  const pack = livePack?.key === paketAnahtari ? livePack.value : null;
  const modelId = model?.id ?? null;
  const kucukResimYok = model ? !model.thumbnailVar : false;
  // 3B kapalıyken paket hiç indirilmez/çözülmez (kart plaka görseline düşer).
  const ucAcik = useUcBoyutAcik();
  useEffect(() => {
    if (!ucAcik || !paketAnahtari || !vizKey || !modelId) return;
    let alive = true;
    let deneme = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const dene = async () => {
      try {
        const m = await vizPipe();
        const p = await m.loadVizPack(vizKey, modelId);
        const vp = await import("@/lib/gcode-viz/viz-pack");
        if (!alive) return;
        setLivePack({
          key: paketAnahtari,
          value: { pack: p, yz: vp.yolZamaniKur(p), layerAt: vp.layerAtBytePosition, isBody: vp.isBodyFeature },
        });
        // Dosyanın küçük resmi yoksa (kütüphane, ürün sayfası) arka planda KİBARCA üretilir.
        if (kucukResimYok) m.ensureVizAssets({ fileId: modelId, cacheKey: vizKey, thumbnailMissing: true });
      } catch {
        if (!alive) return;
        if (deneme++ < 6) timer = setTimeout(() => void dene(), Math.min(60_000, 4000 * 2 ** deneme));
      }
    };
    void dene();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [ucAcik, paketAnahtari, vizKey, modelId, kucukResimYok]);

  return {
    // Görselin URL'i — gövdeye gömülü data-URL yerine bir yıllık önbellekli uç.
    thumbnail: model?.thumbnailVar ? `/api/models/${model.id}/preview` : null,
    pack,
    viewer: model && vizKey ? { fileId: model.id, cacheKey: vizKey } : null,
  };
}

// ── Kart görseli: gerçek plaka + katman rozeti + canlı aşama ────────────────

interface StageProps {
  pack: LivePack | null;
  layerIndex: number | null;
  intra: number | null;
  dot: NozzleDot | null;
  frame: StageFrame;
}

/**
 * BASILAN KISIM AÇILIR — model alttan yukarı doğru renklenir.
 *
 * Görselin tamamı soluk duruyor; tamamlanan yüksekliğe kadar olan kısım tam renkli açılıyor
 * ve sınırda ince bir baskı düzlemi çizgisi duruyor. FDM alttan yukarı bastığı için açılım
 * yönü gerçeğe uyuyor. Oran değiştiğinde clip-path tween'liyor — kesme sıçramıyor.
 */
function BuildReveal({
  src, alt, ratio, accent, reduceMotion, onError,
}: {
  src: string;
  alt: string;
  ratio: number;
  accent: string;
  reduceMotion: boolean;
  /** Görsel yüklenemezse kart eski yola döner (kırık resim gösterme). */
  onError: () => void;
}) {
  const yuzde = Math.max(0, Math.min(100, ratio * 100));
  const basladi = yuzde > 0.5;
  const bitti = yuzde > 99.5;
  return (
    <>
      {/* Henüz basılmamış kısım — şeklin nereye gittiği görünsün diye soluk duruyor */}
      <img
        src={src}
        alt={alt}
        onError={onError}
        className="absolute inset-0 h-full w-full object-contain p-2 opacity-[0.22] saturate-0"
      />
      {/* Basılan kısım */}
      <div
        className={cn(
          "absolute inset-0",
          !reduceMotion && "transition-[clip-path] duration-700 ease-out",
        )}
        style={{ clipPath: `inset(${100 - yuzde}% 0 0 0)` }}
      >
        <img src={src} alt="" aria-hidden className="absolute inset-0 h-full w-full object-contain p-2" />
      </div>
      {/* Baskı düzlemi — nozulun bulunduğu yükseklik */}
      {basladi && !bitti && (
        <div
          className={cn(
            "absolute left-1 right-1 h-px",
            !reduceMotion && "transition-[bottom] duration-700 ease-out",
          )}
          style={{
            bottom: `${yuzde}%`,
            background: `linear-gradient(90deg, transparent, ${alpha(accent, 90)}, transparent)`,
            boxShadow: `0 0 8px ${alpha(accent, 60)}`,
          }}
        />
      )}
    </>
  );
}

/** Kartın canlı 3B girdisi (KartUcBoyut). */
interface KartUcGirdisi {
  pack: VizPack;
  yz: YolZamani;
  ornek: CanliOrnek | null;
  /** Ölçüm takip edilemezse kilitlenecek katman (0 tabanlı). */
  katmanIdx: number | null;
  /** Baskı bitti → tamamlanmış model döner. */
  bitti: boolean;
  toolColors?: (string | null | undefined)[];
}

function JobVisual({
  uc, plateSrc, ratio, images, productName, accent, badge, stage, reduceMotion, onOpen3d,
}: {
  /** Canlı 3B — varsa kartın görseli budur; hazır olana dek aşağıdaki yedek görünür. */
  uc: KartUcGirdisi | null;
  /** Slicer'ın kendi render'ı — 3B hazır olana dek (ya da WebGL yoksa) yedek görsel budur. */
  plateSrc: string | null;
  /** 0..1 — yedek görsel bu orana kadar alttan yukarı açılır. */
  ratio: number;
  /** Öncelik sırası — biri yüklenemezse sıradakine düşülür. */
  images: string[];
  productName: string;
  accent: string;
  badge: string | null;
  stage: StageProps | null;
  reduceMotion: boolean;
  /** MADDE 11: model dosyası varsa görsel 3B izleyiciyi açar; yoksa null (ölü tık yok). */
  onOpen3d?: (() => void) | null;
}) {
  // Önizleme üretilemeyen dosyalarda uç nokta boş döner; o kaynağı işaretleyip sıradakine düş.
  const [plateFailed, setPlateFailed] = useState<string | null>(null);
  const plateAday = plateSrc?.trim() || null;
  const plate = plateAday && plateAday !== plateFailed ? plateAday : null;

  /**
   * CANLI 3B ÖNCE (kullanıcı kararı, 23 Eyl 2026): dilimleyicinin resmi alttan düz bir maskeyle
   * açılıyordu; yassı parçada (takvim panosu) birkaç mm basılmışken resmin yarısı "basıldı"
   * görünüyordu. Resim artık yalnız 3B hazır olana dek ya da WebGL yoksa görünen YEDEK.
   * Durum paket kimliğine bağlı: başka bir baskıya geçince kendiliğinden sıfırlanır.
   */
  const [ucHazirPaket, setUcHazirPaket] = useState<VizPack | null>(null);
  const [ucHataPaket, setUcHataPaket] = useState<VizPack | null>(null);
  // Bağlam kaybı çoğu zaman GEÇİCİDİR (izleyici açılıp başka bağlamlar alındı). Eskiden o baskı
  // bitene kadar kart düz resme kilitleniyordu; artık 30 sn sonra 3B bir kez daha denenir. Aynı
  // paket ikinci kez düşerse resimde kalır (gerçekten WebGL yoksa döngüye girmesin).
  const ucYenidenDenendi = useRef<VizPack | null>(null);
  useEffect(() => {
    if (!ucHataPaket || ucYenidenDenendi.current === ucHataPaket) return;
    const t = setTimeout(() => {
      ucYenidenDenendi.current = ucHataPaket;
      setUcHataPaket(null);
    }, 30_000);
    return () => clearTimeout(t);
  }, [ucHataPaket]);
  const ucAcik = useUcBoyutAcik();
  const ucGoster = ucAcik && !!uc && ucHataPaket !== uc.pack;
  const ucHazir = ucGoster && ucHazirPaket === uc?.pack;

  const clickable = !!onOpen3d;
  const gecis = !reduceMotion && "transition-opacity duration-700 ease-out";
  return (
    <div
      className={cn(
        "group relative h-[168px] w-[168px] shrink-0 rounded-xl border overflow-hidden",
        clickable && "cursor-pointer transition-shadow hover:shadow-lg focus-within:ring-2 focus-within:ring-primary/50",
      )}
      style={{
        // Siyah filamentli şeffaf PNG koyu zeminde kaybolmasın: hafif açık zemin + ince kontur.
        background: "radial-gradient(ellipse at 50% 38%, oklch(0.95 0.02 265 / 15%), oklch(0.90 0.02 265 / 5%) 72%)",
        borderColor: alpha(accent, 26),
      }}
    >
      {/* Yedek görsel — canlı 3B hazır olunca söner */}
      <div className={cn("absolute inset-0", gecis, ucHazir ? "opacity-0" : "opacity-100")}>
        {plate ? (
          <BuildReveal
            src={plate}
            alt={productName}
            ratio={ratio}
            accent={accent}
            reduceMotion={reduceMotion}
            onError={() => setPlateFailed(plate)}
          />
        ) : (
          <FallbackImage
            candidates={images}
            alt={productName}
            className="absolute inset-0 h-full w-full object-contain p-2 motion-safe:animate-in motion-safe:fade-in duration-500"
            fallback={<VisualPlaceholder reduceMotion={reduceMotion} />}
          />
        )}
      </div>

      {ucGoster && uc && (
        <div className={cn("absolute inset-0", gecis, ucHazir ? "opacity-100" : "opacity-0")}>
          <KartUcBoyut
            pack={uc.pack}
            yz={uc.yz}
            ornek={uc.ornek}
            katmanIdx={uc.katmanIdx}
            bitti={uc.bitti}
            toolColors={uc.toolColors}
            reduceMotion={reduceMotion}
            onHazir={() => setUcHazirPaket(uc.pack)}
            onHata={() => setUcHataPaket(uc.pack)}
          />
        </div>
      )}

      {badge && (
        <span className="absolute left-1.5 top-1.5 z-10 rounded-md border bg-background/80 px-1.5 py-0.5 text-[10px] font-semibold tabular-nums backdrop-blur-sm motion-safe:animate-in motion-safe:fade-in duration-300">
          {badge}
        </span>
      )}
      {/* Küçük üstten görünüm yalnız yedek görseldeyken: canlı 3B nozulu zaten gösteriyor. */}
      {stage && !ucHazir && <LiveStageTile {...stage} accent={accent} reduceMotion={reduceMotion} />}

      {/* MADDE 11: tıklanabilirlik GÖRÜNSÜN — sağ üstte 3B rozeti, üstünde hafif örtü. */}
      {clickable && (
        <button
          type="button"
          onClick={onOpen3d ?? undefined}
          className="absolute inset-0 z-20 flex items-start justify-end p-1.5 outline-none"
          title="3B görünümü aç"
        >
          <span className="inline-flex items-center gap-1 rounded-md border bg-background/80 px-1.5 py-0.5 text-[10px] font-semibold backdrop-blur-sm opacity-70 transition-all group-hover:opacity-100 group-hover:bg-background/95 group-hover:scale-105">
            <Rotate3d className="h-3 w-3" /> 3B
          </span>
        </button>
      )}
    </div>
  );
}

/** Görsel yokken boş kutu değil, nefes alan bir yer tutucu. */
function VisualPlaceholder({ reduceMotion }: { reduceMotion: boolean }) {
  return (
    <div className="absolute inset-0 flex items-center justify-center overflow-hidden">
      <Box className="h-12 w-12 text-muted-foreground/25" />
      {!reduceMotion && (
        <div
          className="absolute inset-0"
          style={{ background: "linear-gradient(100deg, transparent 20%, rgba(255,255,255,0.07) 50%, transparent 80%)", animation: "printer-shimmer 2.6s linear infinite" }}
        />
      )}
    </div>
  );
}

/**
 * CANLI AŞAMA — o an basılan katmanın üstten görünümü ve nozulun tabladaki yeri.
 * Katman `job.layerCurrent`tan gelir; bayt konumu yalnız katman İÇİ ince oran için kullanılır
 * (hareket kuyruğu yüzünden gerçekte basılanın birkaç KB önündedir).
 */
function LiveStageTile({
  pack, layerIndex, intra, dot, frame, accent, reduceMotion,
}: StageProps & { accent: string; reduceMotion: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // Çerçeve her render'da yeni bir nesne olarak geliyor → bağımlılık olarak SAYILARINI kullan,
  // yoksa saniyelik tikte tuval boşuna yeniden çizilir.
  const { minX, maxX, minY, maxY } = frame;
  const aspect = maxY - minY > 0 ? (maxX - minX) / (maxY - minY) : 1;
  // Katman içi oran her yoklamada azıcık oynuyor; yeniden çizimi 20 kademeye indir.
  const intraStep = intra == null ? -1 : Math.round(intra * 20);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const box = canvas.getBoundingClientRect();
    const w = Math.max(1, Math.round(box.width));
    const h = Math.max(1, Math.round(box.height));
    const dpr = Math.min(2, typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1);
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!pack || layerIndex == null) return;
    drawLayerTopView(ctx, w, h, {
      pack: pack.pack, isBody: pack.isBody, layerIndex,
      intra: intraStep < 0 ? null : intraStep / 20,
      frame: { minX, maxX, minY, maxY }, accent,
    });
  }, [pack, layerIndex, intraStep, minX, maxX, minY, maxY, accent]);

  return (
    <div className="absolute bottom-1.5 right-1.5 h-[72px] w-[72px] rounded-md border bg-background/72 p-[3px] backdrop-blur-sm motion-safe:animate-in motion-safe:fade-in duration-300">
      <div className="relative h-full w-full flex items-center justify-center">
        <div
          className="relative rounded-[2px] border border-white/12"
          style={aspect >= 1 ? { width: "100%", aspectRatio: `${aspect}` } : { height: "100%", aspectRatio: `${aspect}` }}
        >
          <canvas ref={canvasRef} className="absolute inset-0 h-full w-full" />
          {dot && (
            <span
              className="absolute h-[5px] w-[5px] -ml-[2.5px] -mt-[2.5px] rounded-full"
              style={{
                left: `${dot.left * 100}%`,
                top: `${dot.top * 100}%`,
                background: dot.clamped ? "oklch(0.75 0 0 / 45%)" : accent,
                boxShadow: dot.clamped ? undefined : `0 0 6px 1.5px ${accent}`,
                transition: reduceMotion ? undefined : "left 900ms ease-out, top 900ms ease-out",
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

/** Katmanın XY yollarını mini tuvale çizer: basılan kısım parlak, kalanı soluk. */
function drawLayerTopView(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  o: { pack: VizPack; isBody: (f: number) => boolean; layerIndex: number; intra: number | null; frame: StageFrame; accent: string },
) {
  const { pack, frame } = o;
  const spanX = frame.maxX - frame.minX;
  const spanY = frame.maxY - frame.minY;
  if (!(spanX > 0) || !(spanY > 0)) return;
  const start = pack.layerPathStart[o.layerIndex];
  const end = pack.layerPathEnd[o.layerIndex];
  if (end == null || start == null || end <= start) return;
  const cut = o.intra == null ? end : start + Math.round((end - start) * clamp(o.intra, 0, 1));
  const px = (q: number) => ((pack.originX + q * pack.scaleXY) - frame.minX) / spanX * w;
  const py = (q: number) => (frame.maxY - (pack.originY + q * pack.scaleXY)) / spanY * h;

  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  // GERÇEK EKSTRÜZYON GENİŞLİĞİ. Eskiden sabit 0,8-1,1px kıl çizgi çiziliyordu; 58px'lik
  // karoda bu, parçanın kendisi değil makinenin yol karalamasıydı ("hareket çizgilerini
  // görüyoruz"). Vuruş gerçek şerit kalınlığına ölçeklenince komşu yollar birleşir ve
  // DOLU bir siluet çıkar. Küçük parçada (U1 gövdesi 13,8 mm) karoyu tamamen doldurmasın
  // diye üst sınır karo genişliğinin %9'u.
  const SERIT_MM = 0.42;
  const kalinlik = Math.min(w * 0.09, Math.max(1.6, (w / spanX) * SERIT_MM));
  // 0: henüz basılmayan yollar (hayalet) — 1: basılanlar (yazıcının kimlik renginde)
  for (const printedPass of [0, 1]) {
    ctx.beginPath();
    ctx.strokeStyle = printedPass ? o.accent : "oklch(0.85 0 0 / 14%)";
    ctx.lineWidth = printedPass ? kalinlik : Math.max(1, kalinlik * 0.55);
    for (let i = start; i < end; i++) {
      if (!o.isBody(pack.pathFeature[i])) continue;
      if ((i < cut ? 1 : 0) !== printedPass) continue;
      const first = pack.pathStart[i];
      const len = pack.pathLen[i];
      if (len < 2) continue;
      ctx.moveTo(px(pack.points[first * 2]), py(pack.points[first * 2 + 1]));
      for (let k = 1; k < len; k++) {
        ctx.lineTo(px(pack.points[(first + k) * 2]), py(pack.points[(first + k) * 2 + 1]));
      }
    }
    ctx.stroke();
  }
}

/**
 * MADDE 12 — yüklü filamentler. Renk tek sinyal değil: slot numarası da yazar.
 * `onSec` verilirse (yazıcı boştayken) dolu çipler tıklanır → rengi/türü değiştir.
 */
function SlotStrip({ chips, className, onSec }: { chips: SlotChip[]; className?: string; onSec?: (c: SlotChip) => void }) {
  if (chips.length === 0) return null;
  return (
    <div className={cn("flex flex-wrap items-center gap-1", className)}>
      {chips.map((c) => {
        const yeni = c.etiket?.durum === "yeni";
        const tiklanir = !!onSec && (!c.empty || !!c.etiket);
        return (
        <span
          key={c.slot}
          role={tiklanir ? "button" : undefined}
          tabIndex={tiklanir ? 0 : undefined}
          title={!tiklanir ? undefined : yeni ? "Yeni makara — tanıt" : c.etiket ? "Etiketli makara — değiştir" : "Rengini değiştir"}
          onClick={tiklanir ? () => onSec!(c) : undefined}
          onKeyDown={tiklanir ? (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSec!(c); } } : undefined}
          className={cn(
            "inline-flex items-center gap-1 rounded-full border py-0.5 pl-1 pr-1.5 text-[10px] font-semibold tabular-nums transition-[opacity,background-color,border-color,transform] duration-200",
            c.active || yeni ? "opacity-100" : "opacity-45",
            c.empty && !c.etiket ? "border-dashed text-muted-foreground" : "text-foreground/80",
            yeni && "border-primary/60 bg-primary/10 motion-safe:animate-pulse",
            tiklanir && "cursor-pointer hover:opacity-100 hover:border-primary/50 hover:bg-primary/10 active:scale-95",
          )}
        >
          <span
            className={cn("h-2.5 w-2.5 rounded-full border", c.empty && "border-dashed")}
            style={{ background: c.empty ? "transparent" : (c.color || "oklch(0.7 0 0)"), borderColor: "oklch(1 0 0 / 25%)" }}
          />
          {/* Yazıcının kendi ekranı ve AMS etiketleri 1'den başlıyor → GÖSTERİM 1 tabanlı.
              İç veri (renk dizisi, activeSlots, kafa indeksi) 0 tabanlı kalır. */}
          {slotLabel(c.slot)}
          {c.etiket && <Tag className={cn("h-2.5 w-2.5", yeni ? "text-primary" : "text-muted-foreground")} aria-hidden />}
          <span className={cn("font-normal", yeni ? "text-primary font-semibold" : "text-muted-foreground")}>
            {yeni ? "Tanıt" : c.empty ? "boş" : c.type}
          </span>
        </span>
        );
      })}
    </div>
  );
}

// ── Yazıcı yerel depolama: ince bar + temizleme dialogu ─────────────────────
interface PrinterStorageResp {
  kind: "moonraker" | "bambu";
  total: number | null;
  free: number | null;
  used: number | null;
  files: { name: string; size: number; modified: number | null }[];
  /** Bambu: kartın doluluğu gruplara ayrılmış (baskı dosyaları, kamera kayıtları, …). */
  parts?: { key: string; label: string; bytes: number }[];
  /** Bambu: kart boyutu (GB) — seçilen ya da kutudan çıkan; bilinmiyorsa null. */
  capacityGb?: number | null;
  /** Bambu: kartın boyutunu yazıcı bildirdi (kullanıcıya sorulmaz). */
  kartOkundu?: boolean;
  /** Bambu: boyut seçilmedi, kutudan çıkan kart varsayıldı. */
  kartVarsayildi?: boolean;
  /** Bambu: yazıcının kendi kamera kayıtları. */
  ipcam?: { count: number; bytes: number };
  /** Bambu: kamera her baskıyı kaydediyor mu; bilinmiyorsa null. */
  kayitAcik?: boolean | null;
}
function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1).replace(".", ",")} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(n / 1024))} KB`;
}
/**
 * Bambu kartı için ONDALIK birimler: kullanıcı kartı "32 GB" diye giriyor (üreticinin birimi).
 * İkili birimle gösterilirse "toplam 29,8 GB" çıkar ve dolu + boş, girilen sayıyı tutmaz.
 */
function fmtKart(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1).replace(".", ",")} GB`;
  if (n >= 1e6) return `${Math.round(n / 1e6)} MB`;
  return `${Math.max(1, Math.round(n / 1e3))} KB`;
}
interface SilmeYaniti { deleted: number; kalan: string[]; blockedActive?: boolean; keptActive?: boolean }
/** Yazıcıdan sil; yanıt satır satır gelir (dosyalar tek tek siliniyor), ilerleme `onIlerle`ye düşer. */
async function yazicidanSil(
  printerId: string, govde: { files: string[] } | { ipcam: "all" }, onIlerle: (biten: number, toplam: number) => void,
): Promise<SilmeYaniti> {
  const r = await fetch(`/api/printers/${printerId}/storage`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(govde),
  });
  if (!r.ok || !r.body) {
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error || "Silinemedi");
  }
  const okuyucu = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let tampon = "";
  let sonuc: SilmeYaniti | null = null;
  for (;;) {
    const { value, done } = await okuyucu.read();
    if (done) break;
    tampon += value;
    const satirlar = tampon.split("\n");
    tampon = satirlar.pop() ?? "";
    for (const s of satirlar) {
      if (!s.trim()) continue;
      const o = JSON.parse(s) as { biten?: number; toplam?: number; error?: string } & Partial<SilmeYaniti> & { ok?: boolean };
      if (o.error) throw new Error(o.error);
      if (o.ok) sonuc = { ...o, deleted: o.deleted ?? 0, kalan: o.kalan ?? [] };
      else if (o.toplam) onIlerle(o.biten ?? 0, o.toplam);
    }
  }
  if (!sonuc) throw new Error("Bağlantı koptu. Listeyi yenileyip kalanları kontrol et.");
  return sonuc;
}

/** Silme sürerken: kaçıncı dosyada, yüzde. */
function SilmeCubugu({ biten, toplam }: { biten: number; toplam: number }) {
  const yuzde = toplam ? Math.round((biten / toplam) * 100) : 0;
  return (
    <div role="status" className="space-y-1 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 duration-300">
      <div className="flex items-center justify-between text-[11px] tabular-nums">
        <span className="text-muted-foreground">Siliniyor · {biten} / {toplam}</span>
        <span className="font-semibold">%{yuzde}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-destructive transition-[width] duration-300 ease-out" style={{ width: `${yuzde}%` }} />
      </div>
    </div>
  );
}

/** Yazıcıya göre doğru birim. */
const depoBoyutu = (kind: PrinterStorageResp["kind"] | undefined, n: number) => (kind === "bambu" ? fmtKart(n) : fmtBytes(n));
/** A1'e takılan yaygın kart boyutları — tek dokunuşla seçilir. */
const KART_BOYUTLARI = [8, 16, 32, 64, 128, 256];

function PrinterStorageStrip({ printerId, accent, activeFile }: { printerId: string; accent: string; activeFile?: string | null }) {
  const [open, setOpen] = useState(false);
  const q = useQuery<PrinterStorageResp>({
    queryKey: ["printer-storage", printerId],
    queryFn: () => fetch(`/api/printers/${printerId}/storage`).then((r) => {
      if (!r.ok) throw new Error("Depolama okunamadı");
      return r.json();
    }),
    staleTime: 5 * 60_000, // depolama sık değişmez — sayfa başına bir okuma yeter
    retry: 1,
    refetchOnWindowFocus: false,
  });
  const st = q.data;
  const silme = useSilmeIsi(printerId);
  const filesBytes = useMemo(() => (st?.files ?? []).reduce((s, f) => s + f.size, 0), [st]);
  const pctUsed = st?.total && st.used != null ? Math.min(100, Math.round((st.used / st.total) * 100)) : null;
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="w-full flex items-center gap-2 pt-2.5 mt-1 border-t border-white/[0.06] text-[11px] text-muted-foreground hover:text-foreground transition-colors group"
        title="Yazıcı depolamasını görüntüle / temizle"
      >
        <HardDrive className="h-3.5 w-3.5 shrink-0" />
        {silme ? (
          <>
            <span className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
              <span
                className="absolute inset-y-0 left-0 rounded-full bg-destructive transition-[width] duration-300 ease-out"
                style={{ width: `${silme.toplam ? Math.round((silme.biten / silme.toplam) * 100) : 0}%` }}
              />
            </span>
            <span role="status" className="tabular-nums shrink-0">Siliniyor · {silme.biten} / {silme.toplam}</span>
          </>
        ) : q.isLoading ? (
          <Skeleton className="h-1.5 flex-1 rounded-full" />
        ) : q.isError || !st ? (
          <span className="flex-1 text-left">Depolama okunamadı</span>
        ) : pctUsed != null ? (
          <>
            <span className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
              <span
                className="absolute inset-y-0 left-0 rounded-full transition-[width] duration-700 ease-out"
                style={{
                  width: `${pctUsed}%`,
                  background: pctUsed >= 90 ? "#FB7185" : pctUsed >= 75 ? "#A9AEFF" : alpha(accent, 80),
                }}
              />
            </span>
            {/* Barla TUTARLI metin = boş yer (eski "kullanılan / toplam" kullanıcının o kadar dosyası
                varmış gibi görünüyordu; oysa doluluğun çoğu yazıcının kendi sistemi). */}
            <span className="tabular-nums shrink-0">{st.files.length} dosya · {depoBoyutu(st.kind, st.free!)} boş</span>
          </>
        ) : st.kind === "bambu" && st.used != null ? (
          // Kart boyutu girilmemiş: GERÇEK doluluk (kamera kayıtları dahil) + kısa yönlendirme.
          <span className="flex-1 text-left tabular-nums">
            {fmtKart(st.used)} dolu <span className="text-[#A9AEFF]">· kart boyutunu gir</span>
          </span>
        ) : (
          <span className="flex-1 text-left tabular-nums">{st.files.length} dosya · {fmtBytes(filesBytes)}</span>
        )}
        <ChevronRight className="h-3 w-3 shrink-0 opacity-50 group-hover:opacity-100 group-hover:translate-x-0.5 transition-all" />
      </button>
      {/* Timelapse şeridi — videosu olmayan yazıcıda kendini gizler (kartı kalabalıklaştırmaz). */}
      <TimelapseStrip printerId={printerId} accent={accent} />
      {open && <PrinterStorageDialog printerId={printerId} activeFile={activeFile} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Basılmakta olan dosya adını depolama listesindeki adlarla kıyaslamak için normalize
 *  (yol/uzantı at, küçült) — birebir eşleşme, isim tahmini değil. */
function normFileName(s: string | null | undefined): string {
  if (!s) return "";
  return s.replace(/^.*[/\\]/, "").replace(/\.[^.]+$/, "").toLowerCase().trim();
}

function PrinterStorageDialog({ printerId, activeFile, onClose }: { printerId: string; activeFile?: string | null; onClose: () => void }) {
  const qc = useQueryClient();
  const q = useQuery<PrinterStorageResp>({
    queryKey: ["printer-storage", printerId],
    queryFn: () => fetch(`/api/printers/${printerId}/storage`).then((r) => {
      if (!r.ok) throw new Error("Depolama okunamadı");
      return r.json();
    }),
    refetchOnMount: "always",
  });
  const [sel, setSel] = useState<Set<string>>(new Set());
  const silme = useSilmeIsi(printerId); // pencere kapanıp açılsa da süren silme görünür
  const busy = !!silme;
  const files = q.data?.files ?? [];
  const activeNorm = normFileName(activeFile);
  const isActive = (name: string) => activeNorm !== "" && normFileName(name) === activeNorm;
  const deletable = files.filter((f) => !isActive(f.name)); // basılan dosya silinemez
  const selBytes = files.filter((f) => sel.has(f.name)).reduce((s, f) => s + f.size, 0);
  const toggle = (n: string) => {
    if (isActive(n)) return; // basılmakta olan dosya seçilemez
    setSel((p) => { const x = new Set(p); if (x.has(n)) x.delete(n); else x.add(n); return x; });
  };

  const removeSel = async () => {
    if (!sel.size || busy) return;
    try {
      const istenen = [...sel];
      const j = await silmeyiYurut(printerId, "dosya", istenen.length, (ilerle) => yazicidanSil(printerId, { files: istenen }, ilerle));
      const kalan = new Set(j.kalan);
      if (kalan.size) toast.warning(`${j.deleted} dosya silindi · ${kalan.size} dosya silinemedi`);
      else if (j.blockedActive) toast.warning(`${j.deleted} dosya silindi · basılmakta olan dosya korundu`);
      else toast.success(`${j.deleted} dosya silindi`);
      // Silinenler listeden hemen kalkar; kartın yeniden okunması birkaç saniye sürüyor.
      const silindi = new Set(istenen.filter((n) => !kalan.has(n)));
      if (!j.blockedActive) {
        qc.setQueryData<PrinterStorageResp>(["printer-storage", printerId], (d) => d && { ...d, files: d.files.filter((f) => !silindi.has(f.name)) });
      }
      setSel(kalan); // silinemeyenler seçili kalır
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Silinemedi");
    } finally {
      void qc.invalidateQueries({ queryKey: ["printer-storage", printerId] });
    }
  };

  const st = q.data;
  const filesBytes = files.reduce((s, f) => s + f.size, 0);
  const pctUsed = st?.total && st.used != null ? Math.min(100, Math.round((st.used / st.total) * 100)) : null;
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md max-h-[80vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><HardDrive className="h-4 w-4 text-primary" /> Yazıcı Depolaması</DialogTitle>
          {/* ÖNCE senin baskı dosyaların (silinebilen) — asıl bilgi bu. Disk doluluğu ikincil. */}
          <p className="text-xs text-foreground/80 mt-1">
            Baskı dosyaların: <span className="font-semibold tabular-nums">{files.length} dosya · {fmtBytes(filesBytes)}</span>
          </p>
          {st?.kind === "bambu" ? (
            <BambuKartBolumu printerId={printerId} st={st} />
          ) : pctUsed != null && st ? (
            <div className="mt-2 space-y-1">
              <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className="h-full rounded-full transition-[width] duration-700 ease-out"
                  style={{ width: `${pctUsed}%`, background: pctUsed >= 90 ? "oklch(0.63 0.2 25)" : "oklch(0.62 0.14 250)" }}
                />
              </div>
              <p className="text-[11px] text-muted-foreground tabular-nums">
                Diskte {st.free != null ? `${fmtBytes(st.free)} boş` : `${fmtBytes(st.used!)} dolu`} · toplam {fmtBytes(st.total!)}
              </p>
              <p className="text-[11px] text-muted-foreground/70">Doluluğun çoğu yazıcının kendi sistemi — silinemez.</p>
            </div>
          ) : (
            <p className="text-[11px] text-muted-foreground mt-1">Silinen dosya gerekirse sonraki baskıda otomatik yeniden yüklenir.</p>
          )}
        </DialogHeader>
        {q.isLoading ? (
          <div className="py-8 text-center"><Loader2 className="h-4 w-4 mx-auto animate-spin text-muted-foreground" /></div>
        ) : q.isError ? (
          <p className="text-xs text-destructive py-4">Depolama okunamadı — yazıcı çevrimiçi mi?</p>
        ) : files.length === 0 ? (
          <p className="text-xs text-muted-foreground py-6 text-center">Yazıcıda dosya yok — depolama temiz ✨</p>
        ) : (
          <div className="flex-1 overflow-y-auto -mx-1 px-1 space-y-1">
            <div className="flex items-center justify-between px-1 pb-1">
              <button
                className="text-[11px] text-muted-foreground hover:text-foreground transition-colors"
                onClick={() => setSel(sel.size === deletable.length && deletable.length > 0 ? new Set() : new Set(deletable.map((f) => f.name)))}
              >
                {sel.size === deletable.length && deletable.length > 0 ? "Seçimi kaldır" : "Tümünü seç"}
              </button>
              <span className="text-[11px] text-muted-foreground tabular-nums">{files.length} dosya</span>
            </div>
            {files.map((f) => {
              const active = isActive(f.name);
              return (
                <label
                  key={f.name}
                  className={cn(
                    "flex items-center gap-2 rounded-md border px-2 py-1.5 text-xs transition-colors",
                    active ? "opacity-60 cursor-not-allowed border-primary/30 bg-primary/5"
                      : sel.has(f.name) ? "border-destructive/40 bg-destructive/5 cursor-pointer" : "hover:bg-muted/60 cursor-pointer"
                  )}
                  title={active ? "Şu an basılıyor — silinemez" : f.name}
                >
                  <input type="checkbox" className="accent-red-500" checked={sel.has(f.name)} disabled={active || busy} onChange={() => toggle(f.name)} />
                  <span className="flex-1 truncate font-mono text-[11px]">{f.name}</span>
                  {active && <span className="text-[9px] font-semibold text-primary shrink-0 inline-flex items-center gap-0.5"><Play className="h-2.5 w-2.5" />basılıyor</span>}
                  <span className="tabular-nums text-muted-foreground shrink-0">{fmtBytes(f.size)}</span>
                </label>
              );
            })}
          </div>
        )}
        {silme && <SilmeCubugu {...silme} />}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>{busy ? "Arka planda devam etsin" : "Kapat"}</Button>
          <Button variant="destructive" disabled={!sel.size || busy} onClick={removeSel}>
            {busy ? <Loader2 className="h-4 w-4 mr-1.5 animate-spin" /> : <Trash2 className="h-4 w-4 mr-1.5" />}
            Sil ({sel.size}{sel.size ? ` · ${fmtBytes(selBytes)}` : ""})
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * BAMBU KARTI — gerçek doluluk, kart boyutu ve kamera kayıtları.
 *
 * Yazıcı kart boyutunu bildirmiyorsa kutudan çıkan 32 GB varsayılır, kullanıcı değiştirebilir. Doluluk kartın TAMAMI:
 * sahada 12,3 GB'ın 8,9 GB'ı yazıcının kendi kamera kayıtlarıydı ve eski gösterge onları hiç
 * saymıyordu (2,3 GB gösteriyordu).
 */
function BambuKartBolumu({ printerId, st }: { printerId: string; st: PrinterStorageResp }) {
  const qc = useQueryClient();
  const [boyutSec, setBoyutSec] = useState(false);
  const [kayitOnay, setKayitOnay] = useState(false);
  const used = st.used ?? 0;
  const pct = st.total ? Math.min(100, Math.round((used / st.total) * 100)) : null;
  const bolumler = st.parts ?? [];
  const ipcam = st.ipcam ?? { count: 0, bytes: 0 };

  const kaydet = useMutation({
    mutationFn: (gb: number | null) =>
      fetchJson(`/api/printers/${printerId}/storage`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capacityGb: gb }),
      }),
    onSuccess: () => {
      setBoyutSec(false);
      void qc.invalidateQueries({ queryKey: ["printer-storage", printerId] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Kaydedilemedi"),
  });
  const silme = useSilmeIsi(printerId);
  const kayitTemizle = useMutation({
    mutationFn: () => silmeyiYurut(printerId, "kayit", ipcam.count, (ilerle) => yazicidanSil(printerId, { ipcam: "all" }, ilerle)),
    onSuccess: (r) => {
      setKayitOnay(false);
      if (r.kalan.length) toast.warning(`${r.deleted} kayıt silindi · ${r.kalan.length} kayıt silinemedi`);
      else toast.success(
        r.keptActive
          ? `${r.deleted} kayıt silindi · sürmekte olan baskının kaydı korundu`
          : `${r.deleted} kamera kaydı silindi`
      );
      void qc.invalidateQueries({ queryKey: ["printer-storage", printerId] });
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Silinemedi"),
  });

  const kayitAyari = useMutation({
    mutationFn: (record: boolean) =>
      fetchJson<{ record: boolean }>(`/api/printers/${printerId}/action`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "record", record }),
      }),
    onSuccess: ({ record }) => {
      qc.setQueriesData<PrinterStorageResp>({ queryKey: ["printer-storage", printerId] }, (o) => o && { ...o, kayitAcik: record });
      toast.success(record ? "Baskılar kaydedilecek" : "Baskılar artık kaydedilmeyecek");
    },
    onError: (e) => toast.error(e instanceof Error ? e.message : "Değiştirilemedi"),
  });
  // Yazıcı onaylayana kadar düğme istenen yönde dursun; reddederse kendiliğinden geri döner.
  const kayitAcik = kayitAyari.isPending ? kayitAyari.variables : st.kayitAcik;

  const boyutSecici = (
    <div className="flex flex-wrap gap-1.5 animate-in fade-in slide-in-from-top-1 duration-200">
      {KART_BOYUTLARI.filter((gb) => gb * 1e9 >= used).map((gb) => (
        <button
          key={gb}
          disabled={kaydet.isPending}
          onClick={() => kaydet.mutate(gb)}
          className={cn(
            "rounded-full border px-2.5 py-1 text-[11px] font-medium tabular-nums transition-all active:scale-95",
            st.capacityGb === gb ? "border-primary bg-primary/10 text-primary" : "hover:bg-muted"
          )}
        >
          {gb} GB
        </button>
      ))}
      {kaydet.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin self-center text-muted-foreground" />}
    </div>
  );

  return (
    <div className="mt-2 space-y-2.5">
      {pct != null ? (
        <div className="space-y-1">
          <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted">
            <div
              className="h-full rounded-full transition-[width] duration-700 ease-out"
              style={{ width: `${pct}%`, background: pct >= 90 ? "#FB7185" : pct >= 75 ? "#A9AEFF" : "oklch(0.62 0.14 250)" }}
            />
          </div>
          <p className="text-[11px] text-muted-foreground tabular-nums flex items-center gap-1.5">
            {fmtKart(used)} dolu · {fmtKart(st.free ?? 0)} boş · kart {st.kartOkundu ? fmtKart(st.total ?? 0) : `${st.capacityGb} GB${st.kartVarsayildi ? " (kutudan çıkan)" : ""}`}
            {!st.kartOkundu && <button onClick={() => setBoyutSec((v) => !v)} className="ml-auto text-primary hover:underline">değiştir</button>}
          </p>
          {boyutSec && boyutSecici}
        </div>
      ) : (
        <div className="rounded-lg border border-primary/25 bg-primary/[0.05] p-2.5 space-y-2">
          <p className="text-[11px]">
            Kartta <span className="font-semibold tabular-nums">{fmtKart(used)}</span> dolu. Hafıza kartı kaç GB?
          </p>
          {boyutSecici}
        </div>
      )}

      {bolumler.length > 0 && (
        <div className="space-y-1">
          {bolumler.map((b, i) => (
            <div
              key={b.key}
              className="flex items-center gap-2 text-[11px] animate-in fade-in slide-in-from-left-1 duration-300"
              style={{ animationDelay: `${i * 50}ms`, animationFillMode: "both" }}
            >
              <span className="w-36 shrink-0 truncate text-muted-foreground">{b.label}</span>
              <span className="relative h-1.5 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
                <span
                  className="absolute inset-y-0 left-0 rounded-full bg-primary/60 transition-[width] duration-700 ease-out"
                  style={{ width: `${used > 0 ? Math.max(2, Math.round((b.bytes / used) * 100)) : 0}%` }}
                />
              </span>
              <span className="w-16 shrink-0 text-right tabular-nums">{fmtKart(b.bytes)}</span>
            </div>
          ))}
        </div>
      )}

      {(ipcam.count > 0 || st.kayitAcik != null) && (
        <div className="rounded-lg border bg-muted/30 text-[11px] divide-y">
        {ipcam.count > 0 && (
        <div className="flex items-center gap-2 px-2.5 py-2">
          <Camera className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
          <span className="flex-1">
            Kamera kayıtları · <span className="tabular-nums">{ipcam.count} video · {fmtKart(ipcam.bytes)}</span>
          </span>
          {kayitOnay ? (
            <span className="flex items-center gap-1 animate-in fade-in duration-200">
              <Button size="sm" variant="ghost" className="h-6 px-2 text-[11px]" disabled={kayitTemizle.isPending} onClick={() => setKayitOnay(false)}>
                Vazgeç
              </Button>
              <Button size="sm" variant="destructive" className="h-6 px-2 text-[11px] gap-1" disabled={kayitTemizle.isPending} onClick={() => kayitTemizle.mutate()}>
                {kayitTemizle.isPending ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
                Hepsini sil
              </Button>
            </span>
          ) : (
            <Button size="sm" variant="outline" className="h-6 px-2 text-[11px] transition-transform active:scale-95" disabled={!!silme} onClick={() => setKayitOnay(true)}>
              Temizle
            </Button>
          )}
        </div>
        )}
        {st.kayitAcik != null && (
          <label className="flex cursor-pointer items-center gap-2 px-2.5 py-2">
            <Video className={cn("h-3.5 w-3.5 shrink-0 transition-colors duration-300", kayitAcik ? "text-primary" : "text-muted-foreground/60")} />
            <span className="flex-1">
              Baskıları videoya kaydet
              <span key={String(kayitAcik)} className="block text-muted-foreground motion-safe:animate-in motion-safe:fade-in duration-300">
                {kayitAcik ? "Her baskı karta kaydediliyor" : "Yeni kayıt alınmıyor"}
              </span>
            </span>
            {kayitAyari.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin text-muted-foreground" />}
            <Switch checked={!!kayitAcik} disabled={kayitAyari.isPending} onCheckedChange={(v) => kayitAyari.mutate(v)} aria-label="Baskıları videoya kaydet" />
          </label>
        )}
        </div>
      )}
    </div>
  );
}

// ───────────────────────── Yönet (yapılandırma) modalı ─────────────────────────

/** `/api/printers/model-files` özet satırı — `name: null` = yazıcı silinmiş, dosyalar kalmış. */
interface YaziciDosyaGrubu {
  printerConfigId: string;
  name: string | null;
  count: number;
  bytes: number;
}

const BRANDS = [
  { value: "elegoo", label: "Elegoo", type: "moonraker", port: 7125 },
  { value: "snapmaker", label: "Snapmaker", type: "moonraker", port: 7125 },
  { value: "bambu", label: "Bambu Lab", type: "bambu", port: 8883 },
];

function ManageModal({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const { data: configs = [], isLoading, isError: configHata, isFetching: configYenileniyor, refetch: configYenile } = useQuery<PrinterConfig[]>({
    queryKey: ["printer-configs"],
    queryFn: () => fetchJson<PrinterConfig[]>("/api/printers/config"),
  });
  const [editing, setEditing] = useState<PrinterConfig | "new" | null>(null);
  const [confirmDel, setConfirmDel] = useState<PrinterConfig | null>(null);
  const [dosyalariDaSil, setDosyalariDaSil] = useState(true);
  const [confirmKalan, setConfirmKalan] = useState<YaziciDosyaGrubu | null>(null);

  /**
   * Yazıcı başına model dosyası özeti. Silme onayında "ne kadar dosya gidecek" yazabilmek ve
   * artık olmayan yazıcılardan kalanları görünür kılmak için — yazıcı silinince o dosyalar
   * hiçbir ekranda görünmüyordu ama bulutta yer kaplamaya devam ediyordu.
   */
  const { data: dosyaOzeti } = useQuery<{ groups: YaziciDosyaGrubu[] }>({
    queryKey: ["printer-model-files"],
    queryFn: () => fetchJson("/api/printers/model-files"),
  });
  const dosyaBilgisi = (id: string) => dosyaOzeti?.groups.find((g) => g.printerConfigId === id);
  const kalanlar = dosyaOzeti?.groups.filter((g) => g.name === null) ?? [];

  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["printer-configs"] });
    qc.invalidateQueries({ queryKey: ["printers"] });
    qc.invalidateQueries({ queryKey: ["printer-model-files"] });
  };

  const del = useMutation({
    mutationFn: ({ id, withFiles }: { id: string; withFiles: boolean }) =>
      fetchJson(`/api/printers/config/${id}${withFiles ? "?withFiles=1" : ""}`, { method: "DELETE" }),
    onSuccess: () => { refresh(); setConfirmDel(null); toast.success("Yazıcı silindi"); },
    onError: (e: Error) => toast.error(e.message),
  });

  const kalaniTemizle = useMutation({
    mutationFn: (printerConfigId: string) =>
      fetchJson("/api/printers/model-files", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ printerConfigId }),
      }),
    onSuccess: (r: unknown) => {
      refresh();
      setConfirmKalan(null);
      const n = (r as { satir?: number })?.satir ?? 0;
      toast.success(`${n} dosya silindi`);
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-lg max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Yazıcıları Yönet</DialogTitle>
        </DialogHeader>

        {editing ? (
          <PrinterForm
            config={editing === "new" ? null : editing}
            onCancel={() => setEditing(null)}
            onSaved={() => { setEditing(null); refresh(); }}
          />
        ) : (
          <div className="space-y-3">
            {isLoading ? (
              <div className="py-6 text-center text-muted-foreground"><Loader2 className="h-4 w-4 mx-auto animate-spin" /></div>
            ) : configHata ? (
              // Okunamadı ≠ yazıcı yok: "Henüz yazıcı eklenmedi" yazınca yazıcılar yeniden eklenip kopya doğabiliyordu.
              <div className="flex flex-col items-center gap-3 rounded-xl bg-rose-500/[0.06] px-4 py-6 text-center ring-1 ring-rose-400/25 animate-in fade-in duration-300">
                <p className="text-sm font-medium text-rose-300">Yazıcı listesi yüklenemedi</p>
                <Button variant="outline" size="sm" disabled={configYenileniyor} onClick={() => void configYenile()}>
                  <RefreshCw className={cn("h-3.5 w-3.5", configYenileniyor && "animate-spin")} /> Tekrar dene
                </Button>
              </div>
            ) : configs.length === 0 ? (
              <p className="text-sm text-muted-foreground py-4 text-center">Henüz yazıcı eklenmedi.</p>
            ) : (
              <div className="space-y-2">
                {configs.map((c) => (
                  <div key={c.id} className="flex items-center gap-3 rounded-lg border p-2.5">
                    <div className="flex items-center justify-center h-8 w-8 rounded-md bg-muted shrink-0">
                      <Printer className="h-4 w-4 text-muted-foreground" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium truncate">{c.name}</p>
                      <p className="text-[11px] text-muted-foreground truncate">
                        {c.model || BRANDS.find((b) => b.value === c.brand)?.label || c.brand} · <span className="font-mono">{c.host}</span>
                        {c.type === "bambu" && !c.hasAccessCode && <span className="text-amber-400"> · Erişim kodu gerekli</span>}
                        {(() => {
                          const d = dosyaBilgisi(c.id);
                          return d ? <> · {d.count} dosya, {fmtBytes(d.bytes)}</> : null;
                        })()}
                      </p>
                    </div>
                    <Button size="icon" variant="ghost" className="h-7 w-7" onClick={() => setEditing(c)} title="Düzenle">
                      <Pencil className="h-3.5 w-3.5" />
                    </Button>
                    {/* Tek tık kalıcı silme yerine onay — eşleştirme geçmişi de birlikte gidiyor. */}
                    <Button size="icon" variant="ghost" className="h-7 w-7 text-destructive/70 hover:text-destructive" disabled={del.isPending} onClick={() => { setDosyalariDaSil(true); setConfirmDel(c); }} title="Sil">
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ))}
              </div>
            )}
            <Button variant="outline" className="w-full gap-2" onClick={() => setEditing("new")}>
              <Plus className="h-4 w-4" /> Yazıcı Ekle
            </Button>

            {/* Silinmiş yazıcılardan kalan dosyalar — başka hiçbir ekranda görünmüyorlar. */}
            {kalanlar.length > 0 && (
              <div className="rounded-lg border border-amber-500/25 bg-amber-500/10 p-2.5 space-y-2">
                <p className="text-[11px] text-amber-400">
                  Artık kayıtlı olmayan yazıcılardan kalan dosyalar yer kaplıyor.
                </p>
                {kalanlar.map((g) => (
                  <div key={g.printerConfigId} className="flex items-center gap-2">
                    <HardDrive className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    <span className="text-xs flex-1 tabular-nums">
                      {g.count} dosya · {fmtBytes(g.bytes)}
                    </span>
                    <Button
                      size="sm" variant="outline" className="h-7 px-2 text-[11px]"
                      disabled={kalaniTemizle.isPending}
                      onClick={() => setConfirmKalan(g)}
                    >
                      Temizle
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </DialogContent>

      {/* Yazıcı silme onayı */}
      <Dialog open={!!confirmDel} onOpenChange={(o) => !o && !del.isPending && setConfirmDel(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Trash2 className="h-4 w-4 text-destructive" /> Yazıcıyı sil
            </DialogTitle>
            <p className="text-xs text-muted-foreground mt-1">
              <span className="font-medium text-foreground">{confirmDel?.name}</span> ve ürün eşleştirme geçmişi silinecek. Bu işlem geri alınamaz.
            </p>
          </DialogHeader>

          {/* Dosyaları da sorulur: sorulmadığı için satılan bir yazıcının 2 GB'ı görünmez şekilde kalmıştı. */}
          {(() => {
            const d = confirmDel ? dosyaBilgisi(confirmDel.id) : undefined;
            if (!d) return null;
            return (
              <label className="flex items-start gap-2 rounded-md border p-2.5 cursor-pointer">
                <input
                  type="checkbox"
                  className="mt-0.5 h-3.5 w-3.5 accent-destructive"
                  checked={dosyalariDaSil}
                  disabled={del.isPending}
                  onChange={(e) => setDosyalariDaSil(e.target.checked)}
                />
                <span className="text-xs leading-snug">
                  Model dosyalarını da sil
                  <span className="block text-[11px] text-muted-foreground tabular-nums">
                    {d.count} dosya · {fmtBytes(d.bytes)}
                    {!dosyalariDaSil && " — silmezsen dosyalar kalır, buradan sonra temizleyebilirsin"}
                  </span>
                </span>
              </label>
            );
          })()}

          <DialogFooter>
            <Button variant="ghost" size="sm" disabled={del.isPending} onClick={() => setConfirmDel(null)}>Vazgeç</Button>
            <Button
              variant="destructive" size="sm" disabled={del.isPending}
              onClick={() => confirmDel && del.mutate({ id: confirmDel.id, withFiles: dosyalariDaSil })}
            >
              {del.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />} Sil
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Kalan dosyaları temizleme onayı — GERİ ALINAMAZ, bulut nesneleri de siliniyor. */}
      <Dialog open={!!confirmKalan} onOpenChange={(o) => !o && !kalaniTemizle.isPending && setConfirmKalan(null)}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Trash2 className="h-4 w-4 text-destructive" /> Kalan dosyaları sil
            </DialogTitle>
            <p className="text-xs text-muted-foreground mt-1">
              Artık kayıtlı olmayan bir yazıcıdan kalan{" "}
              <span className="font-medium text-foreground tabular-nums">
                {confirmKalan?.count} dosya ({confirmKalan ? fmtBytes(confirmKalan.bytes) : ""})
              </span>{" "}
              silinecek. Bu işlem geri alınamaz.
            </p>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" size="sm" disabled={kalaniTemizle.isPending} onClick={() => setConfirmKalan(null)}>Vazgeç</Button>
            <Button
              variant="destructive" size="sm" disabled={kalaniTemizle.isPending}
              onClick={() => confirmKalan && kalaniTemizle.mutate(confirmKalan.printerConfigId)}
            >
              {kalaniTemizle.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />} Sil
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Dialog>
  );
}

function PrinterForm({ config, onCancel, onSaved }: { config: PrinterConfig | null; onCancel: () => void; onSaved: () => void }) {
  const [name, setName] = useState(config?.name ?? "");
  const [brand, setBrand] = useState(config?.brand ?? "elegoo");
  const [model, setModel] = useState(config?.model ?? "");
  const [host, setHost] = useState(config?.host ?? "");
  const [port, setPort] = useState(String(config?.port ?? 7125));
  const [accessCode, setAccessCode] = useState("");
  const [serial, setSerial] = useState(config?.serial ?? "");
  const [test, setTest] = useState<{ state: "idle" | "loading" | "ok" | "fail"; msg?: string }>({ state: "idle" });

  const brandInfo = BRANDS.find((b) => b.value === brand) ?? BRANDS[0];
  const isBambu = brandInfo.type === "bambu";
  const endpoint = {
    type: brandInfo.type,
    host: host.trim(),
    port: Number(port) || brandInfo.port,
    serial: isBambu ? (serial.trim() || null) : null,
  };
  const keepCode = config?.hasAccessCode && samePrinterEndpoint(config, endpoint);
  const bambuMissing = isBambu && ((!keepCode && !accessCode.trim()) || !serial.trim());

  const save = useMutation({
    mutationFn: () => {
      const body = {
        name: name.trim(),
        brand,
        model: model.trim() || null,
        ...endpoint,
        // Boş bırakılan kodu PATCH gövdesine ekleme. Mevcut kod cihazda kalır.
        accessCode: isBambu ? (accessCode.trim() || undefined) : null,
      };
      return config
        ? fetchJson(`/api/printers/config/${config.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
        : fetchJson("/api/printers/config", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    },
    onSuccess: () => { toast.success(config ? "Yazıcı güncellendi" : "Yazıcı eklendi"); onSaved(); },
    onError: (e: Error) => toast.error(e.message),
  });

  const runTest = async () => {
    if (!host.trim()) { toast.error("Önce yazıcının IP adresini gir"); return; }
    setTest({ state: "loading" });
    try {
      const r = await fetchJson<{ ok: boolean; hostname?: string; port?: number; error?: string }>(
        `/api/printers/test?host=${encodeURIComponent(host.trim())}&port=${Number(port) || 7125}`
      );
      if (r.ok) {
        if (r.port && r.port !== Number(port)) setPort(String(r.port)); // Elegoo → 80'e otomatik düzelt
        // Port/durum bilgisi kullanıcıya gösterilmez; yalnız yazıcının adı anlamlı.
        setTest({ state: "ok", msg: r.hostname });
      } else {
        setTest({ state: "fail", msg: r.error });
      }
    } catch (e) {
      setTest({ state: "fail", msg: e instanceof Error ? e.message : undefined });
    }
  };

  return (
    <div className="space-y-3">
      <div>
        <Label className="text-xs">Ad</Label>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Neptune 4 Pro" autoFocus />
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <Label className="text-xs">Marka</Label>
          <select
            value={brand}
            onChange={(e) => { setBrand(e.target.value); const bi = BRANDS.find((b) => b.value === e.target.value); if (bi && (!config || String(config.port) === port)) setPort(String(bi.port)); }}
            className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm focus:outline-none focus:ring-1 focus:ring-ring"
          >
            {BRANDS.map((b) => <option key={b.value} value={b.value}>{b.label}</option>)}
          </select>
        </div>
        <div>
          <Label className="text-xs">Model (ops.)</Label>
          <Input value={model} onChange={(e) => setModel(e.target.value)} placeholder="Neptune 4 Pro" />
        </div>
      </div>
      <div className="grid grid-cols-3 gap-3">
        <div className="col-span-2">
          <Label className="text-xs">IP Adresi</Label>
          <Input value={host} onChange={(e) => { setHost(e.target.value); setTest({ state: "idle" }); }} placeholder="192.168.1.18" className="font-mono" />
        </div>
        <div>
          <Label className="text-xs">Port</Label>
          <Input value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" />
        </div>
      </div>

      {isBambu ? (
        <>
          <div className="rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-400">
            Yazıcı ekranından <strong>LAN Modu</strong> ve <strong>Geliştirici Modu</strong>&apos;nu aç; erişim kodu ile seri no orada yazar.
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label className="text-xs">Erişim Kodu</Label>
              <Input type="password" autoComplete="new-password" value={accessCode} onChange={(e) => setAccessCode(e.target.value)} placeholder={keepCode ? "Kayıtlı kod korunur" : "8 haneli kod"} className="font-mono" />
              {config?.hasAccessCode && !keepCode && <p className="mt-1 text-xs text-amber-400">Bağlantı değişti. Kodu yeniden gir.</p>}
            </div>
            <div>
              <Label className="text-xs">Seri No</Label>
              <Input value={serial} onChange={(e) => setSerial(e.target.value)} placeholder="00M00A..." className="font-mono" />
            </div>
          </div>
        </>
      ) : (
        <div className="flex items-center gap-2">
          <Button type="button" variant="outline" size="sm" className="gap-1.5" disabled={test.state === "loading"} onClick={runTest}>
            {test.state === "loading" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Bağlantıyı Test Et
          </Button>
          {test.state === "ok" && <span className="text-xs text-green-400 inline-flex items-center gap-1"><Check className="h-3.5 w-3.5" /> Bağlandı{test.msg ? ` (${test.msg})` : ""}</span>}
          {test.state === "fail" && <span className="text-xs text-destructive inline-flex items-center gap-1"><X className="h-3.5 w-3.5" /> {test.msg || "Bağlanılamadı"}</span>}
        </div>
      )}

      <div className="flex gap-2 pt-1">
        <Button className="flex-1" disabled={save.isPending || !name.trim() || !host.trim() || bambuMissing} onClick={() => save.mutate()}>
          {save.isPending ? "Kaydediliyor…" : config ? "Güncelle" : "Ekle"}
        </Button>
        <Button variant="ghost" onClick={onCancel}>Vazgeç</Button>
      </div>
    </div>
  );
}

// ───────────────────────── Ürün eşleştirme modalı ─────────────────────────

interface PickProduct { id: string; name: string; imageUrl: string | null; currentSalePrice: number }

function MatchModal({ target, onClose }: { target: { id: string; filename: string }; onClose: () => void }) {
  const qc = useQueryClient();
  const { data, isLoading: productsLoading } = useQuery<PickProduct[]>({
    queryKey: ["products", "printer-match"],
    queryFn: () => fetchJson<PickProduct[]>("/api/products?filter=all"),
  });
  const [q, setQ] = useState("");

  const list = useMemo(() => {
    const all = Array.isArray(data) ? data : [];
    const uyar = aramaSuzgeci(q);
    return all.filter((p) => uyar(p.name)).slice(0, 50);
  }, [data, q]);

  const match = useMutation({
    mutationFn: (productId: string | null) =>
      fetchJson(`/api/printers/${target.id}/match`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ filename: target.filename, productId }),
      }),
    onSuccess: (_d, productId) => {
      qc.invalidateQueries({ queryKey: ["printers"] });
      toast.success(productId ? "Ürün eşleştirildi" : "Eşleştirme kaldırıldı");
      onClose();
    },
    onError: (e: Error) => toast.error(e.message),
  });

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-md max-h-[80vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>Baskıyı ürünle eşleştir</DialogTitle>
          <p className="text-[11px] text-muted-foreground font-mono truncate mt-1">{target.filename}</p>
        </DialogHeader>
        <div className="relative">
          <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ürün ara…" className="pl-8 h-9" autoFocus />
        </div>
        <div className="flex-1 overflow-y-auto -mx-1 px-1 space-y-0.5 min-h-[120px]">
          {productsLoading ? (
            <div className="py-8 text-center"><Loader2 className="h-4 w-4 mx-auto animate-spin text-muted-foreground" /></div>
          ) : list.length === 0 ? (
            <p className="text-xs text-muted-foreground text-center py-6">Ürün bulunamadı.</p>
          ) : (
            list.map((p) => (
              <button key={p.id} onClick={() => match.mutate(p.id)} disabled={match.isPending} className="w-full flex items-center gap-2.5 p-1.5 rounded-lg hover:bg-muted text-left disabled:opacity-50">
                <div className="h-9 w-9 shrink-0 rounded-md border bg-muted flex items-center justify-center overflow-hidden">
                  {p.imageUrl ? <img src={thumbUrl(p.imageUrl) ?? undefined} alt="" loading="lazy" className="max-w-full max-h-full object-contain" /> : <Package className="h-4 w-4 text-muted-foreground/40" />}
                </div>
                <span className="flex-1 min-w-0 text-sm truncate">{p.name}</span>
                <span className="text-xs text-muted-foreground tabular-nums shrink-0">{formatCurrency(p.currentSalePrice)}</span>
              </button>
            ))
          )}
        </div>
        <DialogFooter>
          <Button variant="ghost" size="sm" disabled={match.isPending} onClick={() => match.mutate(null)}>Eşleştirmeyi kaldır</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ───────────────────────── Baskı başlat (dosya seç) modalı ─────────────────────────

// ── Baskı seçici hiyerarşisi: ürün/grup → varyant → dosya ──────────────────────────
interface PickFileMember { productId: string; label: string; image: string | null; files: PrintableModel[] }
type PickNode =
  | { kind: "solo"; key: string; name: string; image: string | null; searchText: string; files: PrintableModel[] }
  | { kind: "group"; key: string; name: string; image: string | null; searchText: string; members: PickFileMember[]; sharedFiles: PrintableModel[]; allShared: boolean; variantCount: number };

/** Düz dosya listesini ürün/grup düğümlerine çevirir; varyantların ORTAK dosyalarını (shareKey)
 *  tekilleştirir → "aynı dosyaysa tek dosya göster". Boy gibi farklı dosyalı varyantlar ayrı kalır. */
function buildPickNodes(models: PrintableModel[]): PickNode[] {
  const lower = (s: string) => s.toLocaleLowerCase("tr-TR");
  const tops = new Map<string, PrintableModel[]>();
  for (const m of models) {
    const key = m.variantGroupId ? `g:${m.variantGroupId}` : `s:${m.productId}`;
    const arr = tops.get(key);
    if (arr) arr.push(m); else tops.set(key, [m]);
  }
  const nodes: PickNode[] = [];
  for (const [key, list] of tops) {
    if (key.startsWith("s:")) {
      const f = list[0];
      nodes.push({
        kind: "solo", key, name: f.productName, image: f.imageUrl,
        searchText: lower([f.productName, f.alias ?? "", f.originalName].join(" ")),
        files: list,
      });
      continue;
    }
    const byProduct = new Map<string, PrintableModel[]>();
    for (const m of list) { const a = byProduct.get(m.productId); if (a) a.push(m); else byProduct.set(m.productId, [m]); }
    const members: PickFileMember[] = [...byProduct.entries()].map(([pid, files]) => ({
      productId: pid, label: files[0].variantLabel || files[0].productName, image: files[0].imageUrl, files,
    }));
    const byShare = new Map<string, PrintableModel[]>();
    for (const m of list) { const k = m.shareKey || m.fileId; const a = byShare.get(k); if (a) a.push(m); else byShare.set(k, [m]); }
    const buckets = [...byShare.values()];
    const sharedBuckets = buckets.filter((b) => new Set(b.map((x) => x.productId)).size >= 2);
    const soloBuckets = buckets.filter((b) => new Set(b.map((x) => x.productId)).size < 2);
    const allShared = soloBuckets.length === 0 && sharedBuckets.length > 0;
    const name = list[0].variantGroupName || list[0].productName;
    nodes.push({
      kind: "group", key, name, image: members[0]?.image ?? null,
      searchText: lower([name, ...members.map((mm) => mm.label), ...list.map((x) => x.alias ?? "")].join(" ")),
      members, sharedFiles: sharedBuckets.map((b) => b[0]), allShared, variantCount: members.length,
    });
  }
  nodes.sort((a, b) => a.name.localeCompare(b.name, "tr-TR"));
  return nodes;
}

function NodeRow({ node, disabled, onClick }: { node: PickNode; disabled: boolean; onClick: () => void }) {
  const isGroup = node.kind === "group";
  const drillable = isGroup || (node.kind === "solo" && node.files.length > 1);
  // Ürünün tamamını basmak ne kadar sürer / ne kadar filament ister (bilinen parçalardan).
  const ozet = node.kind === "solo" ? ozetMetni(grupOzeti(node.files)) : null;
  return (
    <button onClick={onClick} disabled={disabled} className="w-full flex items-center gap-2.5 p-2 rounded-lg hover:bg-muted text-left disabled:opacity-50 transition-colors">
      <div className="h-9 w-9 shrink-0 rounded-md border bg-muted flex items-center justify-center overflow-hidden">
        {node.image ? <img src={thumbUrl(node.image) ?? undefined} alt="" loading="lazy" className="max-w-full max-h-full object-contain" /> : <Package className="h-4 w-4 text-muted-foreground/40" />}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-sm truncate">{node.name}</p>
        <p className="text-[10px] text-muted-foreground flex items-center gap-1.5 truncate">
          {isGroup ? (
            <><Layers className="h-3 w-3 shrink-0" /> {node.variantCount} varyant{node.allShared ? " · ortak dosya" : ""}</>
          ) : node.files.length > 1 ? (
            <>{node.files.length} parça{ozet ? <span className="tabular-nums"> · {ozet}</span> : null}</>
          ) : (
            <span className="truncate tabular-nums">{ozet ?? node.files[0]?.originalName}</span>
          )}
        </p>
      </div>
      {drillable ? <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" /> : <Play className="h-4 w-4 text-primary shrink-0" />}
    </button>
  );
}

/** Basılacak parça: neye benzediği, ne kadar süreceği, kaç gram ve hangi renkler. */
function FileRow({ m, idx, disabled, okunuyor, onClick }: { m: PrintableModel; idx: number; disabled: boolean; okunuyor: boolean; onClick: () => void }) {
  const p = parcaBilgisi(m);
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      className="group/parca w-full flex items-center gap-3 rounded-lg border border-transparent p-2 text-left transition-colors hover:border-primary/30 hover:bg-muted/60 disabled:opacity-50 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-left-1"
      style={{ animationDelay: `${Math.min(idx, 10) * 35}ms`, animationFillMode: "both", animationDuration: "260ms" }}
    >
      <ParcaGorseli p={p} boyut="lg" sira={idx} okunuyor={okunuyor} />
      <div className="min-w-0 flex-1 space-y-1">
        <p className="truncate text-sm font-medium" title={m.originalName}>{gorunenAd(m)}</p>
        <ParcaBilgiSatiri p={p} okunuyor={okunuyor} />
      </div>
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary transition-all group-hover/parca:bg-primary group-hover/parca:text-primary-foreground group-active/parca:scale-90">
        <Play className="h-4 w-4" />
      </span>
    </button>
  );
}

function StartModal({ target, onClose }: { target: { id: string; name: string; brand: string }; onClose: () => void }) {
  const qc = useQueryClient();
  const multiColor = target.brand === "bambu" || target.brand === "snapmaker";
  const isBambu = target.brand === "bambu";
  const { data, isLoading, isError, isPending, isFetching, fetchStatus, refetch } = useQuery<{ models: PrintableModel[] }>({
    queryKey: ["printable-models", target.id],
    queryFn: () => fetchJson<{ models: PrintableModel[] }>(`/api/printers/${target.id}/printable-models`),
    // Model ekle/sil/düzenle yolları bu anahtarı invalidate ediyor (ModelFilesCard) → 10dk taze:
    // değişiklik yoksa modal yeniden açılışta ANINDA (ağ yok); değişince invalidate onu bayat
    // yapar → refetchOnMount:true ile mount'ta bir kez tazelenir (yeni/düzenlenen model görünür).
    // (Eski staleTime:0 + refetchOnMount:'always' HER açılışta ağ+parse gecikmesi ekliyordu.)
    // NOT: global refetchOnMount:false; burada AÇIKÇA true — yoksa invalidate sonrası tazelenmezdi.
    staleTime: 10 * 60_000,
    refetchOnMount: true,
    // Veritabanı anlık takılabiliyor (6 sn tavanı) — kullanıcı hata görmeden önce iki kez dene.
    retry: 2,
    retryDelay: (deneme) => 1500 * (deneme + 1),
  });
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<PrintableModel | null>(null);
  const printing = false; // baskı artık ARKA PLANDA (modal kilitlenmez) → modal-içi "printing" durumu yok
  // Gezinme: liste → (grup) → (varyant) → dosya
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [openVariant, setOpenVariant] = useState<string | null>(null);

  // Baskıyı ARKA PLANDA başlat + modalı KAPAT → ilerleme kartta görünür, hata pop-up (toast).
  // Kullanıcı bu ekranda kilitlenmez, hızlıca başka işine döner.
  const runPrint = (fileId: string, label: string, opts: BaskiSecenekleri = {}) => {
    startBackgroundPrint(qc, { printerId: target.id, fileId, label, printOpts: opts });
    onClose();
  };

  const nodes = useMemo(() => buildPickNodes(data?.models ?? []), [data]);
  const filtered = useMemo(() => {
    const uyar = aramaSuzgeci(q);
    return nodes.filter((n) => uyar(n.searchText)).slice(0, 200);
  }, [nodes, q]);

  const openNode = nodes.find((n) => n.key === openKey) ?? null;
  const openMember = openNode?.kind === "group" ? openNode.members.find((m) => m.productId === openVariant) ?? null : null;
  // Ekranda listelenen parçalar — eski dosyaların süresi / gramajı / önizlemesi bunlar için
  // arka planda okunur (yeni yüklenenlerde zaten hazır gelir).
  const gorunenParcalar = useMemo(() => {
    const dosyalar =
      openNode?.kind === "solo" ? openNode.files
        : openMember ? openMember.files
          : openNode?.kind === "group" && openNode.allShared ? openNode.sharedFiles
            : [];
    return dosyalar.map((m) => ({ id: m.fileId, gramaj: m.gramaj, estPrintMin: m.estPrintMin, hasThumbnail: m.hasThumbnail }));
  }, [openNode, openMember]);
  const okunanlar = useEksikBilgiyiTamamla(gorunenParcalar, !picked, (id, b) => {
    qc.setQueryData<{ models: PrintableModel[] }>(["printable-models", target.id], (eski) =>
      eski ? { ...eski, models: eski.models.map((m) => (m.fileId === id ? bilgiyiIsle(m, b) : m)) } : eski,
    );
  });
  // Tek renkli (Elegoo): dosyaya tıklamak DOĞRUDAN basıyordu — yanlış tık = istenmeyen baskı.
  // 1 satırlık onay adımı eklendi (çok renklilerde SlotStep zaten doğal onay).
  const [confirmFile, setConfirmFile] = useState<PrintableModel | null>(null);
  const pickFile = (m: PrintableModel) => (multiColor ? setPicked(m) : setConfirmFile(m));
  // Seçilen parçanın EN GÜNCEL hâli: bilgisi seçildikten sonra okunduysa özet kartı onu göstersin.
  const guncel = (m: PrintableModel) => data?.models.find((x) => x.fileId === m.fileId) ?? m;

  if (picked) {
    return (
      <SlotStep printerId={target.id} model={guncel(picked)} isBambu={isBambu} isSnapmaker={target.brand === "snapmaker"} printing={false} progress={null}
        onBack={() => setPicked(null)} onClose={onClose} onConfirm={(opts) => runPrint(picked.fileId, picked.productName, opts)} />
    );
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !printing && onClose()}>
      <DialogContent className="max-w-lg max-h-[80vh] flex flex-col">
        <DialogHeader>
          <DialogTitle>Baskı Başlat — {target.name}</DialogTitle>
          <p className="text-xs text-muted-foreground mt-1 truncate">
            {openNode
              ? (openMember ? `${openNode.name} · ${openMember.label}` : openNode.name)
              : multiColor ? "Ürün seç → varyant/dosya → renk." : "Ürün seç → dosya; yazıcıya yüklenip baskı başlar."}
          </p>
        </DialogHeader>

        {openNode ? (
          <button
            onClick={() => (openVariant ? setOpenVariant(null) : setOpenKey(null))}
            className="flex items-center gap-1 text-xs text-primary hover:underline w-fit"
          >
            <ChevronLeft className="h-3.5 w-3.5" /> Geri
          </button>
        ) : (
          <div className="relative">
            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
            <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Ürün veya takma ad ara…" className="pl-8 h-9" autoFocus />
          </div>
        )}

        <div className="flex-1 overflow-y-auto -mx-1 px-1 space-y-0.5 min-h-[140px]">
          {isPending && fetchStatus === "paused" ? (
            <p className="py-8 text-center text-xs text-muted-foreground">Bağlantı yok — bağlanınca liste gelir.</p>
          ) : isLoading ? (
            <div className="py-8 text-center text-muted-foreground"><Loader2 className="h-4 w-4 mx-auto animate-spin" /></div>
          ) : isError && !data ? (
            // Ham hata metni gösterilmez (son kullanıcı için anlamsız) — kısa mesaj + yeniden dene.
            <div className="flex flex-col items-center gap-2.5 py-8 text-center animate-in fade-in duration-300">
              <p className="text-xs text-muted-foreground">Liste şu an yüklenemedi.</p>
              <button
                type="button"
                onClick={() => void refetch()}
                disabled={isFetching}
                className="inline-flex items-center gap-1.5 rounded-lg bg-white/[0.06] px-3 py-1.5 text-xs font-medium text-foreground ring-1 ring-white/10 transition hover:bg-white/[0.1] active:scale-[0.97] disabled:opacity-60"
              >
                <RefreshCw className={cn("h-3.5 w-3.5", isFetching && "animate-spin")} /> Tekrar dene
              </button>
            </div>
          ) : !openNode ? (
            filtered.length === 0 ? (
              <div className="py-8 text-center">
                <p className="text-xs text-muted-foreground">{q ? "Eşleşen ürün yok." : "Bu yazıcı için yüklenmiş model yok."}</p>
                <p className="text-[11px] text-muted-foreground/70 mt-1">Bir ürünün sayfasından bu yazıcı için baskı dosyası yükle.</p>
              </div>
            ) : (
              filtered.map((n) => (
                <NodeRow key={n.key} node={n} disabled={printing}
                  onClick={() => {
                    if (n.kind === "solo" && n.files.length === 1) pickFile(n.files[0]);
                    else { setOpenKey(n.key); setOpenVariant(null); }
                  }}
                />
              ))
            )
          ) : openNode.kind === "solo" ? (
            openNode.files.map((m, i) => <FileRow key={m.fileId} m={m} idx={i} disabled={printing} okunuyor={okunanlar.has(m.fileId)} onClick={() => pickFile(m)} />)
          ) : openMember ? (
            openMember.files.map((m, i) => <FileRow key={m.fileId} m={m} idx={i} disabled={printing} okunuyor={okunanlar.has(m.fileId)} onClick={() => pickFile(m)} />)
          ) : openNode.allShared ? (
            <>
              <p className="text-[11px] text-muted-foreground px-1 py-1">Tüm varyantlarda ortak — bir kez seç, hepsi için aynı dosya.</p>
              {openNode.sharedFiles.map((m, i) => <FileRow key={m.fileId} m={m} idx={i} disabled={printing} okunuyor={okunanlar.has(m.fileId)} onClick={() => pickFile(m)} />)}
            </>
          ) : (
            openNode.members.map((mem) => (
              <button key={mem.productId} disabled={printing} onClick={() => setOpenVariant(mem.productId)}
                className="w-full flex items-center gap-2.5 p-2 rounded-lg hover:bg-muted text-left disabled:opacity-50">
                <div className="h-9 w-9 shrink-0 rounded-md border bg-muted flex items-center justify-center overflow-hidden">
                  {mem.image ? <img src={thumbUrl(mem.image) ?? undefined} alt="" loading="lazy" className="max-w-full max-h-full object-contain" /> : <Package className="h-4 w-4 text-muted-foreground/40" />}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm truncate">{mem.label}</p>
                  <p className="text-[10px] text-muted-foreground">{mem.files.length} parça</p>
                </div>
                <ChevronRight className="h-4 w-4 text-muted-foreground shrink-0" />
              </button>
            ))
          )}
        </div>
      </DialogContent>

      {/* Tek renkli baskı onayı (Elegoo) */}
      <Dialog open={!!confirmFile} onOpenChange={(o) => !o && setConfirmFile(null)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <Play className="h-4 w-4 text-primary" /> Baskıyı başlat?
            </DialogTitle>
            <p className="text-xs text-muted-foreground mt-1">
              {target.name} üzerinde basılacak. İlerlemeyi yazıcı kartında görürsün.
            </p>
          </DialogHeader>
          {confirmFile && (
            <ParcaOzetKarti
              p={parcaBilgisi(guncel(confirmFile))}
              urunAdi={confirmFile.productName}
              urunGorseli={confirmFile.imageUrl}
              okunuyor={okunanlar.has(confirmFile.fileId)}
            />
          )}
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setConfirmFile(null)}>Vazgeç</Button>
            <Button size="sm" onClick={() => { if (confirmFile) runPrint(confirmFile.fileId, confirmFile.productName); }}>
              <Play className="h-3.5 w-3.5" /> Bas
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Dialog>
  );
}

// ───────────────────────── Özel Baskı (ürüne bağlı olmayan ad-hoc baskı) ─────────────────────────
function fmtDur(min: number | null): string {
  if (!min || min <= 0) return "—";
  const h = Math.floor(min / 60), m = min % 60;
  return h > 0 ? `${h}sa ${m}dk` : `${m}dk`;
}
interface CustomUpload {
  fileId: string; originalName: string; fileKind: "gcode" | "3mf" | "other";
  sizeBytes: number; grams: number | null; estPrintMin: number | null; thumbnail: string | null; colorCount: number;
}
function CustomPrintModal({ printers, onClose }: { printers: PanelPrinter[]; onClose: () => void }) {
  const qc = useQueryClient();
  const [picked, setPicked] = useState<{ id: string; name: string; brand: string } | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProg, setUploadProg] = useState<UploadProgress | null>(null);
  const [file, setFile] = useState<CustomUpload | null>(null);
  const [slotMode, setSlotMode] = useState(false);
  const printing = false; // baskı ARKA PLANDA → modal-içi printing durumu yok (ilerleme kartta)
  const fileRef = useRef<HTMLInputElement>(null);

  const printable = useMemo(() => printers.filter((p) => p.type !== "sim"), [printers]);
  const isBambu = picked?.brand === "bambu";
  const multiColor = picked?.brand === "bambu" || picked?.brand === "snapmaker";

  const upload = async (f: File) => {
    if (!picked) return;
    setUploading(true);
    setUploadProg({ loaded: 0, total: f.size, bytesPerSec: 0 });
    // ÖN KONTROL: aynı dosya (ad + boyut) bu yazıcının AİLESİNDE zaten varsa yeniden yükleme —
    // ikinci U1'de basmak için aynı dosyalar tekrar tekrar yükleniyordu (834 MB kopya birikti).
    try {
      const qs = new URLSearchParams({ printerId: picked.id, name: f.name, size: String(f.size) });
      const r = await fetch(`/api/custom-print/find?${qs}`);
      const j = r.ok ? ((await r.json()) as { existing?: CustomUpload | null }) : null;
      if (j?.existing) {
        setFile(j.existing);
        toast.success("Bu dosya kitaplıkta zaten var — yeniden yüklenmedi");
        setUploading(false);
        setUploadProg(null);
        return;
      }
    } catch { /* kontrol edilemedi → normal yükleme (sunucu yine de kopya açmaz) */ }
    setUploadsActive(1); // arka plan görselleştirme üretimi bu yükleme boyunca beklesin
    try {
      const data = await uploadCustomModel({ printerConfigId: picked.id, file: f, onProgress: setUploadProg });
      setFile(data as unknown as CustomUpload);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setUploadsActive(-1);
      setUploading(false);
      setUploadProg(null);
    }
  };

  // Baskıyı ARKA PLANDA başlat + modalı kapat → ilerleme kartta, hata pop-up. (Dosya YÜKLEME adımı
  // hâlâ modalda/senkron — kullanıcı dosyayı seçerken bekler; asıl "başlatma" arka plana alınır.)
  const runPrint = (fileId: string, opts: BaskiSecenekleri = {}) => {
    if (!picked) return;
    startBackgroundPrint(qc, { printerId: picked.id, fileId, label: file?.originalName || "Özel baskı", printOpts: opts });
    onClose();
  };

  // Renk eşleme adımı (Bambu/Snapmaker) — mevcut SlotStep'i yeniden kullan.
  if (slotMode && file && picked) {
    const model: PrintableModel = {
      fileId: file.fileId, productId: "__custom__", productName: file.originalName,
      imageUrl: file.thumbnail, label: null, originalName: file.originalName, sizeBytes: file.sizeBytes, gramaj: file.grams,
      estPrintMin: file.estPrintMin, hasThumbnail: !!file.thumbnail,
    };
    return (
      <SlotStep
        printerId={picked.id} model={model} isBambu={isBambu} isSnapmaker={picked.brand === "snapmaker"} printing={false} progress={null}
        onBack={() => setSlotMode(false)} onClose={onClose} onConfirm={(opts) => runPrint(file.fileId, opts)}
      />
    );
  }

  return (
    <Dialog open onOpenChange={(o) => !o && !printing && !uploading && onClose()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Upload className="h-4 w-4 text-primary" /> Özel Baskı</DialogTitle>
          <p className="text-xs text-muted-foreground mt-1">
            {!picked ? "Baskı yapacağın yazıcıyı seç." : !file ? "Bu yazıcı için baskı dosyası yükle." : "Önizle ve bas."}
          </p>
        </DialogHeader>

        {!picked ? (
          <div className="space-y-1.5 max-h-[55vh] overflow-y-auto -mx-1 px-1">
            {printable.length === 0 ? (
              <p className="text-xs text-muted-foreground text-center py-6">Bağlı yazıcı yok.</p>
            ) : (
              printable.map((p) => {
                // Çevrimdışı yazıcı SEÇİLEMEZ — eskiden yükleme başarılı olup baskı sonda patlıyordu.
                const busy = p.status === "printing" || p.status === "paused";
                return (
                  <button
                    key={p.id} disabled={busy || !p.online}
                    onClick={() => setPicked({ id: p.id, name: p.name, brand: p.brand })}
                    className="w-full flex items-center gap-2.5 p-2 rounded-lg border hover:bg-muted text-left disabled:opacity-50"
                  >
                    <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ background: p.online ? p.accent : "#9ca3af" }} />
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium truncate">{p.name}</p>
                      <p className="text-[10px] text-muted-foreground">{p.model || p.brand}{busy ? " · meşgul" : p.connection === "pending" ? " · durum bekleniyor" : !p.online ? " · çevrimdışı" : ""}</p>
                    </div>
                    <ArrowRight className="h-4 w-4 text-muted-foreground shrink-0" />
                  </button>
                );
              })
            )}
          </div>
        ) : !file ? (
          <div className="space-y-3">
            <div className="rounded-lg border bg-muted/30 px-3 py-2 text-xs flex items-center gap-2">
              <Printer className="h-3.5 w-3.5 text-primary" /> {picked.name}
              {/* Yükleme sürerken yazıcı DEĞİŞTİRİLEMEZ: dosya seçilen yazıcıya bağlı kaydediliyor —
                  ortada değiştirmek "ekranda B, baskı A'ya" tutarsızlığı yaratıyordu. */}
              <button onClick={() => setPicked(null)} disabled={uploading} className="ml-auto text-primary hover:underline disabled:opacity-40 disabled:no-underline">değiştir</button>
            </div>
            <input ref={fileRef} type="file" accept=".gcode,.gco,.g,.3mf" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(f); e.target.value = ""; }} />
            <button
              onClick={() => fileRef.current?.click()} disabled={uploading}
              className="w-full rounded-xl border-2 border-dashed py-10 px-6 flex flex-col items-center gap-2 hover:border-primary/40 hover:bg-primary/[0.03] transition-colors disabled:opacity-60"
            >
              {uploading ? <Loader2 className="h-6 w-6 animate-spin text-primary" /> : <FileBox className="h-6 w-6 text-muted-foreground/50" />}
              {uploadProg ? (
                <div className="w-full max-w-xs space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] text-muted-foreground tabular-nums">
                    <span>{(uploadProg.loaded / 1048576).toFixed(1)} / {(uploadProg.total / 1048576).toFixed(1)} MB</span>
                    <span className="font-semibold text-foreground">{uploadProg.total > 0 ? Math.min(100, Math.round((uploadProg.loaded / uploadProg.total) * 100)) : 0}%</span>
                  </div>
                  <div className="h-2 w-full rounded-full bg-muted overflow-hidden">
                    <div className="h-full rounded-full bg-primary transition-[width] duration-200" style={{ width: `${Math.max(3, uploadProg.total > 0 ? Math.round((uploadProg.loaded / uploadProg.total) * 100) : 0)}%` }} />
                  </div>
                  <div className="text-[10px] text-muted-foreground/80 tabular-nums">
                    {uploadProg.total > 0 && uploadProg.loaded >= uploadProg.total
                      ? "dosya işleniyor…" // PUT bitti, sunucu gramaj/renk/önizleme çıkarıyor — bayat hız yerine dürüst durum
                      : uploadProg.bytesPerSec > 0 ? `${(uploadProg.bytesPerSec / 1048576).toFixed(1)} MB/sn` : "başlıyor…"}
                  </div>
                </div>
              ) : (
                <>
                  <span className="text-sm font-medium">Baskı dosyası seç</span>
                  <span className="text-[11px] text-muted-foreground">{isBambu ? "çok renkli baskı için 3MF dosyası seç" : "dosyayı seçmek için tıkla"}</span>
                </>
              )}
            </button>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex gap-3">
              <div className="h-24 w-24 shrink-0 rounded-xl border bg-muted flex items-center justify-center overflow-hidden">
                {file.thumbnail ? <img src={file.thumbnail} alt="" className="max-w-full max-h-full object-contain" /> : <Box className="h-8 w-8 text-muted-foreground/30" />}
              </div>
              <div className="min-w-0 flex-1 space-y-1.5">
                <p className="text-sm font-medium truncate" title={file.originalName}>{file.originalName}</p>
                <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-muted-foreground tabular-nums">
                  <span className="inline-flex items-center gap-1"><Clock className="h-3 w-3" /> {fmtDur(file.estPrintMin)}</span>
                  <span className="inline-flex items-center gap-1"><Weight className="h-3 w-3" /> {file.grams != null ? `${Math.round(file.grams)} g` : "—"}</span>
                  {file.colorCount > 0 && <span className="inline-flex items-center gap-1"><Layers className="h-3 w-3" /> {file.colorCount} renk</span>}
                </div>
                <p className="text-[10px] text-muted-foreground/70 inline-flex items-center gap-1"><Printer className="h-3 w-3" /> {picked.name}</p>
              </div>
            </div>
            <DialogFooter className="gap-2">
              <Button variant="ghost" onClick={() => setFile(null)}>Geri</Button>
              {multiColor ? (
                <Button onClick={() => setSlotMode(true)} className="gap-1.5"><Layers className="h-4 w-4" /> Renk ayarına geç</Button>
              ) : (
                <Button onClick={() => runPrint(file.fileId)} className="gap-1.5">
                  <Play className="h-4 w-4" /> Bas
                </Button>
              )}
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
