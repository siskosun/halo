-- C02 (#161): report delivery outbox and the last confirmed public snapshot.
-- Additive only: two new tables and their indexes, idempotent on an empty
-- database and on a database upgraded from every earlier room schema,
-- repeatedly without backfilling or inventing history. No existing table is
-- altered and no trigger is created.
--
-- room_report_outbox is one delivery unit: a single accepted public summary
-- for one (report, audience). Rows only hold the authorised public summary,
-- the fixed rendered text and delivery bookkeeping; drafts, private text,
-- tokens, uids and links never enter this table.
-- room_report_public holds only the last confirmed snapshot per
-- (report, audience) and is written only when a delivery is confirmed.

CREATE TABLE IF NOT EXISTS room_report_outbox (
  tenant text NOT NULL,
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  room text NOT NULL,
  report uuid NOT NULL,
  audience text NOT NULL,
  kind text NOT NULL,
  phase text NOT NULL,
  terminal_basis text,
  artifact_version integer NOT NULL CHECK (artifact_version >= 1),
  policy_version integer NOT NULL CHECK (policy_version >= 1),
  source_event_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  summary jsonb NOT NULL,
  text text NOT NULL,
  channel text NOT NULL,
  uuid uuid NOT NULL,
  digest text NOT NULL,
  manual_approval boolean NOT NULL DEFAULT false,
  device_id text,
  state text NOT NULL DEFAULT 'pending',
  merged_into uuid,
  attempts integer NOT NULL DEFAULT 0,
  first_attempt timestamptz,
  retry_at timestamptz,
  remote_id text,
  needs_check boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  delivered_at timestamptz,
  PRIMARY KEY (tenant, id),
  UNIQUE (tenant, uuid),
  CONSTRAINT room_report_outbox_audience_check
    CHECK (audience IN ('room', 'group')),
  CONSTRAINT room_report_outbox_kind_check
    CHECK (kind IN ('progress', 'terminal')),
  CONSTRAINT room_report_outbox_phase_check
    CHECK (phase IN ('started', 'progress', 'blocked', 'terminal')),
  CONSTRAINT room_report_outbox_terminal_basis_check
    CHECK (
      terminal_basis IS NULL
      OR terminal_basis IN ('result', 'not_reproduced', 'failed')
    ),
  CONSTRAINT room_report_outbox_terminal_shape_check
    CHECK (
      (phase = 'terminal') = (kind = 'terminal')
      AND (phase = 'terminal') = (terminal_basis IS NOT NULL)
    ),
  CONSTRAINT room_report_outbox_source_check
    CHECK (source_event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  CONSTRAINT room_report_outbox_channel_check
    CHECK (channel IN ('web', 'feishu')),
  CONSTRAINT room_report_outbox_state_check
    CHECK (state IN ('pending', 'delivered', 'cancelled', 'uncertain', 'merged')),
  CONSTRAINT room_report_outbox_room_fkey
    FOREIGN KEY (tenant, room) REFERENCES room(tenant, id) ON DELETE CASCADE,
  CONSTRAINT room_report_outbox_report_fkey
    FOREIGN KEY (tenant, room, report)
    REFERENCES room_report(tenant, room, id) ON DELETE CASCADE
);

-- Unique key: one row per report + event + audience (replays and conflicts).
CREATE UNIQUE INDEX IF NOT EXISTS room_report_outbox_event
  ON room_report_outbox(tenant, room, report, source_event_id, audience);
-- Terminal key: one final conclusion per report and audience. The key is held
-- by pending, delivered, uncertain/needs-check and attempted terminal rows. A
-- row cancelled before any attempt (state='cancelled' AND attempts=0) was
-- never sent and never confirmed, so it releases the key and a later policy
-- version or device can still deliver the final conclusion.
CREATE UNIQUE INDEX IF NOT EXISTS room_report_outbox_terminal
  ON room_report_outbox(tenant, room, report, audience)
  WHERE kind = 'terminal' AND NOT (state = 'cancelled' AND attempts = 0);
-- Single allowed live entry message per report and audience (including
-- cancelled / merged history rows: once an entry existed no further live
-- progress message is opened).
CREATE UNIQUE INDEX IF NOT EXISTS room_report_outbox_entry
  ON room_report_outbox(tenant, room, report, audience)
  WHERE kind = 'progress' AND channel = 'feishu';
-- Manual approval sends one designated artifact version once.
CREATE UNIQUE INDEX IF NOT EXISTS room_report_outbox_manual
  ON room_report_outbox(tenant, room, report, audience, artifact_version)
  WHERE manual_approval;
CREATE INDEX IF NOT EXISTS room_report_outbox_due
  ON room_report_outbox(tenant, room, state, channel);
CREATE INDEX IF NOT EXISTS room_report_outbox_quarantine
  ON room_report_outbox(tenant, room, report, audience)
  WHERE state = 'uncertain' OR needs_check;

CREATE TABLE IF NOT EXISTS room_report_public (
  tenant text NOT NULL,
  room text NOT NULL,
  report uuid NOT NULL,
  audience text NOT NULL,
  phase text NOT NULL,
  terminal_basis text,
  round integer NOT NULL CHECK (round >= 1),
  artifact_version integer NOT NULL,
  policy_version integer NOT NULL,
  source_event_id text NOT NULL,
  occurred_at timestamptz NOT NULL,
  delivered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, room, report, audience),
  CONSTRAINT room_report_public_audience_check
    CHECK (audience IN ('room', 'group')),
  CONSTRAINT room_report_public_phase_check
    CHECK (phase IN ('started', 'progress', 'blocked', 'terminal')),
  CONSTRAINT room_report_public_terminal_basis_check
    CHECK (
      terminal_basis IS NULL
      OR terminal_basis IN ('result', 'not_reproduced', 'failed')
    ),
  CONSTRAINT room_report_public_shape_check
    CHECK ((phase = 'terminal') = (terminal_basis IS NOT NULL)),
  CONSTRAINT room_report_public_report_fkey
    FOREIGN KEY (tenant, room, report)
    REFERENCES room_report(tenant, room, id) ON DELETE CASCADE
);
