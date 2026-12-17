import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MANUAL_STATUS_KINDS } from "@/core/order-status-kind";
import { LabeledSelect } from "./select";

// Menü açılmadan görünen metni doğrula. Gizli form alanı ham değeri taşıyabilir.
function kapaliMetin(options: { value: string; label: string }[], value: string) {
  const html = renderToStaticMarkup(createElement(LabeledSelect, {
    label: "Seçim", options, value, onChange: () => {}, fallback: "Bulunamadı",
  }));
  return html.match(/data-slot="select-value"[^>]*>([\s\S]*?)<\/span>/)?.[1].replace(/<[^>]+>/g, "");
}

it.each([
  ["pending", "Bekleyen"], ["processing", "Hazırlanıyor"], ["shipped", "Gönderildi"],
  ["delivered", "Teslim Edildi"], ["cancelled", "İptal"],
])("kapalı seçimde %s yerine sipariş listesindeki Türkçe etiket görünür", (value, label) => {
  const options = Object.entries(MANUAL_STATUS_KINDS).map(([value, s]) => ({ value, label: s.label }));
  expect(kapaliMetin(options, value)).toBe(label);
});

it("filament kimliğini yazmaz, silinmiş kayıtta açıklama gösterir", () => {
  const options = [{ value: "none", label: "Filament yok" }, { value: "id-42", label: "PLA Mavi" }];
  expect(kapaliMetin(options, "id-42")).toBe("PLA Mavi");
  expect(kapaliMetin(options, "none")).toBe("Filament yok");
  expect(kapaliMetin(options, "id-99")).toBe("Bulunamadı");
});
