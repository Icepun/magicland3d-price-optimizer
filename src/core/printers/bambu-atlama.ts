/**
 * BAMBU PARÇA ATLAMA — iki koruma (saf mantık; ağ yok, MQTT yok).
 *
 * 1) DURAKLATILMIŞKEN İSTENEN ATLAMA BEKLETİLİR. Ölçüldü (6 Ara 2026, A2L fw 01.01.05): baskı
 *    duraklatılmışken gönderilen `skip_objects` raporun `s_obj` alanına yazıldı ama devam edince
 *    parça her katmanda basılmaya devam etti. Aynı hata H2C'de de bildirilmiş (BambuStudio#10413:
 *    "pause → skip → resume" sonrası parça basılıyor, uygulama atlandı diyor). Baskı SÜRERKEN
 *    gönderilen atlama ise tüm yazıcılarda çalışıyor. Bu yüzden PAUSE'da komut gönderilmez;
 *    istek tutulur, yazıcı yeniden RUNNING olup birkaç saniye geçince gönderilir. Aynı listeyi
 *    tekrar göndermek işe yaramıyor (kimlik zaten `s_obj`'da → yazıcı için değişiklik yok).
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

/** Yazıcı RUNNING'e döndükten sonra bekletilen atlamayı göndermeden önce geçecek süre. */
export const DEVAM_BEKLEME_MS = 10_000;
/** Gönderilen atlama `s_obj`'da görünmezse yeniden deneme aralığı. */
export const YENIDEN_DENEME_MS = 20_000;
export const AZAMI_DENEME = 3;
/** Atlamadan kaç katman sonrası "artık atlanmış olmalı" sayılır (wiki: geçerli katman bitince). */
export const ESIK_KATMAN = 2;
/** "Atlanmadı" demek için gereken, eşikten sonra parçanın bloğunda görülen ayrı satır sayısı. */
export const GEREKEN_ISABET = 2;

export interface AtlamaDurumu {
  /** Hangi işe ait (subtask_name). İş değişince her şey sıfırlanır. */
  is: string | null;
  /** Duraklatılmışken istenen, devam edince gönderilecek parçalar. */
  bekleyen: Map<number, { deneme: number; sonDeneme: number }>;
  /** Yazıcının kesintisiz RUNNING olduğu andan beri (bekletilen atlama için). */
  calismaBasi: number | null;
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
    is: null, bekleyen: new Map(), calismaBasi: null, izlenen: new Map(), atlanmayan: new Set(),
    bildirilen: new Set(), dizin: null, dizinIs: null, sonSatir: null,
  };
}

function sifirla(d: AtlamaDurumu): void {
  d.bekleyen.clear();
  d.calismaBasi = null;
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
  /** mc_print_line_number. */
  satir: number | null;
  /** s_obj — yazıcının atlandı dediği parçalar. */
  sObj: number[];
}

const BITTI: readonly string[] = ["FINISH", "FAILED", "IDLE"];

/**
 * Her raporda çağrılır. Dönüş: yazıcıya ŞİMDİ gönderilmesi gereken TAM atlama listesi (yoksa null).
 * Liste birikimlidir (`s_obj` + bekleyenler) — yazıcı listeyi toptan yorumluyor.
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

  // 1) Bekletilen atlama: yazıcı kabul ettiyse (s_obj'da) bekleyenden düş → denetime geçer.
  for (const id of [...d.bekleyen.keys()]) if (r.sObj.includes(id)) d.bekleyen.delete(id);
  if (durum === "RUNNING") {
    if (d.calismaBasi == null) d.calismaBasi = simdi;
  } else {
    d.calismaBasi = null;
  }
  let gonder: number[] | null = null;
  if (d.bekleyen.size && durum === "RUNNING" && d.calismaBasi != null && simdi - d.calismaBasi >= DEVAM_BEKLEME_MS) {
    let gidecek = false;
    for (const [id, b] of [...d.bekleyen]) {
      if (b.sonDeneme && simdi - b.sonDeneme < YENIDEN_DENEME_MS) continue;
      if (b.deneme >= AZAMI_DENEME) {
        d.bekleyen.delete(id);
        d.atlanmayan.add(id);
        continue;
      }
      b.deneme++;
      b.sonDeneme = simdi;
      gidecek = true;
    }
    if (gidecek) gonder = [...new Set([...r.sObj, ...d.bekleyen.keys()])];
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

/** Duraklatılmışken gelen atlama isteğini sıraya koy. */
export function atlamaBeklet(d: AtlamaDurumu, is: string | null, ids: number[]): void {
  if (is && is !== d.is) {
    sifirla(d);
    d.is = is;
  }
  for (const id of ids) {
    if (!d.bekleyen.has(id)) d.bekleyen.set(id, { deneme: 0, sonDeneme: 0 });
    d.atlanmayan.delete(id);
  }
}

/** Baskı sürerken gönderilen atlama — bekleyende aynı parça varsa artık beklemesine gerek yok. */
export function atlamaGonderildi(d: AtlamaDurumu, ids: number[]): void {
  for (const id of ids) d.bekleyen.delete(id);
}

export interface AtlamaGorunumu {
  /** Yazıcının atladığı (kanıt aksini söylemedikçe). */
  atlanan: number[];
  /** Baskı devam edince atlanacak. */
  bekleyen: number[];
  /** Yazıcı atlamadı — basmaya devam ediyor ya da komutu hiç almadı. */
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
