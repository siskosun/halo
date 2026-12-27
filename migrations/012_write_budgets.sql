CREATE TABLE IF NOT EXISTS write_budgets (
  tenant text NOT NULL,
  bucket text NOT NULL,
  events bigint[] NOT NULL CHECK (cardinality(events) > 0),
  expires_at bigint NOT NULL,
  PRIMARY KEY (tenant, bucket)
);
CREATE INDEX IF NOT EXISTS write_budgets_expiry ON write_budgets(tenant, expires_at);
INSERT INTO version_log(version) VALUES (12) ON CONFLICT DO NOTHING;
