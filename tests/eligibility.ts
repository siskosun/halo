import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
const s = await sandbox();
const { seedData: data, api: a } = s;
const reason = "核实交付物与口径对应关系",
  task = "ops-A-R7";

const catalogArgs = {
  product: "A",
  metricId: "demo.d1",
  version: "v1",
  unit: "ratio",
  formula: "back / total",
  requiredRoles: [
    {
      role: "back",
      allowedAggregations: ["count_distinct"],
      dedupKey: "user_id",
      filterDimensions: ["app"],
    },
    {
      role: "total",
      allowedAggregations: ["count_distinct"],
      dedupKey: "user_id",
      filterDimensions: ["app"],
    },
  ],
  requiredWindowDays: 7,
  reason,
};

const validContract = {
  metricRef: "demo.d1@v1",
  unit: "ratio",
  formula: "back / total",
  inputs: [
    {
      role: "back",
      aggregation: "count_distinct",
      dedupKey: "user_id",
      filters: { app: "wanba" },
    },
    {
      role: "total",
      aggregation: "count_distinct",
      dedupKey: "user_id",
      filters: { app: "wanba" },
    },
  ],
  window: { mature: true, observedDays: 7 },
};

try {
  const configure = (deprecated: boolean, contractMode = "strict") =>
    a("lead", "configure_metric", { ...catalogArgs, deprecated, contractMode });
  const checkout = (claim: string, b: any = {}) =>
    a("ops", "checkout_knowledge", { task, id: claim, ...b });
  const ref = (id: string) => ({ id, task });
  const bind = (id: string) =>
    a("ops", "bind_artifact", {
      ...ref(id),
      artifact: "report",
      version: "v1",
    });
  const report = (id: string) =>
    a("ops", "report_outcome", {
      ...ref(id),
      outcome: "success",
      proof: "验收记录",
      reason,
    });
  const verify = (id: string) =>
    a("lead", "verify_outcome", { id, ok: true, reason });
  const take = async (claim: string, b: any = {}) => {
    let r = await checkout(claim, b);
    if (!r.issue_id) throw Error(JSON.stringify(r));
    await bind(r.issue_id);
    return r.issue_id;
  };
  const make = async (body: string, b: any = {}) => {
    let r = await a("dev", "propose", {
      ...data.common,
      refs: [data.e1],
      body,
      ...b,
    });
    await a("lead", "review", {
      id: r.id,
      decision: "approve",
      reason,
      neutralTitle: "验收口径核对",
      scenario: "线上数据校验",
    });
    return r.id;
  };
  await configure(false);
  const parent = await make("正式数据按七日窗口核对。", {
    metricContract: validContract,
  });
  const child = await make("按上游七日窗口核实正式数据并作交付验收。", {
    parents: [parent],
    kind: "summary",
  });
  const i = await take(data.claim, { metricContract: validContract });
  assert.equal((await checkout(child)).can_cite, true);
  const childIssue = await take(child);
  const inspect = (task: string) =>
    a("ops", "inspect_knowledge", { id: child, issue: childIssue, task });
  assert.equal((await inspect(task)).can_cite, true);
  assert.equal((await inspect("ops-A-R8")).can_cite, false);
  const pending = await take(data.claim, { metricContract: validContract });
  await report(pending);
  await configure(true);
  assert.equal((await inspect(task)).can_cite, false);
  assert.equal((await inspect(task)).usable, false);
  assert.ok(
    (await a("ops", "search_knowledge", { task, status: "blocked" })).some(
      (x: any) => x.id === child,
    ),
  );
  await assert.rejects(
    make("新摘要依赖已废弃口径。", { parents: [parent], kind: "summary" }),
  );
  await assert.rejects(a("ops", "revalidate", ref(childIssue)), {
    status: 409,
  });
  await assert.rejects(a("ops", "cite", ref(childIssue)), { status: 409 });
  await assert.rejects(bind(childIssue), { status: 409 });
  await assert.rejects(report(i), { code: "contract_conflict" });
  await assert.rejects(verify(pending), { code: "contract_conflict" });
  assert.match(
    (await a("lead", "review_queue")).outcomes.find(
      (x: any) => x.id === pending,
    ).blockedReason,
    /契约/,
  );
  await a("ops", "report_outcome", { ...ref(i), outcome: "failed", reason });
  assert.equal((await checkout(child)).can_cite, false);
  assert.equal((await a("ops", "revalidate", ref(i))).can_cite, false);
  await configure(true, "shadow");
  assert.equal((await checkout(child)).can_cite, true);
  await s.reset();
  const now = Date.now();
  const timed = await make("当前活动灰度比例为 20%。", {
    knowledgeUse: "snapshot",
    from: now - 2000,
    until: now + 3600000,
    observedAt: now,
  });
  const query = { query: "当前活动灰度比例是多少？" };
  const missing = await take(timed, query);
  await s.change((st) => {
    delete st.issues[missing].usage;
  });
  const page = (issue: string) =>
    a("ops", "inspect_knowledge", { id: timed, task, issue });
  assert.equal((await page(missing)).can_cite, false);
  await assert.rejects(report(missing), { status: 409 });
  const fresh = await take(timed, query);
  assert.equal((await page(fresh)).can_cite, true);
  await report(fresh);
  const approval = {
    id: fresh,
    ok: true,
    reason,
    materialRevision: 1,
    request: "approve-first",
  };
  const receipt = await a("lead", "verify_outcome", approval);
  assert.equal(receipt.verified, true);
  const original = await s.read((st) => st.issues[fresh]);
  for (const ok of [true, false]) {
    await assert.rejects(
      a("lead", "verify_outcome", {
        ...approval,
        request: "late-form-" + ok,
        ok,
        reason: "另一张验收表单的审批说明",
      }),
      { status: 409, code: "stale" },
    );
  }
  await assert.rejects(verify(fresh), { status: 409 });
  assert.deepEqual(await a("lead", "verify_outcome", approval), receipt);
  assert.deepEqual(await s.read((st) => st.issues[fresh]), original);
  const late = await take(timed, query);
  await report(late);
  s.flags.now = () => now + 3600001;
  assert.equal((await page(fresh)).can_cite, false);
  await assert.rejects(verify(late), { status: 409 });
  assert.equal((await a("ops", "impact")).current.reused, 0);
  assert.equal((await a("ops", "impact")).historicalVerified, 1);
  assert.equal(
    (await a("lead", "community_map", { catalog: "reuse" })).stats.reusedTasks,
    0,
  );
  assert.equal(
    (await a("lead", "operations", { product: "A" })).counts.reused,
    0,
  );
  await s.reset();
  const id = await take(data.claim);
  await report(id);
  const queue = async () =>
    (await a("lead", "review_queue")).outcomes.find((x: any) => x.id === id);
  const decide = (materialRevision: number, ok = true) =>
    a("lead", "verify_outcome", { id, ok, reason, materialRevision });
  const v1 = (await queue()).materialRevision;
  const append = (version: string) =>
    a("ops", "bind_artifact", { ...ref(id), artifact: "report", version });
  await append("v2");
  assert.equal(await queue(), undefined);
  await report(id);
  await assert.rejects(decide(v1), { status: 409 });
  await assert.rejects(verify(id), { status: 409 });
  const v2 = (await queue()).materialRevision;
  await decide(v2, false);
  assert.equal(await queue(), undefined);
  await assert.rejects(decide(v2), { status: 409 });
  await report(id);
  await decide((await queue()).materialRevision);
  const counts = async (current: number) => {
    const impact = await a("ops", "impact");
    const home = await a("lead", "community_map", { catalog: "reuse" });
    assert.equal(impact.historicalVerified, 1);
    assert.equal(impact.current.reused, current);
    assert.equal(home.stats.reusedTasks, current);
    assert.ok(!JSON.stringify(home.catalog.reuse).includes(task));
    assert.equal(
      (await a("lead", "operations", { product: "A" })).counts.reused,
      current,
    );
  };
  await counts(1);
  await append("v3");
  assert.equal(
    (await a("ops", "impact")).rows
      .find((r: any) => r.id === id)
      .reviewHistory.at(-1).verified,
    true,
  );
  await counts(0);
  await report(id);
  await decide((await queue()).materialRevision);
  await counts(1);
  await a("dev", "withdraw_source", {
    id: data.e1,
    reason,
    confirmCascade: true,
  });
  await counts(0);
} finally {
  await s.stop();
}
