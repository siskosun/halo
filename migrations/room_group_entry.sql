-- B08 (#157): group entry for an existing Feishu group ("一起看看") and the
-- outbound queue that carries its fixed receipts and minimal private notices.
-- Idempotent: runs on an empty database (no-op rows), on a database upgraded
-- from every earlier room schema and repeatedly without inventing history.
-- Only additive tables/indexes; no existing table is altered and nothing is
-- backfilled. Rows hold only fixed public/minimal texts, never drafts, answer
-- bodies, invite ids, room ids, tokens or links.

-- At most one open proposal (draft / proposed) per (tenant, chat). Confirmed
-- rows keep the room anchor so a repeated confirmation can find the room it
-- owns; expired/cancelled rows are history only.
CREATE TABLE IF NOT EXISTS room_entry (
  tenant text NOT NULL,
  chat_id text NOT NULL,
  message_id text NOT NULL,
  proposer_uid text NOT NULL,
  epoch integer NOT NULL,
  state text NOT NULL DEFAULT 'proposed' CHECK (state IN ('draft','proposed','confirmed','cancelled','expired')),
  digest text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('solo','independent','chain','discuss')),
  rounds integer NOT NULL CHECK (rounds BETWEEN 1 AND 3),
  question text NOT NULL,
  material text,
  source_seq integer CHECK (source_seq IS NULL OR source_seq >= 1),
  targets jsonb NOT NULL,
  request_id text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  room_id text,
  expires timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant,chat_id,message_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS room_entry_open
  ON room_entry(tenant,chat_id) WHERE state IN ('draft','proposed');
CREATE INDEX IF NOT EXISTS room_entry_room
  ON room_entry(tenant,chat_id,room_id);

-- Entry outbound rows. target_uid IS NULL is a group reply (sendText to the
-- chat); a non-NULL target_uid is the minimal private notice for that owner
-- (sendDirect). uuid is persisted per row so retries and restarts reuse it.
CREATE TABLE IF NOT EXISTS room_entry_outbox (
  tenant text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  chat_id text NOT NULL,
  inbound_message_id text NOT NULL,
  kind text NOT NULL,
  target_uid text,
  uuid uuid NOT NULL,
  text text NOT NULL,
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','delivered','cancelled','uncertain')),
  attempts integer NOT NULL DEFAULT 0,
  first_attempt timestamptz,
  retry_at timestamptz,
  remote_id text,
  needs_check boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant,id),
  UNIQUE(tenant,uuid),
  UNIQUE(tenant,chat_id,inbound_message_id,kind,target_uid)
);

CREATE UNIQUE INDEX IF NOT EXISTS room_entry_outbox_uuid
  ON room_entry_outbox(tenant,uuid);
-- The table constraint above treats NULL target_uid values as distinct, so a
-- group reply needs this expression index to stay unique per inbound message.
CREATE UNIQUE INDEX IF NOT EXISTS room_entry_outbox_dedupe
  ON room_entry_outbox(tenant,chat_id,inbound_message_id,kind,coalesce(target_uid,''));
CREATE INDEX IF NOT EXISTS room_entry_outbox_due
  ON room_entry_outbox(tenant,chat_id,state,created_at);
