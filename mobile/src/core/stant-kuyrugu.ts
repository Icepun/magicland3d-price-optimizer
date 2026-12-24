import { stantIslemleriOku, type StantIslemi } from "./stant-satis";

/**
 * STANT İŞLEM KUYRUĞU — fuar alanında internet kopsa da satış durmaz.
 *
 * Her işlem önce cihaza yazılır, sonra SIRAYLA gönderilir. Bağlantı yoksa işlem sırada bekler ve
 * birkaç saniyede bir yeniden denenir; uygulama kapansa da kaybolmaz. Sunucunun kesin olarak
 * reddettiği işlem (ürün listeden silinmiş gibi) sırayı tıkamasın diye atılır ve bildirilir.
 */
export interface StantKuyrukBaglantisi {
  oku: () => string | null;
  yaz: (metin: string) => void;
  gonder: (islem: StantIslemi) => Promise<void>;
  /** Yeniden denemenin anlamı yok mu? */
  kaliciHata: (hata: unknown) => boolean;
  /** İşlem sunucuya ulaştı — ekrandaki sunucu durumuna işlenir (sıradan düşmeden ÖNCE çağrılır). */
  gonderildi: (islem: StantIslemi) => Promise<void> | void;
  reddedildi: (islem: StantIslemi, hata: unknown) => void;
}

export interface StantKuyrukDurumu {
  islemler: readonly StantIslemi[];
  /** Son gönderim bağlantı yüzünden düştü → "bağlantı bekleniyor". */
  bekliyor: boolean;
}

export const STANT_YENIDEN_DENEME_MS = 4_000;

export class StantKuyrugu {
  private durum: StantKuyrukDurumu;
  private readonly dinleyenler = new Set<() => void>();
  private calisiyor = false;
  private zamanlayici: ReturnType<typeof setTimeout> | null = null;
  private kapali = false;

  constructor(private readonly b: StantKuyrukBaglantisi) {
    this.durum = { islemler: stantIslemleriOku(b.oku()), bekliyor: false };
  }

  anlik = (): StantKuyrukDurumu => this.durum;

  dinle = (f: () => void): (() => void) => {
    this.dinleyenler.add(f);
    return () => this.dinleyenler.delete(f);
  };

  ekle(...yeni: StantIslemi[]): void {
    this.yayinla({ ...this.durum, islemler: [...this.durum.islemler, ...yeni] });
    void this.bosalt();
  }

  /** Açılışta ve bağlantı geri gelince çağrılır. */
  baslat(): void {
    this.kapali = false;
    void this.bosalt();
  }

  durdur(): void {
    this.kapali = true;
    if (this.zamanlayici) clearTimeout(this.zamanlayici);
    this.zamanlayici = null;
  }

  private yayinla(yeni: StantKuyrukDurumu): void {
    const kaydet = yeni.islemler !== this.durum.islemler;
    this.durum = yeni;
    if (kaydet) this.b.yaz(JSON.stringify(yeni.islemler));
    for (const f of this.dinleyenler) f();
  }

  private async bosalt(): Promise<void> {
    if (this.calisiyor || this.kapali) return;
    this.calisiyor = true;
    if (this.zamanlayici) clearTimeout(this.zamanlayici);
    this.zamanlayici = null;
    try {
      while (this.durum.islemler.length > 0 && !this.kapali) {
        const islem = this.durum.islemler[0];
        try {
          await this.b.gonder(islem);
          await this.b.gonderildi(islem);
        } catch (hata) {
          if (!this.b.kaliciHata(hata)) {
            if (!this.durum.bekliyor) this.yayinla({ ...this.durum, bekliyor: true });
            if (!this.kapali) this.zamanlayici = setTimeout(() => void this.bosalt(), STANT_YENIDEN_DENEME_MS);
            return;
          }
          this.b.reddedildi(islem, hata);
        }
        this.yayinla({ islemler: this.durum.islemler.slice(1), bekliyor: false });
      }
    } finally {
      this.calisiyor = false;
    }
  }
}
