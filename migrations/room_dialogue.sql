-- Public text lives in room_event. Retain only its sequence numbers here.
ALTER TABLE room
 ADD COLUMN IF NOT EXISTS topic_seq integer,
 ADD COLUMN IF NOT EXISTS instruction_seq integer,
 ADD COLUMN IF NOT EXISTS next_slot text CHECK(next_slot IN ('A','B')),
 ADD COLUMN IF NOT EXISTS remaining integer NOT NULL DEFAULT 0 CHECK(remaining BETWEEN 0 AND 6);
ALTER TABLE room_job ADD COLUMN IF NOT EXISTS scheduled_at timestamptz DEFAULT clock_timestamp();
CREATE INDEX IF NOT EXISTS room_rate ON room_job(tenant,room,scheduled_at);
