-- Schema Migration 006: messaging correctness (grok/bug-fixing Phase 1)
-- * STOP / opt-out keywords and "a reply stops the drip" are desk policy.
-- * A lead remembers why and when it was opted out.
-- * A lead remembers the WhatsApp name of the contact, and whether its display name is
--   still a placeholder (phone number / hidden-number label) that may be replaced by it.

-- Comma separated; matched against the whole inbound message after normalising
-- (lower case, punctuation and emoji stripped, spaces collapsed).
ALTER TABLE desk_policy ADD COLUMN opt_out_keywords TEXT NOT NULL DEFAULT 'stop,stop all,stopall,unsubscribe,opt out,optout,remove me,dont message me,do not message me,band karo,band kro,mat bhejo,message mat karo';
-- Comma separated; only clears an opt-out that a keyword set.
ALTER TABLE desk_policy ADD COLUMN opt_in_keywords TEXT NOT NULL DEFAULT 'start,unstop,subscribe';
-- 1 = any customer reply stops the lead's active sequence (stop_reason 'replied').
ALTER TABLE desk_policy ADD COLUMN stop_sequence_on_reply INTEGER NOT NULL DEFAULT 1;

ALTER TABLE lead ADD COLUMN do_not_message_reason TEXT;
ALTER TABLE lead ADD COLUMN do_not_message_at INTEGER;
ALTER TABLE lead ADD COLUMN wa_contact_name TEXT;
ALTER TABLE lead ADD COLUMN name_is_placeholder INTEGER NOT NULL DEFAULT 0;

-- Leads auto-created before this migration were named after their phone number or raw jid/lid.
UPDATE lead SET name_is_placeholder = 1
WHERE display_name GLOB '+[0-9]*'
   OR display_name LIKE '%@lid'
   OR display_name LIKE '%@c.us'
   OR display_name LIKE '%@s.whatsapp.net';

-- The claim loop now filters by kind and orders by priority, then due time.
CREATE INDEX IF NOT EXISTS idx_outbound_queue_status_kind_due ON outbound_queue(status, kind, due_at);
