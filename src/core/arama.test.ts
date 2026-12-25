import { describe, expect, it } from "vitest";
import { aramaMetni, aramaSuzgeci } from "./arama";

const bulur = (sorgu: string, ...alanlar: (string | null | undefined)[]) => aramaSuzgeci(sorgu)(...alanlar);

describe("Türkçe arama", () => {
  it.each([
    ["örümcek", "Örümcek Adam Standı"],
    ["ÖRÜMCEK", "Örümcek Adam Standı"],
    ["orumcek", "Örümcek Adam Standı"],
    ["iskelet", "İskelet Kalemlik"],
    ["İSKELET", "iskelet kalemlik"],
    ["ışık", "IŞIKLI TABELA"],
    ["isik", "Işıklı Tabela"],
    ["kulaklik", "Kulaklık Standı"],
    ["KULAKLIK", "Kulaklık Standı"],
    ["çelenk", "Yılbaşı Çelenk"],
    ["Şövalye", "sovalye figürü"],
    ["ğ", "Dağ Evi"],
    ["dokuman", "DÖKÜMAN"],
  ])("%s → %s", (sorgu, metin) => {
    expect(bulur(sorgu, metin)).toBe(true);
  });

  it("kelimeler başka sırada ve araya giren kelimelerle de bulunur; biri eksikse bulunmaz", () => {
    expect(bulur("duvar anahtarlık", "Anahtarlık Askısı - Duvara Monte")).toBe(true);
    expect(bulur("duvar kupa", "Anahtarlık Askısı - Duvara Monte")).toBe(false);
  });

  it("birden çok alanda arar, boş alan ve boş sorgu sorun çıkarmaz", () => {
    expect(bulur("delorean m3ddlr", "Delorean Askısı", null, "M3DDLR")).toBe(true);
    expect(bulur("   ", "herhangi")).toBe(true);
    expect(bulur("x", null, undefined)).toBe(false);
  });

  it("ayrık yazılmış işaretler (macOS dosya adı) aynı sayılır", () => {
    expect(aramaMetni("s\u0327o\u0308valye")).toBe(aramaMetni("şövalye"));
  });
});
