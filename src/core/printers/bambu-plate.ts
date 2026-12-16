import { printDigest } from "@/lib/print-download";
import { bambuPlakaArsivi } from "./bambu-bosaltma";
import { bambuNesneleriniCoz, bambuNesnePoligonlari } from "./bambu-objects";
import { satirDiziniCikar } from "./bambu-atlama";
import { selectBambuGcode, verify } from "./bambu-selection";
import { GcodeError } from "./u1-gcode";

const mb = 1024 * 1024;
export const MAX_BAMBU_PLATE = 64 * mb;
const sliceKey = "Metadata/slice_info.config", sequenceKey = "Metadata/filament_sequence.json";

function layerLists(layers: Map<number, Set<number>>) {
  const lists = new Map<string, number[][]>();
  for (const [layer, tools] of layers) {
    const key = [...tools].sort((a, b) => a - b).join(" ");
    const rows = lists.get(key) ?? [];
    const last = rows.at(-1);
    if (last && last[1] === layer - 2) last[1]++;
    else rows.push([layer - 1, layer - 1]);
    lists.set(key, rows);
  }
  return [...lists].map(([key, rows]) =>
    '      <layer_filament_list filament_list="' + key + '" layer_ranges="' + rows.map((r) => r.join(" ")).join(",") + '" />'
  ).join("\n");
}

function quantities(gcode: string, before: number[], tools: number[], removed: number[]) {
  const lengths = /^; total filament length \[mm\] : (.*)$/m.exec(gcode)?.[1].split(",").map(Number);
  const diameters = /^; filament_diameter = (.*)$/m.exec(gcode)?.[1].split(",").map(Number);
  const densities = /^; filament_density = (.*)$/m.exec(gcode)?.[1].split(",").map(Number);
  verify(lengths && diameters && densities && lengths.length === before.length);
  const mm = tools.map((tool) => lengths[before.indexOf(tool)] - removed[tool]);
  const volume = mm.map((n, i) => n * Math.PI * (diameters[tools[i]] / 2) ** 2);
  const grams = volume.map((n, i) => n * densities[tools[i]] / 1000);
  verify(grams.every((n) => n > 0 && Number.isFinite(n)));
  const list = (items: number[]) => items.map((n) => n.toFixed(2)).join(",");
  const text = gcode
    .replace(/^; total filament length \[mm\] : .*$/m, "; total filament length [mm] : " + list(mm))
    .replace(/^; total filament volume \[cm\^3\] : .*$/m, "; total filament volume [cm^3] : " + list(volume))
    .replace(/^; total filament weight \[g\] : .*$/m, "; total filament weight [g] : " + list(grams));
  return { text, mm, grams };
}

export async function prepareBambuPlate(file: Buffer, model: string, skip: string[], signal?: AbortSignal) {
  try {
    const archive = bambuPlakaArsivi(file);
    verify(archive, "Tek dilimlenmiş plaka içeren bir Bambu baskı dosyası gerekiyor.");
    const key = archive.path.slice("Metadata/".length, -".gcode".length);
    const jsonKey = "Metadata/" + key + ".json";
    const [sliceBytes, jsonBytes, seqBytes, oldMd5] = await Promise.all(
      [sliceKey, jsonKey, sequenceKey, archive.path + ".md5"].map((name) => archive.read(name)));
    verify(sliceBytes && jsonBytes && seqBytes && oldMd5);
    const slice = sliceBytes.toString();
    const plate = JSON.parse(jsonBytes.toString());
    const seq = JSON.parse(seqBytes.toString());
    const active = seq[key];
    const info = bambuNesneleriniCoz(slice, { [jsonKey]: jsonBytes.toString() });
    verify(!/used_for_support="true"/.test(slice), "Destek malzemesi bulunan bu plakada normal parça atlamayı kullan.");
    verify(info.etiketli && key === "plate_" + info.plaka && !plate.is_seq_print &&
      (slice.match(/<plate>/g) ?? []).length === 1 && !/skipped="true"/.test(slice) &&
      Array.isArray(plate.bbox_objects) && plate.bbox_objects.length === info.nesneler.length &&
      info.nesneler.every((p, i) => p.bbox && p.ad === plate.bbox_objects[i].name) &&
      Array.isArray(active?.sequence) && active.nozzle_sequence.length === active.sequence.length &&
      active.nozzle_sequence.every((n: number) => n === 0), "Plaka, parça etiketleri veya nozul sırası doğrulanamadı.");
    const raw = await archive.read(archive.path, MAX_BAMBU_PLATE);
    verify(raw, "Plaka G-code’u okunamadı veya açıldığında 64 MB sınırını aşıyor.");
    verify(await printDigest(raw, "md5", signal) === oldMd5.toString().trim().toLowerCase(), "Plakanın G-code imzası doğrulanamadı.");
    signal?.throwIfAborted();
    const ids = info.nesneler.map((p) => String(p.id));
    const oldSequence: number[] = active.sequence.map((v: number) => v - 1);
    const data = await selectBambuGcode(raw, model, ids, skip, oldSequence, signal);
    const { before, after, sequence, filamentCount, originalSec, estimatedSec, coolingMs, coolingLayers } = data;
    const { text, mm, grams } = quantities(data.result, before.tools, after.tools, data.removed);
    const gcode = Buffer.from(text);
    const objects = info.nesneler.filter((p) => !skip.includes(String(p.id)));
    const parts = bambuNesnePoligonlari(objects);
    const index = satirDiziniCikar(gcode);
    verify(index.katmanlar.length === after.layers && index.bloklar.size === objects.length &&
      objects.every((p) => index.bloklar.has(p.id)));
    const seen: number[] = [];
    const nextSlice = slice.replace(/<object\b[^>]*\/>/g, (tag) =>
      skip.includes(/identify_id="(\d+)"/.exec(tag)?.[1] ?? "") ? "" : tag)
      .replace(/(<metadata key="prediction" value=")[^"]+/, (_, p) => p + estimatedSec)
      .replace(/(<metadata key="weight" value=")[^"]+/, (_, p) => p + grams.reduce((a, b) => a + b, 0).toFixed(2))
      .replace(/<layer_filament_lists>[\s\S]*?<\/layer_filament_lists>/,
        "<layer_filament_lists>\n" + layerLists(data.layerTools) + "\n    </layer_filament_lists>")
      .replace(/<filament\b[^>]*\/>/g, (tag) => {
        const tool = Number(/\bid="(\d+)"/.exec(tag)?.[1]) - 1;
        verify(before.tools.includes(tool) && !seen.includes(tool));
        seen.push(tool);
        const pos = after.tools.indexOf(tool);
        if (pos < 0) return "";
        const count = (path: number[]) => path.filter((n) => n === tool).length;
        return tag.replace(/used_m="[^"]+"/, 'used_m="' + (mm[pos] / 1000).toFixed(2) + '"')
          .replace(/used_g="[^"]+"/, 'used_g="' + grams[pos].toFixed(2) + '"')
          .replace(/(total_(?:un)?load_time=")([\d.]+)/g, (_, p, n) => p + (Number(n) * count(sequence) / count(oldSequence)).toFixed(2));
      });
    verify(seen.length === before.tools.length);
    plate.bbox_objects = plate.bbox_objects.filter((_: unknown, i: number) => !skip.includes(ids[i]));
    plate.bbox_all = [0, 1, 2, 3].map((i) => (i < 2 ? Math.min : Math.max)(...objects.map((p) => p.bbox![i])));
    const prior: number[] = plate.filament_ids;
    verify(after.tools.every((t) => prior.includes(t)) && plate.first_extruder === sequence[0]);
    plate.filament_colors = after.tools.map((t) => plate.filament_colors[prior.indexOf(t)]);
    plate.filament_ids = after.tools;
    active.sequence = sequence.map((n) => n + 1);
    active.nozzle_sequence = sequence.map(() => 0);
    const nextInfo = bambuNesneleriniCoz(nextSlice, { [jsonKey]: JSON.stringify(plate) });
    verify(JSON.stringify(nextInfo.nesneler) === JSON.stringify(objects));
    const digest = await printDigest(gcode, "md5", signal);
    const bytes = await archive.write(new Map([
      [archive.path, gcode],
      [archive.path + ".md5", Buffer.from(/[A-F]/.test(oldMd5.toString()) ? digest.toUpperCase() : digest)],
      [sliceKey, Buffer.from(nextSlice)],
      [jsonKey, Buffer.from(JSON.stringify(plate))],
      [sequenceKey, Buffer.from(JSON.stringify(seq))],
    ]));
    verify(bytes);
    return { bytes, parts, before, after, coolingMs, coolingLayers, estimatedSec, originalSec,
      bambu: { plateParam: archive.path, filamentCount, info: nextInfo, index, model } };
  } catch (e) {
    if (e instanceof GcodeError) throw e;
    signal?.throwIfAborted();
    throw new GcodeError("Dilimlenmiş Bambu plakası doğrulanamadı.");
  }
}
