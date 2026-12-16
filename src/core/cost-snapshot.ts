/** Yalnız düzenleyicilerin kullandığı maliyet girdileri. Stok ve takma ad bu kaydı eskitmez. */
export const maliyetAlanlari = {
  costMode: true, manualCost: true, filamentTypeId: true, filamentWeight: true,
  printTimeHours: true, wasteRate: true, packagingOptionId: true, nylonLevel: true,
  tapeUsed: true, ekFilamentlerJson: true,
} as const;

export type MaliyetAlanlari = {
  costMode: string;
  manualCost: number | null;
  filamentTypeId: string | null;
  filamentWeight: number | null;
  printTimeHours: number | null;
  wasteRate: number | null;
  packagingOptionId: string | null;
  nylonLevel: string | null;
  tapeUsed: boolean | null;
  ekFilamentlerJson: string | null;
};

export type MaliyetDurumu = { id: string; desi: number | null; cost: MaliyetAlanlari | null };
type Kaynak = Omit<MaliyetAlanlari, "tapeUsed" | "ekFilamentlerJson"> & {
  tapeUsed: boolean | number | null; ekFilamentlerJson?: string | null;
};

export function maliyetDurumu({ id, desi, cost }: { id: string; desi: number | null; cost: Kaynak | null }): MaliyetDurumu {
  return { id, desi, cost: cost && {
    costMode: cost.costMode, manualCost: cost.manualCost,
    filamentTypeId: cost.filamentTypeId, filamentWeight: cost.filamentWeight,
    printTimeHours: cost.printTimeHours, wasteRate: cost.wasteRate,
    packagingOptionId: cost.packagingOptionId, nylonLevel: cost.nylonLevel,
    tapeUsed: cost.tapeUsed == null ? null : !!cost.tapeUsed,
    ekFilamentlerJson: cost.ekFilamentlerJson ?? null,
  } };
}
