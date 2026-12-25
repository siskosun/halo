ALTER TABLE sessions ADD COLUMN IF NOT EXISTS absolute_until timestamptz;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS authenticated_at timestamptz;

-- Existing sessions predate the absolute-lifetime record. End them at their
-- current deadline instead of inventing an earlier login time.
UPDATE sessions
   SET authenticated_at = COALESCE(authenticated_at, now() - interval '15 minutes'),
       absolute_until = COALESCE(absolute_until, greatest(until_at, now()))
 WHERE absolute_until IS NULL OR authenticated_at IS NULL;

ALTER TABLE sessions ALTER COLUMN absolute_until SET NOT NULL;
ALTER TABLE sessions ALTER COLUMN authenticated_at SET NOT NULL;

INSERT INTO version_log(version) VALUES (10) ON CONFLICT DO NOTHING;
