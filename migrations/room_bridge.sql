ALTER TABLE room ADD COLUMN IF NOT EXISTS reopen_required boolean NOT NULL DEFAULT false;
ALTER TABLE room_outbox
 ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0,
 ADD COLUMN IF NOT EXISTS first_attempt timestamptz,
 ADD COLUMN IF NOT EXISTS retry_at timestamptz,
 ADD COLUMN IF NOT EXISTS needs_check boolean NOT NULL DEFAULT false;
ALTER TABLE room_inbox ADD COLUMN IF NOT EXISTS command_ms bigint;
CREATE INDEX IF NOT EXISTS room_inbox_time ON room_inbox(tenant,chat_id,command_ms);
