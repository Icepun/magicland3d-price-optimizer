type Ilan = { id: string; salePrice: number; commissionRate: number | null; barcode: string | null };

export function ilanFormu(ilan: Ilan | null) {
  return {
    ilan,
    salePrice: ilan ? String(ilan.salePrice) : "",
    commissionRate: ilan?.commissionRate != null ? String(Math.round(ilan.commissionRate * 10000) / 100) : "",
    listingBarcode: ilan?.barcode ?? "",
  };
}

// Gösterim için yuvarlanan komisyonu ve arka planda değişen fiyatı ilgisiz bir kayıt ezmesin.
export function ilanDegisikligi(form: ReturnType<typeof ilanFormu>, barkod: boolean) {
  const eski = form.ilan;
  const ilk = ilanFormu(eski);
  const veri: Partial<Omit<Ilan, "id">> = {};
  const expected: typeof veri = {};
  if (!eski || form.salePrice !== ilk.salePrice) {
    const fiyat = Number(form.salePrice.trim().replace(",", "."));
    if (!form.salePrice.trim() || !Number.isFinite(fiyat) || fiyat < 0) throw new Error("Geçerli bir satış fiyatı gir.");
    if (fiyat !== eski?.salePrice) {
      veri.salePrice = fiyat;
      if (eski) expected.salePrice = eski.salePrice;
    }
  }
  if (!eski || form.commissionRate !== ilk.commissionRate) {
    const oran = form.commissionRate.trim() ? Number(form.commissionRate.replace(",", ".")) : null;
    if (oran !== null && (!Number.isFinite(oran) || oran < 0 || oran > 100)) throw new Error("Komisyon %0 ile %100 arasında olmalı.");
    const deger = oran === null ? null : oran / 100;
    if (deger !== eski?.commissionRate) {
      veri.commissionRate = deger;
      if (eski) expected.commissionRate = eski.commissionRate;
    }
  }
  const kod = form.listingBarcode.trim() || null;
  if (barkod && (!eski || (form.listingBarcode !== ilk.listingBarcode && kod !== eski.barcode))) {
    veri.barcode = kod;
    if (eski) expected.barcode = eski.barcode;
  }
  if (!eski) return { ...veri, createOnly: true };
  return Object.keys(veri).length ? { ...veri, expected } : null;
}
