// N18: words for why a sequence enrollment ended, shown on the lead page, the board and the
// WhatsApp panel (a stopped drip used to just disappear).

export interface EnrollmentSummaryInput {
  status: string;
  stopReason?: string | null;
  /** Messages of this enrollment that actually went out. */
  stepsSent?: number | null;
  totalSteps?: number | null;
}

const STOP_TEXT: Record<string, string> = {
  opted_out: "lead opted out (STOP)",
  do_not_message: "Do-not-message was turned on",
  archived: "lead was archived",
  step_failed: "a message could not be sent",
  cancelled: "cancelled by you",
  superseded: "replaced by another sequence",
  replaced: "replaced by another sequence",
  merged: "lead was merged into another",
  sequence_deleted: "the sequence was deleted",
  sequence_disabled: "the sequence was turned off",
};

function stepsPart(sent: number | null | undefined, total: number | null | undefined): string {
  const s = Math.max(0, Number(sent ?? 0));
  if (s === 0) return "before the first message";
  return total ? `after step ${s} of ${total}` : `after step ${s}`;
}

export function enrollmentSummaryText(e: EnrollmentSummaryInput): string {
  const reason = e.stopReason ?? null;
  if (e.status === "active") return "Running";
  if (e.status === "completed") {
    if (reason === "replied") return "Completed — lead replied";
    if (reason === "no_reply") return "Completed — no reply";
    return e.totalSteps ? `Completed — all ${e.totalSteps} steps sent` : "Completed";
  }
  if (reason === "replied") return `Stopped ${stepsPart(e.stepsSent, e.totalSteps)} — lead replied`;
  if (reason === "opted_out") return "Opted out — lead sent STOP";
  if (e.status === "cancelled" && (!reason || reason === "cancelled")) return "Cancelled by you";
  const why = (reason && STOP_TEXT[reason]) || (reason ? reason.replace(/_/g, " ") : null);
  return why ? `Stopped ${stepsPart(e.stepsSent, e.totalSteps)} — ${why}` : `Stopped ${stepsPart(e.stepsSent, e.totalSteps)}`;
}
