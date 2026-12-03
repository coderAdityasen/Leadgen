-- Schema Migration 010: duplicate warning + merge for the same person seen as a hidden-number
-- (@lid) lead and a phone lead (grok/bug-fixing N3).
ALTER TABLE lead ADD COLUMN possible_duplicate_of TEXT;
ALTER TABLE lead ADD COLUMN merged_into TEXT;
CREATE INDEX IF NOT EXISTS idx_lead_possible_duplicate ON lead(possible_duplicate_of) WHERE possible_duplicate_of IS NOT NULL;
