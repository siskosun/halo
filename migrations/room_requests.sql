-- B02 (#153): unified scheduling for solo / independent / chain / discuss.
-- Idempotent: runs on an empty database, on a database upgraded from the
-- earlier room schema, and repeatedly without inventing history. Only
-- additive tables/columns; existing room_open / room_busy / room rows keep
-- their meaning and every legacy row keeps NULL in the new columns.

-- One accepted request: the payload digest for idempotent replay and the
-- published snapshot. The snapshot holds only explicit choices (question,
-- optional shared material text, optional sourceSeq, targets with optional
-- agentId); never drafts, private chat, tids, profiles or tool logs.
CREATE TABLE IF NOT EXISTS room_request (
  tenant text NOT NULL,
  room text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  topic_id uuid NOT NULL,
  request_id text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  requester_uid text NOT NULL,
  digest text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('solo','independent','chain','discuss')),
  rounds integer NOT NULL CHECK (rounds BETWEEN 1 AND 3),
  snapshot jsonb NOT NULL,
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','active','paused','completed','cancelled','failed')),
  next_turn integer NOT NULL DEFAULT 1,
  total_turns integer NOT NULL CHECK (total_turns BETWEEN 1 AND 18),
  terminal text CHECK (terminal IS NULL OR terminal IN ('solo_answered','independent_done','chain_done','rounds_completed')),
  pause_reason text,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires timestamptz NOT NULL,
  PRIMARY KEY(tenant,room,id),
  UNIQUE(tenant,room,topic_id,requester_uid,request_id),
  FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant,room,topic_id) REFERENCES room_topic(tenant,room,id) DEFERRABLE INITIALLY DEFERRED
);

-- Explicit targets only, in invitation order. The effective role text is
-- never stored here: each turn reads room_agent.role_text at dispatch time.
CREATE TABLE IF NOT EXISTS room_request_target (
  tenant text NOT NULL,
  room text NOT NULL,
  request uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 1 AND 6),
  uid text NOT NULL,
  agent_id uuid,
  PRIMARY KEY(tenant,room,request,position),
  UNIQUE(tenant,room,request,uid),
  FOREIGN KEY(tenant,room,request) REFERENCES room_request(tenant,room,id) ON DELETE CASCADE
);

-- Ordered turn cursor materialized from expectedTurns(request). The lowest
-- index whose state is not terminal is the current turn; room_request.next_turn
-- only moves after that turn was publicly delivered.
CREATE TABLE IF NOT EXISTS room_request_turn (
  tenant text NOT NULL,
  room text NOT NULL,
  request uuid NOT NULL,
  turn_index integer NOT NULL CHECK (turn_index >= 1),
  round integer NOT NULL CHECK (round >= 1),
  uid text NOT NULL,
  agent_id uuid,
  sees text NOT NULL CHECK (sees IN ('frozen_input','previous_delivered')),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','scheduled','awaiting_human','submitted','delivered','declined','failed','cancelled')),
  job_id uuid,
  seq integer,
  previous_seq integer,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant,room,request,turn_index),
  FOREIGN KEY(tenant,room,request) REFERENCES room_request(tenant,room,id) ON DELETE CASCADE
);

-- Collab job markers. Legacy jobs keep NULL and are untouched.
ALTER TABLE room_job
  ADD COLUMN IF NOT EXISTS request uuid,
  ADD COLUMN IF NOT EXISTS turn integer;

-- At most one non-cancelled job per turn, so duplicate submissions or receipts
-- can never create a second job for the same turn. Cancelled jobs (paused /
-- failed cleanup) are excluded so resuming a paused request can legally
-- re-dispatch the same turn with a new jobId.
CREATE UNIQUE INDEX IF NOT EXISTS room_job_turn
  ON room_job(tenant,room,request,turn)
  WHERE request IS NOT NULL AND state<>'cancelled';

-- Deferred so deleting a room cascades room_request and room_job in any order.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_job_request_fkey' AND conrelid = 'room_job'::regclass
  ) THEN
    ALTER TABLE room_job ADD CONSTRAINT room_job_request_fkey
      FOREIGN KEY(tenant,room,request) REFERENCES room_request(tenant,room,id)
      ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

-- collabPublicEvent expresses author.agentId; legacy rows stay NULL and the
-- old timeline queries never read this column.
ALTER TABLE room_event ADD COLUMN IF NOT EXISTS agent_id uuid;

CREATE INDEX IF NOT EXISTS room_request_room
  ON room_request(tenant,room,state,created_at,id);
CREATE INDEX IF NOT EXISTS room_request_turn_state
  ON room_request_turn(tenant,room,request,state);
