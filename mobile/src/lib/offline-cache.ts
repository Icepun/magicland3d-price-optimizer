import { dehydrate, hashKey, hydrate, type DehydratedState, type QueryClient } from "@tanstack/react-query";
import { File, Paths } from "expo-file-system";
import { Platform } from "react-native";

import {
  ONBELLEK_BICIMI,
  jsonGuvenliMi,
  kaliciSorguMu,
  onbellekGecerliMi,
  tarihGecerliMi,
} from "@/lib/offline-cache-policy";

/**
 * ÇEVRİMDIŞI ÖNBELLEK — uygulama kapatılıp açılınca veriler HEMEN ekranda.
 *
 * SORUN: React Query önbelleği yalnız bellekte duruyordu. Uygulama arka planda öldürülünce
 * (iOS bunu sık yapar) her açılış SIFIRDAN veri çekiyordu: atölyede zayıf ağda 5-10 saniye
 * boş ekran, metroda/depoda hiç veri yok. Oysa "dün 12 sipariş vardı" bilgisi bayat da olsa
 * hiç yoktan iyidir.
 *
 * ÇÖZÜM: önbellek diske yazılıyor, açılışta geri yükleniyor. Ekranlar bayat veriyi anında
 * gösterip arkada tazeliyor (`FreshnessStamp` verinin ne kadar eski olduğunu YAZIYOR — sessizce
 * eski veri göstermek yalan olurdu).
 *
 * ⚠️ NEDEN `expo-file-system`: bu modül UYGULAMANIN İÇİNDE ZATEN VAR (expo-asset üzerinden
 * otomatik bağlanıyor). `async-storage` gibi yeni bir native paket eklemek çalışma parmak izini
 * değiştirir ve telefonun OTA kanalını keser — yeni TestFlight derlemesi yüklenene kadar hiçbir
 * güncelleme ulaşmaz. Bu yüzden hazır modülle çözüldü.
 */

/** Diske yazma sıklığı: her sorgu değişiminde yazmak ana iş parçacığını meşgul eder. */
const YAZMA_ARALIGI_MS = 4_000;

/**
 * Dosya nesnesi TEMBEL kurulur (modül yüklenirken DEĞİL).
 *
 * ⚠️ Modül düzeyinde `new File(...)` yazmak `eas update`'i düşürüyordu: yayın adımı web
 * çıktısını da üretiyor ve expo-router'ı Node içinde çalıştırıyor; orada `expo-file-system`'in
 * web karşılığı yapıcıda patlıyor ("validatePath is not a function"). iOS derlemesi sorunsuz
 * geçtiği için hata ancak yayın anında görülüyordu. Tembel kurulum + web kısa devresi ikisini
 * de kapatıyor: telefon dosyayı ilk kullanımda açar, web hiç açmaz.
 */
let dosya: File | null = null;
function onbellekDosyasi(): File | null {
  if (Platform.OS === "web") return null; // kalıcı önbellek yalnız cihazda
  if (!dosya) dosya = new File(Paths.cache, "mlhub-query-cache.json");
  return dosya;
}

interface KalicilikDosyasi {
  bicim: number;
  yazilma: number;
  durum: DehydratedState;
}

function nesne(v: unknown): v is Record<string, unknown> {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

/** Geçerli dosyada da eski, yarım veya başka bir sorguya ait bir kayıt olabilir. */
function geriAlinabilir(q: DehydratedState["queries"][number], simdi: number): boolean {
  if (!Array.isArray(q?.queryKey) || !kaliciSorguMu(q.queryKey) ||
      q.queryHash !== hashKey(q.queryKey) || !tarihGecerliMi(q.state?.dataUpdatedAt, simdi)) return false;
  const veri = q.state.data;
  switch (q.queryKey[0]) {
    case "orders":
      return nesne(veri) && Array.isArray(veri.errors) && veri.errors.every(e => typeof e === "string")
        && Array.isArray(veri.orders) && veri.orders.every(o => nesne(o) && Array.isArray(o.items));
    case "settings": return nesne(veri);
    case "monthly-finance": return nesne(veri) && Array.isArray(veri.periods);
    case "notifications": return nesne(veri) && Array.isArray(veri.alerts) && nesne(veri.counts);
    case "prep-done": return Array.isArray(veri) && veri.every(k => typeof k === "string");
    default: return Array.isArray(veri) && veri.every(nesne);
  }
}

/**
 * Önbelleği diskten yükle. Açılışta BİR KEZ, ilk ekran çizilmeden çağrılır.
 * Her hata sessizce yutulur: kalıcı önbellek bir kolaylık, açılışı engellemesi kabul edilemez.
 */
export function loadOfflineCache(qc: QueryClient): void {
  /**
   * ⚠️ HER ŞEY TEK `try` İÇİNDE — dosya nesnesinin KURULUMU dahil.
   *
   * Bu fonksiyon `useState` başlatıcısında, ilk render'dan önce çalışıyor; buradan fırlayan
   * herhangi bir hata uygulamayı açılışta kapatır. Bir tur `onbellekDosyasi()` çağrısı try'ın
   * DIŞINDAYDI: native tarafta beklenmedik bir durumda uygulama hiç açılmazdı. Kalıcı önbellek
   * bir kolaylıktır; açılışı riske atma hakkı yok.
   */
  let DOSYA: File | null = null;
  try {
    DOSYA = onbellekDosyasi();
    if (!DOSYA || !DOSYA.exists) return;
    const dosya = JSON.parse(DOSYA.textSync()) as KalicilikDosyasi;
    if (!onbellekGecerliMi(dosya, Date.now())) {
      DOSYA.delete(); // eski biçim ya da bayat → temizle, uygulama boş açılsın
      return;
    }
    const simdi = Date.now();
    const queries = dosya.durum.queries.filter(q => geriAlinabilir(q, simdi)).map(q => ({
      queryKey: q.queryKey,
      queryHash: q.queryHash,
      // Son başarılı veri ekranda kalsın. Açılışta canlı kaynaktan yeniden doğrulanana
      // kadar özellikle finans yazımına girdi olmasın. Eski istek veya hata canlandırılmaz.
      state: { ...q.state, status: "success" as const, fetchStatus: "idle" as const,
        error: null, fetchFailureCount: 0, fetchFailureReason: null, fetchMeta: null,
        isInvalidated: true },
    }));
    hydrate(qc, { queries, mutations: [] });
  } catch {
    // Bozuk/yarım yazılmış dosya ya da geri yükleme hatası → at, uygulama boş ama ÇALIŞIR açılsın.
    try {
      DOSYA?.delete();
    } catch {
      /* dosya silinemedi; bir sonraki yazma üzerine yazacak */
    }
  }
}

/** İyimser değişiklik sürerken yalnız bellekte tut, önceki dosyayı koru. */
function diskeYaz(qc: QueryClient): boolean {
  try {
    const DOSYA = onbellekDosyasi(); // kurulum da try içinde — bkz. loadOfflineCache notu
    if (!DOSYA) return true;
    if (qc.isMutating()) return false;
    const simdi = Date.now();
    const durum = dehydrate(qc, {
      shouldDehydrateMutation: () => false,
      shouldDehydrateQuery: (q) =>
        kaliciSorguMu(q.queryKey) &&
        q.state.data !== undefined && tarihGecerliMi(q.state.dataUpdatedAt, simdi) &&
        // İKİNCİ SAVUNMA: `Map`/`Set` sessizce `{}` yazılır ve ancak geri yüklenirken,
        // kullanıcının telefonunda, açılış çökmesi olarak patlar. Zehirli veri diske inmesin.
        jsonGuvenliMi(q.state.data),
    });
    if (!durum.queries.length) return true;
    for (const q of durum.queries) {
      // Başarısız bir tazelemenin hata nesnesi (ağ ayrıntıları dahil) dosyaya gitmesin.
      q.state = { ...q.state, error: null, fetchFailureReason: null, fetchMeta: null };
    }
    const govde: KalicilikDosyasi = { bicim: ONBELLEK_BICIMI, yazilma: simdi, durum };
    DOSYA.write(JSON.stringify(govde));
    return true;
  } catch {
    return false; // Disk doluysa bir sonraki değişiklikte yeniden dene.
  }
}

const bosalticilar = new WeakMap<QueryClient, () => void>();

/**
 * Önbellek değişimlerini izlemeye başla. Dönen fonksiyon aboneliği bitirir.
 * Yazma kısılır (throttle): sipariş listesi güncellenirken saniyede onlarca kez yazılmaz.
 */
export function startOfflineCachePersist(qc: QueryClient): () => void {
  let zamanlayici: ReturnType<typeof setTimeout> | null = null;
  let bekleyen = qc.getQueryCache().getAll().some(q => kaliciSorguMu(q.queryKey) && q.state.data !== undefined);
  const bosalt = () => {
    if (zamanlayici) clearTimeout(zamanlayici);
    zamanlayici = null;
    if (bekleyen && diskeYaz(qc)) bekleyen = false;
  };
  const planla = () => {
    if (bekleyen && !zamanlayici) zamanlayici = setTimeout(bosalt, YAZMA_ARALIGI_MS);
  };
  bosalticilar.set(qc, bosalt);
  // Anlık yazıcı ve kamera yoklamalarını, ayrıca aynı verinin tekrar bildirimini atla.
  const sonVeri = new Map<string, unknown>();
  const abone = qc.getQueryCache().subscribe((olay) => {
    const q = olay.query;
    if (!kaliciSorguMu(q.queryKey)) return;
    if (olay.type === "updated") {
      if (q.state.data === undefined || sonVeri.get(q.queryHash) === q.state.data) return;
      sonVeri.set(q.queryHash, q.state.data);
    } else if (olay.type === "removed") {
      sonVeri.delete(q.queryHash);
    } else {
      return;
    }
    bekleyen = true;
    planla();
  });
  const islemiBirak = qc.getMutationCache().subscribe(olay => {
    if (olay.type === "updated" && !qc.isMutating()) planla();
  });
  return () => {
    if (zamanlayici) clearTimeout(zamanlayici);
    bosalticilar.delete(qc);
    abone();
    islemiBirak();
  };
}

/** Uygulama arka plana giderken hemen yaz — iOS süreci öldürebilir, bekleyen yazma kaybolur. */
export function flushOfflineCache(qc: QueryClient): void {
  const bosalt = bosalticilar.get(qc);
  if (bosalt) bosalt();
  else diskeYaz(qc);
}
