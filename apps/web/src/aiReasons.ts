/** Plain-language reasons the AI did not (or could not) reply. */
export const AI_REASON: Record<string, string> = {
  opted_out: "Lead opted out",
  stale: "Message too old",
  global_off: "AI is off",
  archived: "Lead archived",
  do_not_message: "Do-not-message lead",
  automation_paused: "Automation paused",
  lead_opt_out: "AI off for this lead",
  quiet_hours: "Quiet hours",
  killed: "AI switched off on server",
  ai_hourly_cap: "Hourly AI limit reached",
  daily_cap: "Daily send limit reached",
  min_gap: "Replied too recently",
  ai_credits_exhausted: "AI credits used up",
  model_declined: "AI chose not to reply",
  empty_draft: "AI gave no usable text",
  ai_error: "AI provider error",
  ai_timeout: "AI took too long",
};

export function aiReasonLabel(reason: string): string {
  return AI_REASON[reason] ?? reason.replace(/_/g, " ");
}
