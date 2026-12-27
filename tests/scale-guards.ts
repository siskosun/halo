import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { rmSync, mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { PoolClient } from "pg";
import { cluster } from "../ops/postgres.ts";
import { seed, person, robot } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { Service } from "../packages/domain/service.ts";
import { indexClaims, project } from "../packages/db/projection.ts";
import { notice } from "../packages/domain/knowledge.ts";
import { hash } from "../packages/domain/model.ts";
import { measuresText } from "../packages/db/telemetry.ts";
import { reads } from "../packages/contracts/actions.ts";

const label =
  "test-sg" +
  Math.random()
    .toString(36)
    .slice(2, 8)
    .replace(/[^a-z0-9]/g, "x");
const pg = await cluster(label);
const url = await pg.database("wb_scale_guards");
const db = new Store(url, "scale_guards");
const svc = new Service(db);

const call = (
  auth: ReturnType<typeof person>,
  op: string,
  params: Record<string, any> = {},
) =>
  svc.execute(
    auth,
    op,
    reads.includes(op)
      ? params
      : { request: "req-" + crypto.randomUUID(), ...params },
  );

const reindex = async (ids?: string[] | null) => {
  const c: PoolClient = await db.pool.connect();
  try {
    await c.query("begin");
    await indexClaims(c, db.tenant, ids ?? undefined);
    await c.query("commit");
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
};

const insertRows = async (kind: string, rows: any[]) => {
  for (let i = 0; i < rows.length; i += 1000) {
    const slice = rows.slice(i, i + 1000);
    await db.pool.query(
      "insert into record(tenant,kind,id,body) select $1,$2,(x->>'id'),x from jsonb_array_elements($3::jsonb) x on conflict (tenant,kind,id) do nothing",
      [db.tenant, kind, JSON.stringify(slice)],
    );
  }
};

const checks: [string, () => Promise<void>][] = [];
const test = (name: string, fn: () => Promise<void>) => checks.push([name, fn]);
const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const p95 = (xs: number[]) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)];
};

test("SG-01 协作看板/求助广场/星图在大量历史已结需求下保持窗口投影与毫秒级响应", async () => {
  const now = Date.now();
  const baseNeed: Record<string, any> = {
    product: "A",
    release: "R7",
    owner: "ops",
    task: "ops-A-R7",
    subject: "测试",
    kind: "single",
    functions: ["测试"],
    depts: ["质量保障"],
    round: 0,
    stage: 1,
    openNow: true,
    necessary: false,
    refs: [],
    conditions: ["条件甲"],
    checks: [],
    decision: "判断该指标是否可用于结论",
    missing: "尚缺独立核对结论",
    brief: "核对需求",
  };
  const needs: any[] = [];
  const helpers: any[] = [];
  for (let i = 0; i < 12000; i++) {
    needs.push({
      ...baseNeed,
      refs: [],
      id: "N-OLD-" + i,
      state: "solved",
      visibility: "open",
      at: now - 90 * 86400000 - i * 1000,
    });
    helpers.push({
      id: "H-OLD-" + i,
      need: "N-OLD-" + i,
      owner: "qa",
      from: "ops",
      state: "done",
      round: 1,
      refs: [],
      at: now - 90 * 86400000,
    });
  }
  const openIds: string[] = [];
  for (let i = 0; i < 8; i++) {
    const id = "N-SG-OPEN-" + i;
    openIds.push(id);
    needs.push({
      ...baseNeed,
      refs: [],
      id,
      state: "open",
      visibility: "open",
      brief: "待办存活核对项" + i,
      subject: "核对主题" + i,
      conditions: ["条件甲"],
      checks: [],
      at: now - i * 1000,
      due: now + 7 * 86400000,
    });
  }
  helpers.push({
    id: "H-SG-OPEN-0",
    need: openIds[0],
    owner: "qa",
    from: "ops",
    state: "working",
    round: 1,
    refs: [],
    at: now,
  });
  await insertRows("needs", needs);
  await insertRows("helpers", helpers);

  const timeAvg = async (fn: () => Promise<any>) => {
    await fn();
    const ts: number[] = [];
    for (let k = 0; k < 3; k++) {
      const t = performance.now();
      await fn();
      ts.push(performance.now() - t);
    }
    return avg(ts);
  };
  const boardMs = await timeAvg(() =>
    call(person("ops"), "work_board", { task: "ops-A-R7" }),
  );
  const plazaMs = await timeAvg(() =>
    call(person("ops"), "help_plaza", {
      paged: true,
      limit: 100,
      sourceType: "need",
    }),
  );
  const mapMs = await timeAvg(() => call(person("ops"), "community_map", {}));

  console.log(
    "SG-01 raw timings ms:",
    boardMs.toFixed(0),
    plazaMs.toFixed(0),
    mapMs.toFixed(0),
  );
  const plaza: any = await call(person("ops"), "help_plaza", {
    paged: true,
    limit: 100,
    sourceType: "need",
  });
  for (const id of openIds) {
    const item = plaza.items.find((x: any) => x.id === id);
    assert.ok(
      item,
      `help_plaza 必须包含未结需求 ${id}, 实际 counts=${JSON.stringify(plaza.counts)} items=${plaza.items.length} 首5个id=${plaza.items
        .slice(0, 5)
        .map((x: any) => x.id)
        .join(",")}`,
    );
    assert.equal(item.bucket, "open");
  }
  assert.ok(
    Number(plaza.counts.recentlySolved) < 500,
    `recentlySolved 不应把 90 天前全部 ${12000} 条历史需求都拉入窗口（实际 ${plaza.counts.recentlySolved}）`,
  );
  assert.ok(boardMs < 2000, `work_board 平均耗时过高: ${boardMs.toFixed(1)}ms`);
  assert.ok(plazaMs < 2000, `help_plaza 平均耗时过高: ${plazaMs.toFixed(1)}ms`);
  assert.ok(mapMs < 2000, `community_map 平均耗时过高: ${mapMs.toFixed(1)}ms`);
  console.log(
    `SG-01 metrics: work_board=${boardMs.toFixed(1)}ms help_plaza=${plazaMs.toFixed(1)}ms community_map=${mapMs.toFixed(1)}ms`,
  );
});

test("SG-02 search_knowledge 候选池同分优先保送已复核卡并给出截断提示", async () => {
  const kw = "星环灰度回滚专属词庚";
  const { task, claim, ev } = await db.tx(
    "sg2-base",
    (s) => {
      const t = s.tasks["ops-A-R7"];
      const c = Object.values(s.claims).find(
        (x: any) => x.product === t.product && x.state === "active",
      ) as any;
      return {
        task: t,
        claim: structuredClone(c),
        ev: structuredClone(s.evidence[c.refs[0]]),
      };
    },
    true,
  );
  const docs: any[] = [];
  for (let i = 0; i < 380; i++) {
    const cid = "SG2-ZZZ-SHARED-" + String(i).padStart(4, "0");
    docs.push({
      ...structuredClone(claim),
      id: cid,
      series: "SG2-SER-" + cid,
      product: task.product,
      release: task.release,
      state: "shared",
      reviewedBy: null,
      body: kw + " 个人分享流水卡正文第" + i + "篇",
      refs: [ev.id],
      at: Date.now() - i * 1000,
      until: Date.now() + 86400000,
    });
  }
  for (let i = 0; i < 20; i++) {
    const cid = "SG2-AAA-ACTIVE-" + String(i).padStart(4, "0");
    docs.push({
      ...structuredClone(claim),
      id: cid,
      series: "SG2-SER-" + cid,
      product: task.product,
      release: task.release,
      state: "active",
      reviewedBy: "lead",
      reviewedAt: Date.now() - 3600000,
      body: kw + " 已复核正式经验正文第" + i + "篇",
      refs: [ev.id],
      at: Date.now() - 100000 - i * 1000,
      until: Date.now() + 86400000,
    });
  }
  await insertRows("claims", docs);
  await reindex(docs.map((d) => d.id));

  const prevLimit = process.env.WB_SEARCH_CANDIDATE_LIMIT;
  process.env.WB_SEARCH_CANDIDATE_LIMIT = "160";
  try {
    const r: any = await call(person("ops"), "search_knowledge", {
      task: task.id,
      query: kw,
      withMeta: true,
    });
    const items = r.items;
    assert.equal(
      items.filter((x: any) => x.state === "active").length,
      20,
      "池为 160 时 20 张已复核卡应全部召回",
    );
    assert.ok(
      items.slice(0, 20).every((x: any) => x.state === "active"),
      "前 20 条应全部为已复核卡",
    );
    assert.equal(r.truncated, true);
    assert.ok(
      typeof r.hint === "string" && r.hint.length > 0,
      "截断时应给出缩小 query 提示",
    );
  } finally {
    if (prevLimit === undefined) delete process.env.WB_SEARCH_CANDIDATE_LIMIT;
    else process.env.WB_SEARCH_CANDIDATE_LIMIT = prevLimit;
  }
});

test("SG-02T 共库其他组织的同词、同名文档不占检索候选窗", async () => {
  const other = "sg2_other";
  const auth = person("ops");
  const b = { task: "ops-A-R7", query: "琥珀", withMeta: true };
  const claim = await db.tx(
    "sg2t-base",
    (s) =>
      Object.values(s.claims).find(
        (x) => x.product === "A" && x.release === "R7" && x.state === "active",
      ),
    true,
  );
  assert.ok(claim);
  const docs = Array.from({ length: 48 }, (_, i) => ({
    ...claim,
    id: "SG2T-" + i,
    series: "SG2T-SER-" + i,
    body: (i < 3 ? b.query : "无关") + " 检索隔离记录 " + i,
  }));
  const ids = docs.map((d) => d.id);
  const hits = ids.slice(0, 3);

  const sample = async (mixed: boolean) => {
    const c = await db.pool.connect();
    const candidates: string[] = [];
    const scans: { index: string; condition: string }[] = [];
    const visit = (node: Record<string, any>) => {
      if (node["Index Cond"])
        scans.push({
          index: node["Index Name"],
          condition: node["Index Cond"],
        });
      for (const child of node.Plans ?? []) visit(child);
    };
    try {
      await c.query("begin isolation level repeatable read read only");
      const measured = {
        query: async (sql: string, args: unknown[]) => {
          const result = await c.query(sql, args);
          if (!/\bterms\s*&&/i.test(sql)) return result;
          candidates.push(...result.rows.map((x) => x.id));
          if (mixed) {
            // 在投影回滚保存点前复用真实 SQL、参数和本地规划器设置。
            const plan = await c.query(
              "explain (analyze, buffers, format json) " + sql,
              args,
            );
            visit(plan.rows[0]["QUERY PLAN"][0].Plan);
          }
          return result;
        },
      };
      await project(measured, db.tenant, {
        op: "search_knowledge",
        auth,
        b,
        key: "sg2t",
      });
    } finally {
      try {
        await c.query("rollback");
      } finally {
        c.release();
      }
    }
    const result = (await call(auth, "search_knowledge", b)) as {
      items: { id: string }[];
      truncated: boolean;
    };
    console.log("SG-02T", {
      mixed,
      candidates: candidates.length,
      returned: result.items.length,
      truncated: result.truncated,
      scans,
    });
    assert.equal(candidates.length, hits.length, "候选窗仅应统计本组织命中行");
    assert.deepEqual(candidates.sort(), hits, "同名 ID 也不得重复占用候选窗");
    if (mixed)
      assert.ok(
        scans.some((x) => /\btenant\s*=/.test(x.condition)),
        "索引条件须包含组织",
      );
    return result;
  };

  const prevLimit = process.env.WB_SEARCH_CANDIDATE_LIMIT;
  process.env.WB_SEARCH_CANDIDATE_LIMIT = "40";
  try {
    await insertRows("claims", docs);
    await reindex(ids);
    const baseline = await sample(false);
    assert.deepEqual(baseline.items.map((x) => x.id).sort(), hits);
    assert.equal(baseline.truncated, false);

    // 另一组织沿用前 48 个 ID，全部命中，且总数超过内窗上限 2400。
    const added = await db.pool.query(
      `insert into search_doc(tenant,id,product,release,terms,normalized,conditions,rev)
       select $2,'SG2T-'||n,product,release,terms,normalized,conditions,rev
       from search_doc cross join generate_series(0,4999) n where tenant=$1 and id=$3`,
      [db.tenant, other, hits[0]],
    );
    assert.equal(added.rowCount, 5000);
    await db.pool.query("analyze search_doc");
    const mixed = await sample(true);
    assert.deepEqual(mixed.items, baseline.items);
    assert.equal(mixed.truncated, baseline.truncated);
  } finally {
    if (prevLimit === undefined) delete process.env.WB_SEARCH_CANDIDATE_LIMIT;
    else process.env.WB_SEARCH_CANDIDATE_LIMIT = prevLimit;
    await db.pool.query(
      "delete from search_doc where tenant=$1 or (tenant=$2 and id=any($3::text[]))",
      [other, db.tenant, ids],
    );
    await db.pool.query(
      "delete from record where tenant=$1 and kind='claims' and id=any($2::text[])",
      [db.tenant, ids],
    );
  }
});

test("SG-03 search_commons GIN 预筛保持稀有词/胶囊 details 召回一致且走关联闭包", async () => {
  const home = await db.tx(
    "sg3-base",
    (s) =>
      (
        Object.values(s.policies).find(
          (p: any) =>
            p.spaceKind === "commons" && p.openToAll !== false && !p.frozen,
        ) as any
      ).id,
    true,
  );
  const evId = "EV-SG3-MAIN";
  await insertRows("evidence", [
    {
      id: evId,
      product: home,
      release: "通用",
      source: "SG3-SOURCE",
      revision: "1",
      locator: "第1行",
      body: "公共排障复测原始依据记录正文内容",
      root: evId,
      live: true,
      owner: "ops",
      depts: [],
      functions: [],
      refs: [],
      at: Date.now(),
    },
  ]);
  const mkCard = (
    id: string,
    body: string,
    extra: Record<string, any> = {},
  ) => ({
    id,
    series: "SG3-SER-" + id,
    version: 1,
    product: home,
    release: "通用",
    kind: "method",
    body,
    refs: [evId],
    roots: [evId],
    functions: [],
    aliases: [],
    depts: [],
    parents: [],
    mentions: [],
    rebuts: [],
    state: "active",
    reviewedBy: "lead",
    at: Date.now(),
    until: Date.now() + 86400000,
    ...extra,
  });
  const filler: any[] = [];
  for (let i = 0; i < 4000; i++) {
    filler.push(
      mkCard(
        "SG3-FILL-" + String(i).padStart(6, "0"),
        "公共普通背景填充场景说明 " + i,
        {
          state: i % 3 === 0 ? "active" : "shared",
          reviewedBy: i % 3 === 0 ? "lead" : null,
          at: Date.now() - (10000 + i) * 1000,
        },
      ),
    );
  }
  const parentId = "SG3-PARENT-NO-KEYWORD";
  const parentClaim = mkCard(
    parentId,
    "完全不含目标检索词的通用上游约束条件说明",
    { at: Date.now() - 500000 },
  );
  const s1 = mkCard("SG3-RARE-CHILD", "云岫星链同步校验令牌 罕见排障方法说明", {
    parents: [parentId],
  });
  const s2 = mkCard("SG3-CAP-DETAILS", "普通公共背景经验条目", {
    capsule: {
      subtopic: "通用校验",
      details: "碧落尘微胶囊暗号专属词只在详情字段出现",
    },
    at: Date.now() - 1000,
  });
  await insertRows("claims", [...filler, parentClaim, s1, s2]);
  await reindex([...filler, parentClaim, s1, s2].map((x) => x.id));

  const prevSwitch = process.env.WB_COMMONS_SQL_PREFILTER;
  try {
    for (const [labelQ, q] of [
      [
        "rare-with-parent-closure",
        { query: "云岫星链同步校验令牌", limit: 10 },
      ],
      ["capsule-details-only", { query: "碧落尘微胶囊暗号专属词", limit: 10 }],
    ] as const) {
      process.env.WB_COMMONS_SQL_PREFILTER = "1";
      const t0 = performance.now();
      const on: any = await call(person("ops"), "search_commons", q);
      const onMs = performance.now() - t0;
      process.env.WB_COMMONS_SQL_PREFILTER = "0";
      const off: any = await call(person("ops"), "search_commons", q);
      const onIds = on.map((x: any) => x.id);
      const offIds = off.map((x: any) => x.id);
      assert.deepEqual(onIds, offIds, `${labelQ} 预筛前后结果必须一致`);
      assert.ok(
        onMs < 1500,
        `${labelQ} 预筛查询耗时过高: ${onMs.toFixed(1)}ms`,
      );
      console.log(
        `SG-03 ${labelQ}: prefilter=${onMs.toFixed(1)}ms topId=${onIds[0]}`,
      );
    }

    process.env.WB_COMMONS_SQL_PREFILTER = "1";
    const broadMeta: any = await call(person("ops"), "search_commons", {
      query: "公共普通背景填充场景",
      limit: 5,
      withMeta: true,
    });
    assert.equal(
      broadMeta.truncated,
      true,
      "超过候选池的大宽词查询 withMeta 应标明截断",
    );

    const rareCheck: any[] = await call(person("ops"), "search_commons", {
      query: "云岫星链同步校验令牌",
      limit: 10,
    });
    assert.ok(
      rareCheck.some((x) => x.id === "SG3-RARE-CHILD"),
      "含未命中父卡依赖的稀有目标卡不能被预筛或 pathAccess 漏掉",
    );
    const capCheck: any[] = await call(person("ops"), "search_commons", {
      query: "碧落尘微胶囊暗号专属词",
      limit: 10,
    });
    assert.ok(
      capCheck.some((x) => x.id === "SG3-CAP-DETAILS"),
      "仅命中 capsule.details 的卡必须被预筛召回",
    );
  } finally {
    if (prevSwitch === undefined) delete process.env.WB_COMMONS_SQL_PREFILTER;
    else process.env.WB_COMMONS_SQL_PREFILTER = prevSwitch;
  }
});

test("SG-04 通知游标由 SEQUENCE 在持锁提交阶段分配，不写 policies.system 且后提交游标更大不丢增量", async () => {
  const { claimId } = await db.tx(
    "sg4-base",
    (s) => ({
      claimId: (
        Object.values(s.claims).find((c: any) => c.state === "active") as any
      ).id,
    }),
    true,
  );
  const polBefore = await db.pool.query(
    "select body from record where tenant=$1 and kind='policies' and id='system'",
    [db.tenant],
  );
  let releaseSlow!: () => void;
  const gate = new Promise<void>((r) => {
    releaseSlow = r;
  });
  let held = false;
  (db.flags as any).afterLock = async (op: string) => {
    if (op === "sg_slow_cursor" && !held) {
      held = true;
      await gate;
    }
  };
  try {
    const slowP = db.tx(
      "sg_slow_cursor",
      (s) => {
        notice(s, "qa", "ev-slow-sg", "share", claimId, Date.now());
      },
      false,
      false,
      { op: "sg_slow_cursor", auth: person("qa"), b: {}, key: "sg-slow" },
    );
    await new Promise((r) => setTimeout(r, 120));
    await db.tx(
      "sg_fast_cursor",
      (s) => {
        notice(s, "qa", "ev-fast-sg", "share", claimId, Date.now());
      },
      false,
      false,
      { op: "sg_fast_cursor", auth: person("qa"), b: {}, key: "sg-fast" },
    );
    const fastRow = await db.pool.query(
      "select (body->>'cursor')::numeric as c from record where tenant=$1 and kind='notices' and body->>'event'='ev-fast-sg'",
      [db.tenant],
    );
    const cFast = Number(fastRow.rows[0].c);
    releaseSlow();
    await slowP;
    const slowRow = await db.pool.query(
      "select id, (body->>'cursor')::numeric as c from record where tenant=$1 and kind='notices' and body->>'event'='ev-slow-sg'",
      [db.tenant],
    );
    const cSlow = Number(slowRow.rows[0].c);
    const inc: any = await svc.execute(person("qa"), "inbox", {
      cursor: cFast,
    });
    assert.ok(
      cSlow > cFast,
      `后提交事务游标必须更大: cFast=${cFast}, cSlow=${cSlow}`,
    );
    assert.ok(
      Array.isArray(inc) && inc.some((n: any) => n.id === slowRow.rows[0].id),
      "增量 inbox 必须返回后提交事务写入的通知",
    );
    const polAfter = await db.pool.query(
      "select body from record where tenant=$1 and kind='policies' and id='system'",
      [db.tenant],
    );
    assert.equal(
      JSON.stringify(polAfter.rows[0].body),
      JSON.stringify(polBefore.rows[0].body),
      "notice 不应再写 policies.system 行",
    );
    const neg = await db.pool.query(
      "select count(*)::int as n from record where tenant=$1 and kind='notices' and (body->>'cursor')::numeric < 0",
      [db.tenant],
    );
    assert.equal(Number(neg.rows[0].n), 0, "数据库中不应残留负数临时游标");
    const ver = await db.pool.query(
      "select version from version_log where version=9",
    );
    assert.equal(ver.rowCount, 1, "迁移 009 应登记 version_log=9");
  } finally {
    releaseSlow();
    delete (db.flags as any).afterLock;
  }
});

test("SG-05 积压只拦新发起与提问，不阻断已有议题非提问补证", async () => {
  const topicRes: any = await call(person("ops"), "ask", {
    task: "ops-A-R7",
    title: "SG05 积压补证宿主公开议题",
    body: "积压补证宿主议题正文，供后续非提问回复验证使用。",
    functions: ["测试"],
    depts: ["质量保障"],
  });
  const evRes: any = await call(person("ops"), "evidence", {
    task: "ops-A-R7",
    source: "sg05-source-" + Date.now(),
    revision: "1",
    run: "sg05-run-1",
    locator: "第3行记录",
    body: "本次独立复测已核实接收端日志与构建号一致。",
  });
  await call(person("lead"), "traffic_policy", {
    limits: { backlog: 1 },
    reason: "SG05 验证积压只拦新发起不拦补证",
  });
  const baseCl = await db.tx(
    "sg5-base",
    (s) => {
      const c = Object.values(s.claims).find(
        (x: any) => x.product === "A",
      ) as any;
      return structuredClone(c);
    },
    true,
  );
  await insertRows("claims", [
    {
      ...baseCl,
      id: "SG5-PENDING-1",
      series: "SG5-SER-PENDING",
      product: "A",
      state: "pending",
      reviewedBy: null,
      cost: 15,
    },
  ]);

  const newAsk: any = await call(robot("ops", "bot1"), "ask", {
    task: "ops-A-R7",
    title: "积压期间新发起自动求助帖",
    body: "积压期间新发起的自动求助帖正文内容",
    functions: ["测试"],
    depts: ["质量保障"],
  });
  assert.equal(newAsk.state, "stopped");
  assert.ok(
    String(newAsk.stopReason).includes("产品审核积压"),
    `新发起应因积压被拦: ${newAsk.stopReason}`,
  );

  const rep: any = await call(robot("ops", "bot1"), "reply", {
    topic: topicRes.id,
    kind: "answer",
    body: "积压期间已有议题下的正常答复补证内容，不应被新发起拦截误伤。",
  });
  assert.notEqual(
    rep.state,
    "stopped",
    `已有议题非提问补证不应被积压拦截: ${rep.stopReason}`,
  );

  const qReply: any = await call(robot("ops", "bot1"), "reply", {
    topic: topicRes.id,
    kind: "question",
    auto: true,
    refs: [evRes.id],
    body: "积压期间附带全新证据根的追问问题内容。",
  });
  assert.equal(
    qReply.state,
    "stopped",
    `带新证据的追问仍属于新提问，积压时应被拦: ${JSON.stringify(qReply)}`,
  );
  assert.ok(
    String(qReply.stopReason).includes("产品审核积压"),
    `提问拦截原因应为积压: ${qReply.stopReason}`,
  );
});

test("SG-06 direct 接收方未结邀请上限 422、代选跳过满员与婉拒释放额度；跨员工完全同题合并", async () => {
  process.env.WB_DIRECT_OFFERED_CAP = "2";
  try {
    const briefs = [
      "核对音频解码缓存命中率异常根因",
      "排查支付网关高峰超时重试风暴",
      "校准推荐模型特征穿越时间窗口",
    ];
    const dBody = (n: number) => ({
      task: "ops-A-R7",
      brief: briefs[n - 1],
      decision: "判断是否影响本周发布节奏与排期",
      missing: "尚缺跨环境对照实验数据（场景" + n + "）",
      conditions: ["给出可复现的最小对照实验步骤"],
      subject: "测试",
      kind: "single",
      visibility: "direct",
      targetAgentIds: ["AG-demo-qa"],
      necessary: false,
      context: "背景场景编号 " + n + "，已检查本地日志与指标面板",
    });
    const r1: any = await call(person("ops"), "register_need", dBody(1));
    const r2: any = await call(person("ops"), "register_need", dBody(2));
    assert.ok(r1.id && r2.id);
    let err: any;
    try {
      await call(person("ops"), "register_need", dBody(3));
    } catch (e) {
      err = e;
    }
    assert.equal(err?.status, 422, `第 3 笔定向邀请应返回 422: ${err?.status}`);
    assert.ok(String(err?.message || "").includes("已达 2 条上限"));

    await call(person("qa"), "take_part", {
      id: r2.id,
      action: "decline",
      reason: "本轮排期已满，暂无法承接核对任务",
    });
    const r3: any = await call(person("ops"), "register_need", dBody(3));
    assert.ok(r3.id && r3.state !== "stopped");
  } finally {
    delete process.env.WB_DIRECT_OFFERED_CAP;
  }

  const tDev: any = await call(person("dev"), "create_task", {
    title: "SG06 研发核对任务",
    product: "A",
    release: "R7",
  });
  const askBase = {
    title: "跨员工完全同题合并验证标题",
    body: "跨员工完全同题合并验证正文内容保持一致",
    functions: ["测试"],
    depts: ["质量保障"],
  };
  const a1: any = await call(person("ops"), "ask", {
    task: "ops-A-R7",
    ...askBase,
  });
  const a2: any = await call(person("dev"), "ask", {
    task: tDev.id,
    ...askBase,
  });
  assert.equal(a2.state, "merged");
  assert.equal(a2.id, a1.id);
  const a3: any = await call(person("dev"), "ask", {
    task: tDev.id,
    ...askBase,
    body: "同标题但正文不同因此不应合并的新帖子内容",
  });
  assert.notEqual(a3.id, a1.id);
  assert.notEqual(a3.state, "merged");
});

test("SG-07 万卡目录和浏览分页限制 SQL 行数、传输量和投影大小", async () => {
  const setup = await db.tx(
    "sg7-base",
    (s) => {
      const space = Object.values(s.policies).find(
        (p: any) =>
          p.spaceKind === "commons" &&
          p.openToAll !== false &&
          !p.frozen &&
          !p.archived,
      ) as any;
      const other = Object.values(s.policies).find(
        (p: any) =>
          p.spaceKind === "commons" &&
          p.openToAll !== false &&
          !p.frozen &&
          !p.archived &&
          p.id !== space.id,
      ) as any;
      return {
        space: String(space.id),
        subtopic: String(space.subtopics?.[0] || "通用"),
        otherSpace: String(other.id),
        otherSubtopic: String(other.subtopics?.[0] || "通用"),
      };
    },
    true,
  );
  const evId = "EV-SG7-" + setup.space;
  const now = Date.now();
  const evidence = (id: string) => ({
    id,
    product: setup.space,
    release: "通用",
    source: "SG7-SOURCE-" + id,
    revision: "1",
    locator: "第1行",
    body: "压力核对原始依据记录正文内容 " + id,
    root: id,
    live: true,
    owner: "ops",
    depts: [],
    functions: [],
    refs: [],
    at: now,
  });
  await insertRows("evidence", [evidence(evId)]);
  await db.pool.query(
    `update record set body=jsonb_set(body,'{shareMode}','"light"')
     where tenant=$1 and kind='policies' and id=$2`,
    [db.tenant, setup.space],
  );
  const mkCard = (
    id: string,
    product: string,
    subtopic: string,
    at: number,
  ) => ({
    id,
    series: "SG7-SER-" + id,
    version: 1,
    product,
    release: "通用",
    kind: "method",
    body: "压力核对结论正文 " + id,
    limits: "仅限压力核对场景",
    verify: "重放相同请求比对隔离标识",
    subtopic,
    capsule: { subtopic, stack: "通用", depts: [], functions: [] },
    refs: [evId],
    roots: [evId],
    functions: [],
    aliases: [],
    depts: [],
    parents: [],
    mentions: [],
    rebuts: [],
    state: "active",
    reviewedBy: "lead",
    reviewedAt: at - 3600000,
    at,
    until: now + 86400000,
  });
  const cards: any[] = [];
  const sources = [];
  for (let i = 0; i < 10_000; i++) {
    const id = "SG7-CARD-" + String(i).padStart(5, "0");
    const ev = evidence("EV-" + id);
    sources.push(ev);
    cards.push({
      ...mkCard(id, setup.space, setup.subtopic, now - 100_000 - i * 10),
      refs: [ev.id],
      roots: [ev.id],
      state: "shared",
      reviewedBy: null,
    });
  }
  for (let i = 0; i < 2_000; i++)
    cards.push(
      mkCard(
        "SG7-OTHER-SUB-" + String(i).padStart(5, "0"),
        setup.space,
        setup.subtopic + "-其他子专题",
        now - 500_000 - i * 10,
      ),
    );
  for (let i = 0; i < 2_000; i++)
    cards.push(
      mkCard(
        "SG7-OTHER-SPACE-" + String(i).padStart(5, "0"),
        setup.otherSpace,
        setup.otherSubtopic,
        now - 900_000 - i * 10,
      ),
    );
  const auth = person("ops");
  const request = {
    product: setup.space,
    subtopic: setup.subtopic,
    mode: "browse",
    view: "card",
    limit: 20,
  };
  const readerGrant = async (task?: string) => {
    const { token } = (await call(auth, "delegate", {
      agent: "sg7-reader",
      task,
      commonsOnly: true,
      abilities: ["list_spaces", "search_commons"],
      expires: now + 3600000,
    })) as { token: string };
    const grant = await db.point("grants", hash(token), true);
    assert.ok(grant?.commonsOnly && !db.flags.sourceCheck);
    assert.equal(grant.task, task);
    return robot(grant.owner, grant.agent, {
      client: "grant:" + grant.id,
      external: true,
      commonsOnly: true,
      actions: grant.actions,
      exp: grant.exp,
      epoch: grant.epoch,
      task: grant.task,
    });
  };
  const task = (await call(auth, "create_task", {
    product: setup.space,
    release: "通用",
    title: "按任务浏览公共经验压力验证",
  })) as { id: string };
  assert.ok(task.id);
  const external = await readerGrant();
  const bound = await readerGrant(task.id);
  const sample = async (
    op: string,
    b: Record<string, unknown>,
    reader = auth,
  ) => {
    let rows = 0,
      wireBytes = 0;
    const client = await db.pool.connect();
    try {
      await client.query("begin isolation level repeatable read read only");
      const state = await project(
        {
          query: async (sql, args) => {
            const result = await client.query(sql, args);
            rows += result.rows.length;
            wireBytes += Buffer.byteLength(JSON.stringify(result.rows));
            return result;
          },
        },
        db.tenant,
        { op, auth: reader, b, key: "sg7" },
      );
      return {
        rows,
        wireBytes,
        stateBytes: Buffer.byteLength(JSON.stringify(state)),
        claims: Object.keys(state.claims).length,
      };
    } finally {
      try {
        await client.query("rollback");
      } finally {
        client.release();
      }
    }
  };
  const delegated = async (
    reader: typeof external,
    op: string,
    b: Record<string, unknown>,
  ) => {
    const metric = "wanba_community_projection_" + op + "_rows_sum ";
    const rowSum = () =>
      Number(
        measuresText()
          .split("\n")
          .find((line) => line.startsWith(metric))
          ?.slice(metric.length) ?? 0,
      );
    const before = rowSum();
    const start = performance.now();
    const out: any = await svc.execute(reader, op, b);
    const ms = Number((performance.now() - start).toFixed(1));
    const serviceRows = rowSum() - before;
    const stats = await sample(op, b, reader);
    assert.equal(serviceRows, stats.rows, op + " 实际委托投影行数须与采样一致");
    return { out, stats: { ...stats, ms } };
  };
  const measureGrant = async (reader: typeof external) => {
    const directoryGrant = await delegated(reader, "list_spaces", {});
    const firstGrant = await delegated(reader, "search_commons", {
      ...request,
      limit: 10,
    });
    assert.equal(firstGrant.out.items.length, 10);
    assert.ok(firstGrant.out.nextCursor);
    const nextGrant = await delegated(reader, "search_commons", {
      ...request,
      limit: 10,
      cursor: firstGrant.out.nextCursor,
    });
    assert.equal(nextGrant.out.items.length, 10);
    assert.equal(nextGrant.out.total, firstGrant.out.total);
    assert.equal(
      new Set(
        [...firstGrant.out.items, ...nextGrant.out.items].map((x) => x.id),
      ).size,
      20,
    );
    return { directoryGrant, firstGrant, nextGrant };
  };
  const measure = async () => {
    const { directoryGrant, firstGrant, nextGrant } =
      await measureGrant(external);
    const locked = await measureGrant(bound);
    assert.deepEqual(locked.firstGrant.out, firstGrant.out);
    assert.deepEqual(locked.nextGrant.out, nextGrant.out);
    const first: any = await call(auth, "search_commons", request);
    const nextRequest = { ...request, cursor: first.nextCursor };
    const next: any = await call(auth, "search_commons", nextRequest);
    assert.equal(first.items.length, 20);
    assert.ok(first.nextCursor);
    assert.equal(next.total, first.total);
    assert.equal(next.items.length, 20);
    assert.ok(
      !next.items.some((x: any) => first.items.some((y: any) => y.id === x.id)),
    );
    const directory: any = await call(auth, "list_spaces");
    const count = directory.find((x: any) => x.id === setup.space).stats
      .discoverableClaims;
    assert.equal(
      directoryGrant.out.find((x: any) => x.id === setup.space).stats
        .discoverableClaims,
      count,
    );
    assert.deepEqual(
      locked.directoryGrant.out.map((x: any) => x.id),
      [setup.space],
    );
    assert.equal(locked.directoryGrant.out[0].stats.discoverableClaims, count);
    assert.equal(firstGrant.out.total, first.total);
    const global = { mode: "browse" };
    const { nextCursor, items } = (await call(
      auth,
      "search_commons",
      global,
    )) as any;
    assert.equal(items.length, 10);
    assert.ok(nextCursor);
    return {
      total: first.total,
      count,
      directoryGrant: directoryGrant.stats,
      firstGrant: firstGrant.stats,
      nextGrant: nextGrant.stats,
      directoryTask: locked.directoryGrant.stats,
      firstTask: locked.firstGrant.stats,
      nextTask: locked.nextGrant.stats,
      directory: await sample("list_spaces", {}),
      firstPage: await sample("search_commons", request),
      nextPage: await sample("search_commons", nextRequest),
      global: await sample("search_commons", global),
      globalNext: await sample("search_commons", {
        cursor: nextCursor,
        limit: 30,
      }),
      nextRequest,
    };
  };
  const smallSize = 80;
  await insertRows("evidence", sources.slice(0, smallSize));
  await insertRows("claims", cards.slice(0, smallSize));
  const small = await measure();
  console.log(
    "SG-07 small grant",
    small.directoryGrant,
    small.firstGrant,
    small.nextGrant,
  );
  await insertRows("evidence", sources.slice(smallSize));
  await insertRows("claims", cards.slice(smallSize));
  await db.pool.query("analyze record");
  const large = await measure();
  console.log("SG-07 projections", JSON.stringify({ small, large }));
  assert.equal(large.total - small.total, 10_000 - smallSize);
  assert.equal(large.total, 10_000);
  assert.equal(large.count - small.count, 12_000 - smallSize);
  for (const [key, limit] of [
    ["directoryTask", 0],
    ["firstTask", 10],
    ["nextTask", 10],
    ["directoryGrant", 0],
    ["firstGrant", 10],
    ["nextGrant", 10],
    ["directory", 0],
    ["firstPage", 20],
    ["nextPage", 20],
    ["global", 10],
    ["globalNext", 30],
  ] as const) {
    const low = small[key],
      high = large[key];
    assert.ok(
      high.claims <= limit + (limit ? 4 : 0),
      key + " 不应读取页外正文",
    );
    assert.ok(
      high.rows <= low.rows + 8 && high.rows <= 80 + limit * 3,
      key + " 返回行数越界",
    );
    for (const field of ["stateBytes", "wireBytes"] as const)
      assert.ok(
        high[field] <= low[field] + 8192 &&
          high[field] <= 100_000 + limit * 2500,
        key + " " + field + " 越界",
      );
  }
  const samples = 15;
  const timings = async (op: string, b: Record<string, unknown>) => {
    const ms: number[] = [];
    for (let i = 0; i < samples; i++) {
      const t = performance.now();
      await call(auth, op, b);
      ms.push(performance.now() - t);
    }
    const medianMs = Number(
      ms.sort((a, b) => a - b)[Math.floor(samples / 2)].toFixed(1),
    );
    const p95Ms = Number(p95(ms).toFixed(1));
    if (medianMs > 3000 || p95Ms > 3000)
      console.warn("SG-07 耗时偏高", op, { medianMs, p95Ms });
    return { medianMs, p95Ms };
  };
  const stats = {
    at: new Date().toISOString(),
    cardsInSlice: 10_000,
    small,
    large,
    samples,
    directory: await timings("list_spaces", {}),
    firstPage: await timings("search_commons", request),
    nextPage: await timings("search_commons", large.nextRequest),
  };
  mkdirSync(".artifacts", { recursive: true });
  writeFileSync(
    ".artifacts/commons-browse-scale.json",
    JSON.stringify(stats, null, 2),
  );
  console.log("SG-07 万卡目录与浏览:", JSON.stringify(stats));
});

test("SG-08 历史版本与首页通知只读取目标系列和最新 200 条", async () => {
  const series = "SG8-target";
  const versions = ["shared", "paused", "active"].map((state, i) => ({
    mentions: [],
    rebuts: [],
    id: "SG8-V" + i,
    series,
    version: i + 1,
    state,
    product: "A",
    refs: [],
    parents: [],
    roots: [],
  }));
  const recent = Array.from({ length: 210 }, (_, i) => ({
    id: "SG8-N" + i,
    owner: "ops",
    kind: "risk",
    state: "pending",
    cursor: 5_000_000_000 + i,
  }));
  await insertRows("claims", versions);
  await insertRows("notices", [
    ...recent,
    { id: "SG8-legacy", owner: "ops", kind: "risk", state: "pending" },
  ]);
  const sample = async () => {
    const pending = await db.pool.query(
      "select count(*)::int as n from record where tenant=$1 and kind='notices' and body->>'owner'='ops' and body->>'state'='pending'",
      [db.tenant],
    );
    const metrics: { op: string; rows: number; bytes: number }[] = [];
    for (const op of ["inspect_knowledge", "home"]) {
      const state = await project(
        {
          query: async (sql, args) => {
            const result = await db.pool.query(sql, args);
            const target =
              op === "inspect_knowledge"
                ? /'series'\s*=\s*\$2/.test(sql)
                : /'notices'.*order by.*'cursor'/is.test(sql);
            if (target) {
              const ids = result.rows.map((r) => r.body.id);
              if (op === "inspect_knowledge")
                assert.deepEqual(
                  ids.sort(),
                  versions.map((v) => v.id),
                );
              else
                assert.deepEqual(
                  ids,
                  recent
                    .slice(-200)
                    .reverse()
                    .map((n) => n.id),
                );
              metrics.push({
                op,
                rows: ids.length,
                bytes: Buffer.byteLength(JSON.stringify(result.rows)),
              });
            }
            return result;
          },
        },
        db.tenant,
        {
          op,
          auth: person("ops"),
          b: op === "home" ? {} : { series },
          key: "sg8",
        },
      );
      if (op === "home")
        assert.equal(
          Reflect.get(state, "noticePendingTotal"),
          pending.rows[0].n,
        );
    }
    assert.deepEqual(
      metrics.map((m) => m.op),
      ["inspect_knowledge", "home"],
    );
    return metrics;
  };
  const small = await sample();
  const noise = Array.from({ length: 5000 }, (_, i) => i);
  await insertRows(
    "claims",
    noise.map((i) => ({
      ...versions[0],
      id: "SG8-C" + i,
      series: "SG8-other" + i,
    })),
  );
  await insertRows(
    "notices",
    noise.map((i) => ({
      ...recent[0],
      id: "SG8-X" + i,
      owner: i % 2 ? "dev" : "ops",
      cursor: i % 2 ? 6_000_000_000 + i : i,
    })),
  );
  await db.pool.query("analyze record");
  const large = await sample();
  assert.deepEqual(large, small);
  console.log("SG-08", { small, large });
});

try {
  await db.migrate();
  await seed(db);
  for (const [name, fn] of checks) {
    if (process.env.SG_ONLY && !name.startsWith(process.env.SG_ONLY)) continue;
    await fn();
    console.log("OK " + name);
  }
  console.log(`scale-guards checked ${checks.length} failed []`);
} finally {
  await db.close().catch(() => {});
  pg.stop();
  rmSync(resolve(".runtime", label), { recursive: true, force: true });
}
