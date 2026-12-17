import { FlashList } from "@shopify/flash-list";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Image } from "expo-image";
import { Stack } from "expo-router";
import { useEffect, useMemo, useState } from "react";
import { Alert, KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, View } from "react-native";
import {
  baskiSuresi, gorunenIsler, hazirlikFiltreler, hazirlikPlani, hazirlikSiralar, hazirlikTasi,
  ONERI_ACIKLAMA, tahminiBaskiSaati, uretimGunu, type HazirlikFiltre, type HazirlikSira,
} from "@core/hazirlik-plan";
import {
  Button, Chip, EmptyState, ErrorState, Glass, Input, Pill, PressableScale,
  Progress, Screen, SearchInput, ShimmerList, SubHeader, Tint, Txt,
} from "@/components/kit";
import { getDashboardData } from "@/lib/db/dashboard";
import {
  stantAdetKaydet, stantKalemleri, stantListeleri, stantOlustur, stantSiraKaydet, stantUrunEkle, type StantKalemi,
} from "@/lib/db/ozel-hazirlik";
import { formatCurrency, formatNumber } from "@/lib/format";
import { thumbUrl } from "@/lib/image";
import { stantTercihleriOku, stantTercihleriYaz } from "@/lib/stant-tercihleri";
import { color, radius, space } from "@/theme/tokens";

type Pencere = "liste" | "urun" | "sira" | "adet";
type Islem =
  | { tur: "yeni"; ad: string }
  | { tur: "ekle"; id: string; adet: number }
  | { tur: "adet"; once: StantKalemi; gereken: number; hazir: number }
  | { tur: "sira"; eski: string[]; yeni: string[] };
const listelerKey = ["stant-listeleri"];
const filtreler = Object.keys(hazirlikFiltreler) as HazirlikFiltre[];
const siralar = Object.keys(hazirlikSiralar) as HazirlikSira[];
const dogruAdet = (s: string) => /^\d+$/.test(s.trim()) && Number(s) <= 100_000;
const Bosluk = () => <View style={{ height: space.sm }} />;

export default function OzelHazirlikScreen() {
  const qc = useQueryClient();
  const [tercihler] = useState(stantTercihleriOku);
  const [secili, sec] = useState(tercihler.secili);
  const [pencere, ac] = useState<Pencere | null>(null);
  const [sira, sirala] = useState<HazirlikSira>(tercihler.sira);
  const [filtre, filtrele] = useState<HazirlikFiltre>("hepsi");
  const [ara, arama] = useState("");
  const [yazici, makine] = useState(tercihler.yazici);
  const [gunluk, kapasite] = useState(tercihler.gunluk);
  const [ad, adGir] = useState("");
  const [urunAra, urunArama] = useState("");
  const [kalem, duzenle] = useState<StantKalemi | null>(null);
  const [gereken, hedefGir] = useState("1");
  const [hazir, hazirGir] = useState("0");
  const [konum, konumGir] = useState("");
  const listeler = useQuery({
    queryKey: listelerKey, queryFn: stantListeleri, refetchOnMount: "always",
    refetchOnWindowFocus: pencere === null ? "always" : false,
  });
  const liste = listeler.data?.find(l => l.id === secili) ?? listeler.data?.[0];
  const id = liste?.id ?? "";
  useEffect(() => {
    if (id) stantTercihleriYaz({ secili: id, sira, yazici, gunluk });
  }, [id, sira, yazici, gunluk]);
  const detay = useQuery({
    queryKey: ["stant-kalemler", id], queryFn: () => stantKalemleri(id),
    enabled: !!id, refetchOnMount: "always", refetchOnWindowFocus: pencere === null ? "always" : false,
  });
  const katalog = useQuery({
    queryKey: ["dashboard-data"], queryFn: getDashboardData, enabled: pencere === "urun",
  });
  const plan = useMemo(() => hazirlikPlani(detay.data ?? [], sira), [detay.data, sira]);
  const sure = useMemo(() => tahminiBaskiSaati(plan.satirlar, yazici), [plan, yazici]);
  const gorunen = useMemo(() => gorunenIsler(plan.satirlar, filtre, ara), [plan, filtre, ara]);
  const adaylar = useMemo(() => {
    if (pencere !== "urun") return [];
    const ekli = new Set(detay.data?.map(k => k.productId));
    const q = urunAra.trim().toLocaleLowerCase("tr-TR");
    return katalog.data?.filter(p => !ekli.has(p.id) &&
      [p.name, p.variantLabel].join(" ").toLocaleLowerCase("tr-TR").includes(q)) ?? [];
  }, [detay.data, katalog.data, pencere, urunAra]);

  function listeSec(yeni: string) {
    sec(yeni); ac(null); arama(""); filtrele("hepsi"); adGir(""); sirala("elle");
  }
  const yenile = async () => {
    await Promise.all([listeler.refetch(), id ? detay.refetch() : undefined]);
  };
  const kayit = useMutation({
    mutationFn: async ({ listeId, islem }: { listeId: string; islem: Islem }) => {
      switch (islem.tur) {
        case "yeni": return stantOlustur(islem.ad);
        case "ekle": await stantUrunEkle(listeId, islem.id, islem.adet); break;
        case "adet": await stantAdetKaydet(listeId, islem.once, islem.gereken, islem.hazir); break;
        case "sira": await stantSiraKaydet(listeId, islem.eski, islem.yeni); break;
      }
    },
    retry: false,
    onSuccess: (yeni, { islem }) => {
      ac(null);
      if (yeni) listeSec(yeni);
      if (islem.tur === "ekle") { arama(""); filtrele("hepsi"); }
    },
    onError: (e: Error) => {
      ac(null);
      Alert.alert("Kaydedilemedi", e.message);
    },
    onSettled: async (_v, hata, { listeId, islem }) => {
      await Promise.all([
        hata || islem.tur === "yeni" ? qc.invalidateQueries({ queryKey: listelerKey }) : undefined,
        listeId ? qc.invalidateQueries({ queryKey: ["stant-kalemler", listeId] }) : undefined,
      ]);
    },
  });
  const kilit = kayit.isPending;
  const kaydet = (islem: Islem) => { if (!kilit) kayit.mutate({ listeId: id, islem }); };
  const acKalem = (k: StantKalemi) => {
    duzenle(k); hedefGir(String(k.gerekenAdet)); hazirGir(String(k.hazirAdet)); konumGir(""); ac("adet");
  };
  const grup = gorunen.filter(s => s.durum !== "hazir" && s.durum === (kalem?.gerekenAdet ? "eksik" : "hedefsiz"))
    .map(s => s.kalem.id);
  const yer = kalem ? grup.indexOf(kalem.id) : -1;
  function tasi(hedef: number) {
    if (!kalem || !grup[hedef]) return;
    const eski = detay.data?.map(k => k.id) ?? [];
    const yeni = hazirlikTasi(eski, grup, kalem.id, grup[hedef]);
    if (yeni) kaydet({ tur: "sira", eski, yeni });
  }
  const adetDegisti = !!kalem && (gereken !== String(kalem.gerekenAdet) || hazir !== String(kalem.hazirAdet));
  const sorun = listeler.error ?? detay.error;
  return (
    <Screen scroll={false} padded={false} header={<SubHeader title="Özel hazırlık" subtitle={liste?.ad ?? "Stant listeleri"}
      right={<Button size="sm" variant="secondary" label="Listeler" disabled={kilit} onPress={() => ac("liste")} />} />}>
      <Stack.Screen options={{ headerShown: false }} />
      {sorun ? <View style={s.pad}><ErrorState error={sorun} onRetry={() => void yenile()} retrying={detay.isFetching || listeler.isFetching} /></View> :
       listeler.isLoading || detay.isLoading ? <View style={s.pad}><ShimmerList count={4} height={110} /></View> :
       !liste ? <EmptyState title="Hazırlık listesi yok" hint="Stant için bir liste oluştur." actionLabel="Yeni liste" onAction={() => ac("liste")} /> :
       <FlashList
         key={id}
         data={gorunen}
         keyExtractor={item => item.kalem.id}
         maintainVisibleContentPosition={{ disabled: true }}
         onRefresh={() => void yenile()} refreshing={!kilit && (detay.isRefetching || listeler.isRefetching)}
         keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
         contentContainerStyle={s.list} ItemSeparatorComponent={Bosluk}
         ListHeaderComponent={<View style={s.controls}>
           <Glass style={{ gap: space.sm }}>
             <View style={s.row}>
               <View style={s.flex}>
                 <Txt v="small" tone="dim">Stant için hazır</Txt>
                 <Txt v="heading" num>{formatNumber(plan.hazir)} / {formatNumber(plan.hedef)}</Txt>
               </View>
               <Pill color={plan.eksik ? color.warn : color.good}>{plan.hedef ? plan.eksik ? formatNumber(plan.eksik) + " eksik" : "Tamam" : "Hedef yok"}</Pill>
             </View>
             <Progress value={plan.oran} height={6} />
             <Txt v="small" tone="dim" num>
               {plan.sayilar.suresiz ? "Bilinen süre" : "Kalan baskı"} · {plan.sayilar.suresiz && !plan.saat ? "—" : baskiSuresi(plan.saat)} · {formatNumber(plan.gram / 1000, 2)} kg
             </Txt>
             {(plan.sayilar.suresiz > 0 || plan.gramsiz > 0) && <Txt v="small" tone="warn">
               {[plan.sayilar.suresiz && plan.sayilar.suresiz + " üründe süre eksik", plan.gramsiz && plan.gramsiz + " üründe gram eksik"].filter(Boolean).join(" · ")}
             </Txt>}
             <PressableScale accessibilityRole="button" onPress={() => ac("sira")} style={s.capacity}>
               <Txt v="smallStrong" tone="accent">{yazici} yazıcı × {gunluk} sa/gün</Txt>
               <Txt v="smallStrong" num>{sure ? (plan.sayilar.suresiz ? "≥ " : "") + uretimGunu(sure, gunluk) + " gün" : "—"}  ›</Txt>
             </PressableScale>
           </Glass>
           <View style={s.row}>
             <SearchInput value={ara} onChangeText={arama} style={s.flex} placeholder="Listede ara" />
             <Button size="sm" label="+ Ürün ekle" disabled={kilit} onPress={() => { urunArama(""); hedefGir("1"); ac("urun"); }} />
           </View>
           <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.row} keyboardShouldPersistTaps="handled">
             {filtreler.map(f => (f === "hedefsiz" || f === "suresiz") && !plan.sayilar[f] && f !== filtre ? null :
               <Chip key={f} label={hazirlikFiltreler[f]} selected={filtre === f} count={plan.sayilar[f]} onPress={() => filtrele(f)} />)}
           </ScrollView>
           <View style={s.row}>
             <Txt v="small" tone="faint" style={s.flex}>{kilit ? "Kaydediliyor…" : gorunen.length + " ürün"}</Txt>
             <Button size="sm" variant="secondary" label={hazirlikSiralar[sira]} icon="arrow.up.arrow.down" onPress={() => ac("sira")} />
           </View>
         </View>}
         ListEmptyComponent={<EmptyState title={plan.sayilar.hepsi ? "Eşleşen ürün yok" : "Liste boş"} hint={plan.sayilar.hepsi ? "Aramayı veya filtreyi değiştir." : "Ürün eklemek için + düğmesine dokun."} />}
         renderItem={({ item }) => {
           const k = item.kalem;
           const foto = thumbUrl(k.imageUrl, 128) ?? k.imageUrl;
           const tamam = item.durum === "hazir";
           return <Tint strong style={{ gap: space.sm }}>
             <PressableScale style={s.row} disabled={kilit} onPress={() => acKalem(k)} accessibilityRole="button" accessibilityLabel={k.ad + " adet ve sıra"}>
               {foto ? <Image source={{ uri: foto }} style={s.thumb} recyclingKey={k.id} contentFit="cover" alt={k.ad} /> : <View style={s.thumb} />}
               <View style={s.flex}>
                 <Txt v="bodyStrong" numberOfLines={2}>{k.ad || "Özel ürün"}</Txt>
                 <Txt v="small" tone="dim" numberOfLines={1} num>{formatCurrency(k.fiyat)} · {baskiSuresi(k.saat || null)} / adet</Txt>
               </View>
               <Txt tone="dim">›</Txt>
             </PressableScale>
             <Progress value={item.oran} color={tamam ? color.good : undefined} height={4} />
             <View style={s.row}>
               <PressableScale style={s.flex} disabled={kilit} onPress={() => acKalem(k)}>
                 <Txt v="smallStrong" num>{k.hazirAdet} / {k.gerekenAdet} hazır</Txt>
                 <Txt v="small" tone={tamam ? "good" : item.kalanSaat == null ? "warn" : "accent"} num>
                   {tamam ? "Tamamlandı" : !k.gerekenAdet ? "Hedef gir" : item.eksik + " eksik · " + baskiSuresi(item.kalanSaat)}
                 </Txt>
               </PressableScale>
               {item.eksik > 0 && <Button size="sm" variant="secondary" label="+1 hazır" disabled={kilit}
                 onPress={() => kaydet({ tur: "adet", once: k, gereken: k.gerekenAdet, hazir: k.hazirAdet + 1 })} />}
             </View>
           </Tint>;
         }}
       />}
      <Modal transparent animationType="fade" visible={!!pencere} onRequestClose={() => !kilit && ac(null)}>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : "height"} style={s.backdrop}>
          <View style={s.modal}>
            <View style={s.row}>
              <Txt v="heading" style={s.flex} numberOfLines={2}>{pencere === "liste" ? "Hazırlık listeleri" : pencere === "sira" ? "Üretim planı" : pencere === "urun" ? "Ürün ekle" : kalem?.ad || "Özel ürün"}</Txt>
              <Button size="sm" variant="secondary" label="Kapat" disabled={kilit} onPress={() => ac(null)} />
            </View>
            <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: space.md }}>
              {pencere === "liste" && <>
                {listeler.data?.map(l => <Chip key={l.id} label={l.ad} selected={l.id === id} onPress={() => !kilit && listeSec(l.id)} />)}
                <Input value={ad} onChangeText={adGir} placeholder="Yeni liste adı" maxLength={120} />
                <Button label="Liste oluştur" disabled={kilit || !ad.trim()} onPress={() => kaydet({ tur: "yeni", ad })} />
              </>}
              {pencere === "sira" && <>
                <Txt v="small" tone="dim">Sıralama</Txt>
                <View style={s.wrap}>{siralar.map(k => <Chip key={k} label={hazirlikSiralar[k]} selected={k === sira} onPress={() => sirala(k)} />)}</View>
                <Txt v="small" tone="dim">{sira === "oneri" ? ONERI_ACIKLAMA : "“Kendi sıram” seçiliyken ürüne dokunarak yerini değiştirebilirsin. Tamamlananlar en alta gider."}</Txt>
                <Adim ad="Yazıcı sayısı" n={yazici} max={32} degistir={makine} />
                <Adim ad="Saat / gün" n={gunluk} max={24} degistir={kapasite} />
                {!!sure && <Txt v="bodyStrong" tone="accent" num>{plan.sayilar.suresiz ? "En az " : ""}{baskiSuresi(sure)} · {uretimGunu(sure, gunluk)} üretim günü</Txt>}
                <Txt v="small" tone="dim">Her adet ilk boşalan yazıcıya verilir. Tahmin, eşdeğer ve boş yazıcılarla yalnızca süresi bilinen işleri kapsar.</Txt>
                <Button label="Listeye dön" onPress={() => ac(null)} />
              </>}
              {pencere === "urun" && <>
                <SearchInput value={urunAra} onChangeText={urunArama} placeholder="Katalogda ara" />
                <Input value={gereken} onChangeText={hedefGir} keyboardType="number-pad" suffix="gereken adet" />
                {katalog.isLoading ? <ShimmerList count={3} height={44} /> : katalog.error ? <ErrorState error={katalog.error} onRetry={() => void katalog.refetch()} /> :
                 adaylar.length === 0 ? <Txt tone="dim">Eklenecek ürün bulunamadı.</Txt> :
                 adaylar.slice(0, 40).map(p => <PressableScale key={p.id} style={s.row} disabled={kilit || !dogruAdet(gereken)}
                   onPress={() => kaydet({ tur: "ekle", id: p.id, adet: Number(gereken) })}>
                   <Txt v="bodyStrong" style={s.flex}>{[p.name, p.variantLabel].filter(Boolean).join(" · ")}</Txt><Txt tone="accent">+ Ekle</Txt>
                 </PressableScale>)}
                {adaylar.length > 40 && <Txt v="small" tone="dim">İlk 40 sonuç gösteriliyor. Aramayı daraltabilirsin.</Txt>}
              </>}
              {pencere === "adet" && kalem && <>
                <Txt v="small" tone="dim">{kalem.stok != null ? "Online stok " + kalem.stok + " · " : ""}Bu adetler yalnızca stant içindir.</Txt>
                <Input value={gereken} onChangeText={hedefGir} keyboardType="number-pad" suffix="gereken" accessibilityLabel="Gereken adet" />
                <Input value={hazir} onChangeText={hazirGir} keyboardType="number-pad" suffix="hazır" accessibilityLabel="Hazır adet" />
                {dogruAdet(gereken) && Number(gereken) > Number(hazir) &&
                  <Button size="sm" variant="secondary" label="Tümünü hazır işaretle" onPress={() => hazirGir(gereken)} />}
                {yer >= 0 && grup.length > 1 && sira === "elle" && !adetDegisti && <>
                  <Txt v="small" tone="dim">Görünen gruptaki sıra · {yer + 1} / {grup.length}</Txt>
                  <View style={s.wrap}>
                    <Button size="sm" variant="secondary" disabled={kilit || yer === 0} label="En üste" onPress={() => tasi(0)} />
                    <Button size="sm" variant="secondary" disabled={kilit || yer === 0} label="Yukarı" onPress={() => tasi(yer - 1)} />
                    <Button size="sm" variant="secondary" disabled={kilit || yer === grup.length - 1} label="Aşağı" onPress={() => tasi(yer + 1)} />
                  </View>
                  {grup.length > 4 && <View style={s.row}>
                    <View style={s.flex}><Input value={konum} onChangeText={konumGir} keyboardType="number-pad"
                      placeholder={"Yeni sıra (1–" + grup.length + ")"} accessibilityLabel="Yeni sıra" /></View>
                    <Button size="sm" variant="secondary" label="Taşı" disabled={kilit || !dogruAdet(konum) ||
                      Number(konum) < 1 || Number(konum) > grup.length || Number(konum) === yer + 1}
                      onPress={() => tasi(Number(konum) - 1)} />
                  </View>}
                </>}
                <Button label="Adetleri kaydet" disabled={!adetDegisti || kilit || !dogruAdet(gereken) || !dogruAdet(hazir)}
                  onPress={() => kaydet({ tur: "adet", once: kalem, gereken: Number(gereken), hazir: Number(hazir) })} />
              </>}
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>
    </Screen>
  );
}

function Adim({ ad, n, max, degistir }: { ad: string; n: number; max: number; degistir: (n: number) => void }) {
  return <View style={s.row}>
    <Txt style={s.flex}>{ad}</Txt>
    <PressableScale style={s.step} accessibilityRole="button" accessibilityLabel={ad + " azalt"} disabled={n <= 1} onPress={() => degistir(n - 1)}><Txt v="heading">−</Txt></PressableScale>
    <Txt v="heading" num>{n}</Txt>
    <PressableScale style={s.step} accessibilityRole="button" accessibilityLabel={ad + " artır"} disabled={n >= max} onPress={() => degistir(n + 1)}><Txt v="heading">+</Txt></PressableScale>
  </View>;
}

const s = StyleSheet.create({
  pad: { paddingHorizontal: space.lg },
  list: { paddingHorizontal: space.lg, paddingBottom: space.xxl },
  controls: { gap: space.md, paddingBottom: space.md },
  row: { flexDirection: "row", alignItems: "center", gap: space.sm },
  wrap: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm },
  flex: { flex: 1, minWidth: 0 },
  step: { width: 40, height: 40, alignItems: "center", justifyContent: "center", borderRadius: 20, backgroundColor: color.tintStrong },
  capacity: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm, backgroundColor: color.tint, padding: space.sm, borderRadius: radius.sm },
  thumb: { width: 52, height: 52, borderRadius: radius.sm, backgroundColor: color.tintStrong },
  backdrop: { flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(0,0,0,0.6)" },
  modal: { maxHeight: "88%", padding: space.lg, paddingBottom: 36, gap: space.md, borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, backgroundColor: color.card },
});
