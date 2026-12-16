"use client";
/**
 * Arka planda baskı başlatma — kullanıcıyı modalda KİLİTLEMEZ.
 *
 * Eskiden baskı başlatma (yükleme + start akışı) modal içinde çalışıp kullanıcıyı "Yazıcıya
 * yükleniyor %99"da bekletiyordu. Artık: onayla → modal kapanır → yükleme/başlatma ARKA PLANDA
 * sürer → ilerleme yazıcı KARTINDA görünür → hata olursa POP-UP (toast). Kullanıcı bu sırada
 * başka işlerini yapar.
 *
 * Depo: React Query cache slot'u ["active-print", printerId] — startBackgroundPrint yazar,
 * kart (useActivePrint) okur. Akış modal component'ine bağlı DEĞİL (modal kapansa da promise sürer;
 * güncellemeler qc.setQueryData ile yapılır, unmount'lu component state'i değil).
 */
import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { UnconfirmedPrintStart } from "@/core/printers/print-start";
import { runPrintStream, type PrintProg, type BaskiSecenekleri } from "@/components/printers/print-flow";

export interface ActivePrint {
  stage: PrintProg["stage"] | "error";
  pct: number | null;
  label: string;
  message?: string;
  belirsiz?: boolean;
  startedAt: number;
  /** Bağlantı koptu, aktarım yeniden deneniyor. */
  yeniden?: { n: number; toplam: number } | null;
  /** Bu aşamanın tahmini kalan süresi (sn); hesaplanamıyorsa yok. */
  kalanSn?: number | null;
}

export const activePrintKey = (printerId: string) => ["active-print", printerId] as const;

/** Baskıyı ARKA PLANDA başlat. Çağıran hemen modalı kapatabilir. */
export function startBackgroundPrint(
  qc: QueryClient,
  opts: {
    printerId: string;
    fileId: string;
    label: string;
    printOpts?: BaskiSecenekleri;
  },
): void {
  const key = activePrintKey(opts.printerId);
  const active = qc.getQueryData<ActivePrint | null>(key);
  if (active && active.stage !== "error" && active.stage !== "done") {
    toast.warning("Bu yazıcıya zaten bir baskı gönderiliyor.");
    return;
  }
  const startedAt = Date.now();
  const set = (v: ActivePrint | null) => qc.setQueryData(key, v);
  set({ stage: "upload", pct: 0, label: opts.label, startedAt });

  // Hedef yazıcı AÇIKÇA gider: dosya aynı ailedeki başka yazıcıya (ör. diğer U1) yüklenmiş olabilir.
  void runPrintStream(opts.fileId, { ...opts.printOpts, printerId: opts.printerId }, (p) => {
    if (p.stage === "done") return; // done → kart normal "yazdırıyor" job'a döner (aşağıda temizlenir)
    set({ stage: p.stage, pct: p.pct, label: opts.label, startedAt, yeniden: p.yeniden ?? null, kalanSn: p.kalanSn ?? null });
  })
    .then(({ uyari }) => {
      toast.success(`${opts.label} — baskı başladı 🎉`);
      // Baskı başladı ama seçilen parçalar iptal edilemediyse: kullanıcı karttan elle iptal edebilir.
      if (uyari) toast.warning(`${opts.label}: ${uyari}`, { duration: 12000 });
      set(null);
      setTimeout(() => qc.invalidateQueries({ queryKey: ["printers"] }), 800);
    })
    .catch((e) => {
      void qc.invalidateQueries({ queryKey: ["printers"] });
      const msg = e instanceof Error ? e.message : "Baskı başlatılamadı";
      const belirsiz = e instanceof UnconfirmedPrintStart;
      if (belirsiz) toast.warning(`${opts.label} — ${msg}`, { duration: 12000 });
      else toast.error(`${opts.label} — ${msg}`, { duration: 9000 });
      // Hata kartta KAPATILANA DEK kalır: eskiden 12 sn sonra siliniyordu ve başından ayrılan
      // kullanıcı baskının neden başlamadığını hiç göremiyordu (sunucu ayrıca kalıcı bildirim atar).
      set({ stage: "error", pct: null, label: opts.label, message: msg, belirsiz, startedAt });
    });
}
