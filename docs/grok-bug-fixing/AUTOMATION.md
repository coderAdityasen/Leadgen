# LeadDesk — Automation Rules (corrected design spec)

Reviewed 3 December 2026 (Asia/Calcutta) against `coderAdityasen/Leadgen` at `981d20d` (`main` and local `grok/bug-fixing` are the same commit; PRs #1 and #2 are already merged). Started as a review of Claude’s design spec; approved by Aditya on 3 Dec 2026 and built on `grok/bug-fixing`. See “As built” below for where the build differs from the plan.

The product idea in Claude’s spec is right and should be built. The four triggers, first-match-wins rules, “don’t silently touch old leads,” and the starter templates for the coaching desk are sound. What follows corrects every guess that does not match the repo, fills gaps the spec does not mention, and states the cap decision clearly.


## As built (differences from the plan below)

* **Invisible with zero rules.** An event row is written only when an enabled rule listens for
  that event type (and stage / sequence). A desk with no rules writes nothing and behaves exactly
  as before.
* **No-reply wait only when it matters.** The last step keeps the enrollment `active` (wait
  window) only when an enabled "finished with no reply" rule watches that sequence (or any
  sequence). Otherwise it completes at once, as before. `last_step_sent_at` is always recorded.
* **Stop reasons:** a finished-and-waiting enrollment closed by a new enrollment is `superseded`;
  a running one stopped by a rule set to "Stop it, start this one" is `replaced`; the wait ending
  is `completed` / `no_reply`; a reply during the wait is `replied`.
* **Event order** uses SQLite `rowid` (insert order), because ULIDs made in the same millisecond
  are not ordered.
* **Drain:** right after the request (`scheduleDrain`, one at a time per account DB) and in the
  60 s sweep (`automationTick` in `runSweeps`). Each event is claimed and processed in one
  transaction, so overlapping drains are safe; a failing event is retried and marked `failed`
  after 5 attempts.
* **Welcome priority:** `claim_priority = 2` on the first step of a sequence started by a
  "new lead" rule (same lane as AI replies, ahead of drip). The row stays `kind = 'sequence'`:
  it counts toward the daily automated cap and rolls to tomorrow when the cap is full.
* **Code:** `apps/server/src/automation.ts` (emit, planner, drain, sweep, inbound helper),
  `apps/server/src/automationRules.ts` (parse, validate, cycle check, storage),
  `apps/server/src/routes/automation.ts` (API), migration `011_automation_rules.sql`.
* **Reply clock tolerance:** WhatsApp times are whole seconds on WhatsApp's clock; a message up to
  60 s older than our ack still counts as a reply (found by the fake-WhatsApp e2e).
* **Backfill** ("Apply to existing leads") targets only that rule, even if a rule above it would
  match first; it refuses a rule that is off, and caps at 20,000 leads. Preview returns the cap so
  the page can say how many days the first messages take.
* **Backlog warning** (`/status` → `automation.backlogWarning`): automated messages queued for the
  next 3 days need more than 3 days of the daily cap. Shown with or without rules.
* **Run log** is kept 180 days (migration `012` adds its time index); done events 7 days.
* **Web:** `/automations` (`AutomationsView.tsx`, `automationRules.ts`), plus Sequences, Leads
  (bulk "Move only"), Import, Settings, Lead page and Dashboard wiring.


---

## 1. What is already in the code (do not reinvent)

LeadDesk already sends, caps, stops and records messages. The missing piece is only the decision layer: which sequence a lead should be in, and which stage it should sit in, without someone opening the board.

Already exists and must be reused:

| Thing | Where it actually lives |
|---|---|
| One active enrollment per lead (partial unique index) | `sequence_enrollment(lead_id) WHERE status = 'active'` in `apps/server/migrations/001_init.sql` |
| Enroll (idempotency key, quiet-hours deferral, first step queued as `kind = 'sequence'`) | `enrollLeadInSequence` in `apps/server/src/routes/sequences.ts` |
| Cancel / stop enrollment + queued rows | `cancelActiveEnrollment` (`crm.ts`), `stopLeadAutomation` (`optOut.ts`), `stopEnrollmentForDeadRow` (`queue.ts`) |
| STOP / opt-in keywords, `do_not_message`, “reply stops the drip” (`stop_sequence_on_reply`, default on) | `optOut.ts`, `routes/inbound.ts`, `desk_policy` columns from migration `006` |
| Claim priority: manual > scheduled > AI reply > drip | `KIND_PRIORITY` in `queue.ts` |
| Daily automated cap (default **80**) and manual cap (200); when the automated cap is hit, **sequence rows roll to tomorrow**, **AI replies are cancelled** | `claimNext` in `queue.ts`; N5 fix in `4e3a166` |
| Quiet hours, min gaps, catch-up window (6 h) | `desk_policy` + `policy.ts` |
| `last_inbound_at` / `last_outbound_at` on `lead` (integer ms) | `001_init.sql` — **do not add these columns again** |
| `stop_reason` on `sequence_enrollment` (and `status`, `stopped_at`) | `001_init.sql` — **do not add a second `end_reason` column** |
| Last step sent → enrollment marked `completed` immediately | `apps/server/src/routes/extensionOutbound.ts` around line 235 |
| Per-tenant 60 s sweeper that already walks every account DB | `runSweeps` in `app.ts`, `sweepExpiredQueueRows` in `sweeper.ts` |
| Nested-safe transactions, both SQLite and libSQL/Turso | `Db.transaction` in `db.ts` (`PRAGMA foreign_keys = ON` on both engines) |
| Bulk patch/archive/enroll/import | `POST /api/v1/leads/bulk`, `POST /api/v1/leads/import` in `routes/bulk.ts` |
| Merge + `possible_duplicate_of` (N3) | `merge.ts`, `POST /api/v1/leads/:leadId/merge`, `POST /api/v1/leads/:leadId/dismiss-duplicate` |
| Source / campaign / tags | migration `008`, `leadSource.ts` |
| Personalisation (`{{first_name}}`, name fallback) already applied to sequence bodies | `renderStepBody` at enroll and at next-step queue time |
| Kill switches for sending / AI | **environment variables** (`LEAD_DESK_SENDING_ENABLED`, `LEAD_DESK_AI_ENABLED`), not a settings table |
| Roles | `app_user.role` is only `'superadmin' \| 'owner'`. There is no agent role yet (Phase 3 is still planned). |

Timestamps in the database are **integer milliseconds**. JSON APIs return **ISO-8601 strings** (`new Date(ms).toISOString()`). IDs are **text ULIDs with a prefix** (`led_…`, `seq_…`, `enr_…`, `stg_new`, …), never integers. Default stages (seeded, ids are stable): `stg_new`, `stg_contacted`, `stg_waiting`, `stg_won`, `stg_lost`.

---

## 2. What Claude got right

- The four triggers and two actions, first-match-wins, once-per-lead by default, depth limit, save-time cycle check, global pause, and “rules never backfill silently.”
- Import of old leads must be opt-in. The first inbound message that *creates* a lead is `lead_created`, not `lead_replied`. Chatty follow-up messages must not emit eight reply events.
- The no-reply wait must start when the **last step is reported sent**, not when it was queued (daily cap can hold a row for days).
- A failed or cancelled last step is not “finished unanswered.”
- `replied_at` should be recorded even if the “reply stops the drip” toggle is off, so a no-reply rule cannot fire after a real reply.
- Skip enroll (not the stage move) when the lead is `do_not_message` / opted out / `automation_paused`. A STOP’d lead who replied can still be moved to Contacted.
- Skip enroll on `possible_duplicate_of`. “Not the same person” (dismiss-duplicate) may re-emit `lead_created`. Merge must not.
- Transactional outbox (write the event in the same transaction as the change) plus a drainer and a sweep, so Render sleeps and restarts do not lose work.
- Starter rules 1–4, and the confirm dialog for bulk moves that would start a sequence.
- Ship in three PRs; with zero rules the engine is a no-op.
- `conditions_json` as a strict object with `stageIds`, `sources`, `createdVia`. Actions as columns, not JSON, so deletes/disables can find dependent rules.
- Partial indexes, prune done events, both drivers, control DB unchanged.
- 48 hours as a *default* no-reply wait, editable per sequence, is a reasonable starting point (clinic 24, property 72).
- Single-lead manual stage changes should fire rules (counsellor marks Demo Attended → Fee reminder).
- Rule edits apply to new events only; leads already mid-sequence are not rewritten.

---

## 3. What Claude got wrong (the important corrections)

### 3.1 IDs are text, not integers

Every `INTEGER PRIMARY KEY` and `z.number().int()` for `lead_id`, `stage_id`, `sequence_id`, `rule_id`, `enrollment_id` is wrong. Use `TEXT PRIMARY KEY` and `generateUlid(...)` from `packages/shared/src/id.ts`. Add new prefixes, for example `rul`, `aev`, `arn`. API bodies use string ids (`"stg_new"`, `"seq_…"`), not `3` or `4`.

### 3.2 Every route is under `/api/v1`, and several paths do not exist

| Spec path | Real path |
|---|---|
| `GET/POST /api/automation-rules` | `GET/POST /api/v1/automation-rules` (new) |
| `PATCH /api/settings` | `GET` and `PUT /api/v1/desk-policy` (add `automationRulesPaused` here) |
| `PATCH /api/sequences/:id` | already `PATCH /api/v1/sequences/:sequenceId` (today: `name`, `enabled` only) |
| `POST /api/leads/bulk` | already `POST /api/v1/leads/bulk` |
| `POST /api/import/commit` | **does not exist.** Import is one route: `POST /api/v1/leads/import` with `dryRun: true` for preview and `dryRun` omitted/false to commit. Add `runNewLeadRules?: boolean` (default **false**) to that body. |

There is no `/api/settings` table or route. Policy lives in `desk_policy` (singleton `id = 1`).

### 3.3 Do not add `end_reason` or re-add `last_*_at`

`sequence_enrollment` already has `status` (`active` / `completed` / `cancelled` / `stopped`), `stopped_at` and `stop_reason` (`replied`, `opted_out`, `do_not_message`, `archived`, `merged`, `cancelled`, `expired`, `step_failed`, …). Reuse them. Add only the new columns:

- `replied_at`, `last_step_sent_at`, `no_reply_due_at`, `source_rule_id`

`lead.last_inbound_at` and `lead.last_outbound_at` already exist. Only add `lead.created_via`.

### 3.4 “Waiting for a reply” fights today’s completion behaviour and the one-active index

Today, when the last step is acked, the enrollment is set to `status = 'completed'` immediately (`extensionOutbound.ts` ~L235), and **no `stop_reason` is stored**. After that, the unique index no longer blocks a second enrollment.

Claude wanted “waiting” to be `no_reply_due_at IS NOT NULL AND end_reason IS NULL` so the status CHECK and the one-active index stay untouched. That only works if the last step **does not** complete yet.

**Correct behaviour:**

1. On last-step ack: set `last_step_sent_at`, and if `replied_at` is null set `no_reply_due_at = sent_at + no_reply_wait_hours`. **Leave `status = 'active'`.** Do not mark `completed` yet.
2. Sweep due waits: `status = 'active' AND no_reply_due_at <= now AND replied_at IS NULL`. Then set `status = 'completed'`, `stop_reason = 'no_reply'`, clear `no_reply_due_at`, and emit `sequence_finished_no_reply`.
3. On a customer reply: always set `replied_at`. If “reply stops the drip” is on, existing `stopLeadAutomation(..., 'replied')` already stops the active enrollment. If the toggle is off and the lead is still mid-sequence, leave it running but clear `no_reply_due_at` so the no-reply rule cannot fire. If the last step had already been sent (waiting), close it as `replied` and do not emit no-reply.
4. A new enroll during the wait (manual, bulk, or a rule with “replace”) must close the waiting enrollment with `stop_reason = 'superseded'` and cancel any leftover queued rows, in the **same** transaction, before inserting the new one. Today `enrollLeadInSequence` returns **409 `already_enrolled`** and never replaces. That helper needs a `replace` (or `supersedeWaiting`) option; do not 409 when the only enrollment is a finished-but-waiting one and the operator starts another sequence.

This *does* use the one-active index on purpose: during the no-reply window the lead is still enrolled, so Fee reminder cannot start until the wait is closed. That is what we want.

### 3.5 Do not put Welcome on the `ai_reply` kind

Claude’s cap suggestion was to queue Welcome step 1 as `ai_reply` so it sits above drip. That is unsafe in this codebase:

- `ai_reply` and `sequence` **share** `daily_automated_cap` (default 80).
- When that cap is hit, **sequence rows are rolled to tomorrow**; **`ai_reply` rows that are already due are cancelled** (`last_error = 'daily_cap'`). Welcome messages would be dropped, not delayed.
- Adding a new `kind` needs a rebuild of `outbound_queue` because of the CHECK constraint in `001_init.sql`. Avoid that.

**Correct approach:** keep `kind = 'sequence'` (so cap roll-over, quiet hours, and gaps stay as they are). Add a nullable column such as `claim_priority INTEGER` (plain `ADD COLUMN`, no rebuild). First step of a sequence started by a `lead_created` rule gets a priority above ordinary drip and at or just above `ai_reply`. `claimNext` already orders by a CASE; extend it to `ORDER BY COALESCE(q.claim_priority, <kind default>) ASC, q.due_at ASC`.

See section 6 for the cap policy decision itself.

### 3.6 `last_outbound_at` is not set when LeadDesk actually sends

The only current writer of `last_outbound_at` (apart from merge) is `POST /api/v1/extension/inbound` when a **fromMe** WhatsApp message is observed. The ack path (`POST /api/v1/extension/outbound/:outboundId/ack`) marks the row `sent` and sets `sent_at`, but **does not** touch `lead.last_outbound_at`.

`lead_replied` (“first inbound after we last messaged this lead”) will be wrong unless ack (and any other successful send) updates `last_outbound_at` with `MAX(...)`, the same way inbound already does. Do this as part of the engine PR, even if it also happens to fix a pre-existing gap.

### 3.7 Several hook assumptions do not match the code

- **No board drag-and-drop.** Stage changes are `PATCH /api/v1/leads/:leadId`, the bulk toolbar “Move to stage…” in `LeadsView.tsx`, or the lead page. The “Move and run rules / Move only” confirm belongs on the bulk toolbar (and a toast on a single-lead move), not a drag dialog.
- **Bulk is not one set-based UPDATE.** `POST /leads/bulk` resolves ids (or a filter, up to 20,000), then runs `updateLead` / enroll in transactions of **500**. A failure mid-request can leave earlier chunks committed. Events must be inserted in the **same chunk transaction** as the stage change. Do not write a test that expects 1,000 stage changes and their events to roll back together.
- **Stages cannot be deleted.** There is no `DELETE /stages`. They can be renamed and reordered. Sequence delete already returns 409 if there is any enrollment history (“disable it instead”). Dependent-rule cleanup must also run when a **sequence is disabled**, not only on a rare delete. Rules should key by stage id (stable even when renamed).
- **Migration runner does not re-run a file.** `runMigrations` in `db.ts` records versions in `schema_migration` and skips applied ones. The next file is `apps/server/migrations/011_automation_rules.sql`. No `pragma_table_info` guards are required. `tests/db.test.ts` currently expects **10** migrations; it will need to expect 11.
- **There is no `clock.now()` helper.** Call sites use `Date.now()`, except `claimNext(db, deviceId, nowMs)` which already takes a clock. Pass `nowMs` into emit / drain / sweep the same way. Vitest fake timers or an injected `now` are enough; do not add a new framework.
- **There is no Zod / TypeBox.** Routes validate by hand. Put shared types in `packages/shared`, validate in the route like everything else.
- **There is already a process-wide tenant sweep every 60 s** (`runSweeps` in `app.ts`). Do not invent “only tick on the extension claim poll so we never loop tenants.” No-reply stage moves (Waiting, etc.) should happen even if WhatsApp is closed; sending still waits for the extension, which is existing behaviour. Piggy-back the no-reply sweep and event drain *also* on `runSweeps`. A claim-poll tick is a fine *extra* for faster Welcome, but not the only driver.
- **`tenantMutex` is unnecessary** if every claim of a pending event is a conditional `UPDATE … WHERE status = 'pending'` inside `Db.transaction` (that helper already serialises transactions per tenant DB). Drain-after-commit and the 60 s sweep *will* overlap; claiming the event row is required even on a single process. If two Render instances appear later, the same claim is what makes it safe.
- **“Created via API” is not a real origin today.** Lead rows are created by: inbound auto-create (`POST /api/v1/extension/inbound`), manual `POST /api/v1/leads`, CSV `POST /api/v1/leads/import`, and the extension side panel `POST /api/v1/extension/crm/leads`. Use `created_via` values `inbound | manual | import | extension`. Map a future public API later; do not pretend it exists.
- **`enrollLeadInSequence` does not check `automation_paused`** (it does check archived, `do_not_message`, no primary phone, disabled/empty sequence, already enrolled). The rule engine must apply the paused/DND/archive/duplicate guards itself, or enroll must be extended. Archived leads and leads with no phone should skip enroll (`no_phone` / `archived`) but may still be moved.
- **Lead detail has no timeline component.** It loads `GET /api/v1/messages?leadId=`. Add a short “Automations” list on that page (from `GET /api/v1/automation-runs?leadId=`), not a new timeline product.
- **Foreign keys are on** for both engines. Still fine not to rely on ON DELETE CASCADE. Claude’s caution is slightly overstated but harmless.
- **Concurrency line “one process per tenant”** is the current hosting shape, not a guarantee. Use event claiming anyway.

### 3.8 Gaps the spec under-specified

- **Idempotency:** drain must claim then apply in one transaction and be safe to retry. `once_per_lead` is backed by an index on applied runs. Backfill twice should queue nothing new. Inbound already dedupes on `wa_message_id`. Enroll already has `idempotency_key`.
- **Archive:** single-lead and bulk archive already cancel sequences with `stop_reason = 'archived'`. Rules must not fire on archived leads (or on leads with `merged_into` set).
- **Merge:** do not emit `lead_created`. Fold or re-point `automation_run` / pending events so once-per-lead still works on the surviving lead. Existing merge already keeps one enrollment and is sticky on DND.
- **Quiet hours and gaps** still apply to rule-queued sequence messages (already done inside enroll). A Welcome created at 22:00 waits until morning. That is correct.
- **Hidden-number (@lid) leads** can be enrolled if they have a primary `phone_identity` (lid is enough; `needs_resolve` is used). Only skip `possible_duplicate`, not “has no E.164.”
- **POST /leads can create a lead with no phone.** Enroll will return `no_phone`. Log that skip; still allow a stage move.
- **Global pause** belongs on `desk_policy` (owner-toggleable), not an env kill switch.
- Adding `claim_priority` and `created_via` and `no_reply_wait_hours` are schema additions the original SQL only partly covered.

---

## 4. Corrected schema (tenant DB only)

File: `apps/server/migrations/011_automation_rules.sql`. Control DB (`migrations-control/`) does not change.

```sql
CREATE TABLE IF NOT EXISTS automation_rule (
  id                  TEXT PRIMARY KEY,
  name                TEXT    NOT NULL,
  enabled             INTEGER NOT NULL DEFAULT 1,
  position            INTEGER NOT NULL DEFAULT 0,
  trigger_type        TEXT    NOT NULL CHECK (trigger_type IN
    ('lead_created','stage_entered','sequence_finished_no_reply','lead_replied')),
  trigger_stage_id    TEXT,          -- stage_entered; real ids like stg_contacted
  trigger_sequence_id TEXT,          -- sequence_finished_no_reply; NULL = any
  conditions_json     TEXT    NOT NULL DEFAULT '{}',
  move_stage_id       TEXT,
  enroll_sequence_id  TEXT,
  if_enrolled         TEXT    NOT NULL DEFAULT 'skip'
                        CHECK (if_enrolled IN ('skip','replace')),
  run_limit           TEXT    NOT NULL DEFAULT 'once_per_lead'
                        CHECK (run_limit IN ('once_per_lead','every_time')),
  disabled_reason     TEXT,          -- stage_missing | sequence_disabled | sequence_deleted
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS automation_rule_by_trigger
  ON automation_rule(trigger_type, position) WHERE enabled = 1;

CREATE TABLE IF NOT EXISTS automation_event (
  id                TEXT PRIMARY KEY,
  type              TEXT    NOT NULL,
  lead_id           TEXT    NOT NULL,
  stage_id          TEXT,
  sequence_id       TEXT,
  enrollment_id     TEXT,
  origin            TEXT    NOT NULL, -- inbound|manual|bulk|import|extension|automation|backfill
  caused_by_rule_id TEXT,
  depth             INTEGER NOT NULL DEFAULT 0,
  status            TEXT    NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','processing','done','failed')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  created_at        INTEGER NOT NULL,
  processed_at      INTEGER
);
CREATE INDEX IF NOT EXISTS automation_event_pending
  ON automation_event(id) WHERE status IN ('pending','processing');
CREATE INDEX IF NOT EXISTS automation_event_prune
  ON automation_event(processed_at) WHERE status = 'done';

CREATE TABLE IF NOT EXISTS automation_run (
  id          TEXT PRIMARY KEY,
  rule_id     TEXT    NOT NULL,
  lead_id     TEXT    NOT NULL,
  event_id    TEXT,
  outcome     TEXT    NOT NULL CHECK (outcome IN ('applied','skipped')),
  skip_reason TEXT,
  detail_json TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS automation_run_once
  ON automation_run(rule_id, lead_id) WHERE outcome = 'applied';
CREATE INDEX IF NOT EXISTS automation_run_rule_time ON automation_run(rule_id, created_at);
CREATE INDEX IF NOT EXISTS automation_run_lead_time ON automation_run(lead_id, created_at);

ALTER TABLE sequence ADD COLUMN no_reply_wait_hours INTEGER NOT NULL DEFAULT 48;

ALTER TABLE sequence_enrollment ADD COLUMN replied_at INTEGER;
ALTER TABLE sequence_enrollment ADD COLUMN last_step_sent_at INTEGER;
ALTER TABLE sequence_enrollment ADD COLUMN no_reply_due_at INTEGER;
ALTER TABLE sequence_enrollment ADD COLUMN source_rule_id TEXT;
CREATE INDEX IF NOT EXISTS sequence_enrollment_no_reply_due
  ON sequence_enrollment(no_reply_due_at)
  WHERE no_reply_due_at IS NOT NULL AND status = 'active';

ALTER TABLE lead ADD COLUMN created_via TEXT;
-- inbound | manual | import | extension; existing rows stay NULL

ALTER TABLE desk_policy ADD COLUMN automation_rules_paused INTEGER NOT NULL DEFAULT 0;

ALTER TABLE outbound_queue ADD COLUMN claim_priority INTEGER;
-- NULL = use the kind default in claimNext. Lower number = sooner.
```

Shared conditions type (TypeScript, not Zod):

```ts
export interface RuleConditions {
  stageIds?: string[];
  sources?: string[];
  createdVia?: Array<"inbound" | "manual" | "import" | "extension">;
}
```

---

## 5. Engine (corrected hook points)

Keep the outbox + drain + sweep shape. Planner stays a pure function and carries most unit tests.

**Emit** inside the existing `db.transaction` at:

- Inbound auto-create of a new lead (`routes/inbound.ts`, the `INSERT INTO lead` path) → `lead_created`, `origin: inbound`, `created_via: inbound`.
- `POST /api/v1/leads` → `lead_created`, `origin: manual`.
- `POST /api/v1/extension/crm/leads` → `lead_created`, `origin: extension`.
- `POST /api/v1/leads/import` when `runNewLeadRules === true` and not `dryRun` → `lead_created`, `origin: import`.
- `updateLead` when `stage_id` actually changes (covers single PATCH, bulk chunks, and a rule’s own move) → `stage_entered`, unless the request (or internal caller) passes `runAutomations: false`.
- Inbound customer message: if `last_outbound_at` is set and is newer than the previous `last_inbound_at`, emit `lead_replied` once. Do this **before** updating `last_inbound_at`. The message that created the lead must not emit `lead_replied`.
- No-reply sweep → `sequence_finished_no_reply`.

**Drain** after commit of the triggering request, and again from `runSweeps`. Claim up to 50 pending events with a conditional update, `processOne` in one transaction: snapshot lead (stage, source, created_via, flags, `possible_duplicate_of`, `merged_into`, archived, active enrollment), `planActions`, apply move then enroll via existing helpers, write `automation_run`, mark event `done`. After 5 throws → `failed`.

**Sweep** (add to `runSweeps` and optionally to the claim route): due no-reply enrollments (LIMIT 200, partial index), drain leftovers, prune `done` events older than 7 days.

**Changes to existing paths:**

- `extensionOutbound` ack: update `lead.last_outbound_at`; on last step, keep enrollment `active` and set the wait columns (section 3.4); on mid-sequence next step, leave today’s queueing as it is (`kind = 'sequence'`).
- `enrollLeadInSequence`: optional replace / supersede-waiting; set `source_rule_id` when a rule started it; set `claim_priority` on the first outbound row when the origin is a `lead_created` rule.
- Sequence disable (and the rare delete): disable dependent rules, set `disabled_reason`, in the same transaction. Confirm dialogs on the web list those rules.
- Inbound: set `replied_at` on the active enrollment; existing STOP / reply-stops-drip stays where it is.

Guards, in order, as in the original spec, plus: skip the whole event if the lead is archived or `merged_into` is set; skip enroll with `possible_duplicate` / `no_phone` / `archived` as appropriate.

Starter rules stay as Claude wrote them (Welcome for WhatsApp + manual, not import; Demo Attended replaces; no-reply of Demo invite only from New/Contacted/Waiting; replied → Contacted from New or Waiting, every time). Pre-fill stage ids `stg_new` / `stg_contacted` / `stg_waiting` when those names still match; leave sequence pickers empty until the owner chooses Welcome / Demo invite / Fee reminder.

---

## 6. Decisions Aditya must make

### 6.1 Cap policy — 200 new enquiries a day vs 80 automated sends a day

This is the decision that matters, and rules cannot invent send capacity. The unofficial WhatsApp Web path (wa-js, one sender lease per desk) is the ban-risk surface. Quiet hours and per-lead / global gaps also limit throughput, not only the daily cap.

Claude’s options, with what the code actually does:

1. **Queue Welcome above drip** (Claude’s suggestion). Good *as a priority*, so a parent who just wrote in is answered before a day-5 drip. **Do not implement it by reusing `kind = 'ai_reply'`** (those rows are cancelled at the cap). Use `claim_priority` on a `sequence` row so excess **rolls to tomorrow** (N5). Trade-off: today’s 80 slots go to new Welcome messages first; mid-funnel drips wait. That is usually the right call for a coaching desk, but it does not stop the backlog growing by ~120 a day.

2. **Give Welcome its own allowance, or stop counting it against the 80.** This raises how many automated WhatsApp messages leave the number each day. That is a ban-risk call, not a logic call. I would **not** uncap Welcome on a single unofficial number.

3. **Raise `daily_automated_cap` for that account.** This is already a Settings field (`desk_policy.daily_automated_cap`, default 80, shown on the dashboard as “automated today / cap”). No engine work required. Safer than a silent second allowance. Still Aditya’s risk to take; a cautious trial (for example 120) with a week of watching is better than jumping to 200.

4. **Multiple WhatsApp numbers.** Not built. The desk has one `sender_lease`. This is closer to the Team / devices work and is a real way to add capacity later, not a v1 switch.

5. **Official WhatsApp Business API.** Not in the product. This is the durable answer for 200+ enquiries a day (throughput, templates, compliance). It is a product change, not a rules-engine change.

6. **Do not auto-enroll all 200.** Starter rule 1 already excludes imports. The owner can also limit Welcome by source, or keep Welcome to one short step and let later steps wait. This reduces volume without raising ban risk.

**Recommendation:**

- Build (1) correctly: Welcome / `lead_created` first steps jump the drip line, still `kind = 'sequence'`, still count toward the 80, still roll to tomorrow, never cancel.
- Show the dashboard backlog warning Claude described (“640 automated messages waiting, at 80/day that’s 8 days”). That warning should ship in the same release as the rules, otherwise the desk will look “broken.”
- Do **not** uncap Welcome on unofficial WhatsApp Web.
- If the coaching client truly has ~200 fresh conversations a day, Aditya should either raise that account’s cap in Settings (eyes open, start below 200) and/or plan official API / extra numbers. The rules engine should not hide that choice.
- Default for new desks stays 80.

### 6.2 Other decisions — I agree with Claude, with one nuance

| Decision | Recommendation |
|---|---|
| Default no-reply wait 48 hours, editable per sequence (1–720) | Yes. |
| Single-lead manual moves fire rules | Yes. Bulk gets “Move and run rules” / “Move only” (`runAutomations: false`). |
| `do_not_message` / STOP blocks enroll, not stage moves | Yes. |
| Rule edits do not rewrite leads mid-sequence | Yes. |
| Manual enroll while a finished sequence is in its no-reply wait | **Supersede the waiting enrollment** (close it, start the new one). Mid-sequence (steps still going) stays 409 unless the caller asks for replace — same as today for operators, “replace” for rules that opt in. |

---

## 7. Corrected API surface

All under `/api/v1`, all behind `requireOperatorSession` (today that is the desk owner; agents do not exist yet). JSON ids are strings; timestamps are ISO-8601.

- `GET/POST /api/v1/automation-rules`
- `PATCH/DELETE /api/v1/automation-rules/:id`
- `POST /api/v1/automation-rules/reorder` body `{ ids: string[] }`
- `POST /api/v1/automation-rules/validate`
- `GET /api/v1/automation-rules/:id/backfill-preview`
- `POST /api/v1/automation-rules/:id/backfill`
- `GET /api/v1/automation-runs` (cursor page, filter `ruleId`, `leadId`, `outcome`)
- `GET` / `PUT /api/v1/desk-policy` — add `automationRulesPaused`
- `PATCH /api/v1/sequences/:sequenceId` — add `noReplyWaitHours` (1–720)
- `POST /api/v1/leads/bulk` — add `runAutomations?: boolean` (default true)
- `POST /api/v1/leads/import` — add `runNewLeadRules?: boolean` (default false)

Create-body example (string ids):

```json
{
  "name": "Demo invite unanswered → Waiting + Fee reminder",
  "trigger": { "type": "sequence_finished_no_reply", "sequenceId": "seq_…" },
  "conditions": { "stageIds": ["stg_new", "stg_contacted", "stg_waiting"] },
  "actions": { "moveStageId": "stg_waiting", "enroll": { "sequenceId": "seq_…", "ifEnrolled": "skip" } },
  "runLimit": "once_per_lead",
  "enabled": true
}
```

Validation and backfill scope stay as Claude wrote them (self-retrigger is a 400; all-`every_time` cycles are a 400; mixed cycles and shadowed rules are warnings; cap warning when 14-day average new leads exceed the automated cap). Backfill only for `lead_created` (last N days, default 7, max 30, never enrolled, no outbound) and `stage_entered` (currently in the trigger stage). The other two triggers have no backfill in v1.

---

## 8. UI (corrected file targets)

- New page `apps/web/src/views/AutomationsView.tsx`, linked from `apps/web/src/App.tsx` **between Sequences and Message log**. Routing is the small in-house router in `apps/web/src/router.tsx` (not React Router).
- Sequence wait field: `apps/web/src/views/SequencesView.tsx`.
- Bulk confirm: the selection toolbar in `apps/web/src/views/LeadsView.tsx` (no drag, no separate bulk dialog).
- Import checkbox: `apps/web/src/components/ImportLeadsModal.tsx`.
- Pause switch: `apps/web/src/views/SettingsView.tsx`, next to the existing policy / kill-switch card. (Sending/AI kill switches are env-driven and read-only in that UI.)
- Lead page runs list: `apps/web/src/views/LeadDetailView.tsx`.
- Dashboard tile + backlog warning: `apps/web/src/views/DashboardView.tsx`, numbers from `GET /api/v1/status` (`apps/server/src/routes/status.ts`, already returns queue size and today’s automated cap usage).
- Stage/sequence “this will turn off rules” copy: `StagesView.tsx` (rename only) and `SequencesView.tsx` (disable / delete).

Sentence-style cards, starter templates, “Needs attention,” and the post-save “N leads already match — apply now?” prompt stay as specified.

---

## 9. Tests (what to change in Claude’s plan)

Keep the planner / validator unit tests and the coaching-story fake-WhatsApp e2e.

Corrections:

- Integration tests already run with `npm test` (better-sqlite3) and `npm run test:libsql`. Follow that, do not invent a new harness.
- Bulk test: events live in the same **500-row chunk** transaction as the stage changes; do not expect a 1,000-row global rollback.
- Last-step ack must leave the enrollment **active** with `no_reply_due_at` set; after advancing time and sweeping, `status = 'completed'` and `stop_reason = 'no_reply'`.
- Assert `last_outbound_at` is updated on ack, otherwise `lead_replied` tests will be flaky.
- `EXPLAIN QUERY PLAN` for the no-reply sweep should use `sequence_enrollment_no_reply_due`.
- New file `apps/server/tests/phase5Automation.test.ts` (or similar). Bump `db.test.ts` migration count from 10 to 11.
- E2E entry point (outside the git repo, on this box): `/workspace/fake-whatsapp/scripts/e2e-smoke.mjs`, with `LEAD_DESK_HARNESS` and `LEAD_DESK_EXT_DIR`. Do not commit harness or `apps/extension/src/fake-wa/` patches.

---

## 10. Size of the build

This is a medium-to-large feature, about the size of Phase 2 + Phase 4 together, because of how many existing paths must be hooked (inbound, enroll, ack, bulk, import, policy, merge, sweeper, claim order) plus a new page.

Suggested three PRs on `grok/bug-fixing` (no push to `main`):

1. **Engine** — migration 011, emit/drain/sweep/planner/validator, hooks, `claim_priority`, enroll replace/waiting, ack `last_outbound_at`, Vitest for planner + integration (including libSQL). Roughly 2–3 days. Invisible with zero rules.
2. **Automations API + page** — routes, rules UI, templates, backfill. Roughly 1–2 days.
3. **Existing screens + e2e** — sequence wait field, bulk confirm, import checkbox, Settings pause, lead-page runs, dashboard backlog, coaching e2e story. Roughly 1–2 days.

Then a one-week pilot with rules 1 and 4 only, as Claude suggested.

About 20–30 files touched, on the order of 20+ new tests. Not blocked on Phase 3 (agents). Blocked only on Aditya’s cap decision (section 6.1) before Welcome is turned on for a 200-enquiry desk.

---

## 11. Files Claude asked for — real paths

These are the repo paths that map to the list at the end of the original spec.

1. **Tenant migrations folder and the migration runner**
   - `apps/server/migrations/` (next file: `011_automation_rules.sql`; current last is `010_lead_merge.sql`)
   - `apps/server/migrations-control/` (control DB; no change for this work)
   - `apps/server/src/db.ts` — `runMigrations`, `openDb`, `DEFAULT_MIGRATIONS_DIR`
   - `apps/server/tests/db.test.ts` — expects 10 applied migrations today

2. **CREATE TABLE for lead, sequence, sequence_enrollment, outbound_queue, message_log and “settings”**
   - All created in `apps/server/migrations/001_init.sql`
   - Later columns: `003_crm_fields.sql`, `006_messaging_correctness.sql` (opt-out, `do_not_message_reason`, names), `008_lead_source.sql`, `009_name_fallback.sql`, `010_lead_merge.sql`
   - There is no `settings` table. Policy is `desk_policy` (same `001` file, plus later ALTERs). AI config is `ai_settings`.

3. **DB adapter and the transaction helper used by `POST /leads/bulk` (both drivers)**
   - `apps/server/src/db.ts` — `Db`, `transaction()` (nested-safe, AsyncLocalStorage), better-sqlite3 and `@libsql/client`
   - `apps/server/src/routes/bulk.ts` — `POST /leads/bulk` (chunks of 500) and `POST /leads/import`
   - `apps/server/src/crm.ts` — `updateLead`, `idsMatching`, `parseBoardFilter`

4. **Enrollment service: enroll, cancel, and where an enrollment is marked complete**
   - Enroll: `enrollLeadInSequence` in `apps/server/src/routes/sequences.ts` (also called from `bulk.ts` and `extensionCrm.ts`)
   - Cancel: `POST /api/v1/enrollments/:enrollmentId/cancel` in `sequences.ts`; `cancelActiveEnrollment` in `crm.ts`
   - Stop on STOP / reply / DND: `stopLeadAutomation` in `apps/server/src/optOut.ts`
   - Stop on dead/expired queue rows: `stopEnrollmentForDeadRow` in `apps/server/src/queue.ts`
   - **Marked complete:** `apps/server/src/routes/extensionOutbound.ts` around line 235 (must change — see 3.4)
   - Merge interaction: `apps/server/src/merge.ts`

5. **Inbound message handler: auto-create, STOP keywords, reply-stops-drip**
   - `apps/server/src/routes/inbound.ts` — `POST /api/v1/extension/inbound`
   - `apps/server/src/optOut.ts` — `applyInboundRules`, `stopLeadAutomation`
   - Side-panel create (not inbound): `createLeadFromContact` in `crm.ts`, route `POST /api/v1/extension/crm/leads` in `extensionCrm.ts`

6. **The route the extension calls to report a send result**
   - `POST /api/v1/extension/outbound/claim`
   - `POST /api/v1/extension/outbound/:outboundId/ack` ← success path (also set `last_outbound_at` and last-step wait here)
   - `POST /api/v1/extension/outbound/:outboundId/fail`
   - `POST /api/v1/extension/outbound/:outboundId/uncertain`
   - File: `apps/server/src/routes/extensionOutbound.ts`

7. **CSV import commit route**
   - `POST /api/v1/leads/import` in `apps/server/src/routes/bulk.ts` (`dryRun` for preview; no separate commit route)
   - Parser: `apps/server/src/csv.ts`
   - UI: `apps/web/src/components/ImportLeadsModal.tsx`

8. **Web router and nav, Sequences editor, board bulk-action UI**
   - `apps/web/src/router.tsx` and `apps/web/src/App.tsx` (nav + route switch)
   - `apps/web/src/views/SequencesView.tsx`
   - `apps/web/src/views/LeadsView.tsx` (bulk toolbar, not a dialog)
   - Also: `LeadDetailView.tsx`, `SettingsView.tsx`, `DashboardView.tsx`, `StagesView.tsx`

9. **Clock / `now()` helper, and the fake WhatsApp harness entry point**
   - No clock module. Use `Date.now()`, or pass `nowMs` as `claimNext` already does. Quiet-hours helpers: `apps/server/src/policy.ts` (`quietHoursCover`, `nextOpenAtOrAfter`, `msUntilLocalMidnight`).
   - Harness (this box, not in the git repo): `/workspace/fake-whatsapp/scripts/e2e-smoke.mjs`
   - Optional test-only extension bits live under `/workspace/leaddesk-e2e` and must not be committed.

**Also needed, not on Claude’s list:** `apps/server/src/app.ts` (register routes, `runSweeps`), `apps/server/src/sweeper.ts`, `apps/server/src/queue.ts` (`claimNext`, `KIND_PRIORITY`), `packages/shared/src/id.ts`, `packages/shared/src/types.ts`, `apps/server/src/routes/policy.ts`, `apps/server/src/routes/status.ts`.

---

## 12. Rollout

Unchanged: three PRs on `grok/bug-fixing`, then a pilot with rules 1 and 4 for a week, then 2 and 3. Do not turn Welcome on for a ~200-enquiry desk until Aditya has chosen a cap policy (section 6.1). The first PR, with zero rules, changes nothing visible and is safe to land first.
