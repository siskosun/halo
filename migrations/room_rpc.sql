ALTER TABLE room_member ADD COLUMN IF NOT EXISTS mode text CHECK(mode IN ('review','auto'));
