import { cluster } from "../ops/postgres.ts";
import { person, seed } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { project } from "../packages/db/projection.ts";
import { performance } from "node:perf_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { Service } from "../packages/domain/service.ts";
import { acting } from "../packages/domain/access.ts";
import { reviewQueue } from "../packages/domain/review.ts";
import { measuresText } from "../packages/db/telemetry.ts";
import { canonical } from "../packages/domain/model.ts";
process.env.WB_SHARE_MODE = "strict";

const pg = await cluster("test-projection");
const db = new Store(
  await pg.database("wb_projection_" + Date.now()),
  "projection",
);
try {
  await db.migrate();
  const data = await seed(db);
  const c = await db.pool.connect();
  try {
    const counters = () =>
      new Map(
        measuresText()
          .trim()
          .split("\n")
          .map((line) => {
            const [name, count] = line.split(" ");
            return [name, Number(count)] as const;
          }),
      );
    const baseline = counters();
    const results: Record<string, number[]> = {};
    const run = async (phase: string) => {
      for (const op of [
        "quick_share",
        "share_experience",
        "promote_draft",
        "review_queue",
        "review",
        "list_drafts",
        "update_draft",
      ]) {
        const times: number[] = [];
        let rows = 0,
          bytes = 0;
        const task = "ops-A-R7";
        for (let i = 0; i < 5; i++) {
          rows = 0;
          const measured = {
            query: async (sql: string, args: unknown[]) => {
              const resp = await c.query(sql, args);
              rows += resp.rows.length;
              return resp;
            },
          };
          const st = performance.now();
          const state = await project(measured, db.tenant, {
            op,
            auth: person(op.startsWith("review") ? "lead" : "ops"),
            b: {
              task,
              id:
                op === "review"
                  ? data.claim
                  : op === "list_drafts"
                    ? undefined
                    : "my-draft",
              decision: "approve",
              request: "sample",
            },
            key: "sample",
          });
          times.push(performance.now() - st);
          if (i === 4) bytes = Buffer.byteLength(JSON.stringify(state));
          assert.ok(state.people[op.startsWith("review") ? "lead" : "ops"]);
          assert.ok(state.policies.system);
          if (op === "review" || op === "review_queue")
            assert.ok(state.claims[data.claim]);
        }
        const ms = +times.sort((a, b) => a - b)[2].toFixed(2);
        results[phase + ":" + op] = [rows, bytes, ms];
        console.log(phase, op, rows, bytes, ms);
      }
    };
    await c.query(
      `insert into record select 'projection','drafts','my-draft',jsonb_build_object('id','my-draft','owner','ops','task','ops-A-R7','fields',jsonb_build_object('task','ops-A-R7'))`,
    );
    await run("small");
    await c.query(
      `insert into record select 'projection',k,'noise-'||k||n,jsonb_build_object('id','noise-'||k||n,'product','unrelated','release','other','owner','unrelated','state','active','topic','noise-topics'||n,'refs','[]'::jsonb,'body',repeat('x',256)) from unnest($1::text[]) k cross join generate_series(1,1000)n`,
      [
        [
          "drafts",
          "messages",
          "topics",
          "notices",
          "outbox",
          "feedback",
          "tasks",
          "evidence",
          "matches",
          "events",
        ],
      ],
    );
    await c.query(
      `insert into record select 'projection','claims','noise-claim-'||n,body||jsonb_build_object('id','noise-claim-'||n,'series','noise-'||n,'product','unrelated','owner','unrelated','refs',jsonb_build_array('noise-evidence'||n)) from record cross join generate_series(1,1000)n where tenant='projection' and kind='claims' and id=$1`,
      [data.claim],
    );
    await c.query("analyze record");
    await run("large");
    mkdirSync(".artifacts", { recursive: true });
    writeFileSync(
      ".artifacts/card-projection.json",
      JSON.stringify(results, null, 2),
    );
    for (const [key, [rows, bytes]] of Object.entries(results)) {
      if (!key.startsWith("large:")) continue;
      const [baseRows, baseBytes] = results[key.replace("large:", "small:")];
      assert.equal(rows, baseRows, key + " read unrelated records");
      assert.equal(bytes, baseBytes, key + " retained unrelated objects");
      const op = key.split(":")[1];
      for (const name of ["rows", "ms", "heap_growth_bytes"]) {
        const metric =
          "wanba_community_projection_" + op + "_" + name + "_count";
        assert.equal(counters().get(metric), (baseline.get(metric) ?? 0) + 10);
      }
    }
    const service = new Service(db);
    for (const who of ["lead", "dev", "other"]) {
      const auth = person(who);
      const expected = await db.tx(
        "oracle",
        (st) =>
          reviewQueue(st, acting(st, auth, Date.now(), "review_queue", false)),
        true,
      );
      const actual = await service.execute(auth, "review_queue", {});
      assert.equal(
        canonical(actual),
        canonical(expected),
        who + " review queue should match full state",
      );
    }
    // Source denial and replay are resolved using the same dependencies.
    await db.tx("directory", (st) => {
      st.policies.system.lastSync = Date.now();
      st.policies.A.shareMode = "light";
    });
    db.flags.sourceCheck = async (_a, refs) =>
      Object.fromEntries(refs.map((r) => [r.id, true]));
    const input = {
      task: "dev-A-R7",
      body: "版本核对前先排除测试通道，防止统计重复",
      limits: "仅限测试环境",
      verify: "核对两次导出的行数是否一致",
      request: "same-card",
      source: "sample-card",
      revision: "r1",
    };
    const result = await service.execute(person("dev"), "quick_share", input);
    assert.equal(result.state, "shared");
    assert.equal(
      (await service.execute(person("dev"), "quick_share", input)).id,
      result.id,
    );
    await assert.rejects(
      service.execute(person("ops"), "quick_share", {
        ...input,
        task: "ops-A-R7",
        request: "duplicate-source",
      }),
      /引用已有记录/,
    );
    db.flags.sourceCheck = async () => ({});
    await assert.rejects(service.execute(person("dev"), "quick_share", input));
    await assert.rejects(
      service.execute(person("lead"), "review", {
        id: result.id,
        decision: "approve",
        reason: "已核实结论",
        request: "denied",
      }),
    );
    db.flags.sourceCheck = async (_a, refs) =>
      Object.fromEntries(refs.map((r) => [r.id, true]));
    await service.execute(person("lead"), "review", {
      id: result.id,
      decision: "approve",
      reason: "已核实结论",
      request: "approve",
    });
    await db.tx("cross-links", (st) => {
      const x = st.claims[result.id];
      for (const [id, parent] of [
        ["peer", x.id],
        ["leaf", "peer"],
      ]) {
        st.claims[id] = {
          ...x,
          id,
          series: id,
          product: "B",
          parents: [parent],
        };
      }
      st.claims.peer.parents.push("leaf");
    });
    await service.execute(person("lead"), "review", {
      id: result.id,
      decision: "pause",
      reason: "有新情况待核对",
      request: "pause",
    });
    for (const key of ["peer", "leaf"])
      assert.equal((await db.point("claims", key))?.state, "paused");
    assert.equal((await db.point("claims", data.claim))?.state, "active");
    console.log(
      "OK unrelated rows, queue parity, source checks, replay, duplicate detection and cyclic cross-product invalidation",
    );
  } finally {
    c.release();
  }
} finally {
  await db.close();
  pg.stop();
}
