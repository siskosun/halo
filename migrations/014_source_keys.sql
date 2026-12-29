-- Stop legacy writers before switching to exact source keys.
CREATE OR REPLACE FUNCTION require_xc_writer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('wanba.writer_version', true) IS DISTINCT FROM '14' THEN
    RAISE EXCEPTION 'workspace requires writer version 14' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
INSERT INTO version_log(version) VALUES (14) ON CONFLICT DO NOTHING;
