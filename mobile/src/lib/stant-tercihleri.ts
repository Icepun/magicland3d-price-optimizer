import { File, Paths } from "expo-file-system";
import { Platform } from "react-native";
import { hazirlikSiralar, type HazirlikSira } from "@core/hazirlik-plan";

// Yalnızca son liste ve görünüm tercihleri cihazda tutulur. Adet ve sıra daima ortak kayıttan okunur.
type Tercihler = { secili: string; sira: HazirlikSira; yazici: number; gunluk: number };
const ilk: Tercihler = { secili: "", sira: "elle", yazici: 1, gunluk: 24 };
const dosya = "mlhub-stant-tercihleri.json";

export function stantTercihleriOku(): Tercihler {
  if (Platform.OS === "web") return ilk;
  try {
    const f = new File(Paths.document, dosya);
    if (!f.exists) return ilk;
    const t = JSON.parse(f.textSync()) as Tercihler;
    return {
      secili: typeof t.secili === "string" ? t.secili : "",
      sira: Object.hasOwn(hazirlikSiralar, t.sira) ? t.sira : ilk.sira,
      yazici: Number.isInteger(t.yazici) && t.yazici >= 1 && t.yazici <= 32 ? t.yazici : ilk.yazici,
      gunluk: Number.isInteger(t.gunluk) && t.gunluk >= 1 && t.gunluk <= 24 ? t.gunluk : ilk.gunluk,
    };
  } catch {
    return ilk;
  }
}

export function stantTercihleriYaz(t: Tercihler) {
  if (Platform.OS === "web") return;
  try {
    new File(Paths.document, dosya).write(JSON.stringify(t));
  } catch {
    // Depolama doluysa seçimler oturum boyunca geçerlidir.
  }
}
