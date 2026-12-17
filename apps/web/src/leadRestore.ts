/**
 * R1 (2026-12-08 complaint): archived leads can be put back on the board.
 * Lead page "Restore lead" button and the import preview's "restore the archived ones" button.
 */

/** Body for POST /api/v1/leads/bulk that restores the given archived leads. */
export function restoreBulkBody(ids: string[]): { ids: string[]; action: "restore" } {
  return { ids: [...new Set(ids)], action: "restore" };
}

/** Import preview line for duplicates that belong to archived leads ("" when none). */
export function archivedDuplicatesText(count: number | undefined): string {
  if (!count) return "";
  return count === 1
    ? "1 of these numbers belongs to an archived lead. Restore it instead of importing it again."
    : `${count.toLocaleString("en-IN")} of these numbers belong to archived leads. Restore them instead of importing them again.`;
}

/** Toast after a restore. */
export function restoredText(changed: number): string {
  if (changed === 0) return "Nothing restored (already on the board, or merged into another lead).";
  return changed === 1 ? "1 lead is back on the board." : `${changed.toLocaleString("en-IN")} leads are back on the board.`;
}
