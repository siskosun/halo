-- B12 (#165): short-lived, opaque return references for the owner's own
-- private todo (B06 room_invitation). Only the SHA-256 digest of a reference
-- is stored: the raw "rr_..." value is never persisted, never logged and never
-- written to the timeline, outbox, audit or group messages. A reference grants
-- no access by itself: every resolve re-verifies tenant, uid, the owner's own
-- invitation, expiry, membership/directory/epoch/session and the current room
-- revision through the single B06 access chain.
-- Idempotent: runs on an empty database, on a database upgraded from the
-- previous schema and repeatedly without side effects. Only additive: no
-- existing table, column, constraint or row is touched.

CREATE TABLE IF NOT EXISTS room_todo_ref (
  tenant text NOT NULL,
  ref_hash text NOT NULL CHECK (ref_hash ~ '^[0-9a-f]{64}$'),
  room text NOT NULL,
  invitation uuid NOT NULL,
  owner_uid text NOT NULL,
  expires timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant, ref_hash),
  FOREIGN KEY (tenant, room, invitation) REFERENCES room_invitation(tenant, room, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS room_todo_ref_invitation
  ON room_todo_ref(tenant, room, invitation, created_at DESC);
CREATE INDEX IF NOT EXISTS room_todo_ref_expires
  ON room_todo_ref(tenant, expires);
