CREATE TABLE IF NOT EXISTS oauth_pending (
 tenant text NOT NULL REFERENCES workspace(tenant),
 id text NOT NULL,
 kind text NOT NULL,
 payload jsonb NOT NULL,
 until_at timestamptz NOT NULL,
 PRIMARY KEY(tenant, id)
);
CREATE INDEX IF NOT EXISTS oauth_pending_exp ON oauth_pending(tenant, until_at);

CREATE TABLE IF NOT EXISTS oauth_clients (
 tenant text NOT NULL REFERENCES workspace(tenant),
 client_id text NOT NULL,
 name text NOT NULL,
 redirect_uris jsonb NOT NULL,
 internal boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(),
 last_used_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant, client_id)
);

CREATE TABLE IF NOT EXISTS oauth_codes (
 tenant text NOT NULL REFERENCES workspace(tenant),
 code_hash text NOT NULL,
 client_id text NOT NULL,
 payload jsonb NOT NULL,
 until_at timestamptz NOT NULL,
 PRIMARY KEY(tenant, code_hash)
);
CREATE INDEX IF NOT EXISTS oauth_codes_exp ON oauth_codes(tenant, until_at);

CREATE TABLE IF NOT EXISTS oauth_tokens (
 tenant text NOT NULL REFERENCES workspace(tenant),
 id text NOT NULL,
 access_hash text NOT NULL,
 refresh_hash text NOT NULL,
 prev_refresh_hash text,
 client_id text NOT NULL,
 client_name text NOT NULL,
 uid text NOT NULL,
 epoch integer NOT NULL,
 actions jsonb NOT NULL,
 task text,
 autonomous boolean NOT NULL DEFAULT false,
 external boolean NOT NULL DEFAULT true,
 access_exp timestamptz NOT NULL,
 refresh_exp timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 last_used_at timestamptz NOT NULL DEFAULT now(),
 revoked_at timestamptz,
 PRIMARY KEY(tenant, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS oauth_tokens_access ON oauth_tokens(tenant, access_hash);
CREATE UNIQUE INDEX IF NOT EXISTS oauth_tokens_refresh ON oauth_tokens(tenant, refresh_hash);
CREATE INDEX IF NOT EXISTS oauth_tokens_prev_refresh ON oauth_tokens(tenant, prev_refresh_hash) WHERE prev_refresh_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS oauth_tokens_owner ON oauth_tokens(tenant, uid) WHERE revoked_at IS NULL;

INSERT INTO version_log(version) VALUES (3) ON CONFLICT DO NOTHING;
