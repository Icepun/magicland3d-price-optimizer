"use client";

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import dynamic from "next/dynamic";
import { Layers, Loader2, AlertTriangle, Minus, Plus, ArrowRight, Check, Play, Boxes, ChevronRight } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { amsKarari, AMS_YOK_COK_RENK } from "@/core/printers/ams-karari";
import { ParcaOzetKarti, type ParcaBilgisi } from "./parca-gorunum";
import type { PartPolygon, Cerceve } from "@/app/printers/part-map";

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
export interface PrinterSlot { slot: number; color: string; type: string; empty?: boolean }
export type PrintProg = {
  stage: "download" | "status" | "settle" | "pack" | "upload" | "start" | "confirm" | "parts" | "done";
  pct: number | null;
  /** Bu aşamanın tahmini kalan süresi (sn). Hesaplanamıyorsa null — o zaman hiç gösterilmez. */
  kalanSn?: number | null;
  /** Bağlantı koptu, aktarım yeniden deneniyor (deneme no / toplam). */
  yeniden?: { n: number; toplam: number } | null;
};
export type PrintPrefs = { timelapse: boolean; bedLeveling: boolean; flowCali: boolean };
/** Başlatma penceresinin baskıya geçirdiği seçenekler (tüm girişler aynı tipi kullanır). */
export type BaskiSecenekleri = {
  amsMapping?: number[];
  useAms?: boolean;
  prefs?: PrintPrefs;
  /** Baskı başlarken iptal edilecek parçalar (yazıcının göreceği adlar/kimlikler). */
  skipParts?: string[];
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
  opts: {
    amsMapping?: number[];
    useAms?: boolean;
    prefs?: PrintPrefs;
    /**
     * Hedef yazıcı. Verilmezse dosyanın yüklendiği yazıcı. Aynı ailedeki (aynı marka + model)
     * başka bir yazıcı da olabilir — iki U1 aynı dosyayı basar.
     */
    printerId?: string;
    /** Baskı başlarken iptal edilecek parçalar (yazıcının göreceği adlar/kimlikler). */
    skipParts?: string[];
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
    }),
  });
  if (!res.ok || !res.body) {
    const j = await res.json().catch(() => ({}) as { error?: string });
    throw new Error((j as { error?: string }).error || "Baskı başlatılamadı");
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  let errMsg: string | null = null;
  /** Baskıyı durdurmayan uyarı (ör. seçilen parçalar iptal edilemedi) — başarıdan sonra gösterilir. */
  let uyari: string | null = null;
  let ok = false;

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
  let yeniden: PrintProg["yeniden"] = null;
  const ilerle = (stage: PrintProg["stage"], pct: number | null): void => {
    if (stage !== asama) { asama = stage; asamaT0 = Date.now(); }
    let kalanSn: number | null = null;
    if (pct != null && pct >= 5 && pct < 100) {
      const gecen = (Date.now() - asamaT0) / 1000;
      if (gecen >= 1.5) { // ilk saniyede tahmin savruluyor
        const kalan = (gecen * (100 - pct)) / pct;
        if (kalan > 2 && kalan < 3600) kalanSn = Math.round(kalan);
      }
    }
    onProgress({ stage, pct, kalanSn, yeniden });
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev: { stage: string; pct?: number | null; message?: string; retry?: number; of?: number; kalanSn?: number };
      try { ev = JSON.parse(line); } catch { continue; }
      if (typeof ev.retry === "number") {
        yeniden = { n: ev.retry, toplam: typeof ev.of === "number" ? ev.of : ev.retry };
        asama = ""; // kalan süre tahmini yeni denemeden başlasın
      }
      if (ev.stage === "error") errMsg = ev.message || "Baskı başlatılamadı";
      else if (ev.stage === "done") ok = true;
      else if (ev.stage === "warn") uyari = ev.message || null;
      else if (ev.stage === "settle") {
        // Önceki baskı az önce bitti: yazıcı toparlanıyor — sunucunun geri sayımı (60 sn'lik pencere).
        const kalan = typeof ev.kalanSn === "number" ? Math.max(0, ev.kalanSn) : null;
        onProgress({ stage: "settle", pct: kalan != null ? Math.round(((60 - Math.min(60, kalan)) / 60) * 100) : null, kalanSn: kalan, yeniden: null });
      }
      else if (ev.stage === "status" || ev.stage === "start" || ev.stage === "confirm" || ev.stage === "parts") ilerle(ev.stage, null);
      else if (ev.stage === "download") ilerle("download", ev.pct ?? null); // R2 → sunucu (gerçek %)
      else if (ev.stage === "pack") ilerle("pack", ev.pct ?? null); // U1: gönderim öncesi sıkıştırma
      else ilerle("upload", ev.pct ?? null);
    }
  }
  if (errMsg) throw new Error(errMsg);
  if (!ok) throw new Error("Baskı başlatılamadı — tekrar dene");
  onProgress({ stage: "done", pct: 100, kalanSn: null });
  // Baskı başladı → arka planda görselleştirme varlıkları (inşa kareleri, md5 anahtarıyla) —
  // yazıcı kartındaki "canlı dolan model" bu baskıda ve sonrakilerde hazır olsun. Dinamik import:
  // three.js ancak burada (arka planda) yüklenir; baskı akışının kendisini asla etkilemez.
  void import("@/lib/gcode-viz/viz-pipeline")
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

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-fA-F]{6})$/.exec((hex || "").trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
/** Gözle uyumlu ağırlıklı renk mesafesi (düşük = benzer). */
function colorDistance(a: string, b: string): number {
  const ra = hexToRgb(a), rb = hexToRgb(b);
  if (!ra || !rb) return Number.MAX_SAFE_INTEGER;
  const rmean = (ra[0] + rb[0]) / 2;
  const dr = ra[0] - rb[0], dg = ra[1] - rb[1], db = ra[2] - rb[2];
  return Math.sqrt((2 + rmean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rmean) / 256) * db * db);
}
function nearestSlotId(hex: string, slots: PrinterSlot[]): number | null {
  const usable = slots.filter((s) => !s.empty && hexToRgb(s.color));
  if (!usable.length) return null;
  let best = usable[0], bestD = colorDistance(hex, usable[0].color);
  for (const s of usable) { const d = colorDistance(hex, s.color); if (d < bestD) { bestD = d; best = s; } }
  return best.slot;
}

export function SlotStep({
  printerId, model, isBambu, isSnapmaker, printing, progress, onBack, onClose, onConfirm,
}: {
  printerId: string; model: PrintableModel; isBambu: boolean; isSnapmaker?: boolean; printing: boolean; progress: PrintProg | null;
  onBack: () => void; onClose: () => void;
  onConfirm: (opts: BaskiSecenekleri) => void;
}) {
  // Slotlar HER AÇILIŞTA makineden taze okunur + ekran açıkken 5sn'de bir yenilenir —
  // makinede filament/renk değiştirirsen buradaki çipler de canlı güncellenir.
  const slotsQ = useQuery<{
    type: string; slots: PrinterSlot[]; fromSnapshot?: boolean; error?: string;
    /** Bambu: AMS takılı mı (false = yok → dış makara). Bilinmiyorsa gelmez. */
    amsVar?: boolean | null;
    harici?: { renk: string; tip: string } | null;
  }>({
    queryKey: ["printer-slots", printerId],
    queryFn: () => fetchJson(`/api/printers/${printerId}/slots`),
    staleTime: 0,
    refetchOnMount: "always",
    // Çevrimiçi: 5sn canlı yenileme (makinede renk değişince çipler güncellenir).
    // Çevrimdışı (snapshot yanıtı): yazıcıyı boşuna hızlı yoklama — 30sn'de bir dene ki
    // fişi geri takınca dialog açıkken kendiliğinden toparlansın (kurtarma kaçağı yok).
    // Kullanıcı renk seçerken makinedeki filament değişmiyor; 5 sn'lik yoklama hem
    // yazıcıyı hem veritabanı şeridini boşuna meşgul ediyordu.
    refetchInterval: (q) => (q.state.data?.fromSnapshot ? 30_000 : 15_000),
  });
  const colorsQ = useQuery<ColorInfo>({
    queryKey: ["model-colors", model.fileId],
    queryFn: () => fetchJson(`/api/models/${model.fileId}/colors`),
    // Dosya renk analizi fileId başına DEĞİŞMEZ → süresiz taze + uzun süre bellekte tut
    // (aynı modeli tekrar açınca renk analizi yeniden çekilmez/parse edilmez).
    staleTime: Infinity,
    gcTime: 24 * 60 * 60_000,
  });
  const isLoading = slotsQ.isLoading || colorsQ.isLoading;
  /**
   * DOSYANIN PARÇALARI — "bazı parçaları basma" seçimi. Dosya içeriğine bağlı → uzun süre taze.
   * Yalnız 2+ etiketli parça varsa satır görünür; okunamazsa sessizce gizlenir (baskıyı engellemez).
   */
  const partsQ = useQuery<{
    parts: PartPolygon[]; neden?: string; frame: Cerceve | null;
    model3d: { fileId: string; cacheKey: string } | null;
  }>({
    queryKey: ["model-parts", model.fileId, printerId],
    queryFn: () => fetchJson(`/api/models/${model.fileId}/parts?printerId=${encodeURIComponent(printerId)}`),
    staleTime: 30 * 60_000,
    gcTime: 60 * 60_000,
    retry: false,
  });
  const dosyaParcalari = partsQ.data?.parts ?? [];
  const parcaSecimi = dosyaParcalari.length >= 2;
  const [atlanacakParcalar, setAtlanacakParcalar] = useState<string[]>([]);
  const [renkYuvasi, setRenkYuvasi] = useState<PrinterSlot | null>(null);
  const renkDuzenlenir = isBambu || !!isSnapmaker;
  const [parcaPenceresi, setParcaPenceresi] = useState(false);

  const slots = useMemo(() => slotsQ.data?.slots ?? [], [slotsQ.data]);
  // AMS TAKILI DEĞİL: yuva seçimi yok, baskı dış makaradan (bkz. core/printers/ams-karari).
  const amsYok = isBambu && slotsQ.data?.amsVar === false;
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
  const [savedAssign, setSavedAssign] = useState<number[]>([]); // kullanıcının elle seçtiği slotlar

  const printColors: FileColor[] = useMemo(
    () => (usingFile ? fileColors : Array.from({ length: manualCount }, (_, i) => ({ index: i, hex: "#9ca3af", type: "", grams: null }))),
    [usingFile, fileColors, manualCount]
  );
  const amsHatasi = isBambu ? amsKarari(slotsQ.data?.amsVar, useAms, printColors.length).hata : null;

  // Otomatik eşleme.
  // ⚠️ Snapmaker (tool-changer): kafa↔slot↔renk eşlemesi dilimleyicide (Orca) gcode'a GÖMÜLÜ.
  //    Renge göre "en yakın yüklü slot"a remap YAPMA → yanlış kafaya gönderir, o kafa ısınmaz,
  //    filament hareket etmez → "Filament Anomaly / runout" hatası. Varsayılan = IDENTITY
  //    (dilimlendiği kafa). Kullanıcı isterse elle değiştirir.
  //    Bambu (AMS, flush): her renk herhangi bir slottan beslenebilir → renge göre en yakın slot.
  const defaultAssign = printColors.map((color, index) => {
    if (!isBambu) return color.index; // Snapmaker: dilimlendiği gibi (identity)
    const near = usingFile && slots.length ? nearestSlotId(color.hex, slots) : null;
    return near != null ? near : (pickSlots[index % pickSlots.length]?.slot ?? index);
  });
  // İlk geçerli otomatik eşlemeyi state'e sabitle. Slotlar 5sn'de bir yenilense de seçim artık
  // kendiliğinden değişmez; yalnız renk sayısı değişirse yeni şekil için tekrar seed edilir.
  useEffect(() => {
    if (isLoading) return;
    const raf = requestAnimationFrame(() => {
      setSavedAssign((current) =>
        current.length === printColors.length && current.every((value) => value != null)
          ? current
          : defaultAssign
      );
    });
    return () => cancelAnimationFrame(raf);
    // Slot içeriği/refetch'i kullanıcı seçimini sıfırlamamalı; yalnız form şekli değişimi tetikler.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, printColors.length]);
  const savedAssignValid = savedAssign.length === printColors.length && savedAssign.every((value) => value != null);
  const assign = !isLoading && !savedAssignValid ? defaultAssign : savedAssign;

  const setOne = (i: number, slot: number) => setSavedAssign((current) => {
    const next = current.length === printColors.length ? [...current] : [...assign];
    next[i] = slot;
    return next;
  });
  const setCount = (n: number) => setManualCount(Math.max(1, Math.min(4, n)));

  // Atamalar dolmadan başlatma (eski `?? 0` sessizce kafa/slot 1'e düşüyordu); tool-changer'da
  // (Snapmaker) iki rengi AYNI kafaya atamak her zaman yanlış → engelle.
  const assignReady = assign.length === printColors.length && assign.every((v) => v != null);
  const dupHeads = !!isSnapmaker && printColors.length > 1 && assignReady && new Set(assign).size !== assign.length;
  /**
   * GEÇERSİZ KAFA — yazıcıda olmayan bir kafaya atama.
   *
   * Snapmaker varsayılanı "dilimlendiği kafa" (color.index). Dilimleyici projesinde 4'ten fazla
   * filament tanımlıysa bir rengin indeksi 4 veya daha büyük olabilir; o kafa fiziksel olarak
   * YOKTUR. Eskiden bu sessizce yutuluyordu (eşleme tablosuna 4 ve üstü hiç yazılmıyordu ve
   * renk yanlış kafadan basılıyordu). Artık tablo eksiksiz gönderildiği için geçersiz hedefi
   * başlamadan durduruyoruz — yanlış renkle basmaktansa kullanıcıdan seçim istemek doğru.
   */
  const headIds = slots.map((s) => s.slot);
  const invalidHeads =
    !!isSnapmaker && assignReady && headIds.length > 0 && assign.some((v) => !headIds.includes(v as number));

  const start = () => {
    const skipParts = parcaSecimi && atlanacakParcalar.length ? atlanacakParcalar : undefined;
    // ams_mapping: dilimleyici filament index'ine göre yerleştir, boşlukları -1 ile doldur
    const maxIdx = printColors.reduce((m, c) => Math.max(m, c.index), 0);
    const map = Array.from({ length: maxIdx + 1 }, () => -1);
    printColors.forEach((c, i) => { map[c.index] = assign[i] ?? 0; });
    if (isBambu) {
      const { useAms: amsIle } = amsKarari(slotsQ.data?.amsVar, useAms, printColors.length);
      onConfirm(amsIle ? { useAms: true, amsMapping: map, prefs, skipParts } : { useAms: false, prefs, skipParts });
    }
    else onConfirm({ amsMapping: map, prefs, skipParts }); // Snapmaker: kafa eşlemesi → route'ta gcode tool remap
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !printing && onClose()}>
      <DialogContent className="max-w-lg max-h-[85vh] flex flex-col">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Layers className="h-4 w-4 text-primary" /> Renk Eşleme — {model.productName}</DialogTitle>
          <p className="text-xs text-muted-foreground mt-1">
            {amsYok
              ? "Yazıcıda AMS takılı değil — baskı dıştaki makaradan yapılır."
              : isBambu
              ? "Renkler baskı dosyasından okundu. Her renk için hangi makarayı kullanacağını seç."
              : "Renkler baskı dosyasından okundu. Her renk için hangi kafayı kullanacağını seç."}
          </p>
        </DialogHeader>

        {/* NE BASIYORUM: büyük görsel, süre, gramaj, renkler — başlatmadan önceki son bakış. */}
        <ParcaOzetKarti
          p={parcaBilgisi(model)}
          urunAdi={model.productId === "__custom__" ? null : model.productName}
          urunGorseli={model.imageUrl?.startsWith("data:") ? null : model.imageUrl}
          renkler={fileColors.map((c) => c.hex)}
        />

        {isLoading ? (
          <div className="py-10 text-center text-muted-foreground"><Loader2 className="h-4 w-4 mx-auto animate-spin" /></div>
        ) : (
          <div className="flex-1 overflow-y-auto -mx-1 px-1 space-y-3">
            {amsYok ? (
              <div className="flex items-center gap-2 text-[11px] text-muted-foreground motion-safe:animate-in motion-safe:fade-in duration-300">
                <span className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-foreground">
                  <span className="h-4 w-4 rounded-full border border-black/20 shrink-0" style={{ background: harici?.renk ?? "#9ca3af" }} />
                  Dış makara{harici?.tip ? ` · ${harici.tip}` : ""}
                </span>
              </div>
            ) : slots.length > 0 ? (
              <div>
                <p className="text-[11px] text-muted-foreground mb-1.5">
                  {renkDuzenlenir ? "Yazıcıdaki renkler — değiştirmek için üstüne tıkla" : "Yazıcıdaki renkler — değiştirmek için yazıcı ekranını kullan"}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {slots.map((s) => {
                    const tiklanir = renkDuzenlenir && !s.empty && !printing;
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
                  Baskıda <b>{printColors.length}</b> renk · <span className="font-mono">{colorsQ.data?.originalName}</span>
                </p>
              )}
              {printColors.map((c, i) => {
                const chosen = assign[i];
                return (
                  <div key={i} className="flex items-center gap-2.5 rounded-lg border p-2">
                    <div className="flex items-center gap-2 w-[124px] shrink-0">
                      <span className="h-7 w-7 rounded-md border shadow-inner shrink-0" style={{ background: c.hex }} />
                      <div className="min-w-0">
                        <p className="text-xs font-medium truncate">Renk {i + 1}</p>
                        <p className="text-[10px] text-muted-foreground truncate font-mono">
                          {(c.type ? `${c.type} ` : "") + (usingFile ? c.hex : "")}{c.grams != null ? ` · ${c.grams}g` : ""}
                        </p>
                      </div>
                    </div>
                    <ArrowRight className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                    {amsYok ? (
                      <span className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px]">
                        <span className="h-3 w-3 rounded-full border border-black/10" style={{ background: harici?.renk ?? "#9ca3af" }} />
                        Dış makara
                      </span>
                    ) : (
                    <div className="flex gap-1.5 flex-wrap flex-1">
                      {pickSlots.map((s) => {
                        const sel = chosen === s.slot;
                        return (
                          <button
                            key={s.slot}
                            onClick={() => setOne(i, s.slot)}
                            title={`${isBambu ? "Makara" : "Kafa"} ${s.slot + 1}${s.type ? ` · ${s.type}` : ""}`}
                            className={cn("flex items-center gap-1 rounded-md border px-2 py-1 text-[11px] transition-colors", sel ? "border-primary bg-primary/10 ring-1 ring-primary/30" : "border-border hover:bg-muted")}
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
                        <span className="text-muted-foreground tabular-nums"> / {dosyaParcalari.length} parça basılacak</span>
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
            {AMS_YOK_COK_RENK}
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
            onKaydet={(liste) => { setAtlanacakParcalar(liste); setParcaPenceresi(false); }}
            onClose={() => setParcaPenceresi(false)}
          />
        )}

        <DialogFooter>
          <Button variant="ghost" onClick={onBack} disabled={printing}>Geri</Button>
          <Button disabled={printing || !assignReady || dupHeads || invalidHeads || !!amsHatasi || (rawGcodeBambu && printColors.length > 1)} onClick={start}>
            {printing ? <><Loader2 className="h-4 w-4 mr-1.5 animate-spin" />Gönderiliyor…</> : <><Play className="h-4 w-4 mr-1.5" />Bas ({printColors.length} renk)</>}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
