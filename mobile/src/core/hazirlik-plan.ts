import { toDbDate } from "./sqlite-date";

/** Stant için ayrılan ürünler. Online stok bu planın parçası değildir. */
export interface HazirlikIs {
  id: string;
  ad: string;
  gerekenAdet: number;
  hazirAdet: number;
  saat: number | null;
  gram: number | null;
}

export const hazirlikSiralar = {
  elle: "Kendi sıram",
  oneri: "Önerilen sıra",
  kisa: "En kısa süre",
  uzun: "En uzun süre",
  adet: "En çok eksik",
} as const;
export type HazirlikSira = keyof typeof hazirlikSiralar;
export const hazirlikFiltreler = {
  hepsi: "Tümü", eksik: "Eksikler", hazir: "Tamamlanan", hedefsiz: "Hedefsiz", suresiz: "Süre eksik",
} as const;
export type HazirlikFiltre = keyof typeof hazirlikFiltreler;
export type HazirlikDurum = "eksik" | "hazir" | "hedefsiz";
export const ONERI_ACIKLAMA = "Önce başladığın ürünler, sonra kalan baskısı kısa olanlar. Süresi bilinmeyenler en son.";

const katman = { eksik: 0, hedefsiz: 1, hazir: 2 };
export const harfler = (s: string) => s.toLocaleLowerCase("tr-TR").normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ı/g, "i");
const tamSayi = new Intl.NumberFormat("tr-TR");

export function baskiSuresi(saat: number | null) {
  if (saat == null || !Number.isFinite(saat)) return "Süre yok";
  if (saat <= 0) return "0 dk";
  const dk = Math.max(1, Math.round(saat * 60));
  return [dk >= 60 && tamSayi.format(Math.floor(dk / 60)) + " sa", dk % 60 && dk % 60 + " dk"].filter(Boolean).join(" ");
}

/** Ondalık saatler toplanırken tam günün üstüne taşan yuvarlama hatasını at. */
export function uretimGunu(saat: number, gunluk: number) {
  return saat <= 0 ? 0 : Math.max(1, Math.ceil(saat / gunluk - 1e-9));
}

export function hazirlikPlani<T extends HazirlikIs>(kalemler: readonly T[], sira: HazirlikSira) {
  const sayilar = { hepsi: kalemler.length, eksik: 0, hazir: 0, hedefsiz: 0, suresiz: 0 };
  let hedef = 0, hazir = 0, saat = 0, gram = 0, gramsiz = 0;
  const satirlar = kalemler.map(kalem => {
    const gereken = Number.isSafeInteger(kalem.gerekenAdet) ? Math.max(0, kalem.gerekenAdet) : 0;
    const ayrilan = Number.isSafeInteger(kalem.hazirAdet) ? Math.max(0, Math.min(gereken, kalem.hazirAdet)) : 0;
    const eksik = gereken - ayrilan;
    const durum: HazirlikDurum = !gereken ? "hedefsiz" : eksik ? "eksik" : "hazir";
    const kalanSaat = !eksik ? 0 : kalem.saat && kalem.saat > 0 && Number.isFinite(kalem.saat) ? kalem.saat * eksik : null;
    hedef += gereken;
    hazir += ayrilan;
    sayilar[durum]++;
    if (kalanSaat == null) sayilar.suresiz++;
    else saat += kalanSaat;
    if (eksik) {
      if (kalem.gram && kalem.gram > 0 && Number.isFinite(kalem.gram)) gram += eksik * kalem.gram;
      else gramsiz++;
    }
    return { kalem, durum, eksik, kalanSaat, oran: gereken ? ayrilan / gereken : 0 };
  });
  // Eşitlikte sunucunun kalıcı sırası korunur. Öneri hiçbir zaman bu sırayı yazmaz.
  satirlar.sort((a, b) => {
    if (a.durum !== b.durum) return katman[a.durum] - katman[b.durum];
    if (a.durum !== "eksik" || sira === "elle") return 0;
    if (sira === "adet") return b.eksik - a.eksik;
    if (a.kalanSaat == null || b.kalanSaat == null) return Number(a.kalanSaat == null) - Number(b.kalanSaat == null);
    if (sira === "oneri") {
      const baslandi = Number(b.oran > 0) - Number(a.oran > 0);
      if (baslandi) return baslandi;
    }
    return sira === "uzun" ? b.kalanSaat - a.kalanSaat : a.kalanSaat - b.kalanSaat;
  });
  return { satirlar, sayilar, hedef, hazir, eksik: hedef - hazir, saat, gram, gramsiz, oran: hedef ? hazir / hedef : 0 };
}

type IsSatiri = ReturnType<typeof hazirlikPlani>["satirlar"][number];

export function gorunenIsler<T extends IsSatiri>(satirlar: readonly T[], filtre: HazirlikFiltre, ara: string) {
  const kelimeler = harfler(ara).trim().split(/\s+/).filter(Boolean);
  return satirlar.filter(s => {
    if (filtre === "suresiz" ? s.kalanSaat != null : filtre !== "hepsi" && s.durum !== filtre) return false;
    if (!kelimeler.length) return true;
    const ad = harfler(s.kalem.ad);
    return kelimeler.every(k => ad.includes(k));
  });
}

/** Her adet tek yazıcıda biter. Sıradaki adedi ilk boşalan yazıcı alır.
 * Aynı süreli işleri, sıradaki makine boşalana kadar tam turlar halinde dağıt.
 * Böylece 100 bin adetlik satır da tek tek dolaşılmaz. */
export function tahminiBaskiSaati(satirlar: readonly IsSatiri[], yazici: number): number | null {
  const yuk = Array<number>(Number.isInteger(yazici) && yazici >= 1 && yazici <= 32 ? yazici : 1).fill(0);
  let eksik = false;
  for (const s of satirlar) {
    if (!s.eksik) continue;
    eksik = true;
    if (s.kalanSaat == null) continue;
    const bir = s.kalanSaat / s.eksik;
    let adet = s.eksik;
    while (adet > 0) {
      let n = 1;
      while (n < yuk.length && yuk[n] < yuk[0] + bir) n++;
      const tur = n === yuk.length ? Math.floor(adet / n)
        : Math.min(Math.floor(adet / n), Math.ceil((yuk[n] - yuk[n - 1]) / bir));
      const kac = tur ? n : Math.min(adet, n);
      for (let i = 0; i < kac; i++) yuk[i] += (tur || 1) * bir;
      adet -= (tur || 1) * kac;
      yuk.sort((a, b) => a - b);
    }
  }
  return eksik && !yuk.at(-1) ? null : yuk[yuk.length - 1];
}

/** Görünmeyen ve farklı durumdaki satırların kayıtlı konumlarına dokunma. */
export function hazirlikTasi(tumu: readonly string[], grup: readonly string[], id: string, hedef: string) {
  const ilk = grup.indexOf(id), son = grup.indexOf(hedef);
  if (ilk < 0 || son < 0 || ilk === son) return null;
  const yeni = [...grup];
  yeni.splice(ilk, 1);
  yeni.splice(son, 0, id);
  const gorunen = new Set(grup);
  let i = 0;
  return tumu.map(k => gorunen.has(k) ? yeni[i++] : k);
}

// Tek SQLite ifadesi. Arada başka cihaz eklediyse, sildiyse veya taşıdıysa
// hiçbir satır güncellenmez. JSON dizileri büyük listelerde parametre sınırını aşmaz.
export function hazirlikSiraYaz(listeId: string, eski: string[], yeni: string[]) {
  const ids = new Set(eski);
  if (!eski.length || eski.length !== yeni.length || ids.size !== eski.length ||
      new Set(yeni).size !== yeni.length || yeni.some(id => !ids.has(id))) {
    throw new Error("Liste sırası geçersiz.");
  }
  return {
    sql: `UPDATE "HazirlikKalemi" AS h SET "sira" = CAST(j.key AS INTEGER) + 1, "updatedAt" = ?
      FROM json_each(?) AS j WHERE h."listeId" = ? AND h."id" = j.value
      AND (SELECT json_group_array(id) FROM
        (SELECT id FROM "HazirlikKalemi" WHERE "listeId" = ? ORDER BY "sira", "createdAt", "id")) = ?`,
    args: [toDbDate(new Date()), JSON.stringify(yeni), listeId, listeId, JSON.stringify(eski)],
  };
}
