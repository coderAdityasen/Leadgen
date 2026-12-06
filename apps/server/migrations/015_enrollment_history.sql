-- N18: lead cards show the latest ended sequence (and why it stopped); look it up per lead
-- without scanning every enrollment.
CREATE INDEX IF NOT EXISTS idx_sequence_enrollment_lead_started ON sequence_enrollment(lead_id, started_at);
