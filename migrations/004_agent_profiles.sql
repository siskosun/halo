ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS agent_profile_id text;
INSERT INTO version_log(version) VALUES (4) ON CONFLICT DO NOTHING;
