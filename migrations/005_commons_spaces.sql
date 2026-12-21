ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS commons_only boolean NOT NULL DEFAULT false;
ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS include_commons boolean NOT NULL DEFAULT false;
INSERT INTO version_log(version) VALUES (5) ON CONFLICT DO NOTHING;
