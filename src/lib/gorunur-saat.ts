import { gizlilikAbone, pencereGizliMi } from "./pencere-gorunur";

/** Aynı aralıkta çalışan sayaçlar için tek zamanlayıcı. Gizliyken ve son abone
 * ayrılınca durur. Dönüşte kaçırılan adımları oynatmadan gerçek saate geçer. */
export function gorunurSaat(aralikMs: number) {
  const aboneler = new Set<() => void>();
  let zamanlayici: ReturnType<typeof setTimeout> | undefined;
  let birak: (() => void) | undefined;
  const oku = () => Math.floor(Date.now() / aralikMs) * aralikMs;

  function planla() {
    clearTimeout(zamanlayici);
    if (aboneler.size === 0 || pencereGizliMi()) return;
    zamanlayici = setTimeout(bildir, aralikMs - Date.now() % aralikMs);
  }

  function bildir() {
    planla();
    if (pencereGizliMi()) return;
    for (const fn of [...aboneler]) fn();
  }

  function abone(fn: () => void) {
    const dinle = () => fn();
    aboneler.add(dinle);
    if (aboneler.size === 1) {
      birak = gizlilikAbone(bildir);
      planla();
    }
    return () => {
      if (aboneler.delete(dinle) && !aboneler.size) {
        clearTimeout(zamanlayici);
        birak?.();
        birak = undefined;
      }
    };
  }

  return { abone, oku };
}
