import { beforeEach, describe, expect, it, vi } from "vitest";
import { printerCfgCached, printerCfgCacheClear } from "@/core/printers/config-cache";
import { printDialogColors, printDialogModel } from "./print-dialog-model";
import { modelDosyaParcalari } from "./model-parts";

const mock = vi.hoisted(() => ({
  find: vi.fn(), printer: vi.fn(), write: vi.fn(), cfg: vi.fn(), range: vi.fn(), full: vi.fn(),
}));
vi.mock("./prisma", () => ({
  prisma: { productModelFile: { findUnique: mock.find, updateMany: mock.write } },
  remotePrisma: { printerConfig: { findUnique: mock.printer } },
}));
vi.mock("./r2", () => ({
  getR2Config: mock.cfg, getObjectRange: mock.range, getObjectBytes: mock.full,
}));

const bytes = Buffer.from([
  "; filament_colour = #00FF00",
  "; filament_type = PETG",
  "EXCLUDE_OBJECT_DEFINE NAME=lamp CENTER=20,21 POLYGON=[[20,20],[22,22],[20,22]]",
  "EXCLUDE_OBJECT_DEFINE NAME=hook CENTER=10,10 POLYGON=[[10,10],[12,12],[10,12]]",
  "PRINT_START",
].join("\n"));
const file = {
  id: "model", printerConfigId: "printer", originalName: "model.gcode", fileType: "gcode",
  storedPath: "", r2Key: "object", sizeBytes: bytes.length, contentMd5: null, colorsJson: null,
};

beforeEach(() => {
  vi.resetAllMocks();
  printerCfgCacheClear();
  mock.find.mockResolvedValue(file);
  mock.cfg.mockResolvedValue({ accountId: "fake", bucket: "local" });
  mock.range.mockResolvedValue(bytes);
  mock.write.mockResolvedValue({ count: 1 });
});

describe("baskı penceresi okumaları", () => {
  it("aynı modelin devam eden sorgusunu paylaşır, tamamlanmış kaydı tutmaz", async () => {
    const run = () => printDialogModel(file.id);
    const [a, b] = await Promise.all([run(), run()]);
    expect(a).toBe(b);
    expect(mock.find).toHaveBeenCalledOnce();
    mock.find.mockResolvedValueOnce(null);
    expect(await run()).toBeNull();
    expect(mock.find).toHaveBeenCalledTimes(2);
  });

  it("kalıcı renkler mevcutsa dosya açılmaz", async () => {
    const info = { colors: [{ index: 3, hex: "#FFFFFF", type: "PLA" }], fileKind: "gcode", source: "gcode" };
    expect(await printDialogColors({ ...file, colorsJson: JSON.stringify(info) })).toEqual(info);
    expect(mock.cfg).not.toHaveBeenCalled();
  });

  it("paralel renk istekleri tek kez okur ve yalnız aynı kayda renkleri yazar", async () => {
    const [a, b] = await Promise.all([printDialogColors(file), printDialogColors(file)]);
    expect(a).toEqual(b);
    expect(a.colors[0]).toMatchObject({ hex: "#00FF00", type: "PETG" });
    expect(mock.range).toHaveBeenCalledOnce();
    expect(mock.full).not.toHaveBeenCalled();
    expect(mock.write).toHaveBeenCalledOnce();
    expect(mock.write.mock.calls[0][0].where).toMatchObject({ id: file.id, sizeBytes: bytes.length, r2Key: "object", contentMd5: null, colorsJson: null });
  });

  it("aynı dosya aralığı için renk ve parça uçları tek bir istek yapar", async () => {
    const small = { ...file, id: "shared" };
    const [colors, parts] = await Promise.all([printDialogColors(small), modelDosyaParcalari(small, false)]);
    expect(colors.colors[0].hex).toBe("#00FF00");
    expect(parts.parts).toHaveLength(2);
    expect(mock.range).toHaveBeenCalledOnce();
  });

  it("kısa dosya cevabını saklamaz ve tekrar deneyebilir", async () => {
    mock.range.mockResolvedValueOnce(bytes.subarray(0, 12));
    expect(await printDialogColors(file)).toMatchObject({ missing: true });
    expect(mock.write).not.toHaveBeenCalled();
    expect((await printDialogColors(file)).colors[0].hex).toBe("#00FF00");
  });

  it("parça listesinde geçici erişim hatası kalıcı olmaz ve dosya yolu değişirse yeniden okur", async () => {
    mock.cfg.mockResolvedValueOnce(null);
    expect(await modelDosyaParcalari(file, false)).toMatchObject({ unavailable: true });
    const results = await Promise.all([modelDosyaParcalari(file, false), modelDosyaParcalari(file, false)]);
    expect(results[0].parts.map(p => p.name)).toEqual(["lamp", "hook"]);
    expect(mock.range).toHaveBeenCalledOnce();
    await modelDosyaParcalari(file, false);
    expect(mock.range).toHaveBeenCalledOnce();
    await modelDosyaParcalari({ ...file, r2Key: "other" }, false);
    expect(mock.range).toHaveBeenCalledTimes(2);
  });

  it("ayar değiştirmeden önce başlayan geç yanıt yeni yazıcı kaydını ezmez", async () => {
    let finish!: (value: { id: string }) => void;
    mock.printer.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const old = printerCfgCached("p");
    printerCfgCacheClear("p");
    mock.printer.mockResolvedValueOnce({ id: "new" });
    await printerCfgCached("p");
    finish({ id: "old" });
    await old;
    expect(await printerCfgCached("p")).toEqual({ id: "new" });
    expect(mock.printer).toHaveBeenCalledTimes(2);
  });
});
