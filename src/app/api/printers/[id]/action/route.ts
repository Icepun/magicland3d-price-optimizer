import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { ensureRuntimeSchema } from "@/lib/runtime-schema";
import { jsonError } from "@/lib/api-error";
import {
  moonrakerControl, moonrakerStartExisting, moonrakerSetSpeed, moonrakerSetLight,
  moonrakerSetPauseAtLayer, moonrakerChangeFilament, fetchMoonrakerCaps, fetchMoonrakerStatus,
  moonrakerSicaklik, moonrakerExcludeObject, moonrakerExcludeObjects, moonrakerUnexcludeObject, type ExcludeSonucu,
} from "@/core/printers/moonraker";
import {
  bambuControl, bambuHataTemizle, bambuIsik, bambuKayit, bambuSetSpeedLevel, bambuSicaklik, getBambuStatus, BAMBU_SPEED_LEVELS,
} from "@/core/printers/bambu";
import { ISITMA_DK, isitmaKaydet } from "@/lib/on-isitma";
import { bambuCanliIptal } from "@/lib/bambu-parts";
import { NOZUL_ISI, TABLA_ISI, validateIsi, validateSpeedChange, validatePauseLayer } from "@/core/printers/controls";
import { bumpMoonrakerStatus, bumpBambuStatus } from "@/core/printers/status-cache";
import { tryAcquirePrintLock, releasePrintLock } from "@/core/printers/print-lock";

/** Yetenekler o an okunamadı — "desteklemiyor" DEĞİL, "şu an bilinmiyor". */
const NOT_DISCOVERED = "Yazıcı şu an yanıt vermiyor — biraz sonra tekrar dene.";

const Schema = z.object({
  action: z.enum([
    "pause", "resume", "cancel", "start",
    "speed", "light", "pauseAtLayer", "changeFilament",
    "excludeObject", "unexcludeObject", "temp", "clearError", "record",
  ]),
  /** temp: hedef sıcaklıklar (0 = kapat). `kafa` yalnız U1; verilmezse hepsi. */
  nozul: z.number().optional(),
  tabla: z.number().optional(),
  kafa: z.number().int().min(0).max(3).optional(),
  /** Parça iptali: yazıcının bildirdiği HAM nesne adı (istemci uydurmaz, listeden gelir). */
  objectName: z.string().optional(),
  objectNames: z.array(z.string().min(1)).min(1).optional(),
  jobKey: z.string().min(1).optional(),
  filename: z.string().optional(),
  /** speed: Moonraker'da yüzde (%50–200 kademeleri), Bambu'da profil (1–4). */
  speedPercent: z.number().optional(),
  speedLevel: z.number().optional(),
  /** light: true = aç, false = kapa, "toggle" = değiştir (durumu okunamayan modeller). */
  light: z.union([z.boolean(), z.literal("toggle")]).optional(),
  /** record (yalnız Bambu): kamera her baskıyı karta kaydetsin mi. */
  record: z.boolean().optional(),
  /** pauseAtLayer: null = duraklatmayı kaldır. */
  layer: z.number().nullable().optional(),
});

function iptalYaniti(sonuclar: { name: string; durum: ExcludeSonucu }[]) {
  const results = sonuclar.map(({ name, durum }) => ({ name, durum }));
  const bekliyor = results.some(r => r.durum === "sirada");
  const verified = results.every(r => r.durum === "atlandi");
  return NextResponse.json({ ok: verified || bekliyor, verified, bekliyor, results }, { status: bekliyor ? 202 : 200 });
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntimeSchema();
    const { id } = await params;
    const body = Schema.parse(await req.json());
    const { action, filename } = body;

    const cfg = await prisma.printerConfig.findUnique({ where: { id } });
    if (!cfg) return NextResponse.json({ error: "Yazıcı bulunamadı" }, { status: 404 });
    if (!cfg.enabled) return NextResponse.json({ error: "Yazıcı devre dışı." }, { status: 409 });

    if (body.objectNames && (action !== "excludeObject" || body.objectName !== undefined)) {
      return NextResponse.json({ error: "Geçersiz parça seçimi." }, { status: 400 });
    }
    const isi = { nozul: body.nozul, tabla: body.tabla, kafa: body.kafa };
    if (action === "temp") {
      const kontrol = [validateIsi(isi.nozul, NOZUL_ISI, "Nozul"), validateIsi(isi.tabla, TABLA_ISI, "Tabla")].find((k) => !k.ok);
      if (kontrol && !kontrol.ok) return NextResponse.json({ error: kontrol.error }, { status: 400 });
      if (isi.nozul === undefined && isi.tabla === undefined) return NextResponse.json({ error: "Sıcaklık seçilmedi." }, { status: 400 });
    }
    if (cfg.type === "bambu" || cfg.brand === "bambu") {
      if (!cfg.accessCode || !cfg.serial) {
        return NextResponse.json({ error: "Kurulum tamamlanmadı — access code ve seri no gerekiyor." }, { status: 400 });
      }
      // MADDE 6: komut sonrası kart eski duruma zıplamasın diye önbelleği ŞİMDİDEN geçersiz kıl.
      bumpBambuStatus(cfg.host, cfg.serial);

      if (action === "start") {
        return NextResponse.json({ error: "Bambu'da uygulamadan baskı başlatma henüz desteklenmiyor" }, { status: 400 });
      }
      if (action === "speed") {
        const level = body.speedLevel;
        if (!BAMBU_SPEED_LEVELS.some((l) => l.level === level)) {
          return NextResponse.json({ error: "Bu yazıcıda hız hazır profillerden seçilir." }, { status: 400 });
        }
        const applied = await bambuSetSpeedLevel(cfg.host, cfg.accessCode, cfg.serial, level as number);
        bumpBambuStatus(cfg.host, cfg.serial);
        return NextResponse.json({ ok: true, speedLevel: applied });
      }
      /**
       * PARÇA ATLA. "Ad" yazıcıya gidecek kimliktir (identify_id); parça listesi uçtan gelir.
       * Kimlik o anki dosyanın parçalarından biri mi — sunucu da doğrular (uydurma kimlik
       * yazıcıya hiç gitmez). Bambu'da geri alma YOK: atlanan parça bir daha basılmaz.
       */
      if (action === "excludeObject") {
        if (!body.jobKey) return NextResponse.json({ error: "Parça listesini yeniden aç." }, { status: 409 });
        try {
          const r = await bambuCanliIptal(cfg.id, cfg.host, cfg.accessCode, cfg.serial, body.jobKey,
            body.objectNames ?? [body.objectName ?? ""]);
          bumpBambuStatus(cfg.host, cfg.serial);
          return iptalYaniti(r);
        } catch (e) {
          return jsonError(e, 409);
        }
      }
      if (action === "unexcludeObject") {
        return NextResponse.json({ error: "Bambu'da atlanan parça geri alınamaz." }, { status: 400 });
      }
      if (action === "light") {
        const simdi = await getBambuStatus(cfg.host, cfg.accessCode, cfg.serial);
        const ac = typeof body.light === "boolean" ? body.light : !simdi.isik;
        const light = await bambuIsik(cfg.host, cfg.accessCode, cfg.serial, ac);
        bumpBambuStatus(cfg.host, cfg.serial);
        return NextResponse.json({ ok: true, light });
      }
      if (action === "temp") {
        await bambuSicaklik(cfg.host, cfg.accessCode, cfg.serial, isi);
        isitmaKaydet(cfg.id, !!isi.nozul || !!isi.tabla);
        bumpBambuStatus(cfg.host, cfg.serial);
        return NextResponse.json({ ok: true });
      }
      if (action === "record") {
        if (body.record === undefined) return NextResponse.json({ error: "Geçersiz istek." }, { status: 400 });
        const record = await bambuKayit(cfg.host, cfg.accessCode, cfg.serial, body.record);
        bumpBambuStatus(cfg.host, cfg.serial);
        return NextResponse.json({ ok: true, record });
      }
      if (action === "clearError") {
        await bambuHataTemizle(cfg.host, cfg.accessCode, cfg.serial);
        bumpBambuStatus(cfg.host, cfg.serial);
        return NextResponse.json({ ok: true });
      }
      if (action === "pauseAtLayer" || action === "changeFilament") {
        return NextResponse.json(
          { error: `${cfg.name} bu özelliği desteklemiyor — yazıcının kendi ekranından yapılabilir.` },
          { status: 400 },
        );
      }
      // await ŞART: eski fire-and-forget hali her zaman {ok:true} dönüyordu — çevrimdışı yazıcıya
      // basılan "duraklat" sessizce kayboluyordu (kullanıcı başarılı sanıyordu).
      const res = await bambuControl(cfg.host, cfg.accessCode, cfg.serial, action);
      bumpBambuStatus(cfg.host, cfg.serial);
      return NextResponse.json({ ok: true, verified: res.verified, state: res.state });
    }

    if (cfg.type !== "moonraker") {
      return NextResponse.json({ error: "Bu yazıcı tipi için kontrol desteklenmiyor" }, { status: 400 });
    }

    bumpMoonrakerStatus(cfg.host, cfg.port);

    if (action === "start") {
      if (!filename) return NextResponse.json({ error: "Dosya seçilmedi" }, { status: 400 });
      // Marka-doğru başlatma: Snapmaker U1 native WITH_PARAMETERS akışına girmezse sahte
      // "filament runout" (id=523) verir — düz moonrakerStart bu yüzden yeterli değil.
      if (!tryAcquirePrintLock(id)) {
        return NextResponse.json({ error: "Yazıcı için başka bir işlem sürüyor." }, { status: 409 });
      }
      try {
        await moonrakerStartExisting(cfg.host, cfg.port, filename, cfg.brand);
        return NextResponse.json({ ok: true });
      } finally {
        releasePrintLock(id);
        bumpMoonrakerStatus(cfg.host, cfg.port);
      }
    }

    if (action === "temp") {
      await moonrakerSicaklik(cfg.host, cfg.port, isi, ISITMA_DK, cfg.brand);
      isitmaKaydet(cfg.id, !!isi.nozul || !!isi.tabla);
      bumpMoonrakerStatus(cfg.host, cfg.port);
      return NextResponse.json({ ok: true });
    }
    if (action === "record") {
      return NextResponse.json({ error: "Bu yazıcıda kamera kaydı ayarı yok." }, { status: 400 });
    }
    if (action === "clearError") {
      return NextResponse.json({ error: "Bu yazıcıda uyarı ekrandan kapatılır." }, { status: 400 });
    }

    if (action === "speed") {
      // MADDE 10: sınır SUNUCUDA. Arayüz düğmeyi kısıtlasa da telefon/eski sürüm buraya
      // serbest sayı gönderebilir; tek geçerli kapı burası.
      const live = await fetchMoonrakerStatus(cfg.host, cfg.port);
      if (!live.online) return NextResponse.json({ error: "Yazıcıya ulaşılamadı." }, { status: 400 });
      const check = validateSpeedChange(body.speedPercent, live.speedPercent);
      if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 });
      const applied = await moonrakerSetSpeed(cfg.host, cfg.port, check.value);
      bumpMoonrakerStatus(cfg.host, cfg.port);
      return NextResponse.json({ ok: true, speedPercent: applied });
    }

    if (action === "light") {
      const caps = await fetchMoonrakerCaps(cfg.host, cfg.port);
      // "Keşfedilemedi" ile "desteklenmiyor" AYRI: yazıcı o an yanıt vermediyse kullanıcıya
      // yanlış kesinlikle "yazıcın bunu desteklemiyor" denmemeli.
      if (!caps.discovered) return NextResponse.json({ error: NOT_DISCOVERED }, { status: 503 });
      if (caps.lightKind === "none") {
        return NextResponse.json({ error: `${cfg.name} için uygulamadan ışık kontrolü yok.` }, { status: 400 });
      }
      const want = body.light ?? "toggle";
      const state = await moonrakerSetLight(cfg.host, cfg.port, want);
      bumpMoonrakerStatus(cfg.host, cfg.port);
      return NextResponse.json({ ok: true, light: state });
    }

    if (action === "pauseAtLayer") {
      const caps = await fetchMoonrakerCaps(cfg.host, cfg.port);
      if (!caps.discovered) return NextResponse.json({ error: NOT_DISCOVERED }, { status: 503 });
      if (!caps.pauseAtLayer) {
        return NextResponse.json({ error: `${cfg.name} katmanda duraklatmayı desteklemiyor.` }, { status: 400 });
      }
      // "Alan gönderilmedi" ≠ "kaldır". Eskiden ikisi de ayarı SİLİYORDU: layer alanı olmadan
      // gelen bir istek, kullanıcının kurduğu katman duraklatmasını sessizce kaldırıyordu.
      if (body.layer === undefined) {
        return NextResponse.json({ error: "Katman belirtilmedi." }, { status: 400 });
      }
      const layer = body.layer;
      if (layer != null) {
        const live = await fetchMoonrakerStatus(cfg.host, cfg.port);
        const check = validatePauseLayer(layer, live.currentLayer, live.totalLayer);
        if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 });
        await moonrakerSetPauseAtLayer(cfg.host, cfg.port, check.value);
      } else {
        await moonrakerSetPauseAtLayer(cfg.host, cfg.port, null);
      }
      bumpMoonrakerStatus(cfg.host, cfg.port);
      return NextResponse.json({ ok: true, pauseAtLayer: layer });
    }

    if (action === "changeFilament") {
      const caps = await fetchMoonrakerCaps(cfg.host, cfg.port);
      if (!caps.discovered) return NextResponse.json({ error: NOT_DISCOVERED }, { status: 503 });
      if (!caps.filamentChange) {
        return NextResponse.json({ error: `${cfg.name} filament değişimini desteklemiyor.` }, { status: 400 });
      }
      await moonrakerChangeFilament(cfg.host, cfg.port);
      bumpMoonrakerStatus(cfg.host, cfg.port);
      return NextResponse.json({ ok: true });
    }

    /**
     * PARÇA İPTALİ. Ad istemciden gelir ama SUNUCU da doğrular: `moonrakerExcludeObject`
     * göndermeden önce adı yazıcının canlı listesinde arar, gönderdikten sonra gerçekten
     * hariç tutulduğunu teyit eder. Klipper uydurma adı hatasız kabul ettiği için bu şart.
     */
    if (action === "excludeObject" || action === "unexcludeObject") {
      if (!body.jobKey) return NextResponse.json({ error: "Parça listesini yeniden aç." }, { status: 409 });
      if (body.objectNames) {
        try {
          const r = await moonrakerExcludeObjects(cfg.host, cfg.port, body.objectNames, body.jobKey);
          bumpMoonrakerStatus(cfg.host, cfg.port);
          return iptalYaniti(r);
        } catch (e) {
          return jsonError(e, 409);
        }
      }
      const ad = (body.objectName ?? "").trim();
      if (!ad) return NextResponse.json({ error: "Parça seçilmedi." }, { status: 400 });
      if (action === "excludeObject") {
        const { verified, bekliyor } = await moonrakerExcludeObject(cfg.host, cfg.port, ad, body.jobKey);
        bumpMoonrakerStatus(cfg.host, cfg.port);
        return NextResponse.json({ ok: true, verified, bekliyor }, { status: bekliyor ? 202 : 200 });
      }
      await moonrakerUnexcludeObject(cfg.host, cfg.port, ad, body.jobKey);
      bumpMoonrakerStatus(cfg.host, cfg.port);
      return NextResponse.json({ ok: true });
    }

    // MADDE 9: pause/resume/cancel artık DURUMDAN doğrulanıyor; zaman aşımına uğrayan istek
    // yüzünden kullanıcıya ham İngilizce hata düşmüyor.
    const res = await moonrakerControl(cfg.host, cfg.port, action);
    bumpMoonrakerStatus(cfg.host, cfg.port);
    return NextResponse.json({ ok: true, verified: res.verified, state: res.state, bekliyor: !!res.sirada }, { status: res.sirada ? 202 : 200 });
  } catch (error) {
    return jsonError(error);
  }
}
