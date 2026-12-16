import { describe, it, expect } from "vitest";
import { partLayers, partStates, selectionImpact } from "./live-parts";

const pack = {
  objects: ["sol", "sag", "govde"],
  pathObject: Uint16Array.of(3, 1, 2, 3, 1, 2, 1, 2, 1, 2),
  pathTool: Uint8Array.of(3, 1, 2, 0, 0, 0, 1, 2, 1, 2),
  pathFeature: new Uint8Array(10),
  layerPathStart: Uint32Array.of(0, 3, 6, 8),
  layerPathEnd: Uint32Array.of(3, 6, 8, 10),
};
const names = ["GOVDE", "SAG", "SOL"];

describe("canlı parça seçimi", () => {
  it("iki farın ortak rengini, önceki katmanları ve o anda basılan katmanı ayırır", () => {
    const layers = partLayers(pack, names);
    expect(selectionImpact(layers, ["SOL", "SAG"], 1)).toEqual({ tools: [1, 2], tail: 2, endLayer: 4 });
    expect(selectionImpact(layers, ["SOL"], 1)).toEqual({ tools: [1], tail: 0, endLayer: 4 });
    expect(selectionImpact(layers, ["SOL", "SAG"], 2)).toEqual({ tools: [1, 2], tail: 1, endLayer: 4 });
    expect(selectionImpact(layers, ["GOVDE"], 2)).toBeNull();
    expect(selectionImpact(layers, ["SOL"], null)).toBeNull();
  });

  it("parça dışı yolları tasarruf saymaz, eksik ya da çift eşlemede tahmin vermez", () => {
    const pathObject = pack.pathObject.slice();
    pathObject[8] = 0;
    const layers = partLayers({ ...pack, pathObject }, names);
    expect(selectionImpact(layers, ["SOL", "SAG"], 1)).toEqual({ tools: [2], tail: 0, endLayer: 4 });
    expect(partLayers(pack, ["sol", "sag", "sag"])).toBeNull();
    expect(partLayers(pack, ["sol", "sag", "alt"])).toBeNull();
    expect(partLayers({ ...pack, pathObject: undefined }, names)).toBeNull();
    pathObject[3] = 88;
    expect(partLayers({ ...pack, pathObject }, names)).toBeNull();
  });

  it("E30 gibi renk kulesi 260'a kadar süren işte 259 sonrası 49 model katmanı yalnız farlarındır", () => {
    const pathObject: number[] = [], pathTool: number[] = [], pathFeature: number[] = [];
    const start: number[] = [], end: number[] = [];
    const add = (id: number, tool: number, feature = 0) => {
      pathObject.push(id); pathTool.push(tool); pathFeature.push(feature);
    };
    for (let i = 1; i <= 308; i++) {
      start.push(pathObject.length);
      const tool = i <= 47 ? 0 : i <= 247 ? 1 : 2;
      if (i <= 260) add(0, tool, 6);
      if (i <= 259) add(3, 3);
      if (i <= 3) add(3, 0);
      add(1, tool); add(2, tool);
      end.push(pathObject.length);
    }
    const layers = partLayers({
      objects: pack.objects, pathObject: Uint16Array.from(pathObject), pathTool: Uint8Array.from(pathTool),
      pathFeature: Uint8Array.from(pathFeature), layerPathStart: Uint32Array.from(start), layerPathEnd: Uint32Array.from(end),
    }, names);
    expect(selectionImpact(layers, ["SOL", "SAG"], 0)).toEqual({ tools: [1, 2], tail: 49, endLayer: 308 });
    expect(selectionImpact(layers, ["SOL"], 0)).toEqual({ tools: [], tail: 0, endLayer: 308 });
    expect(selectionImpact(layers, ["SOL", "SAG"], 289)).toEqual({ tools: [2], tail: 18, endLayer: 308 });
  });

  it("farklı parçalarda kabul, sıra, ret ve belirsizlik birbirini örtmez", () => {
    expect(partStates([{ name: "A", durum: "sirada" }, { name: "B", durum: "atlandi" },
      { name: "C", durum: "sirada" }, { name: "D", durum: "sirada" }],
    ["A"], ["B", "E"], ["C"], ["D"])).toEqual({
      accepted: ["A", "B"], waiting: ["E"], refused: ["C"], unknown: ["D"],
    });
  });
});
