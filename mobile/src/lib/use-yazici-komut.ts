import { skipToken, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Alert } from "react-native";

import { baskiHedefi } from "@core/printer-command";
import {
  bekleyenKomutuGeriCek, getCommandStatus, sendPrintCommand, yeniKomutId,
  type PrintAction, type PrinterSnapshot,
} from "@/lib/db/printers";
import { bitti, durumOku, kilitli, type Takip } from "./yazici-komut-takibi";
import { komutHedefiGuncel } from "./yazici-tazelik";
import { color } from "@/theme/tokens";

export const KOMUT_ADI: Record<PrintAction, string> = {
  start: "Başlat",
  pause: "Duraklat",
  resume: "Devam",
  cancel: "İptal",
  exclude: "Parça iptali",
};

const TAKIP = ["yazici-komut-takibi"] as const;
type Yazici = Pick<PrinterSnapshot, "printerConfigId" | "name"> & Partial<Pick<PrinterSnapshot, "currentFilename" | "detay">>;

function bant(k: Takip) {
  const ad = k.ad;
  switch (k.durum) {
    case "done":
      return { renk: color.good, metin: `✓ ${ad} ${k.eylem === "exclude" ? "yazıcı tarafından onaylandı" : "uygulandı"}` };
    case "error": {
      const mesaj = k.hata && !/HTTP|fetch|Error|ECONN|ETIMEDOUT|undefined|null|Failed|JSON|socket/i.test(k.hata)
        ? k.hata : "Sonuç doğrulanamadı. Yazıcıyı kontrol et.";
      const uyari = /doğrulanamadı|belirsiz|kontrol et/i.test(mesaj);
      return { renk: uyari ? color.warn : color.bad, metin: `${uyari ? "⚠" : "✕"} ${ad} · ${mesaj}` };
    }
    case "kayip":
      return { renk: color.warn, metin: `⚠ ${ad} kaydı bulunamadı. Tekrar denemeden önce yazıcıyı kontrol et.` };
    case "belirsiz":
      return { renk: color.warn, metin: `⚠ ${ad} için yanıt alınamadı. Durum kontrol ediliyor…` };
    case "yaziliyor":
      return { renk: color.accentBright, metin: `⏳ ${ad} gönderiliyor…` };
    case "pending":
      return { renk: color.accentBright, metin: `⏳ ${ad} masaüstünü bekliyor…` };
    case "running":
      return { renk: color.accentBright, metin: `⏳ ${ad} için yazıcı onayı bekleniyor…` };
  }
}

// Ekran sayısından bağımsız, her kimlik için tek takip. Önbellek temizlendiyse işi bırak.
function takipEt(qc: QueryClient, k: Takip) {
  const mevcut = () => qc.getQueryData<Takip[]>(TAKIP)?.some(x => x.id === k.id);
  if (!mevcut()) return;
  qc.setQueryData<Takip[]>(TAKIP, liste => liste?.map(x => x.id === k.id ? k : x));
  if (bitti(k)) {
    setTimeout(() => {
      qc.setQueryData<Takip[]>(TAKIP, liste => liste?.filter(x => x.id !== k.id));
    }, k.durum === "done" ? 6000 : 12_000);
    return;
  }
  setTimeout(async () => {
    if (mevcut()) takipEt(qc, await durumOku(k, getCommandStatus, bekleyenKomutuGeriCek));
  }, 3000);
}

/** Yazıcı listesi, ayrıntı ve özel baskılar aynı cihaz kilidini ve sonuçları paylaşır. */
export function useYaziciKomutu(yaziciId?: string) {
  const qc = useQueryClient();
  const { data: liste = [] } = useQuery<Takip[]>({ queryKey: TAKIP, queryFn: skipToken, initialData: [] });
  const gonder = (yazici: Yazici, eylem: PrintAction, param?: string, modelFileId?: string) => {
    const kontrol = eylem === "pause" || eylem === "resume" || eylem === "cancel";
    const id = yazici.printerConfigId;
    const yolla = async () => {
      // React yeniden çizmeden gelen ikinci dokunuş ve diğer ekrandaki onay da bu kilidi görür.
      const anlik = qc.getQueryData<Takip[]>(TAKIP) ?? [];
      if (kilitli(anlik, id, kontrol)) return;
      const son = qc.getQueryData<PrinterSnapshot[]>(["printer-snapshots"])?.find(s => s.printerConfigId === id);
      if (!komutHedefiGuncel(yazici, son, eylem, Date.now())) {
        void qc.invalidateQueries({ queryKey: ["printer-snapshots"] });
        Alert.alert("Komut gönderilmedi", "Yazıcı bilgisi güncel değil veya baskı değişti. Güncel durumu kontrol et.");
        return;
      }
      const k: Takip = {
        id: yeniKomutId(), yazici: id, ad: `${yazici.name} · ${KOMUT_ADI[eylem]}`,
        eylem, baslangic: Date.now(), durum: "yaziliyor",
      };
      qc.setQueryData(TAKIP, [...anlik.filter(x => x.yazici !== id || !bitti(x)), k]);
      const hedef = kontrol ? baskiHedefi(yazici.detay?.controlJobKey, yazici.currentFilename) : param;
      try {
        await sendPrintCommand(k.id, id, eylem, modelFileId, hedef);
        takipEt(qc, { ...k, durum: "pending" });
      } catch {
        // INSERT başarılı olup yalnız yanıt kaybolmuş olabilir. Asla yeniden INSERT yapma.
        takipEt(qc, { ...k, durum: "belirsiz" });
      }
    };
    if (eylem === "cancel") {
      Alert.alert("Baskıyı iptal et", `${yazici.name} üzerindeki baskı iptal edilsin mi? Bu işlem geri alınamaz.`, [
        { text: "Vazgeç", style: "cancel" },
        { text: "İptal et", style: "destructive", onPress: yolla },
      ]);
    } else {
      void yolla();
    }
  };

  const bantlar = liste.filter(k => !yaziciId || k.yazici === yaziciId).map(k => ({ id: k.id, eylem: k.eylem, ...bant(k) }));
  return {
    gonder, bantlar,
    mesgul: (id: string) => kilitli(liste, id, false),
    kontrolMesgul: (id: string) => kilitli(liste, id, true),
  };
}
