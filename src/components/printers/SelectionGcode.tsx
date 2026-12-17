"use client";

import { useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { parcalariSirala, poligonSvg, type PartPolygon, type Cerceve } from "@/app/printers/part-map";
import type { GcodePreview } from "@/core/printers/u1-gcode";
import { Button } from "@/components/ui/button";

export function SelectionSummary({ preview, original, frame, bambu }: {
  preview: GcodePreview; original: PartPolygon[]; frame?: Cerceve | null; bambu: boolean;
}) {
  const { before, after, parts } = preview;
  const bed = frame ?? { minX: 0, minY: 0, maxX: 270, maxY: 270 };
  const numbers = parcalariSirala(original).filter((p) =>
    parts.some((q) => bambu ? p.name === q.name : Math.hypot(q.center[0] - p.center[0], q.center[1] - p.center[1]) < 0.002)
  ).map((p) => p.no);
  return (
    <div role="status" className="flex items-center gap-3 rounded-lg border border-primary/30 bg-primary/5 p-2.5 text-xs">
      <svg viewBox="0 0 100 100" aria-label="Yeni tabla yerleşimi" role="img" className="h-20 w-20 shrink-0 rounded border bg-background text-primary">
        {parts.map((p) => <polygon key={p.name} points={poligonSvg(p.polygon, bed)} fill="currentColor" fillOpacity={0.4} stroke="currentColor" strokeWidth={0.7} />)}
      </svg>
      <div className="min-w-0 flex-1 space-y-1">
        <p className="font-medium truncate" title={numbers.join(", ")}>{parts.length} parça basılacak · No. {numbers.join(", ")}</p>
        <div className="grid grid-cols-[1fr_auto_auto] gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-right">
          <span className="text-left text-muted-foreground">G-code</span>
          <span className="text-muted-foreground">Tüm tabla</span><b>Seçim</b>
          <span className="text-left">Katman</span><span>{before.layers}</span><b>{after.layers}</b>
          <span className="text-left">Renk kanalı</span><span>{before.tools.length}</span><b>{after.tools.length}</b>
          <span className="text-left">{bambu ? "AMS geçişi" : "Kafa değişimi"}</span><span>{before.changes}</span><b>{after.changes}</b>
          {preview.originalSec != null && preview.estimatedSec != null && <>
            <span className="text-left">Tahmini süre</span>
            <span>{Math.max(1, Math.round(preview.originalSec / 60))} dk</span><b>{Math.max(1, Math.round(preview.estimatedSec / 60))} dk</b>
          </>}
        </div>
      </div>
    </div>
  );
}

function coolingDuration(ms: number) {
  const seconds = Math.round(ms / 1000);
  if (!seconds) return "1 sn’den az";
  if (seconds < 60) return seconds + " sn";
  return Math.floor(seconds / 60) + " dk" + (seconds % 60 ? " " + seconds % 60 + " sn" : "");
}

export function SelectionGcode({
  fileId, printerId, skip, preview, printing, onPreview, onUseNormal, bambu,
}: {
  fileId: string; printerId: string; skip: string[]; preview: GcodePreview | null;
  printing: boolean; onPreview: (preview: GcodePreview | null) => void; onUseNormal: () => void; bambu: boolean;
}) {
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    async function prepare() {
      try {
        const response = await fetch("/api/models/" + encodeURIComponent(fileId) + "/prepare-parts", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ printerId, skipParts: skip }), signal: controller.signal,
        });
        const data = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (!response.ok || !data?.token || !data?.after?.tools?.length) {
          setError(data?.error || "G-code doğrulanamadı.");
          return;
        }
        onPreview(data);
      } catch {
        if (!controller.signal.aborted) setError("Dosya hazırlanırken uygulamayla bağlantı kesildi.");
      }
    }
    // Seçimi hızlıca değiştirirken eski dosyayı boşuna indirme.
    const timer = setTimeout(prepare, 180);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [fileId, printerId, skip, onPreview, attempt]);

  useEffect(() => {
    if (!preview || printing) return;
    const timer = setTimeout(() => {
      onPreview(null);
      setError("Önizlemenin süresi doldu.");
    }, Math.max(0, preview.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [preview, printing, onPreview]);

  return (
    <div className="space-y-1 rounded-lg border bg-muted/20 p-2.5 text-[11px]" aria-live="polite">
      {error ? <>
        <p className="text-destructive" role="alert">{error} Baskı başlatılmadı.</p>
        <p>Normal atlamada seçimin korunur. Boş hareketler ve renk değişimleri sürebilir.</p>
        <div className="flex flex-wrap gap-1.5">
          <Button type="button" size="sm" variant="outline" className="h-7 text-xs"
            disabled={printing} onClick={onUseNormal}>Normal parça atlamaya geç</Button>
          <Button type="button" size="sm" variant="ghost" className="h-7 text-xs"
            disabled={printing} onClick={() => { setError(""); setAttempt((n) => n + 1); }}>Tekrar hazırla</Button>
        </div>
      </> : preview ? <>
        <p>Seçilen parçalar için G-code hazır. Kütüphanedeki dosya korundu.</p>
        {preview.before.changes > preview.after.changes && (
          <p className="font-medium">
            Bu kopyada {preview.before.changes - preview.after.changes} {bambu ? "AMS geçişi" : "kafa değişimi"} kaldırıldı.
          </p>
        )}
        {preview.after.changes > 0 && <p>{bambu ? "Kalan renklerin AMS geçişleri ve temizleme adımları korundu." : "Gerekli geçişler ve bunlara kadar olan temizleme kulesi korunur."}</p>}
        {preview.coolingLayers > 0 && <p>{preview.coolingLayers} kısa katmanda toplam {coolingDuration(preview.coolingMs)} soğutma beklemesi var.{preview.estimatedSec != null && " Süreye dahil."}</p>}
        {preview.estimatedSec == null && <p>Kalan süre baskı ilerledikçe hesaplanacak.</p>}
      </> : <p className="flex items-center gap-1.5"><Loader2 className="h-3 w-3 animate-spin" />Kayıtlı G-code kontrol ediliyor…</p>}
    </div>
  );
}
