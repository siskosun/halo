CREATE TABLE IF NOT EXISTS rate_limits (
 tenant text NOT NULL,
 bucket text NOT NULL,
 window_start bigint NOT NULL,
 hits integer NOT NULL DEFAULT 1,
 PRIMARY KEY(tenant, bucket, window_start)
);
CREATE INDEX IF NOT EXISTS rate_limits_exp ON rate_limits(tenant, window_start);
INSERT INTO version_log(version) VALUES (6) ON CONFLICT DO NOTHING;
