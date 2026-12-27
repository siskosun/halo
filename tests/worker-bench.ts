import assert from "node:assert/strict";
import type { PoolClient } from "pg";
import { cluster } from "../ops/postgres.ts";
import { empty } from "../ops/seed.ts";
import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import { tick } from "../apps/worker/main.ts";

const pg = await cluster("test-worker-bench");
const db = new Store(await pg.database("wb_worker_" + Date.now()), "same");
const other = new Store(db.url, "other");
const elapsed = (start: number) =>
  Math.round((performance.now() - start) * 100) / 100;

// Send the SQL immediately on a warmed connection, before synchronous graph work.
// MATERIALIZED samples the server clock after FOR UPDATE, independent of Node.
async function probe(c: PoolClient, tenant: string) {
  const start = performance.now();
  const result = await c.query(
    `with locked as materialized (
    select tenant from workspace where tenant=$1 for update
  ), acquired as materialized (
    select tenant, extract(epoch from clock_timestamp()-statement_timestamp())*1000 as wait_ms from locked
  ), bumped as (
    update workspace w set seq=seq+1 from acquired a where w.tenant=a.tenant returning w.tenant,w.seq,a.wait_ms
  ), logged as (
    insert into changes(tenant,seq,delta) select tenant,seq,'[]' from bumped
  ) select wait_ms from bumped`,
    [tenant],
  );
  return { ms: elapsed(start), serverToLockMs: Number(result.rows[0].wait_ms) };
}
try {
  for (const store of [db, other]) {
    await store.migrate();
    await store.init(empty());
  }
  console.log(
    process.version,
    (await db.pool.query("show server_version")).rows[0],
  );
  // 8 two-node layers (0..15), then 9984 roots sharing both top nodes.
  await db.pool.query(`insert into record select 'same','claims','c'||n,
    jsonb_build_object('id','c'||n,'series','c'||n,'state','active','owner','ops',
    'refs',jsonb_build_array('e'||n),'mentions','[]'::jsonb,'rebuts','[]'::jsonb,
    'parents',case when n<2 then '[]'::jsonb else jsonb_build_array('c'||(least(n/2,8)*2-2),'c'||(least(n/2,8)*2-1)) end)
    from generate_series(0,9999)n;
    insert into record select 'same','evidence','e'||n,jsonb_build_object('id','e'||n) from generate_series(0,9999)n;
    analyze record`);
  const writers = await Promise.all([db.pool.connect(), other.pool.connect()]);
  try {
    for (const c of writers)
      await c.query(
        `set wanba.writer_version='${WRITER_VERSION}'; set lock_timeout='8s'; set statement_timeout='15s'`,
      );
    let attempts = 0;
    let writes: ReturnType<typeof probe>[] = [];
    const tx = db.tx.bind(db);
    db.tx = (op, fn, ...rest) =>
      tx(
        op,
        (...args) => {
          if (op === "reconcile" && ++attempts === 1)
            writes = writers.map((c, i) =>
              probe(c, i ? other.tenant : db.tenant),
            );
          return fn(...args);
        },
        ...rest,
      );
    const samples = [];
    for (let i = 0; i <= 5; i++) {
      await db.pool.query(
        "update upkeep set dirty=true,last_sweep=0 where tenant='same'",
      );
      attempts = 0;
      const start = performance.now();
      await tick(db);
      const tickMs = elapsed(start);
      assert.ok(attempts);
      const [same, otherTenant] = await Promise.all(writes);
      assert.equal(
        (
          await db.pool.query(
            "select count(*)::int n from record where kind='notices'",
          )
        ).rows[0].n,
        0,
      );
      const row = {
        tickMs,
        same: same.ms,
        other: otherTenant.ms,
        serverSame: same.serverToLockMs,
        serverOther: otherTenant.serverToLockMs,
        retries: attempts - 1,
      };
      console.log(i ? "sample" : "warmup", JSON.stringify(row));
      if (i) samples.push(row);
    }
    for (const key of Object.keys(samples[0]) as Array<
      keyof (typeof samples)[number]
    >) {
      const a = samples.map((r) => r[key]).sort((a, b) => a - b);
      console.log(key, { p50: a[2], max: a[4] });
    }
  } finally {
    for (const c of writers) c.release();
  }
} finally {
  await Promise.all([db.close(), other.close()]);
  pg.stop();
}
