import { writeFileSync, mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import { cluster } from "../ops/postgres.ts";
import { person, seed } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { Service } from "../packages/domain/service.ts";
import { reconcile } from "../packages/domain/knowledge.ts";
import { blank } from "../packages/domain/model.ts";
import { tick } from "../apps/worker/main.ts";
import { measuresText } from "../packages/db/telemetry.ts";
import { id, type Obj } from "../packages/domain/model.ts";
import { indexClaims } from "../packages/db/projection.ts";
process.env.WB_SHARE_MODE ??= "strict";
const pg = await cluster("test-scale"),
  db = new Store(await pg.database("wb_scale_" + Date.now()), "scale");
const service = new Service(db),
  auth = person("ops"),
  task = "ops-A-R7",
  start = Date.now();
const report: Obj = {
  start: new Date().toISOString(),
  engine: process.version,
  tenant: "synthetic",
  scope:
    "10k active claims, 100k prior issues, 120k initial audit and 100k ops",
  batches: [],
};
async function timed<T>(fn: () => Promise<T>) {
  const st = performance.now();
  const v = await fn();
  return { ms: Math.round((performance.now() - st) * 10) / 10, v };
}
const query = (sql: string, args: unknown[] = []) => db.pool.query(sql, args);
function dist(xs: number[]) {
  const a = [...xs].sort((a, b) => a - b);
  return {
    n: a.length,
    p50: a[Math.ceil(a.length * 0.5) - 1],
    p95: a[Math.ceil(a.length * 0.95) - 1],
    max: a.at(-1),
  };
}
try {
  await db.migrate();
  const data = await seed(db);
  const args = { id: data.claim, task };
  const lookup = async () =>
    service.execute(auth, "search_knowledge", { task, query: "退出统计" });
  const issue = () =>
    service.execute(auth, "checkout_knowledge", { ...args, request: id("rq") });
  const pre = [];
  for (let i = 0; i < 12; i++) pre.push((await timed(lookup)).ms);
  report.small = dist(pre);
  // Isolated fixtures. Bulk setup is outside the latency measurement.
  const c = await db.pool.connect();
  try {
    await c.query("begin");
    await c.query(
      `insert into record select 'scale','claims','benchmark-'||n, body||jsonb_build_object('id','benchmark-'||n,'series','benchmark-'||n,'refs',jsonb_build_array('source-'||n),'roots',jsonb_build_array('root-'||n),'topic','topic-'||n,'aliases','[]'::jsonb,'neutralTitle','栏目资料归档'||n,'body','栏目交接批次'||n||'的资料保管办法','verify','复核交付记录','scenario','栏目交接','functions','[]'::jsonb,'limits','业务资料')
 from record cross join generate_series(1,10000)n where tenant='scale' and kind='claims' and id=$1`,
      [data.claim],
    );
    await c.query(
      `insert into record select 'scale','evidence','source-'||n,body||jsonb_build_object('id','source-'||n,'source','source-'||n,'root','root-'||n) from record cross join generate_series(1,10000)n where tenant='scale' and kind='evidence' and id=$1`,
      [data.e1],
    );
    await c.query(
      `insert into record select 'scale','issues','receipt-'||n,jsonb_build_object('id','receipt-'||n,'key','k-'||n,'claim','benchmark-'||(((n-1)%10000)+1),'at',1,'artifacts','[]'::jsonb,'task','task-'||n,'owner','ops','product','A','release','R7','outcome','unknown') from generate_series(1,100000)n`,
    );
    await c.query(
      `insert into journal select 'scale',k,k||n,jsonb_build_object('id',k||n,'op','operation','owner','ops','at',1) from (values('audit',120000),('ops',100000)) x(k,total) cross join lateral generate_series(1,total)n`,
    );
    const run = await timed(() => indexClaims(c, "scale"));
    report.indexBuildMs = run.ms;
    await c.query("commit");
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
  await query("analyze record; analyze journal; analyze search_doc");
  report.setupMs = Date.now() - start;
  report.counts = (
    await query(
      `select kind,count(*)::int n from record group by kind union all select kind,count(*)::int n from journal group by kind union all select 'index',count(*)::int from search_doc`,
    )
  ).rows;
  const first = await timed(() => tick(db));
  report.initialSweepMs = first.ms;
  const idle = await timed(() => tick(db));
  report.idleMs = idle.ms;
  const checkouts: string[] = [];
  for (let phase = 0; phase < 3; phase++) {
    if (phase)
      await query(
        `insert into journal select 'scale','audit','growth-'||n,jsonb_build_object('id','growth-'||n,'op','operation','at',2) from generate_series($1::int,$2::int)n`,
        [(phase - 1) * 50000 + 1, phase * 50000],
      );
    const latencies: Record<string, number[]> = {
      lookup: [],
      issue: [],
      profile: [],
      taskWrite: [],
    };
    const burst = await timed(() =>
      Promise.all(
        Array.from({ length: 8 }, async (_, client) => {
          for (let round = 0; round < 6; round++) {
            const k = (client + round) % 4;
            if (k === 0) {
              const r = await timed(lookup);
              assert.equal(r.v[0]?.id, data.claim);
              latencies.lookup.push(r.ms);
            }
            if (k === 1) {
              const r = await timed(issue);
              assert.ok(r.v.can_cite);
              checkouts.push(r.v.issue_id);
              latencies.issue.push(r.ms);
            }
            if (k === 2) {
              const r = await timed(() => db.profile(auth));
              assert.equal(r.v.id, "ops");
              latencies.profile.push(r.ms);
            }
            if (k === 3) {
              const r = await timed(() =>
                service.execute(auth, "create_task", {
                  title: "并发新任务",
                  product: "A",
                  release: "R7",
                  request: id("rq"),
                }),
              );
              assert.ok(r.v.id);
              latencies.taskWrite.push(r.ms);
            }
          }
        }),
      ),
    );
    report.batches.push({
      concurrency: 8,
      requests: 48,
      elapsedMs: burst.ms,
      logs: (
        await query("select count(*)::int n from journal where kind='audit'")
      ).rows[0].n,
      ...Object.fromEntries(
        Object.entries(latencies).map(([k, v]) => [k, dist(v)]),
      ),
    });
  }
  assert.equal(new Set(checkouts).size, 36);
  // Register the same real usage twice from concurrent connections.
  const input = { ...args, request: "same-issuance" };
  const same = await Promise.all(
    Array.from({ length: 8 }, () =>
      service.execute(auth, "checkout_knowledge", input),
    ),
  );
  assert.equal(new Set(same.map((x) => x.issue_id)).size, 1);
  const locked = await db.pool.connect();
  try {
    await locked.query("begin");
    await locked.query(
      "select seq from workspace where tenant='scale' for update",
    );
    const blocked = timed(issue);
    const reader = await timed(lookup);
    const locks = await query(
      "select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like 'select seq,ready%'",
    );
    await locked.query("rollback");
    const writer = await blocked;
    report.lockProbe = {
      readMs: reader.ms,
      writeMs: writer.ms,
      blocked: locks.rows[0].n,
    };
    assert.ok(locks.rows[0].n >= 1 && writer.v.can_cite);
  } finally {
    await locked.query("rollback").catch(() => {});
    locked.release();
  }
  const stop = await timed(() =>
    service.execute(person("dev"), "withdraw_source", {
      id: data.e1,
      reason: "合成规模回归，来源撤回。",
      confirmCascade: true,
      request: id("rq"),
    }),
  );
  report.withdrawMs = stop.ms;
  const recovery = await timed(() => tick(db));
  report.incrementalMs = recovery.ms;
  const count = async () =>
    (
      await query(
        "select count(*)::int n from record where tenant='scale' and kind='effects'",
      )
    ).rows[0].n;
  // All checkouts in this workload share one task. Corrections are deduplicated per incident and task.
  assert.equal(await count(), 1);
  assert.equal((await issue()).can_cite, false);
  const replay = await timed(() => tick(db));
  assert.equal(await count(), 1);
  report.replayMs = replay.ms;
  await query("delete from record where tenant='scale' and kind='effects'");
  const repair = await timed(() => tick(db));
  assert.equal(await count(), 1);
  report.repairMs = repair.ms;
  report.receipts = (
    await query("select count(*)::int n from record where kind='issues'")
  ).rows[0].n;
  assert.equal(report.receipts, 100038);
  const dense = blank();
  dense.policies.system = { id: "system", cursor: 0 };
  dense.people.ops = { id: "ops", active: true, products: ["A"] };
  dense.claims.x = {
    ...(await db.point("claims",data.claim))!,
    id: "x",
    refs: [],
    parents: [],
    mentions: [],
    rebuts: [],
    product: "A",
  };
  for (let i = 0; i < 500; i++)
    dense.issues["r" + i] = {
      id: "r" + i,
      task: "task" + i,
      owner: "ops",
      artifacts: [],
      at: 1,
      product: "A",
      claim: "x",
      outcome: "unknown",
    };
  for (let i = 0; i < 50; i++)
    dense.events["incident" + i] = {
      id: "incident" + i,
      kind: "invalidation",
      at: 2,
      affected: ["x"],
      state: "pending",
    };
  const t = performance.now();
  const created = reconcile(dense, 3);
  const firstMs = performance.now() - t;
  const recheck = performance.now();
  assert.equal(reconcile(dense, 4), 0);
  report.dense = {
    issues: 500,
    events: 50,
    created,
    createMs: firstMs,
    repairSweepMs: performance.now() - recheck,
  };
  assert.equal(created, 25000);
  report.metrics = measuresText();
  report.totalMs = Date.now() - start;
  report.passed = true;
  console.log(JSON.stringify(report));
} finally {
  mkdirSync(".artifacts", { recursive: true });
  writeFileSync(".artifacts/scale.json", JSON.stringify(report, null, 2));
  await db.close();
  pg.stop();
}
