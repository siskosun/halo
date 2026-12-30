ALTER TABLE room ADD COLUMN IF NOT EXISTS managed boolean NOT NULL DEFAULT false,
 DROP CONSTRAINT IF EXISTS room_next_slot_check, DROP CONSTRAINT IF EXISTS room_remaining_check;
ALTER TABLE room ADD CHECK(next_slot IN ('A','B','C','D','E','F')), ADD CHECK(remaining BETWEEN 0 AND 18);
ALTER TABLE room_member ALTER COLUMN slot DROP NOT NULL,
 ADD COLUMN IF NOT EXISTS role text NOT NULL DEFAULT 'member' CHECK(role IN ('host','member','observer')),
 ADD COLUMN IF NOT EXISTS invited boolean NOT NULL DEFAULT false,
 ADD COLUMN IF NOT EXISTS visible_from integer,
 ADD COLUMN IF NOT EXISTS share_history boolean NOT NULL DEFAULT false;
-- Old A opened the room. For B only a joined event proves the first
-- visible sequence. Without evidence start at the next unallocated one.
-- A repeated boot must never reset a boundary recorded by an earlier run.
UPDATE room_member m SET visible_from=CASE WHEN m.uid=r.owner THEN 1
 ELSE coalesce((SELECT max(e.seq) FROM room_event e
   WHERE e.tenant=m.tenant AND e.room=m.room AND e.actor='B' AND e.kind='joined'),r.next_seq) END
 FROM room r WHERE r.tenant=m.tenant AND r.id=m.room AND m.visible_from IS NULL;
ALTER TABLE room_member ALTER COLUMN visible_from SET NOT NULL,
 ALTER COLUMN visible_from SET DEFAULT 1;
UPDATE room_member m SET role='host' FROM room r WHERE r.tenant=m.tenant AND r.id=m.room AND r.owner=m.uid AND m.role<>'host';

CREATE TABLE IF NOT EXISTS room_agent (
 tenant text NOT NULL,room text NOT NULL,agent_id uuid NOT NULL DEFAULT gen_random_uuid(),
 uid text NOT NULL,device text,alias text NOT NULL CHECK(alias IN ('A','B','C','D','E','F')),
 position integer NOT NULL CHECK(position BETWEEN 1 AND 6), role_text text NOT NULL DEFAULT '',
 state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused','removed')),
 consent boolean NOT NULL DEFAULT false,mode text CHECK(mode IN ('review','auto')),seen timestamptz,
 legacy boolean NOT NULL DEFAULT false,
 PRIMARY KEY(tenant,room,agent_id),
 FOREIGN KEY(tenant,room,uid) REFERENCES room_member(tenant,room,uid) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS room_alias ON room_agent(tenant,room,alias) WHERE state<>'removed';
CREATE TABLE IF NOT EXISTS room_audit (
 tenant text NOT NULL,room text NOT NULL,actor text NOT NULL,action text NOT NULL,target text,
 FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE
);
-- Mirror only the original A/B bindings. A V2 binding owns its heartbeat independently.
CREATE OR REPLACE FUNCTION room_legacy_agent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.withdrawn THEN
   UPDATE room_agent SET state='removed',device=NULL,consent=false,mode=NULL,seen=NULL
    WHERE tenant=NEW.tenant AND room=NEW.room AND uid=NEW.uid;
 ELSIF NEW.slot IS NOT NULL THEN
   INSERT INTO room_agent(tenant,room,uid,alias,position,legacy,device,consent,mode,seen)
   VALUES(NEW.tenant,NEW.room,NEW.uid,NEW.slot,ascii(NEW.slot)-64,true,NEW.device,NEW.consent,NEW.mode,NEW.seen)
   ON CONFLICT(tenant,room,alias) WHERE state<>'removed' DO UPDATE
   SET device=excluded.device,consent=excluded.consent,mode=excluded.mode,seen=excluded.seen
   WHERE room_agent.legacy AND room_agent.uid=NEW.uid;
 END IF;
 RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS mirror_room_legacy ON room_member;
CREATE TRIGGER mirror_room_legacy AFTER INSERT OR UPDATE OF device,consent,seen,mode,withdrawn ON room_member
 FOR EACH ROW EXECUTE FUNCTION room_legacy_agent();
INSERT INTO room_agent(tenant,room,uid,alias,position,legacy,device,consent,mode,seen,state)
 SELECT tenant,room,uid,slot,ascii(slot)-64,true,device,consent,mode,seen,
 CASE WHEN withdrawn THEN 'removed' ELSE 'active' END FROM room_member m WHERE slot IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM room_agent a WHERE a.tenant=m.tenant AND a.room=m.room AND a.uid=m.uid AND a.alias=m.slot)
 ON CONFLICT DO NOTHING;
ALTER TABLE room_job DROP CONSTRAINT IF EXISTS room_job_tenant_room_slot_fkey,
 ADD COLUMN IF NOT EXISTS agent_id uuid, ADD COLUMN IF NOT EXISTS role_text text NOT NULL DEFAULT '',
 ADD COLUMN IF NOT EXISTS legacy boolean NOT NULL DEFAULT true;
UPDATE room_job j SET agent_id=a.agent_id FROM room_agent a WHERE j.tenant=a.tenant AND j.room=a.room AND j.slot=a.alias AND j.agent_id IS NULL;
ALTER TABLE room_job ALTER COLUMN agent_id SET NOT NULL, DROP CONSTRAINT IF EXISTS room_job_agent;
ALTER TABLE room_job ADD CONSTRAINT room_job_agent FOREIGN KEY(tenant,room,agent_id)
 REFERENCES room_agent(tenant,room,agent_id) ON DELETE CASCADE;

CREATE OR REPLACE VIEW room_binding AS
 SELECT a.*,a.alias AS slot,m.epoch,m.withdrawn,m.visible_from
 FROM room_agent a JOIN room_member m USING(tenant,room,uid)
 WHERE NOT m.withdrawn AND NOT m.invited AND m.role<>'observer' AND a.state<>'removed';
