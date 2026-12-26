-- Workspace sequence and the domain delta commit together. Legacy writers
-- cannot advance the sequence or initialise a tenant after this migration.
CREATE OR REPLACE FUNCTION require_xc_writer() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('wanba.writer_version', true) IS DISTINCT FROM '11' THEN
    RAISE EXCEPTION 'workspace requires writer version 11' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER xc_writer BEFORE INSERT OR UPDATE ON workspace
  FOR EACH ROW EXECUTE FUNCTION require_xc_writer();
INSERT INTO version_log(version) VALUES (11) ON CONFLICT DO NOTHING;
