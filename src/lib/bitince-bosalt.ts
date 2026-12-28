import { kucukKayit } from "@/lib/kucuk-kayit";
import { baskiGunlugu, yaziciSorunuBildir } from "@/lib/print-transfer";
import { pushToAllDevices } from "@/lib/push-notify";
import { processSingleton } from "@/core/printers/process-singleton";
import { bosaltmaBaslat, type BosaltmaYazicisi } from "@/lib/filament-bosaltma-isi";
import type { BitincePlani } from "@/core/printers/bosaltma-durumu";

/**
 * BASKI BİTİNCE BOŞALT (U1) — yalnız kullanıcının işaretlediği (rengi değişecek) kafalar.
 *
 * Her baskıda boşaltıp geri yüklemek kafa başına 13–19 cm filament harcıyor ve aynı ucu dişlilerden
 * tekrar tekrar geçiriyor (Berke, 28 Ara 2026: "her zaman değiştirmiyorum, ucu aşınıyor, şişebiliyor").
 *
 * Yazıcının kendi `END_UNLOAD_FILAMENT` özelliği BİLEREK kullanılmıyor: boşaltmayı iki adımda yapıyor
 * (`STAGE=prepare` → `doing`), ekranla çakışan yöntem bu (bkz. moonrakerFilamentBosalt), ve baskı
 * başladıktan sonra değiştirilemiyor. Burada işi uygulama başlatır; plan baskı sürerken değişebilir.
 *
 * Plan bu BİLGİSAYARDA durur: iki bilgisayar aynı yazıcıyı görüyorsa iş iki kez yapılmasın.
 */
interface Kayit extends BitincePlani {
  dosya: string;
  pid: number;
  yazildi: number;
  /** Bu baskı gerçekten basarken görüldü mü. Aynı dosya art arda basılırsa yoklama bir süre ÖNCEKİ
   *  baskının "bitti"sini gösterir; onu yeni baskının bitişi sanmamak için. */
  basladi: boolean;
}
/** Baskı bu süre içinde hiç görülmediyse plan boşa düşmüştür. */
const BASLAMA_MS = 10 * 60_000;

const bellek = () => processSingleton("bitince_bosalt", () => ({ v: null as Record<string, Kayit> | null }));
const dosyasi = kucukKayit<Kayit>("bitince-bosalt.json");
const planlar = (): Record<string, Kayit> => (bellek().v ??= dosyasi.oku());
function kaydet(v: Record<string, Kayit>): void {
  bellek().v = v;
  dosyasi.yaz(v);
}

export function bitincePlani(printerId: string): BitincePlani | undefined {
  const k = planlar()[printerId];
  return k && k.kafalar.length ? { kafalar: k.kafalar, tur: k.tur } : undefined;
}

/** Süren baskı için kaydeder; boş liste planı kaldırır. */
export function bitincePlaniYaz(printerId: string, dosya: string, plan: BitincePlani): void {
  const v = { ...planlar() };
  if (plan.kafalar.length) v[printerId] = { kafalar: [...new Set(plan.kafalar)].sort((a, b) => a - b), tur: plan.tur, dosya, pid: process.pid, yazildi: Date.now(), basladi: v[printerId]?.dosya === dosya && v[printerId].basladi };
  else delete v[printerId];
  kaydet(v);
}

/** Relay her turda çağırır. Baskı bittiyse boşaltmayı bir kez başlatır; iptal/hata/başka baskı planı siler. */
export function bitinceBosaltmayiIzle(yazici: BosaltmaYazicisi, st: { online: boolean; state: string; filename: string | null }): void {
  const k = planlar()[yazici.id];
  if (!k || !st.online) return;
  const ayni = st.filename === k.dosya;
  if (ayni && (st.state === "printing" || st.state === "paused")) {
    if (k.pid !== process.pid || !k.basladi) kaydet({ ...planlar(), [yazici.id]: { ...k, pid: process.pid, basladi: true } });
    return;
  }
  const sil = () => bitincePlaniYaz(yazici.id, k.dosya, { kafalar: [], tur: k.tur });
  if (!k.basladi) {
    if (Date.now() - k.yazildi > BASLAMA_MS) sil();
    return;
  }
  if (!ayni || st.state !== "complete") {
    // "standby" geçici olabilir (yazıcı yeniden bağlanırken dosya adı boş gelir) → yalnız açık durumlarda sil.
    if (st.filename || st.state === "cancelled" || st.state === "error") sil();
    return;
  }
  if (k.pid !== process.pid) {
    // Baskı uygulama kapalıyken bitti: ne kadar önce bittiği bilinmiyor, yazıcıyı habersiz çalıştırma.
    sil();
    baskiGunlugu({ olay: "bitince-bosalt-atlandi", yazici: yazici.name });
    void yaziciSorunuBildir("Filament boşaltılmadı", `${yazici.name} · Baskı uygulama kapalıyken bitti. Yazıcı kartından boşaltabilirsin.`);
    return;
  }
  const is = bosaltmaBaslat(yazici, k.kafalar, {
    tur: k.tur,
    bosalinca: () => {
      const hangi = k.kafalar.map((n) => n + 1).join(" ve ");
      void pushToAllDevices("Filament boşaldı", `${yazici.name} · ${hangi}. kafanın makarasını değiştirebilirsin.`, { tur: "baski-bitti" }).catch(() => {});
    },
  });
  if (is) sil(); // yazıcıda başka işlem sürüyorsa bir sonraki turda yeniden denenir
}
