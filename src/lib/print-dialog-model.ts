import { prisma } from "./prisma";
import { getObjectSize, getR2Config } from "./r2";
import { dialogRange, sharedDialogRead } from "./print-dialog-read";
import { readModelColors, readModelColorsAralikli, type ModelColorInfo } from "@/core/printers/model-colors";
import { access } from "node:fs/promises";

// Parça seçiciyi beklemeden renkler gösterilebilir. İki uç yalnız ortak DB okumasını paylaşır.
async function load(id: string) {
  return prisma.productModelFile.findUnique({
    where: { id },
    select: {
      id: true, originalName: true, fileType: true, sizeBytes: true, contentMd5: true,
      colorsJson: true, r2Key: true, storedPath: true, printerConfigId: true,
    },
  });
}
type Model = NonNullable<Awaited<ReturnType<typeof load>>>;
const getRow = sharedDialogRead<Model | null>("model");
const getColors = sharedDialogRead<ModelColorInfo & { missing?: boolean }>("colors");

export function printDialogModel(id: string) {
  return getRow(id, () => load(id));
}

export async function printDialogColors(mf: Model) {
  if (mf.colorsJson) {
    try {
      const info: ModelColorInfo = JSON.parse(mf.colorsJson);
      if (Array.isArray(info?.colors) && ["gcode", "3mf", "other"].includes(info.fileKind) &&
          info.colors.every(c => Number.isSafeInteger(c?.index) && c.index >= 0 && typeof c.hex === "string")) return info;
    } catch { /* bozuk kayıt, dosyadan tekrar oku */ }
  }
  const key = JSON.stringify([mf.id, mf.r2Key, mf.storedPath, mf.contentMd5, mf.sizeBytes, mf.fileType]);
  return getColors(key, async () => {
    let info: ModelColorInfo;
    try {
      if (mf.r2Key) {
        const cfg = await getR2Config();
        if (!cfg) throw new Error("R2 ayarları okunamadı");
        const key = mf.r2Key;
        const size = mf.sizeBytes || await getObjectSize(key, cfg);
        info = await readModelColorsAralikli((start, end) => dialogRange(mf, key, cfg, start, end), size, mf.fileType);
      } else {
        await access(mf.storedPath);
        info = readModelColors(mf.storedPath);
      }
    } catch {
      return { colors: [], source: "none", fileKind: "other", missing: true };
    }
    // İndirme sırasında değişen kaydın bilgisini ezme. Geçici boş okuma kalıcılaşmasın.
    if (info.colors.length) {
      const { id, r2Key, storedPath, sizeBytes, contentMd5, colorsJson } = mf;
      void prisma.productModelFile.updateMany({
        where: { id, r2Key, storedPath, sizeBytes, contentMd5, colorsJson },
        data: { colorsJson: JSON.stringify(info) },
      }).catch(() => {});
    }
    return info;
  });
}
