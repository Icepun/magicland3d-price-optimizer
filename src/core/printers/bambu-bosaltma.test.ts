import { describe, it, expect } from "vitest";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { unzipSync } from "fflate";
import { bloklardanFilamentiKaldir, secilmeyenParcalariBosalt } from "./bambu-bosaltma";

/** Gerçek Bambu plakasının iskeleti (A1, 6 Ara 2026 dosyalarından kısaltıldı). */
const GCODE = [
  "; HEADER_BLOCK_START",
  "; HEADER_BLOCK_END",
  "G90",
  "M83 ; use relative distances for extrusion",
  "; CHANGE_LAYER",
  "G1 E-.8 F1800",
  "; start printing object, unique label id: 11",
  "M624 AQAAAAAAAAA=",
  "G1 X143.503 Y174.538 F42000",
  "G1 Z.2",
  "G1 E.8 F1800",
  "; FEATURE: Inner wall",
  "G1 X143.503 Y96.382 E2.911",
  "G1 X167.38 Y81.462 E1.04869 ; yorum",
  "G2 X150.1 Y90.2 I1.5 J-.4 E.31234",
  "G1 X143.095 Y173.331 E-.76",
  "G1 E-.04 F1800",
  "; stop printing object, unique label id: 11",
  "M625",
  "; start printing object, unique label id: 22",
  "M624 AgAAAAAAAAA=",
  "G1 X100 Y100 F42000",
  "G1 E.8 F1800",
  "G1 X110 Y100 E.5",
  "G1 X110 Y100 E-.8",
  "; stop printing object, unique label id: 22",
  "M625",
  "",
].join("\n");

const bul = (metin: string, satir: string) => metin.split("\n").indexOf(satir);

describe("bloklardanFilamentiKaldir", () => {
  it("seçilen parçanın baskı hareketlerinden E silinir; geri çekme ve öteki parça aynen kalır", () => {
    const r = bloklardanFilamentiKaldir(Buffer.from(GCODE, "latin1"), new Set([11]));
    expect(r).not.toBeNull();
    const yeni = r!.veri.toString("latin1");
    expect(yeni.split("\n").length).toBe(GCODE.split("\n").length); // satır sayısı korunur
    expect(r!.kaldirilan).toBe(3);
    expect(r!.bulunan).toEqual([11]);
    expect(bul(yeni, "G1 X143.503 Y96.382")).toBeGreaterThan(0);
    expect(bul(yeni, "G1 X167.38 Y81.462 ; yorum")).toBeGreaterThan(0);
    expect(bul(yeni, "G2 X150.1 Y90.2 I1.5 J-.4")).toBeGreaterThan(0); // yay da
    // Geri çekme (silme hareketi dahil) ve yalnız-E (geri almayı) KORUNUR → filament dengesi aynı.
    expect(bul(yeni, "G1 X143.095 Y173.331 E-.76")).toBeGreaterThan(0);
    expect(bul(yeni, "G1 E-.04 F1800")).toBeGreaterThan(0);
    expect(yeni.split("\n").filter((l) => l === "G1 E.8 F1800")).toHaveLength(2);
    // Öteki parça ve blok dışı satırlar aynen.
    expect(bul(yeni, "G1 X110 Y100 E.5")).toBeGreaterThan(0);
    const eskiSatirlar = GCODE.split("\n");
    const yeniSatirlar = yeni.split("\n");
    const blokBas = bul(GCODE, "; start printing object, unique label id: 11");
    const blokSon = bul(GCODE, "; stop printing object, unique label id: 11");
    eskiSatirlar.forEach((s, i) => {
      if (i <= blokBas || i >= blokSon) expect(yeniSatirlar[i]).toBe(s);
    });
  });

  it("mutlak E (M82) ya da M83'süz dosyaya dokunulmaz", () => {
    expect(bloklardanFilamentiKaldir(Buffer.from(GCODE.replace("M83 ;", "M82 ;"), "latin1"), new Set([11]))).toBeNull();
    expect(bloklardanFilamentiKaldir(Buffer.from(GCODE.replace("M83 ;", "G21 ;"), "latin1"), new Set([11]))).toBeNull();
  });

  it("dosyada bloğu olmayan kimlik → null", () => {
    expect(bloklardanFilamentiKaldir(Buffer.from(GCODE, "latin1"), new Set([99]))).toBeNull();
    expect(bloklardanFilamentiKaldir(Buffer.from(GCODE, "latin1"), new Set())).toBeNull();
  });

  it("blok içindeki renk değişimine (M620…M621) dokunulmaz", () => {
    const g = GCODE.replace(
      "G1 X110 Y100 E.5",
      ["G1 X110 Y100 E.5", "M620 S1A", "G1 X-48.2 Y10 E5.2", "M621 S1A", "G1 X120 Y100 E.4"].join("\n"),
    );
    const yeni = bloklardanFilamentiKaldir(Buffer.from(g, "latin1"), new Set([22]))!.veri.toString("latin1");
    expect(bul(yeni, "G1 X110 Y100")).toBeGreaterThan(0);
    expect(bul(yeni, "G1 X-48.2 Y10 E5.2")).toBeGreaterThan(0); // temizleme hareketi aynen
    expect(bul(yeni, "G1 X120 Y100")).toBeGreaterThan(0);
  });

  it("CRLF satır sonları korunur", () => {
    const g = GCODE.replace(/\n/g, "\r\n");
    const yeni = bloklardanFilamentiKaldir(Buffer.from(g, "latin1"), new Set([11]))!.veri.toString("latin1");
    expect(yeni).toContain("G1 X143.503 Y96.382\r\n");
    expect(yeni.split("\r\n").length).toBe(g.split("\r\n").length);
  });
});

// ── zip ────────────────────────────────────────────────────────────────────────────────────────

/**
 * Bambu Studio gibi yazan zip: girişler "veri tanımlayıcı" bayrağıyla (bit 3) — yerel başlıkta
 * CRC/boyut SIFIR, değerler verinin ardından ve merkez dizinde.
 */
function bambuGibiZip(girisler: [string, string | Buffer, boolean][]): Buffer {
  const parcalar: Buffer[] = [];
  const dizin: Buffer[] = [];
  let ofset = 0;
  for (const [ad, icerik, sikistir] of girisler) {
    const acik = Buffer.isBuffer(icerik) ? icerik : Buffer.from(icerik, "latin1");
    const veri = sikistir ? zlib.deflateRawSync(acik) : acik;
    const crc = zlib.crc32(acik) >>> 0;
    const adB = Buffer.from(ad);
    const bayrak = 0x0808;
    const yerel = Buffer.alloc(30);
    yerel.writeUInt32LE(0x04034b50, 0);
    yerel.writeUInt16LE(20, 4);
    yerel.writeUInt16LE(bayrak, 6);
    yerel.writeUInt16LE(sikistir ? 8 : 0, 8);
    yerel.writeUInt16LE(adB.length, 26);
    const tanim = Buffer.alloc(16);
    tanim.writeUInt32LE(0x08074b50, 0);
    tanim.writeUInt32LE(crc, 4);
    tanim.writeUInt32LE(veri.length, 8);
    tanim.writeUInt32LE(acik.length, 12);
    const merkez = Buffer.alloc(46);
    merkez.writeUInt32LE(0x02014b50, 0);
    merkez.writeUInt16LE(20, 4);
    merkez.writeUInt16LE(20, 6);
    merkez.writeUInt16LE(bayrak, 8);
    merkez.writeUInt16LE(sikistir ? 8 : 0, 10);
    merkez.writeUInt32LE(crc, 16);
    merkez.writeUInt32LE(veri.length, 20);
    merkez.writeUInt32LE(acik.length, 24);
    merkez.writeUInt16LE(adB.length, 28);
    merkez.writeUInt32LE(ofset, 42);
    parcalar.push(yerel, adB, veri, tanim);
    dizin.push(merkez, adB);
    ofset += 30 + adB.length + veri.length + tanim.length;
  }
  const dizinUz = dizin.reduce((t, b) => t + b.length, 0);
  const son = Buffer.alloc(22);
  son.writeUInt32LE(0x06054b50, 0);
  son.writeUInt16LE(girisler.length, 8);
  son.writeUInt16LE(girisler.length, 10);
  son.writeUInt32LE(dizinUz, 12);
  son.writeUInt32LE(ofset, 16);
  return Buffer.concat([...parcalar, ...dizin, son]);
}

const md5 = (b: Uint8Array) => crypto.createHash("md5").update(b).digest("hex");
const PNG = crypto.randomBytes(3000);

function ornekDosya(gcode = GCODE): Buffer {
  return bambuGibiZip([
    ["[Content_Types].xml", "<Types/>", true],
    ["Metadata/plate_2.png", PNG, false],
    ["Metadata/plate_2.gcode.md5", md5(Buffer.from(gcode, "latin1")).toUpperCase(), true],
    ["Metadata/plate_2.gcode", gcode, true],
    ["Metadata/slice_info.config", '<object identify_id="11"/><object identify_id="22"/>', true],
  ]);
}

describe("secilmeyenParcalariBosalt", () => {
  it("yalnız gcode ve md5 yenilenir; öteki girişler, sıraları ve satır sayısı aynı kalır", async () => {
    const dosya = ornekDosya();
    const r = await secilmeyenParcalariBosalt(dosya, "Metadata/plate_2.gcode", [11]);
    expect(r).not.toBeNull();
    const eski = unzipSync(new Uint8Array(dosya));
    const yeni = unzipSync(new Uint8Array(r!.veri)); // fflate CRC'leri de doğrular
    expect(Object.keys(yeni)).toEqual(Object.keys(eski));
    for (const ad of ["[Content_Types].xml", "Metadata/plate_2.png", "Metadata/slice_info.config"]) {
      expect(Buffer.compare(Buffer.from(yeni[ad]), Buffer.from(eski[ad]))).toBe(0);
    }
    const gcode = Buffer.from(yeni["Metadata/plate_2.gcode"]);
    expect(gcode.toString("latin1").split("\n").length).toBe(GCODE.split("\n").length);
    expect(gcode.toString("latin1")).toContain("G1 X143.503 Y96.382\n");
    // md5: yeni gcode'un md5'i, özgün dosyadaki gibi BÜYÜK harf.
    expect(Buffer.from(yeni["Metadata/plate_2.gcode.md5"]).toString("latin1")).toBe(md5(gcode).toUpperCase());
    expect(r!.kaldirilan).toBe(3);
    expect(r!.bulunan).toEqual([11]);
  });

  it("çıktı veri tanımlayıcısız: yerel başlıklarda CRC ve boyut dolu", async () => {
    const r = (await secilmeyenParcalariBosalt(ornekDosya(), "Metadata/plate_2.gcode", [22]))!;
    let p = 0;
    let adet = 0;
    while (r.veri.readUInt32LE(p) === 0x04034b50) {
      expect(r.veri.readUInt16LE(p + 6) & 0x0008).toBe(0);
      const sikisik = r.veri.readUInt32LE(p + 18);
      expect(r.veri.readUInt32LE(p + 22)).toBeGreaterThan(0);
      p += 30 + r.veri.readUInt16LE(p + 26) + r.veri.readUInt16LE(p + 28) + sikisik;
      adet++;
    }
    expect(adet).toBe(5);
    expect(r.veri.readUInt32LE(p)).toBe(0x02014b50); // ardından merkez dizin
  });

  it("aynı girdi aynı çıktıyı verir (yükleme adı aynı kalır)", async () => {
    const a = await secilmeyenParcalariBosalt(ornekDosya(), "Metadata/plate_2.gcode", [11]);
    const b = await secilmeyenParcalariBosalt(ornekDosya(), "Metadata/plate_2.gcode", [11]);
    expect(md5(a!.veri)).toBe(md5(b!.veri));
  });

  it("yapılacak bir şey yoksa ya da dosya tanınmıyorsa null (özgün dosya gider)", async () => {
    expect(await secilmeyenParcalariBosalt(ornekDosya(), "Metadata/plate_2.gcode", [])).toBeNull();
    expect(await secilmeyenParcalariBosalt(ornekDosya(), "Metadata/plate_2.gcode", [99])).toBeNull();
    expect(await secilmeyenParcalariBosalt(ornekDosya(), "Metadata/plate_1.gcode", [11])).toBeNull();
    expect(await secilmeyenParcalariBosalt(ornekDosya(GCODE.replace("M83 ;", "M82 ;")), "Metadata/plate_2.gcode", [11])).toBeNull();
    expect(await secilmeyenParcalariBosalt(Buffer.from("zip değil"), "Metadata/plate_2.gcode", [11])).toBeNull();
  });
});
