"use client";

import { fetchJson } from "@/lib/fetch-json";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Cloud, Loader2, CheckCircle2, AlertTriangle, Copy, ChevronDown } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";

const CORS_JSON = `[
  {
    "AllowedOrigins": ["*"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]`;

type TestState =
  | { kind: "idle" }
  | { kind: "testing" }
  | { kind: "ok" }
  | { kind: "error"; msg: string };

/**
 * Cloud Depolama (Cloudflare R2). Model dosyaları buraya yüklenir → tüm cihazlardan (Mac/Win)
 * erişilir, yerel disk şişmez. "Bağlantıyı Test Et ve Kaydet": önce sunucu kimliği doğrular
 * (HeadBucket), sonra tarayıcının gerçek bir CORS round-trip'i yapabildiğini test eder.
 */
export function R2StorageCard() {
  const ayar = useQuery<Record<string, string>>({
    queryKey: ["app-settings"],
    queryFn: ({ signal }) => fetchJson("/api/settings", { signal }),
  });
  const anahtar = useQuery<{ erisimAnahtariKayitli: boolean; gizliAnahtarKayitli: boolean }>({
    queryKey: ["r2-durum"],
    queryFn: ({ signal }) => fetchJson("/api/storage/r2-durum", { signal }),
  });
  if (!ayar.data || !anahtar.data) {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {ayar.isError || anahtar.isError ? <>
          Depolama ayarları okunamadı.{" "}
          <button type="button" className="underline" onClick={() => {
            if (ayar.isError) void ayar.refetch();
            if (anahtar.isError) void anahtar.refetch();
          }}>Tekrar dene</button>
        </> : "Depolama ayarları yükleniyor…"}
      </p>
    );
  }
  return <R2StorageForm settings={ayar.data} kayit={anahtar.data} />;
}

function R2StorageForm({ settings, kayit }: {
  settings: Record<string, string>;
  kayit: { erisimAnahtariKayitli: boolean; gizliAnahtarKayitli: boolean };
}) {
  const qc = useQueryClient();

  const [accountId, setAccountId] = useState(settings.r2AccountId ?? "");
  const [bucket, setBucket] = useState(settings.r2Bucket ?? "");
  // Gizli anahtarlar ekrana GELMEZ: boş alan = kayıtlı olan korunur.
  const [accessKeyId, setAccessKeyId] = useState("");
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  const [showSetup, setShowSetup] = useState(false);

  const configured = !!(
    accountId.trim() &&
    bucket.trim() &&
    (accessKeyId.trim() || kayit?.erisimAnahtariKayitli) &&
    (secret.trim() || kayit?.gizliAnahtarKayitli)
  );

  async function saveAndTest() {
    if (busy) return;
    setBusy(true);
    setTest({ kind: "testing" });
    try {
      const taslak = {
        r2AccountId: accountId.trim(), r2Bucket: bucket.trim(),
        r2AccessKeyId: accessKeyId.trim(), r2SecretKey: secret.trim(),
      };
      const kaydet = async () => {
        await fetchJson("/api/settings", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(taslak),
        });
        void qc.invalidateQueries({ queryKey: ["app-settings"] });
        void qc.invalidateQueries({ queryKey: ["r2-durum"] });
        setAccessKeyId("");
        setSecret("");
      };
      if (!taslak.r2AccountId && !taslak.r2Bucket && !taslak.r2AccessKeyId && !taslak.r2SecretKey &&
          (settings.r2AccountId || settings.r2Bucket)) {
        if (confirm("Bulut depolama kapatılsın mı? Yeni dosyalar bu bilgisayarda saklanacak.")) {
          await kaydet();
          toast.success("Bulut depolama kapatıldı.");
        }
        setTest({ kind: "idle" });
        return;
      }
      if (!configured) throw new Error("Hesap, depolama alanı ve anahtarlar gerekli.");

      // Başarısız deneme çalışır durumdaki ayarların üzerine yazmasın.
      const data = await fetchJson<{ ok: boolean; corsTestUrl: string }>("/api/storage/r2-test", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(taslak), signal: AbortSignal.timeout(30_000),
      });
      if (!data.ok || !data.corsTestUrl) throw new Error("Depolama bağlantısı doğrulanamadı.");

      // Tarayıcı CORS round-trip (gerçek PUT)
      try {
        const put = await fetch(data.corsTestUrl, { method: "PUT", body: "ok", signal: AbortSignal.timeout(15_000) });
        if (!put.ok) {
          setTest({ kind: "error", msg: `Tarayıcı yüklemesi reddedildi (HTTP ${put.status}). CORS ayarını kontrol et.` });
          return;
        }
      } catch {
        setTest({ kind: "error", msg: "Tarayıcı buluta yazamadı — büyük olasılıkla CORS ayarı eksik. Aşağıdaki JSON'u bucket CORS'una ekle." });
        setShowSetup(true);
        return;
      }

      await kaydet();
      setTest({ kind: "ok" });
      toast.success("Cloud depolama hazır 🎉");
    } catch (e) {
      setTest({ kind: "error", msg: e instanceof Error ? e.message : "Hata" });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          <Cloud className="h-4 w-4 text-primary" /> Cloud Depolama (Cloudflare R2)
          {configured && test.kind === "ok" && (
            <span className="ml-1 inline-flex items-center gap-1 text-[11px] font-semibold text-green-500">
              <CheckCircle2 className="h-3.5 w-3.5" /> Bağlı
            </span>
          )}
        </CardTitle>
        <p className="text-[11px] text-muted-foreground leading-relaxed mt-1">
          Model dosyaları buluta yüklenir → Mac&apos;ten de basabilirsin, yerel disk şişmez. Boş bırakırsan
          dosyalar eskisi gibi bu bilgisayarda saklanır.
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        <fieldset disabled={busy} onChange={() => setTest({ kind: "idle" })} className="grid min-w-0 grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <Label className="text-xs">Account ID</Label>
            <Input value={accountId} onChange={(e) => setAccountId(e.target.value)} placeholder="cloudflare hesap kimliği" className="font-mono text-xs" />
          </div>
          <div>
            <Label className="text-xs">Bucket adı</Label>
            <Input value={bucket} onChange={(e) => setBucket(e.target.value)} placeholder="örn. magicland-models" className="font-mono text-xs" />
          </div>
          <div>
            <Label className="text-xs">Access Key ID</Label>
            <Input value={accessKeyId} onChange={(e) => setAccessKeyId(e.target.value)} placeholder={kayit?.erisimAnahtariKayitli ? "Kayıtlı — değiştirmek için yaz" : "R2 API token"} className="font-mono text-xs" />
          </div>
          <div>
            <Label className="text-xs">Secret Access Key</Label>
            <Input type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={kayit?.gizliAnahtarKayitli ? "Kayıtlı — değiştirmek için yaz" : "••••••••"} className="font-mono text-xs" />
          </div>
        </fieldset>

        {test.kind === "error" && (
          <div className="flex items-start gap-2 text-xs text-destructive bg-destructive/10 border border-destructive/30 rounded-md px-2.5 py-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
            <span>{test.msg}</span>
          </div>
        )}
        {test.kind === "ok" && (
          <div className="flex items-center gap-2 text-xs text-green-500 bg-green-500/10 border border-green-500/30 rounded-md px-2.5 py-2">
            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
            <span>Bağlantı ve CORS çalışıyor. Artık model yüklemeleri buluta gidecek.</span>
          </div>
        )}

        <div className="flex items-center gap-2">
          <Button onClick={saveAndTest} disabled={busy} className="gap-2">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Cloud className="h-4 w-4" />}
            Bağlantıyı Test Et ve Kaydet
          </Button>
          <button
            type="button"
            onClick={() => setShowSetup((v) => !v)}
            className="text-xs text-muted-foreground hover:text-foreground flex items-center gap-1"
          >
            Kurulum adımları <ChevronDown className={cn("h-3.5 w-3.5 transition-transform", showSetup && "rotate-180")} />
          </button>
        </div>

        {showSetup && (
          <div className="rounded-lg border bg-muted/30 p-3 space-y-2 text-[11px] text-muted-foreground leading-relaxed animate-in fade-in slide-in-from-top-1">
            <ol className="list-decimal list-inside space-y-1">
              <li>Cloudflare R2&apos;de özel bir <strong className="text-foreground">bucket</strong> aç.</li>
              <li>Yöneticiden bu bucket&apos;a özel bir <strong className="text-foreground">API token</strong> (Object Read &amp; Write) üret → Access Key ID + Secret.</li>
              <li>Account ID&apos;yi R2 panelinden al, yukarı gir.</li>
              <li>Bucket → <strong className="text-foreground">Settings → CORS policy</strong>&apos;e şu JSON&apos;u yapıştır:</li>
            </ol>
            <div className="relative">
              <pre className="bg-background border rounded-md p-2 overflow-x-auto text-[10px] font-mono text-foreground/90">{CORS_JSON}</pre>
              <Button
                size="icon"
                variant="ghost"
                className="absolute top-1 right-1 h-6 w-6"
                onClick={() => { navigator.clipboard?.writeText(CORS_JSON); toast.success("CORS JSON kopyalandı"); }}
                title="Kopyala"
              >
                <Copy className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
