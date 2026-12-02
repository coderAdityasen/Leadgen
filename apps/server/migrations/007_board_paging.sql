-- Schema Migration 007: per-stage keyset paging of the leads board (grok/bug-fixing Phase 2).
-- The board pages each stage newest first on (created_at, id).
CREATE INDEX IF NOT EXISTS idx_lead_stage_created ON lead(stage_id, created_at DESC, id DESC) WHERE archived_at IS NULL;
-- Bulk import dedupe looks up many phones at once (e164 is already unique-indexed);
-- "in sequence" filter: active enrollment by lead (unique partial index exists).
