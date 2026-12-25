import { describe, expect, it } from "vitest";
import { HAVUZ_BAYAT_MS, havuzBayatMi } from "./havuz-bayatlik";

const SIMDI = Date.parse("2026-12-25T09:30:00.000Z");

describe("eşleşmemiş ilan listesi bayat mı", () => {
  it("bir ay önceki liste bayat (25 Ara 2026: 21 Kasım'dan kalmıştı)", () => {
    expect(havuzBayatMi([{ lastSeenAt: "2026-11-21T07:55:02.218Z" }], SIMDI)).toBe(true);
  });
  it("en yeni kayda bakılır; bir saatten yeniyse tazelenmez", () => {
    const yeni = new Date(SIMDI - HAVUZ_BAYAT_MS + 1000).toISOString();
    expect(havuzBayatMi([{ lastSeenAt: "2026-11-21T07:55:02.218Z" }, { lastSeenAt: yeni }], SIMDI)).toBe(false);
  });
  it("boş liste ve okunamayan tarih bayattır", () => {
    expect(havuzBayatMi([], SIMDI)).toBe(true);
    expect(havuzBayatMi([{ lastSeenAt: null }, { lastSeenAt: "bozuk" }], SIMDI)).toBe(true);
  });
});
