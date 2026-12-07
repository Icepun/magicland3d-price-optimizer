/**
 * Küçük gösterim (liste/grid kutucuğu) için optimize görsel URL'i — masaüstü src/lib/image.ts ile aynı.
 *
 * Neden: CDN'ler varsayılan TAM BOY görsel verir (1000px+). ~48px bir kutucuk için tam boyu
 * indirmek + decode etmek YAVAŞ (mobilde liste kasması).
 * - Shopify CDN: `width=` query parametresi.
 * - Hepsiburada CDN (productimages.hepsiburada.net): `/s/{n}/{boyut}/` yol parçası.
 * - Trendyol CDN (cdn.dsmcdn.com): host'tan hemen sonra `mnresize/{w}/{h}/` yol öneki
 *   (curl ile doğrulandı: 189KB → 2.6KB, ~72x küçülme; desteklenmeyen URL'de CDN 200 orijinal döner).
 * Diğer URL'ler olduğu gibi döner.
 */
export function thumbUrl(url: string | null | undefined, px = 160): string | null {
  if (!url) return null;
  if (/(?:cdn|[\w.-]*\.cdn)\.shopify\.com/i.test(url)) {
    return `${url}${url.includes("?") ? "&" : "?"}width=${px}`;
  }
  const ty = url.match(/^(https?:\/\/cdn\.dsmcdn\.com)\/(?!mnresize\/)(.+)$/i);
  if (ty) {
    return `${ty[1]}/mnresize/${px}/${px}/${ty[2]}`;
  }
  // Hepsiburada CDN: `/s/{klasör}/{boyut}/` yol parçası boyutu seçer (100, 200-200, 500-500 …;
  // curl ile doğrulandı: 500-500 43KB → 100-100 ~4KB).
  const hb = url.match(/^(https?:\/\/productimages\.hepsiburada\.net\/s\/\d+\/)[^/]+(\/.+)$/i);
  if (hb) {
    return `${hb[1]}${px}-${px}${hb[2]}`;
  }
  return url;
}
