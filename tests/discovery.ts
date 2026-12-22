import { testLegacyRead } from "./legacy-public-read.ts";
import assert from "node:assert/strict";
import { skillRevision, version } from "../packages/domain/release.ts";
import { sandbox } from "./sandbox.ts";
import { sweepSuggestions } from "../packages/domain/suggestions.ts";
import type { Obj } from "../packages/domain/model.ts";

const s = await sandbox({ shareMode: "light" });
const { api: a, db, http } = s;
try {
  await testLegacyRead(s);
  await s.reset();
  const t = await a("dev", "create_task", {
    product: "GAME-DESIGN",
    release: "通用",
    title: "测试游戏创意",
  });
  const q = await a("dev", "ask", {
    task: t.id,
    title: "如何筛选游戏创意？",
    body: "请提供低成本验证方法",
    depts: ["平台技术"],
    functions: ["原型验证"],
    subtopic: "原型验证",
  });
  const grant = async (uid: string, agent: string) =>
    a(uid, "delegate", {
      agent,
      commonsOnly: true,
      abilities: [
        "home", "list_spaces",
        "search_commons",
        "search_open_questions",
        "search_suggestions",
        "submit_suggestion",
        "request_status",
      ],
      expires: Date.now() + 3600000,
    });
  const g = await grant("ops", "client-one"),
    g2 = await grant("ops", "client-two"),
    g3 = await grant("dev", "client-three");
  const call = async (token: string, op: string, b: Obj = {}, status = 200) => {
    const r = await http(token, op, b);
    assert.equal(
      r.status,
      status,
      op + " " + JSON.stringify(r.body).slice(0, 200),
    );
    return r.body;
  };
  const locked = await a("dev", "delegate", {
    task: "dev-A-R7",
    abilities: ["home", "list_spaces", "search_commons", "search_open_questions"],
    agent: "task-lock",
    expires: Date.now() + 3600000,
  });
  assert.deepEqual(await call(locked.token, "search_open_questions"), []);
  assert.deepEqual(await call(locked.token, "search_commons"), []);
  const tasks = (await a("ops", "home")).tasks.length;
  // Old grants need actionable diagnostics without any implicit new permissions.
  const legacy = await a("ops", "delegate", {
    agent: "legacy-catalog", commonsOnly: true, abilities: ["home", "list_spaces", "search_knowledge"],
    expires: Date.now() + 3600000,
  });
  const old = (await call(legacy.token, "home")).bitan;
  assert.deepEqual(old.reauthorizeFor, ["search_commons", "search_open_questions", "search_suggestions"]);
  assert.equal(old.skillStatus, "unknown");
  assert.equal(old.feedbackAuthorized, false);
  assert.equal(old.reportedRevision, null);
  assert.equal(old.publicSearchAccess, "missing");
  assert.match(old.userNotice, /重新授权公共经验检索.*无需创建任务/);
  assert.doesNotMatch(old.userNotice, /版本|更新/);
  for (const bitanRevision of [skillRevision - 1, skillRevision, skillRevision + 1]) {
    const info = (await call(legacy.token, "home", { bitanRevision })).bitan;
    assert.equal(info.reportedRevision, bitanRevision);
    assert.equal(info.userNotice, old.userNotice);
    assert.equal(info.publicSearchAccess, "missing");
    assert.ok(info.reauthorizeFor.includes("search_commons"));
  }
  assert.equal((await call(g.token, "home")).bitan.userNotice, undefined);
  assert.match(old.guidance.join(" "), /不要为检索创建任务/);
  await call(legacy.token, "search_commons", {}, 403);
  assert.equal((await call(legacy.token, "list_spaces", {spaceKind: "commons"})).length, 7);
  const lockedHome = (await call(locked.token, "home")).bitan;
  assert.equal(lockedHome.taskLocked, true);
  assert.equal(lockedHome.userNotice, undefined);
  assert.ok(!lockedHome.reauthorizeFor.includes("search_commons"));
  assert.deepEqual(await call(locked.token, "list_spaces", {spaceKind: "commons"}), []);
  assert.ok(!("bitan" in await a("ops", "home")));
  for (const [bitanRevision, expected] of [
    [skillRevision - 1, "update"], [skillRevision, "current"], [skillRevision + 1, "ahead"],
  ] as const) {
    const result = (await call(g.token, "home", {bitanRevision})).bitan;
    assert.equal(result.skillStatus, expected);
    assert.equal(result.reportedRevision, bitanRevision);
    assert.equal(result.publicSearchAccess, "explicit");
    assert.equal(result.userNotice, undefined);
    assert.equal(result.skillVersion, version);
    assert.equal(result.skillRevision, skillRevision);
    assert.deepEqual(result.reauthorizeFor, []);
    assert.equal(result.feedbackAuthorized, true);
  }
  await call(g.token, "home", {bitanRevision: -1}, 400);
  const open = () =>
    call(g.token, "search_open_questions", { query: "游戏创意" });
  const rows = await open();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, q.id);
  assert.ok(!rows[0].body && !rows[0].owner);
  assert.deepEqual(
    await call(g.token, "search_open_questions", { product: "A" }),
    [],
  );
  assert.deepEqual(await call(g.token, "search_commons", { product: "A" }), []);
  assert.equal((await a("ops", "home")).tasks.length, tasks);
  for (const patch of [
    { state: "resolved" },
    { state: "pending" },
    { invite: ["dev"] },
    { group: "test" },
    { important: true },
    { refs: ["hidden"] },
    { restricted: true },
  ]) {
    const prior = await db.tx("mask", (st) => {
      const prior = structuredClone(st.topics[q.id]);
      Object.assign(st.topics[q.id], patch);
      return prior;
    });
    assert.deepEqual(await open(), []);
    await db.tx("unmask", (st) => {
      st.topics[q.id] = prior;
    });
  }
  const b = {
    area: "search",
    goal: "搜索公开经验",
    obstacle: "筛选范围不能保留",
    reproduce: "设置范围然后返回列表",
    acceptance: "筛选范围保持不变",
    proposal: "保留筛选",
    session: "a1",
    sanitized: true,
  };
  const send = (token: string, patch: Obj = {}, status = 200) =>
    call(token, "submit_suggestion", { ...b, ...patch }, status);
  await send(g.token, { obstacle: "/home/example/test.txt" }, 422);
  await send(g.token, { probe: "missing_tool", tool: "search_commons" }, 422);
  await send(g.token, { probe: "task_required", tool: "search_commons" }, 422);
  const r = await send(g.token, { request: "first" });
  assert.equal((await send(g.token, { request: "first" })).id, r.id);
  assert.equal((await send(g2.token, { session: "a2" })).duplicate, true);
  await send(g2.token, { session: "a3", obstacle: "其他新问题的复现" }, 429);
  const status = await call(g.token, "request_status", {
    action: "submit_suggestion",
    requestId: "first",
  });
  assert.equal(status.id, r.id);
  const d = await send(g3.token, { proposal: "去掉筛选" });
  assert.equal(d.id, r.id);
  await send(g3.token, { obstacle: "另一个问题" }, 422);
  const list = await call(g.token, "search_suggestions");
  assert.equal(list.items[0].reports.length, 1);
  assert.ok(!JSON.stringify(list).includes("去掉筛选"));
  const admin = await a("lead", "search_suggestions");
  assert.equal(admin.items[0].count, 2);
  assert.equal(admin.items[0].reports.length, 2);
  const adminPage = await s.browser.newPage({
    viewport: { width: 390, height: 844 },
    locale: "zh-CN",
  });
  await adminPage.route("**/*", (route) =>
    route
      .request()
      .url()
      .startsWith(s.origin + "/")
      ? route.continue()
      : route.abort(),
  );
  await adminPage.goto(s.origin + "/#settings");
  await adminPage
    .getByRole("button", { name: new RegExp(s.base.people.lead.name) })
    .click({ timeout: 6000 });
  await adminPage
    .locator("select[aria-label=当前任务]")
    .waitFor({ state: "attached", timeout: 6000 });
  try {
    await adminPage.goto(s.origin + "/#settings");
    await adminPage
      .locator("summary")
      .filter({ hasText: "社区改进建议" })
      .click({ timeout: 6500 });
    await adminPage
      .locator("summary")
      .filter({ hasText: "筛选范围不能保留" })
      .click({ timeout: 6500 });
    await adminPage.getByText("备选方案　去掉筛选").waitFor({ timeout: 5000 });
    assert.ok(
      await adminPage.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  } finally {
    await adminPage.close();
  }
  const action = { id: r.id, reason: "计划改进", decision: "accepted" };
  await assert.rejects(a("ops", "manage_suggestion", action));
  await a("lead", "manage_suggestion", action);
  const now = Date.now(),
    day = 86400000;
  await db.tx("simulate-upgrade", (st) => {
    const x = st.suggestions[r.id];
    st.suggestions.probe = {
      ...x,
      id: "probe",
      state: "open",
      probe: "missing_tool",
      tool: "search_commons",
      checked: "old",
    };
    st.suggestions.unresolved = {
      ...x,
      id: "unresolved",
      state: "open",
      probe: "missing_tool",
      tool: "unknown_test",
      checked: "old",
    };
    st.suggestions.old = {
      ...x,
      id: "old",
      state: "open",
      people: ["one"],
      lastAt: now - 31 * day,
    };
    sweepSuggestions(st, now);
    assert.equal(st.suggestions.probe.state, "resolved");
    assert.equal(st.suggestions.unresolved.state, "open");
    assert.equal(st.suggestions.old.state, "archived");
    sweepSuggestions(st, now + 61 * day);
    assert.equal(st.suggestions.unresolved.state, "archived");
    assert.equal(x.state, "accepted");
  });
  await s.reset();
  const monday = Date.parse("2026-12-21T02:00:00Z");
  let clock = monday;
  s.flags.now = () => clock;
  for (let i = 0; i < 3; i++) {
    await a("ops", "submit_suggestion", {
      ...b,
      session: "day" + i,
      obstacle: b.obstacle + i,
    });
    clock += day;
  }
  await assert.rejects(
    a("ops", "submit_suggestion", {
      ...b,
      session: "day4",
      obstacle: b.obstacle + 4,
    }),
    (e: any) => e.status === 429,
  );
  console.log(
    "OK discovery privacy, no extra tasks, feedback dedup, limits, conflicting proposals, admin and expiry",
  );
} finally {
  await s.stop();
}
