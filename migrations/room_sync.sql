-- W05 (#133): room sync policy, outbound category/channel and private phases.
-- Idempotent: runs on an empty database, on a database upgraded from the
-- earlier room schema, and repeatedly without inventing history. Only
-- additive columns/tables/triggers; existing rooms default to 'full', existing
-- outbox rows keep channel 'feishu' and existing jobs keep purpose 'answer'.

ALTER TABLE room
  ADD COLUMN IF NOT EXISTS sync_policy text NOT NULL DEFAULT 'full',
  ADD COLUMN IF NOT EXISTS sync_proposal jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_sync_policy_check' AND conrelid = 'room'::regclass
  ) THEN
    ALTER TABLE room ADD CONSTRAINT room_sync_policy_check
      CHECK(sync_policy IN ('full','digest','notice'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_sync_proposal_check' AND conrelid = 'room'::regclass
  ) THEN
    -- A pending widening proposal: id, target policy, revision it was raised
    -- against, proposer, and the snapshotted required/confirmed uid sets
    -- (unique uids enforced by packages/db/room-sync.ts).
    ALTER TABLE room ADD CONSTRAINT room_sync_proposal_check
      CHECK(sync_proposal IS NULL OR (
        jsonb_typeof(sync_proposal) = 'object'
        AND sync_proposal ? 'id'
        AND sync_proposal ? 'policy'
        AND sync_proposal ? 'baseRevision'
        AND sync_proposal ? 'createdBy'
        AND jsonb_typeof(sync_proposal->'required') = 'array'
        AND jsonb_typeof(sync_proposal->'confirmed') = 'array'
      ));
  END IF;
END $$;

ALTER TABLE room_outbox
  ADD COLUMN IF NOT EXISTS category text NOT NULL DEFAULT 'status',
  ADD COLUMN IF NOT EXISTS channel text NOT NULL DEFAULT 'feishu';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_outbox_category_check' AND conrelid = 'room_outbox'::regclass
  ) THEN
    ALTER TABLE room_outbox ADD CONSTRAINT room_outbox_category_check
      CHECK(category IN ('status','human','answer','summary'));
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_outbox_channel_check' AND conrelid = 'room_outbox'::regclass
  ) THEN
    ALTER TABLE room_outbox ADD CONSTRAINT room_outbox_channel_check
      CHECK(channel IN ('feishu','web'));
  END IF;
END $$;

-- Derive the outbound category for callers that predate this column. The
-- category is decided from stored structure only, never from message text:
--   * a row whose id is a live room_job is that job's answer body;
--   * a fixed failure receipt for a failed job stays a status notice;
--   * a web question echo (room_event.source='web', kind='question') is human;
--   * everything else is a fixed status notice.
-- Explicit categories other than 'status' (summary, or a direct answer) are
-- kept as given.
CREATE OR REPLACE FUNCTION room_outbox_derive_category() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_job_state text;
  v_source text;
  v_kind text;
BEGIN
  IF NEW.category <> 'status' THEN
    RETURN NEW;
  END IF;
  SELECT j.state INTO v_job_state FROM room_job j
    WHERE j.tenant = NEW.tenant AND j.room = NEW.room AND j.id = NEW.id;
  IF FOUND THEN
    IF v_job_state <> 'failed' THEN
      NEW.category := 'answer';
    END IF;
    RETURN NEW;
  END IF;
  SELECT e.source, e.kind INTO v_source, v_kind FROM room_event e
    WHERE e.tenant = NEW.tenant AND e.room = NEW.room AND e.seq = NEW.seq;
  IF FOUND AND v_source = 'web' AND v_kind = 'question' THEN
    NEW.category := 'human';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS room_outbox_category ON room_outbox;
CREATE TRIGGER room_outbox_category BEFORE INSERT ON room_outbox
FOR EACH ROW EXECUTE FUNCTION room_outbox_derive_category();

ALTER TABLE room_job
  ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'answer',
  -- Private dispatch metadata for purpose='summary' jobs:
  -- {ownerUid, floorSeq, fromSeq, toSeq}; never exposed on the public timeline.
  ADD COLUMN IF NOT EXISTS summary jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_job_purpose_check' AND conrelid = 'room_job'::regclass
  ) THEN
    ALTER TABLE room_job ADD CONSTRAINT room_job_purpose_check
      CHECK(purpose IN ('answer','summary'));
  END IF;
END $$;

-- Private summary drafts. Only the requester (owner_uid) may read a row until
-- the owner confirms publication; publication writes a separate public event.
CREATE TABLE IF NOT EXISTS room_summary (
  tenant text NOT NULL,
  room text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  owner_uid text NOT NULL,
  agent_id uuid,
  floor_seq integer NOT NULL,
  from_seq integer NOT NULL,
  to_seq integer NOT NULL,
  state text NOT NULL DEFAULT 'draft'
    CHECK(state IN ('draft','published','discarded','cancelled','invalid')),
  text text NOT NULL,
  citations jsonb NOT NULL DEFAULT '[]'::jsonb,
  job_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  confirmed_at timestamptz,
  PRIMARY KEY(tenant,room,id),
  FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS room_summary_owner
  ON room_summary(tenant,room,owner_uid,state,created_at);
CREATE INDEX IF NOT EXISTS room_summary_job
  ON room_summary(tenant,room,job_id) WHERE job_id IS NOT NULL;

-- Membership changes and room end invalidate a pending widening proposal: the
-- required set was snapshotted, so any change to who is in the room forces a
-- fresh proposal and fresh confirmations.
CREATE OR REPLACE FUNCTION room_member_clear_sync_proposal() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE room SET sync_proposal = NULL
      WHERE tenant = OLD.tenant AND id = OLD.room AND sync_proposal IS NOT NULL;
    RETURN OLD;
  END IF;
  UPDATE room SET sync_proposal = NULL
    WHERE tenant = NEW.tenant AND id = NEW.room AND sync_proposal IS NOT NULL;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS room_member_sync_proposal ON room_member;
CREATE TRIGGER room_member_sync_proposal
AFTER INSERT OR UPDATE OF withdrawn, invited, role OR DELETE ON room_member
FOR EACH ROW EXECUTE FUNCTION room_member_clear_sync_proposal();

CREATE OR REPLACE FUNCTION room_end_clear_sync_proposal() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.state = 'ended' AND OLD.sync_proposal IS NOT NULL THEN
    UPDATE room SET sync_proposal = NULL
      WHERE tenant = NEW.tenant AND id = NEW.id;
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS room_state_sync_proposal ON room;
CREATE TRIGGER room_state_sync_proposal AFTER UPDATE OF state ON room
FOR EACH ROW EXECUTE FUNCTION room_end_clear_sync_proposal();
