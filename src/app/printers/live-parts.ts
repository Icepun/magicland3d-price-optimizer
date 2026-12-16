import { FEATURE_SKIRT, type VizPack } from "@/lib/gcode-viz/viz-pack";
import type { ExcludeSonucu } from "@/core/printers/moonraker";

export type PartResult = { name: string; durum: ExcludeSonucu };

/** Aynı pencere içinde peş peşe yapılmış seçimleri kart güncellenene kadar koru. */
export function partStates(
  local: PartResult[], excluded: string[], pending: string[], failed: string[], unconfirmed: string[],
) {
  const states = new Map(local.map(r => [r.name, r.durum]));
  for (const name of pending) if (states.get(name) !== "atlandi") states.set(name, "sirada");
  for (const name of failed) states.set(name, "red");
  for (const name of unconfirmed) states.set(name, "belirsiz");
  for (const name of excluded) states.set(name, "atlandi");
  const names = (status: ExcludeSonucu) => [...states].filter(([, s]) => s === status).map(([name]) => name);
  return {
    accepted: names("atlandi"), waiting: names("sirada"),
    refused: names("red"), unknown: names("belirsiz"),
  };
}

type PackPaths = Pick<VizPack, "pathObject" | "objects" | "pathTool" | "pathFeature" | "layerPathStart" | "layerPathEnd">;

/** Her parça ve renk için son malzeme yolunun katmanı. Paket başına tek geçiş.
 * İsimler tam eşleşmiyorsa yakın konumdaki parçadan çıkarım yapma. */
export function partLayers(pack: PackPaths | null | undefined, names: string[]) {
  if (!pack?.pathObject || !pack.objects?.length || pack.objects.length !== names.length) return null;
  const { objects, pathObject, pathTool, pathFeature, layerPathStart, layerPathEnd } = pack;
  const known = new Map(names.map(name => [name.toUpperCase(), name]));
  const ordered = objects.map(name => known.get(name.toUpperCase()));
  if (ordered.some(name => !name) || new Set(ordered).size !== names.length) return null;
  if (pathTool.length !== pathObject.length || pathFeature?.length !== pathObject.length ||
    layerPathEnd.length !== layerPathStart.length) return null;
  const last = Array.from({ length: names.length + 1 }, () => new Map<number, number>());
  let previous = 0;
  for (let layer = 0; layer < layerPathEnd.length; layer++) {
    const end = layerPathEnd[layer];
    if (previous !== layerPathStart[layer] || end < previous || end > pathObject.length) return null;
    for (let i = previous; i < end; i++) {
      const obj = last[pathObject[i]];
      if (!obj) return null;
      // Renk kulesi/etek bir model parçası değil. E30'da 260. katmana dek
      // sürüyor ve farların tüm renklerini kullanıyor. Etiketsiz normal yolları koru.
      if (pathObject[i] === 0 && pathFeature[i] === FEATURE_SKIRT) continue;
      obj.set(pathTool[i], layer);
    }
    previous = end;
  }
  if (previous !== pathObject.length || last.slice(1).some(group => !group.size)) return null;
  // Tanımsız kalan yolları bir parçaya atfetme.
  return last.map((tools, i) => ({ name: i === 0 ? null : ordered[i - 1]!, tools }));
}

/** Yalnız henüz bitmemiş, etiketli önizleme yollarını sayar. Firmware süresi tahmin etmez. */
export function selectionImpact(layers: ReturnType<typeof partLayers>, skipped: string[], current: number | null) {
  if (!layers || !skipped.length || current == null || current < 0) return null;
  const removed = new Set<number>(), kept = new Set<number>();
  let lastKeep = -1, lastSkip = -1;
  for (const { name, tools } of layers) {
    const skip = name !== null && skipped.includes(name);
    for (const [tool, layer] of tools) {
      if (layer < current) continue;
      if (skip) {
        removed.add(tool);
        lastSkip = Math.max(lastSkip, layer);
      } else {
        kept.add(tool);
        lastKeep = Math.max(lastKeep, layer);
      }
    }
  }
  if (lastSkip < 0) return null;
  return {
    tools: [...removed].filter(tool => !kept.has(tool)).sort((a, b) => a - b),
    // Yalnız tamamen gelecek katmanları say, sürmekte olana süre kazancı yazma.
    tail: Math.max(0, lastSkip - Math.max(current, lastKeep)),
    endLayer: lastSkip + 1,
  };
}
