import { COMMAND_TTL_MS } from "../core/printer-command";

export type PrintAction = "start" | "pause" | "resume" | "cancel" | "exclude";

export interface Takip {
  id: string;
  yazici: string;
  ad: string;
  eylem: PrintAction;
  baslangic: number;
  durum: "yaziliyor" | "belirsiz" | "pending" | "running" | "done" | "error" | "kayip";
  hata?: string | null;
}

export function bitti(k: Takip) {
  return k.durum === "done" || k.durum === "error" || k.durum === "kayip";
}

export function kilitli(liste: Takip[], yazici: string, kontrol: boolean) {
  return liste.some(k => k.yazici === yazici && !bitti(k) &&
    !(kontrol && k.eylem === "exclude" && k.durum === "running"));
}

type Oku = (id: string) => Promise<{ status: string; error: string | null; expired: number } | null>;

/** Her tur aynı kimliği yoklar. Bekleyen komutun iptali hariç hiçbir komutu tekrarlamaz. */
export async function durumOku(k: Takip, oku: Oku, geriCek: (id: string) => Promise<boolean>): Promise<Takip> {
  try {
    let satir = await oku(k.id);
    if (satir?.status === "pending" && Number(satir.expired) === 1) {
      if (await geriCek(k.id)) return { ...k, durum: "error", hata: "Zaman aşımı. Komut geri çekildi." };
      // Bu sırada masaüstü almış, hatta bitirmiş olabilir.
      satir = await oku(k.id);
    }
    if (!satir && Date.now() - k.baslangic >= COMMAND_TTL_MS) return { ...k, durum: "kayip" };
    const durum = satir?.status;
    if (durum === "pending" || durum === "running" || durum === "error" || durum === "done") {
      return { ...k, durum, hata: satir?.error };
    }
  } catch {
    // Okuma veya geri çekme cevabı gelmedi. Sonraki turda tekrar kontrol et.
  }
  return { ...k, durum: "belirsiz" };
}
