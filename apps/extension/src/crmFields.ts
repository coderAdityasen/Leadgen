/** Lead fields the WhatsApp panel may PATCH (passed through by the background worker). */
export const UPDATE_LEAD_FIELDS = [
  "displayName",
  "notes",
  // 2026-12-14: notes the panel started from + keep-both on conflict, so a panel save never
  // silently replaces a note saved meanwhile on the dashboard.
  "notesBase",
  "notesOnConflict",
  "stageId",
  "aiEnabled",
  "automationPaused",
  "doNotMessage",
  "email",
  "company",
] as const;
