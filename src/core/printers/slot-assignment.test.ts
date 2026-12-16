import { describe, expect, it } from "vitest";
import { assignSlots, slotChoice } from "./slot-assignment";

const red = { slot: 0, amsId: 16, yuva: 0, color: "#FF0000", type: "PLA", empty: false };
const blue = { ...red, slot: 1, yuva: 1, color: "#0000FF" };
const colors = [{ index: 2, hex: red.color }, { index: 3, hex: blue.color }];

describe("baskı penceresinde güncel filament eşlemesi", () => {
  it("yalnız otomatik satırları yeni rapora göre taşır, dilimleyicinin seyrek renk indekslerini korur", () => {
    const manual = { 3: slotChoice(blue) };
    const first = assignSlots(colors, [red, blue], manual, true, true);
    const moved = assignSlots(colors, [{ ...red, color: "#00FF00" }, blue, { ...red, slot: 2 }], manual, true, true);
    expect(first.map(x => x.slot)).toEqual([0, 1]);
    expect(moved).toEqual([{ slot: 2, changed: false }, { slot: 1, changed: false }]);
  });

  it.each([{ color: "#ABCDEF" }, { type: "PETG" }, { empty: true }, { amsId: 2 }, { yuva: 2 }])(
    "elle seçilen makara değişince yeniden seçim ister (%j)", change => {
      const chosen = { 2: slotChoice(red) };
      const next = { ...red, ...change };
      expect(assignSlots(colors, [next, blue], chosen, true, true)[0].changed).toBe(true);
      expect(assignSlots(colors, [blue], chosen, true, true)[0].changed).toBe(true);
    },
  );

  it("hex yazımı ve kalan miktar değiştiğinde onayı korur", () => {
    const next = { ...red, color: "#ff0000", remain: 70 };
    expect(assignSlots(colors, [next], { 2: slotChoice(red) }, true, true)[0].changed).toBe(false);
  });

  it("boş AMS yuvasını önermiyor, çevrimdışı renklere göre otomatik seçim yapmıyor", () => {
    const slots = [{ ...red, empty: true }, blue];
    expect(assignSlots(colors, slots, {}, true, false).map(x => x.slot)).toEqual([1, 1]);
    expect(assignSlots(colors, [slots[0]], {}, true, true)[0].slot).toBe(-1);
    expect(assignSlots(colors, slots, { 2: slotChoice(blue) }, true, true, true).map(x => x.slot)).toEqual([1, -1]);
  });

  it("U1 kafa numaralarını renge göre değiştirmez", () => {
    expect(assignSlots(colors, [red, blue], {}, false, true).map(x => x.slot)).toEqual([2, 3]);
    expect(assignSlots(colors, [red, blue], { 3: slotChoice(red) }, false, true).map(x => x.slot)).toEqual([2, 0]);
  });
});
