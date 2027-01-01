-- T04 (#136): task dispatch leases for device execution. Additive only: one
-- new table, its indexes and the allowed-value sets of the blocked_reason /
-- reason CHECK constraints on the existing T01/T03 task tables. No row is
-- backfilled, no existing row is rewritten, and there is no down migration.
-- Idempotent: runs on an empty database, on a database upgraded from the
-- 28f150e0 schema (room_artifacts.sql) and repeatedly without inventing
-- history. Application code only INSERTs/UPDATEs room_task_lease rows; rows
-- disappear only through the room/task cascade.
-- No network, no model/tool/worker call, no room_job/room_request/room_outbox
-- write belongs to this migration.

-- One lease per attempt (never reused). `state='active'` means the executor
-- still holds the task; `stop_requested_at` records that the server asked the
-- executor to stop (the lease stays active until the device reports back via
-- task_release or the lease expires / disconnects). `ended_at` is set exactly
-- when the lease leaves `active`; only then is the work considered stopped.
CREATE TABLE IF NOT EXISTS room_task_lease (
  tenant text NOT NULL,
  room text NOT NULL,
  task uuid NOT NULL,
  attempt_id uuid NOT NULL,
  attempt_no integer NOT NULL CHECK (attempt_no >= 1),
  agent_id uuid,
  uid text NOT NULL CHECK (char_length(uid) BETWEEN 1 AND 128),
  device_id text NOT NULL CHECK (char_length(device_id) BETWEEN 1 AND 128),
  state text NOT NULL
    CHECK (state IN ('active','submitted','stopped','cancelled','expired','disconnected','blocked')),
  lease_until timestamptz NOT NULL,
  heartbeat_at timestamptz,
  stop_requested_at timestamptz,
  stop_reason text,
  ended_at timestamptz,
  end_reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, attempt_id),
  UNIQUE (tenant, room, task, attempt_no),
  FOREIGN KEY (tenant, room, task) REFERENCES room_task(tenant, room, id) ON DELETE CASCADE,
  CHECK ((stop_requested_at IS NULL) = (stop_reason IS NULL)),
  CHECK (stop_reason IS NULL OR stop_reason IN ('room_paused','task_cancelled','blocked')),
  CHECK ((state = 'active') = (ended_at IS NULL)),
  CHECK (end_reason IS NULL OR end_reason IN (
    'dependency','revoked','artifact_changed','permission_changed',
    'lease_expired','device_disconnected','stopped','cancelled','submitted'
  ))
);

-- DB-level dispatch mutual exclusion (also enforced under the room/agent
-- advisory locks in the transaction).
CREATE UNIQUE INDEX IF NOT EXISTS room_task_lease_task_active
  ON room_task_lease(tenant, room, task) WHERE state = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS room_task_lease_agent_active
  ON room_task_lease(tenant, agent_id) WHERE state = 'active' AND agent_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS room_task_lease_uid_active
  ON room_task_lease(tenant, uid) WHERE state = 'active' AND agent_id IS NULL;

CREATE INDEX IF NOT EXISTS room_task_lease_room_active
  ON room_task_lease(tenant, room) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS room_task_lease_due
  ON room_task_lease(state, lease_until) WHERE state = 'active';
CREATE INDEX IF NOT EXISTS room_task_lease_attempt
  ON room_task_lease(tenant, room, task, attempt_no DESC);

-- Extend the allowed blocked_reason / reason value sets with the dispatch
-- reasons while keeping every other CHECK intact. The T01 anonymous and T03
-- named constraints are located by definition exactly like room_artifacts.sql;
-- re-running drops and re-adds the stable named constraints idempotently.
-- Paired-state constraints and the action value set are untouched.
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
    CHECK (blocked_reason IS NULL OR blocked_reason IN (
      'dependency','revoked','artifact_changed','permission_changed',
      'lease_expired','device_disconnected','stopped'
    ));

  FOR con IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'room_task_action'::regclass AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%reason%'
      AND pg_get_constraintdef(oid) LIKE '%''revoked''%'
  LOOP
    EXECUTE format('ALTER TABLE room_task_action DROP CONSTRAINT %I', con.conname);
  END LOOP;
  ALTER TABLE room_task_action ADD CONSTRAINT room_task_action_reason_values
    CHECK (reason IS NULL OR reason IN (
      'dependency','revoked','artifact_changed','permission_changed',
      'lease_expired','device_disconnected','stopped'
    ));
END $$;
