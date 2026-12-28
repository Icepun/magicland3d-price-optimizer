/**
 * Yazıcıya giden KOPYAYA eklenen satırlar: hareketler aynen kalır, yalnız ısıtma öne alınır, parça
 * iptali ve "tablayı temizledim" dosyaya yazılır.
 */
import { describe, expect, it } from "vitest";
import { isitmaPlaniCikar } from "./isitma-telafisi";
import { isitmayiOneCek, kopyaAdi, onIsitmaPenceresi, parcalariBastanAtla, tablaKontrolunuAtla, u1KopyaHazirla } from "./u1-dosya-yaz";
import { extractContentSignature, normalizeModelFileName } from "@/lib/print-file-signature";
import { printJobDisplayName } from "@/lib/print-job-name";

/** 60 sn'lik hareket = 100 mm/s ile 6000 mm. */
const git = (sn: number, yon: number) => `G1 X${yon ? sn * 100 : 0} E1 F6000`;
const parca = (ad: string, sn: number, yon: number, icinde: string[] = []) =>
  [`EXCLUDE_OBJECT_START NAME=${ad}`, git(sn, yon), ...icinde, `EXCLUDE_OBJECT_END NAME=${ad}`];

/** İki kafa, iki parça; 2. kafanın ön ısıtması "Buyuk" parçasının içine düşüyor (gerçekteki gibi). */
function dosya() {
  return [
    "; başlık", "EXCLUDE_OBJECT_DEFINE NAME=Küçük_id_0 CENTER=1,1", "EXCLUDE_OBJECT_DEFINE NAME=Buyuk_id_1 CENTER=2,2",
    "PRINT_START", "DEFECT_DETECTION_START", "G28 X Y", "DEFECT_DETECTION_DETECT_BED", "T0", "G90", "M83",
    ";LAYER_CHANGE", "M104 S70 T1 ; cooldown",
    ...parca("Küçük_id_0", 60, 1),
    ...parca("Buyuk_id_1", 10, 0, ["M104 S220 T1 ; preheat T1 time: 30s", git(30, 1)]),
    "T1", "M109 S220 T1", ...parca("Küçük_id_0", 5, 0), "PRINT_END", "",
  ].join("\n");
}
const pencere = (g: Buffer | string) => {
  const p = isitmaPlaniCikar(g);
  const d = p.degisimler[0];
  return p.sn[d.kM109] - p.sn[d.kOnIsitma];
};

describe("seçilen parçalarla hazırlanan dosyada ısıtma", () => {
  it("çıkarılan parçayla kısalan ön ısıtma öne alınır; hareketler değişmez", async () => {
    const ozgun = Buffer.from(dosya());
    const w = (await onIsitmaPenceresi(ozgun))!;
    expect(w).toBeGreaterThan(25);
    // Seçim: "Buyuk" çıkarılınca hareketleri gider, ön ısıtma satırı M109'un dibinde kalır.
    const secim = Buffer.from([
      "PRINT_START", "T0", "G90", "M83", ";LAYER_CHANGE", "M104 S70 T1 ; cooldown",
      ...parca("Küçük_id_0", 20, 1), git(10, 0), git(60, 1), "M104 S220 T1 ; preheat T1 time: 30s", "T1", "M109 S220 T1", "",
    ].join("\n"));
    expect(pencere(secim)).toBeLessThan(1);
    const { bytes, sayi } = await isitmayiOneCek(secim, w);
    expect(sayi).toBe(1);
    expect(pencere(bytes)).toBeGreaterThanOrEqual(w * 0.9);
    const eklenen = "M104 S220 T1 ; preheat T1 time: 30s\n";
    expect(bytes.toString().replace(eklenen, "")).toBe(secim.toString());
  });

  it("ısıtma soğutmadan ve ilk katmandan önceye konmaz; süre yeterliyse dosya aynı kalır", async () => {
    const kisa = Buffer.from([
      "PRINT_START", git(90, 1), ";LAYER_CHANGE", "M104 S70 T1 ; cooldown", git(3, 0),
      "M104 S220 T1 ; preheat T1 time: 30s", "M109 S220 T1", "",
    ].join("\n"));
    const { bytes } = await isitmayiOneCek(kisa, 30);
    const s = bytes.toString().split("\n");
    expect(s.indexOf("M104 S220 T1 ; preheat T1 time: 30s")).toBe(s.indexOf("M104 S70 T1 ; cooldown") + 1);
    const ozgun = Buffer.from(dosya());
    expect((await isitmayiOneCek(ozgun, await onIsitmaPenceresi(ozgun))).bytes).toBe(ozgun);
    expect((await isitmayiOneCek(ozgun, null)).bytes).toBe(ozgun);
  });
});

describe("parça iptali dosyanın içinde", () => {
  it("iptal satırı tanımların hemen ardında; ısıtma iptale göre öne alınır", async () => {
    const ozgun = Buffer.from(dosya());
    const c = (await parcalariBastanAtla(ozgun, ["Buyuk_id_1"]))!.toString();
    const s = c.split("\n");
    expect(s[3]).toBe("EXCLUDE_OBJECT NAME=Buyuk_id_1");
    expect(s[4]).toBe("PRINT_START");
    const telafi = s.findIndex((x) => x === "M104 S220 T1 ; mlhub-telafi");
    expect(telafi).toBeGreaterThan(s.indexOf("M104 S70 T1 ; cooldown"));
    expect(telafi).toBeLessThan(s.findIndex((x) => x.includes("preheat")));
    // Eklenenler çıkınca dosya birebir özgün.
    expect(s.filter((x) => !x.startsWith("EXCLUDE_OBJECT NAME=") && !x.includes("mlhub-telafi")).join("\n")).toBe(dosya());
    // Baskı sürerken başka parça da iptal edilirse plan dilimleyicinin özgün satırından çıkar.
    expect(pencere(c)).toBeCloseTo(pencere(dosya()), 3);
  });

  it("Türkçe adlı parça bulunur; bilinmeyen ad ya da tüm parçalar için dosyaya yazılmaz", async () => {
    const ozgun = Buffer.from(dosya());
    expect((await parcalariBastanAtla(ozgun, ["Küçük_id_0"]))!.toString()).toContain("EXCLUDE_OBJECT NAME=Küçük_id_0\n");
    expect(await parcalariBastanAtla(ozgun, ["Yok_id_9"])).toBeNull();
    expect(await parcalariBastanAtla(ozgun, ["Küçük_id_0", "Buyuk_id_1"])).toBeNull();
    expect(await parcalariBastanAtla(Buffer.from("G1 X1\n"), ["a"])).toBeNull();
  });
});

describe("tablayı temizledim", () => {
  it("yalnız kontrol satırı yoruma döner; uzunluk ve kaynak değişmez", () => {
    const ozgun = Buffer.from(dosya());
    const c = tablaKontrolunuAtla(ozgun)!;
    expect(c.length).toBe(ozgun.length);
    expect(c.toString()).toContain("\n;EFECT_DETECTION_DETECT_BED\n");
    expect(c.toString()).toContain("\nDEFECT_DETECTION_START\n");
    expect(ozgun.toString()).toBe(dosya());
    expect(tablaKontrolunuAtla(Buffer.from("\nDEFECT_DETECTION_DETECT_BEDX\n"))).toBeNull();
  });

  it("yapılamayan istek işaretlenmez → çağıran özgün dosyayı gönderir", async () => {
    const r = await u1KopyaHazirla(Buffer.from("G1 X1\n"), { atlanacak: ["a"], tablaTemiz: true });
    expect(r.yapilan).toEqual({ atlanacak: [], tablaTemiz: false });
    const ok = await u1KopyaHazirla(Buffer.from(dosya()), { atlanacak: ["Buyuk_id_1"], tablaTemiz: true });
    expect(ok.yapilan).toEqual({ atlanacak: ["Buyuk_id_1"], tablaTemiz: true });
  });
});

describe("kopyanın adı", () => {
  const md5 = "8d28f87e04aabbccddeeff0011223344";
  it("özgün imza sonda kalır, seçim sırası adı değiştirmez, ek kullanıcıya gösterilmez", () => {
    const a = kopyaAdi("Darth Kol Gövde 2s1dk.gcode", md5, { atlanacak: ["x", "y"], tablaTemiz: true });
    expect(a).toMatch(/^Darth Kol Gövde 2s1dk-secili-[0-9a-f]{8}-temiz-8d28f87e04\.gcode$/);
    expect(kopyaAdi("Darth Kol Gövde 2s1dk.gcode", md5, { atlanacak: ["y", "x"], tablaTemiz: true })).toBe(a);
    expect(extractContentSignature(a)).toBe("8d28f87e04");
    expect(normalizeModelFileName(a)).toBe(normalizeModelFileName("Darth Kol Gövde 2s1dk.gcode"));
    expect(printJobDisplayName(a)).toBe(printJobDisplayName("Darth Kol Gövde 2s1dk-8d28f87e04.gcode"));
    // Adı gerçekten böyle biten model de kaybolmaz.
    expect(printJobDisplayName("temiz.gcode")).toBe("temiz");
  });
});
