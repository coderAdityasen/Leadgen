-- Automation rules (grok/bug-fixing, docs/grok-bug-fixing/AUTOMATION.md).
-- "When <event> -> only if <conditions> -> then move stage and/or start a sequence."
-- Plain ADD COLUMN + new tables only (no table rebuild); works on SQLite and libSQL/Turso.

CREATE TABLE IF NOT EXISTS automation_rule (
  id                  TEXT PRIMARY KEY,
  name                TEXT    NOT NULL,
  enabled             INTEGER NOT NULL DEFAULT 1,
  position            INTEGER NOT NULL DEFAULT 0,
  trigger_type        TEXT    NOT NULL CHECK (trigger_type IN
    ('lead_created','stage_entered','sequence_finished_no_reply','lead_replied')),
  trigger_stage_id    TEXT,
  trigger_sequence_id TEXT,
  conditions_json     TEXT    NOT NULL DEFAULT '{}',
  move_stage_id       TEXT,
  enroll_sequence_id  TEXT,
  if_enrolled         TEXT    NOT NULL DEFAULT 'skip' CHECK (if_enrolled IN ('skip','replace')),
  run_limit           TEXT    NOT NULL DEFAULT 'once_per_lead' CHECK (run_limit IN ('once_per_lead','every_time')),
  disabled_reason     TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS automation_rule_by_trigger ON automation_rule(trigger_type, position) WHERE enabled = 1;

CREATE TABLE IF NOT EXISTS automation_event (
  id                TEXT PRIMARY KEY,
  type              TEXT    NOT NULL,
  lead_id           TEXT    NOT NULL,
  stage_id          TEXT,
  sequence_id       TEXT,
  enrollment_id     TEXT,
  origin            TEXT    NOT NULL,
  caused_by_rule_id TEXT,
  depth             INTEGER NOT NULL DEFAULT 0,
  status            TEXT    NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','failed')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  created_at        INTEGER NOT NULL,
  processed_at      INTEGER
);
CREATE INDEX IF NOT EXISTS automation_event_pending ON automation_event(status) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS automation_event_prune ON automation_event(processed_at) WHERE status = 'done';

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
CREATE INDEX IF NOT EXISTS automation_run_once ON automation_run(rule_id, lead_id) WHERE outcome = 'applied';
CREATE INDEX IF NOT EXISTS automation_run_rule_time ON automation_run(rule_id, created_at);
CREATE INDEX IF NOT EXISTS automation_run_lead_time ON automation_run(lead_id, created_at);

ALTER TABLE sequence ADD COLUMN no_reply_wait_hours INTEGER NOT NULL DEFAULT 48;

ALTER TABLE sequence_enrollment ADD COLUMN replied_at INTEGER;
ALTER TABLE sequence_enrollment ADD COLUMN last_step_sent_at INTEGER;
ALTER TABLE sequence_enrollment ADD COLUMN no_reply_due_at INTEGER;
ALTER TABLE sequence_enrollment ADD COLUMN source_rule_id TEXT;
CREATE INDEX IF NOT EXISTS sequence_enrollment_no_reply_due ON sequence_enrollment(no_reply_due_at)
  WHERE no_reply_due_at IS NOT NULL AND status = 'active';

-- inbound | manual | import | extension (older leads stay NULL)
ALTER TABLE lead ADD COLUMN created_via TEXT;

ALTER TABLE desk_policy ADD COLUMN automation_rules_paused INTEGER NOT NULL DEFAULT 0;

-- Lower = claimed sooner; NULL = the kind's default (manual 0, scheduled 1, ai_reply 2, sequence 3).
ALTER TABLE outbound_queue ADD COLUMN claim_priority INTEGER;
