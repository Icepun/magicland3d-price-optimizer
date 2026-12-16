const filters = new Set([
  "active", "inactive", "hidden", "all", "out-of-stock", "negative-profit", "missing-cost", "missing-desi",
]);
const platforms = new Set(["trendyol", "shopify", "hepsiburada", "n11"]);

// computeProducts ilk değeri okur. Parametre sırası veya izleme alanı yüzünden
// aynı tam kataloğu RAM'de ve diskte tekrar saklama. Yeni süzgeçleri buraya da ekle.
export function productListKey(params: URLSearchParams): string | null {
  if (["ids", "search", "lite", "ayarOnizleme"].some(key => params.has(key))) return null;
  const filter = params.get("filter") ?? "active";
  const platform = params.get("platform");
  if (!filters.has(filter) || (platform && !platforms.has(platform))) return null;

  const key = new URLSearchParams({ filter });
  if (platform) key.set("platform", platform);
  if (filter !== "hidden" && params.get("includeHidden") === "1") key.set("includeHidden", "1");
  if (params.get("yerelGorsel") === "1") key.set("yerelGorsel", "1");
  return "products:v5:" + key.toString();
}
