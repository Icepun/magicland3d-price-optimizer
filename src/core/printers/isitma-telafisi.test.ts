/**
 * ÖN ISITMA TELAFİSİ — iptal edilen parça kafa değişiminde beklemeye yol açmasın.
 *
 * Test dosyası Orca'nın U1 çıktısının iskeleti (4 Ara 2026, U1 Üst'te basılan gerçek dosyadan):
 * boştaki kafa soğutulur, sıradaki kafa değişiminden "30 sn" önce bir parçanın İÇİNE ön ısıtma
 * yazılır, değişimde `M109` ısınmayı bekler. Hızlar yuvarlak seçildi: F6000 = 100 mm/sn → 1000 mm = 10 sn.
 */
import { describe, expect, it } from "vitest";
import { IsitmaPlanlayici, isitmaAtislari, isitmaPlaniCikar, onIsitmaKullaniyorMu } from "./isitma-telafisi";

/** Bir katman: A (30 sn), B (10 sn, T1'in ön ısıtması B'nin 5. saniyesinde), C (10 sn), sonra T0→T1. */
function katman(): string {
  return [
    "M83",
    "G90",
    "G1 X0 Y0 F6000",
    "T0",
    "M104 S70 T1 ; set nozzle temperature ;cooldown",
    "EXCLUDE_OBJECT_START NAME=A",
    "G1 X1000 E1",
    "G1 X0 E1",
    "G1 X1000 E1",
    "EXCLUDE_OBJECT_END NAME=A",
    "EXCLUDE_OBJECT_START NAME=B",
    "G1 X500 E1",
    "M104 S220 T1 ; preheat T1 time: 30s",
    "G1 X0 E1",
    "EXCLUDE_OBJECT_END NAME=B",
    "EXCLUDE_OBJECT_START NAME=C",
    "G1 X1000 E1",
    "EXCLUDE_OBJECT_END NAME=C",
    "M104 S70 T0 ; set nozzle temperature ;cooldown",
    "M109 S220 T1",
    "M400",
    "T1",
    "",
  ].join("\n");
}

describe("ısıtma planı", () => {
  it("kafa değişimini, dilimleyicinin ön ısıtmasını ve soğutmayı bulur", () => {
    const g = katman();
    const plan = isitmaPlaniCikar(g);
    expect(plan.parcalar).toEqual(["A", "B", "C"]);
    expect(plan.degisimler).toHaveLength(1);
    const d = plan.degisimler[0];
    expect(d.kafa).toBe(1);
    expect(d.sicaklik).toBe(220);
    expect(d.onIsitmaSn).toBe(30);
    // Konumlar Klipper'ın file_position ölçüsünde: satırın İLK baytı.
    expect(g.slice(d.pos, d.pos + 12)).toBe("M109 S220 T1");
    expect(g.slice(d.onIsitmaPos, d.onIsitmaPos + 12)).toBe("M104 S220 T1");
    expect(g.slice(d.altSinirPos, d.altSinirPos + 11)).toBe("M104 S70 T1");
    // Ön ısıtmadan M109'a: B'nin kalan 5 sn'si + C'nin 10 sn'si.
    expect(plan.sn[d.kM109] - plan.sn[d.kOnIsitma]).toBeCloseTo(15, 5);
  });

  it("parça parça beslenince (indirme akışı) sonuç TAMAMI verilmiş gibi aynı", () => {
    const g = Buffer.from(katman() + katman(), "latin1");
    const tek = isitmaPlaniCikar(g);
    for (const boy of [1, 7, 64, 333]) {
      const p = new IsitmaPlanlayici();
      for (let i = 0; i < g.length; i += boy) p.besle(g.subarray(i, i + boy));
      const parcali = p.bitir();
      expect(parcali.degisimler).toEqual(tek.degisimler);
      expect(Array.from(parcali.pos)).toEqual(Array.from(tek.pos));
    }
  });

  it("tırnaklı / boşluklu parça adı Klipper gibi BÜYÜK harfle eşlenir", () => {
    const g = katman().replace(/NAME=B/g, 'NAME="Kup Sol #2"');
    const plan = isitmaPlaniCikar(g);
    expect(plan.parcalar).toContain("KUP SOL #2");
    expect(isitmaAtislari(plan, ["KUP SOL #2"])).toHaveLength(1);
  });
});

describe("ısıtmayı öne çekme", () => {
  it("iptal YOKSA hiçbir şey gönderilmez", () => {
    expect(isitmaAtislari(isitmaPlaniCikar(katman()), [])).toEqual([]);
  });

  it("ön ısıtmadan ÖNCE kalan parça iptal edildiyse (süre kaybolmuyor) hiçbir şey gönderilmez", () => {
    expect(isitmaAtislari(isitmaPlaniCikar(katman()), ["A"])).toEqual([]);
  });

  it("ön ısıtmanın ARDINDAKİ parça iptal edilince ısıtma öne çekilir — kaybolan süre kadar", () => {
    const g = katman();
    const plan = isitmaPlaniCikar(g);
    const [a] = isitmaAtislari(plan, ["C"]);
    expect(a).toBeDefined();
    expect(a.kafa).toBe(1);
    expect(a.sicaklik).toBe(220);
    expect(a.kayipSn).toBeCloseTo(10, 1);
    // 15 sn'lik pencere korunmalı: C düşünce M109'dan geriye 15×pay sn baskı → A'nın içine düşer.
    const aBas = g.indexOf("EXCLUDE_OBJECT_START NAME=A");
    const bBas = g.indexOf("EXCLUDE_OBJECT_START NAME=B");
    expect(a.atisPos).toBeGreaterThan(aBas);
    expect(a.atisPos).toBeLessThan(bBas);
    expect(a.m109Pos).toBe(g.indexOf("M109 S220 T1"));
  });

  it("ön ısıtmanın İÇİNDE durduğu parça iptal edilince de öne çekilir (U1'de görülen durum)", () => {
    const plan = isitmaPlaniCikar(katman());
    const [a] = isitmaAtislari(plan, ["B"]);
    expect(a).toBeDefined();
    expect(a.kayipSn).toBeCloseTo(5, 1);
  });

  it("iptal adları harf duyarsız eşlenir (Klipper büyük harfle raporlar)", () => {
    const plan = isitmaPlaniCikar(katman());
    expect(isitmaAtislari(plan, ["c"])).toHaveLength(1);
  });

  it("ısıtma, o kafanın SOĞUTMA komutundan önceye asla çekilmez (soğutma onu geri alırdı)", () => {
    // Soğutmayı A'nın sonuna taşı: telafi A'nın başına kadar gidemez.
    const g = katman()
      .replace("M104 S70 T1 ; set nozzle temperature ;cooldown\n", "")
      .replace("EXCLUDE_OBJECT_END NAME=A", "M104 S70 T1 ; cooldown\nEXCLUDE_OBJECT_END NAME=A");
    const plan = isitmaPlaniCikar(g);
    const [a] = isitmaAtislari(plan, ["B", "C"]);
    const sogutma = g.indexOf("M104 S70 T1");
    expect(a.atisPos).toBe(sogutma + 1);
  });

  it("dilimleyicinin ön ısıtması yoksa o kafa değişimine dokunulmaz", () => {
    const g = katman().replace("M104 S220 T1 ; preheat T1 time: 30s\n", "");
    const plan = isitmaPlaniCikar(g);
    expect(plan.degisimler).toHaveLength(0);
    expect(isitmaAtislari(plan, ["C"])).toEqual([]);
  });

  it("hiç sıcaklık DEĞİŞTİRMEZ — dosyadaki değer neyse o", () => {
    const g = katman().replace(/S220/g, "S245");
    const [a] = isitmaAtislari(isitmaPlaniCikar(g), ["C"]);
    expect(a.sicaklik).toBe(245);
  });
});

describe("süre tahmini", () => {
  it("göreli konum (G91) ve yay (G2/G3) süreye katılır, bekleme (G4) eklenir", () => {
    const g = [
      "G90", "G1 X0 Y0 F6000",
      "EXCLUDE_OBJECT_START NAME=A",
      "G91", "G1 X100", "G90", // 1 sn
      "G3 X0 Y0 I50 J0", // tam çember r=50 → 314,16 mm → 3,14 sn
      "G4 P500", // 0,5 sn
      "EXCLUDE_OBJECT_END NAME=A",
      "",
    ].join("\n");
    const plan = isitmaPlaniCikar(g);
    expect(plan.sn[plan.n - 1]).toBeCloseTo(1 + Math.PI + 0.5, 3);
  });
});

describe("dosya kuyruğu kontrolü", () => {
  it("ön ısıtma + boşta soğutma açıksa dosya okunmaya değer", () => {
    expect(onIsitmaKullaniyorMu("; ooze_prevention = 1\n; preheat_time = 30\n")).toBe(true);
  });
  it("ayar açık ama TEK kafa kullanılıyorsa dosya indirilmez (U1 profilinde ayar hep açık)", () => {
    // U1 Alt'taki gerçek tek renkli dosyanın kuyruğu (4 Ara 2026).
    expect(onIsitmaKullaniyorMu(
      "; filament used [mm] = 0.00, 24677.34, 0.00, 0.00\n; ooze_prevention = 1\n; preheat_time = 30\n",
    )).toBe(false);
    expect(onIsitmaKullaniyorMu("; total filament change = 0\n; ooze_prevention = 1\n; preheat_time = 30\n")).toBe(false);
    // U1 Üst'teki iki renkli dosya.
    expect(onIsitmaKullaniyorMu(
      "; filament used [mm] = 42962.87, 30970.96, 0.00, 0.00\n; total filament change = 137\n; ooze_prevention = 1\n; preheat_time = 30\n",
    )).toBe(true);
  });
  it("kapalıysa (tek kafa ya da soğutma yok) dosya hiç indirilmez", () => {
    expect(onIsitmaKullaniyorMu("; ooze_prevention = 0\n; preheat_time = 30\n")).toBe(false);
    expect(onIsitmaKullaniyorMu("; ooze_prevention = 1\n; preheat_time = 0\n")).toBe(false);
    expect(onIsitmaKullaniyorMu("")).toBe(false);
  });
});
