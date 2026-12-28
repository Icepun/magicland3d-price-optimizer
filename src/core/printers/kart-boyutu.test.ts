import { describe, expect, it } from "vitest";
import { kartBoyutu } from "./kart-boyutu";

describe("kartBoyutu", () => {
  it("boyut seçilmediyse kutudan çıkan 32 GB kart varsayılır", () => {
    expect(kartBoyutu(null, 27_870_036_726)).toEqual({ gb: 32, varsayildi: true });
  });
  it("kullanıcının seçtiği boyut her zaman kazanır", () => {
    expect(kartBoyutu(128, 10e9)).toEqual({ gb: 128, varsayildi: false });
  });
  it("32 GB'tan fazla dosya varsa tahmin edilmez, sorulur", () => {
    expect(kartBoyutu(null, 40e9)).toEqual({ gb: null, varsayildi: false });
  });
});
