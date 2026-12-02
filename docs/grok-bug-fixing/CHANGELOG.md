# grok/bug-fixing changelog

Newest first. Status: ✅ done · 🚧 in progress · ⏳ planned.

| Phase | Scope | Status |
|---|---|---|
| P1 | Messaging correctness: STOP/opt-out, reply stops drip, claim priority + cap starvation, bridge buffering/backfill, WhatsApp names, hidden-number contacts | ✅ |
| P2 | Scale: paginated per-stage board, server filters/counts, `POST /leads/bulk`, CSV import | ⏳ |
| P3 | Team: agent role, invites, assignment, round-robin, scoping, sent-by | ⏳ |
| P4 | Lead source / campaign / tags + source report | ⏳ |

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
