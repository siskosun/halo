-- D01 (#163): bounded relay state machine across versions. Additive only:
-- five new tables (room_relay, room_relay_party, room_relay_round,
-- room_relay_event, room_relay_request), their indexes and constraints. No
-- row is backfilled, no existing table/column/constraint is modified, there
-- is no trigger and no down migration. Idempotent: runs on an empty database,
-- on a database upgraded from the T05 schema and repeatedly without inventing
-- history. Application code only INSERTs/UPDATEs the relay tables; rows
-- disappear only through the room / task cascade. No network, no model/tool
-- call, no room_event/room_outbox/room_job/room_request/room_report* write and
-- no room.revision/room.next_seq change belongs to this migration.

-- One relay per proposal. `version` is the relay's own CAS version (1 at
-- creation, +1 per accepted change). `attempt` counts repair rounds only
-- (0 = no repair yet; the initial check never counts); `limit` is capped at
-- 2 by CHECK, so attempt <= limit <= 2 holds in the database.
-- `consent_from` remembers the stage a widened scope interrupted; it is only
-- set while phase = 'pending_consent' and cleared on consent_complete.
CREATE TABLE IF NOT EXISTS room_relay (
  tenant text NOT NULL,
  room text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  topic_id uuid NOT NULL,
  source_seq integer NOT NULL CHECK (source_seq >= 1),
  goal text NOT NULL CHECK (char_length(goal) BETWEEN 1 AND 2000),
  acceptance text NOT NULL CHECK (char_length(acceptance) BETWEEN 1 AND 2000),
  scope jsonb NOT NULL
    CHECK (jsonb_typeof(scope) = 'object' AND octet_length(scope::text) <= 8000),
  proposer_uid text NOT NULL CHECK (char_length(proposer_uid) BETWEEN 1 AND 128),
  tester_uid text NOT NULL CHECK (char_length(tester_uid) BETWEEN 1 AND 128),
  fixer_uid text NOT NULL CHECK (char_length(fixer_uid) BETWEEN 1 AND 128),
  acceptor_uid text NOT NULL CHECK (char_length(acceptor_uid) BETWEEN 1 AND 128),
  input_artifact_id uuid NOT NULL,
  input_artifact_version integer NOT NULL CHECK (input_artifact_version >= 1),
  limit_max integer NOT NULL CHECK (limit_max BETWEEN 1 AND 2),
  attempt integer NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  phase text NOT NULL DEFAULT 'pending_consent'
    CHECK (phase IN (
      'pending_consent','check','fix','retest','paused','blocked',
      'passed','not_reproduced','limit_reached','stopped'
    )),
  block_reason text,
  blocked_from text,
  paused_from text,
  consent_from text,
  report_id text,
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, id),
  FOREIGN KEY (tenant, room) REFERENCES room(tenant, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant, room, topic_id)
    REFERENCES room_topic(tenant, room, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant, room, input_artifact_id)
    REFERENCES room_artifact(tenant, room, id) ON DELETE CASCADE,
  CHECK (tester_uid <> acceptor_uid AND fixer_uid <> acceptor_uid),
  CHECK (attempt <= limit_max),
  CHECK (attempt <= 2),
  CHECK ((phase = 'blocked') = (block_reason IS NOT NULL)),
  CHECK (block_reason IS NULL OR block_reason IN (
    'version_mismatch','environment_failed','disconnected','unauthorized'
  )),
  CHECK ((phase = 'blocked') = (blocked_from IS NOT NULL)),
  CHECK (blocked_from IS NULL OR blocked_from IN ('check','fix','retest')),
  CHECK ((phase = 'paused') = (paused_from IS NOT NULL)),
  CHECK (paused_from IS NULL OR paused_from IN (
    'pending_consent','check','fix','retest','blocked'
  )),
  CHECK (consent_from IS NULL OR phase = 'pending_consent'),
  CHECK (consent_from IS NULL OR consent_from IN ('check','fix','retest')),
  CHECK (report_id IS NULL OR report_id ~ '^[A-Za-z0-9_.:-]{1,128}$')
);

CREATE INDEX IF NOT EXISTS room_relay_room_phase
  ON room_relay(tenant, room, phase, created_at);
CREATE INDEX IF NOT EXISTS room_relay_topic
  ON room_relay(tenant, room, topic_id, created_at);

-- Per-role consent rows. The proposer row is never auto-confirmed: every role
-- confirms only its own row. `(state='confirmed') = (consent AND scope_digest
-- IS NOT NULL)` is enforced here; a widening resets the affected rows back to
-- `required` with no digest.
CREATE TABLE IF NOT EXISTS room_relay_party (
  tenant text NOT NULL,
  room text NOT NULL,
  relay uuid NOT NULL,
  role text NOT NULL
    CHECK (role IN ('proposer','tester','fixer','acceptor')),
  uid text NOT NULL CHECK (char_length(uid) BETWEEN 1 AND 128),
  scope_digest text CHECK (
    scope_digest IS NULL OR char_length(scope_digest) BETWEEN 1 AND 128
  ),
  state text NOT NULL DEFAULT 'required'
    CHECK (state IN ('required','confirmed')),
  consent boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, relay, role),
  FOREIGN KEY (tenant, room, relay)
    REFERENCES room_relay(tenant, room, id) ON DELETE CASCADE,
  CHECK ((state = 'confirmed') = (consent AND scope_digest IS NOT NULL))
);

-- One round = one task. round_no is contiguous per relay; task is unique. Each
-- round records its input version, the delivery result (immutable artifact
-- version + delivery time), the verification basis, the outcome and the
-- responsible member. `(kind='check') = (attempt_no=0)` keeps the initial
-- check outside the repair attempts; `attempt_no <= 2` is the hard cap here
-- as well. `delivery_state='delivered'` requires the delivered artifact id,
-- its version and the delivery time together.
CREATE TABLE IF NOT EXISTS room_relay_round (
  tenant text NOT NULL,
  room text NOT NULL,
  relay uuid NOT NULL,
  round_no integer NOT NULL CHECK (round_no >= 1),
  kind text NOT NULL CHECK (kind IN ('check','fix','retest')),
  attempt_no integer NOT NULL CHECK (attempt_no >= 0),
  task uuid NOT NULL,
  input_artifact_id uuid NOT NULL,
  input_artifact_version integer NOT NULL CHECK (input_artifact_version >= 1),
  delivery_state text NOT NULL DEFAULT 'pending'
    CHECK (delivery_state IN ('pending','delivered','version_mismatch')),
  delivered_artifact_id uuid,
  delivered_artifact_version integer,
  delivered_at timestamptz,
  verification_basis text,
  outcome text,
  responsible_uid text,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, relay, round_no),
  UNIQUE (tenant, room, task),
  FOREIGN KEY (tenant, room, relay)
    REFERENCES room_relay(tenant, room, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant, room, task)
    REFERENCES room_task(tenant, room, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant, room, input_artifact_id)
    REFERENCES room_artifact(tenant, room, id) ON DELETE CASCADE,
  CHECK ((kind = 'check') = (attempt_no = 0)),
  CHECK (attempt_no <= 2),
  CHECK ((delivery_state = 'delivered') = (
    delivered_artifact_id IS NOT NULL
    AND delivered_artifact_version IS NOT NULL
    AND delivered_at IS NOT NULL
  )),
  CHECK ((delivered_artifact_id IS NULL) = (delivered_artifact_version IS NULL)),
  CHECK ((delivered_artifact_id IS NULL) = (delivered_at IS NULL)),
  CHECK (delivered_artifact_version IS NULL OR delivered_artifact_version >= 1),
  CHECK (outcome IS NULL OR outcome IN (
    'passed','not_reproduced','defect_confirmed','failed'
  )),
  CHECK (verification_basis IS NULL OR char_length(verification_basis) <= 2000),
  CHECK (responsible_uid IS NULL OR char_length(responsible_uid) BETWEEN 1 AND 128)
);

CREATE INDEX IF NOT EXISTS room_relay_round_relay
  ON room_relay_round(tenant, room, relay, round_no);
CREATE INDEX IF NOT EXISTS room_relay_round_task
  ON room_relay_round(tenant, room, task);

-- Relay event log: the primary key is the idempotency key of a state-machine
-- event (e.g. a round delivery approval). A repeated event with the same
-- digest is a replay; a different digest is a conflict; neither applies twice.
CREATE TABLE IF NOT EXISTS room_relay_event (
  tenant text NOT NULL,
  room text NOT NULL,
  relay uuid NOT NULL,
  event_key text NOT NULL CHECK (char_length(event_key) BETWEEN 1 AND 160),
  digest text NOT NULL CHECK (char_length(digest) BETWEEN 1 AND 128),
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, relay, event_key),
  FOREIGN KEY (tenant, room, relay)
    REFERENCES room_relay(tenant, room, id) ON DELETE CASCADE
);

-- Device idempotency ledger: tenant + room + caller uid + requestId. Only
-- successful (`ok`) results with persisted side effects are recorded;
-- rejections are never recorded so a corrected retry re-executes. Same
-- requestId with a different payload digest answers conflict with no write.
CREATE TABLE IF NOT EXISTS room_relay_request (
  tenant text NOT NULL,
  room text NOT NULL,
  uid text NOT NULL CHECK (char_length(uid) BETWEEN 1 AND 128),
  request_id text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  command text NOT NULL CHECK (char_length(command) BETWEEN 1 AND 64),
  digest text NOT NULL CHECK (char_length(digest) BETWEEN 1 AND 128),
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, uid, request_id),
  FOREIGN KEY (tenant, room) REFERENCES room(tenant, id) ON DELETE CASCADE
);
