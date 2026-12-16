import { randomUUID } from "node:crypto";
import { gucNesli, turGuncel } from "./guc-durumu";
import { COMMAND_TTL_MS } from "../printer-command";
import { dbEpochMs, nowDbDateSql } from "../sqlite-date";
import type { ExcludeSonucu } from "./moonraker";

export interface Komut {
  id: string;
  printerConfigId: string;
  action: string;
  modelFileId: string | null;
  param: string | null;
}

type Calistir = (cmd: Komut) => Promise<void | { teyit: Promise<ExcludeSonucu> }>;
type Arg = string | number | null;
type Depo = {
  oku: (sql: string) => Promise<Komut[]>;
  yaz: (sql: string, ...args: Arg[]) => Promise<number>;
};

const SIMDI = nowDbDateSql("epoch-ms");
const OLUSTU = dbEpochMs("createdAt");
const SURE_MS = 120_000;
const GECERLI = `${OLUSTU} BETWEEN ${SIMDI} - ${COMMAND_TTL_MS - 1} AND ${SIMDI} + 5000`;
const BAYAT = `COALESCE((${GECERLI}), 0) = 0`;

// Eski masaüstlerinde sahiplik kaydı yok. Uzun bir yüklemeyi kesmemek için onlarda 1 saat bekle.
const SAHIPSIZ = `status = 'running' AND
  COALESCE(leaseUntilMs, ${OLUSTU} + 3600000, 0) <= ${SIMDI}`;
// Kısmi indeksle aynı koşul. Büyük geçmiş tablolarında ANALYZE sonrasında dahi
// bekleyen/çalışan komutları, tamamlanmış kayıtları dolaşmadan bul.
export const AKTIF_KOMUT = "status IN ('pending','running')";
export const SURESI_DOLAN_KOMUT = `(status = 'pending' AND ${BAYAT}) OR (${SAHIPSIZ})`;
const BELIRSIZ = "Komutun sonucu doğrulanamadı. Yeniden göndermeden önce yazıcıyı kontrol et.";
const PARCA_BELIRSIZ = "Parça iptali doğrulanamadı. Yazıcıyı kontrol et.";

// Baskı duraklatılmışsa Bambu parça onayı için devam komutuna ihtiyaç duyabilir.
// Bu durumda kontrol komutları sıradaki ikinci parça iptalinin arkasında kalmamalı.
const UYGUN = `NOT EXISTS (
  SELECT 1 FROM PrintCommand AS aktif
  WHERE aktif.status = 'running' AND aktif.printerConfigId = PrintCommand.printerConfigId
    AND NOT (aktif.action = 'exclude' AND PrintCommand.action IN ('pause','resume','cancel'))
)`;

// Her yazıcı için ilk uygun komut. Tarihler eşitse ekleme sırasını koru.
const ADAYLAR = `SELECT id, printerConfigId, action, modelFileId, param FROM (
  SELECT id, printerConfigId, action, modelFileId, param,
    ROW_NUMBER() OVER (PARTITION BY printerConfigId ORDER BY ${OLUSTU}, rowid) AS sira
  FROM PrintCommand WHERE ${AKTIF_KOMUT} AND status = 'pending' AND ${UYGUN}
) WHERE sira = 1`;

/** Aynı satırı yalnız bir masaüstü yürütür. Ağ hatası veya çökme komutu tekrar pending yapmaz. */
export class TelefonKomutKuyrugu {
  private readonly mesgul = new Set<string>();

  constructor(private readonly db: Depo, private readonly calistir: Calistir) {}

  async tara(temizle = true) {
    const nesil = gucNesli();
    if (!turGuncel(nesil)) return;
    // Normal akışta ek yazma yok. Nabız süresi geçmiş kayıt görürse UPDATE anında yeniden kontrol et.
    if (temizle) {
      await this.db.yaz(`UPDATE PrintCommand SET status = 'error', processedAt = ${nowDbDateSql()},
        error = CASE WHEN status = 'pending' THEN 'Zaman aşımı. Komut uygulanmadı.' ELSE ? END
        WHERE ${AKTIF_KOMUT} AND (${SURESI_DOLAN_KOMUT})`, BELIRSIZ);
    }
    if (!turGuncel(nesil)) return;
    const isler = await this.db.oku(ADAYLAR);
    if (!turGuncel(nesil)) return;
    for (const komut of isler) {
      const yazici = komut.printerConfigId;
      if (this.mesgul.has(yazici)) continue;
      this.mesgul.add(yazici);
      // Uzun yükleme başka bir yazıcının bu veya sonraki turunu bekletmez.
      void this.isle(komut, nesil).catch(() => {
        // Sahiplenme yanıtı gelmediğinde yürütme yok. Başkasının kaydına da dokunma.
        console.warn("[relay] Komut sahipliği doğrulanamadı.");
      }).finally(() => this.mesgul.delete(yazici));
    }
  }

  private async isle(cmd: Komut, nesil: number) {
    const token = randomUUID();
    const baslangic = Date.now();
    const alindi = await this.db.yaz(`UPDATE PrintCommand
      SET status = 'running', claimToken = ?, leaseUntilMs = ${SIMDI} + ${SURE_MS}
      WHERE id = ? AND status = 'pending' AND ${GECERLI} AND ${UYGUN}`, token, cmd.id);
    if (alindi !== 1) return;
    if (!turGuncel(nesil)) {
      return this.sonucYaz(cmd.id, token, "Uyku geçişinde onay gecikti. Komut uygulanmadı.");
    }
    if (Date.now() - baslangic >= COMMAND_TTL_MS) {
      return this.sonucYaz(cmd.id, token, "Sahiplenme yanıtı gecikti. Komut uygulanmadı.");
    }

    // Yükleme ve duraklatılmış baskının parça teyidi 90 saniyeyi geçebilir.
    let yenileniyor = false;
    const nabiz = setInterval(() => {
      if (yenileniyor) return;
      yenileniyor = true;
      void this.db.yaz(`UPDATE PrintCommand SET leaseUntilMs = ${SIMDI} + ${SURE_MS}
        WHERE id = ? AND status = 'running' AND claimToken = ?`, cmd.id, token)
        .catch(() => {}).finally(() => { yenileniyor = false; });
    }, 30_000);
    nabiz.unref();

    const bitir = (hata: string | null) => {
      clearInterval(nabiz);
      return this.sonucYaz(cmd.id, token, hata);
    };
    let sonuc;
    try {
      sonuc = await this.calistir(cmd);
    } catch (e) {
      return bitir(e instanceof Error && e.message ? e.message : BELIRSIZ);
    }
    if (!sonuc) return bitir(null);

    // Bambu duraklatılmışken aynı yazıcıda devam komutuna izin ver. Onayı ayrıca kaydet.
    void sonuc.teyit.then(
      durum => bitir(durum === "atlandi" ? null : durum === "red" ? "Parça iptal edilemedi." : PARCA_BELIRSIZ),
      () => bitir(PARCA_BELIRSIZ),
    );
  }

  private async sonucYaz(id: string, token: string, hata: string | null, gecikme = 5000) {
    // Yazma yanıtı kaybolmuş olabilir. Tekrar denenen tek işlem aynı sonucun kaydıdır.
    // Başka bir masaüstü arada süreyi aşmış saydıysa gerçek sonucu yalnız ilk sahip düzeltebilir.
    try {
      await this.db.yaz(`UPDATE PrintCommand SET status = ?, error = ?, processedAt = ${nowDbDateSql()},
        claimToken = NULL, leaseUntilMs = NULL
        WHERE id = ? AND claimToken = ? AND (status = 'running' OR (status = 'error' AND error = ?))`,
      hata ? "error" : "done", hata, id, token, BELIRSIZ);
    } catch {
      setTimeout(() => void this.sonucYaz(id, token, hata, Math.min(gecikme * 2, 30_000)), gecikme).unref();
    }
  }
}
