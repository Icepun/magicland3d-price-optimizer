import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as Haptics from "expo-haptics";
import { router, useLocalSearchParams } from "expo-router";
import { useState } from "react";
import { Alert, StyleSheet, View } from "react-native";

import { DeleteButton, Field, PrimaryButton, Segmented, TextField } from "@/components/form";
import { ErrorState, Screen, SubHeader, Tint } from "@/components/kit";
import { FormShimmer } from "@/components/kit/FormShimmer";
import {
  createCommissionRule,
  deleteCommissionRule,
  getAllCommissionRules,
  updateCommissionRule,
  type CommissionRuleFull,
} from "@/lib/db/rule-crud";
import { komisyonFormOrani, komisyonYuzdeMetni } from "@core/komisyon-kurali-donem";
import { parseTrNumber } from "@/lib/number";
import { space } from "@/theme/tokens";

export default function CommissionEditScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const isNew = id === "new";
  const rulesQuery = useQuery({
    queryKey: ["commission-rules-all"],
    queryFn: getAllCommissionRules,
    enabled: !isNew,
    refetchOnMount: "always",
  });
  const [dataUpdatedAtOnMount] = useState(rulesQuery.dataUpdatedAt);
  const hasFreshData = rulesQuery.dataUpdatedAt > dataUpdatedAtOnMount;
  const existing = isNew ? null : rulesQuery.data?.find((rule) => rule.id === id);

  if (!isNew && (!hasFreshData || !existing)) {
    return (
      <Screen header={<SubHeader title="Komisyon kuralı" />}>
        {rulesQuery.isPending || rulesQuery.isFetching || !rulesQuery.isFetchedAfterMount ? (
          <FormShimmer rows={5} />
        ) : (
          <ErrorState
            title="Kural yüklenemedi"
            error={rulesQuery.error ?? new Error("Komisyon kuralı bulunamadı.")}
            onRetry={() => void rulesQuery.refetch()}
            retrying={rulesQuery.isFetching}
          />
        )}
      </Screen>
    );
  }

  return <CommissionEditForm key={existing?.id ?? "new"} id={id} existing={existing ?? null} />;
}

function CommissionEditForm({ id, existing }: { id: string; existing: CommissionRuleFull | null }) {
  const isNew = existing === null;
  const qc = useQueryClient();

  const [name, setName] = useState(existing?.name ?? "");
  const [category, setCategory] = useState(existing?.categoryName ?? "");
  // %7 → "7" (eskiden "7.000000000000001" görünüyordu).
  const [rate, setRate] = useState(existing ? komisyonYuzdeMetni(existing.commissionRate) : "");
  const [fixed, setFixed] = useState(existing?.fixedCommission ? String(existing.fixedCommission) : "");
  const [minP, setMinP] = useState(existing ? String(existing.minPrice) : "0");
  const [maxP, setMaxP] = useState(existing ? String(existing.maxPrice) : "999999");
  const [priority, setPriority] = useState(String(existing?.priority ?? 10));
  // Kural yalnız bu pazaryerinin ilanına uyar (masaüstüyle aynı alan).
  const [platform, setPlatform] = useState<"trendyol" | "hepsiburada">(
    existing?.platform === "hepsiburada" ? "hepsiburada" : "trendyol"
  );

  function invalidate() {
    qc.invalidateQueries({ queryKey: ["commission-rules-all"] });
    qc.invalidateQueries({ queryKey: ["rules"] });
  }

  const save = useMutation({
    mutationFn: async () => {
      const parsedRate = parseTrNumber(rate);
      const parsedFixed = fixed.trim() ? parseTrNumber(fixed) : 0;
      const parsedMinPrice = parseTrNumber(minP);
      const parsedMaxPrice = parseTrNumber(maxP);

      if (parsedRate === null || parsedFixed === null || parsedMinPrice === null || parsedMaxPrice === null) {
        throw new Error("Lütfen tüm sayısal alanlara geçerli bir değer girin.");
      }
      if (parsedRate < 0 || parsedRate > 100) {
        throw new Error("Komisyon oranı 0 ile 100 arasında olmalı.");
      }
      if (parsedFixed < 0) {
        throw new Error("Sabit komisyon negatif olamaz.");
      }
      if (parsedMinPrice < 0 || parsedMaxPrice < parsedMinPrice) {
        throw new Error("Fiyat aralığı geçersiz.");
      }
      const parsedPriority = priority.trim() ? parseTrNumber(priority) : 10;
      if (parsedPriority === null || !Number.isInteger(parsedPriority)) {
        throw new Error("Öncelik tam sayı olmalı.");
      }

      const draft = {
        name: name.trim() || "Komisyon",
        categoryName: category.trim() || null,
        commissionRate: komisyonFormOrani(parsedRate, existing?.commissionRate),
        fixedCommission: parsedFixed,
        minPrice: parsedMinPrice,
        maxPrice: parsedMaxPrice,
        priority: parsedPriority,
        platform,
      };
      if (isNew) await createCommissionRule(draft);
      else await updateCommissionRule(id, draft);
    },
    onSuccess: () => {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      invalidate();
      router.back();
    },
    onError: (error) => Alert.alert("Kaydedilemedi", error.message),
  });

  const remove = useMutation({
    mutationFn: (tamamen: boolean) => deleteCommissionRule(id, tamamen),
    onSuccess: () => {
      invalidate();
      router.back();
    },
    onError: () => Alert.alert("Silinemedi", "Bağlantını kontrol edip tekrar dene."),
  });

  return (
    <Screen header={<SubHeader title={isNew ? "Yeni komisyon kuralı" : "Komisyon kuralı"} subtitle={existing?.name} />}>
      <Tint strong style={styles.card}>
        <Field label="Kural adı">
          <TextField value={name} onChange={setName} placeholder="Trendyol Oyuncak" />
        </Field>
        <Field label="Pazaryeri">
          <Segmented
            items={[
              { key: "trendyol", label: "Trendyol" },
              { key: "hepsiburada", label: "Hepsiburada" },
            ]}
            selected={platform}
            onSelect={setPlatform}
          />
        </Field>
        <Field label="Kategori (isteğe bağlı)">
          <TextField value={category} onChange={setCategory} placeholder="Boş = tüm kategoriler" />
        </Field>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Field label="Oran (%)">
              <TextField value={rate} onChange={setRate} placeholder="21" numeric />
            </Field>
          </View>
          <View style={{ flex: 1 }}>
            <Field label="Sabit (₺)">
              <TextField value={fixed} onChange={setFixed} placeholder="0" numeric />
            </Field>
          </View>
        </View>
        <View style={styles.row}>
          <View style={{ flex: 1 }}>
            <Field label="Min fiyat (₺)">
              <TextField value={minP} onChange={setMinP} numeric />
            </Field>
          </View>
          <View style={{ flex: 1 }}>
            <Field label="Max fiyat (₺)">
              <TextField value={maxP} onChange={setMaxP} numeric />
            </Field>
          </View>
        </View>
        <Field label="Öncelik (aynı ürüne birden çok kural uyarsa yüksek olan geçerli)">
          <TextField value={priority} onChange={setPriority} placeholder="10" numeric />
        </Field>
      </Tint>

      <PrimaryButton label={isNew ? "Oluştur" : "Kaydet"} onPress={() => save.mutate()} loading={save.isPending} />
      {!isNew ? (
        <DeleteButton
          onPress={() =>
            Alert.alert("Kural kaldırılsın mı?", "Bu ayın başından itibaren uygulanmaz. Önceki aylar değişmez.", [
              { text: "Vazgeç", style: "cancel" },
              { text: "Bu aydan kaldır", onPress: () => remove.mutate(false) },
              { text: "Geçmişten de sil", style: "destructive", onPress: () => remove.mutate(true) },
            ])
          }
        />
      ) : null}
    </Screen>
  );
}

const styles = StyleSheet.create({
  card: { gap: space.md },
  row: { flexDirection: "row", gap: space.sm },
});
