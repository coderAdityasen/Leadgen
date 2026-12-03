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
