import { parseDbDate } from "./sqlite-date";

/** Sadece gün seçildiğinde Türkiye'de gün başı. Saatli eski API girdileri anını korur. */
export function giderOdemeTarihi(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return null;
  const day = value.slice(0, 10);
  // Date, 30 Şubat gibi girişleri sonraki aya taşır.
  const calendar = new Date(day + "T00:00:00Z");
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== day) return null;
  const date = new Date(value === day ? day + "T00:00:00+03:00" : value);
  return Number.isFinite(date.getTime()) ? date : null;
}

/** Aynı formun yeniden gönderilmesiyle iki bağımsız, eşit tutarlı ödeme ayrılır. */
export const GIDER_ISTEK_KIMLIGI = /^[a-zA-Z0-9_-]{12,80}$/;
export const GIDER_CAKISMASI = "Bu ödeme farklı bilgilerle kaydedilmiş. Giderleri yenileyip kaydı kontrol et.";

type Odeme = {
  name: string;
  category: string | null;
  amountKurus: number;
  paidAt: Date | string | number;
  note: string | null;
  vatRate: number | null;
};

export function ayniGiderOdemesi(a: Odeme, b: Odeme): boolean {
  return a.name === b.name && a.category === b.category && Number(a.amountKurus) === b.amountKurus
    && a.note === b.note && a.vatRate === b.vatRate
    && parseDbDate(a.paidAt)?.getTime() === parseDbDate(b.paidAt)?.getTime();
}
