-- B11 (#159): web-origin rooms. A signed-in employee may open a room on the
-- halo web without binding any Feishu group: origin='web', chat_id IS NULL and
-- no placeholder group id is ever invented. Idempotent: runs on an empty
-- database, on a database upgraded from the earlier room schema (existing rows
-- are backfilled to 'feishu' by the constant default) and repeatedly without
-- touching existing rows, constraints or history.

ALTER TABLE room ALTER COLUMN chat_id DROP NOT NULL;
ALTER TABLE room
  ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'feishu',
  ADD COLUMN IF NOT EXISTS link_start_seq integer;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_origin_check' AND conrelid = 'room'::regclass
  ) THEN
    ALTER TABLE room ADD CONSTRAINT room_origin_check
      CHECK (origin IN ('feishu','web'));
  END IF;
  -- A web room never carries a group id; a group room always does.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_origin_chat' AND conrelid = 'room'::regclass
  ) THEN
    ALTER TABLE room ADD CONSTRAINT room_origin_chat
      CHECK ((origin = 'web' AND chat_id IS NULL) OR (origin = 'feishu' AND chat_id IS NOT NULL));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_link_start_check' AND conrelid = 'room'::regclass
  ) THEN
    ALTER TABLE room ADD CONSTRAINT room_link_start_check
      CHECK (link_start_seq IS NULL OR link_start_seq >= 1);
  END IF;
END $$;

-- One open web room per employee and tenant. The legacy room_open unique
-- index on (tenant,chat_id) is kept: NULL group ids never equal each other, so
-- web rooms coexist there, and once a web room is linked to a group the legacy
-- index becomes the concurrency backstop for "one open room per group".
CREATE UNIQUE INDEX IF NOT EXISTS room_open_web_owner
  ON room(tenant,owner) WHERE origin = 'web' AND state <> 'ended';
