import { setImmediate as yieldLoop } from "node:timers/promises";
import { excludeTanimlariniOku, type ExcludeTanim } from "./exclude-object";
import { parseGcodeEstimatedTimeSec } from "./gcode-header";
import { U1Clock, U1Progress } from "./u1-timing";
import { isitmayiOneCek, onIsitmaPenceresi } from "./u1-dosya-yaz";

export class GcodeError extends Error {}
export const MAX_GCODE = 256 * 1024 * 1024;

type Stats = { changes: number; tools: number[]; layers: number; blocks: number };
export type GcodePreview = {
  token: string; expiresAt: number; parts: ExcludeTanim[];
  before: Stats; after: Stats; coolingLayers: number; coolingMs: number;
  originalSec: number | null; estimatedSec: number | null;
};

export function isU1(p: { brand: string | null; model: string | null; type: string | null }) {
  return p.type === "moonraker" && p.brand?.trim().toLowerCase() === "snapmaker" &&
    /^(?:snapmaker\s+)?u1$/i.test(p.model?.trim() ?? "");
}

function check(condition: unknown, reason = "G-code yapısı doğrulanamadı."): asserts condition {
  if (!condition) throw new GcodeError(reason);
}
// Modelin tamamı işlenirken iptali ve yazıcı durum isteklerini düzenli olarak dinle.
const YIELD_BYTES = 256 * 1024;
const startMark = "\nEXCLUDE_OBJECT_START NAME=";
const endMark = "\nEXCLUDE_OBJECT_END NAME=";
const layerMark = "\n;LAYER_CHANGE";
const number = String.raw`-?(?:\d+\.?\d*|\.\d+)`;
const modeError = "G-code içindeki katman, hareket veya ekstrüzyon komutları güvenli biçimde ayrılamadı.";
const finishError = "Dosyanın bitiş komutları doğrulanamadı.";
const bridgeError = "Parçalar arasında güvenli geçiş veya filament geri çekme miktarı doğrulanamadı.";
const towerError = "Kule ve kafa değişimi diğer baskı hareketlerinden ayrılamadı.";
type Block = {
  gap: number; start: number; body: number; end: number; next: number; name: string;
  layer: number; z: number; tool: number; tower: boolean; changes: number;
};

function text(source: Buffer, start: number, end: number) {
  return source.toString("utf8", start, end).replace(/\r/g, "");
}
function field(config: string, key: string) {
  return new RegExp("^; " + key + " = (.*)$", "m").exec(config)?.[1]?.trim() ?? "";
}
function values(config: string, key: string) {
  return field(config, key).split(",").map((s) => s.trim() ? Number(s) : NaN);
}
function layerInfo(s: string, prev: number) {
  const z = /^;Z:([\d.]+)$/m.exec(s);
  return z ? Number(z[1]) : prev;
}

// 2.3.6 bazen son parçanın END satırından SONRA boş kuleye gider. Son model
// zaten geri çekilmiş durumda. Sadece bilinen, net E=0 olan kapanışı kaldır.
// Orijinal Z'ye bağlı bu yolu daha kısa bir seçimin sonuna eklemek güvenli değil.
function splitFinalTower(tail: string, z: number, retract: number) {
  const fan = tail.indexOf("\nM106 S0\n");
  check(fan > 0 && fan < 4096, finishError);
  const lines = tail.slice(0, fan).split("\n").map(l => l.trim().replace(/ +/g, " "))
    .filter(l => l && !/^;(?:-+|(?:HEIGHT|WIDTH):[\d.]+)$/.test(l));
  const take = (expected: RegExp | string) => {
    const line = lines.shift() ?? "";
    check(typeof expected === "string" ? line === expected : expected.test(line), finishError);
    return line;
  };
  const travel = new RegExp("^G1 X" + number + " Y" + number + " Z" + number + " F\\d+$");
  const high = parameter(take(travel), "Z");
  check(high > z && high <= 270 && parameter(take(travel), "Z") === high, finishError);
  check(parameter(take(/^G1 Z\d*\.?\d+ F\d+$/), "Z") === z, finishError);
  check(retract > 0 && parameter(take(prime), "E") === retract, finishError);
  take(";TYPE:Prime tower");
  take("; CP TOOLCHANGE START");
  take("M220 B");
  take("M220 S100");
  take("; CP TOOLCHANGE UNLOAD");
  take(/^G1 X\d*\.?\d+ Y\d*\.?\d+$/);
  const advance = take(/^SET_PRESSURE_ADVANCE ADVANCE=\d+(?:\.\d+)?$/);
  take(/^G1 Y\d*\.?\d+ F\d+$/);
  take("G4 S0");
  take("M220 R");
  take(/^G1 F\d+$/);
  take("G4 S0");
  take("G92 E0");
  take("; CP TOOLCHANGE END");
  check(parameter(take(prime), "E") === -retract && !lines.length, finishError);
  const finish = tail.slice(fan + 1);
  check(/^M106 S0\n(?:M106 P2 S0\n)?(?:;TYPE:Custom\n)?\n*PRINT_END\n(?:TIMELAPSE_STOP\n)?(?:M73 P100 R0\n)?; EXECUTABLE_BLOCK_END\n/.test(finish), finishError);
  return { tail: finish, advance };
}

async function indexFile(source: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  check(source.length <= MAX_GCODE, "G-code dosyası 256 MB sınırını aşıyor.");
  const first = source.indexOf(layerMark) + 1;
  const configStart = source.lastIndexOf("\n; CONFIG_BLOCK_START") + 1;
  check(first > 0 && first <= 4194304 && configStart > first && source.length - configStart <= 2097152, modeError);
  const header = text(source, 0, first);
  const config = text(source, configStart, source.length);
  const changeSec = values(config, "machine_tool_change_time")[0];
  const timing = changeSec >= 0 && changeSec <= 300 && /^M73 P0 R\d+/m.test(header)
    ? new U1Clock(changeSec) : null;
  const legacy = /^; generated by Snapmaker Orca 2\.3\.6(?: on |$)/m.test(header);
  check(legacy || /^; generated by Snapmaker Orca 2\.4\./m.test(header),
    "Bu dilimleyici sürümü için G-code optimizasyonu desteklenmiyor.");
  check(field(config, "printer_model") === "Snapmaker U1" &&
    field(config, "print_sequence") === "by layer" && field(config, "use_relative_e_distances") === "1" &&
    /^PRINT_START$/m.test(header) && /^; CONFIG_BLOCK_END$/m.test(config) &&
    header.lastIndexOf("\nG90") > header.lastIndexOf("\nG91") &&
    header.lastIndexOf("\nM83") > header.lastIndexOf("\nM82"), modeError);

  const defs = excludeTanimlariniOku(header);
  const names = new Set(defs.map((p) => p.name));
  check(names.size === (header.match(/^EXCLUDE_OBJECT_DEFINE /gm) ?? []).length &&
    names.size >= 2 && names.size <= 300, "Seçim, dosyanın özgün parça etiketleriyle eşleşmedi.");
  const initial = [...header.matchAll(/^T(\d+)\s*$/gm)].map((m) => Number(m[1]));
  check(initial.length && new Set(initial).size === 1, modeError);
  const blocks: Block[] = [];
  let gap = first, z = 0, layer = 0, tool = initial[0], tick = 0;
  for (;;) {
    const start = source.indexOf(startMark, gap - 1) + 1;
    if (!start) break;
    check(start - gap < 16 * 1024 * 1024 && blocks.length < 150000);
    const body = source.indexOf(10, start) + 1;
    const end = source.indexOf(endMark, body - 1) + 1;
    const next = source.indexOf(10, end) + 1;
    check(body > start && end > body && next > end && end - body <= 32 * 1024 * 1024);
    const name = text(source, start + startMark.length - 1, body).trim();
    check(names.has(name) && text(source, end + endMark.length - 1, next).trim() === name, "Nesne etiketleri eksik veya iç içe.");
    const between = text(source, gap, start);
    check(!/^EXCLUDE_OBJECT_/m.test(between));
    const current = /\bCURRENT_LAYER=(\d+)/.exec(between);
    if (current) {
      check(Number(current[1]) === layer + 1, modeError);
      layer++;
    }
    z = layerInfo(between, z);
    check(layer > 0 && z > 0 && z <= 270);
    const tools = [...between.matchAll(/^T(\d+)\b/gm)].map((m) => Number(m[1]));
    const tower = between.includes(";TYPE:Prime tower") && between.includes("; WIPE_TOWER_END");
    check(!tools.length || tower, towerError);
    let changes = 0;
    for (const n of tools) {
      check(n < 16 && n !== tool && between.includes("; Change Tool" + tool + " -> Tool" + n + " "), towerError);
      tool = n;
      changes++;
    }
    check(!/\n(?:M82|M83|G20|G28|G92 (?!E0\b))/m.test("\n" + between) &&
      (!between.includes("\nG91") || between.lastIndexOf("\nG90") > between.lastIndexOf("\nG91")), modeError);
    const obj = text(source, body, end);
    timing?.read(between);
    timing?.read(obj);
    check(!/^(?:EXCLUDE_OBJECT_|T\d|G9[01]\b|G92 (?!E0$)|M8[23]\b|G28\b|G20\b|PRINT_END|;TYPE:Custom|;TYPE:Prime tower[\s\S]*; stop printing object)/m.test(obj), modeError);
    blocks.push({ gap, start, body, end, next, name, layer, z, tool, tower, changes });
    z = layerInfo(obj, z);
    gap = next;
    if (gap - tick > YIELD_BYTES) {
      await yieldLoop();
      signal?.throwIfAborted();
      tick = gap;
    }
  }
  const rawTail = text(source, gap, configStart);
  const { tail, advance } = legacy && rawTail.includes(";TYPE:Prime tower")
    ? splitFinalTower(rawTail, z, values(config, "retraction_length")[0])
    : { tail: rawTail, advance: null };
  check(new Set(blocks.map((b) => b.name)).size === names.size &&
    /^PRINT_END$/m.test(tail) && /^; EXECUTABLE_BLOCK_END$/m.test(tail) &&
    !/^\s*(?:EXCLUDE_OBJECT_|G[0123]\b|T\d|M10[49])/m.test(tail), finishError);
  return { source, header, config, tail, advance, timing, initial: initial[0], blocks, defs, names };
}

// Bir sonraki gerekli renk değişimine kadar kulenin taşıyıcı katmanları da gereklidir.
// Son tek renkli bölümdeki gereksiz gidiş-dönüşler, kulenin geri kalanıyla birlikte kalkar.
function plan(blocks: Block[], initial: number, excluded: Set<string>) {
  const kept = blocks.filter((b) => !excluded.has(b.name));
  const last = kept[kept.length - 1];
  let previous = initial, lastTransition = -1, previousKept = -1;
  const layers = new Set<number>();
  const affected = new Set<number>();
  for (const [i, b] of blocks.entries()) {
    if (excluded.has(b.name)) { affected.add(b.layer); continue; }
    layers.add(b.layer);
    if (b.tool !== previous) {
      let j = previousKept + 1;
      while (j <= i && blocks[j].tool !== b.tool) j++;
      check(j <= i && blocks[j].changes > 0, towerError);
      lastTransition = j;
    }
    previousKept = i;
    previous = b.tool;
  }
  check(last && last.layer === layers.size, "Seçim arada tamamen boş bir katman bırakıyor.");
  const keepGap = (i: number) => i === 0 || i <= lastTransition || !blocks[i].tower;
  const lastUse = new Map<number, number>([[initial, -1]]);
  let tool = initial;
  let changes = 0;
  for (let i = 0; i <= previousKept; i++) {
    const b = blocks[i];
    if (keepGap(i) && b.changes) {
      check(b.changes === 1, towerError);
      tool = b.tool;
      changes++;
    }
    if (!excluded.has(b.name)) check(b.tool === tool, towerError);
    lastUse.set(tool, i);
  }
  const before: Stats = {
    layers: blocks[blocks.length - 1].layer, blocks: blocks.length,
    tools: [...new Set([initial, ...blocks.map((b) => b.tool)])].sort((a, b) => a - b),
    changes: blocks.reduce((n, b) => n + b.changes, 0),
  };
  const after: Stats = {
    layers: last.layer, blocks: kept.length, changes, tools: [...lastUse.keys()].sort((a, b) => a - b),
  };
  return { last, lastIndex: previousKept, lastTransition, affected, keepGap, before, after, lastUse };
}

function parameter(line: string, key: string) {
  const p = line.indexOf(" " + key);
  return p < 0 ? NaN : parseFloat(line.slice(p + 2));
}
function command(line: string) {
  const i = line.indexOf(";");
  return (i < 0 ? line : line.slice(0, i)).trim();
}
const prime = new RegExp("^G1 E(" + number + ") F[\\d.]+$");
const plainMotion = /^G1(?: +[XYZEF]-?[\d.]+)+$/;
const liftArc = /^G[23] Z[\d.]+ I-?[\d.]+ J-?[\d.]+ P1 +F[\d.]+$/;
const layerCommand = /^(?:G92 E0|TIMELAPSE_TAKE_FRAME|DEFECT_DETECTION_DETECT|SET_PRINT_STATS_INFO TOTAL_LAYER=\d+ CURRENT_LAYER=\d+|M140 S[\d.]+|SET_VELOCITY_LIMIT (?:ACCEL|SQUARE_CORNER_VELOCITY)=.*)$/;
const layerComment = /^;(?:LAYER_CHANGE|Z:|HEIGHT:|BEFORE_LAYER_CHANGE|AFTER_LAYER_CHANGE|_SET_FAN_SPEED_CHANGING_LAYER)/;

function entry(lines: string[], z: number, retract: number) {
  let x = NaN, y = NaN, lastZ = NaN, high = z, speed = NaN;
  for (let i = 0; i < Math.min(32, lines.length); i++) {
    const cmd = command(lines[i]);
    if (!cmd || layerCommand.test(cmd) || /^(?:M73 |M104 |M106 |M220 (?:B|S100)$|G17$)/.test(cmd)) continue;
    const unprime = prime.exec(cmd);
    if (unprime) {
      check(Math.abs(Number(unprime[1]) - retract) < 0.001 && [x,y,speed].every(Number.isFinite) &&
        x >= 0 && x <= 271 && y >= 0 && y <= 271 && speed > 0 && speed <= 36000 && Math.abs(lastZ - z) < 0.002, bridgeError);
      return { x, y, high, speed, index: i };
    }
    check((plainMotion.test(cmd) && !cmd.includes(" E")) || liftArc.test(cmd), bridgeError);
    if (cmd.includes(" X") || cmd.includes(" Y")) {
      x = parameter(cmd, "X"); y = parameter(cmd, "Y");
    }
    if (cmd.includes(" Z")) {
      lastZ = parameter(cmd, "Z");
      high = Math.max(high, lastZ);
    }
    if (cmd.includes(" F")) speed = parameter(cmd, "F");
  }
  throw new GcodeError(bridgeError);
}

// Kaldırılan girişin eski XY'sine bağlı yayları veya ara durakları kullanma.
// Başlangıç ve bitişte E aynı miktarda geri çekilmiş olmalı. İlk pozitif E'den
// itibaren kaynağın mutlak koordinatları ve göreli ekstrüzyonu aynen kalır.
function bridge(lines: string[], z: number, retract: number, waitMs: number) {
  const e = entry(lines, z, retract);
  const lift = Math.max(e.high, z + (waitMs ? 2 : 0.4));
  check(lift <= 270, bridgeError);
  const controls = lines.slice(0, e.index).filter((l) => !/^(?:G1 |G[23] )/.test(command(l)));
  return [...controls, "G1 Z" + lift.toFixed(3) + " F600",
    ...(waitMs ? ["G4 P" + waitMs + " ; layer cooling"] : []),
    "G1 X" + e.x + " Y" + e.y + " F" + e.speed, "G1 Z" + z + " F600", ...lines.slice(e.index)];
}

function checkEnd(lines: string[], retract: number) {
  let amount = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const cmd = command(lines[i]);
    if (!cmd.startsWith("G1 ") || !cmd.includes(" E")) continue;
    const e = parameter(cmd, "E");
    if (e > 0) break;
    amount -= e;
  }
  check(Math.abs(amount - retract) <= 0.002, bridgeError);
}

function dropTower(lines: string[]) {
  check(!lines.some((l) => l.startsWith(";TYPE:") && l !== ";TYPE:Prime tower"), towerError);
  return lines.filter((line) => {
    const cmd = command(line);
    if (layerCommand.test(cmd) || layerComment.test(line)) return true;
    if (cmd) check(/^(?:G[123] |G4 S0$|G17$|G9[01]$|T\d+$|M(?:73|104|106|109|220) |M400$|SM_PRINT_PREEXTRUDE_FILAMENT INDEX=\d+$)/.test(cmd), towerError);
    return false;
  });
}

// Silinen nesnenin içindeki katman geçişi, fan, ısı ve hız sınırları ortak
// durumdur. Bilinmeyen bir makroyu veya modu sessizce atlama.
function dropObject(lines: string[], sameTool: boolean) {
  return lines.filter((line) => {
    const cmd = command(line);
    if (layerCommand.test(cmd) || layerComment.test(line)) return true;
    if (/^M(?:104|106|220) /.test(cmd)) return sameTool;
    if (!cmd) return false;
    check(plainMotion.test(cmd) || liftArc.test(cmd) || /^(?:G17|G4 S0|M73 .*)$/.test(cmd), modeError);
    return false;
  });
}

function layerTime(lines: string[], e: ReturnType<typeof entry>, stop: number) {
  let { x, y } = e;
  let f = NaN, seconds = 0;
  for (let i = e.index; i < stop; i++) {
    const cmd = command(lines[i]);
    if (!cmd.startsWith("G1 ")) continue;
    if (cmd.includes(" F")) f = parameter(cmd, "F");
    const nx = cmd.includes(" X") ? parameter(cmd, "X") : x;
    const ny = cmd.includes(" Y") ? parameter(cmd, "Y") : y;
    if (parameter(cmd, "E") > 0) {
      check(Number.isFinite(f) && f > 0 && Number.isFinite(nx + ny), modeError);
      seconds += Math.hypot(nx - x, ny - y) * 60 / f;
    }
    x = nx; y = ny;
  }
  return seconds;
}

function countExtrusion(lines: string[], tool: number, usage: number[]) {
  for (const line of lines) {
    if (/^T\d+\b/.test(line)) tool = parseInt(line.slice(1));
    if (!line.startsWith("G1 ") || !line.includes(" E")) continue;
    const distance = parameter(command(line), "E");
    if (Number.isFinite(distance)) usage[tool] = (usage[tool] ?? 0) + distance;
  }
  return tool;
}

function metadata(config: string, stats: Stats, usage: number[]) {
  const diameters = values(config, "filament_diameter");
  const densities = values(config, "filament_density");
  const mm = diameters.map((_, i) => Math.max(0, usage[i] ?? 0));
  const volumes = mm.map((n, i) => Math.PI * (diameters[i] / 2) ** 2 * n / 1000);
  const grams = volumes.map((n, i) => n * densities[i]);
  check(grams.every(Number.isFinite) && stats.tools.every((t) => t < mm.length));
  const list = (a: number[]) => a.map((n) => n.toFixed(2)).join(", ");
  // Tam tabla süresi, maliyeti ve yüzdesi kısmi işin tahmini olarak gösterilmez.
  return [
    "; filament used [mm] = " + list(mm), "; filament used [cm3] = " + list(volumes),
    "; filament used [g] = " + list(grams),
    "; total filament used [g] = " + grams.reduce((a, b) => a + b, 0).toFixed(2),
    "; total filament change = " + stats.changes, "; total layers count = " + stats.layers,
    "", config,
  ].join("\n");
}

/**
 * Yalnızca başlatılmamış bir kopyayı dönüştürür. Aktif sanal SD dosyasının
 * konumuna, firmware'e veya asıl ürün kaydına yazmaz. Son gerekli renk
 * geçişi dahil o ana kadarki kule bütün kalır.
 */
export async function optimizeU1Gcode(source: Buffer, skip: string[], signal?: AbortSignal) {
  return (await indexU1Gcode(source, signal)).select(skip, signal);
}

// Aynı doğrulanmış tamponun konumlarını ve özgün zaman hesabını bir kez çıkar.
// Seçim, soğutma, geçişler ve M73 kaydı her çağrıda sıfırdan hesaplanır.
export async function indexU1Gcode(source: Buffer, signal?: AbortSignal) {
  const index = await indexFile(source, signal);
  let pencere: number | null | undefined;
  return {
    blockCount: index.blocks.length,
    select: async (skip: string[], request?: AbortSignal) => {
      const secim = await writeSelection(index, skip, request);
      // Çıkarılan parçayla birlikte ön ısıtmanın süresi de gidiyor; ısıtmayı öne al.
      if (pencere === undefined) pencere = await onIsitmaPenceresi(source, request);
      const { bytes } = await isitmayiOneCek(secim.bytes, pencere, request);
      check(bytes.length <= MAX_GCODE, "Hazırlanan dosya 256 MB sınırını aştı.");
      return { ...secim, bytes };
    },
  };
}

async function writeSelection(index: Awaited<ReturnType<typeof indexFile>>, skip: string[], signal?: AbortSignal) {
  signal?.throwIfAborted();
  const { source, header, blocks, defs, names, config, tail, initial } = index;
  const excluded = new Set(skip);
  check(skip.length > 0 && excluded.size === skip.length && excluded.size < names.size &&
    skip.every((n) => names.has(n)), "Seçim, dosyanın özgün parça etiketleriyle eşleşmedi.");
  const parts = defs.filter((p) => !excluded.has(p.name));
  const timing = index.timing ? new U1Progress(index.timing) : null;
  const { last, lastIndex, lastTransition, affected, keepGap, before, after, lastUse } = plan(blocks, initial, excluded);
  const retractions = values(config, "retraction_length");
  const cooling = values(config, "slow_down_layer_time");
  const coolOn = values(config, "slow_down_for_layer_cooling");
  // Kanal sayısı fiziksel kafa sayısını aşabilir. Dört kafanın geri çekme
  // ayarı aynı olmalı, ayrıca her gerçek giriş ve çıkış ayrı ayrı denetlenir.
  const retract = retractions[0];
  check(retract > 0 && retract <= 10 && retractions.every((n) => n === retract), bridgeError);
  const allowed = new Set(parts.map((p) => p.name));
  const chunks: Buffer[] = [];
  const usage: number[] = [];
  const total = (s: string) => s.replace(/TOTAL_LAYER=\d+/g, "TOTAL_LAYER=" + last.layer);
  const prefix = header.replace(/^; THUMBNAIL_BLOCK_START\n[\s\S]*?^; THUMBNAIL_BLOCK_END\n/gm, "")
    .replace(/^M73 P0 R\d+.*$/gm, "M73 P0")
    .replace(/^; total layer number: .*$/m, "; total layer number: " + last.layer)
    .replace(/^; max_z_height: .*$/m, "; max_z_height: " + last.z)
    .split("\n").filter((l) => {
      if (l.startsWith("M73 ") && l !== "M73 P0") return false;
      const preheat = /^M104 .*?\bT(\d+)\b.*; preheat /.exec(l);
      if (preheat && !lastUse.has(Number(preheat[1]))) return false;
      const name = /^EXCLUDE_OBJECT_DEFINE NAME=(\S+) /.exec(l);
      if (name) return allowed.has(name[1]);
      const setup = /^SM_PRINT_(?:EXTRUDER_PREHEAT|AUTO_FEED|FLOW_CALIBRATE) EXTRUDER=(\d+)\b/.exec(l);
      return !setup || lastUse.has(Number(setup[1]));
    });
  check(prefix.filter((l) => l.startsWith("EXCLUDE_OBJECT_DEFINE ")).length === allowed.size);
  chunks.push(Buffer.from(total(prefix.join("\n"))));
  let current = initial, layer = 1, seconds = 0, minSeconds = 0, coolingLayers = 0, coolingMs = 0;
  let join = false, wait = 0, tick = 0, emittedChanges = 0, speedStack = 0;
  const written = new Set<string>();

  for (let i = 0; i <= lastIndex; i++) {
    const b = blocks[i];
    if (b.layer !== layer) {
      // Sabit hız varsayımıyla çizim süresi alt sınırdır. İvme, boş hareket,
      // gerçek makine gecikmesi ve kamera ek süre getirebilir.
      if (affected.has(layer) && i > lastTransition && minSeconds > seconds) {
        wait = Math.ceil((minSeconds - seconds) * 1000);
        coolingLayers++;
        coolingMs += wait;
      }
      layer = b.layer; seconds = 0; minSeconds = 0;
    }
    const gap = text(source, b.gap, b.start).trimEnd().split("\n");
    const lines = text(source, b.body, b.end).trimEnd().split("\n");
    const stop = lines.findIndex((l) => l.startsWith("; stop printing object "));
    check(stop > 0 && lines.findLastIndex((l) => l.startsWith("; stop printing object ")) === stop, modeError);
    const e = entry(lines, b.z, retract);
    checkEnd(lines.slice(stop), retract);
    const nextTowerRemoved = i === lastIndex || !keepGap(i + 1);
    const controls = (line: string) => {
      if (line.startsWith("M73 ")) return false;
      const preheat = /^M104 .*?\bT(\d+)\b.*; preheat /.exec(line);
      if (preheat && (i > lastTransition || (lastUse.get(Number(preheat[1])) ?? -1) <= i)) return false;
      if (line.startsWith("; printing object ")) return false;
      if (line.startsWith("M220 B")) speedStack++;
      if (line.startsWith("M220 R")) speedStack--;
      check(speedStack === 0 || speedStack === 1, towerError);
      return true;
    };
    let between = gap;
    if (!keepGap(i)) {
      between = dropTower(gap);
      join = true;
    } else if (b.tower && i > 0) {
      // Bir önceki parça çıkarıldıysa kulenin ilk yolculuğu da eski noktadan başlatılamaz.
      if (join) {
        between = bridge(gap, b.z, retract, wait);
        wait = 0;
      }
      checkEnd(gap, retract);
      join = false;
    } else if (i > 0) {
      check(!gap.some((l) => /^(?:G[0123] |T\d|M109 |G91)/.test(command(l))), towerError);
    } else {
      checkEnd(gap, retract);
    }
    between = between.filter(controls);
    current = countExtrusion(between, current, usage);
    if (keepGap(i)) emittedChanges += b.changes;
    const output = [...between];
    // M220 B/S100 ve kule başlangıcı önceki nesnenin END satırından önce
    // gelebilir. Silinen geçişin hız kaydını açık bırakma, gerçek wipe'ı koru.
    const unload = lines.indexOf("; CP TOOLCHANGE UNLOAD", stop);
    const unloadEnd = lines.indexOf("; CP TOOLCHANGE END", stop);
    if (unload >= 0) {
      check(i === lastIndex && unloadEnd > unload &&
        lines.slice(unload, unloadEnd).every((l) => !command(l) ||
          /^(?:G1 +[XYF][^E]*|SET_PRESSURE_ADVANCE ADVANCE=0|G4 S0|M220 R|G92 E0)$/.test(command(l))), towerError);
    }
    const body = lines.filter((l, idx) => {
      if (idx <= stop) return true;
      if (unload >= 0 && idx >= unload && idx <= unloadEnd) return false;
      if (nextTowerRemoved && /^(?:M220 |; CP |; toolchange |; material |; WIPE_TOWER_START|;TYPE:Prime tower)/.test(l)) return false;
      if (i === lastIndex && (layerComment.test(l) || /^(?:TIMELAPSE_TAKE_FRAME|DEFECT_DETECTION_DETECT)$/.test(l))) return false;
      return true;
    });
    if (excluded.has(b.name)) {
      output.push(...dropObject(body, b.tool === current).filter(controls));
      join = true;
    } else {
      check(current === b.tool, towerError);
      const enabled = coolOn[current], minimum = cooling[current];
      check((enabled === 0 || enabled === 1) && minimum >= 0 && minimum <= 120, "Katman soğutma ayarı okunamadı.");
      if (enabled) minSeconds = Math.max(minSeconds, minimum);
      seconds += layerTime(lines, e, stop);
      const path = (join || wait ? bridge(body, b.z, retract, wait) : body).filter(controls);
      countExtrusion(path, current, usage);
      written.add(b.name);
      output.push("EXCLUDE_OBJECT_START NAME=" + b.name);
      for (const line of path) output.push(line);
      output.push("EXCLUDE_OBJECT_END NAME=" + b.name);
      join = false; wait = 0;
    }
    const segment = total(output.join("\n")) + "\n";
    timing?.record(chunks.length, segment);
    chunks.push(Buffer.from(segment));
    if (b.next - tick > YIELD_BYTES) {
      await yieldLoop();
      signal?.throwIfAborted();
      tick = b.next;
    }
  }
  check(!speedStack && !join && written.size === allowed.size && emittedChanges === after.changes, towerError);
  const finish = tail.slice(0, tail.indexOf("; EXECUTABLE_BLOCK_END") + "; EXECUTABLE_BLOCK_END".length)
    .replace(/^; layer \d+$/m, "; layer " + (last.layer - 1))
    .replace(/^; max_layer_z .*$/m, "; max_layer_z " + last.z);
  const originalSec = parseGcodeEstimatedTimeSec(tail);
  const estimatedSec = /^M73 P100 R0$/m.test(finish) ? timing?.apply(chunks, originalSec) ?? null : null;
  const estimate = estimatedSec
    ? "; estimated printing time (normal mode) = " + Math.floor(estimatedSec / 60) + "m " + estimatedSec % 60 + "s\n"
    : "";
  const restore = index.advance && current === blocks[blocks.length - 1].tool ? index.advance + "\n" : "";
  chunks.push(Buffer.from(restore + finish + "\n\n" + estimate + metadata(config, after, usage)));
  const size = chunks.reduce((n, b) => n + b.length, 0);
  check(size <= MAX_GCODE, "Hazırlanan dosya 256 MB sınırını aştı.");
  const bytes = await joinOutput(chunks, size, signal);
  return { bytes, parts, before, after, coolingLayers, coolingMs, originalSec, estimatedSec };
}

async function joinOutput(chunks: Buffer[], size: number, signal?: AbortSignal) {
  const step = 4 * 1024 * 1024;
  if (size <= step) return Buffer.concat(chunks, size);
  const bytes = Buffer.allocUnsafe(size);
  const empty = Buffer.alloc(0);
  let offset = 0, tick = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i];
    for (let j = 0; j < chunk.length; j += step) {
      const part = chunk.subarray(j, j + step);
      bytes.set(part, offset);
      offset += part.length;
      if (offset - tick >= step) {
        await yieldLoop();
        signal?.throwIfAborted();
        tick = offset;
      }
    }
    chunks[i] = empty;
  }
  check(offset === size);
  return bytes;
}
