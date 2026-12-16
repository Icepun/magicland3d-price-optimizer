import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FlashList } from "@shopify/flash-list";
import { Image } from "expo-image";
import { Stack } from "expo-router";
import { SymbolView } from "expo-symbols";
import { useMemo } from "react";
import { Alert, StyleSheet, View } from "react-native";

import { prepProgressFor, type PrepItem } from "@core/prep-list";
import { patchPrep, PrepWriter } from "@core/prep-writer";
import { Pill } from "@/components/kit/Chip";
import {
  EmptyState,
  ErrorState,
  FadeInView,
  IconButton,
  Progress,
  Screen,
  ShimmerList,
  SubHeader,
  Txt,
} from "@/components/kit";
import { PressableScale } from "@/components/kit/PressableScale";
import { getAllOrders, ORDERS_STALE_MS, visibleOrders } from "@/lib/api/orders";
import { getOrderMatchProducts } from "@/lib/db/dashboard";
import { getPrepDone, setPrepDone } from "@/lib/db/prep";
import { formatNumber, formatPercent } from "@/lib/format";
import { thumbUrl } from "@/lib/image";
import { prepItemsFromOrders } from "@/lib/prep";
import { color, radius, space } from "@/theme/tokens";

/**
 * HAZIRLIK — "bugün rafa gidip neyi kaç adet toplayacağım".
 *
 * Paketleme rafın önünde yapılıyor; işaretler `PrepDone` tablosunda (şema v46) masaüstüyle
 * ORTAK. Dokunuş anında dolar (iyimser güncelleme), yazma düşerse geri alınır.
 */

function PrepRow({ item, done, onToggle }: { item: PrepItem; done: boolean; onToggle: () => void }) {
  const gorsel = thumbUrl(item.image, 160);
  return (
    <PressableScale
      onPress={onToggle}
      haptic="orta"
      style={[styles.row, done ? styles.rowDone : null]}
      accessibilityRole="checkbox"
      accessibilityState={{ checked: done }}
      accessibilityLabel={`${item.name}, ${item.quantity} adet`}
    >
      <View style={[styles.check, done ? styles.checkOn : null]}>
        {done ? <SymbolView name="checkmark" weight="bold" style={{ width: 14, height: 14 }} tintColor={color.bg0} /> : null}
      </View>

      {gorsel ? (
        <Image source={{ uri: gorsel }} style={styles.photo} contentFit="cover" transition={150} recyclingKey={item.key} />
      ) : (
        <View style={[styles.photo, styles.photoBos]}>
          <SymbolView name="cube.box" style={{ width: 18, height: 18 }} tintColor={color.textFaint} />
        </View>
      )}

      <View style={styles.info}>
        <Txt v="bodyStrong" tone={done ? "dim" : "default"} numberOfLines={2} style={done ? styles.nameDone : null}>
          {item.name}
        </Txt>
        {!done && item.readyQuantity > 0 ? (
          <Txt v="small" tone="dim">{item.readyQuantity} hazır · {item.quantity - item.readyQuantity} kaldı</Txt>
        ) : null}
        <View style={styles.meta}>
          {item.madeToOrder ? <Pill color={color.manual}>Sipariş üzerine</Pill> : null}
          <Txt v="small" tone="faint" numberOfLines={1} style={{ flexShrink: 1 }}>
            {item.orderNumbers.length > 2
              ? `${item.orderNumbers.slice(0, 2).join(", ")} +${item.orderNumbers.length - 2}`
              : item.orderNumbers.join(", ")}
          </Txt>
        </View>
      </View>

      <Txt v="title" tone={done ? "faint" : "accent"} num>
        {item.quantity}
      </Txt>
    </PressableScale>
  );
}

const writer = new PrepWriter();

export default function HazirlikScreen() {
  const qc = useQueryClient();
  const orders = useQuery({ queryKey: ["orders"], queryFn: getAllOrders, staleTime: ORDERS_STALE_MS });
  const products = useQuery({ queryKey: ["match-products"], queryFn: getOrderMatchProducts });
  // Yazma sürerken yoklama durur: dönen eski okuma, az önce atılan işareti ezmesin.
  const yaziliyor = useIsMutating({ mutationKey: ["prep-done"] }) > 0;
  const done = useQuery({
    queryKey: ["prep-done"],
    queryFn: getPrepDone,
    enabled: !yaziliyor,
    // Masaüstünde atılan işaretler de görünsün (paketleme iki cihazda sürebiliyor). Uygulama
    // arka plandayken React Query yoklamayı kendisi durdurur.
    refetchInterval: yaziliyor ? false : 15_000,
  });

  const grouped = useMemo(
    () => (orders.data ? prepItemsFromOrders(visibleOrders(orders.data.orders), products.data) : []),
    [orders.data, products.data]
  );

  const keys = useMemo(() => new Set(done.data ?? []), [done.data]);
  const { rows: items, complete: doneSet, marked } = useMemo(() => prepProgressFor(grouped, keys), [grouped, keys]);
  const kalan = items.filter((i) => !doneSet.has(i.key));
  const toplamAdet = kalan.reduce((t, i) => t + i.quantity - i.readyQuantity, 0);
  const ilerleme = items.length ? doneSet.size / items.length : 0;

  const save = useMutation({
    mutationKey: ["prep-done"],
    mutationFn: async ({ targets, value }: { targets: string[]; value: boolean }) => {
      await qc.cancelQueries({ queryKey: ["prep-done"] });
      const current = new Set(qc.getQueryData<string[]>(["prep-done"]) ?? []);
      const ok = await writer.write(targets, value, current,
        (patch) => qc.setQueryData<string[]>(["prep-done"], (cur) => patchPrep(cur ?? [], patch)),
        async () => {
          await setPrepDone(targets, value);
          return true;
        }
      );
      if (!ok) throw new Error("Kayıt başarısız");
    },
    onError: () => {
      void qc.invalidateQueries({ queryKey: ["prep-done"] });
      Alert.alert("İşaretler kaydedilemedi", "Bağlantını kontrol edip tekrar dene.");
    },
  });

  const yukleniyor = orders.isLoading || done.isLoading;
  const hata = orders.error ?? done.error;

  return (
    <Screen
      scroll={false}
      padded={false}
      header={
        <>
          <Stack.Screen options={{ headerShown: false }} />
          <SubHeader
            title="Hazırlık"
            subtitle={
              yukleniyor
                ? "yükleniyor…"
                : items.length === 0
                  ? "hazırlanacak sipariş yok"
                  : `${formatNumber(kalan.length)} ürün · ${formatNumber(toplamAdet)} adet kaldı`
            }
            right={
              marked.length > 0 ? (
                <IconButton
                  icon="arrow.counterclockwise"
                  haptic="orta"
                  accessibilityLabel="İşaretleri sıfırla"
                  onPress={() =>
                    Alert.alert("İşaretleri sıfırla", "Bu listedeki hazırlandı işaretleri kaldırılsın mı?", [
                      { text: "Vazgeç", style: "cancel" },
                      { text: "Sıfırla", style: "destructive", onPress: () => save.mutate({ targets: marked, value: false }) },
                    ])
                  }
                />
              ) : undefined
            }
          />
        </>
      }
    >
      {orders.data && (hata || orders.data.errors.length > 0) ? (
        <View style={styles.pad}>
          <Txt v="small" tone="warn">Hazırlık listesi güncel olmayabilir. Siparişleri kontrol et.</Txt>
        </View>
      ) : null}
      {items.length > 0 ? (
        <View style={styles.progress}>
          <Progress value={ilerleme} color={color.good} height={6} style={{ flex: 1 }} />
          <Txt v="label" tone="dim" num>
            {formatPercent(ilerleme, 0)}
          </Txt>
        </View>
      ) : null}

      {hata && !orders.data ? (
        <View style={styles.pad}>
          <ErrorState
            error={hata}
            onRetry={() => {
              void orders.refetch();
              void done.refetch();
            }}
            retrying={orders.isFetching}
          />
        </View>
      ) : yukleniyor ? (
        <View style={styles.pad}>
          <ShimmerList count={6} height={76} />
        </View>
      ) : items.length === 0 ? (
        <EmptyState icon="checkmark.circle" title="Hepsi tamam" hint="Gönderilmeyi bekleyen sipariş yok." />
      ) : (
        <FlashList
          data={items}
          keyExtractor={(i) => i.key}
          contentContainerStyle={styles.list}
          ItemSeparatorComponent={() => <View style={{ height: space.sm }} />}
          renderItem={({ item, index }) => (
            <FadeInView index={index}>
              <PrepRow
                item={item}
                done={doneSet.has(item.key)}
                onToggle={() => {
                  const value = !doneSet.has(item.key);
                  const targets = item.marks.map((m) => m.key).filter((key) => keys.has(key) !== value);
                  save.mutate({ targets, value });
                }}
              />
            </FadeInView>
          )}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { paddingHorizontal: space.lg },
  progress: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingBottom: space.md,
  },
  list: { paddingHorizontal: space.lg, paddingBottom: space.xxl },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    padding: space.md,
    minHeight: 76, // eldivenli dokunma hedefi
    backgroundColor: color.tintStrong,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.line,
  },
  rowDone: { opacity: 0.6, borderColor: color.good + "88" },
  check: {
    width: 28,
    height: 28,
    borderRadius: 14,
    borderWidth: 2,
    borderColor: color.lineStrong,
    alignItems: "center",
    justifyContent: "center",
  },
  checkOn: { backgroundColor: color.good, borderColor: color.good },
  photo: { width: 46, height: 46, borderRadius: radius.sm, backgroundColor: color.tint },
  photoBos: { alignItems: "center", justifyContent: "center" },
  info: { flex: 1, gap: 4, minWidth: 0 },
  nameDone: { textDecorationLine: "line-through" },
  meta: { flexDirection: "row", alignItems: "center", gap: space.xs, flexWrap: "wrap" },
});
