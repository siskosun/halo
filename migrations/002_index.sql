-- Hot and archived receipts use the same logical keys and backup format.
CREATE TABLE IF NOT EXISTS journal (LIKE record INCLUDING DEFAULTS INCLUDING CONSTRAINTS, PRIMARY KEY(tenant,kind,id));
CREATE TABLE IF NOT EXISTS journal_archive (LIKE journal INCLUDING DEFAULTS INCLUDING CONSTRAINTS, PRIMARY KEY(tenant,kind,id));
CREATE TABLE IF NOT EXISTS changes_archive (LIKE changes INCLUDING DEFAULTS INCLUDING CONSTRAINTS, PRIMARY KEY(tenant,seq));
CREATE INDEX IF NOT EXISTS review_cost ON journal(tenant,(body->>'product'),(body->>'slot')) WHERE kind='audit' AND body->>'op'='review';
CREATE INDEX IF NOT EXISTS old_review_cost ON journal_archive(tenant,(body->>'product'),(body->>'slot')) WHERE kind='audit' AND body->>'op'='review';
CREATE INDEX IF NOT EXISTS review_subject ON journal(tenant,(body->>'subject')) WHERE kind='audit' AND body->>'op'='review';
CREATE INDEX IF NOT EXISTS old_subject ON journal_archive(tenant,(body->>'subject')) WHERE kind='audit' AND body->>'op'='review';
CREATE INDEX IF NOT EXISTS journal_time ON journal(tenant,((body->>'at')::bigint));
CREATE INDEX IF NOT EXISTS record_claim ON record(tenant,kind,(body->>'claim'));
CREATE INDEX IF NOT EXISTS record_issue ON record(tenant,kind,(body->>'issue'));
CREATE INDEX IF NOT EXISTS record_task ON record(tenant,kind,(body->>'task'));
CREATE INDEX IF NOT EXISTS record_packet ON record(tenant,kind,(body->>'packet'));
CREATE INDEX IF NOT EXISTS source_revision ON record(tenant,(body->>'source'),(body->>'revision')) WHERE kind='evidence';
CREATE INDEX IF NOT EXISTS record_topic ON record(tenant,kind,(body->>'topic'));
CREATE INDEX IF NOT EXISTS grant_lookup ON record(tenant,(body->>'digest')) WHERE kind='grants';
CREATE INDEX IF NOT EXISTS due_delivery ON record(tenant,((body->>'next')::bigint)) WHERE kind='outbox' AND body->>'state' NOT IN ('done','manual');
CREATE INDEX IF NOT EXISTS event_pending ON record(tenant,kind,(body->>'state')) WHERE kind='events';
CREATE INDEX IF NOT EXISTS knowledge_usage ON record(tenant,(body->>'claim')) WHERE kind='issues' AND body->>'verified'='true';
CREATE TABLE IF NOT EXISTS search_doc(tenant text NOT NULL,id text NOT NULL,product text NOT NULL,release text NOT NULL,terms text[] NOT NULL,normalized jsonb NOT NULL,conditions jsonb NOT NULL,rev text NOT NULL,PRIMARY KEY(tenant,id));
CREATE INDEX IF NOT EXISTS search_scope ON search_doc(tenant,product,release);
CREATE INDEX IF NOT EXISTS search_terms ON search_doc USING gin(terms);
CREATE TABLE IF NOT EXISTS upkeep(tenant text PRIMARY KEY,last_sweep bigint NOT NULL DEFAULT 0,dirty boolean NOT NULL DEFAULT true);
-- A missing effect, notice or dispatch record schedules an integrity pass even for completed incidents.
CREATE OR REPLACE FUNCTION community_dirty() RETURNS trigger AS $$
BEGIN
 IF OLD.kind IN ('effects','notices','outbox') THEN
  INSERT INTO upkeep(tenant,dirty) VALUES(OLD.tenant,true) ON CONFLICT (tenant) DO UPDATE SET dirty=true;
 END IF;
 RETURN OLD;
END $$ LANGUAGE plpgsql;
CREATE OR REPLACE TRIGGER community_delete AFTER DELETE ON record FOR EACH ROW EXECUTE FUNCTION community_dirty();
INSERT INTO journal SELECT * FROM record WHERE kind IN ('audit','ops') ON CONFLICT DO NOTHING;
DELETE FROM record WHERE kind IN ('audit','ops');
INSERT INTO version_log(version) VALUES (2) ON CONFLICT DO NOTHING;
