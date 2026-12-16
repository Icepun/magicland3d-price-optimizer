import { dbEpochMs } from "./sqlite-date";
import { TUM_PLATFORMLAR } from "./ad-cost";

export interface CiroDonemi {
  platform: string;
  bas: number;
  bit: number | null;
}

type CiroOku = (sql: string, args: (string | number)[]) => Promise<Record<string, unknown>[]>;

/**
 * Aynı satış satırının tarihi bir kez çözülür. Marka ve kanal bütçelerinin zaman
 * aralıkları örtüşebilir. Bu yüzden her dönemin toplamı ayrı bir sütundur.
 * Uzun geçmişler de SQLite'ın parametre ve sütun sınırları altında kalır.
 */
export async function reklamCirolari(donemler: readonly CiroDonemi[], simdi: number, oku: CiroOku): Promise<number[]> {
  const sonuc: number[] = [];
  for (let offset = 0; offset < donemler.length; offset += 128) {
    const grup = donemler.slice(offset, offset + 128);
    const args: (string | number)[] = [];
    const sutunlar = grup.map(({ platform, bas, bit }, i) => {
      const marka = platform === TUM_PLATFORMLAR;
      args.push(bas, Math.min(bit ?? simdi, simdi));
      if (!marka) args.push(platform);
      const kosul = `an BETWEEN ? AND ?${marka ? "" : " AND platform = ?"}`;
      return `COALESCE(SUM(revenueKurus) FILTER (WHERE ${kosul}), 0) / 100.0 AS ciro${i || ""}`;
    });
    // Manuel siparişin güncel kaynağı ManualOrder. Eski snapshot kopyası, iptal
    // ve çevrilmemiş döviz satırları TL reklam bütçesinin paydasını büyütmemeli.
    const [satir] = await oku(
      `WITH satis AS ${grup.length === 1 ? "" : "MATERIALIZED"} (
         SELECT ${dbEpochMs("orderedAt")} AS an, platform, revenueKurus
           FROM OrderFinanceSnapshot
          WHERE platform <> 'manual' AND (statusKind IS NULL OR statusKind <> 'cancelled')
            AND UPPER(TRIM(COALESCE(NULLIF(currency, ''), 'TRY'))) = 'TRY'
       ) SELECT ${sutunlar.join(", ")} FROM satis`,
      args
    );
    for (let i = 0; i < grup.length; i++) {
      const v = satir?.[`ciro${i || ""}`];
      if (v == null || !Number.isFinite(Number(v))) throw new Error("Reklam dönemi cirosu okunamadı.");
      sonuc.push(Number(v));
    }
  }
  return sonuc;
}

/**
 * Ön kontrolden sonra başka bir cihaz aynı başlangıcı yazabilir. İki ifadeyi
 * aynı işlemde çalıştır. Çakışma varsa ikisi de sıfır satır değiştirir.
 */
export function reklamDonemiYazma(d: {
  id: string; platform: string; dailyAmount: number; basMs: number;
  baslangic: string | number; eskiBitis: string | number; olusturma: string | number;
}) {
  const yok = `NOT EXISTS (SELECT 1 FROM AdBudget WHERE platform = ? AND ${dbEpochMs("validFrom")} >= ?)`;
  return [
    {
      sql: `UPDATE AdBudget SET validTo = ?
             WHERE platform = ? AND (validTo IS NULL OR ${dbEpochMs("validTo")} >= ?)
               AND ${yok}`,
      args: [d.eskiBitis, d.platform, d.basMs, d.platform, d.basMs],
    },
    {
      sql: `INSERT INTO AdBudget (id, platform, dailyAmount, validFrom, validTo, isActive, createdAt)
            SELECT ?, ?, ?, ?, NULL, 1, ? WHERE ${yok}`,
      args: [d.id, d.platform, d.dailyAmount, d.baslangic, d.olusturma, d.platform, d.basMs],
    },
  ];
}
