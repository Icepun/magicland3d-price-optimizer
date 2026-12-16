import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { bustProfitInputCaches, bustInventoryAlertCaches } from "@/lib/cache-busting";
import { settingsBodyAffectsProfit } from "@/lib/pricing-inputs";
import { FILAMENT_SETTING_PREFIX } from "@/lib/filament-settings";
import { bustCache, swr } from "@/lib/route-cache";
import { invalidateR2Config } from "@/lib/r2";
import { batchWrite } from "@/lib/libsql-batch";
import { jsonError } from "@/lib/api-error";
import { isSecretSettingKey } from "@/lib/backup-payload";
import { DONEMLI_AYAR_ANAHTARLARI, donemliGecmiseEkle, gecmisAnahtari } from "@/core/donemli-oran";

/** Maliyet girdisi olan sayısal ayarlar — negatif ya da sayı olmayan değer KAYDEDİLMEZ. */
const SAYISAL_MALIYET_ANAHTARLARI = new Set([
  "costElectricityPerHour", "costMachineWearPerHour", "costLaborPerHour",
  "nylonRollPrice", "nylonRollGrams", "nylonLowGrams", "nylonMediumGrams", "nylonHighGrams",
  "tapePrice", "tapeProductsPerRoll", "cardQty", "cardPrice", "stickerQty", "stickerPrice", "sakizQty", "sakizPrice",
]);

export async function GET() {
  const data = await swr("settings:v2", 60_000, computeSettings);
  return NextResponse.json(data);
}

/**
 * GİZLİ ANAHTARLAR (R2 erişim/gizli anahtar vb.) ÇIKARILIR: bu uç her sayfanın ayar sorgusu;
 * eskiden değerler tarayıcıya ve diskteki önbellek dosyasına düz metin gidiyordu
 * (denetim, 23 Kas 2026). Kayıtlı olup olmadıkları `/api/storage/r2-durum` ile sorulur.
 */
async function computeSettings() {
  const settings = await prisma.appSetting.findMany();
  return Object.fromEntries(
    settings
      .filter((s: { key: string }) => !isSecretSettingKey(s.key))
      .map((s: { key: string; value: string }) => [s.key, s.value])
  );
}

export async function POST(req: NextRequest) {
  // Değer null → anahtar SİLİNİR (ör. renge özel filament eşiğini "Sıfırla": eskiden "" yazılıyor,
  // sayfa bunu 0 eşik sanıyordu — denetim, 23 Kas 2026).
  const raw: unknown = await req.json().catch(() => null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
      Object.entries(raw).some(([key, value]) => !key.trim() ||
        (value !== null && typeof value !== "string" && typeof value !== "boolean" &&
          !(typeof value === "number" && Number.isFinite(value))))) {
    return NextResponse.json({ error: "Ayarlar geçerli anahtar ve değerlerden oluşmalı." }, { status: 400 });
  }
  const body = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v == null ? null : String(v)])) as Record<string, string | null>;

  // KDV oranı TÜM kâr hesabına giriyor: bozuk bir değer sessizce kaydedilirse hesap
  // varsayılana düşer ve rakamlar aylarca yanlış kalabilir. Kaynakta reddet.
  if (body.vatRate !== undefined) {
    // Boş/null KDV eskiden saklanıyor ya da anahtar siliniyordu → hesap sessizce %20'ye düşüyordu.
    const ham = body.vatRate == null ? "" : String(body.vatRate).trim().replace(",", ".");
    const rate = ham ? Number(ham) : NaN;
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      return NextResponse.json(
        { error: "KDV oranı 0 ile 100 arasında bir sayı olmalı." },
        { status: 400 }
      );
    }
    body.vatRate = String(rate);
  }

  // Shopify sabit komisyonu TÜM Shopify siparişlerine giriyor: boş "" kaydı %0 sayılıyordu.
  if (body.shopifyCommissionRate !== undefined) {
    const oran = Number(String(body.shopifyCommissionRate ?? "").trim().replace(",", "."));
    if (body.shopifyCommissionRate === null || !String(body.shopifyCommissionRate).trim() || !Number.isFinite(oran) || oran < 0 || oran > 100) {
      return NextResponse.json({ error: "Shopify komisyonu 0 ile 100 arasında bir sayı olmalı." }, { status: 400 });
    }
    body.shopifyCommissionRate = String(oran);
  }

  for (const [key, value] of Object.entries(body)) {
    if (!SAYISAL_MALIYET_ANAHTARLARI.has(key) || value === null) continue;
    const n = value.trim() ? Number(value.replace(",", ".")) : NaN;
    if (!Number.isFinite(n) || n < 0) {
      return NextResponse.json({ error: "Maliyet alanları sıfır ya da pozitif bir sayı olmalı." }, { status: 400 });
    }
    // Doğrulanan SAYI yazılır: "4,6" ham saklanınca hesap tarafında Number("4,6") = NaN oluyordu.
    body[key] = String(n);
  }

  // Yalnız DEĞİŞEN anahtarlar yazılır, hepsi TEK atomik istekte. Eskiden anahtar başına ayrı yazma
  // sırayla koşuyordu (~2 sn) ve biri düşerse ayarların bir kısmı yeni bir kısmı eski kalıyor,
  // önbellek de hiç düşmüyordu (denetim, 23 Kas 2026).
  // Boş gönderilen GİZLİ değer "değiştirme" demektir (form kayıtlı anahtarı göstermiyor):
  // kayıtlı anahtar silinmesin.
  for (const [key, value] of Object.entries(body)) {
    if (isSecretSettingKey(key) && (value == null || !String(value).trim())) delete body[key];
  }
  const anahtarlar = Object.keys(body);
  let degisen: [string, string][] = Object.entries(body)
    .filter(([, v]) => v !== null)
    .map(([k, v]) => [k, String(v)]);
  let silinen: string[] = Object.entries(body).filter(([, v]) => v === null).map(([k]) => k);
  try {
    if (anahtarlar.length) {
      const donemliGelen = DONEMLI_AYAR_ANAHTARLARI.filter((k) => body[k] != null);
      const okunacak = [...new Set([...anahtarlar, ...donemliGelen.map(gecmisAnahtari)])];
      const mevcut = await prisma.appSetting.findMany({ where: { key: { in: okunacak } }, select: { key: true, value: true } });
      const eski = new Map(mevcut.map((m) => [m.key, m.value]));
      degisen = degisen.filter(([k, v]) => eski.get(k) !== v);
      silinen = silinen.filter((k) => eski.has(k));
      // DÖNEMLİ AYAR (KDV, Shopify komisyonu): değişince geçmişe yeni dönem eklenir → bu andan
      // önceki siparişler eski oranla kalır (Berke'nin onayı, 23 Kas 2026). Aynı atomik yazımda.
      const an = new Date();
      for (const anahtar of donemliGelen) {
        const yeni = degisen.find(([k]) => k === anahtar)?.[1];
        if (yeni === undefined) continue;
        const gecmis = donemliGecmiseEkle(eski.get(gecmisAnahtari(anahtar)), eski.get(anahtar), yeni, an);
        if (gecmis) degisen.push([gecmisAnahtari(anahtar), gecmis]);
      }
    }
    if (degisen.length || silinen.length) {
      const ifadeler = [
        ...degisen.map(([k, v]) => ({
          sql: `INSERT INTO "AppSetting" ("key", "value") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`,
          args: [k, v] as unknown[],
        })),
        ...silinen.map((k) => ({ sql: `DELETE FROM "AppSetting" WHERE "key" = ?`, args: [k] as unknown[] })),
      ];
      if (!(await batchWrite(ifadeler))) {
        await prisma.$transaction([
          ...degisen.map(([k, v]) => prisma.appSetting.upsert({ where: { key: k }, create: { key: k, value: v }, update: { value: v } })),
          ...silinen.map((k) => prisma.appSetting.deleteMany({ where: { key: k } })),
        ]);
      }
    }
  } catch (error) {
    return jsonError(error);
  } finally {
    // Önbellekler HER HÂLDE düşer — yarım kalmış bir yazmada bile ekran veritabanındakini göstersin.
    const yazilan = Object.fromEntries([...degisen, ...silinen.map((k) => [k, ""] as [string, string])]);
    // Yalnız kâr girdisi (vat/komisyon/maliyet/paketleme) değişince pahalı orders önbelleğini düş.
    if (settingsBodyAffectsProfit(yazilan)) bustProfitInputCaches();
    // Filament eşiği / grup susturma bu uçtan yazılıyor; zil 90 saniyelik önbellekten okuyor.
    if (Object.keys(yazilan).some((key) => key.startsWith(FILAMENT_SETTING_PREFIX))) bustInventoryAlertCaches();
    // R2 anahtarları değişmiş olabilir → yeni ayar ANINDA geçerli olsun.
    if (Object.keys(yazilan).some((key) => key.startsWith("r2"))) invalidateR2Config();
    bustCache("settings:");
  }
  return NextResponse.json({ ok: true, degisen: degisen.length + silinen.length });
}
