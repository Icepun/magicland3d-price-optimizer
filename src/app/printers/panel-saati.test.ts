import { expect, it } from "vitest";
import { bayatVeriYasi } from "./panel-saati";

it.each([[true, 12_000], [false, 45_000]] as const)("aktiflik %s iken yalnız bayat verinin yaşı ekrana yansır", (aktif, esik) => {
  const son = 200_000;
  for (let i = 0; i <= esik; i += 1000) {
    expect(bayatVeriYasi(son, son + i, aktif, false)).toBeNull();
  }
  expect(bayatVeriYasi(son, son + esik + 1, aktif, false)).toBe(esik + 1);
  expect(bayatVeriYasi(son, son + 1, aktif, true)).toBe(1);
  expect(bayatVeriYasi(son, son - 100, aktif, true)).toBe(0);
  expect(bayatVeriYasi(0, son, aktif, true)).toBeNull();
});
