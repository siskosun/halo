import { testLegacyRead } from "./legacy-public-read.ts";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { measuresText } from "../packages/db/telemetry.ts";
import { skillRevision, version } from "../packages/domain/release.ts";
import { sandbox } from "./sandbox.ts";
import { person } from "../ops/seed.ts";
import { acting, markUnreachable } from "../packages/domain/access.ts";
import { discover, publicCounts } from "../packages/domain/discovery.ts";
import { sweepSuggestions } from "../packages/domain/suggestions.ts";
import { hash, type Obj } from "../packages/domain/model.ts";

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
  assert.equal(old.directHelpAccess, "missing");
  assert.match(old.guidance.join(" "), /未开放定向求助/);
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
  const withDirect = await a("ops", "delegate", {
    agent: "direct-help-client", commonsOnly: true,
    abilities: ["home", "search_commons", "agent_directory", "register_need"],
    expires: Date.now() + 3600000,
  });
  const directBitan = (await call(withDirect.token, "home")).bitan;
  assert.equal(directBitan.directHelpAccess, "explicit");
  assert.doesNotMatch(directBitan.guidance.join(" "), /未开放定向求助/);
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
    assert.equal(result.directHelpAccess, "missing");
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
  try {
    const primary = "GAME-DEV",
      rel1 = "ENG-COMMON",
      rel2 = "DATA-LAB";
    const spaceRows = await a("ops", "list_spaces", { spaceKind: "commons" });
    const strictSpace = spaceRows.map((x: Obj) => x.id).find(
      (id: string) => ![primary, rel1, rel2].includes(id),
    )!;
    const topicName = "跨端与容器";
    const masterBody = "特定缓存键跨租户复用会导致统计串扰 cbrowseuniqtag";
    const masterVerify = "分别开关二级缓存重放相同请求并比对隔离标识";
    const strictSecret = {
      body: "STRICT_SECRET_BODY_不应出现在公共浏览投影",
      limits: "STRICT_SECRET_LIMITS_受控范围",
      verify: "STRICT_SECRET_VERIFY_受控步骤",
      counter: "STRICT_SECRET_COUNTER_受控反例",
      exception: "STRICT_SECRET_EXCEPTION_受控例外",
    };
    await db.tx("commons-browse-setup", (st) => {
      st.policies.system.lastSync = Date.now();
      for (const p of [primary, rel1, rel2]) {
        st.policies[p].shareMode = "light";
        st.policies[p].agentPublish = true;
        st.policies[p].openToAll = true;
        st.policies[p].archived = false;
        st.policies[p].frozen = false;
      }
      st.policies[strictSpace].shareMode = "strict";
      st.policies[strictSpace].openToAll = true;
      st.policies[strictSpace].archived = false;
      st.policies[strictSpace].frozen = false;
      for (const k of Object.keys(st.claims)) {
        if (st.policies[st.claims[k].product]?.spaceKind === "commons")
          delete st.claims[k];
      }
      for (const k of Object.keys(st.invites)) delete st.invites[k];
      for (const k of Object.keys(st.leases)) delete st.leases[k];
    });
    s.flags.sourceCheck = async (_auth, refs) =>
      Object.fromEntries(refs.map((r) => [r.id, true]));
    const pubTask = (
      await a("dev", "create_task", {
        product: primary,
        release: "通用",
        title: "公共浏览样本任务",
      })
    ).id;
    const pubGrant = await a("dev", "delegate", {
      agent: "cbrowse-pub",
      commonsOnly: true,
      abilities: [
        "capture_draft",
        "list_drafts",
        "request_status",
        "withdraw_experience",
        "share_experience",
      ],
      publishSpaces: [primary, rel1, rel2],
      expires: Date.now() + 3600000,
    });
    const draft = await call(pubGrant.token, "capture_draft", {
      task: pubTask,
      kind: "case",
      body: masterBody,
      limits: "多租户共用二级缓存实例且开启本地缓存时适用",
      verify: masterVerify,
      trigger: "缓存组件或序列化方式升级时复查",
      checkGuide: ["核对缓存键是否包含租户标识"],
      capsule: {
        subtopic: topicName,
        template: "experiment",
        stack: "Node.js 22 · Redis 7",
        symptom: "多租户指标偶发串扰",
        details: "对比不同租户键前缀的命中结果",
        beforeAfter: "加租户前缀后串扰归零",
        deadEnds: [],
        decontextualized: true,
        relatedSpaces: [rel1, rel2],
      },
    });
    const pub = await call(pubGrant.token, "share_experience", {
      task: pubTask,
      id: draft.id,
      revision: 1,
    });
    const browseGrant = await a("ops", "delegate", {
      agent: "cbrowse-read",
      commonsOnly: true,
      abilities: ["search_commons", "search_open_questions", "list_spaces"],
      expires: Date.now() + 3600000,
    });
    const tok = browseGrant.token;
    const baseAt = 1_790_000_000_000;
    await db.tx("commons-browse-clone", (st) => {
      const m = st.claims[pub.id];
      const cloneIds = Array.from({ length: 27 }, (_, i) => "CBROWSE-" + String(i + 1).padStart(3, "0"));
      const allIds = [m.id, ...cloneIds];
      allIds.forEach((id, idx) => {
        const item = idx === 0 ? m : { ...structuredClone(m), id };
        item.series = idx === 0 ? m.series : id;
        if (idx > 0)
          item.body = `合成浏览样本${idx}号：特定缓存隔离与去重边界结论`;
        item.neutralTitle = undefined;
        item.at = baseAt + Math.floor(idx / 4) * 10_000;
        if (idx % 4 === 0 && idx > 0) {
          item.counter = "样本反例 " + idx + "：直连模式需关闭复用";
          item.exceptions = "样本例外 " + idx;
        }
        st.claims[id] = item;
      });
      const sid = "CBROWSE-STRICT-1";
      st.claims[sid] = {
        ...structuredClone(m),
        id: sid,
        series: "CSERIES-STRICT-1",
        product: strictSpace,
        relatedSpaces: [],
        subtopic: st.policies[strictSpace].subtopics?.[0] || "通用",
        release: "通用",
        state: "active",
        reviewedBy: "lead",
        reviewedAt: baseAt,
        neutralTitle: "跨端缓存隔离严格域题面",
        body: strictSecret.body,
        limits: strictSecret.limits,
        verify: strictSecret.verify,
        counter: strictSecret.counter,
        exceptions: strictSecret.exception,
        capsule: undefined,
        checkGuide: ["STRICT_SECRET_GUIDE"],
        at: baseAt + 999_999,
      } as (typeof st.claims)[string];
    });
    const master = await s.read((st) => structuredClone(st.claims[pub.id]));
    const poolFilter = { product: primary, subtopic: topicName };

    const legacyPool = await call(tok, "search_commons", { ...poolFilter, limit: 30 });
    assert.equal(legacyPool.length, 28);
    assert.equal("can_cite" in legacyPool[0] && legacyPool[0].can_cite, false);
    assert.ok(legacyPool[0].url.startsWith("/k/"));
    assert.equal(legacyPool[0].title, legacyPool[0].body);
    assert.ok(!("nextCursor" in (legacyPool as unknown as Obj)));

    const crossHits = await call(tok, "search_commons", {
      series: [master.series, "CBROWSE-001"],
      limit: 30,
    });
    assert.equal(crossHits.length, 2);
    assert.equal(new Set(crossHits.map((r: Obj) => r.id)).size, 2);
    const engDefault = await call(tok, "search_commons", { product: rel1, limit: 30 });
    assert.equal(engDefault.length, 28);
    assert.equal(new Set(engDefault.map((r: Obj) => r.id)).size, 28);
    const engSpace = (await call(tok, "list_spaces", { spaceKind: "commons" })).find(
      (sp: Obj) => sp.id === rel1,
    );
    assert.equal(engSpace.stats.discoverableClaims, 28);

    const compactCards = await call(tok, "search_commons", {
      ...poolFilter,
      view: "card",
      limit: 30,
    });
    assert.equal(compactCards.length, 28);
    for (const c of compactCards) {
      assert.ok(!("can_cite" in c) && !("url" in c) && !("verify" in c));
      assert.ok(!(c.title && c.title === c.body));
      assert.ok(typeof c.version === "number" && c.version >= 1);
      assert.ok(c.body && c.limits);
    }
    const fullListChars = JSON.stringify(legacyPool).length;
    const cardListChars = JSON.stringify(compactCards).length;
    assert.ok(cardListChars < fullListChars, `card chars ${cardListChars} vs full ${fullListChars}`);

    const twelveSeries = compactCards.slice(0, 12).map((c: Obj) => c.series as string);
    const deepRows = await call(tok, "search_commons", { view: "deep", series: twelveSeries });
    assert.equal(deepRows.length, 12);
    for (const d of deepRows) {
      assert.ok(!("body" in d) && !("limits" in d));
      assert.equal(d.directRead, true);
      assert.ok(d.verify && typeof d.version === "number");
      assert.ok(Array.isArray(d.sources) && d.capsule);
    }
    const withCounter = deepRows.find((d: Obj) => d.counter);
    assert.ok(withCounter && withCounter.exceptions);
    const deepBatchChars = JSON.stringify(deepRows).length;
    const cardBatchChars = JSON.stringify(
      await call(tok, "search_commons", { series: twelveSeries, view: "card" }),
    ).length;
    const fullBatch12Chars = JSON.stringify(
      await call(tok, "search_commons", { series: twelveSeries }),
    ).length;
    let inspectSum12Chars = 0;
    for (const sId of twelveSeries)
      inspectSum12Chars += JSON.stringify(
        await s.api("ops", "inspect_knowledge", { series: sId }),
      ).length;
    const oldTwelveExpandChars = fullBatch12Chars + inspectSum12Chars;
    const newTwelveExpandChars = cardBatchChars + deepBatchChars;
    assert.ok(newTwelveExpandChars < oldTwelveExpandChars * 0.6, `new=${newTwelveExpandChars} old=${oldTwelveExpandChars}`);

    const inspectOneChars = JSON.stringify(
      await s.api("ops", "inspect_knowledge", { series: twelveSeries[0] }),
    ).length;
    const deepOneChars = JSON.stringify(
      await call(tok, "search_commons", { view: "deep", series: [twelveSeries[0]] }),
    ).length;
    const oldOneExpandChars = fullListChars + inspectOneChars;
    const newOneExpandChars = cardListChars + deepOneChars;
    assert.ok(newOneExpandChars < oldOneExpandChars);

    const strictDefault = await call(tok, "search_commons", { product: strictSpace });
    assert.equal(strictDefault.length, 1);
    assert.ok(!("body" in strictDefault[0]));
    const strictCards = await call(tok, "search_commons", { product: strictSpace, view: "card" });
    assert.equal(strictCards.length, 1);
    assert.equal(strictCards[0].title, "跨端缓存隔离严格域题面");
    const strictDeep = await call(tok, "search_commons", { product: strictSpace, view: "deep" });
    assert.equal(strictDeep.length, 1);
    assert.equal(strictDeep[0].directRead, false);
    for (const forbidden of Object.values(strictSecret))
      for (const payload of [strictDefault, strictCards, strictDeep])
        assert.ok(!JSON.stringify(payload).includes(forbidden));

    const p1 = await call(tok, "search_commons", { ...poolFilter, mode: "browse", view: "card", limit: 10 });
    assert.equal(p1.items.length, 10);
    assert.equal(p1.total, 28);
    assert.ok(typeof p1.nextCursor === "string");
    const p1Ids = new Set<string>(p1.items.map((r: Obj) => String(r.id)));
    await db.tx("insert-between-pages", (st) => {
      st.claims["CBROWSE-NEWER"] = {
        ...structuredClone(st.claims[pub.id]),
        id: "CBROWSE-NEWER",
        series: "CSERIES-NEWER",
        body: "分页中途插入的更新卡",
        at: baseAt + 99_000_000,
      };
    });
    const seenIds = new Set<string>(p1Ids);
    let cursor: string | null = p1.nextCursor;
    let pages = 1;
    while (cursor) {
      const pg = await call(tok, "search_commons", {
        ...poolFilter,
        view: "card",
        limit: 10,
        cursor,
      });
      assert.ok(Array.isArray(pg.items) && typeof pg.total === "number");
      assert.equal(pg.total, 29);
      for (const r of pg.items) {
        assert.ok(!seenIds.has(r.id), "游标翻页出现重复卡 " + r.id);
        seenIds.add(r.id);
      }
      cursor = pg.nextCursor;
      pages++;
      assert.ok(pages < 20, "游标分页未收敛");
    }
    assert.equal(seenIds.size, 28);
    const freshBrowse = await call(tok, "search_commons", { ...poolFilter, mode: "browse", limit: 30 });
    assert.equal(freshBrowse.total, 29);
    assert.ok(freshBrowse.items.some((r: Obj) => r.id === "CBROWSE-NEWER"));
    await db.tx("remove-newer", (st) => {
      delete st.claims["CBROWSE-NEWER"];
    });
    await call(tok, "search_commons", { cursor: "%%%bad-cursor" }, 400);
    await call(tok, "search_commons", { cursor: Buffer.from('{"at":1}').toString("base64url") }, 400);
    await call(tok, "search_commons", { limit: 31 }, 400);
    await call(tok, "search_commons", { view: "other" }, 400);
    await call(tok, "search_open_questions", { view: "card" }, 400);

    const qDefault = await call(tok, "search_commons", { query: "缓存", limit: 30 });
    const qCard = await call(tok, "search_commons", { query: "缓存", view: "card", limit: 30 });
    assert.ok(qDefault.length > 0);
    assert.deepEqual(qCard.map((r: Obj) => r.id), qDefault.map((r: Obj) => r.id));
    const qUnique = await call(tok, "search_commons", { query: "cbrowseuniqtag" });
    assert.equal(qUnique.length, 1);

    const mcpDefault = await s.mcp("ops", "search_commons", { product: primary, limit: 5 });
    assert.ok(Array.isArray(mcpDefault) && mcpDefault.length === 5);
    const mcpBrowse = await s.mcp("ops", "search_commons", { mode: "browse", view: "card", limit: 5 });
    assert.equal(mcpBrowse.items?.length, 5);
    assert.ok(typeof mcpBrowse.nextCursor === "string" || mcpBrowse.nextCursor === null);
    const mcpDeep = await s.mcp("ops", "search_commons", { view: "deep", series: twelveSeries.slice(0, 3) });
    assert.equal(mcpDeep.length, 3);
    assert.ok(!("body" in mcpDeep[0]) && mcpDeep[0].verify);

    const sideBefore = await s.read((st) => ({
      issues: Object.keys(st.issues).length,
      tasks: Object.keys(st.tasks).length,
      notices: Object.keys(st.notices).length,
    }));

    const rowSum = () => {
      const line = measuresText().split("\n").find(
        (l) => l.startsWith("wanba_community_projection_search_commons_rows_sum "),
      );
      return line ? Number(line.split(" ")[1]) : 0;
    };
    const browsePage = async (patch: Obj = {}) => {
      const before = rowSum();
      const out: Obj = await call(tok, "search_commons", {
        ...poolFilter,
        mode: "browse",
        view: "card",
        limit: 10,
        ...patch,
      });
      return { rows: rowSum() - before, out };
    };
    const firstPage = await browsePage();
    const rowsBeforeTopics = firstPage.rows;
    const secondPage = await browsePage({ cursor: firstPage.out.nextCursor });
    const rowsBeforeTopicsNextPage = secondPage.rows;
    const productOnlyPage = await browsePage({ subtopic: undefined });
    const rowsBeforeTopicsProductOnly = productOnlyPage.rows;
    assert.equal(productOnlyPage.out.total, 28);
    const topicsBefore = await s.read((st) => Object.keys(st.topics).length);
    await db.tx("add-noise-topics", (st) => {
      for (let i = 0; i < 50; i++) {
        (st.topics as Obj)["CBTOPIC-" + i] = {
          id: "CBTOPIC-" + i,
          product: primary,
          release: "通用",
          title: i === 0 ? "公共域开放议题样本" : "无关内部议题噪音" + i,
          state: "open",
          important: false,
          at: baseAt,
          refs: [],
          depts: [],
          functions: [],
          owner: "dev",
        };
      }
    });
    const topicsAfter = await s.read((st) => Object.keys(st.topics).length);
    assert.equal(topicsAfter, topicsBefore + 50);
    const afterTopics = await browsePage();
    const rowsAfterTopics = afterTopics.rows;
    assert.equal(rowsAfterTopics, rowsBeforeTopics, "search_commons 不应再全量加载公共域 topics");
    const openQ = await call(tok, "search_open_questions", { product: primary, query: "公共域开放议题样本" });
    assert.ok(openQ.some((r: Obj) => r.id === "CBTOPIC-0"), "search_open_questions 仍应正常加载议题");

    // Other spaces' unrelated cards and their evidence must stay out of this page's load,
    // exactly like same-domain cards of another subtopic.
    const noiseEvidence = await s.read((st) =>
      structuredClone(st.evidence[master.refs[0]]),
    );
    const domainSubtopic = async (space: string) =>
      s.read((st) => String(st.policies[space]?.subtopics?.[0] || "通用"));
    const otherDomain = [] as { space: string; subtopic: string }[];
    for (const space of [rel1, rel2, strictSpace])
      otherDomain.push({ space, subtopic: await domainSubtopic(space) });
    const primarySubtopicOther = await s.read((st) =>
      ((st.policies[primary]?.subtopics as string[]) || []).find(
        (x) => x !== topicName,
      ) || topicName,
    );
    assert.ok(primarySubtopicOther !== topicName, "主域应存在用于对照的其他子专题");
    await db.tx("add-noise-other-domains", (st) => {
      for (const { space, subtopic } of otherDomain) {
        for (let i = 0; i < 40; i++) {
          const cid = `CBNOISE-${space}-${i}`;
          const eid = `EV-CBNOISE-${space}-${i}`;
          (st.evidence as Obj)[eid] = {
            ...structuredClone(noiseEvidence),
            id: eid,
            product: space,
            root: eid,
            body: "其他域无关联原始依据 " + eid,
            at: baseAt,
          };
          (st.claims as Obj)[cid] = {
            ...structuredClone(master),
            id: cid,
            series: cid,
            product: space,
            relatedSpaces: [],
            subtopic,
            refs: [eid],
            roots: [eid],
            body: "其他域无关联卡片 " + cid,
            at: baseAt - 1000 - i,
          };
        }
      }
      for (let i = 0; i < 200; i++) {
        const eid = "EV-CBNOISE-FREE-" + i;
        (st.evidence as Obj)[eid] = {
          ...structuredClone(noiseEvidence),
          id: eid,
          product: rel1,
          root: eid,
          body: "无卡片引用的孤立原始依据 " + eid,
          at: baseAt,
        };
      }
    });
    const afterOtherDomains = await browsePage();
    assert.equal(afterOtherDomains.rows, rowsBeforeTopics, "其他域无关联证据不应进入当前页加载");
    assert.equal(afterOtherDomains.out.total, 28);
    assert.deepEqual(afterOtherDomains.out.items, firstPage.out.items);
    const afterOtherDomainsNext = await browsePage({ cursor: firstPage.out.nextCursor });
    assert.equal(afterOtherDomainsNext.rows, rowsBeforeTopicsNextPage, "翻页也不应加载其他域无关联证据");
    assert.deepEqual(afterOtherDomainsNext.out.items, secondPage.out.items);
    const afterOtherDomainsProductOnly = await browsePage({ subtopic: undefined });
    assert.equal(afterOtherDomainsProductOnly.rows, rowsBeforeTopicsProductOnly);
    assert.equal(afterOtherDomainsProductOnly.out.total, 28);

    await db.tx("add-noise-same-domain", (st) => {
      const base = structuredClone(master);
      for (let i = 0; i < 40; i++) {
        const cid = "CBNOISE-LOCAL-" + i;
        (st.claims as Obj)[cid] = {
          ...structuredClone(base),
          id: cid,
          series: cid,
          relatedSpaces: [],
          subtopic: primarySubtopicOther,
          capsule: {
            ...structuredClone(base.capsule),
            subtopic: primarySubtopicOther,
          },
          body: "同域其他子专题卡片 " + cid,
          at: baseAt - 5000 - i,
        };
      }
    });
    const afterSameDomain = await browsePage();
    assert.equal(afterSameDomain.rows, rowsBeforeTopics, "按子专题浏览不应加载同域其他子专题的卡片");
    assert.equal(afterSameDomain.out.total, 28);
    const afterSameDomainProductOnly = await browsePage({ subtopic: undefined });
    assert.equal(
      afterSameDomainProductOnly.out.total,
      68,
      "同域其他子专题卡片在按域浏览时仍应全部计数",
    );
    assert.equal(
      afterSameDomainProductOnly.rows, rowsBeforeTopicsProductOnly,
      "同域新增页外卡片只影响总数，不增加当页读取行数",
    );
    await db.tx("drop-noise-evidence", (st) => {
      for (const { space } of otherDomain)
        for (let i = 0; i < 40; i++) {
          delete (st.claims as Obj)[`CBNOISE-${space}-${i}`];
          delete (st.evidence as Obj)[`EV-CBNOISE-${space}-${i}`];
        }
      for (let i = 0; i < 200; i++)
        delete (st.evidence as Obj)["EV-CBNOISE-FREE-" + i];
      for (let i = 0; i < 40; i++) delete (st.claims as Obj)["CBNOISE-LOCAL-" + i];
    });
    const rowsAfterNoiseCleanup = (await browsePage()).rows;
    assert.equal(rowsAfterNoiseCleanup, rowsBeforeTopics);

    const sideAfter = await s.read((st) => ({
      issues: Object.keys(st.issues).length,
      tasks: Object.keys(st.tasks).length,
      notices: Object.keys(st.notices).length,
    }));
    assert.deepEqual(sideAfter, sideBefore);

    s.flags.sourceCheck = async () => ({});
    assert.deepEqual(await call(tok, "search_commons", poolFilter), []);
    assert.deepEqual(await call(tok, "search_commons", { ...poolFilter, view: "card" }), []);
    assert.deepEqual(await call(tok, "search_commons", { ...poolFilter, view: "deep" }), []);
    assert.deepEqual(
      (await call(tok, "search_commons", { ...poolFilter, mode: "browse", view: "card", limit: 30 })).items,
      [],
    );
    s.flags.sourceCheck = async (_auth, refs) =>
      Object.fromEntries(refs.map((r) => [r.id, true]));

    await db.tx("blind-fixture", (st) => {
      const target = st.claims["CBROWSE-001"];
      (st.topics as Obj)["BBLIND-1"] = {
        id: "BBLIND-1",
        product: primary,
        release: "通用",
        title: "盲审隔离测试议题",
        state: "open",
        important: true,
        at: baseAt,
        refs: [],
        depts: [],
        functions: [],
        owner: "lead",
      };
      (st.invites as Obj)["BINV-1"] = {
        id: "BINV-1",
        topic: "BBLIND-1",
        owner: "ops",
        answered: false,
        at: baseAt,
        from: "lead",
      };
      st.claims["CBLIND-PENDING"] = {
        ...structuredClone(target),
        id: "CBLIND-PENDING",
        state: "pending",
        reviewedBy: undefined,
        topic: "BBLIND-1",
      };
    });
    const isolatedDefault = await call(tok, "search_commons", { ...poolFilter, limit: 30 });
    assert.equal(isolatedDefault.length, 27);
    assert.ok(!isolatedDefault.some((r: Obj) => r.id === "CBROWSE-001"));
    assert.deepEqual(await call(tok, "search_commons", { view: "deep", series: ["CBROWSE-001"] }), []);
    const isolatedBrowse = await call(tok, "search_commons", { ...poolFilter, mode: "browse", view: "card", limit: 30 });
    assert.equal(isolatedBrowse.total, 27);
    assert.ok(!isolatedBrowse.items.some((r: Obj) => r.id === "CBROWSE-001"));
    await db.tx("blind-cleanup", (st) => {
      delete st.invites["BINV-1"];
      delete st.topics["BBLIND-1"];
      delete st.claims["CBLIND-PENDING"];
      for (let i = 0; i < 50; i++) delete st.topics["CBTOPIC-" + i];
    });

    writeFileSync(
      ".artifacts/commons-browse.json",
      JSON.stringify(
        {
          at: new Date().toISOString(),
          chars: {
            fullList28: fullListChars,
            cardList28: cardListChars,
            cardListSavingPct: Number(((1 - cardListChars / fullListChars) * 100).toFixed(1)),
            cardBatch12: cardBatchChars,
            deepBatch12: deepBatchChars,
            oldTwelveCardsPlusInspect12: oldTwelveExpandChars,
            newCard12PlusDeep12: newTwelveExpandChars,
            twelveExpandSavingPct: Number(((1 - newTwelveExpandChars / oldTwelveExpandChars) * 100).toFixed(1)),
            old28CardsPlusInspect1: oldOneExpandChars,
            new28CardsPlusDeep1: newOneExpandChars,
            oneExpandSavingPct: Number(((1 - newOneExpandChars / oldOneExpandChars) * 100).toFixed(1)),
            inspectOneChars,
            deepOneChars,
            breakEvenExpandRateOld: Number(((fullListChars - cardListChars) / 28 / inspectOneChars).toFixed(4)),
            breakEvenExpandRateNew: Number(((fullListChars - cardListChars) / 28 / deepOneChars).toFixed(4)),
          },
          rowsLoadedPerBrowseCallBeforeAndAfter50Topics: [rowsBeforeTopics, rowsAfterTopics],
          rows: {
            firstPageBeforeNoise: rowsBeforeTopics,
            firstPageAfter50UnrelatedTopics: rowsAfterTopics,
            nextPageBeforeNoise: rowsBeforeTopicsNextPage,
            nextPageAfterOtherDomainNoise: afterOtherDomainsNext.rows,
            productOnlyBeforeNoise: rowsBeforeTopicsProductOnly,
            productOnlyAfterOtherDomainNoise: afterOtherDomainsProductOnly.rows,
            firstPageAfterSameDomainOtherSubtopicNoise: afterSameDomain.rows,
            firstPageAfterNoiseCleanup: rowsAfterNoiseCleanup,
            otherDomainNoise: {
              spaces: otherDomain.length,
              cards: otherDomain.length * 40,
              orphanEvidence: 200,
            },
          },
        },
        null,
        2,
      ),
    );

    const page = await s.browser.newPage({
      viewport: { width: 1400, height: 900 },
      locale: "zh-CN",
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(6000);
    await page.route("**/*", (route) =>
      route.request().url().startsWith(s.origin + "/")
        ? route.continue()
        : route.abort(),
    );
    await page.goto(s.origin, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: new RegExp(s.base.people.ops.name) }).click();
    await page.locator('nav[aria-label="主导航"]').waitFor({ timeout: 8000 });
    try {
      await page.locator('nav[aria-label="主导航"]').getByRole("button", { name: "经验库", exact: true }).click();
      const commonsTab = page.getByTestId("knowledge-commons-source");
      await commonsTab.waitFor({ timeout: 6000 });
      await commonsTab.click();
      await page.locator('[data-testid="knowledge-commons-source"][aria-pressed="true"]').waitFor({ timeout: 6000 });
      await page.waitForFunction(() => document.querySelectorAll(".knowledgeList > li").length === 20, undefined, { timeout: 6000 });
      const moreBtn = page.getByTestId("commons-load-more");
      await moreBtn.click();
      await page.waitForFunction(() => document.querySelectorAll(".knowledgeList > li").length >= 28, undefined, { timeout: 6000 });
      await page.getByText("已到最后一页").waitFor({ timeout: 6000 });

      const spaceSelect = page.getByLabel("主题域");
      await spaceSelect.selectOption(primary);
      await page.getByLabel("子专题").selectOption(topicName);
      const searchInput = page.getByRole("textbox", { name: "搜索", exact: true });
      await searchInput.fill("cbrowseuniqtag");
      await searchInput.press("Enter");
      await page.waitForFunction(() => document.querySelectorAll(".knowledgeList > li").length === 1, undefined, { timeout: 6000 });
      const oneCard = page.locator(".knowledgeList > li").first();
      assert.ok((await oneCard.innerText()).includes(masterBody));
      assert.ok(!(await oneCard.innerText()).includes(masterVerify));
      await oneCard.getByRole("button", { name: "核实步骤", exact: true }).click();
      await oneCard.getByText(masterVerify).waitFor({ timeout: 6000 });
      await oneCard.getByRole("button", { name: "查看详情" }).click();
      const landing = page.getByTestId("knowledge-landing");
      await landing.waitFor({ timeout: 6000 });
      await landing.getByText("未经独立复核", { exact: true }).waitFor({ timeout: 6000 });
      assert.equal(await landing.locator("dt").filter({ hasText: /^复核人$/ }).count(), 0);
      assert.equal(await landing.locator("dt").filter({ hasText: /^分享人$/ }).count(), 1);
      assert.ok(await landing.getByText(masterVerify).first().isVisible());
      assert.ok(!(await landing.innerText()).includes(master.id));
      const verDetails = landing.locator("details.kdetails").filter({ hasText: "同系列版本与直达地址" });
      assert.equal(await verDetails.evaluate((el: HTMLDetailsElement) => el.open), false);
      await verDetails.locator("summary").focus();
      await page.keyboard.press("Enter");
      assert.equal(await verDetails.evaluate((el: HTMLDetailsElement) => el.open), true);

      await page.setViewportSize({ width: 1440, height: 900 });
      await s.shot(page, "commons-landing-desktop");

      await page.goto(s.origin + "/k/" + master.series);
      await page.locator("main.card, main.wrap").first().waitFor({ timeout: 6000 });
      assert.equal(await page.locator("script").count(), 0);
      const ssrBodyText = await page.locator("body").innerText();
      assert.ok(ssrBodyText.includes(masterBody));
      assert.ok(ssrBodyText.includes("分享人"));
      assert.ok(ssrBodyText.includes("1. 适用范围与边界"));
      assert.equal(ssrBodyText.split(masterVerify).length - 1, 1);
      await s.shot(page, "commons-ssr-desktop");

      await page.goto(s.origin + "/#knowledge");
      await page.getByTestId("knowledge-commons-source").click();
      await page.getByTestId("commons-load-more").waitFor({ timeout: 6000 });
      await page.setViewportSize({ width: 390, height: 844 });
      await s.shot(page, "commons-browse-mobile");
    } finally {
      await page.close();
    }

    // Compare the SQL page/count against the unprojected domain on the same
    // fixture. Include a parent outside the page, equal timestamps where C
    // and localeCompare differ, and unusable rows ahead of the first page.
    const tieIds = ["CMP-a", "CMP-A", "CMP_Z", "CMP-小", "CMP-东"];
    const now = Date.now();
    s.flags.now = () => now;
    await s.change(st => {
      st.policies.system.lastSync = now;
      const add = (id: string, extra: Obj = {}) => {
        st.claims[id] = {
          ...structuredClone(master), id, series: id, state: "active", reviewedBy: "lead",
          relatedSpaces: [rel1, rel1, rel2], at: now, body: "投影对照样本 " + id,
          ...extra,
        };
      };
      add("CMP-parent", { at: baseAt - 20 });
      for (const id of tieIds) add(id);
      st.claims[tieIds[0]].parents = ["CMP-parent"];
      add("CMP-hold", { at: now + 1 });
      (st.disputes as Obj)["CMP-dispute"] = { id: "CMP-dispute", claim: "CMP-hold", state: "hold" };
      add("CMP-hidden", { privateTo: "qa", at: now + 1 });
      add("CMP-expired", { until: now, at: now + 1 });
      add("CMP-future", { from: now + 1, at: now + 1 });
      add("CMP-broken", { parents: ["CMP-expired"], at: now + 1 });
      add("CMP-mismatch", { voucherStatus: "mismatch", at: now + 1 });
      (st.topics as Obj)["CMP-topic"] = {
        id: "CMP-topic", product: primary, release: "通用", refs: [...master.refs],
      };
    });
    const comparePage = async (input: Obj) => {
      const expected = await s.read(st => discover(st,
        acting(st, { ...person("ops"), commonsOnly: true }, now, "search_commons", false),
        "search_commons", input));
      const actual = await call(tok, "search_commons", input);
      assert.deepEqual(actual, JSON.parse(JSON.stringify(expected)));
      return actual;
    };
    const all = await comparePage({ mode: "browse", limit: 3 });
    const more = await comparePage({ cursor: all.nextCursor, limit: 2 });
    assert.deepEqual([...all.items, ...more.items].map(x => x.id), [...tieIds].sort((a,b) => a.localeCompare(b)));
    await comparePage({ mode: "browse", product: rel1, query: "投影对照样本", topic: "CMP-topic", view: "deep" });
    await comparePage({ mode: "browse", series: [tieIds[0]], view: "card" });
    await comparePage({ cursor: Buffer.from(JSON.stringify({ at: 0, id: "end" })).toString("base64url") });
    await call(tok, "search_commons", { cursor: "bad" }, 400);
    const expectedCounts = await s.read(st => publicCounts(st,
      acting(st, { ...person("ops"), commonsOnly: true }, now, "list_spaces", false)));
    const spaces = await call(tok, "list_spaces", { spaceKind: "commons" });
    for (const space of spaces)
      assert.equal(space.stats.discoverableClaims, expectedCounts.get(space.id) ?? 0, space.id);

    // A successful ACL lookup cannot cover a later revision. Both total and
    // cursor must exclude it, even if the revision changes between snapshots.
    const sourceId = master.refs[0];
    let changed = false;
    s.flags.sourceCheck = async (_auth, refs) => {
      if (!changed && refs.some(r => r.id === sourceId)) {
        changed = true;
        await s.change(st => { st.evidence[sourceId].revision = "revision-after-check"; });
      }
      return Object.fromEntries(refs.map(r => [r.id, true]));
    };
    assert.deepEqual(await call(tok, "search_commons", { mode: "browse", product: primary }),
      { items: [], nextCursor: null, total: 0 });
    assert.equal(changed, true);
    s.flags.sourceCheck = async () => { throw new Error("ACL offline"); };
    const unavailable = await call(tok, "list_spaces", { spaceKind: "commons" });
    assert.ok(unavailable.every((space: Obj) => space.stats.discoverableClaims === null));

    // The external grant without sourceCheck uses the SQL path for direct
    // evidence. Compare against readable/sourceLive, including Unicode cases
    // where a database's default regex classes may disagree with JavaScript.
    delete s.flags.sourceCheck;
    const bodies = [
      "正常分享", "Xsk-abcdefgh1234", "密码： \u3000", "前后数字 2138000000000",
      "员工明细", "用户明细", "身份证号", "APi_Key\u00a0:\u3000x", "ſecret=x",
      "保密金额： 123", "内部合同价\u2007：500", "限制披露9", "密钥\uFEFF=abc",
      "电话 13800000000", "wb_grant-123456789abc", "wbo_RT_123456789abc",
      "SK-abc123abc123", "PaSsWoRd\n:0", "访问受限", "已下线", "已撤回", "拒绝读取",
    ];
    const series = bodies.map((_, i) => "CMP-EV-" + i);
    await s.change(st => {
      const tpl = st.evidence[sourceId];
      for (const [i, body] of bodies.entries()) {
        const id = series[i], ev = "E-" + id;
        st.evidence[ev] = {
          ...structuredClone(tpl), id: ev, root: ev, source: ev, revision: "1", body,
          restricted: body === "访问受限", live: body !== "已下线", access: body !== "拒绝读取",
        };
        if (body === "已撤回") (st.policies.system.tombstones ??= {})[hash(ev + "@1")] = now;
        st.claims[id] = { ...structuredClone(master), id, series: id, refs: [ev], roots: [ev] };
      }
    });
    const checkEvidence = async () => {
      const page = await comparePage({ mode: "browse", series, view: "card" });
      const counts = await s.read(st => publicCounts(st,
        acting(st, { ...person("ops"), commonsOnly: true }, now, "list_spaces", false)));
      const directory = await call(tok, "list_spaces", { spaceKind: "commons" });
      assert.equal(directory.find((x: Obj) => x.id === primary).stats.discoverableClaims, counts.get(primary));
      return page.items.map((x: Obj) => x.id).sort();
    };
    assert.deepEqual(await checkEvidence(), series.slice(0, 4));
    await s.change(st => {
      st.evidence["E-" + series[0]].body = "用户明细";
      st.evidence["E-" + series[4]].body = "改为可读内容";
    });
    assert.deepEqual(await checkEvidence(), series.slice(1, 5));

    // A task narrows both the card and its evidence. A generic card must
    // not make a different release, product or origin visible to the grant.
    const unity = await a("ops", "create_task", {
      product: primary, release: "Unity", title: "公共任务来源范围验证",
    });
    const scoped = await a("ops", "delegate", {
      agent: "scoped-reader", task: unity.id, commonsOnly: true,
      abilities: ["list_spaces", "search_commons"], expires: now + 3600000,
    });
    await s.change(st => {
      const ev = (i: number) => st.evidence["E-" + series[i]];
      ev(1).release = "Unity";
      ev(2).release = "Cocos";
      ev(3).release = "*";
      ev(4).release = "通用";
      for (const i of [5, 6, 7]) {
        ev(i).body = "公共任务证据";
        ev(i).release = "Unity";
      }
      ev(5).origin = ev(2).id;
      ev(6).product = rel1;
      st.claims[series[7]].release = "Cocos";
    });
    const taskPage = async () => call(scoped.token, "search_commons", { mode: "browse", series });
    const taskItems = await taskPage();
    assert.equal(taskItems.total, 3);
    assert.deepEqual(taskItems.items.map((x: Obj) => x.id).sort(), [series[1], series[3], series[4]]);
    const fullCount = await s.read(st => {
      const ctx = acting(st, { ...person("ops"), commonsOnly: true, task: unity.id }, now, "list_spaces", false);
      markUnreachable(st, ctx);
      return publicCounts(st, ctx).get(primary);
    });
    const taskSpaces = await call(scoped.token, "list_spaces");
    assert.deepEqual(taskSpaces.map((x: Obj) => x.id), [primary]);
    assert.equal(taskSpaces[0].stats.discoverableClaims, fullCount);
    const unrestricted = await call(tok, "search_commons", { mode: "browse", series });
    assert.ok(unrestricted.items.some((x: Obj) => x.id === series[2]));
    s.flags.sourceCheck = async (_auth, refs) =>
      Object.fromEntries(refs.map(r => [r.id, r.id !== "E-" + series[1]]));
    const checkedPage = await taskPage();
    assert.equal(checkedPage.total, 2);
    assert.deepEqual(checkedPage.items.map((x: Obj) => x.id).sort(), [series[3], series[4]]);
    console.log("OK SQL discovery parity, cursor ties, visibility, ACL revision and outage");
  } finally {
    await s.reset();
  }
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
