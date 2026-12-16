import { useQuery } from "@tanstack/react-query";
import { SymbolView } from "expo-symbols";
import { useEffect, useMemo, useState } from "react";
import { Alert, StyleSheet, View } from "react-native";

import { Pill } from "@/components/kit/Chip";
import { Button, EmptyState, ErrorState, FadeInView, Screen, ShimmerList, SubHeader, Tint, Txt } from "@/components/kit";
import {
  getCustomPrints, getPrinterSnapshots, type CustomPrint,
} from "@/lib/db/printers";
import { getSettingsMap } from "@/lib/db/rules";
import { formatNumber } from "@/lib/format";
import { useManualRefresh } from "@/lib/use-refresh";
import { satirBayatMi, yaziciCanli } from "@/lib/yazici-tazelik";
import { useYaziciKomutu } from "@/lib/use-yazici-komut";
import { color, radius, space } from "@/theme/tokens";

function fmtSize(bytes: number): string {
  if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}
function fmtDur(min: number | null): string {
  if (!min || min <= 0) return "";
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h > 0 ? `${h}sa ${m}dk` : `${m}dk`;
}
function fmtDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString("tr-TR", { day: "2-digit", month: "short" });
  } catch {
    return "";
  }
}

/**
 * ÖZEL BASKILAR — masaüstünden yüklenen (ürüne bağlı olmayan) gcode/3mf dosyaları; ait olduğu
 * yazıcıyla tekrar bas. Kapılar (Bambu, bulut, meşgul, çevrimdışı) ve komut izleme öncekiyle aynı.
 */
export default function CustomPrintsScreen() {
  const { gonder, mesgul, bantlar } = useYaziciKomutu();
  const baslatmalar = bantlar.filter(b => b.eylem === "start");
  const { data: items = [], isLoading, isError, error, refetch, isFetching, data: hamListe } = useQuery({
    queryKey: ["custom-prints"],
    queryFn: getCustomPrints,
  });
  const { refreshing, onRefresh } = useManualRefresh(refetch);
  const { data: snaps = [] } = useQuery({ queryKey: ["printer-snapshots"], queryFn: getPrinterSnapshots, refetchInterval: 4000 });
  const snapById = useMemo(() => new Map(snaps.map((s) => [s.printerConfigId, s])), [snaps]);
  const { data: settings } = useQuery({ queryKey: ["settings"], queryFn: getSettingsMap });
  const relayCaps = settings?.printRelayCaps ?? "";
  // Ayar okunamadıysa "Masaüstünü güncelle" DENMEZ — sorun güncelleme değil, okunamamak.
  const ayarOkundu = settings != null;

  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);
  const relayStale = snaps.every(s => satirBayatMi(s.updatedAt, now));

  const doReprint = (it: CustomPrint) => {
    Alert.alert("Tekrar bas", `"${it.originalName}"\n${it.printerName ?? "yazıcı"} üzerinde baskı başlatılsın mı?`, [
      { text: "Vazgeç", style: "cancel" },
      {
        text: "Bas",
        onPress: () => gonder({ printerConfigId: it.printerConfigId, name: it.originalName }, "start", undefined, it.id),
      },
    ]);
  };

  return (
    <Screen
      header={<SubHeader title="Özel baskılar" subtitle={items.length ? `${formatNumber(items.length)} dosya` : undefined} />}
      refreshing={refreshing}
      onRefresh={onRefresh}
    >
      {baslatmalar.map(bant => (
        <Tint key={bant.id} strong style={[styles.banner, { borderColor: bant.renk + "66" }]}>
          <Txt v="smallStrong" style={{ color: bant.renk }}>{bant.metin}</Txt>
        </Tint>
      ))}
      {!baslatmalar.length && relayStale && items.length > 0 ? (
        <Tint strong style={[styles.banner, { borderColor: color.warn + "66" }]}>
          <Txt v="small" tone="warn">
            Güncel yazıcı bilgisi alınamadı. Masaüstü bağlantısını kontrol et.
          </Txt>
        </Tint>
      ) : null}

      {isLoading ? (
        <ShimmerList count={5} height={92} />
      ) : isError && !hamListe ? (
        // Okunamadı ≠ hiç özel baskı yok.
        <ErrorState error={error} onRetry={() => void refetch()} retrying={isFetching} />
      ) : items.length === 0 ? (
        <EmptyState
          icon="tray"
          title="Henüz özel baskı yok"
          hint="Masaüstünden “Özel Baskı” ile yüklediğin (ürüne bağlı olmayan) gcode/3mf dosyaları burada listelenir."
        />
      ) : (
        items.map((it, i) => {
          const snap = snapById.get(it.printerConfigId);
          const printerGone = !it.printerName || !it.printerEnabled;
          const isBambu = it.printerType === "bambu";
          const cloudUnsupported = ayarOkundu && !!it.isCloud && !relayCaps.includes("r2start");
          const online = yaziciCanli(snap, now);
          const busy = snap?.status === "printing" || snap?.status === "paused";
          let reason = "";
          if (printerGone) reason = "Yazıcı yok";
          else if (isBambu) reason = "Bambu: masaüstünden";
          else if (cloudUnsupported) reason = "Masaüstünü güncelle";
          else if (satirBayatMi(snap?.updatedAt, now)) reason = "Durum güncel değil";
          else if (!online) reason = "Çevrimdışı";
          else if (busy) reason = "Meşgul";
          else if (snap?.status !== "idle" && snap?.status !== "finished") reason = "Yazıcı hazır değil";
          else if (mesgul(it.printerConfigId)) reason = "Komut sürüyor…";
          const canPrint = !reason;
          const meta = [fmtSize(it.sizeBytes), fmtDur(it.estPrintMin), it.gramaj ? `${Math.round(it.gramaj)}g` : "", fmtDate(it.createdAt)].filter(Boolean);

          return (
            <FadeInView key={it.id} index={i}>
              <Tint strong style={styles.row}>
                <View style={styles.fileIcon}>
                  <SymbolView name="doc.fill" tintColor={color.textDim} style={{ width: 18, height: 18 }} />
                </View>
                <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                  <Txt v="bodyStrong" numberOfLines={1}>
                    {it.originalName}
                  </Txt>
                  <View style={styles.metaRow}>
                    <View style={[styles.pDot, { backgroundColor: it.printerAccent || color.textFaint }]} />
                    <Txt v="small" tone="faint" numberOfLines={1} style={{ flex: 1 }}>
                      {it.printerName ?? "yazıcı silinmiş"} · {meta.join(" · ")}
                    </Txt>
                  </View>
                  <Pill color={it.isCloud ? color.accentBright : color.textFaint}>{it.isCloud ? "Bulut" : "Yerel"}</Pill>
                </View>
                <Button
                  label={canPrint ? "Bas" : reason}
                  icon={canPrint ? "printer.fill" : undefined}
                  size="sm"
                  variant={canPrint ? "primary" : "secondary"}
                  disabled={!canPrint}
                  onPress={() => canPrint && doReprint(it)}
                  style={{ maxWidth: 150 }}
                />
              </Tint>
            </FadeInView>
          );
        })
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  banner: { padding: space.md, borderWidth: 1 },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md },
  fileIcon: { width: 40, height: 40, borderRadius: radius.sm, backgroundColor: color.tint, alignItems: "center", justifyContent: "center" },
  metaRow: { flexDirection: "row", alignItems: "center", gap: 6 },
  pDot: { width: 7, height: 7, borderRadius: 4 },
});
