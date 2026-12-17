import { describe, expect, it } from "vitest";
import { selectBambuGcode } from "./bambu-selection";

// DeLorean plakasındaki gibi 0,16 mm'lik parça basılırken 0,20 mm'lik
// diğer parçaya ait bir ara seviye ve kamera bloğu araya giriyor.
const camera = [
  "; object ids of layer 3 start: 20", "M624 AgAAAAAAAAA=", "; SKIPPABLE_START",
  "; SKIPTYPE: timelapse", "M622.1 S1", "M1002 judge_flag timelapse_record_flag", "M622 J1",
  "G92 E0", "G1 Z0.8", "G1 X0 F18000", "M400", "M971 S11 C11 O0", "M623",
  "; SKIPTYPE: head_wrap_detect", "M622.1 S1", "M1002 judge_flag g39_3rd_layer_detect_flag", "M622 J1",
  "M400", "G90", "M83", "M204 S5000", "G0 Z2 F4000", "      G0 X261 Y250 F20000", "M400 P200", "G39 S1", "G0 Z2 F4000",
  "M622.1 S1", "M1002 judge_flag g39_detection_flag", "M622 J1", "M623", "M623",
  "; SKIPPABLE_END", "G1 Z0.800", "; object ids of this layer3 end: 20", "M625",
];
function object(id: number, z: number) {
  return [
    "; start printing object, unique label id: " + id, "M624 " + (id === 10 ? "AQAAAAAAAAA=" : "AgAAAAAAAAA="),
    "G1 X" + id + " Y40 Z0.9 F18000", "G1 Z" + z, "G1 E.8 F1800", "; FEATURE: Outer wall",
    "G1 X" + (id + 1) + " Y41 E0.1 F1200", "G1 E-.8 F1800", "; stop printing object, unique label id: " + id, "M625",
  ];
}
function layer(n: number, z: number, h: number) {
  return [
    "; CHANGE_LAYER", "; Z_HEIGHT: " + z, "; LAYER_HEIGHT: " + h,
    "; layer num/total_layer_count: " + n + "/5", "; update layer progress", "M73 L" + n,
    "M991 S0 P" + (n - 1) + " ;notify layer change",
  ];
}
const gcode = [
  "; BambuStudio 02.09.01.70", "; model printing time: 5m 10s; total estimated time: 10m 0s",
  "; total layer number: 5", "; model label id: 10,20", "; object max height: 0.68,0.4",
  "; max_z_height: 0.68", "; printer_model = Bambu Lab A1", "; print_sequence = by layer",
  "; enable_prime_tower = 0", "; use_relative_e_distances = 1", "; machine_load_filament_time = 11",
  "; machine_unload_filament_time = 12", "; slow_down_for_layer_cooling = 1", "; slow_down_layer_time = 8",
  "; filament_colour = #000000", "; initial_layer_print_height = 0.2", "; layer_height = 0.16",
  "; min_layer_height = 0.08", "; max_layer_height = 0.28", "; EXECUTABLE_BLOCK_START",
  "M620 S0A", "T0", "M621 S0A", "; MACHINE_START_GCODE_END", "M639 AwAAAAAAAAA=", ";VT0 H-1",
  "G90", "G21", "M83", "G1 E-.8 F1800", ...layer(1, 0.2, 0.2), ...object(10, 0.2), ...object(20, 0.2),
  ...layer(2, 0.36, 0.16), ...object(10, 0.36),
  ...layer(3, 0.4, 0.04), "M106 S170", ...object(20, 0.4), ...camera, ...object(20, 0.4),
  ...layer(4, 0.52, 0.12), ...object(10, 0.52), ...layer(5, 0.68, 0.16), ...object(10, 0.68),
  "; MACHINE_END_GCODE_START", "M73 P100 R0", "; EXECUTABLE_BLOCK_END", "",
].join("\n");
const prepare = (s: string) => selectBambuGcode(Buffer.from(s), "A1", ["10", "20"], ["20"], [0]);

describe("Bambu A1 ara Z seviyeleri", () => {
  it("yalnız atlanan parçanın seviyesini çıkarır, nozul kontrolünü ve kalan baskı yüksekliklerini korur", async () => {
    const { before, after, result, layerTools, coolingLayers } = await prepare(gcode);
    expect(before.layers).toBe(5);
    expect(after).toMatchObject({ layers: 4, blocks: 4 });
    expect([...layerTools.keys()]).toEqual([1, 2, 3, 4]);
    expect(coolingLayers).toBe(2);
    expect(result.match(/^M73 L\d+/gm)).toEqual(["M73 L1", "M73 L2", "M73 L3", "M73 L4"]);
    expect(result.match(/^M991 S0 P\d+/gm)).toEqual([0, 1, 2, 3].map(i => "M991 S0 P" + i));
    expect(result.match(/^; Z_HEIGHT: .*/gm)).toEqual([0.2, 0.36, 0.52, 0.68].map(z => "; Z_HEIGHT: " + z));
    expect(result).toContain("; Z_HEIGHT: 0.52\n; LAYER_HEIGHT: 0.16\n; layer num/total_layer_count: 3/4");
    expect(result).toMatch(/M73 L3[\s\S]*M106 S170[\s\S]*G39 S1[\s\S]*G1 Z0.52 F600[\s\S]*M73 L4/);
    expect(result.match(/^G39 S1$/gm)).toHaveLength(1);
    expect(result).not.toMatch(/G1 X2[01] |M971 |M624 Ag|SKIPTYPE: timelapse/);
    expect(result.match(/^M624 /gm)).toHaveLength(4);
    expect(result.match(/^M625$/gm)).toHaveLength(4);
  });

  it.each([
    ["gerçek katman boşluğu", "Z_HEIGHT: 0.52", "Z_HEIGHT: 0.61"],
    ["eksik son katman", "height: 0.68,0.4", "height: 0.84,0.4"],
    ["bozuk katman sayacı", "M991 S0 P2", "M991 S0 P3"],
    ["hatalı kamera maskesi", "M624 AgAAAAAAAAA=\n; SKIPPABLE", "M624 AQAAAAAAAAA=\n; SKIPPABLE"],
    ["beklenmeyen kamera komutu", "M971 S11 C11 O0", "M1003 S0"],
    ["dengesiz koşul", "M971 S11 C11 O0", "M623"],
    ["farklı nozul dönüşü", "G1 Z0.800", "G1 Z0.100"],
  ])("%s varsa optimizasyonu durdurur", async (_, from, to) => {
    await expect(prepare(gcode.replace(from, to))).rejects.toThrow("katman yükseklikleri doğrulanamadı");
  });
});
