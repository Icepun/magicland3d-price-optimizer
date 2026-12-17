import { setImmediate as yieldLoop } from "node:timers/promises";
import { GcodeError } from "./u1-gcode";
import { parseGcodeEstimatedTimeSec } from "./gcode-header";

export function bambuModel(printer: { type: string | null; model: string | null }) {
  return printer.type === "bambu" ? /^(?:Bambu Lab )?(A1|A2L)$/i.exec(printer.model?.trim() ?? "")?.[1].toUpperCase() : undefined;
}

export function verify(condition: unknown, why = "Bambu plaka yapısı doğrulanamadı."): asserts condition {
  if (!condition) throw new GcodeError(why);
}
const unsafe = "Parçalar arasındaki hareket veya geri çekme miktarı doğrulanamadı.";
const unsupported = "Bu plaka için güvenli AMS ve parça geçişleri hesaplanamadı.";
const number = "-?(?:\\d+\\.?\\d*|\\.\\d+)";
const prime = new RegExp("^G1 E(" + number + ") F([\\d.]+)$");
const motion = /^G[123](?: +[XYZEFIJP]-?[\d.]+)+$/;
const layerMark = /^; CHANGE_LAYER\n; Z_HEIGHT: ([\d.]+)\n; LAYER_HEIGHT: [\d.]+\n/m;
const clean = (s: string) => s.replace(/^M73 P\d+ R\d+.*\n/gm, "");
const cmd = (line: string) => line.split(";", 1)[0].trim();
const arg = (s: string, key: string) => {
  const i = s.indexOf(" " + key);
  return i === -1 ? undefined : parseFloat(s.slice(i + 2));
};
function endRetraction(s: string) {
  let amount = 0;
  const lines = s.slice(-4096).trimEnd().split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const c = cmd(lines[i]);
    if (!/^G[123] /.test(c)) continue;
    const e = arg(c, "E");
    if (e == null) continue;
    if (e > 0) break;
    amount -= e;
  }
  verify(amount > 0 && amount <= 3, unsafe);
  return Math.round(amount * 1000) / 1000;
}

function analyze(s: string, z: number, width: number, depth: number, limit: number) {
  const lines = s.split("\n");
  let x = NaN, y = NaN, height = NaN, f = 0, index = -1, amount = 0;
  let entry = "", seconds = 0, mm = 0;
  for (const [i, line] of lines.entries()) {
    const c = cmd(line);
    if (!c || /^(M624 [\w+/]+=*|M625|M204 S[\d.]+|M106 (?:P\d+ )?S[\d.]+|G17|M1003 S0)$/.test(c)) continue;
    verify(motion.test(c), unsupported);
    const e = arg(c, "E") ?? 0;
    if (index === -1 && e !== 0) {
      const p = prime.exec(c);
      verify(p && i < 40 && e > 0 && e <= 3 && x >= 0 && y >= 0 && x <= width && y <= depth && Math.abs(height - z) < 0.002, unsafe);
      amount = e;
      index = i;
      entry = lines.slice(0, i).filter((l) => !/^G[123] /.test(cmd(l))).join("\n") + "\n";
    }
    f = arg(c, "F") ?? f;
    const nx = arg(c, "X") ?? x, ny = arg(c, "Y") ?? y;
    height = arg(c, "Z") ?? height;
    if (index >= 0 && i > index && e > 0 && (nx !== x || ny !== y)) {
      verify(f > 0 && Number.isFinite(nx + ny) && Math.abs(height - z) < 0.002, unsafe);
      // Kiriş uzunluğu yayların alt sınırı. Soğutma beklemesini olduğundan kısa hesaplama.
      seconds += Math.hypot(nx - x, ny - y) * 60 / f;
      mm += e;
    }
    x = nx; y = ny;
  }
  verify(index > 0 && mm > 0 && Number.isFinite(seconds), unsafe);
  const head = lines.slice(0, index);
  const travel = head.filter((l) => /^G1 .*X/.test(l)).at(-1);
  verify(travel && arg(travel, "X") != null && arg(travel, "Y") != null, unsafe);
  const speed = head.map((l) => arg(cmd(l), "F")).filter((n) => n != null).at(-1) ?? 18000;
  verify(speed > 0 && speed <= 42000, unsafe);
  const rest = lines.slice(index + 1).join("\n");
  return { seconds, mm, amount, exit: endRetraction(s), bridge(retract: number, lift: number, wait: number) {
    // Önceki parçaya bağlı G2/G3 ve ara XY duraklarını yeniden kullanma.
    verify(lift <= limit && lift >= z && retract > 0 && retract <= 3, unsafe);
    return entry + "G1 Z" + lift.toFixed(3) + " F600\n" + (wait ? "M400 P" + wait + " ; layer cooling\n" : "") +
      "G1 X" + arg(travel, "X") + " Y" + arg(travel, "Y") + " F" + speed + "\nG1 Z" + z + " F600\n" +
      lines[index].replace(/^G1 E\S+/, "G1 E" + retract) + "\n" + rest;
  } };
}

// M624 ve M639 bit sırası başlıktaki model label id sırasıdır. Plaka JSON id'leri farklıdır.
function mask(ids: string[], subset: string[]) {
  const bits = Buffer.alloc(8);
  for (const id of subset) {
    const i = ids.indexOf(id);
    verify(i >= 0 && i < 64);
    bits[i >> 3] |= 1 << (i % 8);
  }
  return bits.toString("base64");
}

function remap(s: string, ids: string[], kept: string[]) {
  return s.replace(/^(M624|M639) ([\w+/]+=*)$/gm, (_, code, raw) => {
    const bytes = Buffer.from(raw, "base64");
    const original = ids.filter((_, i) => bytes[i >> 3] & (1 << (i % 8)));
    verify(mask(ids, original) === raw);
    const active = original.filter((id) => kept.includes(id));
    verify(code === "M639" || active.length, unsupported);
    return code + " " + mask(kept, active);
  }).replace(/^(; (?:remaining object ids|object ids of (?:this )?layer.*?(?:start|end)): )([\d,]*)$/gm,
    (_, p, names: string) => p + names.split(",").filter((id) => kept.includes(id)).join(","))
    .replace(/^; OBJECT_ID: (\d+)\n/gm, (l, id) => kept.includes(id) ? l : "");
}

type Block = {
  id: string; layer: number; z: number; gap: string; body: string; tool: number;
  change: string; extra: number; keepChange: boolean; skip: boolean; cost: number;
};
const missingLayer = "Seçili parçaların katman yükseklikleri doğrulanamadı. Normal parça atlamayı kullan.";

// Boş kalan seviyenin yalnızca nesnelere bağlı kamera turunu at. A1'in üçüncü
// katman nozul kontrolü aynı M624 zarfında olabilir. Onu ve dönüş Z'sini
// yerinde bırak, boş bir nesne maskesiyle yazıcıya yollama.
function emptyLevelGap(gap: string, layer: number, z: number, ids: string[], objects: Set<string>) {
  const camera = /^; object ids of layer (\d+) start: ([\d,]+)\nM624 ([\w+/]+=*)\n([\s\S]*?)^; object ids of this layer(\d+) end: ([\d,]+)\n((?:M106 .*?\n)*)M625\n/gm;
  const shared = (s: string) => s.split("\n").map(cmd).every(c => !c || /^M106 (?:P\d+ )?S[\d.]+$/.test(c));
  verify(shared(gap.replace(camera, "")), missingLayer);
  const result = gap.replace(camera, (_, start, names, bits, body: string, endLayer, endNames, fans) => {
    const members = names.split(",") as string[];
    verify(+start === layer && +endLayer === layer && names === endNames &&
      members.length === objects.size && new Set(members).size === objects.size && members.every(id => objects.has(id)) &&
      bits === mask(ids, [...objects]), missingLayer);
    const startCamera = body.indexOf("; SKIPTYPE: timelapse\n");
    const startGuard = body.indexOf("; SKIPTYPE: head_wrap_detect\n");
    verify(startCamera >= 0 && startGuard > startCamera && body.includes("; SKIPPABLE_END\n"), missingLayer);
    const cameraCommands = body.slice(startCamera, startGuard).split("\n").map(cmd).filter(Boolean);
    verify(cameraCommands[0] === "M622.1 S1" && cameraCommands[1] === "M1002 judge_flag timelapse_record_flag" &&
      cameraCommands[2] === "M622 J1" && cameraCommands.at(-1) === "M623" &&
      cameraCommands.slice(3, -1).every(c => /^(?:G92 E0|G1 Z[\d.]+|G1 X-?[\d.]+(?: Y[\d.]+)? F\d+|M400(?: P\d+)?|M1004 S5 P1|M971 S11 C11 O0)$/.test(c)), missingLayer);
    const before = body.slice(0, startCamera);
    const guard = body.slice(startGuard);
    verify(shared(before) && shared(fans) && before.includes("; SKIPPABLE_START\n"), missingLayer);
    const commands = guard.split("\n").map(cmd).filter(Boolean);
    const detect = ["M622.1 S1", "M1002 judge_flag g39_3rd_layer_detect_flag", "M622 J1"];
    const end = ["M622.1 S1", "M1002 judge_flag g39_detection_flag", "M622 J1", "M623", "M623"];
    // Bazı seviyelerde iki koşulun da gövdesi boştur.
    if (commands.join("\n") === [...detect, ...end].join("\n")) return before.replace("; SKIPPABLE_START\n", "") + fans;
    const back = commands.pop() ?? "";
    const check = ["M400", "G90", "M83", "M204 S5000", "G0 Z2 F4000", "G0 X261 Y250 F20000", "M400 P200", "G39 S1", "G0 Z2 F4000"];
    verify(layer === 3 && /^G1 Z[\d.]+$/.test(back) && Math.abs(Number(back.slice(4)) - z - 0.4) < 0.002 &&
      commands.join("\n") === [...detect, ...check, ...end].join("\n"), missingLayer);
    return before + guard + fans;
  });
  verify(!/^(?:M624|M625|; object ids of |; SKIPTYPE: timelapse)/m.test(result), missingLayer);
  return result;
}

// Bambu Studio farklı adımlarla dilimlenmiş nesnelerin Z seviyelerini birleştirir.
// Sadece kalan HER nesne ilk katmandan kendi sonuna kadar aynı kesintisiz
// adımı izliyorsa ara seviyeleri birleştir. Gerçek boşluklar ve AMS reddedilir.
function compactLayers(blocks: Block[], last: Block, ids: string[], heights: string[], field: (name: string) => string) {
  const initial = Number(field("initial_layer_print_height")), pitch = Number(field("layer_height"));
  const min = Number(field("min_layer_height")), max = Number(field("max_layer_height"));
  verify(min > 0 && min <= pitch && pitch <= max && Number.isFinite(max) && initial > 0 && initial <= max, missingLayer);
  const levels = new Map<number, Block[]>();
  const previous = new Map<string, number>();
  for (const b of blocks) {
    if (b.layer > last.layer) break;
    if (!levels.has(b.layer)) levels.set(b.layer, []);
    levels.get(b.layer)!.push(b);
  }
  let target = 1, prevZ = 0;
  let pending: Block | undefined;
  const total = blocks.at(-1)!.layer;
  const counters = (n: number) => "; layer num/total_layer_count: " + n + "/" + total +
    "\n; update layer progress\nM73 L" + n + "\nM991 S0 P" + (n - 1) + " ;notify layer change\n";
  for (const [source, group] of levels) {
    const first = group[0];
    const active = group.filter(b => !b.skip);
    verify(first.z > prevZ, missingLayer);
    prevZ = first.z;
    if (source > 1) {
      const prefix = layerMark.exec(first.gap);
      verify(prefix?.index === 0 && first.gap.startsWith(counters(source), prefix[0].length), missingLayer);
      first.gap = first.gap.slice(prefix[0].length + counters(source).length);
      // Bildirim, boş seviyeden korunan nozul denetiminin önünde kalmalı.
      pending ??= first;
    }
    if (!active.length) {
      verify(source > 1, missingLayer);
      const objects = new Set(group.map(b => b.id));
      for (const b of group) b.gap = emptyLevelGap(b.gap, source, b.z, ids, objects);
    } else {
      verify(Math.abs(first.z - (initial + (target - 1) * pitch)) < 0.002, missingLayer);
      for (const b of active) {
        const prior = previous.get(b.id) ?? 0;
        verify(prior === target - 1 || prior === target, missingLayer);
        previous.set(b.id, target);
      }
      if (pending) {
        pending.gap = "; CHANGE_LAYER\n; Z_HEIGHT: " + first.z + "\n; LAYER_HEIGHT: " + pitch + "\n" +
          counters(target) + pending.gap;
        pending = undefined;
      }
    }
    for (const b of group) {
      b.layer = target;
      b.gap = b.gap.replace(/^(; object ids of (?:this layer|layer ))\d+/gm, (_, prefix) => prefix + target);
    }
    if (active.length) target++;
  }
  for (const [id, final] of previous) {
    verify(Math.abs(Number(heights[ids.indexOf(id)]) - (initial + (final - 1) * pitch)) < 0.002, missingLayer);
  }
}
const distinct = (array: number[]) => [...new Set(array)].sort((a, b) => a - b);
const time = (s: number) => Math.floor(s / 60) + "m " + s % 60 + "s";
function duration(s: string) {
  const value = parseGcodeEstimatedTimeSec("; estimated printing time = " + s);
  verify(value);
  return value;
}
function progress(chunks: { text: string; seconds: number }[], seconds: number, setup: number) {
  let t = setup, last = -1, minutes = Infinity;
  const marker = () => {
    const p = Math.min(99, Math.floor(t * 100 / seconds));
    const r = Math.max(1, Math.ceil((seconds - t) / 60));
    if (p === last && minutes === r) return "";
    last = p; minutes = r;
    return "M73 P" + p + " R" + r + "\n";
  };
  return chunks.map(({ text, seconds: cost }) => {
    let out = marker();
    // Uzun nesnelerde yüzdeyi birkaç bin satır boyunca sabit bırakma.
    const segments = Math.min(Math.ceil(cost / 15), Math.floor(text.length / 4096));
    let start = 0;
    for (let j = 1; j < segments; j++) {
      const end = text.indexOf("\n", Math.floor(text.length * j / segments)) + 1;
      if (end <= start) continue;
      t += cost * (end - start) / text.length;
      out += text.slice(start, end) + marker();
      start = end;
    }
    t += cost * (1 - start / text.length);
    return out + text.slice(start);
  }).join("");
}

export async function selectBambuGcode(
  raw: Buffer, model: string, objectIds: string[], skip: string[], sequence: number[], signal?: AbortSignal,
) {
  const s = raw.toString("utf8").replace(/\r/g, "");
  const first = s.indexOf("\n; start printing object, unique label id: ") + 1;
  verify(first > 0 && first < 4_194_304);
  let header = s.slice(0, first);
  const field = (name: string) => new RegExp("^; " + name + " = (.*)$", "m").exec(header)?.[1]?.trim() ?? "";
  const nums = (key: string) => field(key).split(",").map(Number);
  const [width, depth, limit] = model === "A1" ? [256, 256, 256] : [330, 320, 325];
  const start = header.slice(header.lastIndexOf("; MACHINE_START_GCODE_END"));
  verify(/^; BambuStudio 02\.0[789]\./m.test(header) && field("printer_model") === "Bambu Lab " + model &&
    field("print_sequence") === "by layer" && field("use_relative_e_distances") === "1" &&
    field("enable_prime_tower") === "0" && /^G90\nG21\nM83\b/m.test(start) &&
    !/^; FEATURE: (?!Skirt$)/m.test(start) && !/^(?:G91|M82)\b/m.test(start) &&
    !/^; FEATURE: (?:Support|Prime tower)/mi.test(s) && /^; EXECUTABLE_BLOCK_START$/m.test(header),
    "Bambu Studio 2.7–2.9 ile katman sıralı dilimlenmiş, kulesiz A1 ve A2L plakaları destekleniyor.");
  const ids = /^; model label id: ([\d,]+)$/m.exec(header)?.[1].split(",") ?? [];
  const kept = ids.filter((id) => !skip.includes(id));
  verify(ids.length >= 2 && ids.length <= 64 && new Set(ids).size === ids.length && new Set(objectIds).size === ids.length &&
    ids.length === objectIds.length && objectIds.every((id) => ids.includes(id)) &&
    kept.length && skip.length && skip.length + kept.length === ids.length && new Set(skip).size === skip.length);
  const times = /^; model printing time: (.*?); total estimated time: (.*)$/m.exec(header);
  verify(times);
  const modelSec = duration(times[1]), originalSec = duration(times[2]), setup = originalSec - modelSec;
  const changeSec = Number(field("machine_load_filament_time")) + Number(field("machine_unload_filament_time"));
  verify(setup >= 0 && changeSec > 0 && changeSec < 300);
  const initial = Number(/^;VT(\d+) H-1$/m.exec(start)?.[1]);
  const cooling = nums("slow_down_layer_time"), enabled = nums("slow_down_for_layer_cooling");
  const filamentCount = field("filament_colour").split(";").length;
  verify(initial === sequence[0] && initial < filamentCount && filamentCount <= 32 && header.includes("M620 S" + initial + "A") &&
    nums("slow_down_layer_time").length === filamentCount && enabled.length === filamentCount);
  const blocks: Block[] = [];
  const startRetraction = endRetraction(start);
  let cursor = first, tool = initial, layer = 1, mark = "", tick = 0, changes = 0;
  let z = Number(layerMark.exec(start)?.[1]);
  const re = /^; start printing object, unique label id: (\d+)\nM624 ([\w+/]+=*)\n[\s\S]*?^; stop printing object, unique label id: (\d+)\n(?:M106 .*\n)*M625\n/gm;
  for (const m of s.matchAll(re)) {
    const id = m[1];
    verify(id === m[3] && m[2] === mask(ids, [id]) && m[0].length < 12_000_000 && blocks.length < 80000);
    let gap = clean(s.slice(cursor, m.index));
    verify(gap.length < 200000 && !/; (?:start|stop) printing object/.test(gap));
    const gapMark = layerMark.exec(gap)?.[0];
    if (mark || gapMark) {
      verify(!mark || !gapMark);
      layer++;
      z = Number(layerMark.exec(mark || gapMark!)?.[1]);
      verify(gap.includes("M73 L" + layer + "\n"));
      gap = mark + gap;
    }
    verify(z > 0 && z <= limit && !/^(?:G91|M82|G28|G20|; FEATURE: |; MACHINE_)/m.test(gap), unsupported);
    const body = clean(m[0]);
    verify((body.match(/^M624 /gm) ?? []).length === 1 && (body.match(/^M625$/gm) ?? []).length === 1 &&
      (body.match(/^; CHANGE_LAYER$/gm) ?? []).length <= 1 && !/^; FEATURE: (?:Support|Prime tower|Custom)/m.test(body), unsupported);
    mark = layerMark.exec(body)?.[0] ?? "";
    const change = /^M620 S(\d+)A\s*$/m.exec(gap);
    let ams = "", extra = 0, cost = 0;
    if (change) {
      const target = Number(change[1]);
      verify(target !== tool && target === sequence[++changes] && target < filamentCount &&
        (gap.match(/^M620 S/gm) ?? []).length === 1 && gap.includes("\nT" + target + "\n") &&
        (gap.match(/^T\d+/gm) ?? []).length === 1 && (gap.match(/^M621 S/gm) ?? []).length === 1 &&
        gap.includes("\nM621 S" + target + "A") && gap.includes("; filament end gcode"), unsupported);
      const pos = /^(?:G1 E-[.\d]+\n)?(?:M624 [\w+/]+=*\n)?; filament end gcode/m.exec(gap);
      verify(pos, unsupported);
      ams = gap.slice(pos.index);
      gap = gap.slice(0, pos.index);
      extra = Number(/^G1 E-([\d.]+)/.exec(ams)?.[1] ?? 0);
      ams = ams.replace(/^G1 E-[.\d]+\n/, "");
      cost = changeSec + [...ams.matchAll(/^SYNC T([\d.]+)/gm)].reduce((n, a) => n + Number(a[1]), 0);
      // A1'in açıkça yazdığı temizleme ve bekleme süreleri, parça yolu
      // kısaldığında da aynen kalır. A2L bunu SYNC ile bildirir.
      if (model === "A1") {
        for (const row of ams.matchAll(/^G1 E(-?[\d.]+) F([\d.]+)/gm)) cost += Math.abs(Number(row[1])) * 60 / Number(row[2]);
        for (const row of ams.matchAll(/^M400 S([\d.]+)/gm)) cost += Number(row[1]);
      }
      tool = target;
    }
    verify(!/^(?:T\d|M62[01] |G[0123] .*E|G[0123] .*X(?!.*; move to safe pos)(?!0 F18000$))/m.test(gap), unsupported);
    for (const line of gap.split("\n")) {
      const c = cmd(line);
      if (!c) continue;
      verify(/^(M(?:73|83|106|201|204|400|622(?:\.1)?|623|624|625|639|971|991|1002|1003|1004|1007)|G(?:1|39|39\.3|90|92|150\.3|390\.7|392))( |$)/.test(c) ||
        (model === "A1" && gap.includes("SKIPTYPE: head_wrap_detect") &&
          (/^G0 Z[\d.]+ F4000$/.test(c) || c === "G0 X261 Y250 F20000")), unsupported);
      if (c.startsWith("G1 ")) verify(gap.includes("SKIPTYPE: timelapse") && !c.includes(" E"), unsupported);
    }
    blocks.push({ id, gap, body: body.replace(layerMark, ""), change: ams, extra, cost,
      layer, z, tool, skip: skip.includes(id), keepChange: false });
    cursor = m.index + m[0].length;
    if (cursor - tick > 1_000_000) { await yieldLoop(); signal?.throwIfAborted(); tick = cursor; }
  }
  const tail = s.slice(cursor);
  verify(!mark && /^; MACHINE_END_GCODE_START$/m.test(tail) && /^; EXECUTABLE_BLOCK_END$/m.test(tail) &&
    !/; (?:start|stop) printing object/.test(tail) && changes + 1 === sequence.length &&
    layer === Number(/^; total layer number: (\d+)/m.exec(header)?.[1]) && new Set(blocks.map((b) => b.id)).size === ids.length);
  // Sadece tamamen gereksiz gidiş-dönüşleri kaldır. A→B→C için A→C temizleme
  // miktarı dosyada yoksa B→C kodunu farklı filamente asla uygulama.
  let prev = initial, pending = -1;
  const selected = blocks.filter((b) => !b.skip);
  const last = selected.at(-1);
  verify(last);
  const originalLastLayer = last.layer;
  const heights = /^; object max height: (.+)$/m.exec(header)?.[1].split(",") ?? [];
  verify(heights.length === ids.length);
  if (new Set(selected.map((b) => b.layer)).size !== last.layer) {
    verify(changes === 0 && model === "A1", missingLayer);
    compactLayers(blocks, last, ids, heights, field);
  }
  const lastIndex = blocks.lastIndexOf(last);
  for (const [i, b] of blocks.entries()) {
    if (b.change && blocks[i - 1]?.tool === prev) pending = i;
    if (b.skip) continue;
    if (b.tool !== prev) {
      verify(pending >= 0 && blocks[pending].tool === b.tool, unsupported);
      blocks[pending].keepChange = true;
      prev = b.tool;
    }
    pending = -1;
  }
  const afterSequence = [initial, ...blocks.filter((b) => b.keepChange).map((b) => b.tool)];
  const affected = new Set(blocks.filter((b) => b.skip || (b.change && !b.keepChange)).map((b) => b.layer));
  const before = { layers: layer, changes, tools: distinct(sequence), blocks: blocks.length };
  const after = { layers: last.layer, changes: afterSequence.length - 1, tools: distinct(afterSequence), blocks: selected.length };
  const oldCost = blocks.reduce((n, b) => n + b.cost, 0);
  const chunks: { text: string; seconds: number; fixed: number }[] = [];
  const removed = Array<number>(filamentCount).fill(0);
  const layerTools = new Map<number, Set<number>>();
  let current = initial, retract = startRetraction, sourceRetract = startRetraction, rejoin = false, travelZ = 0;
  let min = 0, elapsed = 0, coolingMs = 0, coolingLayers = 0, wait = 0, at = 1;
  let oldMotion = 0, newMotion = 0, fixed = 0, changeCount = 0;
  tick = 0;
  for (const [i, b] of blocks.entries()) {
    const path = analyze(b.body, b.z, width, depth, limit);
    // Filament hareketini iki dosyada ayrı izle. Çıkarılacak bir blokta
    // saptanan dengesizlik de sonraki girişin güvenilirliğini bozar.
    verify(Math.abs(path.amount - (sourceRetract + b.extra)) < 0.002, unsafe);
    sourceRetract = path.exit;
    const weight = path.seconds + 0.2;
    oldMotion += weight;
    if (b.skip) removed[b.tool] += path.mm;
    if (b.change && !b.keepChange) {
      const purge = /^M620\.10 A1 .*?\bL([\d.]+)/m.exec(b.change);
      if (purge) removed[b.tool] += Number(purge[1]);
    }
    tick += b.body.length;
    if (tick > 1_000_000) { await yieldLoop(); signal?.throwIfAborted(); tick = 0; }
    if (i > lastIndex) continue;
    if (b.layer !== at) {
      if (affected.has(at) && min > elapsed) wait = Math.ceil((min - elapsed) * 1000);
      elapsed = min = 0;
      at = b.layer;
    }
    let text = b.gap;
    let duration = 0;
    if (b.keepChange) {
      verify(current === blocks[i - 1].tool && Math.abs(path.amount - 2) < 0.001, unsupported);
      const target = endRetraction(blocks[i - 1].body) + b.extra;
      verify(Math.abs(target - 2) < 0.002 && retract <= target + 0.001, unsafe);
      if (target - retract > 0.001) text += "G1 E-" + (target - retract).toFixed(3) + " F1800\n";
      text += b.change.replace(/^M73 E\d+$/m, "M73 E" + (after.changes - ++changeCount));
      retract = path.amount;
      current = b.tool;
      travelZ = b.z + 3;
      elapsed += b.cost;
      duration += b.cost;
      wait = 0;
    } else if (b.change) {
      verify(b.change.includes("M620.10 A1 ") && b.change.includes("; set nozzle temperature") &&
        !/^(?:M600|M0\b|PAUSE|G28|; CHANGE_LAYER|; FEATURE:)/m.test(b.change), unsupported);
      for (const line of b.change.split("\n")) {
        const c = cmd(line);
        if (c) verify(/^(?:T\d+|SYNC|M(?:73|83|104|106|109|142|204|400|620(?:\.1|\.10|\.11|\.6)?|621|622(?:\.1)?|623|624|625|628|629|983\.3|1002|1007|1015\.[34]|9833)|G(?:1|2|3|17|92|390\.7|392))(?: |$)/.test(c), unsupported);
      }
      if (b.tool === current) text += b.change.match(/^M106 S[\d.]+\n/gm)?.at(-1) ?? "";
      rejoin = true;
    }
    if (b.skip) {
      // Yalnız ortak fan ve ivme durumlarını devret. Atlanan objenin yayları,
      // beslemesi, silme hareketleri ve mutlak koordinatları taşınmaz.
      if (b.tool === current) text += (b.body.match(/^(?:M106 |M204 |M1003 ).*\n/gm) ?? []).join("");
      rejoin = true;
    } else {
      verify(b.tool === current && cooling[current] >= 0 && cooling[current] <= 120 &&
        (enabled[current] === 0 || enabled[current] === 1), unsupported);
      if (!layerTools.has(at)) layerTools.set(at, new Set());
      layerTools.get(at)!.add(current);
      if (enabled[current]) min = Math.max(min, cooling[current]);
      if (wait) { coolingLayers++; coolingMs += wait; duration += wait / 1000; }
      if (rejoin || wait) {
        text += path.bridge(retract, Math.max(travelZ, b.z + (wait ? 2 : 0.6)), wait);
      } else {
        verify(Math.abs(path.amount - retract) < 0.002, unsafe);
        text += b.body;
      }
      elapsed += path.seconds;
      newMotion += weight;
      travelZ = wait = 0;
      retract = path.exit;
      rejoin = false;
    }
    fixed += duration;
    const mapped = remap(text, ids, kept);
    if (mapped) chunks.push({ text: mapped, seconds: b.skip ? 0 : weight, fixed: duration });
  }
  verify(oldMotion > 0 && oldCost < modelSec && changeCount === after.changes);
  const scale = (modelSec - oldCost) / oldMotion;
  const estimatedSec = Math.ceil(setup + fixed + newMotion * scale);
  for (const chunk of chunks) chunk.seconds = chunk.seconds * scale + chunk.fixed;
  verify(Number.isFinite(estimatedSec));
  header = remap(clean(header), ids, kept)
    .replace(times[0], "; model printing time: " + time(estimatedSec - setup) + "; total estimated time: " + time(estimatedSec))
    .replace(/^; total layer number: .*$/m, "; total layer number: " + last.layer)
    .replace(/^; model label id: .*$/m, "; model label id: " + kept.join(","))
    .replace(/^; object max height: .*$/m, "; object max height: " + kept.map((id) => heights[ids.indexOf(id)]).join(","))
    .replace(/^; max_z_height: .*$/m, "; max_z_height: " + last.z.toFixed(2))
    .replace(/^; filament: .*$/m, "; filament: " + after.tools.map((t) => t + 1).join(","))
    .replace(/^; EXECUTABLE_BLOCK_START$/m, "$&\nM73 P0 R" + Math.ceil(estimatedSec / 60));
  const end = last === blocks.at(-1) ? "" : "M1003 S0\nG1 Z" + (last.z + 0.4).toFixed(3) + " F600\n";
  verify(last.z + 0.4 <= limit);
  // Kısaltılan plakanın son kamera bloğu eski, artık boş olan katmana bağlıdır.
  const finish = originalLastLayer < layer ? tail.replace(/^; object ids of layer [\s\S]*?^; object ids of this layer.*\nM625\n/m, "") : tail;
  const result = (header + progress(chunks, estimatedSec, setup) + end + remap(finish, ids, kept))
    .replace(/^(; layer num\/total_layer_count: \d+\/)\d+$/gm, (_, prefix) => prefix + last.layer);
  return { result, before, after, sequence: afterSequence, layerTools, removed, filamentCount,
    originalSec, estimatedSec, coolingLayers, coolingMs };
}
