-- Schema Migration 008: lead source, campaign and tags (grok/bug-fixing Phase 4).
ALTER TABLE lead ADD COLUMN source TEXT;
ALTER TABLE lead ADD COLUMN campaign TEXT;
CREATE INDEX IF NOT EXISTS idx_lead_source_stage ON lead(source, stage_id) WHERE archived_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_lead_campaign ON lead(campaign) WHERE campaign IS NOT NULL;

CREATE TABLE IF NOT EXISTS lead_tag (
  lead_id TEXT NOT NULL REFERENCES lead(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (lead_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_lead_tag_tag ON lead_tag(tag);

-- The desk's editable Source dropdown.
CREATE TABLE IF NOT EXISTS lead_source_option (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  position INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO lead_source_option (id, name, position, created_at) VALUES
  ('src_whatsapp', 'WhatsApp – direct', 0, 0),
  ('src_meta', 'Meta ads', 1, 0),
  ('src_google', 'Google ads', 2, 0),
  ('src_justdial', 'Justdial', 3, 0),
  ('src_indiamart', 'IndiaMART', 4, 0),
  ('src_referral', 'Referral', 5, 0),
  ('src_walkin', 'Walk-in', 6, 0),
  ('src_website', 'Website', 7, 0);

-- Source given to leads LeadDesk creates from an incoming WhatsApp message.
ALTER TABLE desk_policy ADD COLUMN default_inbound_source TEXT DEFAULT 'WhatsApp – direct';
