import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { bustProductCaches, bustProductViewCaches, bustProfitInputCaches, bustStockCaches } from "@/lib/cache-busting";
import { cleanupProductOrphans } from "@/lib/orphan-cleanup";
import { shopifyVaryantlari, yoksayilanlariGuncelle } from "@/lib/shopify-katalog-sunucu";
import { productPatchAffectsProfit } from "@/lib/pricing-inputs";
import { detayliMaliyetOnbellegi, maliyetGirdileriniOku, maliyetGovdesiniKolonlaraCevir } from "@/lib/product-cost-cache";
import { expectedCostInput, maliyetCakisti, productCostInput } from "@/lib/product-cost-input";
import { maliyetAlanlari, type MaliyetDurumu } from "@/core/cost-snapshot";
import { jsonError } from "@/lib/api-error";
import { toDbDate } from "@/lib/sqlite-date";
import { batchWriteReturning } from "@/lib/libsql-batch";
import { ayniStokIstegi, stokCakisti, stokYazma, type StokKaydi } from "@/core/stock-sync";
import { takmaAdYaz } from "@/core/product-alias";
import { z } from "zod";

const UpdateProductSchema = z.object({
  name: z.string().min(1).optional(),
  // Barkod elle düzeltilebilir: Shopify'da gerçek barkod yoksa "shopify-variant-X" fallback'i
  // yazılır; kullanıcı gerçek (Trendyol/HB ile ortak) barkodu girince siparişler eşleşir.
  barcode: z.string().trim().min(1).max(120).optional(),
  // Kısa takma ad — listede gösterilir + aramada kullanılır. Boş gönderilirse temizlenir.
  alias: z.string().max(80).nullable().optional(),
  categoryName: z.string().min(1).optional(),
  currentSalePrice: z.number().positive().optional(),
  listPrice: z.number().positive().nullable().optional(),
  stock: z.number().int().min(0, "Stok eksi olamaz").optional(),
  // Desi 0 GEÇERLİDİR: çok küçük ürünlerde bilerek girilir. `positive()` olduğu sürece 0 gönderen
  // her istek komple reddediliyor, formdaki diğer alanlar da kaydedilmiyordu.
  desi: z.number().min(0, "Desi eksi olamaz").nullable().optional(),
  weight: z.number().positive("Ağırlık 0'dan büyük olmalı").nullable().optional(),
  // Görsel: elle URL yapıştırma / kaldırma. imageManual=true → sync (Yenile) ezmez.
  imageUrl: z.string().trim().max(2000).nullable().optional(),
  imageManual: z.boolean().optional(),
  isActive: z.boolean().optional(),
  hidden: z.boolean().optional(),
  madeToOrder: z.boolean().optional(),
  variantGroupId: z.string().nullable().optional(),
  variantLabel: z.string().nullable().optional(),
  cost: productCostInput.optional(),
  expectedCost: expectedCostInput.optional(),
  expectedPrice: z.number().optional(),
});

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureRuntimeSchema();

  const { id } = await params;
  // PARALEL okuma. Eskiden tek `findUnique({ include })` idi; Prisma bunu ilişki başına AYRI
  // sorgulara bölüyor ve uzak HTTP veritabanında bunlar SIRAYLA gidiyordu (~5 × 100 ms): uç her
  // açılışta 0,5–1,2 sn sürüyordu (9 Eki 2026 ölçümü). Şimdi iki tur: ürün + maliyet + ilanlar
  // birlikte, sonra (varsa) varyant grubu ve üyeleri birlikte. Gövde biçimi AYNI.
  // cost: sadece skaler kolonlar (filamentTypeId dahil) — filamentType JOIN'i sayfada
  // kullanılmıyor (filament maliyeti ayrı ["filament-types"] sorgusundan çözülüyor).
  // priceHistory yok — detay sayfası onu okumuyor (ayrı PriceHistoryCard kendi çeker).
  const [product, cost, listings] = await Promise.all([
    prisma.product.findUnique({ where: { id } }),
    prisma.productCost.findUnique({ where: { productId: id } }),
    prisma.listing.findMany({ where: { productId: id }, orderBy: { platform: "asc" } }),
  ]);

  if (!product) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const variantGroup = product.variantGroupId
    ? await Promise.all([
        prisma.variantGroup.findUnique({
          where: { id: product.variantGroupId },
          select: { id: true, name: true, shareModels: true },
        }),
        prisma.product.findMany({
          where: { variantGroupId: product.variantGroupId },
          select: { id: true, name: true, variantLabel: true, imageUrl: true, stock: true, currentSalePrice: true,
            desi: true, cost: { select: maliyetAlanlari } },
          orderBy: [{ variantLabel: "asc" }, { name: "asc" }],
        }),
      ]).then(([grup, products]) => (grup ? { ...grup, products } : null))
    : null;
  return NextResponse.json({ ...product, cost, listings, variantGroup });
}

export async function PATCH(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> }
) {
  try {
    return await patchProduct(req, ctx);
  } catch (error) {
    // Doğrulamaya takılan istek eskiden gövdesiz 500 dönüyordu: kullanıcı sebebini göremiyor,
    // formdaki hiçbir alanın kaydedilmediğini de anlamıyordu. Artık KISA bir cümle + 400 döner.
    return jsonError(error);
  }
}

async function patchProduct(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureRuntimeSchema();

  const { id } = await params;
  const body = await req.json();

  // Yeni stok yazıcısı bir kullanıcı işlemi için tüm denemelerde aynı kimliği gönderir.
  // Kimlikli istekler yalnız stok içerebilir. Genel ürün düzenleme yolunu etkilemez.
  if (body && typeof body === "object" && "operationId" in body) {
    const { operationId, ...istek } = z.union([
      z.object({ operationId: z.string().uuid(), stockDelta: z.number().int().min(-1_000_000).max(1_000_000) }).strict(),
      z.object({
        operationId: z.string().uuid(),
        stock: z.number().int().min(0).max(2_147_483_647),
        expectedStock: z.number().int().min(0).max(2_147_483_647).optional(),
      }).strict(),
    ]).parse(body);
    const islemler = stokYazma(id, operationId, istek);
    let rows = await batchWriteReturning<StokKaydi>(islemler);
    if (rows == null) {
      const [ekle, yaz, bitir, oku] = islemler;
      const sonuc = await prisma.$transaction([
        prisma.$executeRawUnsafe(ekle.sql, ...ekle.args),
        prisma.$executeRawUnsafe(yaz.sql, ...yaz.args),
        prisma.$executeRawUnsafe(bitir.sql, ...bitir.args),
        prisma.$queryRawUnsafe<StokKaydi[]>(oku.sql, ...oku.args),
      ]);
      rows = sonuc[3];
    }
    const kayit = rows[0];
    if (!kayit) return NextResponse.json({ error: "Ürün bulunamadı" }, { status: 404 });
    if (stokCakisti(kayit)) {
      bustStockCaches();
      return NextResponse.json({
        id, operationId, code: "STOCK_CONFLICT", stock: Number(kayit.stock),
        error: "Stok düzenleme sırasında değişti. Güncel adedi kontrol et.",
      }, { status: 409 });
    }
    if (!ayniStokIstegi(kayit, istek)) {
      return NextResponse.json({ error: "Bu işlem kimliği daha önce başka bir değişiklik için kullanıldı." }, { status: 409 });
    }
    bustStockCaches();
    return NextResponse.json({ id, operationId, stock: Number(kayit.stock) });
  }

  if (body && typeof body === "object" && "expectedStock" in body) {
    return NextResponse.json({ error: "Stok işlem kimliği eksik." }, { status: 400 });
  }
  if (body && typeof body === "object" && "expectedAlias" in body) {
    const { alias, expectedAlias } = z.object({
      alias: z.string().trim().max(80).nullable(),
      expectedAlias: z.string().nullable(),
    }).strict().parse(body);
    const ifadeler = takmaAdYaz(id, alias, expectedAlias);
    type Satir = { alias: string | null };
    let rows = await batchWriteReturning<Satir>(ifadeler);
    if (rows === null) {
      const [yaz, oku] = ifadeler;
      const sonuc = await prisma.$transaction([
        prisma.$executeRawUnsafe(yaz.sql, ...yaz.args),
        prisma.$queryRawUnsafe<Satir[]>(oku.sql, ...oku.args),
      ]);
      rows = sonuc[1];
    }
    if (!rows[0]) return NextResponse.json({ error: "Ürün bulunamadı" }, { status: 404 });
    bustProductViewCaches();
    const guncel = rows[0].alias || null;
    if (guncel !== (alias || null)) {
      return NextResponse.json({
        code: "ALIAS_CONFLICT", alias: guncel, error: "Takma ad başka bir yerde değişti. Güncel değer gösteriliyor.",
      }, { status: 409 });
    }
    return NextResponse.json({ ok: true, alias: guncel });
  }

  // ATOMİK STOK FARKI (+/- düğmeleri) — telefonla AYNI yöntem: `stock = MAX(0, stock + fark)`.
  // Mutlak değer yazmak, sayfa açıkken telefonda yapılan değişikliği eziyordu (masaüstünde +1 →
  // "eski stok + 1"; telefonun −1'i kaybolur — denetim, 23 Kas 2026). Yanıt güncel stoğu döner.
  if (body && typeof body === "object" && "stockDelta" in body) {
    const fark = Number((body as { stockDelta: unknown }).stockDelta);
    if (!Number.isInteger(fark) || Math.abs(fark) > 1_000_000) {
      return NextResponse.json({ error: "Geçersiz stok değişimi" }, { status: 400 });
    }
    await prisma.$executeRawUnsafe(
      `UPDATE "Product" SET "stock" = MAX(0, COALESCE("stock", 0) + ?), "updatedAt" = ? WHERE "id" = ?`,
      fark,
      toDbDate(new Date()),
      id
    );
    const satir = await prisma.product.findUnique({ where: { id }, select: { stock: true } });
    if (!satir) return NextResponse.json({ error: "Ürün bulunamadı" }, { status: 404 });
    bustStockCaches();
    return NextResponse.json({ id, stock: satir.stock });
  }

  const { cost, expectedCost, expectedPrice, ...productData } = UpdateProductSchema.parse(body);
  if ((expectedCost && (!cost || expectedCost.id !== id)) ||
      (expectedPrice !== undefined && productData.currentSalePrice === undefined)) {
    return NextResponse.json({ error: "Başlangıç bilgisi ürünle veya işlemle eşleşmiyor." }, { status: 400 });
  }

  // Boş takma ad → null (DB'de tutarlı). Barkod trim'lendi (şemada).
  if (typeof productData.alias === "string") {
    productData.alias = productData.alias.trim() || null;
  }

  // Görsel elle ayarlanıyorsa (URL set/temizle) ve imageManual açıkça verilmemişse:
  // dolu URL → manuel (sync ezmesin); boş/null → otomatik (sync yeniden doldurabilsin).
  if (productData.imageUrl !== undefined) {
    productData.imageUrl = productData.imageUrl || null;
    if (productData.imageManual === undefined) {
      productData.imageManual = !!productData.imageUrl;
    }
  }

  const kolonlar = cost && maliyetGovdesiniKolonlaraCevir(cost);
  const girdiler = cost?.costMode === "detailed" ? await maliyetGirdileriniOku() : null;
  let prevGroupId: string | null = null;
  let saved: MaliyetDurumu | undefined;
  try {
    if (kolonlar || productData.currentSalePrice !== undefined || productData.variantGroupId !== undefined) {
      // Fiyatın eski değeri ve kısmi maliyet hesabının girdileri yazımla aynı işlemde okunur.
      const result = await prisma.$transaction(async tx => {
        const before = await tx.product.findUnique({
          where: { id }, select: {
            id: true, desi: true, currentSalePrice: true, variantGroupId: true,
            cost: kolonlar ? { select: maliyetAlanlari } : false,
          },
        });
        if (!before) return 404;
        prevGroupId = before.variantGroupId;
        const fiyat = productData.currentSalePrice;
        if (expectedPrice !== undefined && before.currentSalePrice !== expectedPrice && before.currentSalePrice !== fiyat) return 409;
        if (expectedCost && kolonlar && maliyetCakisti(expectedCost, before, kolonlar, productData.desi)) return 409;
        const updated = await tx.product.update({ where: { id }, data: productData, select: { desi: true } });
        if (fiyat !== undefined && fiyat !== before.currentSalePrice) {
          await tx.priceHistory.create({
            data: { productId: id, oldPrice: before.currentSalePrice, newPrice: fiyat, changeSource: "manual" },
            select: { id: true },
          });
        }
        if (kolonlar) {
          const finalCost = girdiler
            ? { ...kolonlar, ...detayliMaliyetOnbellegi({ ...before.cost, ...kolonlar }, girdiler.settings, girdiler.fiyatlar) }
            : kolonlar;
          const yazilan = await tx.productCost.upsert({
            where: { productId: id }, create: { productId: id, ...finalCost }, update: finalCost,
            select: maliyetAlanlari,
          });
          if (expectedCost) saved = { id, desi: updated.desi, cost: yazilan };
        }
        return 200;
      });
      if (result === 404) return NextResponse.json({ error: "Ürün bulunamadı." }, { status: 404 });
      if (result === 409) {
        bustProfitInputCaches();
        return NextResponse.json({ error: "Maliyet, desi veya fiyat başka bir yerde değişti. Güncel ürünü kontrol et." }, { status: 409 });
      }
    } else {
      await prisma.product.update({ where: { id }, data: productData, select: { id: true } });
    }
  } catch (e) {
    if (productData.barcode && (e as { code?: string })?.code === "P2002") {
      return NextResponse.json({ error: "Bu barkod başka bir üründe kullanılıyor." }, { status: 409 });
    }
    throw e;
  }

  if (productData.variantGroupId !== undefined && prevGroupId && prevGroupId !== productData.variantGroupId) {
    await prisma.variantGroup.deleteMany({
      where: { id: prevGroupId, products: { none: {} } },
    }).catch(() => {});
  }

  // Caller'lar yanıt gövdesini kullanmıyor (optimistic cache + refetch yok) → tam ürünü
  // serileştirme; yalnızca onay dön.
  // Yalnız sipariş kârını/eşleşmesini etkileyen alanlar (maliyet/barkod/kategori/desi/ad)
  // değişince pahalı orders önbelleğini düş. Görsel/takma ad/stok/varyant/gizli gibi alanlar
  // kâr gövdesine girmediğinden önbelleği KORUR.
  if (productPatchAffectsProfit({ ...productData, cost })) {
    bustProfitInputCaches({
      matchKeysChanged: productData.name !== undefined || productData.barcode !== undefined,
      inventoryChanged: productData.stock !== undefined || productData.madeToOrder !== undefined ||
        productData.hidden !== undefined || productData.isActive !== undefined || productData.name !== undefined,
    });
  } else if (cost === undefined && Object.keys(productData).every((k) => k === "stock")) {
    // En sık yazma: Ürünler'deki stok +/-. Model kütüphanesi düşmez, Panel/Ürünler arkada dolar.
    bustStockCaches();
  } else {
    // Kâra girmeyen alanlar (stok, gizli, takma ad, görsel) yine de listede ve Panel
    // sayaçlarında görünüyor → o iki gövde tazelenmeli, pahalı sipariş gövdesi KORUNUR.
    bustProductViewCaches();
  }
  return NextResponse.json({ ok: true, saved });
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  await ensureRuntimeSchema();

  const { id } = await params;
  // Silinen ürünün Shopify ürünü "Shopify'dan Ekle" listesinde yeniden belirmesin → gizlenenlere
  // düşer (oradan geri alınabilir). Kimlik silmeden ÖNCE okunmalı (ilan ürünle birlikte gidiyor).
  const shopifyVaryantIdleri = await shopifyVaryantlari([id]).catch(() => [] as string[]);
  // Silmeden önce grup bilgisini al — silince grup boş kalırsa grubu da temizle.
  const existing = await prisma.product.findUnique({
    where: { id },
    select: { variantGroupId: true },
  });
  // Ürün satırı zaten yoksa (yarıda kalmış bir silme tekrar deneniyorsa) hata verme —
  // asıl önemli olan bağlı satırların temizlenmesi, o yüzden aşağısı yine çalışsın.
  await prisma.product.delete({ where: { id } }).catch((e: unknown) => {
    if ((e as { code?: string })?.code === "P2025") return null;
    throw e;
  });
  // Bulut tablolarında silme zinciri yok → bağlı satırları açıkça temizle, yoksa yedek
  // geri yüklemesi yetim satırlar yüzünden hataya düşüyor.
  await cleanupProductOrphans([id]);

  if (existing?.variantGroupId) {
    const remaining = await prisma.product.count({
      where: { variantGroupId: existing.variantGroupId },
    });
    if (remaining === 0) {
      await prisma.variantGroup.delete({ where: { id: existing.variantGroupId } }).catch(() => {});
    }
  }
  await yoksayilanlariGuncelle(shopifyVaryantIdleri, []).catch(() => {});
  bustProductCaches(); // silinen ürün listeden, Panel sayaçlarından ve ad indeksinden düşsün
  return NextResponse.json({ ok: true });
}
