import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

// Webpack üretim derlemesindeki ilk HTML'yi ölç. Paylaşılan dosya her sayfada
// bir kez sayılır. Sonradan istenen kod ve eski tarayıcı dosyaları dahil değil.
const files = new Map();
function measure(file) {
  if (!files.has(file)) {
    const bytes = readFileSync(join(".next", file));
    files.set(file, {
      raw: bytes.length,
      gzip: gzipSync(bytes, { level: 6 }).length,
      charts: /recharts-(wrapper|surface|sector)/.test(bytes.toString("utf8")),
    });
  }
  return files.get(file);
}

function initialScripts(page) {
  const html = readFileSync(join(".next", "server", "app", page + ".html"), "utf8");
  const sources = new Set();
  for (const [tag] of html.matchAll(/<script\b[^>]*>/gi)) {
    if (/\bnomodule\b/i.test(tag)) continue;
    const match = tag.match(/\ssrc=["']\/_next\/(static\/[^"'?]+\.js)(?:\?[^"']*)?["']/i);
    if (match) sources.add(match[1]);
  }
  if (!sources.size) throw Error(page + " için ilk betikler bulunamadı.");
  const chunks = Array.from(sources, measure);
  const kib = key => (chunks.reduce((total, chunk) => total + chunk[key], 0) / 1024).toFixed(1);
  return { page, files: chunks.length, KiB: kib("raw"), gzipKiB: kib("gzip"), recharts: chunks.some(c => c.charts) };
}

const pages = ["products", "commission-rules", "printers", "reports", "orders", "index"].map(initialScripts);
console.table(pages);
if (!pages.find(p => p.page === "reports").recharts) {
  throw Error("Raporlar çıktısında Recharts doğrulanamadı. Ölçüm yöntemini kontrol et.");
}
for (const row of pages) {
  if (["products", "commission-rules", "index"].includes(row.page) && row.recharts) {
    console.error(row.page + " ilk yükte gereksiz grafik kodu içeriyor.");
    process.exitCode = 1;
  }
}
