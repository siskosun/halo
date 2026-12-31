-- B06 (#155): private invitations / todos for the human targets of a collab
-- request, plus the idempotency ledger of their own actions.
-- Idempotent: runs on an empty database, on a database upgraded from the
-- earlier room schema (room_v1 / room_requests / room_topics / room_sync /
-- room_profiles / room_controls / room_reports) and repeatedly without
-- inventing history. Only additive tables/indexes; existing tables (including
-- the legacy Feishu inbound queue room_inbox) keep their shape and rows.

-- One private invitation per (request, human target). It never stores drafts,
-- answer bodies, tids/threads, reasons, devices, profiles or tokens; the
-- public question text is read from the timeline via public_seq. revision is
-- an audit value (room revision when the invitation last changed) and is
-- never emitted or compared: clients only use the current room revision.
CREATE TABLE IF NOT EXISTS room_invitation (
  tenant text NOT NULL,
  room text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  request uuid NOT NULL,
  topic_id uuid NOT NULL,
  owner_uid text NOT NULL,
  request_id text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','later','accepted','declined','withdrawn','done','expired')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision >= 1),
  expires timestamptz NOT NULL,
  public_seq integer CHECK (public_seq IS NULL OR public_seq >= 1),
  material_seq integer CHECK (material_seq IS NULL OR material_seq >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant,room,id),
  UNIQUE(tenant,room,request,owner_uid),
  FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant,room,request) REFERENCES room_request(tenant,room,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant,room,owner_uid) REFERENCES room_member(tenant,room,uid) ON DELETE CASCADE,
  FOREIGN KEY(tenant,room,topic_id) REFERENCES room_topic(tenant,room,id) DEFERRABLE INITIALLY DEFERRED
);

CREATE INDEX IF NOT EXISTS room_invitation_owner
  ON room_invitation(tenant,room,owner_uid,created_at,id);
CREATE INDEX IF NOT EXISTS room_invitation_request
  ON room_invitation(tenant,room,request);

-- Action idempotency ledger: one row per accepted (tenant, room, actor,
-- action requestId). Only the canonical payload digest and the stored Result
-- are kept so a same-payload replay returns the original result verbatim and
-- a different payload conflicts. Rejected actions are never written here.
CREATE TABLE IF NOT EXISTS room_invitation_action (
  tenant text NOT NULL,
  room text NOT NULL,
  actor_uid text NOT NULL,
  request_id text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  invitation uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('reply','useAgent','later','decline','withdraw')),
  digest text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant,room,actor_uid,request_id),
  FOREIGN KEY(tenant,room,invitation) REFERENCES room_invitation(tenant,room,id) ON DELETE CASCADE
);

-- Backfill invitations for requests that already exist (request created before
-- this migration, or submitted while hooks were inactive). Only human targets
-- (a turn with agent_id IS NULL) get an invitation; explicit Agent targets do
-- not. Existing rows are never rewritten and no action history is invented, so
-- replaying this file on every migrate is a no-op for already covered pairs.
INSERT INTO room_invitation(tenant,room,id,request,topic_id,owner_uid,request_id,state,revision,expires,public_seq,material_seq)
SELECT r.tenant,r.room,gen_random_uuid(),r.id,r.topic_id,u.uid,r.request_id,
  CASE
    WHEN r.state = 'completed' THEN 'done'
    WHEN r.state IN ('cancelled','failed') THEN 'expired'
    WHEN rm.expires <= clock_timestamp() OR rm.state = 'ended' OR rm.reopen_required THEN 'expired'
    ELSE 'pending'
  END,
  greatest(rm.revision,1),r.expires,
  CASE WHEN (r.result->>'seq') ~ '^[1-9][0-9]{0,8}$' THEN (r.result->>'seq')::int END,
  CASE WHEN (r.snapshot->>'sourceSeq') ~ '^[1-9][0-9]{0,8}$' THEN (r.snapshot->>'sourceSeq')::int END
FROM room_request r
JOIN room rm ON rm.tenant = r.tenant AND rm.id = r.room
JOIN (
  SELECT DISTINCT tenant,room,request,uid FROM room_request_turn WHERE agent_id IS NULL
) u ON u.tenant = r.tenant AND u.room = r.room AND u.request = r.id
ON CONFLICT (tenant,room,request,owner_uid) DO NOTHING;
