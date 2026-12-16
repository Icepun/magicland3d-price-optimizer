/**
 * BAMBU PARÇA ATLAMA — iki koruma (saf mantık; ağ yok, MQTT yok).
 *
 * 1) ATLAMA YALNIZ YAZICI GERÇEKTEN BASARKEN GÖNDERİLİR; öncesinde istek SIRADA tutulur.
 *    Ölçüldü (6 Ara 2026): A2L'de duraklatılmışken, A1 Eski'de baskı başında (gcode_state RUNNING
 *    ama yazıcı hâlâ ısınma/tesviye/temizlik aşamasında, `stg_cur` ≠ 0) gönderilen `skip_objects`
 *    raporun `s_obj` alanına yazıldı, uygulama "iptal edildi" dedi, ama parça basıldı. Aynı hata
 *    H2C'de de bildirilmiş (BambuStudio#10413). Baskı SÜRERKEN gönderilen atlama ise çalışıyor.
 *    Bu yüzden komut ancak RUNNING + hazırlık aşaması yok (`stg_cur` 0) + ilk katman başlamış
 *    durum birkaç saniye sürünce gider: baskı başında, duraklatmadan sonra, filament değişiminde
 *    istek bekler.
 *    TEK ŞANS: listesinde zaten olan kimliği yazıcı yeniden UYGULAMIYOR. Ölçüldü (6 Ara 2026, A2L):
 *    `s_obj`'da olup basılan 1026, baskı sürerken Bambu Studio biçimiyle (yalnız o kimlik, QoS 1,
 *    yeni sıra no) yeniden gönderildi → yanıt `result: "success"`, ama 2 katman sonra hâlâ
 *    basılıyordu. Yani "atlanmadı" çıkan parça o baskıda bir daha iptal edilemez; ilk gönderim
 *    doğru anda olmalı.
 *    Gönderim Bambu Studio'nunkiyle aynı: yalnız YENİ kimlikler, her komut kendi sıra numarasıyla;
 *    yazıcının yanıtı (`result`) okunur, "success" değilse parça "atlanmadı" sayılır.
 *
 * 2) "ATLANDI" SÖZÜ KANITLANIR. `s_obj` yankısı başarı kanıtı değil. Yazıcının raporu
 *    `mc_print_line_number` (işlenen gcode satırı, 1 tabanlı, plaka gcode'unda) taşıyor; ~20-60 sn'de
 *    bir güncelleniyor. Dosyadaki parça blokları (`; start printing object, unique label id: N` …
 *    `; stop printing object`) bilindiğinde: atlanmış bir parçanın bloğunda, atlamadan en az iki
 *    katman SONRA iki ayrı satırda görülen yazıcı o parçayı basıyordur → "atlanmadı".
 *    Atlanan blok yazıcıda okunup geçiliyor (milisaniyeler) — 20-60 sn'lik örneklemede oraya
 *    iki kez denk gelmek pratikte imkânsız; basılan blok ise katman başına onlarca saniye sürüyor.
 */

// ── Gcode satır dizini ───────────────────────────────────────────────────────────────────────

export interface SatirDizini {
  /** `; CHANGE_LAYER` satırları (1 tabanlı, artan). */
  katmanlar: Int32Array;
  /** Parça kimliği (identify_id) → blok aralıkları [bas0, son0, bas1, son1, …] (artan, kapalı). */
  bloklar: Map<number, Int32Array>;
  satirSayisi: number;
}

const bayt = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const KATMAN = bayt("; CHANGE_LAYER");
const BLOK_BAS = bayt("; start printing object, unique label id: ");
const BLOK_SON = bayt("; stop printing object");

function onekMi(veri: Uint8Array, i: number, onek: Uint8Array): boolean {
  if (i + onek.length > veri.length) return false;
  for (let k = 0; k < onek.length; k++) if (veri[i + k] !== onek[k]) return false;
  return true;
}

/**
 * Plaka gcode'unun satır dizini — dosya METNE ÇEVRİLMEDEN, bayt bayt (100 MB'lık gcode'da da
 * tek geçiş). Satır numarası yazıcının `mc_print_line_number`'ıyla aynı sayımdır (1 tabanlı,
 * `\n` ile bölünmüş satırlar).
 */
export function satirDiziniCikar(veri: Uint8Array): SatirDizini {
  const katmanlar: number[] = [];
  const bloklar = new Map<number, number[]>();
  let acik: { id: number; bas: number } | null = null;
  const kapat = (son: number) => {
    if (!acik) return;
    const l = bloklar.get(acik.id) ?? [];
    l.push(acik.bas, son);
    bloklar.set(acik.id, l);
    acik = null;
  };
  let satir = 1;
  let i = 0;
  const n = veri.length;
  while (i < n) {
    if (veri[i] === 0x3b /* ; */) {
      if (onekMi(veri, i, KATMAN)) {
        katmanlar.push(satir);
      } else if (onekMi(veri, i, BLOK_BAS)) {
        kapat(satir - 1); // kapanmamış blok (bozuk dosya) yeni blok başında biter
        let j = i + BLOK_BAS.length;
        let id = 0;
        let rakam = 0;
        while (j < n && veri[j] >= 0x30 && veri[j] <= 0x39 && rakam < 12) {
          id = id * 10 + (veri[j] - 0x30);
          j++;
          rakam++;
        }
        if (rakam > 0) acik = { id, bas: satir };
      } else if (onekMi(veri, i, BLOK_SON)) {
        kapat(satir);
      }
    }
    const nl = veri.indexOf(0x0a, i);
    if (nl < 0) break;
    i = nl + 1;
    satir++;
  }
  kapat(satir);
  const sonuc = new Map<number, Int32Array>();
  for (const [id, l] of bloklar) sonuc.set(id, Int32Array.from(l));
  return { katmanlar: Int32Array.from(katmanlar), bloklar: sonuc, satirSayisi: satir };
}

/** `satir`dan SONRAKİ k'inci katman başı (k=1 → bir sonraki). Yoksa null. */
export function sonrakiKatmanBasi(d: SatirDizini, satir: number, k = 1): number | null {
  const a = d.katmanlar;
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] <= satir) lo = m + 1;
    else hi = m;
  }
  const j = lo + k - 1;
  return j < a.length ? a[j] : null;
}

/** Satır, parçanın bloklarından birinin içinde mi? */
export function parcaBlogunda(d: SatirDizini, id: number, satir: number): boolean {
  const b = d.bloklar.get(id);
  if (!b || b.length < 2) return false;
  let lo = 0;
  let hi = b.length / 2;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (b[m * 2 + 1] < satir) lo = m + 1;
    else hi = m;
  }
  return lo < b.length / 2 && b[lo * 2] <= satir && satir <= b[lo * 2 + 1];
}

// ── Atlama durumu (yazıcı başına) ────────────────────────────────────────────────────────────

/**
 * Yazıcı ŞU AN gerçekten parça mı basıyor? RUNNING, hazırlık aşaması yok (`stg_cur` 0 ya da aşama
 * bilgisi yok: alan yok / -1 / 255) ve ilk katman başlamış (`layer_num` ≥ 1, alan varsa).
 * Isınma (2), tesviye (1), temizlik (14), filament değişimi (4)… sırasında false — o anda
 * gönderilen atlama yazıcıda kayboluyor.
 */
export function yazdiriyorMu(print: Record<string, unknown>): boolean {
  const durum = typeof print.gcode_state === "string" ? print.gcode_state.toUpperCase() : "";
  if (durum !== "RUNNING") return false;
  if (print.stg_cur != null) {
    const asama = Number(print.stg_cur);
    if (Number.isFinite(asama) && asama > 0 && asama !== 255) return false;
  }
  if (print.layer_num != null) {
    const katman = Number(print.layer_num);
    if (Number.isFinite(katman) && katman < 1) return false;
  }
  return true;
}

/** Yazıcı basmaya geçtikten (başlangıç hazırlığı bitince / devam edince) sonra beklenen süre. */
export const GONDERME_BEKLEME_MS = 3_000;
/** Gönderilen atlama onaylanmazsa yeniden deneme aralığı. */
export const YENIDEN_DENEME_MS = 20_000;
export const AZAMI_DENEME = 3;
/** Atlamadan kaç katman sonrası "artık atlanmış olmalı" sayılır (wiki: geçerli katman bitince). */
export const ESIK_KATMAN = 2;
/** "Atlanmadı" demek için gereken, eşikten sonra parçanın bloğunda görülen ayrı satır sayısı. */
export const GEREKEN_ISABET = 2;

export interface BekleyenAtlama {
  deneme: number;
  sonDeneme: number;
}

export interface AtlamaDurumu {
  /** Canlı seçimde son parçayı, komut beklerken dışarıdan gelen atlamalara karşı da koru. */
  tumIdler?: number[];
  /** Hangi işe ait (subtask_name). İş değişince her şey sıfırlanır. */
  is: string | null;
  /** İstenen ama henüz yazıcıya gitmemiş / onaylanmamış atlamalar. */
  bekleyen: Map<number, BekleyenAtlama>;
  /** Yazıcının kesintisiz "gerçekten basıyor" olduğu andan beri (bkz. yazdiriyorMu). */
  calismaBasi: number | null;
  /** Gönderilen komutlar: sıra no → kimlikler (yazıcının yanıtını eşlemek için). */
  gonderimler: Map<string, number[]>;
  /** Atlanmış görünen parçaların denetimi: eşik satırı + eşikten sonra bloğunda görülen satırlar. */
  izlenen: Map<number, { esik: number; isabetler: number[] }>;
  /** Yazıcının atlamadığı (ya da hiç kabul etmediği) parçalar. */
  atlanmayan: Set<number>;
  /** Kullanıcıya bildirimi gitmiş "atlanmadı" parçaları (aynı parça için tek bildirim). */
  bildirilen: Set<number>;
  dizin: SatirDizini | null;
  dizinIs: string | null;
  sonSatir: number | null;
}

export function yeniAtlamaDurumu(): AtlamaDurumu {
  return {
    is: null, bekleyen: new Map(), calismaBasi: null, gonderimler: new Map(), izlenen: new Map(),
    atlanmayan: new Set(), bildirilen: new Set(), dizin: null, dizinIs: null, sonSatir: null,
  };
}

function sifirla(d: AtlamaDurumu): void {
  d.tumIdler = undefined;
  d.bekleyen.clear();
  d.calismaBasi = null;
  d.gonderimler.clear();
  d.izlenen.clear();
  d.atlanmayan.clear();
  d.bildirilen.clear();
  d.dizin = null;
  d.dizinIs = null;
  d.sonSatir = null;
}

export interface AtlamaRaporu {
  /** İşin adı (subtask_name / gcode_file). */
  is: string | null;
  /** gcode_state (RUNNING, PAUSE, FINISH…). */
  durum: string | null;
  /** Yazıcı şu an gerçekten basıyor mu (bkz. yazdiriyorMu). */
  yazdiriyor: boolean;
  /** mc_print_line_number. */
  satir: number | null;
  /** s_obj — yazıcının atlandı dediği parçalar. */
  sObj: number[];
}

const BITTI: readonly string[] = ["FINISH", "FAILED", "IDLE"];

/**
 * Her raporda çağrılır. Dönüş: yazıcıya ŞİMDİ gönderilmesi gereken kimlikler (yoksa null). Yalnız
 * yeni istenenler gider (Bambu Studio gibi) — yazıcının listesindekiler yeniden gönderilmez.
 * Gönderen, komutu yolladıktan sonra `atlamaGonderildi(d, sira, kimlikler)` çağırır.
 */
export function atlamaRaporuIsle(d: AtlamaDurumu, r: AtlamaRaporu, simdi: number): number[] | null {
  const durum = (r.durum ?? "").toUpperCase();
  if (BITTI.includes(durum)) {
    if (d.is !== null || d.bekleyen.size || d.izlenen.size || d.atlanmayan.size) sifirla(d);
    d.is = null;
    return null;
  }
  if (r.is && r.is !== d.is) {
    // İlk raporda (d.is henüz yok) sıfırlama: o ana dek tutulan istek bu işe aittir.
    if (d.is !== null) sifirla(d);
    d.is = r.is;
  }
  if (!r.is) {
    d.calismaBasi = null;
    return null;
  }

  // 1) Bekleyen atlama: yazıcı kabul ettiyse (s_obj'da) bekleyenden düş → denetime geçer.
  for (const id of [...d.bekleyen.keys()]) if (r.sObj.includes(id)) d.bekleyen.delete(id);
  if (d.bekleyen.size && d.tumIdler && !d.tumIdler.some(id => !d.bekleyen.has(id) && !r.sObj.includes(id))) {
    // Başka istemciden gelen iptal kalan parçayı değiştirdi. Yeni komut gönderme.
    for (const id of d.bekleyen.keys()) d.atlanmayan.add(id);
    d.bekleyen.clear();
  }
  if (r.yazdiriyor) {
    if (d.calismaBasi == null) d.calismaBasi = simdi;
  } else {
    d.calismaBasi = null;
  }
  let gonder: number[] | null = null;
  if (d.bekleyen.size && r.yazdiriyor && d.calismaBasi != null && simdi - d.calismaBasi >= GONDERME_BEKLEME_MS) {
    const gidecek: number[] = [];
    for (const [id, b] of [...d.bekleyen]) {
      if (b.sonDeneme && simdi - b.sonDeneme < YENIDEN_DENEME_MS) continue;
      if (b.deneme >= AZAMI_DENEME) {
        d.bekleyen.delete(id);
        d.atlanmayan.add(id);
        continue;
      }
      b.deneme++;
      b.sonDeneme = simdi;
      gidecek.push(id);
    }
    if (gidecek.length) gonder = gidecek;
  }

  // 2) Denetim: atlanmış görünen parça hâlâ basılıyor mu?
  if (durum === "RUNNING" && d.dizin && d.dizinIs === d.is && r.satir != null && r.satir !== d.sonSatir) {
    d.sonSatir = r.satir;
    for (const id of r.sObj) {
      if (d.atlanmayan.has(id)) continue;
      const iz = d.izlenen.get(id);
      if (!iz) {
        d.izlenen.set(id, { esik: sonrakiKatmanBasi(d.dizin, r.satir, ESIK_KATMAN) ?? Infinity, isabetler: [] });
        continue;
      }
      if (r.satir >= iz.esik && parcaBlogunda(d.dizin, id, r.satir) && !iz.isabetler.includes(r.satir)) {
        iz.isabetler.push(r.satir);
        if (iz.isabetler.length >= GEREKEN_ISABET) d.atlanmayan.add(id);
      }
    }
  }
  return gonder;
}

/**
 * Atlama isteğini sıraya koy — gönderme kararı tek yerde, `atlamaRaporuIsle`de. `sObj`: yazıcının
 * şu anki listesi; listedeki kimlik sıraya GİRMEZ (yazıcı onu yeniden uygulamıyor — bkz. üstteki
 * "TEK ŞANS"). Dönüş: sıraya giren kimlikler.
 */
export function atlamaBeklet(d: AtlamaDurumu, is: string | null, ids: number[], sObj: number[] = []): number[] {
  if (is && is !== d.is) {
    sifirla(d);
    d.is = is;
  }
  const sirada: number[] = [];
  for (const id of ids) {
    if (sObj.includes(id) || d.atlanmayan.has(id)) continue;
    if (!d.bekleyen.has(id)) d.bekleyen.set(id, { deneme: 0, sonDeneme: 0 });
    sirada.push(id);
  }
  return sirada;
}

/** Komut yazıcıya gitti — yanıtı bu sıra numarasıyla eşlenecek. */
export function atlamaGonderildi(d: AtlamaDurumu, sira: string, ids: number[]): void {
  // Yeniden denemeden sonra ilk denemenin geç gelen yanıtı yeni sonucu ezmesin.
  for (const [eski, liste] of d.gonderimler) {
    const kalan = liste.filter(id => !ids.includes(id));
    if (!kalan.length) d.gonderimler.delete(eski);
    else if (kalan.length < liste.length) d.gonderimler.set(eski, kalan);
  }
  d.gonderimler.set(sira, ids);
  // Yanıtsız kalan eski kayıtlar birikmesin (yazıcı her komuta yanıt vermeyebilir).
  if (d.gonderimler.size > 20) d.gonderimler.delete(d.gonderimler.keys().next().value!);
}

/**
 * Yazıcının `skip_objects` yanıtı. "success" değilse parçalar atlanmadı sayılır ("success" tek
 * başına kanıt değil — kabul `s_obj`'dan, uygulama satır denetiminden anlaşılır).
 */
export function atlamaYaniti(d: AtlamaDurumu, sira: string, basarili: boolean): void {
  const ids = d.gonderimler.get(sira);
  if (!ids) return;
  d.gonderimler.delete(sira);
  if (basarili) return;
  for (const id of ids) {
    if (!d.bekleyen.delete(id)) continue;
    d.atlanmayan.add(id);
  }
}

export interface AtlamaGorunumu {
  /** Yazıcının atladığı (kanıt aksini söylemedikçe). */
  atlanan: number[];
  /** Sırada: yazıcı basmaya geçince (ya da onaylayınca) atlanacak. */
  bekleyen: number[];
  /** Yazıcı atlamadı — basmaya devam ediyor ya da komutu reddetti. */
  atlanmayan: number[];
}

export function atlamaGorunumu(d: AtlamaDurumu | undefined, sObj: number[]): AtlamaGorunumu {
  if (!d) return { atlanan: [...sObj], bekleyen: [], atlanmayan: [] };
  return {
    atlanan: sObj.filter((id) => !d.atlanmayan.has(id)),
    bekleyen: [...d.bekleyen.keys()].filter((id) => !sObj.includes(id)),
    atlanmayan: [...d.atlanmayan],
  };
}

/** Dizine ihtiyaç var mı (atlanmış ya da bekleyen parça varken, bu işin dizini yokken)? */
export function dizinGerekli(d: AtlamaDurumu | undefined, sObj: number[]): boolean {
  if (!d || !d.is) return false;
  if (d.dizin && d.dizinIs === d.is) return false;
  return sObj.length > 0 || d.bekleyen.size > 0;
}
