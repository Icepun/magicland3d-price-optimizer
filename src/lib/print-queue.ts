/**
 * Baskı kuyruğu türetmesi — SAF mantık.
 *
 * NEDEN AYRI DOSYA: Next 16 rota dosyaları YALNIZ istek işleyicilerini dışa açabilir;
 * buradan dışa açılan bir sabit/tip/fonksiyon `next build` tip denetiminde patlar ve bunu
 * `tsc --noEmit` YAKALAMAZ (yalnız üretim derlemesi görür).
 */

import { satisHiziSatirlari } from "@/lib/satis-hizi-veri";
import { familyMemberIds } from "@/core/printers/printer-family";
import { prisma, remotePrisma } from "@/lib/prisma";
import { YAZICI_BAYAT_MS, yaziciDurumuGuncel } from "@/lib/panel-bugun";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { toplamFilamentGrami } from "@/core/filament-karisimi";
import {
  deriveSalesInsights,
} from "@/lib/planner-insights";
import {
  VARSAYILAN_KAPSAM_GUN,
  basilacakAdet,
  gunlukSatis,
  hedefStok,
  type HedefAyari,
  type HedefModu,
} from "@/core/planner-target";
/**
 * ÜRETİM PLANI → BASKI KUYRUĞU.
 *
 * Üretim Planı "hangi ürünün stoğu az" sorusunu cevaplıyordu; bu uç bir adım ötesini kurar:
 * eksik stoğu kapatacak baskılar HANGİ YAZICIDA basılabilir, o yazıcıda ne kadar sürer ve
 * yazıcı şu an meşgulse iş ne zaman biter.
 *
 * ⚠️ BURADA MALİYET/KÂR HESABI YOKTUR. `ProductCost.printTimeHours` ve `filamentWeight`
 * yalnızca OKUNUR; hiçbir tutar üretilmez, hiçbir değer yazılmaz. Filament de otomatik
 * DÜŞÜLMEZ — makaralarda kalan gram sadece "yeter mi?" sorusu için okunur.
 *
 * UYDURMA YOK: baskı süresi girilmemiş ürün için süre TAHMİN EDİLMEZ; iş kuyrukta kalır ama
 * "süre girilmemiş" olarak işaretlenir ve toplam süreye/bitiş saatine katılmaz.
 *
 * Uç UCUZ olmak zorunda (tüm sorgular süreç genelinde sıraya giriyor): sabit sayıda sorgu,
 * döngü içinde sorgu yok, sonuç kısa ömürlü önbellekte.
 */


/** Ürüne bağlı olmayan (özel) baskı dosyalarının sahte ürün kimliği — kuyruğa girmez. */
const CUSTOM_PRODUCT_ID = "__custom__";

/** Yazıcı durumu bu kadar eskiyse "bilinmiyor" sayılır — eski kalan süreyle bitiş saati uydurmayalım. */
export const SNAPSHOT_STALE_MS = YAZICI_BAYAT_MS;

/** Hedef stok ayarı okunamazsa kullanılan değer (Üretim Planı ekranıyla aynı). */
export const DEFAULT_TARGET_STOCK = 5;

const HOUR_MS = 3_600_000;

// ── Giriş satırları (hepsi DB'den okunan ham veri) ────────────────────────────────────────

export interface QueueProductRow {
  id: string;
  name: string;
  imageUrl: string | null;
  stock: number;
  /** Adet başına baskı süresi (saat) — ProductCost.printTimeHours. */
  printTimeHours: number | null;
  /** Adet başına filament (gram) — ProductCost.filamentWeight. */
  filamentWeight: number | null;
  /**
   * Bu ürün için hedef stok. Sabit modda hepsi aynı; talep modunda satış hızına göre
   * ürün ürün değişir ve satmayan üründe 0 olur (bkz. `@/core/planner-target`).
   */
  target: number;
}

export interface QueueModelFileRow {
  productId: string;
  printerConfigId: string;
}

export interface QueuePrinterRow {
  id: string;
  name: string;
  brand: string;
  accent: string | null;
}

export interface QueueSnapshotRow {
  printerConfigId: string;
  status: string;
  online: boolean;
  etaSec: number | null;
  productName: string | null;
  updatedAtMs: number;
}

// ── Çıkış ────────────────────────────────────────────────────────────────────────────────

export interface QueueJob {
  productId: string;
  name: string;
  imageUrl: string | null;
  stock: number;
  /** Hedefi doldurmak için gereken baskı adedi. */
  quantity: number;
  /** Adet başına süre (saat) — girilmemişse null. */
  hoursPerUnit: number | null;
  /** Adet başına filament (gram) — girilmemişse null. */
  gramsPerUnit: number | null;
  /** Tüm adetlerin toplam süresi — süre girilmemişse null. */
  totalHours: number | null;
  /** Tüm adetlerin toplam gramajı — gramaj girilmemişse null. */
  totalGrams: number | null;
  /** Bu ürünün baskı dosyası olan yazıcılar (yazıcı sırasına göre). */
  printerIds: string[];
}

export interface QueuePrinter {
  id: string;
  name: string;
  brand: string;
  accent: string | null;
  /** printing | paused | idle | finished | error | offline | unknown */
  status: string;
  online: boolean;
  snapshotAtMs: number | null;
  /** Şu an baskı yapıyor ya da duraklatılmış. */
  busy: boolean;
  /** Süren baskının kalan saniyesi (durum eskiyse/duraklatılmışsa null). */
  currentEtaSec: number | null;
  currentProductName: string | null;
  jobs: QueueJob[];
  /** Kuyruktaki bilinen sürelerin toplamı (saat). */
  queueHours: number;
  /** Kuyruktaki bilinen gramajların toplamı. */
  queueGrams: number;
  /** Süresi girilmemiş iş sayısı. */
  unknownTimeJobs: number;
  /** Tahmini bitiş (ISO) — süren baskının kalanı + kuyruk. Hesaplanamıyorsa null. */
  finishAt: string | null;
  /** Bitiş saati eksik bilgiyle hesaplandı mı (süresi girilmemiş iş var). */
  finishIsPartial: boolean;
}

export interface QueuePayload {
  targetStock: number;
  generatedAt: string;
  printers: QueuePrinter[];
  /** Hiçbir yazıcıda baskı dosyası olmayan işler — sessizce gizlenmez. */
  unassigned: QueueJob[];
  totals: {
    products: number;
    prints: number;
    hours: number;
    grams: number;
    unknownTimeJobs: number;
    unknownGramJobs: number;
  };
  filament: {
    neededGrams: number;
    remainingGrams: number;
    enough: boolean;
    spoolCount: number;
    /** Gramajı girilmemiş iş sayısı — "yeter" cevabı bu kadar eksik bilgiyle verildi. */
    unknownGramJobs: number;
  };
}

export interface QueueInput {
  products: QueueProductRow[];
  modelFiles: QueueModelFileRow[];
  printers: QueuePrinterRow[];
  snapshots: QueueSnapshotRow[];
  spoolRemainingGrams: number;
  spoolCount: number;
  targetStock: number;
  nowMs: number;
}

/** Sıfır ve geçersiz değerler "girilmemiş" sayılır — 0 saatlik baskı diye bir şey yok. */
function positive(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * İşleri yazıcılara dağıtır ve her yazıcının kuyruğunu kurar.
 *
 * Dağıtım kuralı: uzun iş önce, o an EN AZ yüklü yazıcıya. Yazıcının başlangıç yükü, süren
 * baskının kalan süresidir → meşgul yazıcı boştakinin önüne geçmez. Süresi girilmemiş işler
 * yükü değiştirmez (bilinmeyen süreyle denge kurulamaz), en sona bırakılır.
 */
export function buildPrintQueue(input: QueueInput): QueuePayload {
  const { targetStock, nowMs } = input;

  // 1) Ürün → basabilen yazıcılar. Kapalı/silinmiş yazıcının dosyası sayılmaz.
  const printerOrder = input.printers.map((p) => p.id);
  const printerIdSet = new Set(printerOrder);
  const printersOfProduct = new Map<string, Set<string>>();
  for (const file of input.modelFiles) {
    if (file.productId === CUSTOM_PRODUCT_ID) continue;
    if (!printerIdSet.has(file.printerConfigId)) continue;
    let set = printersOfProduct.get(file.productId);
    if (!set) {
      set = new Set<string>();
      printersOfProduct.set(file.productId, set);
    }
    set.add(file.printerConfigId);
  }

  // 2) İşler — hedefin altındaki her ürün için "kaç adet basılmalı".
  // Hedef ÜRÜN BAŞINA gelir: talep modunda satış hızına göre değişir, satmayan üründe 0'dır.
  const jobs: QueueJob[] = [];
  for (const product of input.products) {
    const quantity = basilacakAdet(product.target, product.stock);
    if (quantity <= 0) continue;
    const hoursPerUnit = positive(product.printTimeHours);
    const gramsPerUnit = positive(product.filamentWeight);
    const owned = printersOfProduct.get(product.id);
    jobs.push({
      productId: product.id,
      name: product.name,
      imageUrl: product.imageUrl ?? null,
      stock: product.stock,
      quantity,
      hoursPerUnit,
      gramsPerUnit,
      totalHours: hoursPerUnit == null ? null : hoursPerUnit * quantity,
      totalGrams: gramsPerUnit == null ? null : gramsPerUnit * quantity,
      printerIds: owned ? printerOrder.filter((id) => owned.has(id)) : [],
    });
  }

  // 3) Yazıcı durumları — eskimiş durum "bilinmiyor"dur.
  const snapshotById = new Map(input.snapshots.map((s) => [s.printerConfigId, s]));
  const liveById = new Map<
    string,
    { status: string; online: boolean; busy: boolean; etaSec: number | null; productName: string | null }
  >();
  for (const printer of input.printers) {
    const snap = snapshotById.get(printer.id);
    const stale = snap == null || !yaziciDurumuGuncel(snap.updatedAtMs, nowMs);
    const status = stale ? "unknown" : snap.status;
    const online = !stale && snap.online && status !== "offline";
    // Duraklatılmış baskının kalan süresi işlemiyor → o rakamla bitiş saati hesaplanamaz.
    const etaSec =
      !stale && online && snap.status === "printing" && snap.etaSec != null && Number.isFinite(snap.etaSec)
        ? positive(Math.round(snap.etaSec - Math.max(0, nowMs - snap.updatedAtMs) / 1000))
        : null;
    liveById.set(printer.id, {
      status,
      online,
      busy: online && (snap?.status === "printing" || snap?.status === "paused"),
      etaSec,
      productName: online ? (snap?.productName ?? null) : null,
    });
  }

  // 4) Dağıtım — uzun iş önce; süresi bilinmeyenler en sona (yük hesabına giremezler).
  const ordered = [...jobs].sort((a, b) => {
    const ah = a.totalHours;
    const bh = b.totalHours;
    if (ah != null && bh != null && ah !== bh) return bh - ah;
    if (ah != null && bh == null) return -1;
    if (ah == null && bh != null) return 1;
    if (a.quantity !== b.quantity) return b.quantity - a.quantity;
    return a.productId.localeCompare(b.productId);
  });

  // Boş ve bitiş süresi bilinen yazıcıları kendi aralarında yükle dengele.
  // Belirsiz bir bekleme süresini sıfır kabul edip işi duran makineye yönlendirme.
  const load = new Map<string, number>();
  const oncelik = new Map<string, number>();
  for (const printer of input.printers) {
    const live = liveById.get(printer.id);
    const planlanabilir = live?.online && (live.status === "idle" || live.etaSec != null);
    oncelik.set(printer.id, planlanabilir ? 0 : live?.online && live.status === "finished" ? 1 : 2);
    load.set(printer.id, (live?.etaSec ?? 0) / 3600);
  }
  const assigned = new Map<string, QueueJob[]>();
  const unassigned: QueueJob[] = [];
  for (const job of ordered) {
    if (job.printerIds.length === 0) {
      unassigned.push(job);
      continue;
    }
    let best = job.printerIds[0];
    for (const id of job.printerIds) {
      const fark = oncelik.get(id)! - oncelik.get(best)!;
      if (fark < 0 || (fark === 0 && load.get(id)! < load.get(best)!)) best = id;
    }
    const list = assigned.get(best);
    if (list) list.push(job);
    else assigned.set(best, [job]);
    load.set(best, (load.get(best) ?? 0) + (job.totalHours ?? 0));
  }

  // 5) Yazıcı kartları.
  const printers: QueuePrinter[] = input.printers.map((printer) => {
    const list = assigned.get(printer.id) ?? [];
    const live = liveById.get(printer.id);
    let queueHours = 0;
    let queueGrams = 0;
    let unknownTimeJobs = 0;
    for (const job of list) {
      if (job.totalHours == null) unknownTimeJobs += 1;
      else queueHours += job.totalHours;
      if (job.totalGrams != null) queueGrams += job.totalGrams;
    }
    const finishable = list.length > 0 && queueHours > 0;
    return {
      id: printer.id,
      name: printer.name,
      brand: printer.brand,
      accent: printer.accent,
      status: live?.status ?? "unknown",
      online: live?.online ?? false,
      snapshotAtMs: snapshotById.get(printer.id)?.updatedAtMs ?? null,
      busy: live?.busy ?? false,
      currentEtaSec: live?.etaSec ?? null,
      currentProductName: live?.productName ?? null,
      jobs: list,
      queueHours,
      queueGrams,
      unknownTimeJobs,
      finishAt: finishable
        ? new Date(nowMs + (live?.etaSec ?? 0) * 1000 + queueHours * HOUR_MS).toISOString()
        : null,
      finishIsPartial: finishable && (unknownTimeJobs > 0 || oncelik.get(printer.id) !== 0),
    };
  });

  // 6) Toplamlar + filament yeterliliği (otomatik düşüm YOK, yalnız karşılaştırma).
  let prints = 0;
  let hours = 0;
  let grams = 0;
  let unknownTimeJobs = 0;
  let unknownGramJobs = 0;
  for (const job of jobs) {
    prints += job.quantity;
    if (job.totalHours == null) unknownTimeJobs += 1;
    else hours += job.totalHours;
    if (job.totalGrams == null) unknownGramJobs += 1;
    else grams += job.totalGrams;
  }

  return {
    targetStock,
    generatedAt: new Date(nowMs).toISOString(),
    printers,
    unassigned,
    totals: { products: jobs.length, prints, hours, grams, unknownTimeJobs, unknownGramJobs },
    filament: {
      neededGrams: grams,
      remainingGrams: input.spoolRemainingGrams,
      enough: input.spoolRemainingGrams >= grams,
      spoolCount: input.spoolCount,
      unknownGramJobs,
    },
  };
}

/** İstenen hedef stok — geçersizse ayardan, o da yoksa varsayılandan. */
export function parseTarget(raw: string | null): number | null {
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 1) return null;
  return Math.min(999, Math.floor(value));
}

async function readTargetSetting(): Promise<number> {
  const row = await prisma.appSetting.findUnique({ where: { key: "plannerTargetStock" } });
  const parsed = parseTarget(row?.value ?? null);
  return parsed ?? DEFAULT_TARGET_STOCK;
}

/**
 * Ürün başına GÜNLÜK satış adedi — talep modunun girdisi.
 *
 * Okuma ve hesap Üretim Planı'nın satış hızı ucuyla AYNI (`satisHiziSatirlari` +
 * `deriveSalesInsights`): manuel siparişler dahil, iptal hariç, pay ile payda aynı dönem.
 * Eskiden burada ayrı bir SQL vardı ve manuel satışları görmüyordu (denetim, 23 Kas 2026).
 */
async function readGunlukSatis(taze: boolean): Promise<{ gunluk: Map<string, number>; hazir: boolean }> {
  const now = Date.now();
  const { satirlar, kapsamBaslangicMs } = await satisHiziSatirlari(now, taze);
  const ozet = deriveSalesInsights(satirlar, kapsamBaslangicMs, now);
  const gunluk = new Map<string, number>();
  for (const item of ozet.items) gunluk.set(item.productId, gunlukSatis(item.soldInWindow, ozet.measuredDays));
  return { gunluk, hazir: ozet.ready };
}

export async function computeQueue(
  target: number | null,
  hedefAyari?: { mod: HedefModu; kapsamGun: number },
  taze = false
): Promise<QueuePayload> {
  await ensureRuntimeSchema();
  const targetStock = target ?? (await readTargetSetting());
  const ayar: HedefAyari = {
    mod: hedefAyari?.mod ?? "sabit",
    tavan: targetStock,
    kapsamGun: hedefAyari?.kapsamGun ?? VARSAYILAN_KAPSAM_GUN,
  };

  // Talep modunda ürün başına hedef satış hızından çıkar → hız verisi gerekli.
  // Sabit modda okumaya GEREK YOK: uzak veritabanında her sorgu sıraya girdiği için
  // gereksiz bir tur, sayfanın açılışına doğrudan gecikme olarak yansırdı.
  const [products, modelFiles, printers, snapshots, spools, hiz] = await Promise.all([
    prisma.product.findMany({
      // "Sipariş üzerine üretilir" ürünler stok tutmaz → plana girmez (Üretim Planı ile aynı kural).
      // Süzgeç TAVANA göre: talep modunda ürün başına hedef daha düşük olabilir, fazlası
      // aşağıda `basilacakAdet` ile elenir. Tavanın üstündeki stok her hâlükârda yeterlidir.
      where: { isActive: true, hidden: false, madeToOrder: false, stock: { lt: targetStock } },
      select: {
        id: true,
        name: true,
        imageUrl: true,
        stock: true,
        cost: { select: { printTimeHours: true, filamentWeight: true, ekFilamentlerJson: true } },
      },
    }),
    prisma.productModelFile.findMany({
      select: { productId: true, printerConfigId: true },
    }),
    // TÜM yazıcılar (kapalılar dahil): aile eşlemesi için. Kuyruk yalnız açık olanlara kurulur.
    prisma.printerConfig.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true, name: true, brand: true, accent: true, type: true, model: true, enabled: true },
    }),
    // Relay güncel durumu doğrudan Turso'ya yazar. Replica açılıştan beri eski kalabilir.
    remotePrisma.printerSnapshot.findMany({
      select: {
        printerConfigId: true,
        status: true,
        online: true,
        etaSec: true,
        productName: true,
        updatedAt: true,
      },
    }),
    remotePrisma.filamentSpool.aggregate({
      where: { isActive: true },
      _sum: { remainingGrams: true },
      _count: true,
    }),
    ayar.mod === "talep" ? readGunlukSatis(taze) : null,
  ]);
  if (hiz && !hiz.hazir) ayar.mod = "sabit";

  // Aynı yazıcıdaki her dosya için marka ve modeli yeniden karşılaştırma.
  const uyumlu = new Map(printers.map(p => [p.id, familyMemberIds(printers, p.id)]));
  const gerekli = new Set(products.map(p => p.id));
  const aileDosyalari = modelFiles.flatMap(f => gerekli.has(f.productId)
    ? (uyumlu.get(f.printerConfigId) ?? []).map(printerConfigId => ({ productId: f.productId, printerConfigId }))
    : []);
  const acikYazicilar = printers
    .filter((p) => p.enabled)
    .map((p) => ({ id: p.id, name: p.name, brand: p.brand, accent: p.accent }));

  return buildPrintQueue({
    products: products.map((p) => ({
      id: p.id,
      name: p.name,
      imageUrl: p.imageUrl,
      stock: p.stock,
      printTimeHours: p.cost?.printTimeHours ?? null,
      // Çoklu filamentli üründe ana + ek filamentlerin toplamı.
      filamentWeight: p.cost ? toplamFilamentGrami(p.cost) || p.cost.filamentWeight : null,
      target: hedefStok(ayar, hiz?.gunluk.get(p.id) ?? 0),
    })),
    modelFiles: aileDosyalari,
    printers: acikYazicilar,
    snapshots: snapshots.map((s) => ({
      printerConfigId: s.printerConfigId,
      status: s.status,
      online: s.online,
      etaSec: s.etaSec,
      productName: s.productName,
      updatedAtMs: s.updatedAt.getTime(),
    })),
    spoolRemainingGrams: spools._sum.remainingGrams ?? 0,
    spoolCount: spools._count,
    targetStock,
    nowMs: Date.now(),
  });
}
