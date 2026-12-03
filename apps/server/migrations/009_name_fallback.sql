-- Schema Migration 009: greeting word used for {{display_name}} / {{first_name}} when a lead
-- has no real name yet (phone-number or hidden-number placeholder). grok/bug-fixing.
ALTER TABLE desk_policy ADD COLUMN name_fallback TEXT NOT NULL DEFAULT 'there';
