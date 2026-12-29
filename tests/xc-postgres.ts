import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { Store } from "../packages/db/store.ts";
import { id, type Obj } from "../packages/domain/model.ts";
import {
  appendConditions,
  needSignature,
} from "../packages/domain/conditions.ts";
const s = await sandbox();
const task = "ops-A-R7",
  reason = "核对接收端验收原件";
const api = (op: string, b: Obj) => s.api("ops", op, { task, ...b });
const manage = (key: string, action: string, b: Obj = {}) =>
  api("manage_need", { id: key, action, reason, ...b });
const first = { round: 1, conditionRevision: 0 };
const request = {
  brief: "退出事件接收核对",
  missing: "确认接入记录与真机记录",
  decision: "判断退出率是否可用于复盘",
  subject: "测试",
  kind: "single",
  visibility: "private",
  necessary: false,
  conditions: ["接入记录 SKU-A"],
};
const ask = (b: Obj = {}) => api("register_need", { ...request, ...b });
const extra = { ...first, conditions: ["接收端复测"] };
const expectConflict = (p: Promise<unknown>, code = "conditions_changed") =>
  assert.rejects(p, { status: 409, code });
try {
  const page = await s.login("ops");
  const { claim } = s.seedData;
  await s.change((st) => {
    Object.assign(st.claims[claim], {
      body: "昨日活动灰度比例为 30%，当前尚未确认。",
      limits: "仅供历史回顾",
    });
  });
  const q = "当前活动灰度比例是多少？";
  for (const body of [
    { task, id: claim },
    { task, id: claim, query: q },
    { task, id: claim, purpose: "汇报当前值" },
    { task, query: q },
  ]) {
    const results = [
      (await s.web(page, "checkout_knowledge", body)).body,
      (await s.http("ops", "checkout_knowledge", body)).body,
      await s.mcp("ops", "checkout_knowledge", body),
    ];
    for (const r of results) {
      assert.equal(r.can_cite, false, JSON.stringify(r));
      assert.equal(r.issue_id, null);
    }
  }
  const lookup = {
    id: claim,
    query: "昨日活动灰度比例是多少？",
    request: id("xc-old"),
  };
  const historical = await api("checkout_knowledge", lookup);
  assert.ok(historical.issue_id);
  await api("cite", { id: historical.issue_id });
  const original = { id: historical.issue_id };
  await api("bind_artifact", {
    ...original,
    artifact: "legacy-report",
    version: "r1",
  });
  const snap = await s.db.backup();
  await s.change((st) => {
    delete st.issues[historical.issue_id].usage;
  });
  for (const op of ["cite", "bind_artifact", "revalidate"])
    await expectConflict(
      api(op, {
        id: historical.issue_id,
        ...(op === "bind_artifact"
          ? { artifact: "ref-xc", version: "r1" }
          : {}),
      }),
      "usage_required",
    );
  const report = (outcome: string) =>
    api("report_outcome", {
      ...original,
      outcome,
      reason,
      proof: "accepted-xc",
    });
  await expectConflict(report("success"), "usage_required");
  const legacy = await s.read((st) => st.issues[original.id]);
  assert.equal(legacy.outcome, "unknown");
  assert.equal(legacy.artifacts.length, 1);
  const replay = await api("checkout_knowledge", lookup);
  assert.equal(replay.can_cite, false);
  assert.equal(replay.issue_id, null);
  assert.match(replay.next, /新请求号/);
  await assert.rejects(api("checkout_knowledge", { ...lookup, query: q }), {
    status: 409,
  });
  const retry = { ...lookup, request: id("xc-recheck") };
  const reissued = await api("checkout_knowledge", retry);
  assert.ok(reissued.can_cite && reissued.issue_id);
  assert.notEqual(reissued.issue_id, original.id);
  assert.equal(
    (await api("checkout_knowledge", retry)).issue_id,
    reissued.issue_id,
  );
  const renewed = { id: reissued.issue_id };
  assert.ok((await api("cite", renewed)).cited);
  assert.ok((await api("revalidate", renewed)).can_cite);
  assert.deepEqual(await s.read((st) => st.issues[renewed.id].artifacts), []);
  assert.deepEqual(await s.read((st) => st.issues[original.id]), legacy);
  await expectConflict(api("cite", original), "usage_required");
  await api("bind_artifact", {
    ...renewed,
    artifact: "new-report",
    version: "r2",
  });
  await s.change((st) => {
    st.issues[renewed.id].usage.context = "obsolete";
  });
  await expectConflict(
    api("report_outcome", {
      ...renewed,
      outcome: "success",
      reason,
      proof: "accepted-xc",
    }),
    "usage_required",
  );
  assert.equal((await api("checkout_knowledge", retry)).can_cite, false);
  for (const outcome of ["failed", "counter"])
    assert.equal((await report(outcome)).feedback, outcome);
  const token = id("xc");
  const n = await ask({ request: token });
  assert.equal((await ask({ context: "普通核对场景" })).id, n.id);
  assert.deepEqual(await ask({ request: token }), n);
  const payload = { conditions: [...request.conditions, ...extra.conditions] };
  const previewRequest = {
    ...payload,
    checkOnly: true,
    request: id("xc-preview"),
  };
  for (let retry = 0; retry < 2; retry++) {
    const result = await ask(previewRequest);
    assert.equal(result.applied, false);
    assert.deepEqual(result.difference.added, extra.conditions);
  }
  assert.equal(await s.read((st) => st.needs[n.id].conditionRevision ?? 0), 0);
  await expectConflict(ask(payload), "conditions_not_applied");
  await expectConflict(
    ask({ decision: "判断研发是否完成" }),
    "conditions_not_applied",
  );
  await expectConflict(
    ask({ conditions: ["接入记录 sku-a"] }),
    "conditions_not_applied",
  );
  const proof = (
    await api("evidence", {
      source: "xc-check",
      run: "xc-check",
      revision: "1",
      locator: "原始记录第二行",
      body: "同版本真机验证，接收与发送日志对账",
    })
  ).id;
  await assert.rejects(
    manage(n.id, "append_conditions", {
      ...first,
      conditions: [" 接入记录 SKU-A "],
    }),
    { status: 422 },
  );
  await assert.rejects(
    manage(n.id, "append_conditions", { ...first, conditions: ["  "] }),
    { status: 400 },
  );
  // Legacy rows can predate the schema trim. Normalize only for comparison.
  const prior = await s.read((st) => st.needs[n.id]);
  assert.equal(prior.conditionRevision ?? 0, 0);
  prior.conditions = [" 接入记录 SKU-A "];
  prior.proofs = { 0: proof };
  prior.checks = [0];
  const unchanged = structuredClone(prior);
  assert.throws(
    () =>
      appendConditions(prior, {
        ...first,
        conditions: ["接入记录 SKU-A", "  "],
      }),
    { status: 422 },
  );
  assert.deepEqual(prior, unchanged);
  appendConditions(prior, {
    ...first,
    conditions: ["接入记录 SKU-A", " 接收端复测 ", "接收端复测", ""],
  });
  assert.deepEqual(prior.conditions, [" 接入记录 SKU-A ", "接收端复测"]);
  assert.equal(prior.signature, needSignature(prior));
  assert.notEqual(prior.signature, needSignature(unchanged));
  assert.deepEqual(prior.proofs, { 0: proof });
  await manage(n.id, "respond", { proof, checks: [0] });
  const appended = await manage(n.id, "append_conditions", extra);
  assert.equal(appended.conditionRevision, 1);
  const refreshed = await ask(previewRequest);
  assert.ok(refreshed.difference.equivalent);
  assert.equal(refreshed.difference.conditionRevision, 1);
  assert.deepEqual(refreshed.difference.added, []);
  const next = { round: 1, conditionRevision: 1 };
  assert.equal(
    (
      await ask({
        conditions: ["接收端复测", ...request.conditions, "接收端复测"],
      })
    ).state,
    "merged",
  );
  await expectConflict(manage(n.id, "close"));
  await expectConflict(manage(n.id, "respond", { proof, checks: [1] }));
  await expectConflict(manage(n.id, "close", first));
  await assert.rejects(manage(n.id, "close", next), { status: 422 });
  const changed = await s.read((st) => st.needs[n.id]);
  assert.deepEqual(changed.proofs, { 0: proof });
  assert.deepEqual(changed.conditionHistory[0].conditions, request.conditions);
  await manage(n.id, "respond", { proof, checks: [1], ...next });
  await manage(n.id, "close", next);
  await expectConflict(
    manage(n.id, "append_conditions", { ...next, conditions: ["新条件"] }),
  );
  const reopen = { request: id("repeat"), ...next };
  await manage(n.id, "reopen", reopen);
  await manage(n.id, "reopen", reopen);
  await expectConflict(
    manage(n.id, "respond", { proof, checks: [0], ...next }),
  );
  assert.deepEqual((await s.read((st) => st.needs[n.id])).checks, []);
  const formNeed = await ask({ missing: "网页端一次追加多项验收条件" });
  await manage(formNeed.id, "respond", { proof, checks: [0] });
  await page.goto(new URL("/#coop?need=" + formNeed.id, page.url()).href);
  await page.reload();
  await page
    .locator('[data-need-id="' + formNeed.id + '"]')
    .getByRole("button", { name: "追加条件", exact: true })
    .click();
  const input = page.locator('textarea[name="conditions"]');
  assert.equal(await input.getAttribute("required"), "");
  await input.fill("  接收端复测  \n\n接入记录 SKU-A\n真机核对\n接收端复测");
  await page.locator('input[name="reason"]').fill(reason);
  const [submission] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/manage_need")),
    page.getByRole("button", { name: "确认提交", exact: true }).click(),
  ]);
  assert.equal(submission.status(), 200);
  const submitted = await s.read((st) => st.needs[formNeed.id]);
  assert.deepEqual(submitted.conditions, [
    "接入记录 SKU-A",
    "接收端复测",
    "真机核对",
  ]);
  assert.equal(submitted.conditionRevision, 1);
  assert.deepEqual(submitted.proofs, { 0: proof });
  assert.deepEqual(submitted.checks, [0]);
  for (const action of ["respond", "close", "reopen"]) {
    const race = await ask({ missing: "并发验收条件 " + action });
    if (action === "close")
      await manage(race.id, "respond", { proof, checks: [0] });
    if (action === "reopen") await manage(race.id, "cancel");
    const [a, b] = await Promise.allSettled([
      manage(race.id, "append_conditions", extra),
      manage(
        race.id,
        action,
        action === "respond" ? { proof, checks: [0] } : {},
      ),
    ]);
    const row = await s.read((st) => st.needs[race.id]);
    assert.ok(a.status === "fulfilled" || b.status === "fulfilled");
    assert.equal(row.conditions.length, a.status === "fulfilled" ? 2 : 1);
    assert.ok(!row.checks.includes(1));
    if (action !== "respond") assert.notEqual(a.status, b.status);
    for (const r of [a, b])
      if (r.status === "rejected") assert.equal(r.reason.status, 409);
  }
  const direct = {
    ...request,
    visibility: "direct",
    targetAgentIds: ["AG-demo-qa"],
    context: "已核对接入日志，还缺接收记录",
  };
  const d = await ask(direct);
  assert.equal((await ask(direct)).id, d.id);
  await assert.rejects(
    manage(d.id, "append_conditions", {
      ...first,
      conditions: ["复核本机路径 C:/Users/test/private/internal.txt"],
    }),
    { status: 422 },
  );
  assert.equal(await s.read((st) => st.needs[d.id].conditionRevision), 0);
  const count = await s.read((st) => Object.keys(st.helpers).length);
  await expectConflict(
    ask({ ...direct, ...payload }),
    "conditions_not_applied",
  );
  assert.equal(await s.read((st) => Object.keys(st.helpers).length), count);
  assert.equal(
    (
      await ask({
        ...direct,
        ...payload,
        checkOnly: true,
        targetAgentIds: ["AG-demo-dev"],
      })
    ).difference,
    undefined,
  );
  const preview = await s.api("qa", "register_need", {
    ...request,
    task: "qa-A-R7",
    checkOnly: true,
  });
  assert.equal(preview.difference, undefined);
  assert.ok(!JSON.stringify(preview).includes(d.id));
  const { common } = s.seedData;
  await s.change((st) => {
    st.tasks["dev-A-R7"].stage = "正式上线";
  });
  const rule = {
    ...common,
    kind: "recommendation",
    knowledgeUse: "rule",
    scopeLevel: "project",
    stage: "正式上线",
    body: "正式上线前优先验证长期维护成本，研发负责人复核。",
  };
  const propose = (b: Obj) => s.api("dev", "propose", b);
  const approve = (id: string) =>
    s.api("lead", "review", {
      id,
      decision: "approve",
      reason,
      neutralTitle: "维护成本核验",
      scenario: "上线复核",
    });
  await assert.rejects(propose(rule), { status: 422 });
  await assert.rejects(propose({ ...rule, exceptions: "尚不明确" }), {
    status: 422,
  });
  await assert.rejects(
    propose({ ...rule, scopeLevel: "personal", promote: true }),
    { status: 422 },
  );
  await assert.rejects(
    propose({ ...rule, scopeLevel: "company", exceptions: "限时原型不适用" }),
    { status: 422 },
  );
  const p = await propose({ ...rule, exceptions: "限时原型不适用" });
  await approve(p.id);
  for (const stage of [undefined, "原型", "正式上线"]) {
    await s.change((st) => {
      st.tasks[task].stage = stage;
    });
    assert.equal(
      (await api("checkout_knowledge", { id: p.id })).can_cite,
      stage === "正式上线",
    );
  }
  const pref = await propose({
    ...rule,
    scopeLevel: "personal",
    body: "正式上线的个人书写偏好只对本人适用。",
  });
  await approve(pref.id);
  assert.equal(
    (await api("checkout_knowledge", { id: pref.id })).can_cite,
    false,
  );
  const at = Date.now();
  const sample = {
    ...common,
    body: "当前活动灰度比例为 20%。",
    knowledgeUse: "snapshot",
    from: at - 2000,
    until: at + 3600000,
  };
  await assert.rejects(propose(sample), { status: 422 });
  const active = await propose({ ...sample, observedAt: at });
  await approve(active.id);
  const ok = await api("checkout_knowledge", { id: active.id, query: q });
  assert.equal(ok.can_cite, true);
  await api("bind_artifact", {
    id: ok.issue_id,
    artifact: "report-xc",
    version: "v1",
  });
  let materialRevision = 0;
  const verify = async () => {
    await api("report_outcome", {
      id: ok.issue_id,
      outcome: "success",
      proof: "accept-xc-" + ++materialRevision,
      reason,
    });
    await s.api("lead", "verify_outcome", {
      id: ok.issue_id,
      ok: true,
      reason,
      materialRevision,
    });
  };
  await verify();
  assert.equal(await s.read((st) => st.issues[ok.issue_id].independent), true);
  await s.change((st) => {
    st.claims[active.id].authors.push("lead");
  });
  await verify();
  assert.equal(await s.read((st) => st.issues[ok.issue_id].independent), false);
  await s.change((st) => {
    st.claims[active.id].authors.pop();
    delete st.claims[active.id].task;
  });
  await verify();
  assert.equal(await s.read((st) => st.issues[ok.issue_id].independent), false);
  await s.change((st) => {
    st.claims[active.id].task = "dev-A-R7";
  });
  await verify();
  const check = {
    event: "gap",
    group: "D",
    choice: "wait",
    reason: "missing",
    rule: "tea-2",
  };
  await api("record_check", {
    ...check,
    milestone: "start",
    minutes: 7,
    interruptions: 2,
  });
  await api("record_check", { ...check, milestone: "later" });
  const metrics = await s.api("lead", "collaboration_metrics", {
    product: "A",
  });
  assert.equal(metrics.observations.minutes.subtotal, 7);
  assert.equal(metrics.observations.minutes.total, null);
  assert.equal(metrics.observations.interruptions.measured, 1);
  assert.equal(metrics.observations.tasks, 1);
  assert.equal(metrics.observations.n, 2);
  assert.equal(metrics.gaps.length, 0);
  const methods = [];
  for (const [i, ref] of [s.seedData.e1, s.seedData.e2].entries()) {
    const m = await propose({
      ...common,
      kind: "method",
      knowledgeUse: "method",
      refs: [ref],
      body: i
        ? "退出事件排查方法，核对独立接收文档后比对计数。"
        : "退出事件排查方法，核对原始测试日志后复测。",
    });
    await approve(m.id);
    const use = await api("checkout_knowledge", {
      id: m.id,
      query: "如何核对退出事件排查方法？",
    });
    assert.ok(use.issue_id);
    await api("bind_artifact", {
      id: use.issue_id,
      artifact: "method-report",
      version: "v" + i,
    });
    methods.push(use.issue_id);
  }
  await s.api("dev", "withdraw_source", {
    id: s.seedData.e1,
    reason,
    confirmCascade: true,
  });
  await assert.rejects(api("cite", { id: methods[0] }));
  assert.ok((await api("cite", { id: methods[1] })).cited);
  const tail = await s.db.tail(snap.seq);
  const restore = new Store(
    await s.pg.database("wb_xc_" + Date.now()),
    "acceptance",
  );
  try {
    await restore.migrate();
    assert.deepEqual(
      (
        await restore.pool.query(
          "select version from version_log where version in (10,11) order by version",
        )
      ).rows.map((row) => row.version),
      [10, 11],
    );
    await restore.restore(snap, tail, tail.high);
    const restored = await restore.tx("verify", (st) => st.needs[n.id], true);
    assert.deepEqual(restored, await s.read((st) => st.needs[n.id]));
    assert.equal(restored.round, 2);
    await restore.tx(
      "read-test",
      (st) => {
        assert.equal(st.issues[ok.issue_id].usage.observedAt, at);
        assert.equal(st.claims[active.id].observedAt, at);
        assert.equal(st.claims[p.id].scopeLevel, "project");
        assert.equal(st.tasks[task].stage, "正式上线");
      },
      true,
    );
    assert.deepEqual(restored.conditionHistory[1].proofs, {
      0: proof,
      1: proof,
    });
    await assert.rejects(
      restore.pool.query(
        "update workspace set seq=seq+1 where tenant='acceptance'",
      ),
      { code: "55000" },
    );
    await assert.rejects(
      restore.pool.query(
        "insert into workspace(tenant) values('acceptance') on conflict do nothing",
      ),
      { code: "55000" },
    );
  } finally {
    await restore.close();
  }
  console.log(
    "XC-006/011–021/028/030/032: web session, HTTP, MCP, conflicts, isolation, concurrent PG transactions, restore and old writer OK",
  );
} finally {
  await s.stop();
}
