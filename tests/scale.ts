import { writeFileSync, mkdirSync } from "node:fs";
import assert from "node:assert/strict";
import { cluster } from "../ops/postgres.ts";
import { empty, person, seed } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { Service } from "../packages/domain/service.ts";
import { reconcile } from "../packages/domain/knowledge.ts";
import { blank } from "../packages/domain/model.ts";
import { tick } from "../apps/worker/main.ts";
import {
  sourceConnector,
  syncDirectory,
} from "../packages/adapters/identity.ts";
import { defaultCommonsSpaces } from "../packages/domain/commons.ts";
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
const measureSum = (name: string) => {
  const line = measuresText()
    .split("\n")
    .find((l) => l.startsWith("wanba_community_" + name + "_sum "));
  return line ? Number(line.split(" ")[1]) : 0;
};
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
  // JIT 目录刷新周期与 apps/worker 的 cycles 一致：目录心跳 → 目录同步 → 收尾 tick。
  // 日常心跳只读策略与人员，归档增长不应改变它读取的行数和载入的内容。
  process.env.WB_DIRECTORY_MODE = "jit";
  const directory = sourceConnector(db);
  const refresh = async () => {
    const rows = measureSum("projection_jit_directory_heartbeat_rows");
    const snapshot = await directory.pull();
    await syncDirectory(db, snapshot);
    await tick(db);
    return {
      rows: measureSum("projection_jit_directory_heartbeat_rows") - rows,
      bytes: JSON.stringify(snapshot).length,
    };
  };
  // 首次刷新补齐默认目录并建立目录序号，此后每次刷新都是日常心跳。
  const initCycle = await timed(refresh);
  const baseCycle = await timed(refresh);
  report.jit = {
    initMs: initCycle.ms,
    baseline: { ...baseCycle.v, ms: baseCycle.ms },
    phases: [],
  };
  assert.equal(
    report.jit.baseline.rows,
    Number(
      (
        await query(
          "select count(*)::int n from record where tenant='scale' and kind in ('policies','people')",
        )
      ).rows[0].n,
    ),
    "日常心跳只应读取策略与人员",
  );
  // 首次建档：全新组织补齐默认产品与默认公共空间，目录同步落定序号后转入日常心跳。
  const fresh = new Store(db.url, "jit_fresh");
  try {
    await fresh.migrate();
    await fresh.init(empty());
    const connector = sourceConnector(fresh);
    const read = () =>
      fresh.tx(
        "jit_fresh_state",
        (s) => ({
          business: Object.values(s.policies)
            .filter((p) => p.id !== "system" && p.spaceKind !== "commons")
            .map((p) => String(p.id)),
          commons: Object.values(s.policies).filter(
            (p) => p.spaceKind === "commons",
          ).length,
          total: Object.keys(s.policies).length,
          people: Object.keys(s.people).length,
          seq: Number(s.policies.system.directorySeq || 0),
        }),
        true,
      );
    const bare = await read();
    assert.deepEqual(bare.business, [], "全新组织不应预先存在业务策略");
    const firstPull = await timed(() => connector.pull());
    const payload = firstPull.v as Obj;
    assert.equal(payload.seq, 1, "首次目录序号应为 1");
    const provisioned = await read();
    assert.deepEqual(
      provisioned.business,
      ["A"],
      "首次初始化应补齐默认产品",
    );
    assert.equal(
      provisioned.commons,
      defaultCommonsSpaces().length,
      "首次初始化应补齐默认公共空间",
    );
    await syncDirectory(fresh, payload);
    const synced = await read();
    assert.equal(synced.seq, 1, "目录同步应落定首次序号");
    const rowsBefore = measureSum("projection_jit_directory_heartbeat_rows");
    const heartbeat = (await connector.pull()) as Obj;
    const heartbeatRows =
      measureSum("projection_jit_directory_heartbeat_rows") - rowsBefore;
    assert.equal(heartbeat.seq, 1, "日常心跳沿用已建立的目录序号");
    assert.equal(
      heartbeatRows,
      synced.total,
      "日常心跳读取行数应等于策略与人员记录数",
    );
    const steady = await read();
    assert.equal(
      steady.total,
      synced.total,
      "日常心跳不应重复补齐默认策略",
    );
    report.jit.fresh = {
      initMs: firstPull.ms,
      business: provisioned.business,
      commons: provisioned.commons,
      rows: heartbeatRows,
      policies: steady.total,
      seq: steady.seq,
    };
  } finally {
    await fresh.close();
  }
  const checkouts: string[] = [];
  for (let phase = 0; phase < 3; phase++) {
    if (phase)
      await query(
        `insert into journal select 'scale','audit','growth-'||n,jsonb_build_object('id','growth-'||n,'op','operation','at',2) from generate_series($1::int,$2::int)n`,
        [(phase - 1) * 50000 + 1, phase * 50000],
      );
    const cycle = await timed(refresh);
    report.jit.phases.push({ ...cycle.v, ms: cycle.ms });
    assert.equal(
      cycle.v.rows,
      report.jit.baseline.rows,
      "归档增长后目录心跳读取行数应保持稳定",
    );
    assert.equal(
      cycle.v.bytes,
      report.jit.baseline.bytes,
      "归档增长后目录心跳载入内容应保持稳定",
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
  // 心跳与发帖、草稿保存并发：心跳读取期间不持有当前租户的工作区行锁，写入不必等它结束。
  let openGate!: () => void;
  const gate = new Promise<void>((r) => {
    openGate = r;
  });
  let paused = false;
  db.flags.afterLock = async (op: string) => {
    if (op === "jit_directory_heartbeat" && !paused) {
      paused = true;
      await gate;
    }
  };
  try {
    const refreshing = timed(refresh);
    for (let i = 0; !paused && i < 400; i++)
      await new Promise((r) => setTimeout(r, 5));
    assert.ok(paused, "目录心跳未进入待测阶段");
    const lockBefore = measureSum("lock_ms");
    const saving = timed(() =>
      service.execute(auth, "capture_draft", {
        task,
        kind: "method",
        body: "退出统计口径核对时先确认接收端事件与构建号一致再计算退出率",
        limits: "仅适用于产品 A 的 R7，事件缺失不能按零处理。",
        verify: "复测两台设备并核对接收端退出事件日志与构建号一致。",
        trigger: "发布新版本后复查",
        request: id("rq"),
      }),
    );
    await new Promise((r) => setTimeout(r, 300));
    const waiting = await query(
      "select count(*)::int n from pg_stat_activity where datname=current_database() and wait_event_type='Lock' and query like 'select seq,ready%'",
    );
    const lockWaitMs = Math.round((measureSum("lock_ms") - lockBefore) * 10) / 10;
    openGate();
    const saved = await saving;
    await refreshing;
    report.jit.concurrency = {
      blocked: waiting.rows[0].n,
      writeMs: saved.ms,
      lockWaitMs,
    };
    assert.equal(
      waiting.rows[0].n,
      0,
      "业务写入不应等待目录心跳持有的工作区行锁",
    );
    assert.equal(saved.v.state, "draft");
    assert.equal(saved.v.private, true);
  } finally {
    openGate();
    delete db.flags.afterLock;
  }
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
