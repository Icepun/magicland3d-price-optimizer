/** Komut yazıcıya ulaşmış olabilir. İstemci, kart ve kalıcı bildirim aynı uyarıyı gösterir. */
export const START_UNCONFIRMED = "Baskı başlangıcı doğrulanamadı. Tekrar göndermeden önce yazıcıdaki işi kontrol et.";

export class UnconfirmedPrintStart extends Error {
  constructor(message = START_UNCONFIRMED) {
    super(message);
    this.name = "UnconfirmedPrintStart";
  }
}

type Phase = "kontrol" | "dosyaSorgusu" | "indirme" | "paketleme" | "baglanti" | "oturum"
  | "veriKanali" | "yukleme" | "dosyaDogrulama" | "baslatma" | "teyit" | "parcalar" | "eslestirme";

/** Bir gönderime ait süreler. Kimlik veya paket içeriği kaydetmez. */
export class PrintTrace {
  private phase: Phase = "kontrol";
  private since = performance.now();
  private ms: Partial<Record<Phase, number>> = {};
  reuse = false;
  recovered = false;
  attempts = 0;
  bytesSent = 0;
  sizeUnsupported = false;

  enter(phase: Phase) {
    const now = performance.now();
    this.ms[this.phase] = (this.ms[this.phase] ?? 0) + Math.round(now - this.since);
    this.phase = phase;
    this.since = now;
  }

  result() {
    this.enter(this.phase);
    return {
      sonAsama: this.phase, asamaMs: { ...this.ms }, hazirDosya: this.reuse,
      yuklemeSayisi: this.attempts, aktarilanBayt: this.bytesSent, durumdanDogrulandi: this.recovered,
      ...(this.sizeUnsupported ? { boyutSorgusuDesteksiz: true } : {}),
    };
  }
}
