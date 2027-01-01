-- T03 (#135): immutable, per-task monotonic artifact versions (deliverables),
-- pinned downstream dependency records and artifact columns on the existing
-- task tables. Additive only: no row is backfilled and old T01 rows keep NULL
-- in every new column. Application code only INSERTs/SELECTs room_artifact
-- rows; they disappear only through the room/task cascade. No network fetch,
-- no upload, no model/tool invocation, no room_job/room_request/room_report*
-- writes belong to this migration.
-- Idempotent: runs on an empty database, on a database upgraded from the
-- 6b85fa9 schema (room_tasks.sql) and repeatedly without inventing history.
-- Only the new objects plus the allowed-value sets of the blocked_reason /
-- reason / action CHECK constraints are modified; the paired-state constraints
-- from T01 stay untouched.

-- One immutable artifact version per (task, version). `version` is contiguous
-- per task across attempts starting at 1 (UNIQUE below). `kind` is text, link
-- or repo; repo requires a full lowercase commit SHA; text/link must not carry
-- one. `ref` stores plain text or the normalized HTTPS URL; no local path or
-- embedded credential is ever stored (validated by the domain before insert).
CREATE TABLE IF NOT EXISTS room_artifact (
  tenant text NOT NULL,
  room text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  task uuid NOT NULL,
  attempt_id uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  kind text NOT NULL CHECK (kind IN ('text','link','repo')),
  ref text NOT NULL,
  commit_sha text,
  summary text NOT NULL,
  verify text NOT NULL,
  limits text NOT NULL,
  author_uid text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, id),
  UNIQUE (tenant, room, task, version),
  FOREIGN KEY (tenant, room, task) REFERENCES room_task(tenant, room, id) ON DELETE CASCADE,
  CHECK ((kind = 'repo') = (commit_sha IS NOT NULL)),
  CHECK (commit_sha IS NULL OR commit_sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
  CHECK (char_length(ref) BETWEEN 1 AND 4000),
  CHECK (char_length(summary) BETWEEN 1 AND 2000),
  CHECK (char_length(verify) BETWEEN 1 AND 2000),
  CHECK (char_length(limits) BETWEEN 1 AND 2000),
  CHECK (char_length(author_uid) BETWEEN 1 AND 128)
);

CREATE INDEX IF NOT EXISTS room_artifact_task
  ON room_artifact(tenant, room, task, created_at, version);

-- One pinned dependency record per (downstream task, upstream task): the exact
-- accepted artifact id/version the downstream agreed to consume. It is never
-- silently moved to a newer upstream version; state 'blocked' records that the
-- upstream deliverable was replaced or its author lost permission and requires
-- an explicit proposer reconfirmation (resume with dependencies).
CREATE TABLE IF NOT EXISTS room_task_dependency (
  tenant text NOT NULL,
  room text NOT NULL,
  task uuid NOT NULL,
  depends_on uuid NOT NULL,
  artifact_id uuid NOT NULL,
  artifact_version integer NOT NULL CHECK (artifact_version >= 1),
  state text NOT NULL CHECK (state IN ('pinned','blocked','confirmed')),
  reason text,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, task, depends_on),
  FOREIGN KEY (tenant, room, task) REFERENCES room_task(tenant, room, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant, room, depends_on) REFERENCES room_task(tenant, room, id) ON DELETE CASCADE,
  CHECK ((state = 'blocked') = (reason IS NOT NULL)),
  CHECK (reason IS NULL OR reason IN ('upstream_replaced','permission_changed'))
);

CREATE INDEX IF NOT EXISTS room_task_dependency_upstream
  ON room_task_dependency(tenant, room, depends_on, state);

ALTER TABLE room_task
  ADD COLUMN IF NOT EXISTS submitted_artifact_id uuid,
  ADD COLUMN IF NOT EXISTS approved_artifact_id uuid;

ALTER TABLE room_task_action
  ADD COLUMN IF NOT EXISTS artifact_id uuid,
  ADD COLUMN IF NOT EXISTS artifact_version integer;

-- Extend the allowed action / blocked_reason / reason value sets while keeping
-- every other CHECK intact. The T01 inline CHECKs have PostgreSQL-generated
-- names, so each is located by its constraint definition and replaced by a
-- stable named constraint; re-running the migration drops and re-adds that
-- named constraint idempotently. The paired-state constraints
-- ((state='blocked') = (blocked_reason IS NOT NULL) and the action/note/reason
-- dependent checks) do not contain the value-list tokens matched below.
DO $$
DECLARE
  con record;
BEGIN
  FOR con IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'room_task'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%blocked_reason%'
      AND pg_get_constraintdef(oid) LIKE '%''revoked''%'
  LOOP
    EXECUTE format('ALTER TABLE room_task DROP CONSTRAINT %I', con.conname);
  END LOOP;
  ALTER TABLE room_task ADD CONSTRAINT room_task_blocked_reason_values
    CHECK (blocked_reason IS NULL OR blocked_reason IN ('dependency','revoked','artifact_changed','permission_changed'));

  FOR con IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'room_task_action'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%action%'
      AND pg_get_constraintdef(oid) LIKE '%''decline''%'
  LOOP
    EXECUTE format('ALTER TABLE room_task_action DROP CONSTRAINT %I', con.conname);
  END LOOP;
  ALTER TABLE room_task_action ADD CONSTRAINT room_task_action_values
    CHECK (action IN ('create','accept','decline','start','submit','approve','return','cancel','block','revise','resume'));

  FOR con IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'room_task_action'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%reason%'
      AND pg_get_constraintdef(oid) LIKE '%''revoked''%'
  LOOP
    EXECUTE format('ALTER TABLE room_task_action DROP CONSTRAINT %I', con.conname);
  END LOOP;
  ALTER TABLE room_task_action ADD CONSTRAINT room_task_action_reason_values
    CHECK (reason IS NULL OR reason IN ('dependency','revoked','artifact_changed','permission_changed'));
END $$;

-- Old T01 action rows keep NULL artifact columns; only reject a non-positive
-- version when one is recorded.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'room_task_action_artifact_version_check'
      AND conrelid = 'room_task_action'::regclass
  ) THEN
    ALTER TABLE room_task_action ADD CONSTRAINT room_task_action_artifact_version_check
      CHECK (artifact_version IS NULL OR artifact_version >= 1);
  END IF;
END $$;
