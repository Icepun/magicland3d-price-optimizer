import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { getR2Config, getObjectBytesWithProgress, type R2Config } from "@/lib/r2";
import { verifyPrintFile } from "@/lib/print-download";
import { moonrakerUploadAndPrint, moonrakerStartExisting, moonrakerFileSize, moonrakerBaslangictaAtla, fetchMoonrakerSlots } from "@/core/printers/moonraker";
import { yuklenenBoyutOku, yuklenenBoyutYaz } from "@/lib/yuklenen-boyut";
import { kafaEslesmesiYaz } from "@/lib/kafa-eslesmesi";
import { bitincePlaniYaz } from "@/lib/bitince-bosalt";
import { bambuUploadAndPrint, bambuStartExisting, bambuRemoteFileSize, getBambuStatus, getBambuAmsDurumu, bambuRaporBekle, bambuBaslangictaAtla, bambuBitisBeklemesiMs } from "@/core/printers/bambu";
import { bambuBaslangicTeyidi, type BaslatmaOncesi } from "@/core/printers/bambu-baslatma";
import { secilmeyenParcalariBosalt } from "@/core/printers/bambu-bosaltma";
import { amsKarari } from "@/core/printers/ams-karari";
import { readModelColors, is3mfSliced, readBambuPrintMeta, readModelMeta } from "@/core/printers/model-colors";
import { tryAcquirePrintLock, releasePrintLock } from "@/core/printers/print-lock";
import { bumpBambuStatusOnly, bumpMoonrakerStatusOnly, invalidatePrintFileMatches } from "@/core/printers/status-cache";
import { buildSignedUploadName } from "@/lib/print-file-signature";
import { sameFamily } from "@/core/printers/printer-family";
import { baskiAktarimiBaslat } from "@/lib/print-transfer";
import { PrintTrace, UnconfirmedPrintStart } from "@/core/printers/print-start";
import { gorselKaydet, gorselVarMi } from "@/lib/model-gorseli";
import { isU1, GcodeError } from "@/core/printers/u1-gcode";
import { takePreparedParts } from "@/lib/prepared-parts";
import { kopyaAdi, tablaKontrolunuAtla, u1KopyaHazirla } from "@/core/printers/u1-dosya-yaz";
import { bambuModel } from "@/core/printers/bambu-selection";
import { rememberBambuSelection } from "@/lib/bambu-parts";

export const dynamic = "force-dynamic";

function cachedColors(json: string) {
  try {
    const info = JSON.parse(json) as ReturnType<typeof readModelColors>;
    return Array.isArray(info?.colors) && info.colors.every(c => Number.isInteger(c?.index) && c.index >= 0) ? info : null;
  } catch { return null; }
}

function cachedPlate(json: string) {
  try {
    const plate = JSON.parse(json) as ReturnType<typeof readBambuPrintMeta>;
    if (!Number.isSafeInteger(plate?.filamentCount) || plate.filamentCount < 0 || plate.filamentCount > 256 ||
        (plate.plateParam != null && typeof plate.plateParam !== "string")) return null;
    return plate;
  } catch { return null; }
}

function cachedBambuMeta(colorsJson: string, plateJson: string) {
  const info = cachedColors(colorsJson);
  const plate = cachedPlate(plateJson);
  return info && plate ? { colors: info.colors, plate } : null;
}

/*
 * Yükleme adına içerik kimliği gömülür: "gövde.gcode" + md5 → "gövde-a1b2c3d4e5.gcode"
 * (`buildSignedUploadName`). İki işi birden görür:
 *   1) Yazıcıda bu ad + AYNI bayt boyutu görülürse dosya KESİN aynı içeriktir → indirme +
 *      yükleme atlanır. İsim benzerliği tahmini DEĞİLDİR.
 *   2) Baskı sürerken kartta gösterilecek modeli doğrular (bkz. api/printers/[id]/print-model) —
 *      aynı adla yeniden dilimlenmiş dosyalarda yanlış model gösterilmesini engeller.
 * Bu yüzden imza SİLİNMEZ. Ad üretimi ile ayrıştırma tek modülde (lib/print-file-signature)
 * durur ki biçim ikiye ayrılmasın.
 */

/**
 * Modeli yazıcıya yükle + baskıyı başlat. Yanıt = NDJSON akışı (satır satır ilerleme):
 *   {stage:"download",pct} · {stage:"status"} · {stage:"pack",pct} (yalnız U1: sıkıştırma) ·
 *   {stage:"settle",kalanSn} (önceki baskı az önce bitti) · {stage:"upload",pct[,cached]} · {stage:"start"} · {stage:"confirm"} ·
 *   {stage:"parts"} (seçilen parçalar iptal ediliyor) · {stage:"warn",message} (baskıyı durdurmayan
 *   uyarı) · {stage:"done"} · {stage:"error",message}
 *
 * YENİDEN KULLANIM: dosya daha önce bu yazıcıya (içerik-hash'li adla) yüklendiyse ve boyut
 * birebir tutuyorsa R2 indirmesi + yükleme tamamen atlanır → saniyeler içinde başlar.
 * R2 indirmesi + doğrulama AKIŞ İÇİNDE koşar; dosya metası (renkler/dilim/plaka) kalıcıysa
 * dosya hiç parse edilmez.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params; // modelFileId
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Baskı seçenekleri okunamadı." }, { status: 400 });
    }
    const optimized = Object.hasOwn(body, "preparedToken");
    const amsMapping: number[] | undefined = Array.isArray(body?.amsMapping)
      ? body.amsMapping.map((n: unknown) => Number(n))
      : undefined;
    const useAms: boolean | undefined = typeof body?.useAms === "boolean" ? body.useAms : undefined;
    const prefsRaw = body?.prefs && typeof body.prefs === "object" ? body.prefs : {};
    const prefs = { timelapse: !!prefsRaw.timelapse, bedLeveling: !!prefsRaw.bedLeveling, flowCali: !!prefsRaw.flowCali };
    // Başlatırken "basılmasın" denen parçalar (yazıcının göreceği adlar/kimlikler — api/models/[id]/parts).
    const skipParts: string[] = Array.isArray(body?.skipParts)
      ? (body.skipParts as unknown[])
          .filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 300)
          .slice(0, 300)
      : [];
    /** "Tablayı temizledim": yalnız bu baskıda boş tabla kontrolü atlanır (U1). */
    const tablaTemiz = prefsRaw.tablaTemiz === true;
    const bitinceBosalt: number[] = Array.isArray(prefsRaw.bitinceBosalt)
      ? prefsRaw.bitinceBosalt.filter((k: unknown): k is number => typeof k === "number" && Number.isInteger(k) && k >= 0 && k <= 3) : [];
    const atlaIdleri = skipParts.map(Number).filter((n) => Number.isInteger(n) && n > 0);

    const mf = await prisma.productModelFile.findUnique({ where: { id } });
    if (!mf) return NextResponse.json({ error: "Model dosyası bulunamadı" }, { status: 404 });
    // HEDEF YAZICI: dosya hangi yazıcı için yüklendiyse o; ama aynı AİLEDEN (aynı marka + model)
    // başka bir yazıcıya da gönderilebilir — iki U1 aynı dosyayı basar (core/printers/printer-family).
    const hedefId =
      typeof body?.printerId === "string" && body.printerId ? String(body.printerId) : mf.printerConfigId;
    const printer = await prisma.printerConfig.findUnique({ where: { id: hedefId } });
    if (!printer) return NextResponse.json({ error: "Bağlı yazıcı bulunamadı" }, { status: 404 });
    if (!printer.enabled) return NextResponse.json({ error: "Yazıcı devre dışı." }, { status: 409 });
    if (hedefId !== mf.printerConfigId) {
      const kaynak = await prisma.printerConfig.findUnique({
        where: { id: mf.printerConfigId },
        select: { id: true, type: true, brand: true, model: true },
      });
      if (!kaynak || !sameFamily(kaynak, printer)) {
        return NextResponse.json({ error: "Bu dosya bu yazıcı için hazırlanmamış." }, { status: 400 });
      }
    }
    if (printer.type === "bambu" && (!printer.accessCode || !printer.serial)) {
      return NextResponse.json({ error: "Bambu erişim kodu veya seri numarası eksik (Yönet)." }, { status: 400 });
    }

    // Hızlı ön kontroller (dosyasız) — akış öncesi net 4xx.
    let r2cfg: R2Config | null = null;
    const model = mf.fileType === "3mf" ? bambuModel(printer) : undefined;
    if (optimized) {
      const external = model && useAms === false && body.amsMapping === undefined;
      if ((!model && !isU1(printer)) || !skipParts.length || skipParts.length !== body.skipParts.length ||
          (!external && (!Array.isArray(body.amsMapping) || body.amsMapping.length > (model ? 32 : 16) ||
          !body.amsMapping.every((n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= -1 && n <= (model ? 15 : 3))))) {
        return NextResponse.json({ error: "Hazırlanan seçim veya kafa eşleştirmesi geçersiz." }, { status: 409 });
      }
    } else if (mf.r2Key) {
      r2cfg = await getR2Config();
      if (!r2cfg) {
        return NextResponse.json({ error: "Bulut depolama (R2) ayarlı değil — Ayarlar → Cloud Depolama'dan gir." }, { status: 400 });
      }
    } else if (!fs.existsSync(mf.storedPath)) {
      return NextResponse.json({ error: "Dosya bu cihazda yok (başka bilgisayarda yüklenmiş olabilir)" }, { status: 400 });
    }

    const isBambu = printer.type === "bambu";

    // YAZICI-BAŞINA KİLİT: aynı yazıcıya eşzamanlı ikinci başlatma (çift tık / telefon relay
    // komutu / ikinci pencere) ikisi de boşta-kontrolünü geçebilir → çift upload/start yarışı.
    if (!tryAcquirePrintLock(printer.id)) {
      return NextResponse.json({ error: "Bu yazıcıda şu an bir baskı başlatılıyor — bitmesini bekle." }, { status: 409 });
    }
    let prepared: ReturnType<typeof takePreparedParts> | undefined;
    if (optimized) {
      try {
        prepared = takePreparedParts(body.preparedToken, mf, printer.id, skipParts, amsMapping, model, useAms);
      } catch (e) {
        releasePrintLock(printer.id);
        if (e instanceof GcodeError) return NextResponse.json({ error: e.message }, { status: 409 });
        throw e;
      }
    }

    const enc = new TextEncoder();
    let tmpToClean: string | null = null;
    // Kara kutu: sonuç ekrandaki akıştan BAĞIMSIZ kaydedilir, başarısızlık kalıcı bildirim olur
    // (kullanıcı başından ayrılmış, pencere yenilenmiş olabilir). Bkz. lib/print-transfer.
    const trace = new PrintTrace();
    const aktarimBitti = baskiAktarimiBaslat({
      trace,
      printerId: printer.id,
      printerName: printer.name,
      label: mf.originalName,
      fileId: mf.id,
    });
    let sonHata: string | null = null;
    let belirsiz = false;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (o: Record<string, unknown>) => {
          if (o.stage === "error") sonHata = String(o.message ?? "Baskı başlatılamadı");
          try { controller.enqueue(enc.encode(JSON.stringify(o) + "\n")); } catch { /* akış kapandı */ }
        };
        try {
          let matchFilename = mf.originalName.replace(/\.[^.]+$/, "");
          let reused = false;
          let moonrakerFilename: string | undefined;
          // Bambu: baskı komutundan hemen önceki durum (durdurulmuş baskının bayat FAILED'ı red sayılmasın).
          let bambuOnceki: BaslatmaOncesi = { gcodeState: null, printError: null };
          // U1: parça iptali ve "tablayı temizledim" gönderilecek KOPYAYA yazılır (u1-dosya-yaz).
          const kopya = !prepared && isU1(printer) && (skipParts.length || tablaTemiz)
            ? { atlanacak: skipParts, tablaTemiz } : null;
          let atlamaDosyada = false;
          const bambuBaglantisi = { signal: req.signal, onReconnect: () => send({ stage: "reconnect" }) };
          send({ stage: "status" });

          // AMS TAKILI MI? Takılı değilken `use_ams: true` giden baskı hiç başlamıyordu (A2L,
          // 23 Eyl 2026). Karar her girişte (panel, ürünler, kuyruk) burada verilir; okunamazsa
          // istenen aynen geçer.
          const amsDurum = isBambu
            ? await getBambuAmsDurumu(printer.host, printer.accessCode!, printer.serial!).catch(() => null)
            : null;
          const amsVar = amsDurum?.amsVar ?? null;

          // BİTİŞ SONRASI TOPARLANMA: önceki baskı az önce bittiyse yazıcıya kısa süre tanınır —
          // biter bitmez gönderilen iş başlamıyordu (bkz. bambu-baslatma.ts). Geri sayım gösterilir.
          if (isBambu) {
            for (;;) {
              const kalan = bambuBitisBeklemesiMs(printer.host, printer.accessCode!, printer.serial!);
              if (kalan <= 0) break;
              send({ stage: "settle", kalanSn: Math.ceil(kalan / 1000) });
              await new Promise((r) => setTimeout(r, Math.min(1000, kalan)));
            }
            send({ stage: "status" });
          }

          // Yalnız salt okunur dosya sorgusu başarısızsa normal yükleme yapılabilir.
          // Başlatma çağrılarının hatası hiçbir zaman ikinci bir gönderime düşmez.
          if (!prepared && mf.contentMd5 && mf.sizeBytes > 0) {
            const upName = buildSignedUploadName(mf.originalName, mf.contentMd5);
            trace.enter("dosyaSorgusu");
            if (isBambu && mf.sliced === true && mf.colorsJson && mf.plateJson && !atlaIdleri.length) {
              const probe = await bambuRemoteFileSize(printer.host, printer.accessCode!, upName).catch(() => null);
              if (probe?.size === mf.sizeBytes) {
                const meta = cachedBambuMeta(mf.colorsJson, mf.plateJson);
                if (meta) {
                  const { colors, plate } = meta;
                  if (/\.(gcode|gco|g)$/i.test(mf.originalName) && colors.length > 1) {
                    throw new Error("Bambu çok renkli baskı için dilimlenmiş plaka dosyası gerektiriyor.");
                  }
                  const karar = amsKarari(amsVar, useAms, colors.length);
                  if (karar.hata) throw new Error(karar.hata);
                  if (karar.useAms && amsMapping) {
                    for (const c of colors) {
                      const slot = amsMapping[c.index];
                      if (!Number.isInteger(slot) || slot < 0) throw new Error("Renk eşleştirmesi eksik. Her renk için bir AMS yuvası seç.");
                      if (amsDurum?.slots?.some(s => s.slot === slot && s.empty)) throw new Error(`AMS slot ${slot + 1} boş. Dolu bir yuva seç.`);
                    }
                  }
                  const mapping = amsMapping?.slice();
                  if (mapping) while (mapping.length < plate.filamentCount) mapping.push(-1);
                  trace.reuse = true;
                  trace.enter("baslatma");
                  send({ stage: "upload", pct: 100, cached: true });
                  const r = await bambuStartExisting(printer.host, printer.accessCode!, printer.serial!, upName, {
                    ...bambuBaglantisi,
                    md5: mf.contentMd5, amsMapping: mapping, useAms: karar.useAms, plateParam: plate.plateParam ?? undefined, prefs, trace,
                  });
                  matchFilename = r.matchName;
                  bambuOnceki = r.onceki;
                  reused = true;
                }
              }
            } else if (!isBambu) {
              const ad = kopya ? kopyaAdi(mf.originalName, mf.contentMd5, kopya) : upName;
              const size = await moonrakerFileSize(printer.host, printer.port, ad).catch(() => null);
              const yuklenmis = size != null && (kopya || size !== mf.sizeBytes) ? await yuklenenBoyutOku(ad) : null;
              if (size != null && ((!kopya && size === mf.sizeBytes) || size === yuklenmis)) {
                trace.reuse = true;
                trace.enter("baslatma");
                send({ stage: "upload", pct: 100, cached: true });
                await moonrakerStartExisting(printer.host, printer.port, ad, printer.brand ?? undefined, prefs, amsMapping, trace);
                moonrakerFilename = ad;
                matchFilename = ad.replace(/\.[^.]+$/, "");
                atlamaDosyada = !!kopya?.atlanacak.length;
                reused = true;
              }
            }
          }

          const uploadMoonraker = async (buf: Buffer, upName: string, kopyaMi = false) => {
            const upload = await moonrakerUploadAndPrint(printer.host, printer.port, buf, upName, {
              headMapping: amsMapping, prefs, brand: printer.brand, trace,
              onPack: (pct) => send({ stage: "pack", pct }),
              onProgress: (pct) => send({ stage: "upload", pct }),
              onRetry: (deneme, toplam) => send({ stage: "upload", pct: 0, retry: deneme, of: toplam }),
            });
            moonrakerFilename = upName;
            matchFilename = upName.replace(/\.[^.]+$/, "");
            // Kopyanın boyutu kayıttaki dosyadan farklı; tekrar basarken yazıcıdakini tanımak için sakla.
            const boyut = upload.yaziciBoyutu ?? buf.length;
            if (!prepared && (kopyaMi || boyut !== buf.length)) void yuklenenBoyutYaz(upName, boyut);
          };
          const bambuTekrar = (retry: number, of: number) => send({ stage: "upload", pct: 0, retry, of });
          if (prepared?.bambu) {
            const plate = prepared.bambu;
            const md5 = prepared.md5;
            const karar = amsKarari(amsVar, useAms, prepared.tools.length);
            if (karar.hata) throw new Error(karar.hata);
            if (useAms && !karar.useAms) throw new Error("AMS bağlantısı değişti. Makara seçimini kontrol et.");
            const mapping = karar.useAms ? Array.from({ length: plate.filamentCount },
              (_, i) => prepared.tools.includes(i) ? amsMapping![i] : -1) : undefined;
            const empty = amsDurum?.slots?.find(s => s.empty && mapping?.includes(s.slot));
            if (empty) throw new Error(`AMS slot ${empty.slot + 1} boş. Dolu bir yuva seç.`);
            const name = buildSignedUploadName(matchFilename.replace(/\.gcode$/i, "") + "-secim.3mf", prepared.md5);
            send({ stage: "upload", pct: 0 });
            const upload = await bambuUploadAndPrint(printer.host, printer.accessCode!, printer.serial!, prepared.bytes, name, {
              ...bambuBaglantisi,
              useAms: karar.useAms, amsMapping: mapping, plateParam: plate.plateParam, prefs, trace,
              md5, onRetry: bambuTekrar,
              beforeStart: async stem => {
                const kalici = await rememberBambuSelection(printer.id, stem, plate.info, plate.index, md5);
                if (!kalici) send({
                  stage: "warn",
                  message: "Parça seçimi diske kaydedilemedi. Uygulama kapanırsa bu baskıda parça iptali kullanılamayabilir.",
                });
              },
              onProgress: (pct) => send({ stage: "upload", pct }),
            });
            matchFilename = upload.matchName;
            bambuOnceki = upload.onceki;
          } else if (prepared) {
            // Seçime özel G-code özgün dosyanın imzasını, renklerini ve önizlemesini değiştirmez.
            const temiz = tablaTemiz ? tablaKontrolunuAtla(prepared.bytes) : null;
            const name = matchFilename + (temiz ? "-secim-temiz.gcode" : "-secim.gcode");
            send({ stage: "upload", pct: 0 });
            await uploadMoonraker(temiz ?? prepared.bytes, buildSignedUploadName(name, prepared.md5));
          } else if (!reused) {
            // ── 1) DOSYA — R2: gerçek % ile indir; yerel: async oku
            trace.enter("indirme");
            let buf: Buffer;
            if (mf.r2Key) {
              send({ stage: "download", pct: 0 });
              buf = await getObjectBytesWithProgress(mf.r2Key, r2cfg!, (pct) => send({ stage: "download", pct }), {
                expectedSize: mf.sizeBytes,
                onRetry: (retry, of, pct) => send({ stage: "download", pct, retry, of }),
              });
            } else {
              buf = await fs.promises.readFile(mf.storedPath);
            }

            trace.enter("paketleme");
            // İçerik kimliği: yükleme adına gömülür + DB'ye yazılır → SONRAKİ baskılar indirme/yükleme atlar.
            const fileMd5 = await verifyPrintFile(buf, mf.contentMd5);
            const upName = buildSignedUploadName(mf.originalName, fileMd5);

            // Geçici parse yolu — SADECE kalıcı meta eksikse yazılır (varsa dosya hiç açılmaz).
            let parsePath: string | null = mf.r2Key ? null : mf.storedPath;
            const ensureParsePath = async (): Promise<string> => {
              if (parsePath) return parsePath;
              const safeExt = (mf.fileType || "gcode").replace(/[^a-z0-9]/gi, "") || "gcode";
              const tmp = path.join(os.tmpdir(), `mlprint-${crypto.randomUUID()}.${safeExt}`);
              tmpToClean = tmp;
              await fs.promises.writeFile(tmp, buf);
              parsePath = tmp;
              return tmp;
            };
            // İlk baskıda parse edilenler kalıcılaştırılır → sonraki baskılar dosyayı hiç açmaz.
            const persist: Record<string, unknown> = {};
            if (mf.contentMd5 !== fileMd5 || mf.sizeBytes !== buf.length) {
              persist.contentMd5 = fileMd5;
              persist.sizeBytes = buf.length;
            }
            let renkler = mf.colorsJson ? cachedColors(mf.colorsJson) : null;
            const getColors = async () => {
              if (renkler) return renkler;
              renkler = readModelColors(await ensureParsePath());
              persist.colorsJson = JSON.stringify(renkler);
              return renkler;
            };

            send({ stage: "status" });

            // ── 2) DOĞRULAMA (Bambu)
            let useAmsEtkin = useAms;
            if (isBambu) {
              let sliced = mf.sliced;
              if (sliced == null) {
                sliced = is3mfSliced(await ensureParsePath());
                persist.sliced = sliced;
              }
              if (!sliced) {
                throw new Error("Bu dosya dilimlenmemiş (STL/OBJ veya ham 3MF). Bambu Studio/Orca ile dilimleyip .3mf (veya .gcode) yükleyin.");
              }
              // Ham .gcode AMS eşleme tablosunu TAŞIMAZ → çok renklide yazıcı reddeder (ör. 83902467).
              const isRawGcode = /\.(gcode|gco|g)$/i.test(mf.originalName) && !/\.3mf$/i.test(mf.originalName);
              if (isRawGcode && (await getColors()).colors.length > 1) {
                throw new Error(
                  "Bambu çok renkli baskı için ham .gcode yetmiyor — AMS eşleme tablosunu taşımadığı için yazıcı reddediyor. Bambu Studio'da plakayı dilimle → sağ üstteki oka tıkla → \"Dilimlenmiş plaka dosyasını dışa aktar\" ile aldığın .3mf dosyasını yükle."
                );
              }
              // AMS takılı değilse dış makara; çok renkli dosya reddedilir.
              const karar = amsKarari(amsVar, useAms, (await getColors()).colors.length);
              if (karar.hata) throw new Error(karar.hata);
              useAmsEtkin = karar.useAms;
              // AMS renk eşleştirmesi tutarlı mı? (her renk dolu bir slota)
              if (useAmsEtkin && Array.isArray(amsMapping)) {
                const colors = (await getColors()).colors;
                if (colors.length) {
                  for (const c of colors) {
                    const slot = amsMapping[c.index];
                    if (slot == null || slot < 0) {
                      throw new Error("Renk eşleştirmesi eksik: her baskı rengi bir AMS slotuna atanmalı.");
                    }
                  }
                  // Makaralar başta okundu (amsDurum); okunamadıysa boş-kontrolü atlanır.
                  const slots = amsDurum?.slots ?? [];
                  for (const c of colors) {
                    const phys = slots.find((s) => s.slot === amsMapping[c.index]);
                    if (phys && phys.empty) {
                      throw new Error(`AMS slot ${amsMapping[c.index] + 1} boş — dolu bir slot seçin.`);
                    }
                  }
                }
              }
            }

            send({ stage: "upload", pct: 0 });

            if (isBambu) {
              // BambuStudio gibi: ams_mapping'i PROJE filament sayısına -1 ile DOLDUR + gerçek plate yolu.
              let plate = mf.plateJson ? cachedPlate(mf.plateJson) : null;
              if (!plate) {
                plate = readBambuPrintMeta(await ensureParsePath());
                persist.plateJson = JSON.stringify(plate);
              }
              let bambuMapping = amsMapping;
              if (Array.isArray(bambuMapping) && plate.filamentCount > bambuMapping.length) {
                bambuMapping = [...bambuMapping];
                while (bambuMapping.length < plate.filamentCount) bambuMapping.push(-1);
              }
              // SEÇİLMEYEN PARÇALAR: atlama komutu ancak ilk katman başlayınca uygulanıyor; o ana kadar
              // basılmasınlar diye dosyada filamentleri kaldırılır. Olmazsa özgün dosya gider.
              // Kopyanın adı AYRI olur ama sonunda özgün içeriğin imzası kalır: kart modeli onunla
              // bulur, yazıcıdaki tam dosya da eksik parçalı kopyayla ezilmez (ekrandan yeniden
              // basınca parçalar eksik çıkıyordu).
              let gidecek = buf;
              let gidenAd = upName;
              if (atlaIdleri.length) {
                send({ stage: "pack", pct: null });
                const bos = await secilmeyenParcalariBosalt(buf, plate.plateParam || "Metadata/plate_1.gcode", atlaIdleri)
                  .catch(() => null);
                if (bos && bos.veri.length !== buf.length) {
                  gidecek = bos.veri;
                  gidenAd = kopyaAdi(mf.originalName, fileMd5, { atlanacak: skipParts, tablaTemiz: false });
                }
                send({ stage: "upload", pct: 0 });
              }
              const r = await bambuUploadAndPrint(printer.host, printer.accessCode!, printer.serial!, gidecek, gidenAd, {
                ...bambuBaglantisi,
                amsMapping: bambuMapping, useAms: useAmsEtkin, plateParam: plate.plateParam ?? undefined, prefs, trace,
                // Atlanan parçalar dosyayı değiştirmişse gönderilecek baytlar ayrıca doğrulanır.
                md5: gidecek === buf ? fileMd5 : undefined, onRetry: bambuTekrar,
                onProgress: (pct) => send({ stage: "upload", pct }),
              });
              matchFilename = r.matchName; // yazıcının raporlayacağı subtask_name = eşleştirme anahtarı
              bambuOnceki = r.onceki;
            } else {
              // Snapmaker: kafa seçimi native MAP_TABLE ile; Elegoo: atomik print=true. Gerçek % raporlanır.
              const hazir = kopya ? await u1KopyaHazirla(buf, kopya) : null;
              const { atlanacak = [], tablaTemiz: temiz = false } = hazir?.yapilan ?? {};
              if (hazir && (atlanacak.length || temiz)) {
                atlamaDosyada = atlanacak.length > 0;
                await uploadMoonraker(hazir.bytes, kopyaAdi(mf.originalName, fileMd5, hazir.yapilan), true);
              } else {
                await uploadMoonraker(buf, upName);
              }
            }

            // Önizleme backfill: dosya bu baskı için ZATEN açıldıysa ve kayıtta görsel yoksa çıkar.
            // Görsel kendi tablosunda (lib/model-gorseli.ts) — `persist`'e KONMAZ: o nesne model
            // dosyası satırına yazılıyor, bilinmeyen alan bütün güncellemeyi düşürürdü.
            if (parsePath) {
              const yol = parsePath;
              void gorselVarMi(mf.id)
                .then((var_) => {
                  if (var_) return;
                  const t = readModelMeta(yol).thumbnail;
                  return t ? gorselKaydet(mf.id, t) : undefined;
                })
                .catch(() => { /* önizleme çıkarılamadı — kritik değil */ });
            }
            // İlk baskıda parse edilen meta kalıcılaşsın (fire-and-forget; baskıyı yavaşlatmaz).
            if (Object.keys(persist).length) {
              void prisma.productModelFile.update({ where: { id: mf.id }, data: persist }).catch(() => {});
            }
          }

          send({ stage: "start" });
          if (isBambu) {
            trace.enter("teyit");
            send({ stage: "confirm" });
            await bambuBaslangicTeyidi(bambuOnceki, matchFilename,
              () => getBambuStatus(printer.host, printer.accessCode!, printer.serial!),
              (sonRapor, ms) => {
                send({ stage: "confirm" });
                return bambuRaporBekle(printer.host, printer.accessCode!, printer.serial!, sonRapor, ms);
              },
            );
            if (bambuOnceki.yayinBelirsiz) trace.recovered = true;
          }

          // Uzak veritabanını beklemek ilk katmandaki iptali geciktirmesin.
          const eslesme = prisma.printFileProduct.upsert({
            where: { printerConfigId_filename: { printerConfigId: printer.id, filename: matchFilename } },
            create: { printerConfigId: printer.id, filename: matchFilename, productId: mf.productId },
            update: { productId: mf.productId },
          }).then(() => invalidatePrintFileMatches()).catch(() => { /* eşleştirme kaydı kritik değil */ });

          // Yeni baskı önceki baskının planını geçersiz kılar; boş liste onu siler.
          if (!isBambu && moonrakerFilename && isU1(printer)) {
            bitincePlaniYaz(printer.id, moonrakerFilename, { kafalar: bitinceBosalt, tur: "degistir" });
          }

          // Seçilen kafalar saklanır: telefondan "tekrar bas" aynı filamentleri kullansın.
          if (!isBambu && !prepared && amsMapping?.length && isU1(printer)) {
            void fetchMoonrakerSlots(printer.host, printer.port)
              .then((slots) => kafaEslesmesiYaz(printer.id, mf, amsMapping, slots)).catch(() => {});
          }

          // BAŞLANGIÇTA PARÇA ATLA — yazıcıdan her parçanın teyidini ayrı bekle.
          // Başarısızlık baskıyı DURDURMAZ: baskı sürüyor, kullanıcı karttan elle iptal edebilir.
          if (!prepared && skipParts.length) {
            trace.enter("parcalar");
            send({ stage: "parts" });
            const tumuOlmadi = "Baskı başladı ama seçtiğin parçalar iptal edilemedi — karttaki “Parça seç” ile iptal edebilirsin.";
            try {
              if (isBambu) {
                const r = await bambuBaslangictaAtla(printer.host, printer.accessCode!, printer.serial!, atlaIdleri, {
                  isAdi: matchFilename,
                  onceki: bambuOnceki,
                  onBekle: () => send({ stage: "parts" }),
                });
                if (!r.ok) send({ stage: "warn", message: tumuOlmadi });
              } else {
                if (!moonrakerFilename) throw new Error("Başlatılan dosya doğrulanamadı.");
                const r = await moonrakerBaslangictaAtla(printer.host, printer.port, skipParts, {
                  filename: moonrakerFilename,
                  dosyada: atlamaDosyada,
                  onBekle: () => send({ stage: "parts" }),
                });
                if (r.bulunamayan.length || r.sirada.length) {
                  send({
                    stage: "warn",
                    message: [
                      r.bulunamayan.length && `${r.bulunamayan.length} parça için iptal doğrulanamadı.`,
                      r.sirada.length && `${r.sirada.length} parça için yazıcıdan onay bekleniyor.`,
                      "Yazıcı kartındaki “Parça seç” bölümünden kontrol et.",
                    ].filter(Boolean).join(" "),
                  });
                }
              }
            } catch {
              send({ stage: "warn", message: tumuOlmadi });
            }
          }

          trace.enter("eslestirme");
          await eslesme;
          send({ stage: "done" });
        } catch (e) {
          belirsiz = e instanceof UnconfirmedPrintStart;
          const message = e instanceof Error ? e.message : String(e);
          const ek = belirsiz && skipParts.length && !prepared ? " Parça iptallerini de kontrol et." : "";
          send({ stage: "error", message: message + ek, belirsiz });
        } finally {
          // Sıra ÖNEMLİ: önce temizlik + kilit, EN SON close (guard'sız close fırlayıp temizliği atlıyordu).
          if (tmpToClean) { try { fs.unlinkSync(tmpToClean); } catch { /* geçici dosya temizliği kritik değil */ } tmpToClean = null; }
          releasePrintLock(printer.id);
          if (isBambu) bumpBambuStatusOnly(printer.host, printer.serial!);
          else bumpMoonrakerStatusOnly(printer.host, printer.port);
          await aktarimBitti(sonHata ? { ok: false, sebep: sonHata, belirsiz } : { ok: true }).catch(() => {});
          try { controller.close(); } catch { /* akış zaten kapalı (istemci ayrıldı) */ }
        }
      },
    });

    return new Response(stream, {
      headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform" },
    });
  } catch (error) {
    return jsonError(error);
  }
}
