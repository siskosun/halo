-- NULL identifies legacy grants. An explicit empty array grants no publishing rights.
ALTER TABLE oauth_tokens ADD COLUMN IF NOT EXISTS publish_spaces jsonb;
