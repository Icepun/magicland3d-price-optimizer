"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ShieldCheck, ShieldAlert, HardDriveDownload, Check } from "lucide-react";
import { toast } from "sonner";
import { fetchJson } from "@/lib/fetch-json";
import { formatDateTime, formatRelativeTime } from "@/lib/format";
import { cn } from "@/lib/utils";

interface BackupFile {
  name: string;
  at: string;
  size: number;
}
interface BackupsResponse {
  enabled: boolean;
  lastBackupAt: string | null;
  keep: number;
  maxBytes: number;
  totalBytes: number;
  backups: BackupFile[];
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}

/**
 * Yedeklerin GERÇEKTEN alındığını gösteren kart.
 *
 * Eskiden Ayarlar'da "otomatik günlük yedek alınır" yazıyordu ama böyle bir yedek yoktu —
 * kullanıcı korunduğunu sanıyordu. Artık son yedeğin ne zaman alındığı yazılı; alınmadıysa
 * bunu açıkça söylüyor.
 */
export function BackupCard() {
  const queryClient = useQueryClient();
  const { data, isLoading, isError, refetch, dataUpdatedAt } = useQuery<BackupsResponse>({
    queryKey: ["backups"],
    queryFn: () => fetchJson<BackupsResponse>("/api/backups"),
    staleTime: 60_000,
    refetchOnMount: true,
  });

  const backupNow = useMutation({
    mutationFn: () => fetchJson<{ ok: boolean }>("/api/backups", { method: "POST" }),
    onSuccess: () => {
      toast.success("Yedek alındı");
      queryClient.invalidateQueries({ queryKey: ["backups"] });
    },
    onError: (e) =>
      toast.error(e instanceof Error ? e.message : "Yedek alınamadı, birazdan tekrar dene."),
  });

  // "Şimdi" olarak verinin geldiği anı kullanıyoruz (render sırasında Date.now() çağırmak
  // saf olmayan bir işlem; her render'da farklı sonuç üretip kararsızlığa yol açar).
  const stale =
    !!data?.lastBackupAt &&
    dataUpdatedAt - new Date(data.lastBackupAt).getTime() > 48 * 60 * 60 * 1000;
  const healthy = !isError && !!data?.enabled && !!data?.lastBackupAt && !stale;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          {healthy ? (
            <ShieldCheck className="h-4 w-4 text-emerald-500" />
          ) : (
            <ShieldAlert className="h-4 w-4 text-[#C9D2F2]" />
          )}
          Otomatik Yedek
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {isLoading ? (
          <Skeleton className="h-16 w-full rounded-lg" />
        ) : isError ? (
          <div className="flex items-center justify-between gap-3 text-sm">
            <span>Bu bilgisayardaki yedekler okunamadı.</span>
            <Button variant="outline" onClick={() => void refetch()}>Tekrar dene</Button>
          </div>
        ) : !data?.enabled ? (
          <p className="text-sm text-[#C9D2F2]">
            Bu bilgisayarda otomatik yedekleme kapalı. Elle yedek almak için aşağıdaki Veri Yönetimi bölümünde Yedeği İndir’i kullan.
          </p>
        ) : (
          <div
            className={cn(
              "rounded-lg border p-3 animate-in fade-in slide-in-from-bottom-1 duration-400",
              healthy
                ? "border-emerald-500/30 bg-emerald-500/5"
                : "border-[#7A7EFF]/35 bg-[#7A7EFF]/[0.06]"
            )}
          >
            <p className="text-sm font-medium">
              {data.lastBackupAt ? (
                <>Son yedek {formatRelativeTime(data.lastBackupAt)}</>
              ) : (
                <>Bu bilgisayarda henüz yedek yok</>
              )}
            </p>
            {data.lastBackupAt && (
              <p className="text-xs text-muted-foreground mt-0.5 tabular-nums">
                {formatDateTime(data.lastBackupAt)} · Günlük yedekler en fazla {data.keep} dosya
                ve {formatSize(data.maxBytes)} ile sınırlı. En yeni dosya her zaman korunur.
              </p>
            )}
            {stale && (
              <p className="text-xs text-[#C9D2F2] mt-1.5">
                İki günden uzun süredir yedek alınmadı.
              </p>
            )}
          </div>
        )}

        {data?.enabled && !isError && (
          <Button
            variant="outline"
            className="w-full"
            disabled={backupNow.isPending}
            onClick={() => backupNow.mutate()}
          >
            {backupNow.isPending ? (
              <>
                <HardDriveDownload className="h-4 w-4 mr-2 animate-pulse" />
                Yedek alınıyor...
              </>
            ) : backupNow.isSuccess ? (
              <>
                <Check className="h-4 w-4 mr-2 text-emerald-500" />
                Yedek alındı
              </>
            ) : (
              <>
                <HardDriveDownload className="h-4 w-4 mr-2" />
                Şimdi yedekle
              </>
            )}
          </Button>
        )}

        {!isError && !!data?.backups?.length && (
          <div className="space-y-1 border-t border-border/50 pt-3">
            <div className="flex items-baseline justify-between gap-2">
              <p className="text-[11px] uppercase tracking-wider text-muted-foreground font-semibold">
                Son yedekler
              </p>
              <p className="text-[11px] text-muted-foreground/70 tabular-nums">
                {data.backups.length} dosya · {formatSize(data.totalBytes ?? 0)}
              </p>
            </div>
            {data.backups.slice(0, 4).map((b, i) => (
              <div
                key={b.name}
                className="flex items-center justify-between gap-2 text-xs animate-in fade-in slide-in-from-left-1 duration-300"
                style={{ animationDelay: `${i * 50}ms`, animationFillMode: "both" }}
              >
                <span className="text-muted-foreground tabular-nums">
                  {formatDateTime(b.at)}
                </span>
                <span className="text-muted-foreground/70 tabular-nums">{formatSize(b.size)}</span>
              </div>
            ))}
            {data.backups.length > 4 && (
              <p className="text-[11px] text-muted-foreground/60 pt-0.5">
                ve {data.backups.length - 4} yedek daha
              </p>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
