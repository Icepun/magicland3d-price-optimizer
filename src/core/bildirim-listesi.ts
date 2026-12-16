/** Anlık durum ile aynı olayın kalıcı kaydını tek satır göster.
 * Ayrı baskı geçmişini ya da aynı adlı başka yazıcının olayını yutma. */
interface Satir {
  id: string;
  title: string;
  body: string;
  severity: string;
  createdAt?: number | string | null;
  olayId?: string;
}

export function bildirimleriBirlestir<T extends Satir>(
  anlik: T[], olaylar: T[], tip: (a: T) => string | undefined,
): T[] {
  const liste = new Map<string, T>(anlik.map((a) => [a.id, a]));
  for (const olay of olaylar) {
    const tur = tip(olay);
    const ariza = tur === "printer-error" || tur === "printer-paused"
      ? /^printer-fault:(.+):\d+$/.exec(olay.id)
      : null;
    const id = ariza ? `printer-${ariza[1]}-${tur === "printer-error" ? "error" : "paused"}` : olay.id;
    const canli = liste.get(id);
    if (!canli || canli.olayId || (ariza && canli.body !== olay.body)) {
      liste.set(olay.id, olay);
      continue;
    }
    // Canlı metni koru. Geçmişteki olayın gerçek kimliği okundu yazımı için gereklidir.
    liste.set(id, { ...canli, createdAt: olay.createdAt, olayId: olay.id,
      severity: ariza ? olay.severity : canli.severity });
  }
  return [...liste.values()];
}

export function bildirimSirasi(a: Satir, b: Satir): number {
  const oncelik = (s: string) => s === "critical" ? 0 : s === "warning" ? 1 : 2;
  return oncelik(a.severity) - oncelik(b.severity);
}

export function yaziciUyariMetni(pr: { name: string; productName: string | null; statusMessage: string | null }) {
  return pr.name + (pr.productName ? " — " + pr.productName : "") + (pr.statusMessage ? " · " + pr.statusMessage : "");
}
