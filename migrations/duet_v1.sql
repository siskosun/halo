-- Additive, deliberately independent of community projections, search and the writer gate.
CREATE TABLE IF NOT EXISTS duet_device (
  tenant text NOT NULL REFERENCES workspace(tenant), id text NOT NULL,
  token_hash text NOT NULL, pub text NOT NULL, uid text, epoch int,
  created_at timestamptz NOT NULL DEFAULT now(), expires timestamptz NOT NULL,
  seen timestamptz, revoked boolean NOT NULL DEFAULT false,
  PRIMARY KEY (tenant,id), UNIQUE (tenant,token_hash)
);
CREATE TABLE IF NOT EXISTS duet_room (
  tenant text NOT NULL REFERENCES workspace(tenant), id text NOT NULL,
  a text NOT NULL, b text NOT NULL, a_epoch int NOT NULL, b_epoch int NOT NULL,
  host text NOT NULL, guest text, state text NOT NULL DEFAULT 'pending',
  budget int NOT NULL, expires timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  offers jsonb NOT NULL DEFAULT '{}', items jsonb NOT NULL DEFAULT '[]', final_digest text,
  PRIMARY KEY (tenant,id), CHECK(a<>b), CHECK (budget BETWEEN 2 AND 100 AND budget%2=0),
  CHECK(state IN ('pending','active','declined','stopped','done'))
);
CREATE TABLE IF NOT EXISTS duet_rate (
  tenant text NOT NULL, bucket text NOT NULL, until_at timestamptz NOT NULL,
  hits integer NOT NULL, PRIMARY KEY(tenant,bucket)
);

-- IF NOT EXISTS only checks names. Accept the original 1.2 tables without
-- rewriting any rows. Fail the enclosing Store migration on incompatible DDL.
DO $duet$
DECLARE
  expected record;
  rel regclass;
  actual text[];
BEGIN
  FOR expected IN SELECT * FROM (VALUES
    ('duet_device', ARRAY[
      'tenant text NOT NULL', 'id text NOT NULL', 'token_hash text NOT NULL',
      'pub text NOT NULL', 'uid text', 'epoch integer',
      'created_at timestamp with time zone NOT NULL DEFAULT now()',
      'expires timestamp with time zone NOT NULL', 'seen timestamp with time zone',
      'revoked boolean NOT NULL DEFAULT false'
    ], ARRAY[
      'PRIMARY KEY (tenant, id)', 'UNIQUE (tenant, token_hash)',
      'FOREIGN KEY (tenant) REFERENCES workspace(tenant)'
    ]),
    ('duet_room', ARRAY[
      'tenant text NOT NULL', 'id text NOT NULL', 'a text NOT NULL', 'b text NOT NULL',
      'a_epoch integer NOT NULL', 'b_epoch integer NOT NULL', 'host text NOT NULL', 'guest text',
      'state text NOT NULL DEFAULT ''pending''::text', 'budget integer NOT NULL',
      'expires timestamp with time zone NOT NULL',
      'created_at timestamp with time zone NOT NULL DEFAULT now()',
      'offers jsonb NOT NULL DEFAULT ''{}''::jsonb', 'items jsonb NOT NULL DEFAULT ''[]''::jsonb',
      'final_digest text'
    ], ARRAY[
      'PRIMARY KEY (tenant, id)', 'FOREIGN KEY (tenant) REFERENCES workspace(tenant)',
      'CHECK ((a <> b))',
      'CHECK ((((budget >= 2) AND (budget <= 100)) AND ((budget % 2) = 0)))',
      $state$CHECK ((state = ANY (ARRAY['pending'::text, 'active'::text, 'declined'::text, 'stopped'::text, 'done'::text])))$state$
    ]),
    ('duet_rate', ARRAY[
      'tenant text NOT NULL', 'bucket text NOT NULL',
      'until_at timestamp with time zone NOT NULL', 'hits integer NOT NULL'
    ], ARRAY['PRIMARY KEY (tenant, bucket)'])
  ) AS spec(tbl, cols, constraints)
  LOOP
    rel := expected.tbl::regclass;
    IF NOT EXISTS (
      SELECT FROM pg_class WHERE oid=rel AND relkind='r' AND relpersistence='p'
      AND relnamespace=(SELECT relnamespace FROM pg_class WHERE oid='workspace'::regclass)
    ) THEN
      RAISE EXCEPTION 'Duet schema conflict: % must be a regular table', expected.tbl;
    END IF;
    SELECT ARRAY(
      SELECT a.attname || ' ' || format_type(a.atttypid,a.atttypmod)
        || CASE WHEN a.attnotnull THEN ' NOT NULL' ELSE '' END
        || COALESCE(' DEFAULT ' || pg_get_expr(d.adbin,d.adrelid), '')
        || CASE WHEN a.attidentity<>'' OR a.attgenerated<>'' OR a.attcollation<>ty.typcollation
                THEN ' NONSTANDARD' ELSE '' END
      FROM pg_attribute a JOIN pg_type ty ON ty.oid=a.atttypid
      LEFT JOIN pg_attrdef d ON d.adrelid=rel AND d.adnum=a.attnum
      WHERE a.attrelid=rel AND a.attnum>0 AND NOT a.attisdropped
    ) INTO actual;
    IF cardinality(actual) <> cardinality(expected.cols) OR NOT actual @> expected.cols THEN
      RAISE EXCEPTION 'Duet schema conflict: % columns', expected.tbl;
    END IF;
    SELECT ARRAY(
      SELECT pg_get_constraintdef(oid) FROM pg_constraint
      WHERE conrelid=rel AND contype<>'n'
    ) INTO actual;
    IF cardinality(actual) <> cardinality(expected.constraints) OR NOT actual @> expected.constraints
      OR EXISTS (SELECT FROM pg_index i WHERE i.indrelid=rel AND i.indisunique
                 AND (NOT i.indisvalid OR NOT i.indisready OR NOT EXISTS
                      (SELECT FROM pg_constraint c WHERE c.conrelid=rel AND c.conindid=i.indexrelid))) THEN
      RAISE EXCEPTION 'Duet schema conflict: % constraints', expected.tbl;
    END IF;
  END LOOP;
END $duet$;

CREATE INDEX IF NOT EXISTS duet_devices_by_owner ON duet_device(tenant,uid,expires);
CREATE INDEX IF NOT EXISTS duet_inbox ON duet_room(tenant,b,state,expires);
CREATE INDEX IF NOT EXISTS duet_by_host ON duet_room(tenant,host,state);
CREATE INDEX IF NOT EXISTS duet_expire ON duet_room(tenant,expires);

DO $duet$
DECLARE
  expected record;
BEGIN
  FOR expected IN SELECT * FROM (VALUES
    ('duet_devices_by_owner', 'duet_device', 'tenant, uid, expires'),
    ('duet_inbox', 'duet_room', 'tenant, b, state, expires'),
    ('duet_by_host', 'duet_room', 'tenant, host, state'),
    ('duet_expire', 'duet_room', 'tenant, expires')
  ) AS spec(idx, tbl, cols)
  LOOP
    IF NOT EXISTS (
      SELECT FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid
      WHERE i.indexrelid=expected.idx::regclass AND i.indrelid=expected.tbl::regclass
        AND i.indisvalid AND i.indisready
        AND pg_get_indexdef(i.indexrelid) = format('CREATE INDEX %I ON %I.%I USING btree (%s)',
          expected.idx, t.relnamespace::regnamespace, expected.tbl, expected.cols)
    ) THEN
      RAISE EXCEPTION 'Duet schema conflict: % index', expected.idx;
    END IF;
  END LOOP;
END $duet$;
