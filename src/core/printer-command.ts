/** Telefonda ve masaüstünde ortak sınır. Yürütülmeye başlamış komutu durdurmaz. */
export const COMMAND_TTL_MS = 90_000;

export function baskiHedefi(jobKey?: string | null, filename?: string | null): string | undefined {
  return jobKey || filename ? "job-v1:" + JSON.stringify([jobKey || null, filename || null]) : undefined;
}

export function hedefiDogrula(param: string | null | undefined, jobKey?: string | null, filename?: string | null, teyit = false) {
  if (param == null) return; // eski telefonlar ve yerel panel
  if (param.startsWith("job-v1:")) {
    let hedef: unknown;
    try { hedef = JSON.parse(param.slice(7)); } catch { /* bozuk hedefle komut yollama */ }
    if (Array.isArray(hedef) && hedef.length === 2) {
      const [is, dosya] = hedef;
      if ((is || dosya) && (is === null || is === jobKey) && (dosya === null || dosya === filename)) return;
    }
  }
  if (teyit) throw new Error("Komut gönderildi ancak aynı baskıda uygulandığı doğrulanamadı.");
  throw new Error("Baskı değişti veya doğrulanamadı. Komut gönderilmedi. Yazıcıyı yenile.");
}
