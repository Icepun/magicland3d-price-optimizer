/**
 * TÜRKÇE ARAMA — tek kural, masaüstü + telefon.
 *
 * "örümcek" yazan "Örümcek"i, "kulaklik" yazan "Kulaklık"ı, "duvar anahtarlık" yazan "Anahtarlık Duvar"ı
 * bulur: büyük/küçük harf ve Türkçe işaretler düz sayılır, kelimeler hangi sırada olursa olsun aranır.
 *
 * Veritabanında ARAMA YAPMA (`LIKE`, Prisma `contains`): SQLite yalnız a-z harflerini katlar, "ö" ile "Ö"
 * farklıdır (ölçüldü 25 Ara 2026: "örümcek" 0 sonuç, "Örümcek" 1). Satırları al, burada süz.
 *
 * `String.normalize` kullanılmaz: telefonun motorunda eksik olabiliyor. Ayrık yazılmış işaretler
 * (macOS dosya adları: s + ̧) son adımda ayrıca atılır.
 */
export function aramaMetni(metin: string | null | undefined): string {
  return (metin ?? "")
    .replace(/[İIı]/g, "i")
    .toLowerCase()
    .replace(/ş/g, "s")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .replace(/â/g, "a")
    .replace(/î/g, "i")
    .replace(/û/g, "u")
    .replace(/[\u0300-\u036f]/g, "");
}

/** Sorguyu bir kez hazırlar; dönen işlev verilen alanların HEPSİNDE birden bütün kelimeleri arar. */
export function aramaSuzgeci(sorgu: string): (...alanlar: (string | null | undefined)[]) => boolean {
  const kelimeler = aramaMetni(sorgu).split(/\s+/).filter(Boolean);
  if (kelimeler.length === 0) return () => true;
  return (...alanlar) => {
    const metin = aramaMetni(alanlar.filter(Boolean).join(" "));
    return kelimeler.every((k) => metin.includes(k));
  };
}
