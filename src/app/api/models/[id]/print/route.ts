import { NextRequest, NextResponse } from "next/server";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import { getR2Config, getObjectBytesWithProgress, type R2Config } from "@/lib/r2";
import { moonrakerUploadAndPrint, moonrakerStartExisting, moonrakerFileSize, moonrakerBaslangictaAtla } from "@/core/printers/moonraker";
import { yuklenenBoyutOku, yuklenenBoyutYaz } from "@/lib/yuklenen-boyut";
import { bambuUploadAndPrint, bambuStartExisting, bambuRemoteFileSize, getBambuStatus, getBambuAmsDurumu, bambuRaporBekle, bambuBaslangictaAtla, bambuBitisBeklemesiMs } from "@/core/printers/bambu";
import { baslatmaKarari, gercektenBasladiMi, TAKILMA_SURESI_MS, type BaslatmaOncesi } from "@/core/printers/bambu-baslatma";
import { secilmeyenParcalariBosalt } from "@/core/printers/bambu-bosaltma";
import { amsKarari } from "@/core/printers/ams-karari";
import { readModelColors, is3mfSliced, readBambuPrintMeta, readModelMeta } from "@/core/printers/model-colors";
import { tryAcquirePrintLock, releasePrintLock } from "@/core/printers/print-lock";
import { invalidatePrintFileMatches } from "@/core/printers/status-cache";
import { buildSignedUploadName } from "@/lib/print-file-signature";
import { sameFamily } from "@/core/printers/printer-family";
import { baskiAktarimiBaslat } from "@/lib/print-transfer";
import { gorselKaydet, gorselVarMi } from "@/lib/model-gorseli";

export const dynamic = "force-dynamic";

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
    const body = await req.json().catch(() => ({}));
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
    const atlaIdleri = skipParts.map(Number).filter((n) => Number.isInteger(n) && n > 0);

    const mf = await prisma.productModelFile.findUnique({ where: { id } });
    if (!mf) return NextResponse.json({ error: "Model dosyası bulunamadı" }, { status: 404 });
    // HEDEF YAZICI: dosya hangi yazıcı için yüklendiyse o; ama aynı AİLEDEN (aynı marka + model)
    // başka bir yazıcıya da gönderilebilir — iki U1 aynı dosyayı basar (core/printers/printer-family).
    const hedefId =
      typeof body?.printerId === "string" && body.printerId ? String(body.printerId) : mf.printerConfigId;
    const printer = await prisma.printerConfig.findUnique({ where: { id: hedefId } });
    if (!printer) return NextResponse.json({ error: "Bağlı yazıcı bulunamadı" }, { status: 404 });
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
    if (mf.r2Key) {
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

    const enc = new TextEncoder();
    let tmpToClean: string | null = null;
    // Kara kutu: sonuç ekrandaki akıştan BAĞIMSIZ kaydedilir, başarısızlık kalıcı bildirim olur
    // (kullanıcı başından ayrılmış, pencere yenilenmiş olabilir). Bkz. lib/print-transfer.
    const aktarimBitti = baskiAktarimiBaslat({
      printerId: printer.id,
      printerName: printer.name,
      label: mf.originalName,
      fileId: mf.id,
    });
    let sonHata: string | null = null;
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (o: Record<string, unknown>) => {
          if (o.stage === "error") sonHata = String(o.message ?? "Baskı başlatılamadı");
          try { controller.enqueue(enc.encode(JSON.stringify(o) + "\n")); } catch { /* akış kapandı */ }
        };
        let printerErrored = false;
        try {
          let matchFilename = mf.originalName.replace(/\.[^.]+$/, "");
          let reused = false;
          // Bambu: baskı komutundan hemen önceki durum (durdurulmuş baskının bayat FAILED'ı red sayılmasın).
          let bambuOnceki: BaslatmaOncesi = { gcodeState: null, printError: null };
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

          // ── 0) YAZICIDA HAZIR MI? — kimlik: ada gömülü içerik-MD5 + bayt-bayt boyut eşleşmesi.
          // Bambu'da payload metası (sliced/colors/plate) da DB'de hazır olmalı; eksikse normal yol
          // (ilk baskı doldurur, sonrakiler atlar). Probe hatası = sessizce normal yola düş.
          // Bambu'da seçilmeyen parça varsa yazıcıdaki dosya kullanılmaz: o parçaların filamenti
          // kaldırılmış bir kopya gönderilir (aşağıda, bambu-bosaltma).
          if (mf.contentMd5 && mf.sizeBytes > 0 && (!isBambu || (mf.sliced === true && mf.colorsJson && mf.plateJson && !atlaIdleri.length))) {
            try {
              const upName = buildSignedUploadName(mf.originalName, mf.contentMd5);
              if (isBambu) {
                const probe = await bambuRemoteFileSize(printer.host, printer.accessCode!, upName);
                if (probe.size != null && probe.size === mf.sizeBytes) {
                  const colors = ((JSON.parse(mf.colorsJson!) as { colors?: { index: number }[] }).colors ?? []);
                  const isRawGcode = /\.(gcode|gco|g)$/i.test(mf.originalName) && !/\.3mf$/i.test(mf.originalName);
                  if (!(isRawGcode && colors.length > 1)) {
                    const karar = amsKarari(amsVar, useAms, colors.length);
                    if (karar.hata) throw new Error(karar.hata);
                    if (karar.useAms && Array.isArray(amsMapping) && colors.length) {
                      for (const c of colors) {
                        const slot = amsMapping[c.index];
                        if (slot == null || slot < 0) {
                          throw new Error("Renk eşleştirmesi eksik: her baskı rengi bir AMS slotuna atanmalı.");
                        }
                      }
                    }
                    const plate = JSON.parse(mf.plateJson!) as { plateParam: string | null; filamentCount: number };
                    let bambuMapping = amsMapping;
                    if (Array.isArray(bambuMapping) && plate.filamentCount > bambuMapping.length) {
                      bambuMapping = [...bambuMapping];
                      while (bambuMapping.length < plate.filamentCount) bambuMapping.push(-1);
                    }
                    send({ stage: "upload", pct: 100, cached: true }); // yazıcıda hazır — yükleme yok
                    const r = await bambuStartExisting(printer.host, printer.accessCode!, printer.serial!, upName, {
                      md5: mf.contentMd5, amsMapping: bambuMapping, useAms: karar.useAms, plateParam: plate.plateParam ?? undefined, prefs,
                    });
                    matchFilename = r.matchName;
                    bambuOnceki = r.onceki;
                    reused = true;
                  }
                }
              } else {
                const size = await moonrakerFileSize(printer.host, printer.port, upName);
                // U1'e giden dosyaya parça iptali komutları ekleniyor (~%0,9 büyür): özgün boyut
                // tutmaz. Bu adla daha önce yüklenen dosyanın gerçek boyutu da kabul edilir.
                const yuklenmis = size != null && size !== mf.sizeBytes ? await yuklenenBoyutOku(upName) : null;
                if (size != null && (size === mf.sizeBytes || size === yuklenmis)) {
                  send({ stage: "upload", pct: 100, cached: true });
                  await moonrakerStartExisting(printer.host, printer.port, upName, printer.brand ?? undefined, prefs, amsMapping);
                  matchFilename = upName.replace(/\.[^.]+$/, "");
                  reused = true;
                }
              }
            } catch (e) {
              // Kullanıcıya dönmesi gereken hatalar (meşgul/eşleme) yeniden fırlar; probe/ağ hataları
              // sessizce normal (indir+yükle) yola düşer.
              if (e instanceof Error && /(meşgul|Renk eşleştirmesi|bağlanılamadı|AMS takılı değil)/.test(e.message)) throw e;
              reused = false;
            }
          }

          if (!reused) {
            // ── 1) DOSYA — R2: gerçek % ile indir; yerel: async oku
            let buf: Buffer;
            if (mf.r2Key) {
              send({ stage: "download", pct: 0 });
              buf = await getObjectBytesWithProgress(mf.r2Key, r2cfg!, (pct) => send({ stage: "download", pct }));
            } else {
              buf = await fs.promises.readFile(mf.storedPath);
            }

            // İçerik kimliği: yükleme adına gömülür + DB'ye yazılır → SONRAKİ baskılar indirme/yükleme atlar.
            const fileMd5 = crypto.createHash("md5").update(buf).digest("hex");
            const upName = buildSignedUploadName(mf.originalName, fileMd5);

            // Geçici parse yolu — SADECE kalıcı meta eksikse yazılır (varsa dosya hiç açılmaz).
            let parsePath: string | null = mf.r2Key ? null : mf.storedPath;
            const ensureParsePath = async (): Promise<string> => {
              if (parsePath) return parsePath;
              const safeExt = (mf.fileType || "gcode").replace(/[^a-z0-9]/gi, "") || "gcode";
              const tmp = path.join(os.tmpdir(), `mlprint-${crypto.randomUUID()}.${safeExt}`);
              await fs.promises.writeFile(tmp, buf);
              tmpToClean = tmp;
              parsePath = tmp;
              return tmp;
            };
            // İlk baskıda parse edilenler kalıcılaştırılır → sonraki baskılar dosyayı hiç açmaz.
            const persist: Record<string, unknown> = {};
            if (mf.contentMd5 !== fileMd5 || mf.sizeBytes !== buf.length) {
              persist.contentMd5 = fileMd5;
              persist.sizeBytes = buf.length;
            }
            const getColors = async () => {
              if (mf.colorsJson) {
                try { return JSON.parse(mf.colorsJson) as ReturnType<typeof readModelColors>; } catch { /* dosyadan */ }
              }
              const info = readModelColors(await ensureParsePath());
              persist.colorsJson = JSON.stringify(info);
              return info;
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
              let plate: { plateParam: string | null; filamentCount: number } | null = null;
              if (mf.plateJson) {
                try { plate = JSON.parse(mf.plateJson); } catch { /* dosyadan */ }
              }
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
              // Ad ÖZGÜN kalır (U1'deki gibi): adın içerik imzası basılan işi modele eşliyor, değişirse
              // kartta önizleme ve "Parça seç" kaybolur. Sonraki normal baskı yazıcıdaki bu kopyayı
              // boyutundan tanıyıp kullanmaz (yukarıdaki "yazıcıda hazır" denetimi) — boyut tesadüfen
              // aynı çıkarsa kopya hiç kullanılmaz.
              let gidecek = buf;
              if (atlaIdleri.length) {
                send({ stage: "pack", pct: null });
                const bos = await secilmeyenParcalariBosalt(buf, plate.plateParam || "Metadata/plate_1.gcode", atlaIdleri)
                  .catch(() => null);
                if (bos && bos.veri.length !== buf.length) gidecek = bos.veri;
                send({ stage: "upload", pct: 0 });
              }
              const r = await bambuUploadAndPrint(printer.host, printer.accessCode!, printer.serial!, gidecek, upName, {
                amsMapping: bambuMapping, useAms: useAmsEtkin, plateParam: plate.plateParam ?? undefined, prefs,
                onProgress: (pct) => send({ stage: "upload", pct }),
              });
              matchFilename = r.matchName; // yazıcının raporlayacağı subtask_name = eşleştirme anahtarı
              bambuOnceki = r.onceki;
            } else {
              // Snapmaker: kafa seçimi native MAP_TABLE ile; Elegoo: atomik print=true. Gerçek % raporlanır.
              const yukleme = await moonrakerUploadAndPrint(printer.host, printer.port, buf, upName, {
                headMapping: amsMapping, prefs, brand: printer.brand,
                // U1: dosya önce sıkıştırılır (~3 kat az veri) — bu aşamanın da gerçek yüzdesi var.
                onPack: (pct) => send({ stage: "pack", pct }),
                onProgress: (pct) => send({ stage: "upload", pct }),
                // Bağlantı koptu: yazıcının ağa dönmesi bekleniyor, aktarım baştan yapılacak.
                onRetry: (deneme, toplam) => send({ stage: "upload", pct: 0, retry: deneme, of: toplam }),
              });
              matchFilename = upName.replace(/\.[^.]+$/, "");
              // Sonraki baskıda "yazıcıda hazır" kısayolu bu boyutu tanısın (beklenmez).
              if (yukleme.yaziciBoyutu != null && yukleme.yaziciBoyutu !== buf.length) {
                void yuklenenBoyutYaz(upName, yukleme.yaziciBoyutu);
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
          try {
            await prisma.printFileProduct.upsert({
              where: { printerConfigId_filename: { printerConfigId: printer.id, filename: matchFilename } },
              create: { printerConfigId: printer.id, filename: matchFilename, productId: mf.productId },
              update: { productId: mf.productId },
            });
            invalidatePrintFileMatches(); // panel yeni eşleşmeyi 30sn TTL beklemeden görsün
          } catch { /* eşleştirme kaydı kritik değil */ }

          // İZLE: yazıcı gerçekten baskıya geçti mi? (Bambu — komut kabul/ret doğrulaması)
          let confirmed = !isBambu; // Moonraker: upload+start senkron zaten doğrulandı
          if (isBambu) {
            const deadline = Date.now() + 25000;
            // Komuttan ÖNCEKİ son rapor damgası: doğrulama yalnız bundan sonrakilere bakar.
            let sonRapor = Date.now();
            while (Date.now() < deadline) {
              // Sabit 1600 ms uyku yerine yazıcının bir sonraki raporunu bekle — A1 saniyede
              // bir rapor bastığı için tipik bekleme 1,6 sn'den ~0,3-1,0 sn'ye iniyor.
              sonRapor = await bambuRaporBekle(printer.host, printer.accessCode!, printer.serial!, sonRapor, 1600);
              const s = await getBambuStatus(printer.host, printer.accessCode!, printer.serial!);
              // Durdurulan baskıdan kalan FAILED / eski hata kodu bu işin reddi DEĞİL (bambu-baslatma.ts).
              const karar = baslatmaKarari(bambuOnceki, s);
              if (karar === "basladi") { confirmed = true; break; } // PREPARE/RUNNING/SLICING → başladı
              if (karar === "bekle") { send({ stage: "confirm" }); continue; } // hâlâ hazırlanıyor → akışı canlı tut
              if (s.printError && s.printError !== 0) {
                // Yazıcının KENDİ açıklaması varsa o yazılır; tahmin ("sık neden…") yalnız kod
                // tanınmadığında yedek olarak kalır.
                const aciklama = s.statusReason ?? s.printErrorText;
                const hex = `0x${(s.printError >>> 0).toString(16).toUpperCase()}`;
                const hms = s.hmsCodes.length ? ` HMS: ${s.hmsCodes.join(", ")}.` : "";
                send({
                  stage: "error",
                  message: aciklama
                    ? `Yazıcı baskıyı başlatmadı: ${aciklama}`
                    : `Yazıcı baskıyı reddetti (hata ${hex}).${hms} Sık neden: eşlenen AMS slotu boş / yanlış filament tipi. Slotların dolu olduğunu + renk eşleşmesini kontrol et.`,
                });
                printerErrored = true; break;
              }
              send({ stage: "error", message: "Yazıcı baskıyı reddetti (FAILED). HMS kodunu kontrol edin." });
              printerErrored = true; break;
            }
            // HAZIRLIKTA TAKILDI MI? PREPARE "başladı" sayılıyor ama takılan iş de PREPARE'de kalıyor
            // (10 Ara 2026, A2L). Gerçek başlangıçta tabla saniyeler içinde ısınmaya başlar.
            if (confirmed) {
              const takilmaSiniri = Date.now() + TAKILMA_SURESI_MS;
              let basladi = false;
              let sonRapor2 = Date.now();
              while (Date.now() < takilmaSiniri) {
                const s = await getBambuStatus(printer.host, printer.accessCode!, printer.serial!);
                if (gercektenBasladiMi(s)) { basladi = true; break; }
                if (s.printError && s.printError !== 0 && s.printError !== (bambuOnceki.printError ?? 0)) break;
                send({ stage: "confirm" });
                sonRapor2 = await bambuRaporBekle(printer.host, printer.accessCode!, printer.serial!, sonRapor2, 1600);
              }
              if (!basladi) {
                send({ stage: "error", message: "Yazıcı dosyayı aldı ama hazırlıkta takıldı. Karttan iptal edip yeniden başlat." });
                printerErrored = true;
                confirmed = false;
              }
            }
            // DÜRÜSTLÜK: doğrulanamadıysa "Başlatıldı" DEME.
            if (!printerErrored && !confirmed) {
              send({ stage: "error", message: "Yazıcı 25 saniyede baskıya geçmedi — ekranını kontrol et; komut ulaşmamış olabilir, tekrar dene." });
              printerErrored = true;
              // Ret görülmedi, yalnız gecikti: yazıcı birazdan bu işe başlarsa seçilmeyen parçalar yine
              // atlansın. Sıra yalnız AYNI ad yazıcıda çalışırken kurulur; iş hiç başlamazsa iz bırakmaz.
              if (skipParts.length) {
                void bambuBaslangictaAtla(printer.host, printer.accessCode!, printer.serial!, atlaIdleri, {
                  isAdi: matchFilename, onceki: bambuOnceki, kesinAd: true,
                }).catch(() => { /* kullanıcı karttan elle iptal edebilir */ });
              }
            }
          }

          // BAŞLANGIÇTA PARÇA ATLA — baskı başladı; ilk katmandan önce seçilen parçalar iptal edilir.
          // Başarısızlık baskıyı DURDURMAZ: baskı sürüyor, kullanıcı karttan elle iptal edebilir.
          if (!printerErrored && skipParts.length) {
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
                // `sirada`: yazıcı başlangıç hazırlığını (ısınma/tesviye) bitirince uygular — uyarı değil.
                const r = await moonrakerBaslangictaAtla(printer.host, printer.port, skipParts, {
                  onBekle: () => send({ stage: "parts" }),
                });
                if (r.bulunamayan.length) {
                  send({
                    stage: "warn",
                    message: r.atlanan.length || r.sirada.length
                      ? "Seçtiğin parçaların bir kısmı iptal edilemedi — karttaki “Parça seç” ile kontrol et."
                      : tumuOlmadi,
                  });
                }
              }
            } catch {
              send({ stage: "warn", message: tumuOlmadi });
            }
          }

          if (!printerErrored) send({ stage: "done" });
        } catch (e) {
          send({ stage: "error", message: e instanceof Error ? e.message : String(e) });
        } finally {
          // Sıra ÖNEMLİ: önce temizlik + kilit, EN SON close (guard'sız close fırlayıp temizliği atlıyordu).
          if (tmpToClean) { try { fs.unlinkSync(tmpToClean); } catch { /* geçici dosya temizliği kritik değil */ } tmpToClean = null; }
          releasePrintLock(printer.id);
          await aktarimBitti(sonHata ? { ok: false, sebep: sonHata } : { ok: true }).catch(() => {});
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
