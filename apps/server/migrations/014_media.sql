-- Images sent with sequence steps. Stored in the account's own database (cloud deployments
-- have no persistent disk). Bytes are immutable; a step points at an asset by id.
CREATE TABLE IF NOT EXISTS media_asset (
  id TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  filename TEXT NOT NULL DEFAULT '',
  data BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_asset_sha256 ON media_asset(sha256);

-- The image a step sends with its text (as the caption). NULL = text only.
ALTER TABLE sequence_step ADD COLUMN media_id TEXT;
-- Copied from the step when the message is queued, so the extension knows to send an image.
ALTER TABLE outbound_queue ADD COLUMN media_id TEXT;
-- Copied from the outbound row when it is sent, so the log can show that an image went out.
ALTER TABLE message_log ADD COLUMN media_id TEXT;
