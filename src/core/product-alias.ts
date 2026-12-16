import { nowDbDateSql } from "./sqlite-date";

/** Karşılaştırma ve okuma aynı işlemde. Boş ad ile NULL eşdeğer.
 * Aynı hedef tekrar gönderilirse updatedAt'i bile değiştirme. */
export function takmaAdYaz(id: string, alias: string | null, expectedAlias: string | null) {
  const hedef = alias?.trim() || null;
  return [
    {
      sql: `UPDATE Product SET alias = ?, updatedAt = ${nowDbDateSql()}
            WHERE id = ? AND COALESCE(alias, '') = ? AND alias IS NOT ?`,
      args: [hedef, id, expectedAlias ?? "", hedef],
    },
    { sql: "SELECT alias FROM Product WHERE id = ?", args: [id] },
  ];
}
