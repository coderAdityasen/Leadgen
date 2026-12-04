-- Follow-up reminders (2026-12-04 complaint): "call me after the 7th", "Sunday test drive".
-- When the team should get back to the lead, and what about. NULL = no follow-up planned.
ALTER TABLE lead ADD COLUMN follow_up_at INTEGER;
ALTER TABLE lead ADD COLUMN follow_up_note TEXT;

-- Today's call list and the overdue count read this index, never the whole lead table.
CREATE INDEX IF NOT EXISTS idx_lead_follow_up ON lead(follow_up_at, id)
  WHERE follow_up_at IS NOT NULL AND archived_at IS NULL;
