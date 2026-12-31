-- CTRL (#149): control receipts for collabV1 (append / replace / interrupt /
-- pause / resume / end).
-- Idempotent: runs on an empty database, on a database upgraded from the
-- earlier room schema (room_requests / room_topics / room_sync /
-- room_profiles) and repeatedly without inventing history. Only additive
-- tables/columns; every legacy row keeps its meaning and keeps NULL / 0 in the
-- new columns.

-- One accepted control: the payload digest for idempotent replay and the
-- stored Result + Receipt returned verbatim on replay. The receipt never
-- stores drafts, rejected bodies, tids, devices or profiles. source_seq is the
-- optional requirement anchor of append/replace, so a delivered replace can
-- supersede the requirement it targets without touching room_event rows.
CREATE TABLE IF NOT EXISTS room_control (
  tenant text NOT NULL,
  room text NOT NULL,
  topic_id uuid NOT NULL,
  actor_uid text NOT NULL,
  request_id text NOT NULL CHECK (request_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  digest text NOT NULL,
  action text NOT NULL CHECK (action IN ('append','replace','interrupt','pause','resume','end')),
  source_seq integer CHECK (source_seq IS NULL OR source_seq >= 1),
  result jsonb NOT NULL,
  receipt jsonb,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant,room,topic_id,actor_uid,request_id),
  FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS room_control_room
  ON room_control(tenant,room,topic_id,created_at);

-- Per-turn control bookkeeping. reissue_count counts the single interrupt
-- re-answer of a turn ("每轮只重答一次"); cancel_reason records why a turn was
-- cancelled or returned to pending by a control (interrupted / paused / ended).
-- Legacy turns keep reissue_count = 0 and cancel_reason IS NULL.
ALTER TABLE room_request_turn
  ADD COLUMN IF NOT EXISTS reissue_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cancel_reason text;
