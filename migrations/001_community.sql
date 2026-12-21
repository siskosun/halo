CREATE TABLE IF NOT EXISTS workspace (
 tenant text PRIMARY KEY, seq bigint NOT NULL DEFAULT 0,
 ready boolean NOT NULL DEFAULT false, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS record (
 tenant text NOT NULL REFERENCES workspace(tenant), kind text NOT NULL, id text NOT NULL,
 body jsonb NOT NULL, PRIMARY KEY(tenant,kind,id), CHECK(body ? 'id' and body->>'id'=id)
);
CREATE INDEX IF NOT EXISTS product_lookup ON record(tenant,kind,(body->>'product'),(body->>'release'));
CREATE INDEX IF NOT EXISTS owner_lookup ON record(tenant,kind,(body->>'owner'));
CREATE UNIQUE INDEX IF NOT EXISTS unique_issuance ON record(tenant,(body->>'key')) WHERE kind='issues';
CREATE UNIQUE INDEX IF NOT EXISTS single_current ON record(tenant,(body->>'series')) WHERE kind='claims' AND body->>'state'='active';
CREATE TABLE IF NOT EXISTS changes (
 tenant text NOT NULL, seq bigint NOT NULL, delta jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant,seq)
);
CREATE TABLE IF NOT EXISTS sessions (
 tenant text NOT NULL, token_hash text NOT NULL, profile jsonb NOT NULL, until_at timestamptz NOT NULL, PRIMARY KEY(tenant,token_hash)
);
CREATE TABLE IF NOT EXISTS version_log (version integer PRIMARY KEY, installed_at timestamptz not null default now());
INSERT INTO version_log(version) VALUES (1) ON CONFLICT DO NOTHING;
