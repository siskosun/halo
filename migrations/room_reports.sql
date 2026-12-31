-- C01 (#160): report conventions per owner, topic, work and audience, and the
-- single policy decision (stop / review / freeze / widen confirmation).
-- Decision and storage only: nothing here sends anything, writes outbox rows,
-- touches room state/revision/jobs/requests or pauses a room.
-- Idempotent: runs on an empty database, on a database upgraded from the
-- 3344ae0 schema (room_sync / room_profiles / room_controls) and repeatedly
-- without inventing history. Only additive tables/indexes; no legacy row is
-- modified and no column is dropped.

-- One report convention. `policy_version` is this report's own CAS version
-- (1 at creation, +1 per accepted change), independent from room.revision.
-- `group_chat_id` / `members_snapshot` are the baseline recorded at creation
-- and at the last accepted widening confirmation; a drift freezes auto
-- outbound. work_ref is a local opaque reference: never parsed, never public.
CREATE TABLE IF NOT EXISTS room_report (
  tenant text NOT NULL,
  room text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  topic_id uuid NOT NULL,
  owner_uid text NOT NULL,
  agent_id uuid,
  task_id text,
  work_ref text,
  audience text NOT NULL CHECK (audience IN ('self','room','group')),
  mode text NOT NULL DEFAULT 'review'
    CHECK (mode IN ('off','review','final','milestone','live')),
  trigger text NOT NULL DEFAULT 'on_result'
    CHECK (trigger IN ('manual','on_result','on_milestone','on_progress')),
  expires timestamptz NOT NULL,
  task_deadline timestamptz,
  policy_version integer NOT NULL DEFAULT 1 CHECK (policy_version >= 1),
  state text NOT NULL DEFAULT 'active'
    CHECK (state IN ('active','frozen','expired')),
  consent boolean NOT NULL DEFAULT false,
  group_chat_id text,
  members_snapshot jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, id),
  FOREIGN KEY (tenant, room) REFERENCES room(tenant, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant, room, topic_id) REFERENCES room_topic(tenant, room, id),
  CHECK (task_id IS NULL OR (char_length(task_id) BETWEEN 1 AND 128)),
  CHECK (work_ref IS NULL OR work_ref ~ '^[A-Za-z0-9_.:-]{1,128}$'),
  CHECK (members_snapshot IS NULL OR jsonb_typeof(members_snapshot) = 'array')
);

CREATE INDEX IF NOT EXISTS room_report_owner
  ON room_report(tenant, room, owner_uid, created_at);

-- Per-report author rows. The creator is always one author row; co-authors
-- start at max_audience 'self' with consent=false and never add authority by
-- themselves. The effective audience is the narrowest of the owner report
-- audience, the room policy cap and every active author row; any revoked row
-- narrows it to 'self' and freezes the report. Leaving the room only flips
-- state to 'revoked' (no FK to room_member on purpose: the row is kept).
CREATE TABLE IF NOT EXISTS room_report_author (
  tenant text NOT NULL,
  room text NOT NULL,
  report uuid NOT NULL,
  uid text NOT NULL,
  max_audience text NOT NULL DEFAULT 'self'
    CHECK (max_audience IN ('self','room','group')),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active','revoked')),
  consent boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, report, uid),
  FOREIGN KEY (tenant, room, report)
    REFERENCES room_report(tenant, room, id) ON DELETE CASCADE
);

-- Pending confirmations. widen_auto holds the plan (target + checklist) that
-- must be confirmed again in the same transaction before it takes effect.
-- ambiguous_text is the only stored free text: the owner's unresolved
-- instruction, kept verbatim for the owner only. At most one pending row per
-- report (partial unique index).
CREATE TABLE IF NOT EXISTS room_report_pending (
  tenant text NOT NULL,
  room text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  report uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('widen_auto','ambiguous_text')),
  base_version integer NOT NULL CHECK (base_version >= 1),
  plan jsonb NOT NULL DEFAULT '{}'::jsonb,
  original_text text,
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','confirmed','withdrawn','expired','stale','superseded')),
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires timestamptz NOT NULL,
  decided_at timestamptz,
  PRIMARY KEY (tenant, room, id),
  FOREIGN KEY (tenant, room, report)
    REFERENCES room_report(tenant, room, id) ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS room_report_pending_one
  ON room_report_pending(tenant, room, report) WHERE state = 'pending';

-- Append-only change log; one row per policy version, versions are contiguous
-- and never rewritten. detail is owner-only (instruction original text etc.).
CREATE TABLE IF NOT EXISTS room_report_change (
  tenant text NOT NULL,
  room text NOT NULL,
  report uuid NOT NULL,
  version integer NOT NULL CHECK (version >= 1),
  actor_uid text NOT NULL,
  source text NOT NULL
    CHECK (source IN ('web','device','instruction','author','policy','expiry','system')),
  decision text NOT NULL,
  mode text,
  audience text,
  trigger text,
  effective_audience text,
  state text,
  detail jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, report, version),
  FOREIGN KEY (tenant, room, report)
    REFERENCES room_report(tenant, room, id) ON DELETE CASCADE
);

-- Idempotency domain shared by web and device: tenant + room + caller uid +
-- requestId. Only terminal results with persisted side effects are recorded
-- (accepted change or confirm_required); rejections are never recorded so a
-- corrected retry re-executes. Same requestId with a different payload digest
-- answers conflict without side effects.
CREATE TABLE IF NOT EXISTS room_report_request (
  tenant text NOT NULL,
  room text NOT NULL,
  uid text NOT NULL,
  client_id text NOT NULL CHECK (client_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  command text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, uid, client_id),
  FOREIGN KEY (tenant, room) REFERENCES room(tenant, id) ON DELETE CASCADE
);
