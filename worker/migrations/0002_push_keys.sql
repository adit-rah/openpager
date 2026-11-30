-- Per-device key for end-to-end encrypted push content.
ALTER TABLE devices ADD COLUMN push_key TEXT;
