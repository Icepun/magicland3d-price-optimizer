interface Searchable {
  name: string;
  alias?: string | null;
  barcode?: string | null;
  sku?: string | null;
  categoryName?: string | null;
  variantGroup?: { name: string } | null;
}

function normalizeSearch(s: string): string {
  return s
    .toLocaleLowerCase("tr-TR")
    .replace(/ı/g, "i")
    .replace(/ş/g, "s")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .replace(/â/g, "a")
    .replace(/î/g, "i")
    .replace(/û/g, "u");
}

// React Query değişen satırı yeni nesneyle günceller. Silinen ürünleri bellekte tutma.
const texts = new WeakMap<Searchable, string>();
export function searchCatalog<T extends Searchable>(products: T[], query: string): T[] {
  const tokens = normalizeSearch(query.trim()).split(/\s+/).filter(Boolean);
  if (!tokens.length) return products;
  return products.filter(product => {
    let text = texts.get(product);
    if (text === undefined) {
      text = normalizeSearch([product.name, product.alias, product.barcode, product.sku,
        product.categoryName, product.variantGroup?.name].filter(Boolean).join(" "));
      texts.set(product, text);
    }
    return tokens.every(token => text.includes(token));
  });
}

/** Ortalama marjı karşılaştırma başına değil, ürün başına bir kez hesapla. */
export function byAverageMargin<T extends { platforms: { profitMargin?: number | null }[] }>(products: T[]): T[] {
  return products.map(product => {
    let sum = 0, count = 0;
    for (const { profitMargin } of product.platforms) {
      if (profitMargin != null) { sum += profitMargin; count++; }
    }
    return { product, margin: count ? sum / count : -Infinity };
  }).sort((a, b) => b.margin - a.margin).map(item => item.product);
}
