-- T01 (#134): room tasks (work items), immutable action records and the
-- request idempotency ledger. Decision and storage only: nothing here creates
-- jobs/outbox rows, writes public timeline events, calls a model or a tool, or
-- touches room state/revision/requests. `taskId` is a plain UUID string; C01
-- room_report.task_id may reference it as an opaque optional value (no FK, no
-- reverse dependency).
-- Idempotent: runs on an empty database, on a database upgraded from the
-- aa5bfd2 schema (room_return.sql) and repeatedly without inventing history.
-- Only additive tables/indexes; no legacy row or table is modified.

-- One task. `version` is this task's own CAS version (1 at creation, +1 per
-- accepted change), independent from room.revision. `attempt_no`/`attempt_id`
-- are pair-constrained: before the first start both are empty (0 / NULL); each
-- accepted start generates a new attempt_id and increases attempt_no; the pair
-- is never reused. `depends_on` is a uuid[] without FK (cross-room and unknown
-- ids are rejected by the service in-transaction, only self/limit are DB
-- constraints). No FK to room_member on purpose: history is kept after a member
-- leaves (same precedent as room_report_author).
CREATE TABLE IF NOT EXISTS room_task (
  tenant text NOT NULL,
  room text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  topic_id uuid NOT NULL,
  source_seq integer NOT NULL CHECK (source_seq >= 1),
  title text NOT NULL,
  objective text NOT NULL,
  acceptance text NOT NULL,
  proposer_uid text NOT NULL,
  owner_uid text NOT NULL,
  reviewer_uid text NOT NULL,
  agent_id uuid,
  publication_ref text,
  depends_on uuid[] NOT NULL DEFAULT '{}',
  state text NOT NULL DEFAULT 'proposed'
    CHECK (state IN ('proposed','accepted','running','submitted','accepted_done','declined','blocked','cancelled')),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  attempt_id uuid,
  attempt_no integer NOT NULL DEFAULT 0 CHECK (attempt_no >= 0),
  blocked_reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, id),
  FOREIGN KEY (tenant, room) REFERENCES room(tenant, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant, room, topic_id) REFERENCES room_topic(tenant, room, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (blocked_reason IS NULL OR blocked_reason IN ('dependency','revoked')),
  CHECK ((state = 'blocked') = (blocked_reason IS NOT NULL)),
  CHECK ((attempt_id IS NULL) = (attempt_no = 0)),
  CHECK (owner_uid <> reviewer_uid),
  CHECK (NOT (id = ANY(depends_on))),
  CHECK (cardinality(depends_on) <= 8),
  CHECK (char_length(title) BETWEEN 1 AND 120),
  CHECK (char_length(objective) BETWEEN 1 AND 2000),
  CHECK (char_length(acceptance) BETWEEN 1 AND 2000),
  CHECK (publication_ref IS NULL OR char_length(publication_ref) BETWEEN 1 AND 128),
  CHECK (char_length(proposer_uid) BETWEEN 1 AND 128),
  CHECK (char_length(owner_uid) BETWEEN 1 AND 128),
  CHECK (char_length(reviewer_uid) BETWEEN 1 AND 128)
);

CREATE INDEX IF NOT EXISTS room_task_room
  ON room_task(tenant, room, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS room_task_owner
  ON room_task(tenant, room, owner_uid, state);
CREATE INDEX IF NOT EXISTS room_task_deps
  ON room_task USING GIN (depends_on);

-- Immutable action log: one row per accepted task version (1..N contiguous).
-- Only INSERT/SELECT from application code; rows disappear only when the room
-- or task is cascade-deleted. `create` is the only action without a from_state;
-- `return` is the only action with a note; `block` (system) is the only action
-- with a reason.
CREATE TABLE IF NOT EXISTS room_task_action (
  tenant text NOT NULL,
  room text NOT NULL,
  task uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  action text NOT NULL
    CHECK (action IN ('create','accept','decline','start','submit','approve','return','cancel','block','resume')),
  actor_uid text NOT NULL,
  from_state text,
  to_state text NOT NULL CHECK (to_state IN ('proposed','accepted','running','submitted','accepted_done','declined','blocked','cancelled')),
  attempt_id uuid,
  attempt_no integer,
  note text,
  reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, task, version),
  FOREIGN KEY (tenant, room, task) REFERENCES room_task(tenant, room, id) ON DELETE CASCADE,
  CHECK (from_state IS NULL OR from_state IN ('proposed','accepted','running','submitted','accepted_done','declined','blocked','cancelled')),
  CHECK ((action = 'create') = (from_state IS NULL)),
  CHECK ((action = 'return') = (note IS NOT NULL)),
  CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 200),
  CHECK ((action = 'block') = (reason IS NOT NULL)),
  CHECK (reason IS NULL OR reason IN ('dependency','revoked')),
  CHECK ((attempt_id IS NULL) = (attempt_no IS NULL)),
  CHECK (attempt_no IS NULL OR attempt_no >= 1)
);

CREATE INDEX IF NOT EXISTS room_task_action_room
  ON room_task_action(tenant, room, task, version);
CREATE INDEX IF NOT EXISTS room_task_action_created
  ON room_task_action(tenant, room, created_at, task, version);

-- Idempotency ledger shared by web and device domains: one row per accepted
-- (tenant, room, actor, requestId). Only the canonical payload SHA-256 digest
-- and the stored Result are kept; rejected requests are never written here.
CREATE TABLE IF NOT EXISTS room_task_request (
  tenant text NOT NULL,
  room text NOT NULL,
  actor_uid text NOT NULL,
  request_id text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  task uuid NOT NULL,
  digest text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, actor_uid, request_id),
  FOREIGN KEY (tenant, room, task) REFERENCES room_task(tenant, room, id) ON DELETE CASCADE
);
