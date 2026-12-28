"use client";

import { useCallback, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import dynamic from "next/dynamic";
import { Layers, Loader2, AlertTriangle, Minus, Plus, ArrowRight, Check, Play, Boxes, ChevronRight } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { UnconfirmedPrintStart } from "@/core/printers/print-start";
import { amsKarari } from "@/core/printers/ams-karari";
import { assignSlots, slotChoice, type PrinterSlot, type SlotChoices } from "@/core/printers/slot-assignment";
import { ParcaOzetKarti, type ParcaBilgisi } from "./parca-gorunum";
import type { PartPolygon, Cerceve } from "@/app/printers/part-map";
import type { GcodePreview } from "@/core/printers/u1-gcode";
import { SelectionSummary, SelectionGcode } from "./SelectionGcode";

// Takılı filamentin rengini/türünü değiştirme penceresi — yalnız açılınca yüklenir.
const FilamentRenkDialog = dynamic(
  () => import("./FilamentRenkDialog").then((m) => m.FilamentRenkDialog),
  { ssr: false },
);

// Parça seçim penceresi (3B dahil) yalnız açılınca yüklenir.
const BaslangicParcaDialog = dynamic(
  () => import("./BaslangicParcaDialog").then((m) => m.BaslangicParcaDialog),
  { ssr: false },
);

/**
 * Baskı akışının PAYLAŞILAN parçaları — hem Yazıcılar sayfası (StartModal/CustomPrint) hem de
 * Ürünler baskı modalı (ProductPrintModal) bunları kullanır. Renk eşleme (SlotStep) ve NDJSON
 * akışı (runPrintStream) tek yerde durur → Bambu/Snapmaker her iki girişten de basabilir.
 */

export interface PrintableModel {
  fileId: string;
  productId: string;
  productName: string;
  imageUrl: string | null;
  label: string | null;
  originalName: string;
  sizeBytes: number;
  gramaj: number | null;
  // Seçici drill-down için (opsiyonel — eski çağrılar etkilenmez):
  alias?: string | null;
  variantGroupId?: string | null;
  variantGroupName?: string | null;
  variantLabel?: string | null;
  /** storedPath dosya adı — "tüm varyantlara uygula" ile paylaşılan dosyada EŞİTTİR (dedup anahtarı). */
  shareKey?: string;
  // "Ne basıyorum?" — dosyanın kendi bilgileri (yalnız gösterim; hepsi isteğe bağlı):
  /** Tahmini baskı süresi (dk). */
  estPrintMin?: number | null;
  /** Dilimleyicinin gömdüğü önizleme var mı — görsel ayrı uçtan çekilir (`/api/models/<id>/preview`). */
  hasThumbnail?: boolean;
  /** Kullanılan filament renkleri (#RRGGBB). */
  renkler?: string[];
  fileType?: string;
  sliced?: boolean | null;
  /** Yüklenme anı (ISO). */
  createdAt?: string | null;
}

/** Baskı modelinden ortak parça görünümünün beklediği biçim. */
export function parcaBilgisi(m: PrintableModel): ParcaBilgisi {
  return {
    id: m.fileId, label: m.label, originalName: m.originalName, sizeBytes: m.sizeBytes, gramaj: m.gramaj,
    estPrintMin: m.estPrintMin ?? null, hasThumbnail: m.hasThumbnail, renkler: m.renkler,
    fileType: m.fileType, sliced: m.sliced, createdAt: m.createdAt ?? null,
  };
}
export type { PrinterSlot } from "@/core/printers/slot-assignment";
export type PrintProg = {
  stage: "download" | "status" | "settle" | "pack" | "upload" | "reconnect" | "start" | "confirm" | "parts" | "done";
  pct: number | null;
  /** Bu aşamanın tahmini kalan süresi (sn). Hesaplanamıyorsa null — o zaman hiç gösterilmez. */
  kalanSn?: number | null;
  /** Bağlantı koptu, aktarım yeniden deneniyor (deneme no / toplam). */
  yeniden?: { n: number; toplam: number } | null;
};
export type PrintPrefs = {
  timelapse: boolean; bedLeveling: boolean; flowCali: boolean;
  /** Yalnız bu baskı için: U1'in boş tabla kontrolü atlanır. */
  tablaTemiz?: boolean;
  /** Baskı bitince boşaltılacak kafalar (U1, 0 tabanlı). */
  bitinceBosalt?: number[];
};
/** Başlatma penceresinin baskıya geçirdiği seçenekler (tüm girişler aynı tipi kullanır). */
export type BaskiSecenekleri = {
  amsMapping?: number[];
  useAms?: boolean;
  prefs?: PrintPrefs;
  /** Baskı başlarken iptal edilecek parçalar (yazıcının göreceği adlar/kimlikler). */
  skipParts?: string[];
  /** Varsa yalnız önizlemedeki G-code basılır. skipParts seçimi doğrulamak için gider. */
  preparedToken?: string;
};
interface FileColor { index: number; hex: string; type: string; grams: number | null }
interface ColorInfo { colors: FileColor[]; source: string; fileKind: "gcode" | "3mf" | "other"; originalName?: string; missing?: boolean }

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const r = await fetch(url, init);
  if (!r.ok) {
    const body = await r.json().catch(() => ({}));
    // Kullanıcıya adres/durum kodu düşmesin — sade bir mesaj yeter.
    throw new Error(body?.error || "Bilgiler alınamadı");
  }
  return r.json() as Promise<T>;
}

/**
 * Modeli yazıcıya yükle + baskıyı başlat (NDJSON akışını satır satır oku → ilerleme).
 * Başarıda çözülür, hata mesajıyla throw eder. Toast/kapatma/invalidate çağırana bırakılır.
 */
export async function runPrintStream(
  fileId: string,
  opts: BaskiSecenekleri & {
    /**
     * Hedef yazıcı. Verilmezse dosyanın yüklendiği yazıcı. Aynı ailedeki (aynı marka + model)
     * başka bir yazıcı da olabilir — iki U1 aynı dosyayı basar.
     */
    printerId?: string;
  },
  onProgress: (p: PrintProg) => void,
): Promise<{ uyari: string | null }> {
  const res = await fetch(`/api/models/${fileId}/print`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      amsMapping: opts.amsMapping,
      useAms: opts.useAms,
      prefs: opts.prefs,
      printerId: opts.printerId,
      skipParts: opts.skipParts?.length ? opts.skipParts : undefined,
      preparedToken: opts.preparedToken,
    }),
  }).catch(() => { throw new UnconfirmedPrintStart(); });
  if (!res.ok) {
    const j = await res.json().catch(() => null);
    if (typeof j?.error === "string") throw new Error(j.error);
    if (res.status === 408 || res.status >= 500) throw new UnconfirmedPrintStart();
    throw new Error("Baskı isteği kabul edilmedi (HTTP " + res.status + ").");
  }
  if (!res.body) throw new UnconfirmedPrintStart();
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  /** Baskıyı durdurmayan uyarı (ör. seçilen parçalar iptal edilemedi) — başarıdan sonra gösterilir. */
  let uyari: string | null = null;

  /**
   * KALAN SÜRE burada hesaplanır, bileşende değil.
   *
   * Yazıcıya aktarım Bambu'nun FTP hızıyla sınırlı (ölçüldü: 183 KB/sn) ve büyük dosyada
   * dakikaları bulabiliyor; hızlandıramadığımız bir bekleme en azından ne kadar süreceğini
   * söylemeli. Zamanı akışın kendisi biliyor — React'e taşımak efekt içinde setState
   * gerektirirdi ve o da zincirleme render demek.
   */
  let asama = "";
  let asamaT0 = 0;
  let baslangicYuzdesi = 0;
  let yeniden: PrintProg["yeniden"] = null;
  const ilerle = (stage: PrintProg["stage"], pct: number | null): void => {
    if (stage !== asama) {
      // Yeni aşamaya geçen işte önceki kopma uyarısı ve süre hesabı taşınmaz.
      if (asama) yeniden = null;
      asama = stage;
      asamaT0 = Date.now();
      baslangicYuzdesi = yeniden ? pct ?? 0 : 0;
    }
    let kalanSn: number | null = null;
    if (pct != null && pct - baslangicYuzdesi >= 5 && pct < 100) {
      const gecen = (Date.now() - asamaT0) / 1000;
      if (gecen >= 1.5) { // ilk saniyede tahmin savruluyor
        const kalan = (gecen * (100 - pct)) / (pct - baslangicYuzdesi);
        if (kalan > 2 && kalan < 3600) kalanSn = Math.round(kalan);
      }
    }
    onProgress({ stage, pct, kalanSn, yeniden });
  };
  try {
    akis: for (;;) {
      const { value, done } = await reader.read().catch(() => { throw new UnconfirmedPrintStart(); });
      if (done && !buf) throw new UnconfirmedPrintStart();
      buf += done ? dec.decode() + "\n" : dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev: { stage: string; pct?: number | null; message?: string; belirsiz?: boolean; retry?: number; of?: number; kalanSn?: number };
        try { ev = JSON.parse(line); } catch { continue; }
        if (typeof ev.retry === "number") {
          yeniden = { n: ev.retry, toplam: typeof ev.of === "number" ? ev.of : ev.retry };
          asama = ""; // kalan süre tahmini yeni denemeden başlasın
        }
        if (ev.stage === "error") {
          if (ev.belirsiz) throw new UnconfirmedPrintStart(ev.message);
          throw new Error(ev.message || "Baskı başlatılamadı");
        }
        if (ev.stage === "done") break akis;
        else if (ev.stage === "warn") uyari = ev.message || null;
        else if (ev.stage === "settle") {
          // Önceki baskı az önce bitti: yazıcı toparlanıyor — sunucunun geri sayımı (60 sn'lik pencere).
          const kalan = typeof ev.kalanSn === "number" ? Math.max(0, ev.kalanSn) : null;
          onProgress({ stage: "settle", pct: kalan != null ? Math.round(((60 - Math.min(60, kalan)) / 60) * 100) : null, kalanSn: kalan, yeniden: null });
        }
        else if (ev.stage === "status" || ev.stage === "reconnect" || ev.stage === "start" || ev.stage === "confirm" || ev.stage === "parts") ilerle(ev.stage, null);
        else if (ev.stage === "download") ilerle("download", ev.pct ?? null); // R2 → sunucu (gerçek %)
        else if (ev.stage === "pack") ilerle("pack", ev.pct ?? null); // U1: gönderim öncesi sıkıştırma
        else ilerle("upload", ev.pct ?? null);
      }
    }
  } finally {
    reader.releaseLock();
  }
  onProgress({ stage: "done", pct: 100, kalanSn: null });
  // Baskı başladı → arka planda görselleştirme varlıkları (inşa kareleri, md5 anahtarıyla) —
  // yazıcı kartındaki "canlı dolan model" bu baskıda ve sonrakilerde hazır olsun. Dinamik import:
  // three.js ancak burada (arka planda) yüklenir; baskı akışının kendisini asla etkilemez.
  if (!opts.preparedToken) void import("@/lib/gcode-viz/viz-pipeline")
    .then((m) => m.ensureVizAssetsAfterPrint(fileId))
    .catch(() => { /* görselleştirme opsiyonel */ });
  return { uyari };
}

/** Kalan süreyi kısa ve okunur yaz. */
function kalanMetni(sn: number): string {
  if (sn < 60) return `~${sn} sn kaldı`;
  const dk = Math.round(sn / 60);
  return `~${dk} dk kaldı`;
}

export function PrintProgress({ p }: { p: PrintProg }) {
  const label =
    p.stage === "download" ? "Buluttan indiriliyor…"
      : p.stage === "status" ? "Yazıcı kontrol ediliyor…"
      : p.stage === "reconnect" ? "Dosya hazır. Yazıcıdan güncel durum bekleniyor…"
      : p.stage === "settle" ? "Yazıcı önceki baskıyı bitiriyor…"
        : p.stage === "pack" ? "Dosya sıkıştırılıyor…"
          : p.stage === "start" ? "Baskı komutu gönderiliyor…"
            : p.stage === "confirm" ? "Yazıcı baskıya hazırlanıyor…"
            : p.stage === "parts" ? "Seçtiğin parçalar iptal ediliyor…"
              : p.stage === "done" ? "Başlatıldı 🎉"
                : "Yazıcıya yükleniyor…";
  const showPct = (p.stage === "upload" || p.stage === "download" || p.stage === "pack" || p.stage === "settle") && p.pct != null;
  return (
    <div className="space-y-1.5 rounded-lg border bg-muted/30 p-2.5">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-muted-foreground flex items-center gap-1.5">
          {p.stage !== "done" && <Loader2 className="h-3 w-3 animate-spin" />}{label}
        </span>
        {showPct && (
          <span className="flex items-center gap-2 tabular-nums">
            {p.kalanSn != null && (
              <span className="text-muted-foreground/80 text-[10px]">{kalanMetni(p.kalanSn)}</span>
            )}
            <span className="font-semibold">{p.pct}%</span>
          </span>
        )}
      </div>
      <div className="h-2 rounded-full bg-muted overflow-hidden">
        {showPct ? (
          <div className="h-full bg-primary rounded-full transition-all duration-200" style={{ width: `${p.pct}%` }} />
        ) : (
          <div className="h-full w-1/2 bg-primary/70 rounded-full animate-pulse" />
        )}
      </div>
    </div>
  );
}

type SlotProps = {
  printerId: string; model: PrintableModel; isBambu: boolean; isSnapmaker?: boolean; printing: boolean; progress: PrintProg | null;
  onBack: () => void; onClose: () => void;
  onConfirm: (opts: BaskiSecenekleri) => void;
};

export function SlotStep(props: SlotProps) {
  return <SlotForm key={JSON.stringify([props.printerId, props.model.fileId])} {...props} />;
}

function SlotForm({
  printerId, model, isBambu, isSnapmaker, printing, progress, onBack, onClose, onConfirm,
}: SlotProps) {
  // Her açılışta mevcut makineyi doğrula. Aktarım başladığında ek yoklamaya gerek yok.
  const slotsQ = useQuery<{
    type: string; slots: PrinterSlot[]; fromSnapshot?: boolean; error?: string;
    /** Bambu: AMS takılı mı (false = yok → dış makara). Bilinmiyorsa gelmez. */
    amsVar?: boolean | null;
    harici?: { renk: string; tip: string } | null;
  }>({
    queryKey: ["printer-slots", printerId],
    queryFn: ({ signal }) => fetchJson(`/api/printers/${encodeURIComponent(printerId)}/slots`, { signal }),
    enabled: !printing,
    staleTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchInterval: q => q.state.data?.fromSnapshot || q.state.status === "error" ? 30_000 : 15_000,
  });
  const waitingForSlots = !slotsQ.isFetchedAfterMount && slotsQ.isFetching;
  const unverified = slotsQ.isError || slotsQ.isPaused || !!slotsQ.data?.fromSnapshot;
  const colorsQ = useQuery<ColorInfo>({
    queryKey: ["model-colors", model.fileId, model.sizeBytes],
    queryFn: () => fetchJson(`/api/models/${encodeURIComponent(model.fileId)}/colors`),
    // Bulut kesintisinde gelen boş yanıt bir sonraki açılışta yeniden denensin.
    staleTime: q => q.state.data?.missing ? 0 : Infinity,
    gcTime: 24 * 60 * 60_000,
  });
  const isLoading = colorsQ.isLoading || (!colorsQ.data?.colors.length && colorsQ.isFetching);
  /**
   * DOSYANIN PARÇALARI — "bazı parçaları basma" seçimi. Dosya içeriğine bağlı → uzun süre taze.
   * Yalnız 2+ etiketli parça varsa satır görünür; okunamazsa sessizce gizlenir (baskıyı engellemez).
   */
  const partsQ = useQuery<{
    parts: PartPolygon[]; neden?: string; unavailable?: boolean; frame: Cerceve | null;
    canOptimize?: boolean;
    model3d: { fileId: string; cacheKey: string } | null;
  }>({
    queryKey: ["model-parts", model.fileId, printerId, model.sizeBytes],
    queryFn: () => fetchJson(`/api/models/${encodeURIComponent(model.fileId)}/parts?printerId=${encodeURIComponent(printerId)}`),
    staleTime: q => q.state.data?.unavailable ? 0 : 30 * 60_000,
    gcTime: 60 * 60_000,
    retry: false,
  });
  const dosyaParcalari = partsQ.data?.parts ?? [];
  const parcaSecimi = dosyaParcalari.length >= 2;
  const [atlanacakParcalar, setAtlanacakParcalar] = useState<string[]>([]);
  const [optimize, setOptimize] = useState(false);
  const [prepared, setPrepared] = useState<{ key: string; preview: GcodePreview } | null>(null);
  const changeOptimization = (enabled: boolean) => {
    setPrepared(null);
    setOptimize(enabled);
  };
  const selectionKey = JSON.stringify([model.fileId, printerId, atlanacakParcalar]);
  const acceptPreview = useCallback((p: GcodePreview | null) => {
    setPrepared(p ? { key: selectionKey, preview: p } : null);
  }, [selectionKey]);
  const canOptimize = (!!isSnapmaker || isBambu) && !!partsQ.data?.canOptimize && parcaSecimi;
  const preview = optimize && canOptimize && prepared?.key === selectionKey ? prepared.preview : null;
  const [renkYuvasi, setRenkYuvasi] = useState<PrinterSlot | null>(null);
  const renkDuzenlenir = isBambu || !!isSnapmaker;
  const [parcaPenceresi, setParcaPenceresi] = useState(false);

  const slots = useMemo(() => slotsQ.data?.slots ?? [], [slotsQ.data]);
  // AMS TAKILI DEĞİL: yuva seçimi yok, baskı dış makaradan (bkz. core/printers/ams-karari).
  const amsYok = isBambu && slotsQ.data?.amsVar === false && !unverified;
  const harici = slotsQ.data?.harici ?? null;
  // Slot okunamazsa numarayla yine de eşlemek için 4 jenerik slot
  const pickSlots: PrinterSlot[] = slots.length
    ? slots
    : [0, 1, 2, 3].map((n) => ({ slot: n, color: "#9ca3af", type: "", empty: false }));

  const fileColors = useMemo(() => colorsQ.data?.colors ?? [], [colorsQ.data]);
  const usingFile = fileColors.length > 0;
  const fileKind = colorsQ.data?.fileKind;
  // Ham .gcode'da (Bambu) AMS eşlemesi UYGULANMAZ (sıra dilimde sabit, .3mf'te uygulanır) → uyar.
  const rawGcodeBambu = isBambu && fileKind === "gcode";

  const [manualCount, setManualCount] = useState(1);
  const [useAms, setUseAms] = useState(true);
  const [prefs, setPrefs] = useState<PrintPrefs>({ timelapse: false, bedLeveling: false, flowCali: false });
  const [manual, setManual] = useState<SlotChoices>({});

  const printColors: FileColor[] = useMemo(
    () => (usingFile ? fileColors : Array.from({ length: manualCount }, (_, i) => ({ index: i, hex: "#9ca3af", type: "", grams: null }))),
    [usingFile, fileColors, manualCount]
  );
  const colorCount = preview?.after.tools.length ?? printColors.length;
  const ams = unverified ? amsKarari(null, useAms, colorCount) : amsKarari(slotsQ.data?.amsVar, useAms, colorCount);
  const amsHatasi = isBambu ? ams.hata ??
    (preview && colorCount > 1 && !useAms ? "Kalan renkler için çok renkli besleyiciyi aç." : null) : null;

  // Sadece elle seçilen satırları sakla. Eski ekrandaki otomatik eşlemeyi sabitleme.
  const manualAms = isBambu && !amsYok && useAms && (unverified || !slots.length);
  const rows = assignSlots(printColors, pickSlots, manual, isBambu, usingFile, manualAms);
  const activeTools = preview?.after.tools;
  const active = rows.filter((_, i) => !activeTools || activeTools.includes(printColors[i].index));
  const activeHeads = active.map(row => row.slot);
  const needsSlots = !isBambu || (!amsYok && useAms);
  const changed = needsSlots && active.some(row => row.changed);
  const emptyAms = isBambu && needsSlots && active.some(row => row.slot < 0);
  // Boş kafaya atanan renk: baskı başlar ama o renge gelince durur → başlamadan söyle.
  const bosKafalar = isSnapmaker && !unverified && slots.length
    ? [...new Set(activeHeads)].filter(h => slots.find(s => s.slot === h)?.empty).map(h => h + 1).sort((a, b) => a - b) : [];
  const assignReady = !isLoading && !slotsQ.isFetching && !changed && !emptyAms;
  const setCount = (n: number) => setManualCount(Math.max(1, Math.min(4, n)));
  const missingTool = activeTools?.some((tool) => !fileColors.some((c) => c.index === tool));
  const dupHeads = !!isSnapmaker && assignReady && new Set(activeHeads).size !== activeHeads.length;
  /**
   * GEÇERSİZ KAFA — yazıcıda olmayan bir kafaya atama.
   *
   * Snapmaker varsayılanı "dilimlendiği kafa" (color.index). Dilimleyici projesinde 4'ten fazla
   * filament tanımlıysa bir rengin indeksi 4 veya daha büyük olabilir; o kafa fiziksel olarak
   * YOKTUR. Eskiden bu sessizce yutuluyordu (eşleme tablosuna 4 ve üstü hiç yazılmıyordu ve
   * renk yanlış kafadan basılıyordu). Artık tablo eksiksiz gönderildiği için geçersiz hedefi
   * başlamadan durduruyoruz — yanlış renkle basmaktansa kullanıcıdan seçim istemek doğru.
   */
  const invalidHeads = !!isSnapmaker && assignReady && activeHeads.some(v => !pickSlots.some(slot => slot.slot === v));
  const invalidParts = atlanacakParcalar.length > 0 && (!parcaSecimi ||
    atlanacakParcalar.length >= dosyaParcalari.length ||
    atlanacakParcalar.some(name => !dosyaParcalari.some(part => part.name === name)));
  const selectionBlocked = invalidParts || (optimize && (!preview || !!missingTool || !atlanacakParcalar.length));

  const blocked = printing || selectionBlocked || !assignReady || dupHeads || invalidHeads || bosKafalar.length > 0 ||
    !!amsHatasi || (rawGcodeBambu && printColors.length > 1);
  const start = () => {
    if (blocked) return;
    const skipParts = parcaSecimi && atlanacakParcalar.length ? atlanacakParcalar : undefined;
    // ams_mapping: dilimleyici filament index'ine göre yerleştir, boşlukları -1 ile doldur
    const maxIdx = printColors.reduce((m, c) => Math.max(m, c.index), 0);
    const map = Array.from({ length: maxIdx + 1 }, () => -1);
    printColors.forEach((c, i) => {
      if (!activeTools || activeTools.includes(c.index)) map[c.index] = rows[i].slot;
    });
    if (isBambu) {
      const { useAms: amsIle } = ams;
      onConfirm({ useAms: !!amsIle, amsMapping: amsIle ? map : undefined, prefs, skipParts, preparedToken: preview?.token });
    }
    else onConfirm({ amsMapping: map, prefs, skipParts, preparedToken: preview?.token });
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !printing && onClose()}>
      <DialogContent className="max-w-lg max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Layers className="h-4 w-4 text-primary" /> Renk Eşleme — {model.productName}</DialogTitle>
          <p className="text-xs text-muted-foreground mt-1">
            {waitingForSlots
              ? "Baskı ayarlarını filamentler okunurken düzenleyebilirsin."
              : amsYok
              ? "Yazıcıda AMS takılı değil — baskı dıştaki makaradan yapılır."
              : isBambu
              ? "Renkler baskı dosyasından okundu. Her renk için hangi makarayı kullanacağını seç."
              : "Renkler baskı dosyasından okundu. Her renk için hangi kafayı kullanacağını seç."}
          </p>
        </DialogHeader>

        {/* NE BASIYORUM: büyük görsel, süre, gramaj, renkler — başlatmadan önceki son bakış. */}
        {preview ? <SelectionSummary preview={preview} original={dosyaParcalari} frame={partsQ.data?.frame} bambu={isBambu} /> : <ParcaOzetKarti
          p={parcaBilgisi(model)}
          urunAdi={model.productId === "__custom__" ? null : model.productName}
          urunGorseli={model.imageUrl?.startsWith("data:") ? null : model.imageUrl}
          renkler={fileColors.map((c) => c.hex)}
        />}

        {isLoading ? (
          <div className="py-10 text-center text-muted-foreground"><Loader2 className="h-4 w-4 mx-auto animate-spin" /></div>
        ) : (
          <div className="flex-1 overflow-y-auto -mx-1 px-1 space-y-3">
            {unverified && !waitingForSlots && (
              <div role="status" className="flex items-center gap-2 text-xs text-amber-500">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{slots.length ? "Son bilinen renkler gösteriliyor. Baskıdan önce filamentleri kontrol et." : "Yazıcıdan güncel renkler alınamadı."}</span>
                <Button variant="outline" size="sm" disabled={slotsQ.isFetching || printing}
                  onClick={() => void slotsQ.refetch()}>Yenile</Button>
              </div>
            )}
            {waitingForSlots ? (
              <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-4 w-4 animate-spin" />Yazıcıdaki filamentler okunuyor…
              </div>
            ) : amsYok ? (
              <div className="flex items-center gap-2 text-[11px] text-muted-foreground motion-safe:animate-in motion-safe:fade-in duration-300">
                <span className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-foreground">
                  <span className="h-4 w-4 rounded-full border border-black/20 shrink-0" style={{ background: harici?.renk ?? "#9ca3af" }} />
                  Dış makara{harici?.tip ? ` · ${harici.tip}` : ""}
                </span>
              </div>
            ) : slots.length > 0 ? (
              <div>
                <p className="text-[11px] text-muted-foreground mb-1.5">
                  {unverified ? "Son bilinen renkler" : renkDuzenlenir ? "Yazıcıdaki renkler — değiştirmek için üstüne tıkla" : "Yazıcıdaki renkler — değiştirmek için yazıcı ekranını kullan"}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {slots.map((s) => {
                    const tiklanir = renkDuzenlenir && !s.empty && !printing && !unverified;
                    return (
                      <button
                        key={s.slot}
                        type="button"
                        disabled={!tiklanir}
                        onClick={() => setRenkYuvasi(s)}
                        title={tiklanir ? "Rengini değiştir" : undefined}
                        className={cn(
                          "inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-all duration-150",
                          tiklanir ? "cursor-pointer hover:border-primary/50 hover:bg-primary/10 active:scale-95" : "cursor-default",
                        )}
                      >
                        <span className="font-bold tabular-nums">{s.slot + 1}</span>
                        <span className="h-4 w-4 rounded-full border border-black/20 shrink-0 transition-colors duration-300" style={{ background: s.color }} />
                        {s.empty ? "boş" : s.type || "—"}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                Yazıcıdaki renkler okunamadı. Numarayla eşleyebilirsin.
              </p>
            )}

            {!usingFile && (
              <div className="rounded-md border border-amber-500/30 bg-amber-500/5 p-2.5 space-y-2">
                <p className="text-[11px] text-amber-400 flex items-start gap-1.5">
                  <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0" />
                  {colorsQ.data?.missing ? "Dosya bu cihazda yok." : "Dosyadan renk okunamadı — renk sayısını elle seç."}
                </p>
                <div className="flex items-center gap-2">
                  <span className="text-xs">Renk sayısı</span>
                  <div className="flex items-center gap-1 ml-auto">
                    <Button size="icon" variant="outline" className="h-7 w-7" onClick={() => setCount(manualCount - 1)} disabled={manualCount <= 1}><Minus className="h-3.5 w-3.5" /></Button>
                    <span className="w-6 text-center font-bold tabular-nums">{manualCount}</span>
                    <Button size="icon" variant="outline" className="h-7 w-7" onClick={() => setCount(manualCount + 1)} disabled={manualCount >= 4}><Plus className="h-3.5 w-3.5" /></Button>
                  </div>
                </div>
              </div>
            )}

            <div className="space-y-1.5">
              {usingFile && (
                <p className="text-[11px] text-muted-foreground truncate">
                  Baskıda <b>{activeTools?.length ?? printColors.length}</b> renk · <span className="font-mono">{colorsQ.data?.originalName}</span>
                </p>
              )}
              {printColors.map((c, i) => {
                if (activeTools && !activeTools.includes(c.index)) return null;
                const { slot: chosen, changed: needsReview } = rows[i];
                return (
                  <div key={i} className="flex items-center gap-2.5 rounded-lg border p-2">
                    <div className="flex items-center gap-2 w-[124px] shrink-0">
                      <span className="h-7 w-7 rounded-md border shadow-inner shrink-0" style={{ background: c.hex }} />
                      <div className="min-w-0">
                        <p className="text-xs font-medium truncate">{preview ? `Kanal ${c.index + 1}` : `Renk ${i + 1}`}</p>
                        <p className="text-[10px] text-muted-foreground truncate font-mono">
                          {(c.type ? `${c.type} ` : "") + (usingFile ? c.hex : "")}{!preview && c.grams != null ? ` · ${c.grams}g` : ""}
                        </p>
                      </div>
                    </div>
                    <ArrowRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    {waitingForSlots ? (
                      <div className="h-6 w-28 rounded bg-muted animate-pulse" />
                    ) : amsYok ? (
                      <span className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px]">
                        <span className="h-3 w-3 rounded-full border border-black/10" style={{ background: harici?.renk ?? "#9ca3af" }} />
                        Dış makara
                      </span>
                    ) : (
                    <div className="flex gap-1.5 flex-wrap flex-1">
                      {pickSlots.map((s) => {
                        const sel = chosen === s.slot && !needsReview;
                        return (
                          <button
                            key={s.slot}
                            aria-pressed={sel}
                            disabled={printing || ((isBambu || !!isSnapmaker) && !!s.empty && !unverified)}
                            onClick={() => setManual(prev => ({ ...prev, [c.index]: slotChoice(s) }))}
                            title={`${isBambu ? "Makara" : "Kafa"} ${s.slot + 1}${s.type ? ` · ${s.type}` : ""}`}
                            className={cn("flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors disabled:opacity-50", sel ? "border-primary bg-primary/10 ring-1 ring-primary/30" : "border-border hover:bg-muted")}
                          >
                            <span className="font-bold tabular-nums">{s.slot + 1}</span>
                            <span className="h-3 w-3 rounded-full border border-black/10" style={{ background: s.color }} />
                            {sel && <Check className="h-3 w-3 text-primary" />}
                          </button>
                        );
                      })}
                    </div>
                    )}
                  </div>
                );
              })}
            </div>

            {rawGcodeBambu && printColors.length > 1 && !amsYok ? (
              <div className="rounded-lg border border-destructive/45 bg-destructive/10 px-3 py-2 text-[11px] text-destructive flex items-start gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0" />
                <span>
                  Bu dosya çok renkli basılamaz — Bambu Studio&apos;da <strong>3MF</strong> olarak kaydedip yeniden yükle.
                </span>
              </div>
            ) : rawGcodeBambu && !amsYok ? (
              <p className="text-[11px] text-amber-400 flex items-start gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0" />
                Filamentleri yukarıdaki sıraya göre tak.
              </p>
            ) : null}

            {!isBambu && (
              <p className="text-[11px] text-muted-foreground flex items-start gap-1.5">
                <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0 text-amber-500" />
                Filamentin seçtiğin kafada olduğundan emin ol.
              </p>
            )}

            {/* PARÇALAR — basılmasını istemediğin parçaları baskı başlamadan seç. */}
            {parcaSecimi && (
              <div className="space-y-1.5 pt-2 border-t border-border/50 motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 duration-300">
                <p className="text-[11px] text-muted-foreground">Parçalar</p>
                <button
                  onClick={() => setParcaPenceresi(true)}
                  disabled={printing}
                  className="group w-full flex items-center gap-2.5 rounded-lg border px-2.5 py-2 text-xs text-left transition-all hover:bg-muted hover:border-primary/40 active:scale-[0.99] disabled:opacity-50"
                >
                  <span className="flex h-7 w-7 items-center justify-center rounded-md bg-primary/10 text-primary shrink-0">
                    <Boxes className="h-4 w-4" />
                  </span>
                  <span className="flex-1 min-w-0">
                    {atlanacakParcalar.length ? (
                      <>
                        <span className="font-semibold tabular-nums">{dosyaParcalari.length - atlanacakParcalar.length}</span>
                        <span className="text-muted-foreground tabular-nums"> / {dosyaParcalari.length} parça seçildi</span>
                      </>
                    ) : (
                      <span>
                        <span className="font-semibold tabular-nums">{dosyaParcalari.length}</span>
                        <span className="text-muted-foreground"> parçanın hepsi basılacak</span>
                      </span>
                    )}
                  </span>
                  <span className="inline-flex items-center gap-0.5 text-primary font-medium">
                    Seç <ChevronRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                  </span>
                </button>
                {canOptimize && atlanacakParcalar.length > 0 && (
                  <label className="flex items-center gap-2 py-1 text-xs font-medium cursor-pointer">
                    <input type="checkbox" checked={optimize} disabled={printing}
                      onChange={(e) => changeOptimization(e.target.checked)} />
                    Kayıtlı G-code’da gereksiz hareketleri azalt{isBambu && " (deneysel)"}
                  </label>
                )}
                {optimize && canOptimize && (
                  <SelectionGcode key={selectionKey} fileId={model.fileId} printerId={printerId} bambu={isBambu}
                    skip={atlanacakParcalar} printing={printing}
                    preview={preview} onPreview={acceptPreview} onUseNormal={() => changeOptimization(false)} />
                )}
                {atlanacakParcalar.length > 0 && !optimize && (
                  <p className="text-[11px] text-muted-foreground">
                    Atlanan parçalara ait hareketler{isSnapmaker ? " ve kafa değişimleri" : isBambu ? " ve AMS geçişleri" : ""} sürebilir.
                    {canOptimize && "Seçimin etkisini görmek için optimizasyonu aç."}
                  </p>
                )}
              </div>
            )}

            {/* Baskı/calibration seçenekleri — Bambu (MQTT param) + Snapmaker U1 (native print_task_config
                tercihi: BED_LEVEL/FLOW_CALIBRATE/TIME_LAPSE_CAMERA; gcode'a DOKUNMAZ, priming'i bozmaz).
                Elegoo'da bu seçenekler yok. */}
            {(isBambu || isSnapmaker) && (
              <div className="space-y-1.5 pt-2 border-t border-border/50">
                <p className="text-[11px] text-muted-foreground">Baskı seçenekleri</p>
                {([
                  { k: "bedLeveling" as const, label: "Otomatik tabla terazileme" },
                  { k: "flowCali" as const, label: "Akış kalibrasyonu" },
                  { k: "timelapse" as const, label: "Hızlandırılmış video kaydı" },
                  ...(isSnapmaker ? [{ k: "tablaTemiz" as const, label: "Tabla boş, kontrolü atla (yaklaşık 1 dk kazandırır)" }] : []),
                ]).map((o) => (
                  <button key={o.k} onClick={() => setPrefs((p) => ({ ...p, [o.k]: !p[o.k] }))} className="flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground w-full">
                    <span className={cn("h-4 w-4 rounded border flex items-center justify-center shrink-0", prefs[o.k] ? "bg-primary border-primary" : "border-border")}>
                      {prefs[o.k] && <Check className="h-3 w-3 text-primary-foreground" />}
                    </span>
                    {o.label}
                  </button>
                ))}
              </div>
            )}

            {/* Yalnız rengi değişecek kafalar: her baskıda boşaltmak filamenti ve ucu yıpratır. */}
            {isSnapmaker && !waitingForSlots && slots.some((s) => !s.empty) && (
              <div className="flex flex-wrap items-center gap-1.5 pt-2 border-t border-border/50">
                <span className="mr-1 text-xs text-muted-foreground">Baskı bitince boşalt</span>
                {slots.filter((s) => !s.empty).map((s) => {
                  const sec = !!prefs.bitinceBosalt?.includes(s.slot);
                  return (
                    <button key={s.slot} type="button" aria-pressed={sec} disabled={printing}
                      title={`${s.slot + 1}. kafa`}
                      onClick={() => setPrefs((p) => {
                        const eski = p.bitinceBosalt ?? [];
                        return { ...p, bitinceBosalt: sec ? eski.filter((k) => k !== s.slot) : [...eski, s.slot] };
                      })}
                      className={cn("flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-all active:scale-95",
                        sec ? "border-primary bg-primary/10 ring-1 ring-primary/30" : "border-border hover:bg-muted")}>
                      <span className="font-bold tabular-nums">{s.slot + 1}</span>
                      <span className="h-3 w-3 rounded-full border border-black/10" style={{ background: s.color }} />
                      {sec && <Check className="h-3 w-3 text-primary motion-safe:animate-in motion-safe:zoom-in-50" />}
                    </button>
                  );
                })}
              </div>
            )}

            {isBambu && !amsYok && (
              <button onClick={() => setUseAms((v) => !v)} className="flex items-center gap-2 text-xs text-muted-foreground hover:text-foreground">
                <span className={cn("h-4 w-4 rounded border flex items-center justify-center", useAms ? "bg-primary border-primary" : "border-border")}>
                  {useAms && <Check className="h-3 w-3 text-primary-foreground" />}
                </span>
                Çok renkli besleyiciyi kullan (kapalıysa dıştaki makaradan basar)
              </button>
            )}
          </div>
        )}

        {amsHatasi && (
          <p className="text-[11px] text-destructive flex items-start gap-1.5 motion-safe:animate-in motion-safe:fade-in duration-300">
            <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0" />
            {amsHatasi}
          </p>
        )}

        {changed && (
          <p role="alert" className="text-[11px] text-amber-500">
            Elle seçtiğin yuvadaki filament değişti. İşaretsiz renk için yuvayı tekrar seç.
          </p>
        )}
        {emptyAms && !waitingForSlots && (
          <p role="alert" className="text-[11px] text-destructive">{manualAms
            ? "Güncel AMS bilgisi alınamadı. Her renk için makara numarasını elle seç."
            : "AMS’te dolu makara görünmüyor. Yüklü makaraları kontrol et."}</p>
        )}
        {bosKafalar.length > 0 && !waitingForSlots && !dupHeads && (
          <p role="alert" className="text-[11px] text-destructive flex items-start gap-1.5 motion-safe:animate-in motion-safe:fade-in duration-300">
            <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0" />
            {bosKafalar.join(" ve ")}. kafada filament yok. Filament tak ya da başka kafa seç.
          </p>
        )}
        {dupHeads && (
          <p className="text-[11px] text-destructive flex items-start gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0" />
            İki renk aynı kafaya atanamaz — her renge farklı bir kafa seç.
          </p>
        )}

        {invalidHeads && (
          <p className="text-[11px] text-destructive flex items-start gap-1.5">
            <AlertTriangle className="h-3.5 w-3.5 mt-px shrink-0" />
            Bir renk yazıcıda olmayan bir kafaya atanmış — her renk için yukarıdan bir kafa seç.
          </p>
        )}

        {(invalidParts || missingTool || (optimize && !canOptimize)) && (
          <p className="text-[11px] text-destructive" role="alert">
            Seçilen dosyanın renkleri veya parçaları doğrulanamadı. Dosyayı tekrar aç.
          </p>
        )}
        {progress && <div className="mt-1"><PrintProgress p={progress} /></div>}

        {renkYuvasi && (
          <FilamentRenkDialog
            printerId={printerId}
            isBambu={isBambu}
            slot={renkYuvasi.slot}
            mevcut={{ color: renkYuvasi.color, type: renkYuvasi.type }}
            onClose={() => setRenkYuvasi(null)}
          />
        )}

        {parcaPenceresi && (
          <BaslangicParcaDialog
            parts={dosyaParcalari}
            frame={partsQ.data?.frame ?? null}
            model3d={partsQ.data?.model3d ?? null}
            secilenler={atlanacakParcalar}
            toolColors={fileColors.map((c) => c.hex)}
            onKaydet={(liste) => {
              // Normal atlamaya geçen kullanıcı seçimi düzenlediğinde aynı hataya geri dönmesin.
              setOptimize(canOptimize && liste.length > 0 && (atlanacakParcalar.length ? optimize : !isBambu));
              if (JSON.stringify(liste) !== JSON.stringify(atlanacakParcalar)) {
                setPrepared(null);
                setAtlanacakParcalar(liste);
              }
              setParcaPenceresi(false);
            }}
            onClose={() => setParcaPenceresi(false)}
          />
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={onBack} disabled={printing}>Geri</Button>
          <Button disabled={blocked} onClick={start}>
            {printing ? <><Loader2 className="h-4 w-4 mr-1.5 animate-spin" />Gönderiliyor…</> :
              <><Play className="h-4 w-4 mr-1.5" />{atlanacakParcalar.length ? "Seçilenleri bas" : `Bas (${printColors.length} renk)`}</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
