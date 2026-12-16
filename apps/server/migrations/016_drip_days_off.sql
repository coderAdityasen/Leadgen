-- Schema Migration 016: drip days off (W1, grok/bug-fixing). Weekly off days (0 = Sunday … 6 = Saturday,
-- comma separated) and holiday dates (YYYY-MM-DD in the desk timezone, comma separated) on which
-- sequence (drip) messages are not sent; they move to the next open working morning.
ALTER TABLE desk_policy ADD COLUMN closed_weekdays TEXT NOT NULL DEFAULT '';
ALTER TABLE desk_policy ADD COLUMN closed_dates TEXT NOT NULL DEFAULT '';
