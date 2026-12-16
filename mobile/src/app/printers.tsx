import { useQuery } from "@tanstack/react-query";
import { Image } from "expo-image";
import { router } from "expo-router";
import { SymbolView } from "expo-symbols";
import { useEffect, useMemo, useState } from "react";
import { StyleSheet, View } from "react-native";

import { Pill } from "@/components/kit/Chip";
import {
  Button,
  Count,
  EmptyState,
  ErrorState,
  FadeInView,
  Glass,
  IconButton,
  Progress,
  Screen,
  ShimmerList,
  SubHeader,
  Tint,
  Txt,
} from "@/components/kit";
import { getPrinterSnapshots, type PrintAction, type PrinterSnapshot } from "@/lib/db/printers";
import { thumbUrl } from "@/lib/image";
import { useYaziciKomutu } from "@/lib/use-yazici-komut";
import { YAZICI_DURUM, kalanSure } from "@/lib/yazici-durum";
import { kalanBaskiSn, satirBayatMi, satirYasiMs, yaziciCanli } from "@/lib/yazici-tazelik";
import { color, radius, space } from "@/theme/tokens";

function brandColor(brand: string): string {
  if (brand === "bambu") return "#2DD4A7";
  if (brand === "snapmaker") return "#5B9BF5";
  if (brand === "elegoo") return "#EF4444";
  return color.accentBright;
}

/** Durum tablosu ve kalan süre ORTAK (`lib/yazici-durum`) — Atölye ile aynı renk ve ad. */
const STATUS = YAZICI_DURUM;

/**
 * YAZICILAR — masaüstü aktarıcısının yazdığı anlık durum + duraklat/devam/iptal. Karta dokununca
 * yazıcının kendi ekranı (katman, kamera, sıcaklıklar) açılır. Komut mantığı (iptal onayı, çift
 * gönderim kilidi, 90 sn zaman aşımı) yazıcı ekranıyla ORTAK: `useYaziciKomutu`.
 */
export default function PrintersScreen() {
  const { data: snapshots = [], isLoading, isError, error, refetch, isFetching, data: hamVeri } = useQuery({
    queryKey: ["printer-snapshots"],
    queryFn: getPrinterSnapshots,
    refetchInterval: 4000,
  });

  // Relay tazeliğini saymak için periyodik tik — veri değişmese de "X önce" yaşı artsın.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(id);
  }, []);

  const canli = snapshots.filter((s) => yaziciCanli(s, now));
  const printing = canli.filter((s) => s.status === "printing").length;
  const online = canli.length;

  // En taze satırın yaşı — tarih okuyucu yazıcı ekranı ve Atölye ile ORTAK.
  const ageMs = useMemo(() => {
    let enKucuk: number | null = null;
    for (const s of snapshots) {
      const yas = satirYasiMs(s.updatedAt, now);
      if (yas != null && (enKucuk == null || yas < enKucuk)) enKucuk = yas;
    }
    return enKucuk;
  }, [snapshots, now]);
  const eski = snapshots.filter(s => satirBayatMi(s.updatedAt, now)).length;
  const stale = eski > 0;

  // Çift gönderim kilidi: komut beklerken düğmeler pasif (`mesgul`).
  const { gonder, kontrolMesgul, bantlar } = useYaziciKomutu();

  return (
    <Screen
      header={
        <SubHeader
          title="Yazıcılar"
          subtitle={snapshots.length > 0 ? `${online} çevrimiçi · ${printing} yazdırıyor` : undefined}
          right={
            <IconButton icon="tray.full.fill" onPress={() => router.push("/custom-prints" as never)} accessibilityLabel="Özel baskılar arşivi" />
          }
        />
      }
    >
      {snapshots.length > 0 ? (
        <View style={styles.liveBar}>
          <View style={[styles.liveDot, { backgroundColor: stale ? color.warn : color.good }]} />
          <Txt v="small" tone={stale ? "warn" : "dim"} numberOfLines={1}>
            {eski === snapshots.length ? "Canlı veri yok · Masaüstü açık mı?"
              : stale ? `${eski} yazıcının durumu güncel değil` : `Canlı · ${fmtAge(ageMs ?? 0)} güncellendi`}
          </Txt>
        </View>
      ) : null}

      {bantlar.map(bant => (
        <Tint key={bant.id} strong style={[styles.banner, { borderColor: bant.renk + "66" }]}>
          <Txt v="smallStrong" style={{ color: bant.renk }}>
            {bant.metin}
          </Txt>
        </Tint>
      ))}

      {isLoading ? (
        <ShimmerList count={3} height={150} />
      ) : isError && !hamVeri ? (
        // Okunamadı ≠ veri yok: "masaüstü açık olmalı" demek yanlış yönlendiriyordu.
        <ErrorState error={error} onRetry={() => void refetch()} retrying={isFetching} />
      ) : snapshots.length === 0 ? (
        <EmptyState
          icon="printer"
          title="Henüz veri yok"
          hint="Masaüstü uygulaması açık ve yazıcılar ekli olmalı. Durum birkaç saniyede bir güncellenir."
        />
      ) : (
        snapshots.map((s, i) => (
          <FadeInView key={s.printerConfigId} index={i}>
            <PrinterCard s={s} now={now} disabled={kontrolMesgul(s.printerConfigId)} onCommand={(a) => gonder(s, a)} />
          </FadeInView>
        ))
      )}
    </Screen>
  );
}

function PrinterCard({
  s,
  now,
  disabled,
  onCommand,
}: {
  s: PrinterSnapshot;
  now: number;
  disabled: boolean;
  onCommand: (a: PrintAction) => void;
}) {
  const marka = brandColor(s.brand);
  const stale = satirBayatMi(s.updatedAt, now);
  const offline = !yaziciCanli(s, now);
  const info = stale ? { color: color.warn, label: "Canlı değil" }
    : offline ? STATUS.offline : STATUS[s.status] ?? STATUS.idle;
  const kalan = kalanSure(kalanBaskiSn(s, now));
  const oran = Math.max(0, Math.min(1, s.progress || 0));
  const active = s.status === "printing" || s.status === "paused";
  const showControls = active && !offline;
  const busy = !offline && (s.status === "printing" || s.status === "paused" || s.status === "finished");
  // Müdahale bekleyen yazıcı (duraklatıldı / durdu) ilk bakışta ayrılsın — masaüstü kartıyla aynı.
  const dikkat = !offline && !stale && (s.status === "paused" || s.status === "error");

  return (
    <Glass
      style={[styles.card, dikkat ? { borderColor: info.color, borderWidth: 1.5 } : null]}
      onPress={() => router.push(`/printer/${s.printerConfigId}` as never)}
      accessibilityLabel={`${s.name}, ${info.label}. Yazıcının ayrıntısını ve kamerasını açar`}
    >
      <View style={styles.head}>
        <View style={[styles.dot, { backgroundColor: marka }]} />
        <Txt v="heading" numberOfLines={1} style={{ flex: 1 }}>
          {s.name}
        </Txt>
        <Pill color={info.color}>{info.label}</Pill>
        <SymbolView name="chevron.right" tintColor={color.textFaint} style={{ width: 12, height: 12 }} />
      </View>

      {/* Hata/duraklama NEDENİ — atölyede telefona bakmanın asıl sebebi "neden durdu". */}
      {!offline && s.statusMessage && (s.status === "error" || s.status === "paused") ? (
        <Txt v="small" style={{ color: info.color }} numberOfLines={2}>
          {s.statusMessage}
        </Txt>
      ) : null}

      <View style={styles.body}>
        {busy && (s.detay?.plateUrl || s.productImage) ? (
          <Image
            source={{ uri: s.detay?.plateUrl ?? thumbUrl(s.productImage, 96)! }}
            alt={s.productName ?? s.currentFilename ?? "Baskı"}
            style={styles.thumb}
            contentFit="cover"
            transition={150}
            recyclingKey={s.printerConfigId}
          />
        ) : (
          <View style={[styles.thumb, styles.thumbEmpty]}>
            <SymbolView name={offline ? "wifi.slash" : "printer"} tintColor={color.textFaint} style={{ width: 22, height: 22 }} />
          </View>
        )}
        <View style={{ flex: 1, gap: 3, minWidth: 0 }}>
          <Txt v="bodyStrong" numberOfLines={2}>
            {busy ? (s.productName ?? s.currentFilename ?? "Baskı") : stale ? "Yeni veri bekleniyor" : offline ? "Bağlantı yok" : info.label}
          </Txt>
          {!offline && <View style={styles.rowGap}>
            <SymbolView name="thermometer.medium" tintColor={color.textFaint} style={{ width: 12, height: 14 }} />
            <Count value={s.nozzle} v="small" tone="faint" format={(n) => `${Math.round(n)}°`} />
            <Txt v="small" tone="faint">
              /
            </Txt>
            <Count value={s.bed} v="small" tone="faint" format={(n) => `${Math.round(n)}°`} />
          </View>}
          {busy ? (
            <Txt v="smallStrong" tone="dim" num>
              {s.status === "finished" ? "Tamamlandı 🎉" : kalan ? `~${kalan} kaldı` : "Süre bekleniyor"}
            </Txt>
          ) : null}
        </View>
        {busy ? <Count value={oran * 100} v="title" style={{ color: marka }} format={(n) => `%${Math.round(n)}`} /> : null}
      </View>

      {busy ? <Progress value={oran} color={marka} height={8} /> : null}

      {showControls ? (
        <View style={[styles.controls, disabled ? { opacity: 0.45 } : null]}>
          {s.status === "printing" ? (
            <Button label="Duraklat" icon="pause.fill" variant="secondary" size="sm" disabled={disabled} onPress={() => onCommand("pause")} style={{ flex: 1 }} />
          ) : (
            <Button label="Devam" icon="play.fill" size="sm" disabled={disabled} onPress={() => onCommand("resume")} style={{ flex: 1 }} />
          )}
          <Button label="İptal" icon="stop.fill" variant="danger" size="sm" disabled={disabled} onPress={() => onCommand("cancel")} style={{ flex: 1 }} />
        </View>
      ) : null}
    </Glass>
  );
}

function fmtAge(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 10) return "az önce";
  if (s < 60) return `${s} sn önce`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} dk önce`;
  return `${Math.floor(m / 60)} sa önce`;
}

const styles = StyleSheet.create({
  liveBar: { flexDirection: "row", alignItems: "center", gap: 7 },
  liveDot: { width: 7, height: 7, borderRadius: 4 },
  banner: { padding: space.md, borderWidth: 1 },
  card: { gap: space.md },
  head: { flexDirection: "row", alignItems: "center", gap: space.sm },
  dot: { width: 10, height: 10, borderRadius: 5 },
  body: { flexDirection: "row", gap: space.md, alignItems: "center" },
  rowGap: { flexDirection: "row", alignItems: "center", gap: 4 },
  thumb: { width: 56, height: 56, borderRadius: radius.sm, backgroundColor: color.tintStrong },
  thumbEmpty: { alignItems: "center", justifyContent: "center" },
  controls: { flexDirection: "row", gap: space.sm },
});
