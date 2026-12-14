/**
 * Web side of lead-notes conflict handling (2026-12-14 complaint, clinic).
 *
 * The lead page remembers the server text the current edit started from (`base`) and sends it
 * as `notesBase`. The server merges pure additions on both sides and answers 409
 * notes_conflict (with the current notes) when the edits really overlap.
 */

export interface NotesEdit {
  /** What is in the textarea. */
  text: string;
  /** Server notes the edit started from (sent as notesBase). */
  base: string;
}

export const KEEP_BOTH_MARKER = "[saved at the same time from another screen]";

/** Is there anything typed that the server does not have yet? */
export function notesDirty(edit: NotesEdit): boolean {
  return edit.text !== edit.base;
}

/**
 * New server data arrived (refresh after an action). Unsaved typing is kept and keeps its old
 * base, so the next save is checked against what the operator actually started from.
 */
export function refreshNotes(edit: NotesEdit, serverNotes: string, initial: boolean): NotesEdit {
  if (initial || !notesDirty(edit)) return { text: serverNotes, base: serverNotes };
  return edit;
}

export function notesSaveBody(edit: NotesEdit): { notes: string; notesBase: string } {
  return { notes: edit.text, notesBase: edit.base };
}

/** After a successful save: what the page now shows, and a note when the server merged. */
export function afterNotesSave(sent: string, serverNotes: string): { edit: NotesEdit; message: string | null } {
  return {
    edit: { text: serverNotes, base: serverNotes },
    message:
      serverNotes === sent
        ? null
        : "Saved. Someone else added to these notes while you were typing; both are kept.",
  };
}

export interface NotesConflict {
  mine: string;
  theirs: string;
}

/** Read a 409 from PATCH /leads/:id; null when it is some other error. */
export function notesConflictFrom(err: unknown, mine: string): NotesConflict | null {
  const e = err as { code?: string; details?: { currentNotes?: unknown } } | null;
  if (!e || (e.code !== "notes_conflict" && e.code !== "notes_too_long")) return null;
  const theirs = typeof e.details?.currentNotes === "string" ? e.details.currentNotes : "";
  return { mine, theirs };
}

/** "Keep both": their current notes, then mine under a marker. */
export function keepBothText(c: NotesConflict): string {
  if (!c.theirs.trim()) return c.mine;
  if (!c.mine.trim() || c.theirs.includes(c.mine)) return c.theirs;
  return `${c.theirs.replace(/\s+$/, "")}\n\n${KEEP_BOTH_MARKER}\n${c.mine}`;
}

/** The three ways out of a conflict, as the next edit + save to make. */
export function resolveConflict(c: NotesConflict, choice: "keep_both" | "mine" | "theirs"): { edit: NotesEdit; save: boolean } {
  if (choice === "theirs") return { edit: { text: c.theirs, base: c.theirs }, save: false };
  const text = choice === "mine" ? c.mine : keepBothText(c);
  return { edit: { text, base: c.theirs }, save: true };
}
