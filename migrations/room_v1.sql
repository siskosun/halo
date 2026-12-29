CREATE TABLE IF NOT EXISTS room (
  tenant text NOT NULL REFERENCES workspace(tenant), id text NOT NULL,
  chat_id text NOT NULL, owner text NOT NULL,
  state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','paused','ended')),
  revision integer NOT NULL DEFAULT 1, next_seq integer NOT NULL DEFAULT 1,
  expires timestamptz NOT NULL DEFAULT clock_timestamp() + interval '24 hours',
  members_snapshot jsonb NOT NULL, PRIMARY KEY(tenant,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS room_open ON room(tenant,chat_id) WHERE state <> 'ended';
CREATE INDEX IF NOT EXISTS room_expiry ON room(tenant,expires);

CREATE TABLE IF NOT EXISTS room_member (
  tenant text NOT NULL, room text NOT NULL, uid text NOT NULL, epoch integer NOT NULL,
  slot text NOT NULL CHECK(slot IN ('A','B')), device text, consent boolean NOT NULL DEFAULT false,
  seen timestamptz, withdrawn boolean NOT NULL DEFAULT false,
  PRIMARY KEY(tenant,room,uid), UNIQUE(tenant,room,slot),
  FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS room_by_user ON room_member(tenant,uid);

CREATE TABLE IF NOT EXISTS room_event (
  tenant text NOT NULL, room text NOT NULL, seq integer NOT NULL,
  actor text NOT NULL, kind text NOT NULL, text text NOT NULL, revision integer NOT NULL,
  PRIMARY KEY(tenant,room,seq),
  FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE
);

-- Device ids are snapshots: Duet prunes revoked devices independently.
CREATE TABLE IF NOT EXISTS room_job (
  tenant text NOT NULL, id text NOT NULL, room text NOT NULL, revision integer NOT NULL,
  slot text NOT NULL, events jsonb NOT NULL, state text NOT NULL DEFAULT 'pending',
  device text NOT NULL, deadline timestamptz,
  PRIMARY KEY(tenant,id),
  FOREIGN KEY(tenant,room,slot) REFERENCES room_member(tenant,room,slot) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS room_busy ON room_job(tenant,room) WHERE state IN ('pending','claimed');
CREATE INDEX IF NOT EXISTS room_jobs ON room_job(tenant,room,revision);

CREATE TABLE IF NOT EXISTS room_inbox (
  tenant text NOT NULL REFERENCES workspace(tenant), chat_id text NOT NULL, message_id text NOT NULL,
  ordinal bigint GENERATED ALWAYS AS IDENTITY, received timestamptz NOT NULL DEFAULT clock_timestamp(),
  input jsonb, state text NOT NULL DEFAULT 'pending', result jsonb,
  PRIMARY KEY(tenant,chat_id,message_id)
);
CREATE INDEX IF NOT EXISTS room_head ON room_inbox(tenant,chat_id,ordinal) WHERE state='pending';
CREATE INDEX IF NOT EXISTS room_retention ON room_inbox(tenant,received);

CREATE TABLE IF NOT EXISTS room_outbox (
  tenant text NOT NULL, id text NOT NULL, room text NOT NULL, revision integer NOT NULL,
  seq integer NOT NULL, text text NOT NULL, state text NOT NULL DEFAULT 'pending',
  uuid uuid NOT NULL, remote_id text,
  PRIMARY KEY(tenant,id), UNIQUE(tenant,uuid),
  FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS room_delivery ON room_outbox(tenant,room,state,seq);
