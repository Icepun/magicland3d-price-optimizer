import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Image } from "expo-image";
import * as Haptics from "expo-haptics";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { SymbolView } from "expo-symbols";
import { useCallback, useMemo, useState } from "react";
import { Alert, Modal, Pressable, StyleSheet, View } from "react-native";

import { Pill } from "@/components/kit/Chip";
import {
  Button,
  Count,
  Bolum,
  BolumEtiketi,
  ErrorState,
  FadeInView,
  Glass,
  IconButton,
  Input,
  Money,
  Ring,
  Screen,
  Shimmer,
  ShimmerCard,
  SubHeader,
  Tint,
  Txt,
} from "@/components/kit";
import { invalidateProductSuperset } from "@/lib/db/dashboard";
import { getProductDetail, getVariantGroup, type ProductDetail } from "@/lib/db/product-detail";
import { refreshChangedStocks } from "@/lib/fresh-stocks";
import { stoklariYama, stokYazimiBaslat } from "@/lib/stock-cache";
import { adjustProductStock, getPriceHistory, setProductAlias, type PriceChange } from "@/lib/db/products";
import { getRules, getSettingsMap, kurallarReklamBilinmiyor } from "@/lib/db/rules";
import { formatCurrency, formatDate, formatPercent } from "@/lib/format";
import { thumbUrl } from "@/lib/image";
import { PLATFORM_COLOR, PLATFORM_LABEL } from "@/lib/platforms";
import { computePriceLab } from "@/lib/price-lab";
import { computeProductProfit, type PlatformProfit } from "@/lib/profit";
import { color, radius, space } from "@/theme/tokens";

/**
 * ÜRÜN DETAYI — stok ±, maliyet, platform kâr/zarar (dökümüyle), Fiyat Laboratuvarı, kampanya
 * simülatörü, fiyat geçmişi, takma ad. Veri ve iyimser güncellemeler öncekiyle aynı.
 */
export default function ProductDetailScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const qc = useQueryClient();

  const {
    data: product,
    error: productError,
    isLoading,
    isError: productFailed,
    isRefetching: productRefetching,
    refetch: refetchProduct,
  } = useQuery({ queryKey: ["product", id], queryFn: () => getProductDetail(id) });
  const { data: hamKurallar, isError: kurallarHata, refetch: kurallariYenile } = useQuery({ queryKey: ["rules"], queryFn: getRules });
  const { data: settings, isError: ayarlarHata, refetch: ayarlariYenile } = useQuery({
    queryKey: ["settings"],
    queryFn: getSettingsMap,
  });
  // Kurallar/ayarlar gelmeden kâr HESAPLANMAZ: eskiden bu sırada "Maliyet girilmemiş" ve "Maliyet
  // ekle" görünüyordu (yanlış). Yüklenirken iskelet, gelmezse "tekrar dene" (denetim, 23 Kas 2026).
  const reklamHata = kurallarReklamBilinmiyor(hamKurallar);
  const rules = reklamHata ? undefined : hamKurallar;
  const kurallarHazir = !!rules && !!settings;
  const kurallarDustu = !kurallarHazir && (kurallarHata || ayarlarHata || reklamHata);
  const kurallariTekrarDene = () => {
    void kurallariYenile();
    void ayarlariYenile();
  };
  const { data: priceHistory } = useQuery({ queryKey: ["price-history", id], queryFn: () => getPriceHistory(id) });
  const { data: variantGroup } = useQuery({
    queryKey: ["variant-group", product?.variantGroupId],
    queryFn: () => getVariantGroup(product!.variantGroupId!),
    enabled: !!product?.variantGroupId,
  });

  // İyimser stok: UI anında değişir, DB yazımı arkada; hata olursa geri al.
  // ⚠️ Yama `stoklariYama` ile DÖRT önbelleğe birden gider (liste, eşleştirme, detay, VARYANT
  // GRUBU). Varyant grubu bir tur unutulmuştu: detaydaki "Varyant grubu" bölümü eski stoğu
  // gösteriyor, stok düşüp geri gelince eski değerde takılı kalıyordu.
  const stockMutation = useMutation({
    scope: { id: "stock:" + id },
    retry: false,
    mutationFn: (delta: number) => adjustProductStock(id, delta),
    onMutate: async (delta: number) => {
      void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
      void Promise.all([
        qc.cancelQueries({ queryKey: ["product", id] }),
        qc.cancelQueries({ queryKey: ["dashboard-data"] }),
        qc.cancelQueries({ queryKey: ["variant-group"] }),
      ]);
      const oncekiStok = qc.getQueryData<ProductDetail>(["product", id])?.stock;
      if (oncekiStok != null) stoklariYama(qc, [{ id, stock: Math.max(0, oncekiStok + delta) }]);
      return stokYazimiBaslat(qc, id, oncekiStok);
    },
    onError: () => {
      Alert.alert("Stok doğrulanamadı", "Tekrar değiştirmeden önce güncel stoğu kontrol et.");
    },
    onSettled: (sonuc, _hata, _delta, bitir) => {
      const son = bitir?.(sonuc);
      if (!son) return;
      const stock = son.stock;
      if (stock !== undefined) stoklariYama(qc, [{ id, stock }]);
      // Tampon ÖNCE boşalır: yoksa liste tazelemesi yazımdan önceki stoğu getirip doğru
      // değerin üstüne yazıyordu (bkz. invalidateProductSuperset).
      invalidateProductSuperset();
      qc.invalidateQueries({ queryKey: ["product", id] });
      qc.invalidateQueries({ queryKey: ["dashboard-data"] });
      qc.invalidateQueries({ queryKey: ["match-products"] });
      qc.invalidateQueries({ queryKey: ["variant-group"] });
      qc.invalidateQueries({ queryKey: ["notifications"] });
    },
  });

  // Ekrana her dönüşte başka yerde (masaüstü, sipariş, diğer telefon) değişen stoklar gelsin.
  useFocusEffect(
    useCallback(() => {
      void refreshChangedStocks(qc);
    }, [qc])
  );

  const [aliasOpen, setAliasOpen] = useState(false);
  const [aliasDraft, setAliasDraft] = useState("");
  const [aliasOriginal, setAliasOriginal] = useState<string | null>(null);
  const aliasMutation = useMutation({
    mutationFn: ({ value, original }: { value: string; original: string | null }) =>
      setProductAlias(id, value, original),
    onMutate: async ({ value }) => {
      await qc.cancelQueries({ queryKey: ["product", id] });
      const prev = qc.getQueryData<ProductDetail>(["product", id])?.alias;
      qc.setQueryData<ProductDetail>(["product", id], o => o ? { ...o, alias: value || null } : o);
      return { prev };
    },
    onError: (_e, { value }, ctx) => {
      // Takma ad hatası sırasında aynı ürüne gelen stok değişikliği geri alınmaz.
      qc.setQueryData<ProductDetail>(["product", id], o =>
        o && o.alias === (value || null) ? { ...o, alias: ctx?.prev ?? null } : o);
      Alert.alert("Takma ad doğrulanamadı", "Bağlantını kontrol edip ürünü yenile.");
    },
    onSuccess: ({ alias, cakisma }) => {
      invalidateProductSuperset();
      qc.setQueryData<ProductDetail>(["product", id], o => o ? { ...o, alias } : o);
      for (const kok of ["dashboard-data", "match-products"]) {
        const q = qc.getQueryCache().find({ queryKey: [kok], exact: true });
        const eski = q?.state.data;
        if (q && Array.isArray(eski) && eski.some(p => p.id === id && p.alias !== alias)) {
          q.setState({ data: eski.map(p => p.id === id ? { ...p, alias } : p) });
        }
      }
      if (cakisma) Alert.alert("Takma ad değişti", "Başka bir yerde kaydedilen güncel değer gösteriliyor.");
    },
  });

  const profit = product && rules && settings ? computeProductProfit(product, rules, settings) : null;
  const priceLab = useMemo(
    () => (product && rules && settings ? computePriceLab(product, rules, settings) : null),
    [product, rules, settings]
  );

  if (isLoading) {
    return (
      <Screen header={<SubHeader title="Ürün" />}>
        <View style={styles.titleRow}>
          <Shimmer width={72} height={72} radius={radius.md} />
          <View style={{ flex: 1, gap: space.sm }}>
            <Shimmer width="80%" height={20} delay={60} />
            <Shimmer width="45%" height={12} delay={110} />
          </View>
        </View>
        <ShimmerCard height={120} delay={180} />
        <ShimmerCard height={110} delay={260} />
        <ShimmerCard height={180} delay={340} />
      </Screen>
    );
  }

  if (productFailed || !product) {
    return (
      <Screen header={<SubHeader title="Ürün" />}>
        <ErrorState
          title="Ürün yüklenemedi"
          error={productError ?? new Error("Ürün bulunamadı.")}
          onRetry={() => void refetchProduct()}
          retrying={productRefetching}
        />
      </Screen>
    );
  }

  const stock = product.stock;
  const kaydetAlias = () => {
    const value = aliasDraft.trim();
    if (!aliasMutation.isPending && value !== (aliasOriginal ?? "").trim()) {
      aliasMutation.mutate({ value, original: aliasOriginal });
    }
    setAliasOpen(false);
  };

  return (
    <Screen header={<SubHeader title="Ürün" subtitle={product.categoryName} />}>
      {/* Başlık */}
      <FadeInView index={0}>
        <View style={styles.titleRow}>
          {product.imageUrl ? (
            <Image source={{ uri: thumbUrl(product.imageUrl, 200)! }} alt={product.name} style={styles.thumb} contentFit="cover" />
          ) : (
            <View style={[styles.thumb, styles.thumbEmpty]}>
              <SymbolView name="cube.box" tintColor={color.textFaint} style={{ width: 26, height: 26 }} />
            </View>
          )}
          <View style={{ flex: 1, gap: 3 }}>
            <Txt v="heading" numberOfLines={3}>
              {product.name}
            </Txt>
            {okunurKod(product) ? (
              <Txt v="small" tone="faint" numberOfLines={1}>
                {okunurKod(product)}
              </Txt>
            ) : null}
            <Pressable
              onPress={() => {
                setAliasOriginal(product.alias ?? null);
                setAliasDraft(product.alias ?? "");
                setAliasOpen(true);
              }}
              disabled={aliasMutation.isPending}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Takma adı düzenle"
            >
              <Txt v="smallStrong" tone="accent" numberOfLines={1}>
                {product.alias ? `✎ "${product.alias}"` : "✎ takma ad ekle"}
              </Txt>
            </Pressable>
          </View>
        </View>
      </FadeInView>

      {/* Varyant grubu */}
      {variantGroup && variantGroup.members.length > 1 ? (
        <FadeInView index={1}>
          <Bolum title="Varyant grubu" desc={variantGroup.name} icon="square.stack.3d.up.fill">
            <View>
            {variantGroup.members.map((m) => {
              const isCurrent = m.id === product.id;
              return (
                <Pressable
                  key={m.id}
                  disabled={isCurrent}
                  onPress={() => router.push(`/product/${m.id}`)}
                  style={({ pressed }) => [styles.variantRow, pressed && !isCurrent ? { opacity: 0.6 } : null]}
                  accessibilityRole="button"
                >
                  {m.imageUrl ? (
                    <Image source={{ uri: thumbUrl(m.imageUrl, 120)! }} alt={m.variantLabel || m.name} style={styles.variantThumb} contentFit="cover" recyclingKey={m.id} />
                  ) : (
                    <View style={[styles.variantThumb, styles.thumbEmpty]} />
                  )}
                  <View style={{ flex: 1 }}>
                    <Txt v="bodyStrong" numberOfLines={1}>
                      {m.variantLabel || m.name}
                    </Txt>
                    <Txt v="small" tone="faint" num>
                      {m.stock} adet · {formatCurrency(m.currentSalePrice)}
                    </Txt>
                  </View>
                  {isCurrent ? (
                    <Pill>bu ürün</Pill>
                  ) : (
                    <SymbolView name="chevron.right" tintColor={color.textFaint} style={{ width: 14, height: 14 }} />
                  )}
                </Pressable>
              );
            })}
            </View>
          </Bolum>
        </FadeInView>
      ) : null}

      {/* Stok */}
      <FadeInView index={2}>
        <Bolum
          title="Stok"
          icon="archivebox.fill"
          right={product.madeToOrder ? <Pill color={color.lavender}>Siparişle üretilir</Pill> : null}
        >
          <View style={styles.stockRow}>
            <IconButton
              icon="minus"
              size={56}
              onPress={() => stockMutation.mutate(-1)}
              accessibilityLabel="Stoğu bir azalt"
              style={stock <= 0 ? { opacity: 0.4 } : null}
            />
            <View style={{ alignItems: "center" }}>
              <Count value={stock} v="hero" tone={stock <= 0 && !product.madeToOrder ? "bad" : "default"} />
              <Txt v="small" tone="faint">
                adet
              </Txt>
            </View>
            <IconButton icon="plus" size={56} accent onPress={() => stockMutation.mutate(1)} accessibilityLabel="Stoğu bir artır" />
          </View>
        </Bolum>
      </FadeInView>

      {/* Maliyet */}
      <FadeInView index={3}>
        {!kurallarHazir ? (
          kurallarDustu ? (
            <Tint style={styles.section}>
              <Txt v="body" tone="dim">
                Kâr bilgisi şu an yüklenemedi.
              </Txt>
              <Button label="Tekrar dene" icon="arrow.clockwise" size="sm" variant="secondary" onPress={kurallariTekrarDene} />
            </Tint>
          ) : (
            <ShimmerCard height={120} />
          )
        ) : profit?.hasCost ? (
          <Bolum
            title="Maliyet"
            icon="tag.fill"
            right={<Button label="Düzenle" icon="pencil" size="sm" variant="secondary" onPress={() => router.push(`/edit-cost/${product.id}`)} />}
          >
            <View style={styles.icerik}>
              <Satir label="Üretim" value={formatCurrency(profit.productionCost)} />
              <Satir label="Paketleme" value={formatCurrency(profit.packagingCost)} />
              <View style={styles.divider} />
              <Satir label="Toplam maliyet" value={formatCurrency(profit.totalCost)} bold />
            </View>
          </Bolum>
        ) : (
          <Button label="Maliyet ekle" icon="plus" onPress={() => router.push(`/edit-cost/${product.id}`)} />
        )}
      </FadeInView>

      {/* Platform kâr / zarar */}
      <BolumEtiketi>Platformlarda kâr</BolumEtiketi>
      {!kurallarHazir ? null : profit?.hasCost && profit.platforms.length > 0 ? (
        profit.platforms.map((p, i) => (
          <FadeInView key={p.listingId} index={i + 4}>
            <PlatformCard p={p} />
          </FadeInView>
        ))
      ) : (
        <Tint style={styles.section}>
          <Txt v="body" tone="dim">
            {profit?.hasCost ? "Bu ürünün platform listing'i yok." : "Maliyet girilmemiş — kâr hesaplanamıyor."}
          </Txt>
        </Tint>
      )}

      {/* Fiyat laboratuvarı */}
      {priceLab?.hasCost ? (
        <>
          <BolumEtiketi>Fiyat laboratuvarı</BolumEtiketi>
          {priceLab.targets.map((t) => {
            const marka = PLATFORM_COLOR[t.platform];
            return (
              <Tint key={t.platform} strong style={styles.section}>
                <View style={styles.platformHead}>
                  <View style={[styles.dot, { backgroundColor: marka }]} />
                  <Txt v="heading" style={{ color: marka, flex: 1 }}>
                    {PLATFORM_LABEL[t.platform]}
                  </Txt>
                  <Txt v="bodyStrong" num>
                    {formatPercent(t.currentMargin)}
                  </Txt>
                </View>
                {t.komisyonEksik ? (
                  <Txt v="small" tone="bad">
                    Komisyon girilmemiş — hedef fiyat hesaplanamıyor.
                  </Txt>
                ) : (
                <>
                <Txt v="small" tone="faint">
                  Hedef marj için satış fiyatı (KDV dahil)
                </Txt>
                <View style={styles.plGrid}>
                  {t.rows.map((r) => (
                    <View key={r.margin} style={styles.plCell}>
                      <Txt v="label" tone="faint" num>
                        %{r.margin}
                      </Txt>
                      <Txt v="smallStrong" num>
                        {r.price == null ? "—" : formatCurrency(r.price)}
                      </Txt>
                    </View>
                  ))}
                </View>
                </>
                )}
              </Tint>
            );
          })}
          {priceLab.campaign ? (
            <Bolum title="Shopify kampanya simülatörü" desc="İndirimde kâr ne olur" icon="percent">
              <View style={styles.icerik}>
              <View style={styles.campHead}>
                <Txt v="label" tone="faint" style={{ flex: 1 }}>
                  İndirim
                </Txt>
                <Txt v="label" tone="faint" style={styles.campCol}>
                  Fiyat
                </Txt>
                <Txt v="label" tone="faint" style={styles.campCol}>
                  Net kâr
                </Txt>
                <Txt v="label" tone="faint" style={styles.campColS}>
                  Marj
                </Txt>
              </View>
              {priceLab.campaign.rows.map((r) => (
                <View key={r.discount} style={[styles.campRow, r.profit < 0 ? { backgroundColor: color.badSoft } : null]}>
                  <Txt v="smallStrong" num style={{ flex: 1 }}>
                    %{r.discount}
                  </Txt>
                  <Txt v="small" tone="dim" num style={styles.campCol}>
                    {formatCurrency(r.effectivePrice)}
                  </Txt>
                  <Txt v="smallStrong" tone={r.profit < 0 ? "bad" : "good"} num style={styles.campCol}>
                    {formatCurrency(r.profit)}
                  </Txt>
                  <Txt v="small" tone="dim" num style={styles.campColS}>
                    {formatPercent(r.margin)}
                  </Txt>
                </View>
              ))}
              <Txt v="small" tone="faint">
                Kırmızı satır = o indirimde zarara geçiyorsun
              </Txt>
              </View>
            </Bolum>
          ) : null}
        </>
      ) : null}

      {/* Fiyat geçmişi */}
      {priceHistory && priceHistory.length > 0 ? (
        <>
          <Bolum title="Fiyat geçmişi" desc="Son fiyat değişiklikleri" icon="clock.arrow.circlepath">
            {priceHistory.map((h: PriceChange, i) => (
              <View key={h.id} style={[styles.histRow, i > 0 ? styles.histBorder : null]}>
                <View style={{ flex: 1 }}>
                  <Txt v="bodyStrong" num>
                    {formatCurrency(h.oldPrice)} → {formatCurrency(h.newPrice)}
                  </Txt>
                  <Txt v="small" tone="faint">
                    {h.changeSource}
                  </Txt>
                </View>
                <Txt v="small" tone="dim" num>
                  {formatDate(h.changedAt)}
                </Txt>
              </View>
            ))}
          </Bolum>
        </>
      ) : null}

      {/* Takma ad */}
      <Modal visible={aliasOpen} transparent animationType="fade" onRequestClose={() => setAliasOpen(false)}>
        <Pressable style={styles.aliasBackdrop} onPress={() => setAliasOpen(false)}>
          <Pressable onPress={() => {}} style={{ width: "100%" }}>
            <Glass strong>
              <Txt v="heading">Takma ad</Txt>
              <Txt v="small" tone="dim" style={{ marginBottom: space.md }}>
                Liste ve aramada görünen kısa ad.
              </Txt>
              <Input
                value={aliasDraft}
                onChangeText={setAliasDraft}
                maxLength={80}
                placeholder="örn. Kırmızı Kedi Figürü"
                autoFocus
                returnKeyType="done"
                onSubmitEditing={kaydetAlias}
              />
              <View style={styles.aliasBtns}>
                <Button label="İptal" variant="ghost" size="sm" onPress={() => setAliasOpen(false)} />
                <Button label="Kaydet" size="sm" onPress={kaydetAlias} />
              </View>
            </Glass>
          </Pressable>
        </Pressable>
      </Modal>
    </Screen>
  );
}

function PlatformCard({ p }: { p: PlatformProfit }) {
  const r = p.result;
  const loss = r.netProfit < 0;
  const marka = PLATFORM_COLOR[p.platform];
  const marj = Number.isFinite(r.profitMargin) ? r.profitMargin : 0;
  return (
    <Glass style={styles.section}>
      <View style={styles.platformHead}>
        <View style={[styles.dot, { backgroundColor: marka }]} />
        <Txt v="heading" style={{ color: marka, flex: 1 }} numberOfLines={1}>
          {PLATFORM_LABEL[p.platform]}
        </Txt>
        {p.minOrderQty > 1 ? <Pill color={color.caution}>×{p.minOrderQty} sipariş</Pill> : null}
        <Money value={p.salePrice} v="heading" />
      </View>

      {p.commissionMissing ? null : (
      <View style={styles.kpiRow}>
        <View style={{ flex: 1 }}>
          <Txt v="label" tone="faint" style={styles.kicker}>
            NET KÂR
          </Txt>
          <Money value={r.netProfit} v="title" tone={loss ? "bad" : "good"} />
        </View>
        <View style={{ alignItems: "center", gap: 2 }}>
          <Ring value={marj} size={64} stroke={7} color={loss ? color.bad : marj < 0.2 ? color.caution : color.good}>
            <Txt v="label" num>
              {formatPercent(marj, 0)}
            </Txt>
          </Ring>
          <Txt v="label" tone="faint">
            MARJ
          </Txt>
        </View>
      </View>
      )}

      {p.commissionMissing ? (
        <View style={styles.warnBox}>
          <SymbolView name="exclamationmark.triangle.fill" tintColor={color.bad} style={{ width: 16, height: 16 }} />
          <Txt v="small" tone="bad" style={{ flex: 1 }}>
            {PLATFORM_LABEL[p.platform]} komisyonu girilmemiş, kâr hesaplanamıyor.
          </Txt>
        </View>
      ) : null}

      {p.commissionMissing ? null : (
      <>
      <View style={styles.divider} />
      {/* Satırlar SİPARİŞ toplamıdır (×N adet): toplamları net kârı verir. Eskiden KDV ve gider
          satırları adet başınaydı ve reklam payı satırı yoktu (denetim, 23 Kas 2026). */}
      <Dokum label={`KDV (%${r.vatRate})`} value={r.vatAmount * r.minOrderQty} />
      <Dokum label="Ürün + paketleme" value={r.productCost + r.packagingCost} />
      <Dokum label="Komisyon" value={r.commissionCost} />
      <Dokum label="Kargo" value={r.cargoCost} />
      {r.fixedExpenses + r.variableExpenses !== 0 ? (
        <Dokum label="Platform giderleri" value={r.fixedExpenses + r.variableExpenses} />
      ) : null}
      {r.adCost > 0 ? <Dokum label="Reklam payı" value={r.adCost} /> : null}
      {r.inputVatCredit > 0 ? <Dokum label="KDV iadesi" value={r.inputVatCredit} positive /> : null}
      </>
      )}
    </Glass>
  );
}

function Dokum({ label, value, positive }: { label: string; value: number; positive?: boolean }) {
  return (
    <View style={styles.breakRow}>
      <Txt v="small" tone="dim">
        {label}
      </Txt>
      <Txt v={positive ? "smallStrong" : "small"} tone={positive ? "good" : "dim"} num>
        {positive ? "+" : "−"}
        {formatCurrency(value)}
      </Txt>
    </View>
  );
}

function Satir({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <View style={styles.breakRow}>
      <Txt v={bold ? "bodyStrong" : "small"} tone={bold ? "default" : "dim"}>
        {label}
      </Txt>
      <Txt v={bold ? "bodyStrong" : "small"} tone={bold ? "default" : "dim"} num>
        {value}
      </Txt>
    </View>
  );
}

const styles = StyleSheet.create({
  titleRow: { flexDirection: "row", gap: space.md, alignItems: "center" },
  thumb: { width: 72, height: 72, borderRadius: radius.md, backgroundColor: color.tintStrong },
  thumbEmpty: { alignItems: "center", justifyContent: "center" },
  section: { gap: 6, padding: space.lg },
  icerik: { gap: 6 },
  sectionTitle: { letterSpacing: 1.2, marginTop: space.sm, marginLeft: space.xs },
  kicker: { letterSpacing: 1 },
  rowBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm },
  stockRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: space.sm },
  divider: { height: StyleSheet.hairlineWidth, backgroundColor: color.lineStrong, marginVertical: space.sm },
  platformHead: { flexDirection: "row", alignItems: "center", gap: space.sm },
  dot: { width: 8, height: 8, borderRadius: 4 },
  kpiRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: space.xs },
  warnBox: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    backgroundColor: color.badSoft,
    borderRadius: radius.sm,
    padding: space.sm,
    marginTop: space.xs,
  },
  breakRow: { flexDirection: "row", justifyContent: "space-between", paddingVertical: 3 },
  plGrid: { flexDirection: "row", gap: space.sm, marginTop: space.sm },
  plCell: {
    flex: 1,
    backgroundColor: color.tint,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: color.line,
    paddingVertical: space.sm,
    alignItems: "center",
    gap: 2,
  },
  campHead: { flexDirection: "row", alignItems: "center", paddingBottom: 4, marginTop: space.xs },
  campCol: { width: 84, textAlign: "right" },
  campColS: { width: 52, textAlign: "right" },
  campRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: 7,
    paddingHorizontal: 6,
    marginHorizontal: -6,
    borderRadius: radius.xs,
  },
  histRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingVertical: space.sm, gap: space.sm },
  histBorder: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: color.line },
  variantRow: { flexDirection: "row", alignItems: "center", gap: space.md, paddingVertical: space.sm },
  variantThumb: { width: 40, height: 40, borderRadius: radius.xs, backgroundColor: color.tintStrong },
  aliasBackdrop: { flex: 1, backgroundColor: "rgba(0,0,0,0.6)", justifyContent: "center", padding: space.xl },
  aliasBtns: { flexDirection: "row", justifyContent: "flex-end", gap: space.sm, marginTop: space.lg },
});

/**
 * Başlığın altında gösterilecek KOD — yalnız insanın okuyabileceği bir koddu.
 *
 * Ürünlerin çoğunda (425'te 405) SKU ve barkod Shopify'ın iç kimliği: "shopify-variant-48432681877759".
 * Bu satır bir tur o kimliği doğrudan gösteriyordu; kullanıcıya bir şey söylemiyor, yalnız yer
 * kaplıyordu. Gerçek kod (ör. "M1D26F3MKMZ") varsa gösterilir: önce SKU, sonra barkod.
 */
const OTOMATIK_KOD = /^shopify-variant-\d+$/i;
function okunurKod(p: { sku?: string | null; barcode?: string | null }): string | null {
  for (const aday of [p.sku, p.barcode]) {
    const k = (aday ?? "").trim();
    if (k && !OTOMATIK_KOD.test(k)) return k;
  }
  return null;
}
