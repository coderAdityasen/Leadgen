-- Schema Migration 017: per-sequence "stop sequence when lead replies" (grok/bug-fixing).
-- NULL = follow the desk default (desk_policy.stop_sequence_on_reply); 1 = stop on reply;
-- 0 = keep running when the lead replies. A STOP / opt-out keyword always stops every sequence.
ALTER TABLE sequence ADD COLUMN stop_on_reply INTEGER;
