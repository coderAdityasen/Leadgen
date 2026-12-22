import type { FastifyPluginAsync } from "fastify";
import { requireOperatorSession } from "../auth.js";
import type { DeskPolicy } from "../policy.js";
import { splitKeywords, normalizeKeywordList, effectiveOptOutKeywords, DEFAULT_OPT_OUT_KEYWORDS, DEFAULT_OPT_IN_KEYWORDS } from "../optOut.js";
import { canonicalSource } from "../leadSource.js";
import { DEFAULT_NAME_FALLBACK, normalizeNameFallback } from "../template.js";
import { normalizeClosedDates, normalizeClosedWeekdays, parseClosedDates, parseClosedWeekdays, MAX_CLOSED_DATES } from "../dripDays.js";
import { retimeQueuedDrips } from "../dripRetime.js";

function isValidHHMM(time: string): boolean {
  return /^([01]\d|2[0-3]):([0-5]\d)$/.test(time);
}

function formatPolicy(row: DeskPolicy) {
  const sendingKillSwitch = process.env["LEAD_DESK_SENDING_ENABLED"] === "false";
  const aiKillSwitch = process.env["LEAD_DESK_AI_ENABLED"] === "false";

  return {
    quietHoursEnabled: Boolean(row.quiet_hours_enabled),
    quietStart: row.quiet_start,
    quietEnd: row.quiet_end,
    dailyAutomatedCap: row.daily_automated_cap,
    dailyManualCap: row.daily_manual_cap,
    minAutomatedGapSeconds: row.min_automated_gap_seconds,
    minSameLeadGapSeconds: row.min_same_lead_gap_seconds,
    aiHourlyCap: row.ai_hourly_cap,
    maxCatchupAgeSeconds: row.max_catchup_age_seconds,
    // Show what inbound handling actually uses (defaults when the stored list is missing/empty).
    optOutKeywords: effectiveOptOutKeywords(row.opt_out_keywords),
    optInKeywords: splitKeywords(row.opt_in_keywords ?? DEFAULT_OPT_IN_KEYWORDS.join(",")),
    stopSequenceOnReply: Boolean(row.stop_sequence_on_reply ?? 1),
    defaultInboundSource: row.default_inbound_source ?? null,
    nameFallback: row.name_fallback ?? DEFAULT_NAME_FALLBACK,
    automationRulesPaused: Boolean(row.automation_rules_paused),
    // W1: drip days off (0 = Sunday … 6 = Saturday; holiday dates YYYY-MM-DD in the desk timezone).
    closedWeekdays: parseClosedWeekdays(row.closed_weekdays),
    closedDates: parseClosedDates(row.closed_dates),
    sendingKillSwitch,
    aiKillSwitch,
  };
}

export const policyRoutes: FastifyPluginAsync = async (app) => {
  // GET /desk-policy
  app.get("/desk-policy", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const row = await app.db.prepare("SELECT * FROM desk_policy WHERE id = 1").get() as DeskPolicy;
    return reply.code(200).send(formatPolicy(row));
  });

  // PUT /desk-policy
  app.put("/desk-policy", async (request, reply) => {
    await requireOperatorSession(request, reply);
    const body = (request.body ?? {}) as {
      quietHoursEnabled?: boolean;
      quietStart?: string;
      quietEnd?: string;
      dailyAutomatedCap?: number;
      dailyManualCap?: number;
      minAutomatedGapSeconds?: number;
      minSameLeadGapSeconds?: number;
      aiHourlyCap?: number;
      maxCatchupAgeSeconds?: number;
      optOutKeywords?: string[];
      optInKeywords?: string[];
      stopSequenceOnReply?: boolean;
      defaultInboundSource?: string | null;
      nameFallback?: string;
      automationRulesPaused?: boolean;
      closedWeekdays?: number[];
      closedDates?: string[];
    };

    let closedWeekdays: string | undefined;
    if (body.closedWeekdays !== undefined) {
      const v = normalizeClosedWeekdays(body.closedWeekdays);
      if (v === null) {
        return reply.code(400).send({
          error: { code: "validation", message: "closedWeekdays must be an array of weekday numbers 0-6 (0 = Sunday), at most 6 days.", details: {} },
        });
      }
      closedWeekdays = v.join(",");
    }
    let closedDates: string | undefined;
    if (body.closedDates !== undefined) {
      const v = normalizeClosedDates(body.closedDates);
      if (v === null) {
        return reply.code(400).send({
          error: { code: "validation", message: `closedDates must be an array of real dates YYYY-MM-DD, at most ${MAX_CLOSED_DATES}.`, details: {} },
        });
      }
      closedDates = v.join(",");
    }

    let nameFallback: string | undefined;
    if (body.nameFallback !== undefined) {
      const v = normalizeNameFallback(body.nameFallback);
      if (v === null) {
        return reply.code(400).send({
          error: { code: "validation", message: "nameFallback must be 1-40 characters (no {{ }}).", details: {} },
        });
      }
      nameFallback = v;
    }

    let defaultInboundSource: string | null | undefined;
    if (body.defaultInboundSource !== undefined) {
      if (body.defaultInboundSource === null || body.defaultInboundSource === "") defaultInboundSource = null;
      else if (typeof body.defaultInboundSource !== "string") {
        return reply.code(400).send({ error: { code: "validation", message: "defaultInboundSource must be a string or null.", details: {} } });
      } else {
        defaultInboundSource = await canonicalSource(app.db, body.defaultInboundSource);
        if (!defaultInboundSource) {
          return reply.code(400).send({ error: { code: "validation", message: "defaultInboundSource must be one of the lead sources.", details: {} } });
        }
      }
    }

    let optOutKeywords: string | null = null;
    let optInKeywords: string | null = null;
    for (const [field, value] of [["optOutKeywords", body.optOutKeywords], ["optInKeywords", body.optInKeywords]] as const) {
      if (value === undefined) continue;
      const normalized = Array.isArray(value) ? normalizeKeywordList(value) : null;
      if (normalized === null || (field === "optOutKeywords" && normalized.length === 0)) {
        return reply.code(400).send({
          error: {
            code: "validation",
            message: `${field} must be an array of 1-30 keywords, each 1-40 characters${field === "optOutKeywords" ? " (at least one)" : ""}.`,
            details: {},
          },
        });
      }
      if (field === "optOutKeywords") optOutKeywords = normalized.join(",");
      else optInKeywords = normalized.join(",");
    }
    if (body.stopSequenceOnReply !== undefined && typeof body.stopSequenceOnReply !== "boolean") {
      return reply.code(400).send({
        error: { code: "validation", message: "stopSequenceOnReply must be a boolean.", details: {} },
      });
    }

    if (body.quietStart !== undefined && !isValidHHMM(body.quietStart)) {
      return reply.code(400).send({
        error: { code: "validation", message: "quietStart must be HH:MM in 24-hour format.", details: {} },
      });
    }

    if (body.quietEnd !== undefined && !isValidHHMM(body.quietEnd)) {
      return reply.code(400).send({
        error: { code: "validation", message: "quietEnd must be HH:MM in 24-hour format.", details: {} },
      });
    }

    if (
      body.dailyAutomatedCap !== undefined &&
      (!Number.isInteger(body.dailyAutomatedCap) || body.dailyAutomatedCap < 1 || body.dailyAutomatedCap > 500)
    ) {
      return reply.code(400).send({
        error: { code: "validation", message: "dailyAutomatedCap must be an integer between 1 and 500.", details: {} },
      });
    }

    if (
      body.dailyManualCap !== undefined &&
      (!Number.isInteger(body.dailyManualCap) || body.dailyManualCap < 1 || body.dailyManualCap > 500)
    ) {
      return reply.code(400).send({
        error: { code: "validation", message: "dailyManualCap must be an integer between 1 and 500.", details: {} },
      });
    }

    if (
      body.minAutomatedGapSeconds !== undefined &&
      (!Number.isInteger(body.minAutomatedGapSeconds) || body.minAutomatedGapSeconds < 5 || body.minAutomatedGapSeconds > 3600)
    ) {
      return reply.code(400).send({
        error: { code: "validation", message: "minAutomatedGapSeconds must be an integer between 5 and 3600.", details: {} },
      });
    }

    if (
      body.minSameLeadGapSeconds !== undefined &&
      (!Number.isInteger(body.minSameLeadGapSeconds) || body.minSameLeadGapSeconds < 5 || body.minSameLeadGapSeconds > 3600)
    ) {
      return reply.code(400).send({
        error: { code: "validation", message: "minSameLeadGapSeconds must be an integer between 5 and 3600.", details: {} },
      });
    }

    const current = await app.db.prepare("SELECT * FROM desk_policy WHERE id = 1").get() as DeskPolicy;
    const automatedGap = body.minAutomatedGapSeconds ?? current.min_automated_gap_seconds;
    const sameLeadGap = body.minSameLeadGapSeconds ?? current.min_same_lead_gap_seconds;

    if (sameLeadGap < automatedGap) {
      return reply.code(400).send({
        error: {
          code: "validation",
          message: "minSameLeadGapSeconds must be at least minAutomatedGapSeconds.",
          details: {},
        },
      });
    }

    if (
      body.aiHourlyCap !== undefined &&
      (!Number.isInteger(body.aiHourlyCap) || body.aiHourlyCap < 1 || body.aiHourlyCap > 100)
    ) {
      return reply.code(400).send({
        error: { code: "validation", message: "aiHourlyCap must be an integer between 1 and 100.", details: {} },
      });
    }

    if (
      body.maxCatchupAgeSeconds !== undefined &&
      (!Number.isInteger(body.maxCatchupAgeSeconds) || body.maxCatchupAgeSeconds < 300 || body.maxCatchupAgeSeconds > 86400)
    ) {
      return reply.code(400).send({
        error: { code: "validation", message: "maxCatchupAgeSeconds must be between 300 and 86400.", details: {} },
      });
    }

    const now = Date.now();
    await app.db.prepare(`
      UPDATE desk_policy
      SET
        quiet_hours_enabled = ?,
        quiet_start = ?,
        quiet_end = ?,
        daily_automated_cap = ?,
        daily_manual_cap = ?,
        min_automated_gap_seconds = ?,
        min_same_lead_gap_seconds = ?,
        ai_hourly_cap = ?,
        max_catchup_age_seconds = ?,
        opt_out_keywords = ?,
        opt_in_keywords = ?,
        stop_sequence_on_reply = ?,
        default_inbound_source = ?,
        name_fallback = ?,
        automation_rules_paused = ?,
        closed_weekdays = ?,
        closed_dates = ?,
        updated_at = ?
      WHERE id = 1
    `).run(
      body.quietHoursEnabled !== undefined ? (body.quietHoursEnabled ? 1 : 0) : current.quiet_hours_enabled,
      body.quietStart ?? current.quiet_start,
      body.quietEnd ?? current.quiet_end,
      body.dailyAutomatedCap ?? current.daily_automated_cap,
      body.dailyManualCap ?? current.daily_manual_cap,
      automatedGap,
      sameLeadGap,
      body.aiHourlyCap ?? current.ai_hourly_cap,
      body.maxCatchupAgeSeconds ?? current.max_catchup_age_seconds,
      optOutKeywords ?? (current.opt_out_keywords || DEFAULT_OPT_OUT_KEYWORDS.join(",")),
      optInKeywords ?? current.opt_in_keywords ?? DEFAULT_OPT_IN_KEYWORDS.join(","),
      body.stopSequenceOnReply !== undefined ? (body.stopSequenceOnReply ? 1 : 0) : (current.stop_sequence_on_reply ?? 1),
      defaultInboundSource !== undefined ? defaultInboundSource : current.default_inbound_source ?? null,
      nameFallback ?? current.name_fallback ?? DEFAULT_NAME_FALLBACK,
      body.automationRulesPaused !== undefined ? (body.automationRulesPaused ? 1 : 0) : current.automation_rules_paused ?? 0,
      closedWeekdays ?? current.closed_weekdays ?? "",
      closedDates ?? current.closed_dates ?? "",
      now
    );

    const updated = await app.db.prepare("SELECT * FROM desk_policy WHERE id = 1").get() as DeskPolicy;
    // W1: days off (or quiet hours) changed -> drips already queued for a day now off move to the
    // next open working minute, so they don't sit on Sunday and expire in the catch-up sweep.
    let dripsRetimed = 0;
    if (
      (updated.closed_weekdays ?? "") !== (current.closed_weekdays ?? "") ||
      (updated.closed_dates ?? "") !== (current.closed_dates ?? "") ||
      updated.quiet_hours_enabled !== current.quiet_hours_enabled ||
      updated.quiet_start !== current.quiet_start ||
      updated.quiet_end !== current.quiet_end
    ) {
      const operator = await app.db.prepare("SELECT timezone FROM operator LIMIT 1").get() as { timezone: string } | undefined;
      dripsRetimed = await retimeQueuedDrips(app.db, updated, operator?.timezone || "UTC", now);
    }
    return reply.code(200).send({ ...formatPolicy(updated), dripsRetimed });
  });
};
