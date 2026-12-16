import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AKTARIM_SURUYOR_MESAJI, startKameraAktarici } from "./camera-relay";
import { acikYayinSayisi } from "./camera-hub";
import { kameraKareYazSql, kameraSahiplenSql } from "@/core/printer-camera";

const fake = vi.hoisted(() => ({
  nabiz: vi.fn(), sorgu: vi.fn(), yaz: vi.fn(), config: vi.fn(),
  yukle: vi.fn(), sil: vi.fn(), imzala: vi.fn(), kamera: vi.fn(), dur: vi.fn(),
  aktarim: vi.fn(), tara: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ remotePrisma: { $queryRawUnsafe: fake.sorgu, $executeRawUnsafe: fake.yaz } }));
vi.mock("@/lib/r2", () => ({
  getR2Config: async () => ({}), listModelObjects: async () => [],
  putObjectBytes: fake.yukle, deleteObject: fake.sil, presignGetUrl: fake.imzala,
}));
vi.mock("./telefon-nabzi", () => ({ nabizDinle: fake.nabiz, startTelefonNabzi: vi.fn() }));
vi.mock("./config-cache", () => ({ printerCfgCached: fake.config }));
vi.mock("./transfer-state", () => ({ aktarimSuruyor: fake.aktarim }));
vi.mock("./moonraker", () => ({ moonrakerBase: vi.fn() }));
vi.mock("./snapmaker-camera", () => ({ snapmakerKameraVar: fake.tara, snapmakerKameraAkisi: fake.kamera }));
vi.mock("./bambu-camera", () => ({ bambuKameraAkisi: fake.kamera }));

let tur: (nabiz: { kamera: number }) => Promise<void>;
const istek = [{ printerConfigId: "telefon" }];
const kapat = async () => {
  fake.sorgu.mockResolvedValue([]);
  await tur({ kamera: 0 });
};

beforeAll(() => {
  startKameraAktarici(() => true);
  tur = fake.nabiz.mock.calls[0][1];
});
beforeEach(() => {
  vi.clearAllMocks();
  fake.config.mockResolvedValue({ id: "telefon", host: "printer.invalid", port: 7125, type: "bambu", accessCode: "demo" });
  fake.sorgu.mockResolvedValue(istek);
  fake.yaz.mockResolvedValue(1);
  fake.aktarim.mockReturnValue(false);
  fake.sil.mockResolvedValue(undefined);
  fake.yukle.mockResolvedValue(undefined);
  fake.imzala.mockResolvedValue("test-url");
  fake.kamera.mockReturnValue({ durdur: fake.dur });
});
afterEach(async () => {
  await kapat();
  expect(acikYayinSayisi()).toBe(0);
});

describe("telefonun kamera oturumu", () => {
  it("kamera tespiti sırasında yükleme başlarsa yazıcıya bağlanmaz", async () => {
    fake.config.mockResolvedValue({ host: "u1.invalid", port: 7125, type: "moonraker" });
    fake.tara.mockImplementationOnce(async () => { fake.aktarim.mockReturnValue(true); return true; });
    await tur({ kamera: 1 });
    expect(fake.kamera).not.toHaveBeenCalled();
    expect(fake.yaz.mock.calls[0][1]).toBe(AKTARIM_SURUYOR_MESAJI);
  });

  it("sahiplik alınırken yükleme başlarsa kamerayı açmadan sahipliği bırakır", async () => {
    fake.yaz.mockImplementationOnce(async () => { fake.aktarim.mockReturnValue(true); return 1; });
    await tur({ kamera: 1 });
    expect(fake.yaz.mock.calls[0][0]).toBe(kameraSahiplenSql());
    expect(fake.yaz.mock.calls[1][1]).toBe(AKTARIM_SURUYOR_MESAJI);
    expect(fake.kamera).not.toHaveBeenCalled();
  });

  it.each(["yükleme", "imzalama"])("%s sırasında telefon kapanırsa geç kalan kareyi bir kez siler ve adresini yazmaz", async asama => {
    let devam!: () => void;
    const bekle = new Promise<void>(resolve => { devam = resolve; });
    const bekleyen = asama === "yükleme" ? fake.yukle : fake.imzala;
    bekleyen.mockImplementationOnce(async () => { await bekle; return "gec-url"; });
    await tur({ kamera: 1 });
    const kare = fake.kamera.mock.calls[0][2];
    kare(Buffer.from("ilk"));
    await vi.waitFor(() => expect(bekleyen).toHaveBeenCalledOnce());
    kare(Buffer.from("ikinci"));
    await kapat();
    expect(fake.dur).toHaveBeenCalledOnce();
    devam();
    await bekleyen.mock.results[0].value;
    await vi.waitFor(() => expect(fake.sil).toHaveBeenCalledOnce());
    expect(fake.sil.mock.calls[0][0]).toBe(fake.yukle.mock.calls[0][0]);
    expect(fake.yukle).toHaveBeenCalledOnce();
    expect(fake.yaz.mock.calls.some(([sql]) => sql === kameraKareYazSql())).toBe(false);
    if (asama === "yükleme") expect(fake.imzala).not.toHaveBeenCalled();
  });
});
