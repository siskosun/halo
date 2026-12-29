ALTER TABLE room_event ADD COLUMN IF NOT EXISTS source text,
 ADD COLUMN IF NOT EXISTS public_text text;
CREATE INDEX IF NOT EXISTS room_outbox_seq ON room_outbox(tenant,room,seq);
CREATE TABLE IF NOT EXISTS room_web_request (
 tenant text NOT NULL, room text NOT NULL, uid text NOT NULL, client_id text NOT NULL,
 command text NOT NULL, result jsonb NOT NULL,
 PRIMARY KEY(tenant,room,uid,client_id),
 FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE
);
