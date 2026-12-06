-- N16: WhatsApp media type of a logged message ("image", "sticker", ...); NULL = plain text.
-- Bodies of media messages are a short placeholder ("📷 Photo" + caption), never base64.
-- Older rows are not rewritten here; the API shows a placeholder for base64 bodies instead.
ALTER TABLE message_log ADD COLUMN media_type TEXT;
