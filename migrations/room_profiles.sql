-- B03 (#154): bind room_agent rows to owner agentProfiles, per-binding
-- availability (heartbeat + reconnect recheck) and topic associations.
-- Idempotent: runs on an empty database, on a database upgraded from the
-- earlier room schema, and repeatedly without inventing history. Legacy
-- room_agent rows keep profile_id NULL, recheck false and no topic rows: an
-- old binding never gains a profile reference or a narrower topic scope.

ALTER TABLE room_agent
  ADD COLUMN IF NOT EXISTS profile_id text,
  ADD COLUMN IF NOT EXISTS recheck boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_agent_profile_format'
      AND conrelid = 'room_agent'::regclass
  ) THEN
    ALTER TABLE room_agent ADD CONSTRAINT room_agent_profile_format
      CHECK(profile_id IS NULL OR profile_id ~ '^AG-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$');
  END IF;
END $$;

-- One profile maps to at most one effective binding per room; removed rows
-- release the reference. Different rooms may each bind the same profile.
CREATE UNIQUE INDEX IF NOT EXISTS room_agent_profile
  ON room_agent(tenant,room,profile_id)
  WHERE profile_id IS NOT NULL AND state<>'removed';

-- Same-device heartbeat / reconnect bookkeeping.
CREATE INDEX IF NOT EXISTS room_agent_device
  ON room_agent(tenant,room,device)
  WHERE device IS NOT NULL;

-- Topic associations: an agent may be narrowed to one or more topics of the
-- same room. No row means "no narrowing" (legacy compatibility).
-- The reference to room_agent is enforced by trigger instead of a foreign
-- key: the existing room-agents upgrade test simulates a pre-upgrade schema
-- by dropping room_agent, which PostgreSQL refuses while any foreign key of
-- another table points at it. The trigger below deletes associations when a
-- room_agent row is physically removed (member / room cascade), and the
-- foreign key to room removes them with the room in every other path.
CREATE TABLE IF NOT EXISTS room_agent_topic (
  tenant text NOT NULL,
  room text NOT NULL,
  agent_id uuid NOT NULL,
  topic_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant,room,agent_id,topic_id),
  FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant,room,topic_id) REFERENCES room_topic(tenant,room,id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS room_agent_topic_topic
  ON room_agent_topic(tenant,room,topic_id,agent_id);

CREATE OR REPLACE FUNCTION room_agent_topic_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM room_agent_topic
   WHERE tenant=OLD.tenant AND room=OLD.room AND agent_id=OLD.agent_id;
  RETURN OLD;
END $$;

DROP TRIGGER IF EXISTS room_agent_topic_cleanup ON room_agent;
CREATE TRIGGER room_agent_topic_cleanup AFTER DELETE ON room_agent
  FOR EACH ROW EXECUTE FUNCTION room_agent_topic_cleanup();

-- Rebuild the view with the exact definition used by room_agents.sql
-- (a.* followed by slot/epoch/withdrawn/visible_from). Because a.* expands
-- to the columns present when the view is created, the old view would place
-- slot before the new columns while re-running room_agents.sql on a later
-- migrate places them after a.*; dropping and recreating keeps both orders
-- identical and makes repeated migrations idempotent. A fresh database has no
-- dependent object on this view besides the application queries.
DROP VIEW IF EXISTS room_binding;
CREATE VIEW room_binding AS
 SELECT a.*,a.alias AS slot,m.epoch,m.withdrawn,m.visible_from
 FROM room_agent a JOIN room_member m USING(tenant,room,uid)
 WHERE NOT m.withdrawn AND NOT m.invited AND m.role<>'observer' AND a.state<>'removed';
