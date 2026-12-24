import { z } from "zod";
import type { HazirlikKalemi } from "@/generated/prisma/client";
import { prisma, remotePrisma } from "@/lib/prisma";
import { filamentFiyatlariOku } from "@/lib/filament-fiyatlari";
import { resolveProductCost } from "@/core/product-cost";
import { parsePackagingSettings } from "@/core/packaging";
import { vatRateOf } from "@/core/vat";
import { toplamFilamentGrami } from "@/core/filament-karisimi";
import { hazirlikSiraYaz } from "@/core/hazirlik-plan";
import {
  VARSAYILAN_HAZIRLIK_PAKETLEME,
  VARSAYILAN_POS_ORANI,
  customUretimMaliyeti,
  hazirlikPaketlemeMaliyeti,
  hazirlikPaketlemeOku,
  type HazirlikPaketleme,
} from "@/core/ozel-hazirlik";

/**
 * Özel hazırlık (fuar/stant) listeleri — sunucu tarafı. Hesap `src/core/ozel-hazirlik.ts`'te;
 * burası yalnız okuma/yazma ve satırların ÜRETİM maliyetini çözer. Kâr istemcide hesaplanır ki
 * fiyat/adet yazarken rakamlar anında güncellensin.
 *
 * Kendi tablolarımız `remotePrisma` ile okunur/yazılır (yazdıktan hemen sonra okunan küçük
 * tablolar — gömülü replica gecikmesi listeyi bir tur eski göstermesin); ürün/ayar okumaları
 * diğer ekranlar gibi `prisma`.
 */

export class HazirlikHatasi extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

// ── Doğrulama ────────────────────────────────────────────────────────────────

const sayi = z.number().finite();
const adet = z.number().int().min(0).max(100_000);
/** Küçültülmüş JPEG data URL (istemci 600 px'e indirir) — ~1 MB üstü reddedilir. */
const fotograf = z
  .string()
  .max(1_500_000, "Fotoğraf çok büyük")
  .refine((s) => s.startsWith("data:image/") || /^https?:\/\//.test(s), "Geçersiz fotoğraf")
  .nullable();

const PaketlemeSchema = z.object({
  nylonLevel: z.enum(["none", "low", "medium", "high"]),
  bant: z.boolean(),
  kart: z.boolean(),
  sticker: z.boolean(),
  sakiz: z.boolean(),
});

export const ListeOlusturSchema = z.object({
  ad: z.string().trim().min(1, "Liste adı boş olamaz").max(120),
});

export const ListeGuncelleSchema = z
  .object({
    ad: z.string().trim().min(1, "Liste adı boş olamaz").max(120),
    posOrani: sayi.min(0, "POS oranı negatif olamaz").max(100),
    paketleme: PaketlemeSchema,
  })
  .partial();

export const KalemEkleSchema = z.union([
  z.object({ productIds: z.array(z.string().min(1)).min(1).max(500) }),
  z.object({ custom: z.object({ ad: z.string().trim().max(200).default("") }) }),
]);

export const KalemGuncelleSchema = z
  .object({
    beklenen: z.object({ gerekenAdet: adet, hazirAdet: adet }),
    ad: z.string().trim().max(200),
    imageUrl: fotograf,
    filamentTypeId: z.string().min(1).nullable(),
    filamentWeight: sayi.min(0).max(100_000).nullable(),
    printTimeHours: sayi.min(0).max(10_000).nullable(),
    /** Yüzde DEĞİL oran: 0.1 = %10. */
    wasteRate: sayi.min(0).max(5).nullable(),
    satisFiyati: sayi.min(0).max(10_000_000).nullable(),
    gerekenAdet: adet,
    hazirAdet: adet,
  })
  .partial();

const siraIds = z.array(z.string().min(1).max(200)).min(1).max(10000);
export const SiraSchema = z.object({ eski: siraIds, yeni: siraIds }).strict();

export async function siraGuncelle(listeId: string, { eski, yeni }: z.infer<typeof SiraSchema>) {
  let yaz;
  try {
    yaz = hazirlikSiraYaz(listeId, eski, yeni);
  } catch {
    throw new HazirlikHatasi("Sıralama geçersiz.");
  }
  const n = await remotePrisma.$executeRawUnsafe(yaz.sql, ...yaz.args);
  if (n !== eski.length) throw new HazirlikHatasi("Liste değişti. Güncel sırayı kontrol edip yeniden dene.", 409);
}

// ── Yanıt biçimi ─────────────────────────────────────────────────────────────

export interface HazirlikListeOzeti {
  id: string;
  ad: string;
  kalemSayisi: number;
  createdAt: string;
}

export interface HazirlikKalemiYaniti {
  id: string;
  kaynak: "urun" | "custom";
  productId: string | null;
  /** Sistemdeki ürün silinmiş/bulunamadı. */
  urunBulunamadi: boolean;
  ad: string;
  imageUrl: string | null;
  /** Sistemdeki ürünün güncel fiyatı; custom'da null. */
  urunFiyati: number | null;
  /** Stant için elle girilen fiyat; boşsa ürün fiyatı kullanılır. */
  satisFiyati: number | null;
  gerekenAdet: number;
  hazirAdet: number;
  /** Ürünün online stoğu (bilgi amaçlı); custom'da null. */
  urunStok: number | null;
  filamentTypeId: string | null;
  filamentAdi: string | null;
  filamentWeight: number | null;
  printTimeHours: number | null;
  wasteRate: number | null;
  /** Adet başı gram/saat (sistem ürününde ürünün maliyet kaydından). */
  gram: number | null;
  saat: number | null;
  uretimMaliyeti: number;
  filamentMaliyeti: number;
  maliyetBiliniyor: boolean;
}

export interface HazirlikDetayi {
  liste: {
    id: string;
    ad: string;
    posOrani: number;
    paketleme: HazirlikPaketleme;
  };
  /** Seçili paketlemenin adet başı tutarı. */
  paketlemeTutari: number;
  kalemler: HazirlikKalemiYaniti[];
  kdvOrani: number;
  filamentTurleri: { id: string; name: string; costPerGram: number }[];
}

// ── Okuma ────────────────────────────────────────────────────────────────────

export async function listeleriGetir(): Promise<HazirlikListeOzeti[]> {
  const listeler = await remotePrisma.hazirlikListesi.findMany({ orderBy: { createdAt: "desc" } });
  if (listeler.length === 0) return [];
  const sayilar = await remotePrisma.hazirlikKalemi.groupBy({
    by: ["listeId"],
    _count: { _all: true },
  });
  const sayiHaritasi = new Map(sayilar.map((s) => [s.listeId, s._count._all]));
  return listeler.map((l) => ({
    id: l.id,
    ad: l.ad,
    kalemSayisi: sayiHaritasi.get(l.id) ?? 0,
    createdAt: l.createdAt.toISOString(),
  }));
}

export async function listeDetayi(id: string): Promise<HazirlikDetayi> {
  const liste = await remotePrisma.hazirlikListesi.findUnique({ where: { id } });
  if (!liste) throw new HazirlikHatasi("Hazırlık listesi bulunamadı.", 404);
  const kalemler = await remotePrisma.hazirlikKalemi.findMany({
    where: { listeId: id },
    orderBy: [{ sira: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  const { yanit, ayarlar, filamentTurleri } = await kalemleriCoz(kalemler);
  const paketleme = hazirlikPaketlemeOku(liste.paketlemeJson);

  return {
    liste: {
      id: liste.id,
      ad: liste.ad,
      posOrani: liste.posOrani,
      paketleme,
    },
    paketlemeTutari: hazirlikPaketlemeMaliyeti(paketleme, parsePackagingSettings(ayarlar)).toplam,
    kalemler: yanit,
    kdvOrani: vatRateOf(ayarlar),
    filamentTurleri: filamentTurleri
      .filter((t) => t.isActive || kalemler.some((k) => k.filamentTypeId === t.id))
      .map(({ id, name, costPerGram }) => ({ id, name, costPerGram })),
  };
}

/** Satırların adını, fotoğrafını ve üretim maliyetini çöz (stant satışı da tek satırla bunu kullanır). */
export async function kalemleriCoz(kalemler: readonly HazirlikKalemi[]) {
  const urunIdleri = [...new Set(kalemler.map((k) => k.productId).filter((v): v is string => !!v))];
  const urunler = urunIdleri.length
    ? await prisma.product.findMany({
        where: { id: { in: urunIdleri } },
        include: { cost: { include: { filamentType: { select: { name: true, costPerGram: true } } } } },
      })
    : [];
  const urunHaritasi = new Map(urunler.map((u) => [u.id, u]));
  const ayarSatirlari = await prisma.appSetting.findMany();
  const ayarlar: Record<string, string> = Object.fromEntries(ayarSatirlari.map((s) => [s.key, s.value]));
  const filamentTurleri = await prisma.filamentType.findMany({
    orderBy: [{ name: "asc" }, { id: "asc" }],
    select: { id: true, name: true, costPerGram: true, isActive: true },
  });
  const turHaritasi = new Map(filamentTurleri.map((t) => [t.id, t]));
  const fiyatlar = urunler.some((u) => u.cost?.ekFilamentlerJson) ? await filamentFiyatlariOku() : new Map<string, number>();

  const yanit: HazirlikKalemiYaniti[] = kalemler.map((k) => {
    if (k.productId) {
      const urun = urunHaritasi.get(k.productId);
      const cozulen = urun
        ? resolveProductCost(urun.cost, ayarlar, urun.cost?.filamentType?.costPerGram ?? 0, fiyatlar)
        : null;
      const ad = urun ? [urun.name, urun.variantLabel].filter(Boolean).join(" · ") : k.ad || "Silinmiş ürün";
      return {
        id: k.id,
        kaynak: "urun",
        productId: k.productId,
        urunBulunamadi: !urun,
        ad,
        imageUrl: urun?.imageUrl ?? k.imageUrl ?? null,
        urunFiyati: urun?.currentSalePrice ?? null,
        satisFiyati: k.satisFiyati,
        gerekenAdet: k.gerekenAdet,
        hazirAdet: k.hazirAdet,
        urunStok: urun?.stock ?? null,
        filamentTypeId: urun?.cost?.filamentTypeId ?? null,
        filamentAdi: urun?.cost?.filamentType?.name ?? null,
        filamentWeight: null,
        printTimeHours: null,
        wasteRate: null,
        gram: toplamFilamentGrami(urun?.cost) || null,
        saat: urun?.cost?.printTimeHours ?? null,
        // Ürünün kendi paketlemesi (kutu/poşet dahil) ALINMAZ — stant paketlemesi listeden gelir.
        uretimMaliyeti: cozulen?.productionCost ?? 0,
        filamentMaliyeti: cozulen?.filamentCost ?? 0,
        maliyetBiliniyor: cozulen?.productionCostKnown ?? false,
      };
    }
    const tur = k.filamentTypeId ? turHaritasi.get(k.filamentTypeId) : undefined;
    const m = customUretimMaliyeti({
      filamentWeight: k.filamentWeight,
      costPerGram: tur?.costPerGram ?? 0,
      printTimeHours: k.printTimeHours,
      wasteRate: k.wasteRate,
      settings: ayarlar,
    });
    return {
      id: k.id,
      kaynak: "custom",
      productId: null,
      urunBulunamadi: false,
      ad: k.ad,
      imageUrl: k.imageUrl,
      urunFiyati: null,
      satisFiyati: k.satisFiyati,
      gerekenAdet: k.gerekenAdet,
      hazirAdet: k.hazirAdet,
      urunStok: null,
      filamentTypeId: k.filamentTypeId,
      filamentAdi: tur?.name ?? null,
      filamentWeight: k.filamentWeight,
      printTimeHours: k.printTimeHours,
      wasteRate: k.wasteRate,
      gram: k.filamentWeight,
      saat: k.printTimeHours,
      uretimMaliyeti: m.uretimMaliyeti,
      filamentMaliyeti: m.filamentMaliyeti,
      maliyetBiliniyor: m.biliniyor,
    };
  });

  return { yanit, ayarlar, filamentTurleri };
}

// ── Yazma ────────────────────────────────────────────────────────────────────

export async function listeOlustur(girdi: z.infer<typeof ListeOlusturSchema>) {
  return remotePrisma.hazirlikListesi.create({
    data: {
      ad: girdi.ad,
      posOrani: VARSAYILAN_POS_ORANI,
      paketlemeJson: JSON.stringify(VARSAYILAN_HAZIRLIK_PAKETLEME),
    },
    select: { id: true },
  });
}

export async function listeGuncelle(id: string, girdi: z.infer<typeof ListeGuncelleSchema>) {
  const { count } = await remotePrisma.hazirlikListesi.updateMany({
    where: { id },
    data: {
      ...(girdi.ad !== undefined ? { ad: girdi.ad } : {}),
      ...(girdi.posOrani !== undefined ? { posOrani: girdi.posOrani } : {}),
      ...(girdi.paketleme !== undefined ? { paketlemeJson: JSON.stringify(girdi.paketleme) } : {}),
      updatedAt: new Date(),
    },
  });
  if (count === 0) throw new HazirlikHatasi("Hazırlık listesi bulunamadı.", 404);
}

export async function listeSil(id: string) {
  await remotePrisma.stantSatis.deleteMany({ where: { listeId: id } });
  await remotePrisma.hazirlikKalemi.deleteMany({ where: { listeId: id } });
  await remotePrisma.hazirlikListesi.deleteMany({ where: { id } });
}

export async function kalemEkle(listeId: string, girdi: z.infer<typeof KalemEkleSchema>) {
  const liste = await remotePrisma.hazirlikListesi.findUnique({ where: { id: listeId }, select: { id: true } });
  if (!liste) throw new HazirlikHatasi("Hazırlık listesi bulunamadı.", 404);
  const son = await remotePrisma.hazirlikKalemi.findFirst({
    where: { listeId },
    orderBy: { sira: "desc" },
    select: { sira: true },
  });
  let sira = (son?.sira ?? 0) + 1;

  if ("custom" in girdi) {
    return remotePrisma.hazirlikKalemi.create({
      data: { listeId, ad: girdi.custom.ad, wasteRate: 0.1, sira },
      select: { id: true },
    });
  }

  // Zaten listede olan ürün ikinci kez eklenmez.
  const mevcut = await remotePrisma.hazirlikKalemi.findMany({
    where: { listeId, productId: { in: girdi.productIds } },
    select: { productId: true },
  });
  const varOlan = new Set(mevcut.map((m) => m.productId));
  const urunler = await prisma.product.findMany({
    where: { id: { in: girdi.productIds.filter((p) => !varOlan.has(p)) } },
    select: { id: true, name: true },
  });
  const urunAdi = new Map(urunler.map((u) => [u.id, u.name]));
  const yeni = girdi.productIds.filter((p) => !varOlan.has(p) && urunAdi.has(p));
  if (yeni.length) {
    await remotePrisma.hazirlikKalemi.createMany({
      // Ad yedek olarak saklanır: ürün sonradan silinirse satır yine tanınsın.
      data: yeni.map((productId) => ({ listeId, productId, ad: urunAdi.get(productId) ?? "", sira: sira++ })),
    });
  }
  return { eklenen: yeni.length, atlanan: girdi.productIds.length - yeni.length };
}

export async function kalemGuncelle(id: string, girdi: z.infer<typeof KalemGuncelleSchema>) {
  const kalem = await remotePrisma.hazirlikKalemi.findUnique({ where: { id }, select: { productId: true } });
  if (!kalem) throw new HazirlikHatasi("Satır bulunamadı.", 404);
  // Sistemdeki ürünün adı/fotoğrafı/maliyeti ürünün kendi kaydından gelir — burada değişmez.
  const yalnizCustom = ["ad", "imageUrl", "filamentTypeId", "filamentWeight", "printTimeHours", "wasteRate"] as const;
  if (kalem.productId && yalnizCustom.some((alan) => girdi[alan] !== undefined)) {
    throw new HazirlikHatasi("Sistemdeki ürünün bu alanı Ürünler sayfasından düzenlenir.");
  }
  const { beklenen, ...data } = girdi;
  const { count } = await remotePrisma.hazirlikKalemi.updateMany({
    where: { id, ...beklenen }, data: { ...data, updatedAt: new Date() },
  });
  if (!count) throw new HazirlikHatasi("Adetler başka bir cihazda değişti. Güncel listeyi kontrol et.", 409);
}

export async function kalemSil(id: string) {
  await remotePrisma.hazirlikKalemi.deleteMany({ where: { id } });
}
