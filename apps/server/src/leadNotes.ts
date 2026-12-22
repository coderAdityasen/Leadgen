/**
 * Lead notes saved from two places at once (2026-12-14 complaint, clinic).
 *
 * The dashboard lead page and the WhatsApp panel both send the whole notes text. Before this,
 * the last save silently replaced the other one: the receptionist's "patient wants Saturday
 * 11am" note disappeared when the doctor saved a lead page that was opened earlier.
 *
 * Now a client may send `notesBase`: the notes text it started editing from.
 *   - nobody else changed the notes since (current === base): save as before;
 *   - both sides only added text at the end of base: keep theirs and add ours after it;
 *   - otherwise a real conflict: 409 notes_conflict with the current notes, unless the client
 *     asked `notesOnConflict: "keep_both"` (WhatsApp panel), which keeps the current notes and
 *     adds ours below a marker, so nothing typed is lost.
 * Without `notesBase` the old "replace" behaviour stays (API clients, import, merge).
 */

export const NOTES_MAX = 10_000;
export const KEEP_BOTH_MARKER = "[saved at the same time from another screen]";

export type NotesMerge =
  | { kind: "ok"; notes: string; merged: boolean }
  | { kind: "conflict"; current: string }
  | { kind: "too_long"; current: string };

/** Join an appended part after text, making sure it starts on its own line. */
function appendPart(text: string, addition: string): string {
  if (!addition) return text;
  if (!text) return addition.replace(/^\n+/, "");
  if (text.endsWith("\n") || addition.startsWith("\n")) return text + addition;
  return `${text}\n${addition}`;
}

/** Three-way merge of a notes save. `mine` is what the client wants to store. */
export function mergeNotes(base: string, mine: string, current: string, keepBoth = false): NotesMerge {
  const done = (notes: string, merged: boolean): NotesMerge =>
    notes.length > NOTES_MAX ? { kind: "too_long", current } : { kind: "ok", notes, merged };
  if (current === base || current === mine) return done(mine, false);
  // I changed nothing: keep what is there now.
  if (mine === base) return { kind: "ok", notes: current, merged: false };
  // Both only added text after base: theirs first, then mine.
  if (mine.startsWith(base) && current.startsWith(base)) {
    const mineAdded = mine.slice(base.length);
    const theirAdded = current.slice(base.length);
    // The same text was added on both sides (double click, two tabs): don't repeat it.
    if (mineAdded.trim() && theirAdded.trim() === mineAdded.trim()) return done(current, false);
    return done(appendPart(current, mineAdded), true);
  }
  if (keepBoth) {
    return done(`${current.replace(/\s+$/, "")}\n\n${KEEP_BOTH_MARKER}\n${mine}`, true);
  }
  return { kind: "conflict", current };
}

export class NotesConflictError extends Error {
  constructor(public readonly current: string, public readonly tooLong: boolean) {
    super(tooLong ? "notes_too_long" : "notes_conflict");
  }
}

/** Validate the optional notesBase / notesOnConflict fields of a lead update. */
export function parseNotesConcurrency(b: Record<string, unknown>):
  | { ok: true; base: string | null; keepBoth: boolean }
  | { ok: false; message: string } {
  const base = b["notesBase"];
  const mode = b["notesOnConflict"];
  if (base !== undefined && base !== null && (typeof base !== "string" || base.length > NOTES_MAX)) {
    return { ok: false, message: "notesBase must be the notes text you started from (at most 10,000 characters)." };
  }
  if (mode !== undefined && mode !== "reject" && mode !== "keep_both") {
    return { ok: false, message: 'notesOnConflict must be "reject" or "keep_both".' };
  }
  return { ok: true, base: typeof base === "string" ? base : null, keepBoth: mode === "keep_both" };
}
