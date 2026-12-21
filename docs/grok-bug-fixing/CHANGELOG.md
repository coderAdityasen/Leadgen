# grok/bug-fixing changelog

Newest first. Status: ✅ done · 🚧 in progress · ⏳ planned.

| Phase | Scope | Status |
|---|---|---|
| P1 | Messaging correctness: STOP/opt-out, reply stops drip, claim priority + cap starvation, bridge buffering/backfill, WhatsApp names, hidden-number contacts | ✅ |
| P2 | Scale: paginated per-stage board, server filters/counts, `POST /leads/bulk`, CSV import | ✅ |
| P3 | Team: agent role, invites, assignment, round-robin, scoping, sent-by | ⏳ (not started) |
| P4 | Lead source / campaign / tags + source report | ✅ |
| D1 | Personalisation: no "Hi +91…" / literal `{{display_name}}` (2026-12-03 complaint) | ✅ |
| N3 | Duplicate hidden-number vs phone lead: warning + merge | ✅ |
| A1–A3 | Automation rules (Claude's spec, corrected in `AUTOMATION.md`): engine, Automations page, existing screens | ✅ |
| F1 | Follow-up reminders: date + note per lead, today's call list, overdue count, board filter (2026-12-04 complaint) | ✅ |
| N11–N15 | Live schema drift heal (Settings 500, STOP/inbound broken), editable in-use sequences, greeting/placeholder fixes, STOP ≠ reply | ✅ |
| N16–N18 | Own message echo ≠ reply (drips stopped on Day 0), photos logged as base64, stopped sequences invisible; re-enroll at a later step | ✅ |
| E1 | Lead CSV export: filtered list out of LeadDesk (2026-12-07 complaint) | ✅ |
| R1 | Archived lead comes back: a new message reopens it, Restore button / route / bulk, duplicate add/import says "archived" (2026-12-08 complaint) | ✅ |
| S1 | Phone search: "098290 12345" / "0091…" found, second numbers on a lead searchable, duplicate-number errors name the lead (2026-12-09 complaint) | ✅ |
| K1 | Delete a pipeline stage (leads move to a chosen stage, rules using it turned off); duplicate stage names refused (2026-12-10 complaint) | ✅ |
| PD1 | Deleting a primary number left the lead with no primary; deleting the only number made the next message a new lead (2026-12-11 complaint) | ✅ |
| NC1 | Lead notes saved from two screens: last save silently wiped the other (WhatsApp panel vs stale lead page); now merged or 409 with a choice (2026-12-14 complaint) | ✅ |
| U1 | CSV import can update leads already in LeadDesk (fill blanks, add tags, append notes, move stage); unknown stage names reported (2026-12-15 complaint) | ✅ |
| W1 | Drip days off: weekly off days + holiday dates; drips move to the next working morning, manual/scheduled/AI replies unaffected (2026-12-16 complaint) | ✅ |
| MO1 / SR1 | Manual outgoing WhatsApp message to a new number no longer creates a lead; per-sequence "Stop sequence when lead replies" (2026-12-17) | ✅ |
| RF1 | Retrying a failed sequence step left the sequence stopped, so later steps never went (2026-12-17 complaint, diagnostic lab) | ✅ |
| PP1 | Changing a lead's primary number left queued drip steps / scheduled reminders on the old number (2026-12-18 complaint, real-estate agency Noida) | ✅ |
| SD1 | Sequence step delay entered in Hours / Days with a toggle; the seconds input is removed (2026-12-19 request) | ✅ |
| DS1 | Disabling a sequence stops active enrollments and cancels waiting messages (2026-12-21) | ✅ |

## 2026-12-21: disabling a sequence stops active enrollments and cancels waiting messages (DS1)

**Bug found (DS1).** Turning a sequence off (`PATCH /api/v1/sequences/:sequenceId` with
`{ enabled: false }`) only disabled automation rules referencing it (`disableRulesForSequence`)
and left all active `sequence_enrollment` rows and waiting `outbound_queue` rows untouched.
In addition, `queue.ts` `claimNext()` never checked `sequence.enabled`, `extensionOutbound.ts`
ack never checked `sequence.enabled` before queueing the next step, `retrySequence.ts`
`planSequenceRetry()` never checked `sequence.enabled`, and `SequencesView.tsx` did not warn
operators that active enrollments would be stopped.

**Solution**
* New `apps/server/src/sequenceDisable.ts` `stopDisabledSequence(db, sequenceId, now)`: cancels
  `queued` and `needs_approval` rows for the sequence's enrollments (`last_error = 'sequence_disabled'`),
  stops active enrollments (`stop_reason = 'sequence_disabled'`, `no_reply_due_at = NULL`), and
  leaves `claimed`, `sent`, `failed`, `needs_review`, `cancelled`, and `expired` rows alone.
* `routes/sequences.ts`: `GET /sequences` and `GET /sequences/:sequenceId` return
  `activeEnrollments`. `PATCH /sequences/:sequenceId` calls `stopDisabledSequence` inside the
  same transaction when turning a sequence off, always returns `activeEnrollments`, and adds
  `stoppedEnrollments` and `cancelledQueued` when disabling.
* Defense-in-depth: `queue.ts` `claimNext()` cancels queued sequence rows of disabled sequences
  with `sequence_disabled` and stops their enrollment; `routes/extensionOutbound.ts` ack stops an
  active enrollment with `sequence_disabled` (clearing `no_reply_due_at`) instead of queueing the
  next step if its sequence is disabled; `retrySequence.ts` `planSequenceRetry()` checks
  `sequence.enabled` before status checks and refuses retries with 409 `sequence_disabled`.
* `apps/web/src/views/SequencesView.tsx`: shows an `{activeEnrollments} active` badge in the
  sequence list, warns about stopping active enrollments and cancelling waiting messages when
  turning a sequence off (alongside any enabled automation rules), and refreshes local state /
  enrollments afterward.

Tests: `apps/server/tests/sequenceDisable.test.ts` (7).

## 2026-12-19: sequence step delay in Hours / Days instead of seconds (SD1)

Request: the sequence step delay should be entered in hours or days with a toggle, and the
seconds option removed.

**Change (web only).** Sequences -> step delay used preset buttons plus a free "sec" number
input. The seconds input is gone. Next to the presets (Immediate, 1 Hour, 4 Hours, 1/2/3 Days)
there is now a "Custom" number field and a two-option **Hours | Days** toggle, for new and
existing steps. 0 is allowed (immediate). Switching the toggle keeps the same delay
(48 hours <-> 2 days). The API field `delaySeconds` is unchanged: hours x 3600, days x 86400,
rounded, clamped to the server limit of 30 days.

Loading an existing step: 0 -> 0 Hours; whole days -> Days; anything else -> Hours
(e.g. an old 30-minute delay shows as 0.5 Hours; saving without editing keeps it exactly).
Labels read "Send immediately on enroll", "Wait 4 hours", "Wait 1.5 hours", "Wait 2 days".

Helpers: `apps/web/src/sequenceDelay.ts`; tests: `apps/server/tests/sequenceDelayWeb.test.ts` (8).

## 2026-12-18: changing a lead's primary number left waiting messages on the old number (PP1)

Complaint (real-estate agency, Noida, ~10,000 leads): a buyer said "this is my father's number,
WhatsApp me on my own number". Staff added the new number and pressed "Make Primary". The lead
page showed the new number as Primary, but the queued drip step and the scheduled site-visit
reminder still went to the father's number. The old number also could not be deleted (409,
"Outbound rows still point at this phone").

**Bug found (PP1).** Every queued message copies its recipient onto the outbound row when it is
queued (phone_id, to_e164, to_jid, needs_resolve). POST /leads/:leadId/phones with primary: true
and PATCH /phones/:phoneId { primary: true } (routes/leads.ts) only flipped is_primary. Rows
still waiting kept the old number, and the sender delivers what is on the row. The next step
queued by the ack does look up the current primary, so only messages already in the queue (drip
steps waiting days, scheduled reminders, cap/quiet-hours holds) went wrong. Reproduced with a
throwaway test before the fix.

**Solution**
* New apps/server/src/primaryPhone.ts retargetPendingToPrimary: moves the lead's rows that are
  queued, needs_approval, failed or needs_review and point at another phone to the current
  primary (phone_id, to_e164, to_jid = wa_lid or wa_jid, needs_resolve when there is no id).
* Called in the same transaction when a number becomes primary: POST /leads/:leadId/phones with
  primary, and PATCH /phones/:phoneId { primary: true } when that phone was not already primary.
  Both responses add queuedRetargeted (count of moved rows).
* Claimed rows are left alone (already with the sender); sent, cancelled and expired rows are
  history. Other leads are untouched.
* Side effect: once waiting rows moved, the old number can be deleted (the delete guard only
  blocks numbers that waiting rows still point at).

Tests: tests/primaryPhoneChange.test.ts (8).

## 2026-12-17: Retry on a failed sequence step did not continue the sequence (RF1)

Complaint (diagnostic lab, Indore, ~10,000 leads/patients, small sales team): step 1 of the
"Report ready / follow-up" sequence failed for some patients (WhatsApp Web could not open the
chat / number not on WhatsApp). Staff fixed the problem and pressed Retry on the Outbound Queue.
The failed step went out, but the later reminders never came.

**Bugs found**
* **RF1a. Retry left the enrollment stopped.** A permanent failure (`routes/extensionOutbound.ts`
  `/fail`, non-transient) marks the row `failed` and stops the enrollment with `step_failed`.
  `POST /outbound/:id/retry` (`routes/outbound.ts`) only set the row back to `queued`. When the
  retried step was acked, the ack only advances an enrollment `WHERE status = 'active'`, so the
  next step was never queued and the sequence stayed "stopped: a message could not be sent".
  Reproduced with a throwaway test before the fix.
* **RF1b. Retry could resend a drip step after the lead replied.** If the lead replied while the
  step was claimed, the reply stopped the enrollment as `replied`; the later permanent failure
  left that reason alone, but Retry still put the step back in the queue.
* **RF1c. Retry ignored a reply that came after the failure.** While stopped, a reply is not
  recorded on the enrollment, so nothing stopped the retried drip step from going.

**Solution**
* New `apps/server/src/retrySequence.ts` `planSequenceRetry`, used by `POST /outbound/:id/retry`
  inside one transaction:
  * enrollment stopped with `step_failed`: re-queue the step and set the enrollment back to
    `active` (stopped_at / stop_reason cleared), so the ack queues the next step as usual.
    Not reactivated when the lead replied after the failure and the sequence (or the desk
    default) stops on reply, or when the lead was put in another sequence since (the retried
    step is still sent, but later steps are not queued; `sequenceResumed: false`).
  * lead archived / do-not-message: 409 `lead_archived` / `do_not_message`, nothing re-queued.
  * enrollment ended for any other reason (`replied`, `opted_out`, `cancelled`, `expired`, ...):
    409 `sequence_ended`, nothing re-queued.
  * response adds `sequenceResumed` (true/false) for sequence rows.
* Manual, scheduled and AI rows retry exactly as before. `needs_review` sequence rows keep their
  still-active enrollment (unchanged).
* Not done: the Queue page does not yet show `sequenceResumed`; bulk retry of all failed steps.

Tests: tests/retryFailedStep.test.ts (9).

## 2026-12-17: manual outgoing messages created leads; stop-on-reply per sequence (MO1, SR1)

Reported by Aditya after setting up and testing: "whatsapp me manually kisi ko bhi message kr raha
hu new number par to vo new lead me add ho raha h, vo nahi chahiye", and a toggle for whether a
sequence stops when the lead replies.

**MO1 manual outgoing message to a new number**
* Before: a message typed by us on WhatsApp (fromMe, or a true_ WhatsApp id) to a number not in
  LeadDesk fell through to lead creation and made a new lead.
* Now: POST /extension/inbound answers 200 { stored: false, reason: "outbound_unknown_contact" }
  and creates no lead, no phone row, no message_log row, no rules / opt-out / AI. Our message to an
  existing lead is logged as outbound as before (echo check unchanged, never stops a sequence). A
  message FROM an unknown person still creates the lead. Server-only: the extension already sends
  fromMe from msg.id.fromMe / the true_ id and the chat jid of the other party, so no rebuild.

**SR1 per-sequence "Stop sequence when lead replies"**
* Migration 017: sequence.stop_on_reply INTEGER nullable. NULL = follow the desk default
  (Settings → "Stop the sequence when the customer replies"), 1 = stop, 0 = keep running.
* Sequence list / get / create / patch return stopOnReply (stored, boolean or null),
  effectiveStopOnReply and deskStopOnReply. POST/PATCH accept true, false or null;
  anything else is 400.
* A normal reply stops only active enrollments whose effective rule is true and cancels only their
  queued / needs-approval rows. A STOP / opt-out keyword still stops every sequence and cancels all
  queued messages.
* Sequences page: checkbox in the create dialog (starts at the desk default; left unchanged it
  stays NULL and keeps following Settings) and on the selected sequence (saves stopOnReply
  true/false). Sequences that keep running show a "Continues on reply" badge in the list.
* Limit: a lead can have only one active enrollment (idx_sequence_enrollment_lead_active), so
  "one lead in two sequences" cannot happen through the API; the stop logic handles several active
  enrollments anyway (tested with the index dropped).

Tests: tests/stopOnReply.test.ts.

## 2026-12-16: drips went out on Sunday and on holidays (W1)

Complaint (CA firm, Indore, ~10,000 leads/clients, 3 staff): the GST/TDS reminder sequence sent
"documents aaj hi bhej dijiye" on Sunday (13 Dec) morning; clients called a closed office and a
regular client (Rakesh Jain) said it looked like spam. The same would happen on 25 Dec and every
other holiday. Quiet hours only had a daily HH:MM window.

**Bugs found**
* **W1a. No weekly off / holidays for drips.** `policy.ts` `quietHoursCover` only checks a daily
  window; `desk_policy` has no day-of-week or date fields. Enrollment (`routes/sequences.ts`
  `enrollLeadInSequence`), next step after ack (`routes/extensionOutbound.ts`) and the claim
  (`queue.ts` `claimNext`) all used it, so a step that fell on Sunday / a holiday went out.
* **W1b (found while building). Rolling past a long quiet window was O(minutes) with a new
  `Intl.DateTimeFormat` per minute** (`nextOpenAtOrAfter` minute loop). Fine per message, but
  re-timing a 10k-row backlog would take minutes; the new `nextDripOpen` jumps straight to the
  quiet end and caches formatters (1,203 rows re-timed in ~0.4 s in tests; same results as the old
  loop, checked across a US DST change).

**Solution**
* Migration 016: `desk_policy.closed_weekdays` ("0" = Sunday … "6") and `closed_dates`
  (YYYY-MM-DD in the desk timezone). `GET/PUT /desk-policy` `closedWeekdays: number[]`,
  `closedDates: string[]` (validated; all 7 days off refused; ≤ 100 dates).
* New `src/dripDays.ts`: `dayOffReason`, `nextDripOpen` (skips days off, then quiet hours, repeats),
  `dripDayStatus`. Sequence rows only: enrollment and next-step due times use `nextDripOpen`;
  `claimNext` moves a due drip found on a day off to the next open working minute (kept queued,
  never expired by this). Manual sends, scheduled messages (time picked by the operator) and AI
  replies to a customer who wrote in are not held.
* Saving new days off / quiet hours re-times already-queued future drips (`src/dripRetime.ts`,
  500-row pages, only moves later); the response has `dripsRetimed`, Settings shows it.
* `/status` `dripDays` (closedToday, reason, reopensAt, upcoming holidays); dashboard note
  "Drip messages are paused: Sunday is your weekly off … They start again Mon, 9:30 am".
* Settings → "Drip Days Off": weekday toggles, holiday date picker / paste list, past holidays hidden.

**Tests:** `tests/dripDaysOff.test.ts` (15: parsing/validation, IST weekday at midnight edges,
Sunday→Monday 09:30, holiday + Sunday chain, claim on Sunday holds drip but sends manual, next step
after ack skips 25–27 Dec, re-time on save (manual/scheduled untouched), 1,203-row paging, /status,
web helpers). `db.test.ts` migration count 15 → 16. Full suite 361 passed + 1 skipped (362);
libSQL 360 + 2 skipped; typecheck and build pass; fake-WhatsApp e2e (this branch's server +
extension) 34 PASS, 0 FAIL, 0 findings.

**Known limits:** removing a holiday does not pull already-moved drips earlier (they go the next
working day); the backlog-days estimate on the dashboard still divides by the daily cap and ignores
days off; no per-sequence override (a sequence that should run on Sundays too).

## 2026-12-15: re-importing the updated sheet changed nothing (U1)

Complaint (rooftop solar installer, Nagpur, ~10,000 leads): the surveyors' Google Sheet was exported
with new tags ("3kw", "subsidy"), emails, survey notes and Stage = "Survey Done" for 2,900 leads
that were already in LeadDesk from the Meta import. The import preview said "2,900 duplicates
skipped", the Import button stayed disabled (0 new leads), and nothing on the board changed. 412
rows with "Survey Pending" (a stage the desk calls "Survey Booked") would have gone silently into
the first stage.

**Bugs found**
* **U1a. Import could only create leads.** `POST /leads/import` (`routes/bulk.ts`) dropped every
  row whose phone was already on a lead (`existing` map → `duplicates`), so a refreshed sheet could
  not add tags, emails, notes or stage changes. The modal (`ImportLeadsModal.tsx`) disabled the
  button when `wouldCreate === 0`.
* **U1b. Unknown stage names were silent.** `stageByName.get(...) ?? defaultStageId` put rows with
  a misspelt / missing stage name into the default stage with no warning.

**Solution**
* `existing: "update"` (modal: "Phones already in LeadDesk: Skip / Update those leads"). New
  `src/importUpdate.ts`: fills the name only if it is still a placeholder, email / company /
  source / campaign only if blank (different values are listed as `kept`, never overwritten), adds
  tags up to 20, appends row notes once (≤ 10,000 chars), moves the stage only when the row names a
  known stage. Archived leads are not edited (restore offer stays); merged leads skipped; two
  numbers of one lead fold into one update. Dry run returns `wouldUpdate`, `unchangedCount`,
  `keptCount`, `updatedRows` (what changes per row).
* Stage moves are quiet unless `runStageRules: true` ("Run stage rules for leads the file moves"),
  which emits `stage_entered` with origin `import`.
* Unknown stage names: `unknownStageCount`, `unknownStageNames`, `unknownStages` (row list) and an
  amber warning in the preview; new leads still go to the chosen default stage, existing leads are
  not moved.
* Button "Import 300 new, update 2,900" / "Update 2,900 leads"; toast says how many were updated
  (`web/src/importUpdate.ts`).

**Tests:** `tests/importUpdate.test.ts` (13, incl. a 10,000-row update in one request). Full suite
346 passed + 1 skipped (347); libSQL 345 + 2 skipped; typecheck and build pass. No send-path change,
so no fake-WhatsApp run.

## 2026-12-14: lead notes overwritten by a stale screen (NC1)

Complaint (dental clinic, Indore, ~10,000 leads): the receptionist typed "wants Saturday 11am, mother
also needs cleaning" in the WhatsApp panel. The doctor had the same lead page open on the dashboard
since morning, added "quoted ₹18,000 aligners" and pressed Save Notes. The receptionist's note was
gone and the Saturday slot was missed.

**Bugs found**
* **NC1a. Last notes save silently wins.** The lead page (`LeadDetailView.tsx` `saveNotes`) and the
  WhatsApp panel (`overlay/panel.ts` notes `commitOn`) both send the whole `notes` text;
  `updateLead` (`crm.ts`) wrote it with no check, so a screen opened earlier replaced newer notes.
* **NC1b. The panel had no way to tell the server what it started from**: `background.ts` passed
  only a fixed list of fields through to `PATCH /extension/crm/leads/:id`.
* **NC1c. Lead page refresh compared against the new value.** `loadLead` ran
  `setNotesText(prev => prev === savedNotesRef.current ? …)` and then set `savedNotesRef` to the new
  server notes; React runs the updater later, so an untouched box kept the old text, showed
  "Unsaved changes", and the next save put the old text back.

**Solution**
* `PATCH /leads/:id` and the panel route accept `notesBase` (the notes text the edit started from)
  and `notesOnConflict` (`reject` default, or `keep_both`). New `src/leadNotes.ts` `mergeNotes`:
  nobody else changed → save; both sides only appended → their text, then ours; same addition
  twice → not repeated; real overlap → 409 `notes_conflict` with `details.currentNotes` (the whole
  save, other fields too, is not applied); `keep_both` → current notes, then ours under
  "[saved at the same time from another screen]"; merged result > 10,000 chars → 409 `notes_too_long`.
  The merge reads the row inside the write transaction. Saves without `notesBase` replace as before
  (API, import, merge).
* Lead page: keeps the text the edit started from (`web/src/leadNotes.ts`), sends it, shows
  "both are kept" after a server merge, and on 409 shows their current notes with
  Keep both / Replace with mine / Discard mine. Typing during an in-flight save is kept.
* WhatsApp panel: sends `notesBase` = the notes it showed and `keep_both`, so nothing typed there is
  lost (field list moved to `extension/src/crmFields.ts`).
* Route failures now pass `details` through (`routes/leads.ts`, `routes/extensionCrm.ts`).

**Tests:** `tests/notesConflict.test.ts` (21). Full suite 333 passed + 1 skipped (334); libSQL 332 + 2 skipped; typecheck and build pass. No send-path change, so no fake-WhatsApp run.

## 2026-12-11: deleting a phone number broke the lead (PD1)

Complaint (wedding planner, Chandigarh): a client had changed her WhatsApp number. The coordinator
added the new number, then deleted the old primary from the lead page. The new number stayed on the
lead but was not primary, so the reminder could not be sent ("Lead has no primary phone"). On another
lead, deleting the only number meant the client's next message opened a fresh lead.

**Bugs found**
* **PD1a. Deleting the primary number did not promote another.** `DELETE /phones/:phoneId`
  (`routes/leads.ts`) removed the row even when `is_primary = 1`. Other numbers stayed
  `is_primary = 0`, and send, schedule and enroll look up `is_primary = 1`.
* **PD1b. The lead's only number could be deleted.** The next inbound from that WhatsApp number
  no longer matched (`findLeadIdByContact`) and created a new lead, splitting the history.

**Solution**
* If the deleted number was primary and others remain, the oldest remaining number that has an
  E.164 (else the oldest remaining) is made primary, in the same transaction.
* The last number on a lead is refused with 409 `last_phone`. Add the replacement first, then delete.
* Still refused when a queued or claimed message points at the number.
* Success now returns 200 `{ deleted, leadId, promotedPhoneId }` instead of 204.
* Lead page confirm text explains the promotion and the last-number rule.

**Tests:** `tests/phoneDelete.test.ts` (5). Full suite 312 passed + 1 skipped (313); libSQL 311 + 2 skipped; typecheck and build pass. No send-path change, so no fake-WhatsApp run.

## 2026-12-10: no way to delete a pipeline stage (K1)

Complaint (packers & movers, Gurugram, ~10,000 leads): the sales team had made "Survey Done" twice and
an old "Waiting" column held ~1,300 stale enquiries. The owner wanted to fold "Waiting" into
"Quote Sent" and remove the duplicate before the Jan shifting season; there was no Delete anywhere.

**Bugs found**
* **K1a. Stages could never be deleted.** `routes/leads.ts` had GET/POST/PATCH `/stages` and
  `PUT /stages/order` only; `StagesView.tsx` had Rename / ↑ / ↓. `lead.stage_id` references
  `stage(id)`, so even a raw delete would fail while any lead (also archived) was in it.
* **K1b. Duplicate stage names were accepted.** `POST /stages` / `PATCH /stages/:id` never checked
  names. Import maps stage *names* to ids (`routes/bulk.ts` `stageByName`: the later stage silently
  wins) and rule / move pickers show two identical entries.

**Solution (`30156f7`)**
* `src/stageDelete.ts`: `stageUsage` (active leads, archived leads, rules using the stage as
  trigger / move-to / "Only if") and `deleteStage` (one transaction): leads move to
  `moveToStageId` (required when any lead is in it, 409 `stage_has_leads` otherwise), active
  leads get `stage_changed_at = now`, no `stage_entered` automation events (cleanup, not a sales
  step: no drip blast), enabled rules using the stage are turned off with
  `disabled_reason = 'stage_deleted'`, positions compacted to 0..n-1. The last stage is never
  deleted (409 `last_stage`) so inbound / import keep a first stage.
* Routes: `GET /stages/:id/usage`, `DELETE /stages/:id` (body `{ moveToStageId }` or `?moveTo=`).
* `POST/PATCH /stages` return 409 `stage_name_taken` for a name already used (case / spaces ignored).
* Web: Delete button on Pipeline Stages with a confirm box (lead + archived counts, rules that will
  be turned off, "Move its leads to" picker), success toast; Automations shows "A stage it uses was
  deleted" under "Needs attention". Rule validation already refuses re-enabling with a missing stage.

**Not changed:** existing duplicate names in live accounts are left as they are (rename or delete one).

**Tests:** `tests/stageDelete.test.ts` (7: empty delete + compaction, 409 then move of active +
archived leads, no automation events, rules turned off and refused re-enable, last stage, 404,
duplicate names, web helpers). Full suite 307 passed + 1 skipped (308); libSQL 306 + 2 skipped;
typecheck and build pass. No messaging change, so no fake-WhatsApp run.

## 2026-12-09: phone search misses "0"-prefixed and second numbers (S1)

Complaint (tour & travel agency, Udaipur, ~10,000 leads): a Char Dham package customer called back
from "098290 12345"; his office number was saved on his lead as a second number. The telecaller
searched both, got "no leads", and "Add lead" answered only "already exists". Customer booked elsewhere.

**Bugs found**
* **S1a. Leading 0 / 00 broke phone search.** `crm.ts` `filterConditions` searched the typed digits
  as-is: "09829012345" is not inside the stored "+919829012345" (same for "0091 …").
* **S1b. Only the primary number was searched.** The board, bulk "select all matching", export
  and the extension board joined `phone_identity p … AND p.is_primary = 1`; numbers added with
  `POST /leads/:id/phones` or kept by a merge (N3) could never be found.
* **S1c. `GET /leads` (paged list) searched the raw text** against `e164` — "98290 12345" with a space
  found nothing.
* **S1d. Duplicate-number errors did not say where the number is.** `POST /leads` 409 had no name;
  `POST /leads/:id/phones` 409 said "already exists" even when the number belonged to another lead
  (and read a `display_name` column it never selected).

**Fix**
* `crm.ts`: `phoneSearchDigits` (digits, leading zeros dropped; bare "0"/"00" kept) and
  `phoneSearchCondition` (`EXISTS` over every `phone_identity` of the lead, indexed by `lead_id`).
  Used by `filterConditions` (board, counts, bulk, export, extension) and `GET /leads`.
* `POST /leads` 409 names the lead; `POST /leads/:id/phones` 409 says "This lead already has that
  number" or names the other lead (merge instead), with `details.leadId`.
* Tests: `tests/phoneSearch.test.ts` (7). Full suite 300 passed / 1 skipped; libsql 299 / 2 skipped.
* **P3 must scope:** phone search stays inside `leadScope` (agents must not find others' leads by
  number); the 409 `leadId` / name should not leak a lead an agent cannot open.

## 2026-12-08: archived lead comes back (R1)

Complaint (fitness studio, Bhopal, ~6,500 leads): ~900 old "Lost" enquiries were archived in
September. Today one of them wrote "Diwali offer chal raha hai? 3 month ka plan chahiye" — nobody
saw it and she joined another gym.

**Bugs found**
* **R1a. A message from an archived lead was hidden.** `routes/inbound.ts` matched the number to the
  archived lead and stored the message there; the board filters `archived_at IS NULL`
  (`crm.ts` `filterConditions`) and the AI skipped it (`skipReason = "archived"`). No alert anywhere.
* **R1b. Archive was one-way.** No route, bulk action or button to un-archive (the lead page just
  hides the Archive button).
* **R1c. Re-adding the person was refused without saying why.** `POST /leads` answered 409 "already
  exists" (no lead id, no hint it was archived); CSV import counted it as a plain duplicate.
* **R1d. Archiving an archived lead again overwrote its archive date** (single-lead route).

**Fix**
* New `src/leadRestore.ts`:
  * `reopenArchivedOnMessage` — runs inside the inbound transaction, after the STOP / opt-in rules.
    A customer message newer than the archive puts the lead back on the board (same lead, history
    kept, old stage kept) and into today's call list: follow-up due now, note
    `Came back after being archived: "<first 120 chars>"` (an earlier follow-up already set is
    kept). Stays archived: STOP messages, do-not-message leads (opted out / blocked; an opt-in
    keyword that clears the opt-out does reopen), merged-away duplicates, backfilled messages
    written before the archive. `leadRow` is re-read so the AI decision no longer says "archived".
  * `restoreLead` — `POST /leads/:id/restore` (`{ restored, lead }`; 409 `merged` with `mergedInto`
    for merged duplicates; 404) and bulk action `restore` on `POST /leads/bulk` (with a filter, set
    `includeArchived: true`).
* `POST /leads` 409 now returns `details: { leadId, archived }` and, for an archived owner,
  "This number belongs to an archived lead ("Name"). Restore that lead instead…".
* `POST /leads/import` preview/result: duplicates carry `archived`, plus `archivedDuplicateCount`
  and `archivedDuplicateIds`.
* Single-lead archive only sets `archived_at` when not already archived (R1d).
* Web: "Restore Lead" button on an archived lead's page; the import preview shows "N of these
  numbers belong to archived leads" with a **Restore N** button (`src/leadRestore.ts` helpers).
* Stopped sequences are not restarted by a restore (re-enroll by hand, `startAtStep` exists).

**Tests:** `tests/archivedComeback.test.ts` (9): message reopens + call list + board + no duplicate
lead; STOP / do-not-message / backfilled keep it archived; follow-up kept vs pulled forward; restore
route (merged 409, 404, idempotent); 409 details on add; import archived duplicates + bulk restore
(ids and filter); helper/note text; re-archive keeps the date; web helpers.

**P3 must scope:** restore and the 409 `leadId` must respect the agent's lead scope.

## 2026-12-07: lead CSV export (E1)

Complaint (interior-design studio, Ahmedabad, ~10k leads): the owner could import 10,000 leads
but could not get any of them out — no export anywhere (`routes/leads.ts`, `routes/bulk.ts` only
read CSV; `backup.ts` is a server-side SQLite copy, not for the owner). He needed the 1,100
"Quotation sent" leads from Meta ads for a telecaller agency and had to copy names off the board
by hand; the board only loads 50 cards per stage, so even a screenshot was partial.

**Fix – `GET /leads/export`** (new `src/leadExport.ts`, route in `routes/leads.ts`):
* Same filters as the board / bulk "select all matching" (`parseBoardFilter` → `filterConditions`):
  search, stage, source, campaign, tag, AI/auto/in-sequence/do-not-message, follow-up, archived.
  Merged-away duplicates are never exported (even with `includeArchived`).
* Columns: `name, phone, email, company, stage, source, campaign, tags, notes, follow_up_at,
  follow_up_note, do_not_message, do_not_message_reason, sequence, last_inbound_at,
  last_outbound_at, created_at, archived`. The first nine use the import header names, so the file
  imports back into LeadDesk (tested round trip). Tags joined with "; ".
* Dates as `YYYY-MM-DD HH:mm` in the desk timezone. UTF-8 with BOM so Excel shows Hindi names.
* Placeholder names ("+91 98…", "WhatsApp contact (hidden number …)") are exported blank;
  hidden-number contacts have an empty phone and are counted in `X-LeadDesk-Export-Without-Phone`.
* CSV injection guard: a cell starting with `= + - @` / tab / CR gets a leading `'` (a customer-typed
  name or note cannot run as a spreadsheet formula); plain phone numbers (`+9198…`) stay as is.
* Read in keyset pages of 1,000 (no single huge query on Turso); cap 50,000 rows, newest first,
  `X-LeadDesk-Export-Truncated: true` when capped. 10,000 leads: ~0.75 s, ~640 KB (in-memory SQLite).
* Headers: `Content-Disposition: attachment; filename="leads-<desk date>.csv"`, `Cache-Control: no-store`,
  `X-LeadDesk-Export-Rows`. Log line has only the row count.
* Web (`src/leadExport.ts`, `LeadsView`): "Export CSV" button next to Import CSV; exports the current
  search + filters (+ the open stage on the stage board); toast with the count, hidden-number note,
  cap warning.

Tests: `leadExport.test.ts` (quoting, formula guard, desk-time dates, filters, archived/merged,
placeholder names, running sequence, 2,500 leads across pages, cap, import round trip, 401),
`leadExportWeb.test.ts`.

Known limits: owner login only until Phase 3 (no per-agent export permission yet); `do_not_message`
is exported but not read back by import; Excel may show long phone numbers in scientific notation
(the text in the file is correct; Google Sheets keeps it).

## 2026-12-06: live message-log fixes (N16–N18)

Found on the live account on 2026-12-06 (read-only): every enrollment that day stopped within
seconds of its Day 0 message, Sarthak was moved to Interested / Hot by "replied" rules, the lead
pages showed no sequence after refresh, and an unsaved number's 7 photos were logged as
"/9j/4AAQSkZJRg…" text.

**N17 – our own message counted as the customer's reply (priority).** The page bridge read
`msg.fromMe`, which wa-js leaves undefined on many models (`msg.id.fromMe` is the reliable flag),
so our own Day 0 send came back to `/extension/inbound` as `fromMe:false`. When that echo beat the
send ack, it was stored as an inbound message, `stop_sequence_on_reply` stopped the drip
("replied") and `lead_replied` rules moved the lead. Also, `applyInboundRules` committed in its own
transaction *before* the message insert, so a stop stuck even when the insert then failed.
* Extension (`page-bridge.ts`, shared `describeWaMessage`): fromMe = `msg.id.fromMe` ||
  `msg.fromMe` || id starts with `true_`; chat jid for our own messages uses `to`, not `from`.
* Server (`routes/inbound.ts`): a WhatsApp id starting `true_` is ours whatever the flag says.
  Before lead resolution (so an echo cannot rename the lead) `findOutboundEcho()` matches the
  lead's queue rows by WhatsApp id (exact, or the same message key under the other
  `true_`/`false_` prefix) or by the same text claimed/sent in the last 10 minutes. An echo is
  logged once as the outbound message (linked to the queue row) or ignored if already logged —
  never as inbound, never through STOP/reply rules. Response `{ echo: true, reason: "outbound_echo" }`.
* The message row, STOP/opt-in/reply-stops-drip rules and the replied handling now commit in one
  transaction; a duplicate/unique conflict or any failure leaves no stop behind (the extension
  retries 5xx). The skip / AI paths update that row instead of inserting.
* Send ack (`extensionOutbound.ts`) links an earlier echo row instead of logging the send twice.
* Not changed: live data. Sarthak / Lakshya stay stopped until re-enrolled by the owner.

**N18 – a stopped sequence disappeared.** The board, the extension card and the lead page showed
only `status = 'active'`, and `/enrollments` did not return `stop_reason`, so a drip stopped by N17
looked like it was never assigned.
* `GET /enrollments`: `stopReason`, `completedAt`, `stepNumber`, `stepsSent`, `totalSteps`, `summary`
  (shared `enrollmentSummaryText`: "Stopped after step 1 of 8 — lead replied", "Opted out — lead
  sent STOP", "Completed — all 3 steps sent", "Cancelled by you", …).
* Lead cards (`crm.ts` → web board, extension board / contact): `lastEnrollment` = newest ended
  enrollment when nothing runs. Migration 015: index `sequence_enrollment(lead_id, started_at)`.
* Web lead page: last-drip box with the reason; board: reason + "Resume at step N"; extension
  panel: reason callout + "Resume at step N"; chat list tag "Sequence stopped".

**Re-enroll helper.** `startAtStep` (1-based) on `POST /sequences/:id/enrollments` and
`POST /extension/crm/leads/:id/enroll`: the chosen step goes out now (quiet hours / caps still
apply), later steps keep their delays; 400 `invalid_step` if the sequence has no such step. Web lead
page: "From step N" select next to Enroll. (Not run on live.)

**N16 – photos logged as base64.** For image / sticker messages wa-js keeps a base64 thumbnail in
`msg.body` (caption separate), and the bridge sent it as the text. Over 4096 characters the server
returned 400, so bigger photos were silently lost.
* Extension: media is sent as type + caption ("📷 Photo Is this in stock?", "🏷️ Sticker",
  "🎤 Voice message", "📄 Document quote.pdf", …) with `mediaType`; long text is clamped, not dropped.
* Server: `sanitizeMessageBody` turns any base64-looking body (`/9j/`, `iVBOR`, `data:…;base64`,
  long mixed-case base64) into the placeholder before the length check; >4096 is clamped, not 400.
  Migration 014: `message_log.media_type` (no backfill of old rows). `GET /messages` returns
  `mediaType` and shows legacy base64 rows as "📷 Photo"; the AI prompt history does the same.
* Web LogView / lead thread render the placeholder for legacy rows.

Tests: `outboundEcho.test.ts` (echo before/after ack, prefix swap, real reply still stops,
typed-on-phone, concurrent duplicate, atomic rollback), `mediaBody.test.ts`,
`enrollmentHistory.test.ts`; fake-WhatsApp e2e: same text echoed back as `fromMe:false` keeps the
drip running, a real reply then stops it with the reason.

Known limits: a customer who pastes our exact text back within 10 minutes is treated as an echo;
old base64 rows are cleaned only when shown (not rewritten).

## 2026-12-04: live-account fixes after the FLOVAX setup (N11–N15)

**N11 – live Settings save 500 / STOP and inbound broken (schema drift).** On the live Render +
Turso account "tata", `PUT /desk-policy` failed with `SQLITE_UNKNOWN: no such column:
opt_out_keywords` and `GET` showed `optOutKeywords: []`, while `/status` said `schemaVersion: 13`
and later columns (008 `default_inbound_source`, 011 `automation_rules_paused`) were there. So
version 6 is recorded in that database's `schema_migration` but 006's SQL never ran there, and
`runMigrations` (`src/db.ts`) trusts the version table only, so nothing ever re-ran or checked it.
The same gap breaks every customer message: `routes/inbound.ts` selected the three columns by
name (500 → the extension retries the message forever and the inbound queue stalls behind it).
(Tested: a fresh Turso-protocol run of 001–013 on libsql-server creates every column, so it is not
the engine; the row for version 6 got there without 006 running.)
* New `src/schemaRepair.ts`, run at the end of every `runMigrations` (account, default and
  control databases): builds the schema the migration files produce (once per process, in-memory
  SQLite), compares it with the database in one query, and adds missing tables, columns (exact
  `ALTER … ADD COLUMN` text from the migration, else rebuilt from type/default) and indexes, plus
  the data backfill that came with a column (006 `name_is_placeholder`). Idempotent, add-only,
  never blocks opening. Logs `desk.schema.repaired` with what it fixed; `/status` returns
  `schemaRepair: { repaired: [...], failed: n }` and `red: ["schema_drift"]` if something could not
  be added.
* `optOut.ts`: `effectiveOptOutKeywords()`: an empty/missing keyword list means the defaults (the
  API never allows an empty list), so STOP / unsubscribe / band karo always work. `GET` and `PUT
  /desk-policy` show and keep the defaults.
* `routes/inbound.ts`: reads `SELECT *` and runs the STOP/reply rules in a try/catch, so a
  missing column can never again turn a customer message into a 500 that is never stored.
* Tests `tests/schemaDrift.test.ts` (fail before, pass after): a tenant with 001–005 and a
  foreign "006" heals (columns, index, backfill, idempotent), Settings save and `/status` work on it,
  and STOP is stored + opts out even with the keyword columns dropped.

**N12 – steps locked forever once one lead was enrolled.** `PUT /sequences/:id/steps` returned
409 `steps_in_use` if any enrollment (even finished) existed, so a typo or "[price list]" could
never be fixed. Now: with enrollments, steps keep their ids and are edited in place (text and
delay), steps can be added at the end, and steps nobody reached can be removed; removing a step a
lead has reached (current step or any queue row) is still 409 with a clear message. Unsent queued
messages of an edited step are re-rendered with the new text (`updatedQueuedMessages`). A delay
change applies from the next step on (already queued rows keep their time).

**N13 – "Namaste there ji".** `renderTemplate` (`src/template.ts`): when the lead has no real
name and the token is followed by ji / sir / madam / bhai / sahab / didi…, the honorific alone is
the greeting: "Namaste {{first_name}} ji" → "Namaste ji", "{{first_name}} ji, …" at a line start →
"Ji, …". Named leads and English "Hi {{first_name}}," ("Hi there,") are unchanged.

**N14 – literal "[placeholder]" text sent with no warning.** `unfilledPlaceholders()` finds
`[…]` fill-ins. Steps in `GET/PUT/PATCH /sequences` carry `placeholders`, responses carry
`warnings`; an enabled rule that starts such a sequence gets a warning on save; the step editor
shows an amber "Still to fill in" box under each affected step and the save message repeats it.
Not a block: the desk may really want brackets.

**N15 – STOP moved the lead to "Interested / Hot".** The STOP opt-out ran, then the same message
emitted `lead_replied`, so "replied → move" rules (FLOVAX: Interested / Hot) moved an opted-out
lead to the hot list. A message that opts out no longer counts as a reply (`routes/inbound.ts`).
Test `tests/stopNotReply.test.ts` (fails before).

Commits: `4e4bd41` (N11), `78caa51` (N12–N14 server), `71f3b1e` (web), `324c701` (N15).

## 2026-12-04: follow-up reminders (F1)

**Complaint (used-car dealership, Lucknow, ~10k leads, 3 salespeople):** buyers say "call me after
salary on the 7th" / "Sunday test drive". LeadDesk had nowhere to put that except free-text notes:
no date on the lead (`migrations/001_init.sql`, `003_crm_fields.sql`), no reminder, no "who do I
call today" list, nothing overdue on the dashboard (`DashboardView.tsx` only shows queue/caps),
and the board filters (`crm.ts filterConditions`) had no date at all. A promised call was missed
and the buyer bought elsewhere.

**Fix**
* Migration `013_follow_up.sql`: `lead.follow_up_at`, `lead.follow_up_note`, partial index
  `idx_lead_follow_up (follow_up_at, id) WHERE follow_up_at IS NOT NULL AND archived_at IS NULL`.
* `src/followUp.ts`: input parsing (ISO with offset or epoch ms; date-only refused; up to 5 years
  ahead / 1 year back; note ≤ 500 chars), scopes `due` (overdue + rest of today) / `overdue` /
  `today` / `upcoming` / `set` / `none`, "today" ends at midnight in the **desk timezone**
  (`operator.timezone`, same clock as the daily cap), counts, keyset cursor.
* `crm.updateLead` (so `PATCH /leads/:id`, the WhatsApp side panel and `POST /leads/bulk` patch
  all get it): `followUpAt`, `followUpNote`; rescheduling keeps the note, `followUpAt: null`
  ("Done") clears both, a note without a time is refused. `POST /leads` accepts both.
* Cards and `GET /leads/:id` return `followUpAt` / `followUpNote`. Board / bulk filter
  `followUp=<scope>` (SQL, counts follow it). New `GET /leads/follow-ups?scope=&limit=&cursor=`:
  soonest first (overdue on top), paged on `(follow_up_at, id)`, with `{overdue, today, upcoming}`.
* Merge (N3) keeps the earlier follow-up of the two leads.
* Web: lead page "Follow-up" card (date-time, note, quick picks In 2 hours / Tomorrow 10 am /
  In 3 days / Next Monday, Done); board chip (red overdue, amber today); Filter → Follow-up;
  dashboard "Follow-ups today" panel (counts + next 8, "Open all N" → `/leads?followUp=due`).

**Not done (next):** follow-up on the WhatsApp side panel UI (API already works there), a
`follow_up` CSV import column, per-agent call lists (needs P3 assignment).

**Tests:** new `tests/followUp.test.ts` (10) and `tests/followUpWeb.test.ts` (3); `db.test.ts`
now expects 13 migrations. Vitest 29 files, 241 passed, 1 skipped (was 228 + 1 skipped); libSQL
run 240 passed, 2 skipped. `npm run typecheck`, `npm run build`: clean. No messaging behaviour
changed, so the fake-WhatsApp e2e was not re-run.

## 2026-12-03: automation rules (approved by Aditya, built in 3 stages)

Spec: `docs/grok-bug-fixing/AUTOMATION.md` (Claude's design, corrected against the code; "As built"
lists where the build differs). Default automated cap stays 80; nothing is uncapped.

### Stage 1 (`164f170`): engine
* Migration `011`: `automation_rule`, `automation_event` (outbox), `automation_run` (log);
  `sequence.no_reply_wait_hours` (48), enrollment `replied_at` / `last_step_sent_at` /
  `no_reply_due_at` / `source_rule_id`, `lead.created_via`, `desk_policy.automation_rules_paused`,
  `outbound_queue.claim_priority`.
* Triggers: new lead (WhatsApp / manual / side panel; import only when ticked), enters a stage,
  sequence finished with no reply, lead replied. First matching rule wins; guards for archived,
  Do not message / STOP, paused lead, possible duplicate, no phone, sequence off, already enrolled,
  once per lead, chain depth 3, global pause.
* Welcome (first step of a "new lead" rule's sequence) gets `claim_priority = 2`: ahead of drip,
  still `kind = 'sequence'`, counts toward the cap, rolls to tomorrow when the cap is full.
* With zero rules nothing is written (no events, no waiting enrollments): the engine is invisible.

### Stage 2 (`b9f4cca`): Automations page
* API: `GET/POST/PATCH/DELETE /automation-rules`, `/reorder`, `/validate` (errors + warnings:
  loops, shadowed rules, new leads a day vs the cap), `/templates` (4 starters filled from this
  desk's stages / sequences), `/:id/backfill-preview` + `/:id/backfill` ("Apply to existing
  leads", same SQL for count and run, only that rule), `GET /automation-runs` (paged log).
* Web `/automations`: rules as sentences, on/off, reorder, stats, "Needs attention" when a
  sequence was turned off, pause banner, templates when empty, side-panel editor with live
  validation, "N leads already match: Apply / Not now" (with how many days the cap needs), run log.

### Stage 3: existing screens + e2e
* Sequences: "Treat as unanswered after [48] hours", "Used by rules", warning before turning off or
  deleting a sequence that rules use, "All sent · waiting for reply" badge.
* Leads: bulk "Move to stage" asks "Move and run rules / Move only" when a rule watches that stage;
  a single move says which rule will run. Import: "Run new-lead rules for these leads" (off).
* Settings: "Pause all automation rules". Lead page: "Automations" history; waiting enrollments
  show the deadline and can be replaced by a manual enroll.
* Dashboard: Automations strip (rules on, actions in 24 h) and a **backlog warning** when the
  automated messages queued for the next 3 days need more than 3 days of the cap (`/status` →
  `automation`). Migration `012`: run-log time index; run log kept 180 days.
* `POST /sequences` accepts `noReplyWaitHours`; `/enrollments` returns `waitingForReplyUntil`.

### New bugs found and fixed
* **N7. Extension ack never set `lead.last_outbound_at`.** Only some send paths updated it, so
  "did the lead reply to us?" could not see LeadDesk's own sends. *Fix (`164f170`):* the ack sets
  it (MAX, never backwards).
* **N8. Same-millisecond ULIDs are not ordered.** Events written in one ms could be processed out of
  order. *Fix (`164f170`):* the drain orders by `rowid`.
* **N9. Fast replies were not seen as replies (e2e).** WhatsApp message times are whole seconds on
  WhatsApp's clock, while `last_outbound_at` is our server time at ack (after the send). A customer
  answering within a second looked "older" than our message, so "Lead replied" never fired.
  *Fix (stage 3):* a message up to 60 s older than our ack still counts; one clearly written before
  our send (offline catch-up) does not. Test: `automationEngine.test.ts` "a fast reply…".
* **N10. Manual enroll was blocked while a lead only waited for a reply.** The lead page hid the
  enroll form for any `active` enrollment. *Fix (stage 3):* waiting enrollments are shown as such
  and a new enroll supersedes them (server already did).
* Noted, not changed: `enrollLeadInSequence` itself ignores `automation_paused`; manual enroll from
  the UI still works on a paused lead. Rules check it.

### Behaviour changes to know
* With a "no reply" rule on a sequence, its finished enrollments stay **active** until the wait
  ends or the lead replies; a manual enroll replaces such a waiting enrollment.
* Welcome messages go ahead of older drip messages but count toward the daily cap.
* Imports never trigger "new lead" rules unless the box is ticked.
* Turning a sequence off (or deleting it) turns off rules that use it ("Needs attention").

### Tests
* Vitest: 27 files, 228 passed, 1 skipped (was 188). libSQL: 227 passed, 2 skipped. New:
  `tests/automationEngine.test.ts` (29), `tests/automationApi.test.ts` (11); `db.test.ts`
  (12 migrations).
* `npm run typecheck`, `npm run build`: clean.
* Fake-WhatsApp e2e: 32 PASS, 0 FAIL, 0 findings. New section 10 (coaching story): Welcome on a new
  WhatsApp enquiry; first message not a reply; STOP-first lead never welcomed; demo invite waits,
  no reply → Waiting + Fee reminder delivered; reply → Contacted, no Fee reminder; `/status` counts.
* UI smoke (headless Chrome, 2,000 seeded leads): Automations page end to end, backfill of 1,840
  leads, backlog warning, bulk "Move only" runs no rule, import checkbox, sequence strip.

## 2026-12-03: personalisation fix (D2C brand complaint), N3 merge, N6

Merged to `main` since last run: PR #1 (`ad45ddb`) with P1, P2, P4 and N1/N2/N4/N5.

### Bug D1: customers greeted as "Hi +919876543210" or "Hi {{display_name}}"

*Found:* `renderStepBody` (`routes/sequences.ts`) put `lead.display_name` into
`{{display_name}}` as-is, so imported leads without a name (`name_is_placeholder = 1`, name =
phone) and hidden-number contacts ("WhatsApp contact (hidden number …1234)") got that string in
the drip. Manual sends and scheduled messages (`routes/outbound.ts`) never filled tokens at all,
so a quick reply inserted on the lead page went out with a literal `{{display_name}}`.

*Fix (`3b9308f`):*
* New `src/template.ts`: `renderTemplate`, `greetingName`, `firstName`, `looksLikePlaceholderName`,
  `invalidTemplateToken`. Placeholder / phone-like / hidden-number names use the desk's greeting
  fallback (default "there"); a leading WhatsApp "~" is stripped.
* New token `{{first_name}}` (first word; "Dr. Anil" keeps the title).
* Migration `009`: `desk_policy.name_fallback`; `nameFallback` on GET/PUT `/desk-policy`
  (1–40 chars); Settings → "Greeting for leads without a name".
* Sequence step 0 (enroll) and later steps (ack) pass the lead row + fallback; manual send-now
  and scheduled messages render tokens when queued and reject unknown tokens (400).
* Web: `{{first_name}}` button in sequence editor, quick replies accept and preview it.

### New bugs found and fixed

* **N6. A sender id ending in `@lid` became a phone number.** `routes/inbound.ts` took
  `senderJid` as a phone jid whatever its suffix, so a hidden-number id like `123456789012345@lid`
  became the "phone" `+123456789012345` (fake E.164 + wa_jid). The current bridge does not send
  that shape, but any other client / future bridge would corrupt leads. *Fix:* `@lid` sender ids
  are treated as lids only.
* **Single-lead archive left `stop_reason` empty** (open minor from P2). *Fix:* sets
  `stop_reason = 'archived'` and `last_error = 'archived'` like bulk archive.

### N3: duplicate hidden-number vs phone lead (`4de5289`)

* Migration `010`: `lead.possible_duplicate_of`, `lead.merged_into`.
* Inbound: when a hidden-number lead's phone / jid is revealed and already belongs to another
  lead, the hidden lead is flagged `possible_duplicate_of` (never auto-merged; phone not stolen).
* `POST /leads/:id/merge {otherLeadId}` (`src/merge.ts`, one transaction): phone rows folded into
  one row (lid + jid + E.164) when compatible, else kept as secondary numbers; messages, queue,
  scheduled, sequence history, tags moved; only one active sequence survives (other cancelled,
  `stop_reason = 'merged'`); empty fields filled, notes appended, real name beats placeholder,
  Do Not Message sticky (queued rows cancelled); the other lead is archived with `merged_into`.
  `POST /leads/:id/dismiss-duplicate` for "not the same person".
* Web: "Possible duplicate" badge on cards; banner on the lead page with Merge / Not the same.

### Tests

* Vitest: 25 files, 188 passed, 1 skipped (was 172). libSQL: 187 passed, 2 skipped. New:
  `tests/personalization.test.ts` (12), `tests/leadMerge.test.ts` (4); `db.test.ts` (10
  migrations), `leads.test.ts` (`{{first_name}}` is now valid).
* `npm run typecheck`, `npm run build`: clean.
* Fake-WhatsApp e2e on this branch's server + extension: 22/22 PASS, 0 findings.

## 2026-12-02: Phase 4 (lead source, campaign, tags)

* Migration `008`: `lead.source`, `lead.campaign`, `lead_tag`, editable `lead_source_option` list
  (seeded: WhatsApp – direct, Meta ads, Google ads, Justdial, IndiaMART, Referral, Walk-in,
  Website), `desk_policy.default_inbound_source`.
* Source must be one of the list (case-insensitive); campaign is free text (≤120); tags are
  lower-cased, max 20 × 40 chars. Works on add lead, lead page, bulk, and CSV import (new
  sources in a CSV are added to the list and reported in the preview).
* Leads LeadDesk creates from WhatsApp get the default source (Settings → Policy & System).
* Board filter by source (incl. "Not set") and tag; chips on cards; bulk "Set source…" and
  "Add tag".
* New **Lead Sources** page: per source or campaign, leads, replied %, count per stage, won %
  (stage named "Won"), date range; and the editable source list with lead counts.
* APIs: `GET/PUT /lead-sources`, `GET /reports/sources?from&to&groupBy=source|campaign&wonStageId`.
* Tests: `tests/phase4Source.test.ts` (7). UI smoke on 2,000 leads: bulk-set 1,840 leads to
  Meta ads, filter shows 1,840, report shows Meta ads 1,840 / Unknown 160 / total 2,000.

## 2026-12-02: Phase 2 (scale)

* Board loads 50 per stage (cursor "Load more"); counts and filters (search, AI, auto,
  sequence, DND, source, tag) run in SQL, so stage counts always match what you can open.
  Index from migration `007`.
* "Select all N in stage" selects the whole server-side match, not just loaded cards.
* `POST /leads/bulk` (ids or filter; patch / archive / start sequence / cancel sequence) runs in
  chunks of 500 inside transactions, up to 20,000 leads, in one request (was one PATCH per lead).
* `POST /leads/import` + "Import CSV" button: up to 10,000 rows, preview (dry run), header
  aliases (name/phone/mobile/whatsapp…), Excel `'+91…` and 10-digit Indian numbers, dedupe within
  the file and against existing leads, stage by name.
* Tests: `tests/phase2Scale.test.ts` (12, seeds 10,200 leads). UI smoke in Chrome: 50 of 1,840
  shown, Load more → 250, "Select all 1840 in Contacted", bulk move "1840 leads updated".

### New bugs found in P2

* **N5. Messages held by the daily cap expired and stopped sequences.** Rows that waited past
  the 6 h catch-up limit because the cap was full were expired and the lead's sequence was
  stopped, so bulk-starting a sequence for more leads than the daily cap silently dropped the
  rest. *Fix (4e3a166):* capped manual / scheduled / sequence rows move to the next open time
  tomorrow; only stale AI replies are cancelled (`daily_cap`).
* N4 (whole-account load in `buildCards`) fixed: card data is loaded only for the page's ids.
* Minor, open: the single-lead archive route does not set `stop_reason` on the stopped
  sequence (bulk archive sets `archived`).

### Tests after P2 + P4

* Vitest: 23 files, 172 passed, 1 skipped (baseline 127). libSQL engine: 171 passed, 2 skipped.
* `npm run typecheck` and `npm run build`: clean.
* Fake-WhatsApp e2e on this branch's extension + server: 22/22 PASS, 0 open findings.

## 2026-12-02: Phase 1

### Bugs fixed

1. **STOP was ignored and the drip kept sending.**
   *Fix:* whole-message opt-out keywords (editable in Settings) turn on Do Not Message, stop the
   sequence and cancel every queued message. START re-subscribes only if the customer opted out
   by keyword. Files: `apps/server/src/optOut.ts`, `routes/inbound.ts`, `routes/policy.ts`,
   migration `006`.
2. **A manual send waited until midnight behind cap-blocked drip rows.**
   *Fix:* `claimNext` filters capped kinds and paused-lead drip rows in SQL and looks at 50 rows.
3. **Human messages queued behind the drip backlog.**
   *Fix:* claim order manual > scheduled > AI reply > drip, then due time.
4. **Messages in the first 15 s after WhatsApp Web loads, while SYNCING, or older than 120 s
   were lost forever.**
   *Fix:* the bridge buffers and flushes them, backfills unread chats after start-up, and the
   server stores late messages (up to 7 days) without ever AI-answering them. A late STOP still
   opts out.
5. **Auto-created leads were named after the phone number.**
   *Fix:* the bridge sends the WhatsApp name; new leads use it; placeholder names are upgraded
   later; names your team typed are never overwritten.
6. **Hidden-number (@lid) contacts were named "12345@lid" and never got a phone.**
   *Fix:* readable "WhatsApp contact (hidden number …1234)" label (or their WhatsApp name),
   "Hidden number" badge, and the phone is filled in when WhatsApp reveals it.

### New bugs found while working (and what was done)

* **N1. A customer reply did not stop the drip** (only STOP was logged before). Fixed in P1:
  any reply stops the active sequence (`stop_reason = replied`), switchable in Settings.
* **N2. Late messages moved `last_inbound_at` backwards.** Fixed: it now only moves forward.
* **N3. Duplicate leads for the same person when a hidden-number lead and a phone lead both
  exist** (lid matches lead A, phone matches lead B; nothing merges them). Open, planned for
  P2 as a "merge leads" action plus a duplicate warning when the phone is learnt.
* **N4. `buildCards` loads every active enrollment and every pending outbound row of the
  account on each board load / card refresh** (`apps/server/src/crm.ts`). Open, fixed in P2
  by scoping those queries to the page's lead ids.

### Tests

* Vitest: 21 files, 152 passed, 1 skipped (was 19 files, 127 passed). libSQL engine run: 151 passed, 2 skipped. New:
  `tests/phase1Messaging.test.ts` (21), `tests/inboundGate.test.ts` (4). Updated: `db.test.ts`
  (6 migrations), `inbound.test.ts` (late messages are stored, not dropped).
* `npm run typecheck`, `npm run build:web`, `npm run build:extension`: clean.
* Fake-WhatsApp e2e (real extension bundles from this branch): 22/22 PASS, every Phase-1
  finding now OK (STOP opts out, reply stops drip, manual send beats 21 capped drip rows,
  early message synced, WhatsApp name used, hidden-number contact readable). Remaining
  finding: no bulk import (P2).
