-- B01 (#152): room topics and unique public-event ownership.
-- Idempotent: runs on an empty database, on a database upgraded from an
-- earlier schema, and repeatedly without inventing history.
--
-- Default topic id: deterministic RFC 9562/4122 version-3 (MD5 name-based)
-- UUID built from md5('room-default-topic:'||tenant||':'||room) with the
-- version nibble set to 3 and the variant bits set to 10xx. The normalization,
-- the upgrade, the insert trigger and packages/db/room-topics.ts all use the
-- same formula, so reruns map to the same topic and z.uuid() (the frozen
-- collab schemas) accepts the id.

CREATE OR REPLACE FUNCTION room_default_topic_id(p_tenant text, p_room text)
RETURNS uuid LANGUAGE sql IMMUTABLE AS $$
  SELECT (
    substr(h,1,8)||'-'||substr(h,9,4)||'-3'||substr(h,14,3)||'-'||
    substr('89ab',((get_byte(decode(h,'hex'),8) >> 4) & 3)+1,1)||substr(h,18,3)||'-'||substr(h,21,12)
  )::uuid
  FROM (SELECT md5('room-default-topic:'||p_tenant||':'||p_room) AS h) s
$$;

CREATE TABLE IF NOT EXISTS room_topic (
  tenant text NOT NULL,
  room text NOT NULL,
  id uuid NOT NULL,
  title text NOT NULL,
  owner text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','ended')),
  created_at timestamptz,
  expires timestamptz NOT NULL,
  PRIMARY KEY(tenant,room,id),
  FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE
);

ALTER TABLE room_event
  ADD COLUMN IF NOT EXISTS topic_id uuid,
  ADD COLUMN IF NOT EXISTS author_uid text,
  ADD COLUMN IF NOT EXISTS created_at timestamptz;

-- A database that already ran an earlier raw-md5 mapping keeps that id as its
-- default topic: move the topic and its events to the RFC UUID first, in one
-- block so the deferred reference stays consistent. Fresh databases make this
-- a no-op.
DO $$
BEGIN
  UPDATE room_topic t
  SET id = room_default_topic_id(t.tenant,t.room)
  WHERE t.id = md5('room-default-topic:'||t.tenant||':'||t.room)::uuid
    AND t.id <> room_default_topic_id(t.tenant,t.room)
    AND NOT EXISTS (
      SELECT 1 FROM room_topic x
      WHERE x.tenant=t.tenant AND x.room=t.room
        AND x.id=room_default_topic_id(t.tenant,t.room)
    );
  UPDATE room_event e
  SET topic_id = room_default_topic_id(e.tenant,e.room)
  WHERE e.topic_id = md5('room-default-topic:'||e.tenant||':'||e.room)::uuid
    AND e.topic_id <> room_default_topic_id(e.tenant,e.room);
END $$;

-- Upgrade rooms created before topics existed. created_at stays NULL:
-- the opening time of an old room is unknown and must not be fabricated.
INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
SELECT r.tenant, r.id, room_default_topic_id(r.tenant,r.id),
       '默认话题', r.owner, 1, 'active', NULL, r.expires
FROM room r
ON CONFLICT (tenant,room,id) DO NOTHING;

-- Historical events belong to the room's default topic. author_uid and
-- created_at remain NULL: no guessing and no migration-time backfill.
UPDATE room_event e
SET topic_id = room_default_topic_id(e.tenant,e.room)
WHERE e.topic_id IS NULL;

-- On a database that already carries the deferred reference, the updates
-- above leave deferred trigger events pending. Check the reference now so the
-- following CREATE INDEX / ALTER COLUMN on room_event do not fail with
-- "pending trigger events".
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_event_topic_fkey' AND conrelid = 'room_event'::regclass
  ) THEN
    EXECUTE 'SET CONSTRAINTS room_event_topic_fkey IMMEDIATE';
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS room_event_topic ON room_event(tenant,room,topic_id,seq);

-- Every insert binds the event to exactly one topic of the same tenant and
-- room inside the inserting statement. Callers that do not know about topics
-- keep working and land in the room's default topic; an explicit topic must
-- already exist in the same room or the insert is rejected.
CREATE OR REPLACE FUNCTION room_event_bind_topic() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_author text;
BEGIN
  IF NEW.topic_id IS NULL THEN
    NEW.topic_id := room_default_topic_id(NEW.tenant, NEW.room);
  END IF;
  -- Ensure the default topic exists for rooms that predate this migration.
  INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
  SELECT r.tenant, r.id, room_default_topic_id(r.tenant,r.id),
         '默认话题', r.owner, 1, 'active', NULL, r.expires
  FROM room r WHERE r.tenant = NEW.tenant AND r.id = NEW.room
  ON CONFLICT (tenant,room,id) DO NOTHING;
  IF NOT EXISTS (
    SELECT 1 FROM room_topic
    WHERE tenant = NEW.tenant AND room = NEW.room AND id = NEW.topic_id
  ) THEN
    RAISE EXCEPTION 'room topic does not belong to this room'
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  IF NEW.created_at IS NULL THEN
    NEW.created_at := clock_timestamp();
  END IF;
  -- Only attribute a member when the slot uniquely identifies one member.
  IF NEW.author_uid IS NULL AND NEW.actor IN ('A','B','C','D','E','F') THEN
    SELECT m.uid INTO v_author FROM room_member m
    WHERE m.tenant = NEW.tenant AND m.room = NEW.room AND m.slot = NEW.actor;
    NEW.author_uid := v_author;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS room_event_bind_topic ON room_event;
CREATE TRIGGER room_event_bind_topic BEFORE INSERT ON room_event
FOR EACH ROW EXECUTE FUNCTION room_event_bind_topic();

ALTER TABLE room_event ALTER COLUMN topic_id SET NOT NULL;

-- Deferred so deleting a room cascades room_topic and room_event before the
-- reference is checked; deleting a topic that still owns events is rejected.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_event_topic_fkey' AND conrelid = 'room_event'::regclass
  ) THEN
    ALTER TABLE room_event ADD CONSTRAINT room_event_topic_fkey
      FOREIGN KEY(tenant,room,topic_id) REFERENCES room_topic(tenant,room,id)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;
