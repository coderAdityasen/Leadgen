# LeadDesk hardening plan (`grok/bug-fixing`)

This branch fixes the problems found while running LeadDesk as a business with ~10,000 leads,
using a fake WhatsApp network for end-to-end checks. Each phase lands as separate commits on
`grok/bug-fixing` only. Nothing is pushed to `main`; the owner reviews and merges.

Status of every item lives in [CHANGELOG.md](./CHANGELOG.md).

## Principles

* **Server is the source of truth.** Counts, filters, selection and bulk actions run in SQL,
  never on whatever slice the browser happened to load.
* **A human beats automation.** Manual and scheduled messages are claimed before AI replies and
  drips, and a customer reply stops the drip.
* **Consent is sticky.** STOP is honoured even when the message arrives late, and only the
  customer (START) or the operator can undo it.
* **Additive migrations.** Every schema change is a new numbered file in
  `apps/server/migrations/` (tenant DB) or `apps/server/migrations-control/` (control DB), uses
  `ALTER TABLE ... ADD COLUMN` with defaults, and works on SQLite and Turso/libSQL.
* **Tests for every change.** Vitest in `apps/server/tests/` (route + queue + pure helpers), plus
  the fake-WhatsApp e2e smoke (`/workspace/fake-whatsapp/scripts/e2e-smoke.mjs`) for flows
  through the real extension code.

## Problem map

| # | Problem (business view) | Root cause | Phase |
|---|---|---|---|
| 1 | Customer replies STOP, drip keeps sending | `routes/inbound.ts` stores the message, nothing reads it for consent | P1 |
| 2 | Manual send stuck behind capped drip rows | `queue.ts claimNext` looks at the 20 oldest due rows only; when they are all cap-blocked the manual row behind them never gets a turn | P1 |
| 3 | Human replies wait behind the drip backlog | `claimNext` orders FIFO by `due_at` only, no kind priority | P1 |
| 4 | Messages in the first 15 s / older than 120 s lost | `extension/src/page-bridge.ts toInboundObserved` returns `null` for them, server also rejects > 120 s as `stale`; no backfill | P1 |
| 5 | Auto-created leads named "+91…" not the WhatsApp name | inbound wire has no name field; `inbound.ts` names new leads after the phone | P1 |
| 6 | Hidden-number (@lid) contacts become "12345@lid", phone never learnt | display name = raw lid; on later messages only `wa_lid`/`wa_jid` are filled, never `e164` | P1 |
| 6b | (new) Any reply should stop the drip | nothing stops an enrollment on inbound | P1 |
| 7 | No bulk import for 10k leads | no `/leads/import` route; leads created one by one | P2 |
| 8 | Board shows newest 500; counts vs cards mismatch; filters/select-all/bulk act on the partial set | `crm.ts getBoard` `LIMIT 500` across all stages; `LeadsView.tsx` filters in the browser; `runBulk` fires one PATCH per lead in parallel; `buildCards` loads every active enrollment and pending row of the account | P2 |
| 9 | No agents / assignment; everyone shares one owner login | `app_user.role` CHECK allows only `superadmin`/`owner`; `lead` has no owner column; no scoping | P3 |
| 10 | No lead source / campaign / tags; no source report | `lead` table has no such columns; no report route | P4 |
| 11 | Drip greets "Hi +91…" / "Hi WhatsApp contact (hidden number …)"; quick replies sent with literal `{{display_name}}` | `renderStepBody` ignores `name_is_placeholder`; manual/scheduled sends never render tokens | D1 (done) |
| 12 | Same person as hidden-number lead + phone lead, no merge (N3) | lid matches lead A, phone matches lead B | N3 (done) |
| 13 | "Call me after the 7th" lives only in notes: no follow-up date, no today's call list, nothing overdue | `lead` has no follow-up column; no date filter; dashboard has no lead tasks | F1 (done) |

## Phase 1: messaging correctness (done)

**Schema** `migrations/006_messaging_correctness.sql`
* `desk_policy.opt_out_keywords`, `opt_in_keywords` (CSV), `stop_sequence_on_reply` (default 1).
* `lead.do_not_message_reason` (`opt_out_keyword` | `operator`), `do_not_message_at`,
  `wa_contact_name`, `name_is_placeholder` (back-filled for phone/jid/lid-named leads).
* Index `outbound_queue(status, kind, due_at)`.

**Server**
* `src/optOut.ts`: `normalizeForKeyword` (case, punctuation, emoji, spaces), whole-message
  `matchesKeyword`, `applyInboundRules` (one transaction):
  * opt-out keyword: DND on, active enrollment `stopped/opted_out`, every queued or
    needs-approval row of the lead cancelled;
  * opt-in keyword: clears only a keyword opt-out, only with a newer message;
  * any other reply: stops the active enrollment (`replied`) when policy says so, and only if
    the enrollment started before the message (a backfilled old message never kills a new drip).
* `routes/inbound.ts`: accepts late messages up to 7 days (`LEAD_DESK_INBOUND_BACKFILL_MAX_AGE_SECONDS`)
  and stores them; anything > 120 s old is never AI-answered (`ai_reason = stale`). Future-dated
  messages are still rejected. New leads use `contactName`; placeholders are upgraded when a name
  arrives; operator-given names are never overwritten. Matched hidden-number leads learn `e164`
  when WhatsApp reveals the phone (only if no other lead owns it). `last_inbound_at` never moves back.
* `src/queue.ts claimNext`: kinds whose daily cap is used up are filtered in SQL; drip rows of
  paused leads are filtered; order is `manual > scheduled > ai_reply > sequence`, then `due_at`;
  window 50. Returns `cap` (not `empty`) when only capped rows are due.
* `routes/policy.ts`: `optOutKeywords[]`, `optInKeywords[]`, `stopSequenceOnReply` on GET/PUT.
* `crm.ts`: operator DND records reason `operator`; operator rename clears the placeholder flag;
  cards expose `doNotMessageReason`, `waContactName`, `hiddenNumber`.

**Extension / shared**
* `packages/shared/src/inboundGate.ts`: `inboundGate()` returns `emit | buffer | drop`;
  `InboundBuffer` (dedupe by id, capped 500).
* `page-bridge.ts`: buffers instead of dropping during warm-up and SYNCING, flushes every 2 s,
  forwards messages up to 24 h old, and after warm-up (and after SYNCING → MAIN) re-reads up to 30
  unread direct chats × 15 messages via `WPP.chat.list` / `WPP.chat.getMessages`. Sends
  `contactName` (saved name, push name, notifyName for incoming only) and `backfill`.

**Web**: Settings card "Opt-out & Replies"; board badges "Opted out (STOP)" and "Hidden number".

## Phase 2: scale to 10k+ leads (done)

**API**
* `GET /leads/board?stageId=&cursor=&limit=&ai=&auto=&inSequence=&doNotMessage=&q=`
  * per-stage keyset pagination on `(created_at DESC, id DESC)`, `nextCursor` per stage;
  * without `stageId`: first page (default 50) of **every** stage, so no stage is empty just
    because other stages are newer;
  * filters become SQL conditions (`EXISTS` for in-sequence); `stages[].count` and
    `stages[].matching` come from one `GROUP BY stage_id` with the same filters.
* `buildCards` loads enrollments / pending rows `WHERE lead_id IN (page ids)` instead of the
  whole account.
* `POST /leads/bulk` `{ ids?: string[] | filter?: BoardFilter, action: "patch" | "archive" |
  "enroll" | "cancelSequence", patch?, sequenceId? }`: one transaction per chunk of 500, returns
  `{ matched, changed, skipped: [{id, reason}] }`; `filter` = "select all N matching" (Gmail style).
  Hard cap 20,000 per call.
* `POST /leads/import` (JSON rows or `text/csv`): columns `name, phone, email, company, notes,
  stage, source, campaign, tags`; phones normalised with the desk's default country; dedupe on
  E.164 against the DB and inside the file; `dryRun=true` returns the preview; result
  `{ created, duplicates[], invalid[] }`. 10,000 rows per request, chunked transactions.

**Web** (`LeadsView.tsx`): stage columns load page by page ("Load more"); filters are query
params; "Select all N matching" switches bulk actions to the `filter` form; bulk calls go to
`/leads/bulk`; new "Import CSV" dialog with preview.

**Indexes** `lead(stage_id, created_at, id) WHERE archived_at IS NULL`.

**Tests**: 10k-lead seed per test file (SQL insert in one transaction), pagination never skips or
repeats a lead, counts equal SQL truth, bulk is atomic per chunk, import dedupe and invalid rows.

## Phase 3: team (agents, assignment, scoping) (planned, not started)

**Control DB** `migrations-control/002_agents.sql`: rebuild `app_user` CHECK to
`('superadmin', 'owner', 'agent')` (SQLite needs a table copy; done inside one migration with
`PRAGMA foreign_keys` off/on).
**Tenant DB** `011_assignment.sql` (007–010 are taken): `lead.assigned_user_id` (+ index with stage), 
`outbound_queue.sent_by_user_id`, `message_log.sent_by_user_id`, `desk_policy.round_robin_enabled`,
`round_robin_cursor` table.
**API**
* `GET/POST /team`, `POST /team/:id/disable`, invite link via the existing
  `invite_token_hash`/`invite_expires_at` columns, `POST /team/accept-invite`.
* Session carries `role` and `userId`; `requireOperatorSession` returns them.
* Scoping helper `leadScope(session)` adds `l.assigned_user_id = ?` for agents to `getBoard`,
  `/leads`, `/leads/:id`, `/messages`, `/leads/:id/send`, extension CRM routes. Owners see all.
* `POST /leads/assign {ids|filter, userId}` (owner only); round-robin among active agents for
  leads created by inbound / extension / import when enabled.
* `sent_by_user_id` stamped on manual / scheduled sends; shown as "sent by Imran".
**Web**: Settings → Team; owner avatar on cards; "Assigned to" filter; "My leads" default for agents.

## Phase 4: lead source, campaign, tags, source report (done)

**Schema** `008_lead_source.sql`: `lead.source`, `lead.campaign`, index `(source, stage_id)`;
`lead_tag(lead_id, tag)` PK both; `lead_source_option(id, name, position)` seeded with
`WhatsApp – direct, Meta ads, Google ads, Justdial, IndiaMART, Referral, Walk-in, Website`;
`desk_policy.default_inbound_source`.
**API**: `source`, `campaign`, `tags[]` on `POST/PATCH /leads`, `createLeadFromContact`, import,
bulk patch (add/remove tags); board filters `source`, `campaign`, `tag`; `GET/PUT
/lead-sources`; `GET /reports/sources?from=&to=` → per source: total, per-stage counts, won %,
first-reply rate (from `message_log`).
**Web**: Source dropdown + campaign + tags on Add Lead / lead detail / WhatsApp panel; filters;
Reports → Sources table.

## D1 personalisation and N3 merge (done, 2026-12-03)

* `src/template.ts` renders `{{display_name}}` / `{{first_name}}` for sequences, manual and
  scheduled sends; placeholder names use `desk_policy.name_fallback` (migration `009`).
* `src/merge.ts` + `POST /leads/:id/merge`, `POST /leads/:id/dismiss-duplicate`; inbound sets
  `lead.possible_duplicate_of` (migration `010`). P3 scoping must include the merge route
  (owner only, or both leads assigned to the agent).

## Automation rules (done, 2026-12-03)

Full design and as-built notes: `AUTOMATION.md`.

* **Outbox:** hooks in `crm.updateLead`, `createLeadFromContact`, `POST /leads`, inbound, import
  (opt-in) and the no-reply sweep write `automation_event` rows in the same transaction as the
  change, only when an enabled rule listens. `scheduleDrain` processes them after the request;
  `automationTick` (60 s sweep) closes due no-reply waits, drains leftovers and prunes.
* **Planner** (`planActions`, pure): first matching rule wins; guards; move and/or enroll through
  the existing `updateLead` / `enrollLeadInSequence` (quiet hours, caps, opt-out unchanged).
* **Queue:** `claim_priority` overrides the kind lane; only the Welcome first step uses it (2).
* **Reply detection:** `onCustomerMessage` (60 s clock tolerance, N9) marks `replied_at`, ends a
  waiting enrollment and emits "lead replied" when the customer answers our last message.
* **P3 (agents) must scope:** rules are owner-only; the run log and backfill touch all leads.

## F1 follow-up reminders (done, 2026-12-04)

* Migration `013_follow_up.sql`: `lead.follow_up_at`, `follow_up_note`, partial index on
  `(follow_up_at, id)` for live leads.
* `src/followUp.ts` (parsing, scopes, desk-timezone "today", counts, cursor); `updateLead`,
  `POST /leads`, board/bulk filter `followUp`, `GET /leads/follow-ups`; merge keeps the earlier.
* **P3 must scope:** `GET /leads/follow-ups` and the `followUp` filter become "my follow-ups" for
  agents (add `leadScope` there too); round-robin should not move a lead with a follow-up set by
  another agent without telling them.

## Schema drift repair and live fixes N11–N15 (done, 2026-12-04)

* `runMigrations` still applies numbered files once (version table), then `repairSchemaDrift`
  (`src/schemaRepair.ts`) makes the database match what the files define: missing tables,
  columns and indexes are added (add-only, idempotent, logged as `desk.schema.repaired`, shown in
  `/status.schemaRepair`). A recorded version is no longer proof that its SQL ran.
* Rule for future migrations: keep every `ALTER TABLE … ADD COLUMN` on one statement with a
  constant default (the repair copies that text); put data backfills that must follow a column in
  `BACKFILLS` in `schemaRepair.ts`.
* Inbound never depends on optional desk_policy columns (`SELECT *` + defaults; rule errors are
  logged, the message is still stored). Opt-out keywords fall back to the defaults when empty.
* Sequences with enrollments: steps are edited in place (stable step ids), appended, or removed
  only when unreached; queued unsent rows of an edited step are re-rendered.
* Templates: honorific-aware fallback greeting; `[…]` fill-ins reported as warnings everywhere a
  sequence is saved or started by a rule.
* A STOP is not a reply for automation (`lead_replied` is not emitted for an opt-out message).

## Inbound echo guard, media placeholders, ended sequences N16–N18 (done, 2026-12-06)

* Inbound order in `routes/inbound.ts`: validate → `sanitizeMessageBody` (base64 → "📷 Photo",
  clamp 4096) → dedupe by WhatsApp id → `fromMe` (flag or `true_` id) → read-only lead lookup +
  `findOutboundEcho` (our send coming back = outbound log row, stop) → lead resolution →
  ONE transaction: insert inbound row (`ai_state` NULL) + `applyInboundRules` + `onCustomerMessage`
  → AI decision updates that row. Rules never run for a message that is not stored.
* Shared helpers: `packages/shared/src/media.ts` (`describeWaMessage`, `sanitizeMessageBody`,
  `displayMessageBody`), `enrollment.ts` (`enrollmentSummaryText`).
* Lead cards carry `lastEnrollment` (newest ended enrollment when none is active);
  `GET /enrollments` returns `stopReason` / `summary`. `startAtStep` re-enrolls at a later step.

## E1 lead CSV export (done, 2026-12-07)

* `src/leadExport.ts` + `GET /leads/export`: board filters (`filterConditions`) + `merged_into IS NULL`,
  keyset pages of 1,000 on `(created_at, id)`, cap 50,000, import-compatible headers, desk-timezone
  dates, BOM, formula guard. Web "Export CSV" on the Leads page.
* **P3 must scope:** agents export only their leads (`leadScope`), or export becomes owner-only.

## R1 archived lead comes back (done, 2026-12-08)

* `src/leadRestore.ts`: `reopenArchivedOnMessage` (inbound transaction, after opt-out/opt-in rules;
  not for STOP, do-not-message, merged, or messages older than `archived_at`; follow-up due now
  with a "Came back" note) and `restoreLead` (`POST /leads/:id/restore`, bulk `restore`).
* `POST /leads` 409 and import duplicates say when the existing lead is archived.
* **P3 must scope:** restore / 409 `leadId` respect `leadScope`.

## S1 phone search (done, 2026-12-09)

* `crm.ts` `phoneSearchDigits` / `phoneSearchCondition`: typed digits minus leading zeros
  ("098290 12345", "0091 …"), matched with `EXISTS` over all of the lead's `phone_identity` rows
  (second numbers, merged numbers). Shared by `filterConditions` and `GET /leads`.
* Duplicate-number 409s (`POST /leads`, `POST /leads/:id/phones`) name the lead and return `leadId`.
* **P3 must scope:** search and 409 details respect `leadScope`.

## K1 stage delete (done, 2026-12-10)

* `src/stageDelete.ts`: `stageUsage` + `deleteStage` (`GET /stages/:id/usage`, `DELETE /stages/:id`).
  Leads (incl. archived) move to the chosen stage in one transaction without `stage_entered`
  events; rules using the stage are disabled (`stage_deleted`); positions compacted; last stage kept.
* Stage names are unique per account (case / spaces ignored), checked in the routes (no DB constraint,
  so live accounts with old duplicates still open).
* **P3:** stage delete / rename stays owner-only when agents arrive.

## PD1 phone delete (done, 2026-12-11)

* `DELETE /phones/:phoneId`: refuse the lead's last number (409 `last_phone`); if the primary is
  deleted and another number remains, promote the oldest remaining E.164 (else the oldest remaining).
* **P3 must scope:** phone delete respects `leadScope`.

## NC1 lead notes from two screens (done, 2026-12-14)

* Optimistic check on notes only: clients send `notesBase`; `updateLead` merges inside the write
  transaction (`leadNotes.ts` `mergeNotes`): unchanged → save, both appended → theirs + ours,
  overlap → 409 `notes_conflict` (`details.currentNotes`) or `keep_both` (panel) under a marker.
* Without `notesBase` the old replace behaviour is kept (API clients, import, merge).
* Not a notes history/timeline: one text field still; a per-note activity log stays a possible
  later step (would also need Phase 3 "who wrote it").

## U1 import updates existing leads (done, 2026-12-15)

* `POST /leads/import` takes `existing: "skip" | "update"` (default `skip`, old behaviour) and
  `runStageRules` (opt-in, like `runNewLeadRules`). Planning is pure (`importUpdate.ts`
  `planLeadUpdate`); writes go in 500-row transactions (`applyLeadUpdate`).
* Fill-only: name only while `name_is_placeholder`, email / company / source / campaign only when
  blank; different values are reported as `kept`, never overwritten. Tags are added (20 cap),
  notes appended once (10,000 cap), stage moved only when the row names a known stage.
* Archived and merged leads are not edited (archived ones stay in the restore offer). Two rows
  for two numbers of one lead fold into one update.
* Unknown stage names are reported (`unknownStageCount/Names`, per-row list) instead of silently
  landing in the default stage.
* Not done: per-column "overwrite" choice, clearing fields from a sheet, do-not-message column.

## W1 drip days off (done, 2026-12-16)

* `desk_policy.closed_weekdays` / `closed_dates` (migration 016). Applies to `kind = 'sequence'`
  rows only; the single gate is `dripDays.ts` `nextDripOpen` (enroll, next step, claim, re-time on
  policy save). Quiet hours keep applying on working days.
* Not done: per-sequence "also on days off" switch, holiday calendar import, backlog-days estimate
  that skips days off.

## MO1 manual outgoing messages and SR1 per-sequence stop on reply (done, 2026-12-17)

* Inbound (routes/inbound.ts): after fromMe and the contact lookup, fromMe && !knownLeadId
  returns stored: false, reason: "outbound_unknown_contact" before lead resolution. Only
  messages from the other person create leads.
* sequence.stop_on_reply (migration 017, nullable; schema repair adds it on drifted databases).
  optOut.ts stopLeadAutomation walks every active enrollment of the lead; on a reply
  (onlyWhenStopsOnReply) it skips enrollments whose effective rule
  (stop_on_reply ?? desk_policy.stop_sequence_on_reply ?? 1) is false, and cancels queued rows
  per stopped enrollment. Opt-out keeps stopping all enrollments and cancelling all queued rows.

## RF1 retrying a failed sequence step (done, 2026-12-17)

* `retrySequence.ts` `planSequenceRetry` decides on `POST /outbound/:id/retry`: a sequence row
  whose enrollment is `stopped` / `step_failed` reactivates that enrollment in the same
  transaction as the re-queue, unless the lead replied after the failure (and the sequence stops
  on reply), joined another sequence, or is archived / do-not-message. Other end reasons refuse
  the retry (409 `sequence_ended`).
* The ack path is unchanged: it advances any active enrollment, so a reactivated one continues.
* Not done: Queue page hint when a retry did not resume the sequence; bulk retry.

## PP1 changing a lead's primary number (done, 2026-12-18)

* Queued rows carry a copy of the recipient. `primaryPhone.ts` `retargetPendingToPrimary` moves
  the lead's waiting rows (queued, needs_approval, failed, needs_review) to the new primary
  when `POST /leads/:leadId/phones` adds a primary or `PATCH /phones/:phoneId` makes one primary.
  Claimed rows stay with the sender; finished rows are history. Responses add `queuedRetargeted`.
* Not done: the lead page does not yet show `queuedRetargeted`.

## DS1 disabling a sequence (done, 2026-12-21)

* `sequenceDisable.ts` `stopDisabledSequence` cancels waiting (`queued`, `needs_approval`)
  outbound rows with `last_error = 'sequence_disabled'` and stops active enrollments
  (`stop_reason = 'sequence_disabled'`, `no_reply_due_at = NULL`) inside the `PATCH /sequences/:id`
  transaction when turning a sequence off. Claimed and terminal rows stay untouched.
* Defense-in-depth checks `sequence.enabled` in `queue.ts` `claimNext()`,
  `routes/extensionOutbound.ts` ack, and `retrySequence.ts` `planSequenceRetry()` (refuses with
  409 `sequence_disabled`). Sequence list/detail/patch include `activeEnrollments`.

## Test plan

| Layer | How |
|---|---|
| Pure helpers | Vitest (`optOut`, `inboundGate`, phone/name helpers, import parser, automation planner / cycle check) |
| Routes + SQL | Vitest with in-memory SQLite through `buildApp` + `app.inject` |
| libSQL | `npm run test:libsql` (same suite against the libSQL engine) |
| Types / build | `npm run typecheck`, `npm run build` |
| End to end | fake WhatsApp + real extension bundles: `node scripts/e2e-smoke.mjs` with `LEAD_DESK_HARNESS` pointing at a worktree of this branch (the fake wa-js shim is applied only in that worktree, never committed) |
| Load | `scripts/load-scenario.mjs` (100+ bot customers, STOP and reply rates) |
