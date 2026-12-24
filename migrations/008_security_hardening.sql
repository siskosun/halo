CREATE INDEX IF NOT EXISTS oauth_pending_kind_until ON oauth_pending(tenant, kind, until_at);
CREATE INDEX IF NOT EXISTS oauth_pending_kind_src ON oauth_pending(tenant, kind, ((payload->>'_src')));

INSERT INTO version_log(version) VALUES (8) ON CONFLICT DO NOTHING;
