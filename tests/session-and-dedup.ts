import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { hash, type Obj } from "../packages/domain/model.ts";
import {
  readSessionAbsoluteMinutes,
  readSessionMinutes,
} from "../packages/adapters/identity.ts";
import { Store } from "../packages/db/store.ts";
import {
  Service,
  SENSITIVE_ADMIN_FRESH_OPS,
} from "../packages/domain/service.ts";
import { skillRevision } from "../packages/domain/release.ts";
import {
  loadOpenRelated,
  mapOpenRelatedRows,
} from "../apps/web/similarOpen.ts";
import type { WebRead } from "../apps/web/client.ts";

const s = await sandbox();
const results: string[] = [];

async function loginWeb(uid: string) {
  const page = await s.browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  await page.goto(s.origin + "/");
  await page
    .getByRole("button", {
      name: new RegExp(s.base.people[uid].name as string),
    })
    .first()
    .click();
  await page.locator("main#main-content").waitFor({ timeout: 20000 });
  return page;
}

try {
  const prevEnv = process.env.WB_SESSION_MINUTES;
  const prevAbsoluteEnv = process.env.WB_SESSION_ABSOLUTE_MINUTES;
  try {
    delete process.env.WB_SESSION_MINUTES;
    delete process.env.WB_SESSION_ABSOLUTE_MINUTES;
    assert.equal(readSessionMinutes(), 60);
    assert.equal(readSessionAbsoluteMinutes(), 480);
    process.env.WB_SESSION_MINUTES = "10080";
    assert.equal(readSessionMinutes(), 10080);
    process.env.WB_SESSION_MINUTES = "10081";
    assert.throws(() => readSessionMinutes());
    process.env.WB_SESSION_ABSOLUTE_MINUTES = "10081";
    assert.throws(() => readSessionAbsoluteMinutes());
    assert.throws(() => new Store(s.db.url, s.db.tenant));

    process.env.WB_SESSION_MINUTES = "60";
    process.env.WB_SESSION_ABSOLUTE_MINUTES = "15";
    const captured = new Store(s.db.url, s.db.tenant);
    try {
      assert.equal(captured.sessionTtlMs, 60 * 60000);
      assert.equal(captured.sessionAbsoluteTtlMs, 15 * 60000);
      process.env.WB_SESSION_MINUTES = "10080";
      process.env.WB_SESSION_ABSOLUTE_MINUTES = "10080";
      assert.equal(
        captured.sessionTtlMs,
        60 * 60000,
        "请求路径不得重读闲置时限",
      );
      assert.equal(
        captured.sessionAbsoluteTtlMs,
        15 * 60000,
        "请求路径不得重读绝对上限",
      );
    } finally {
      await captured.close();
    }

    process.env.WB_SESSION_MINUTES = "10080";
    process.env.WB_SESSION_ABSOLUTE_MINUTES = "10080";
    s.db.sessionTtlMs = 10080 * 60000;
    s.db.sessionAbsoluteTtlMs = 10080 * 60000;
    const sevenDayKey = "sess-ttl-7d-" + Date.now();
    const sevenExp = Date.now() + 10 * 60000;
    const sevenSaved = await s.db.saveSession(
      sevenDayKey,
      {
        uid: "ops",
        client: "browser",
        web: true,
        exp: sevenExp,
        verified: true,
      },
      sevenExp,
    );
    assert.equal(
      sevenSaved.exp,
      sevenExp,
      "绝对上限未到不应改变本次登录的初始终止时间",
    );
    const sevenLoaded = await s.db.loadSession(sevenDayKey);
    assert.ok(
      sevenLoaded && sevenLoaded.exp! > Date.now() + 6 * 24 * 3600000,
      "7 天 TTL 下不足半期会话应顺延到约 7 天",
    );

    process.env.WB_SESSION_MINUTES = "60";
    process.env.WB_SESSION_ABSOLUTE_MINUTES = "15";
    s.db.sessionTtlMs = 60 * 60000;
    s.db.sessionAbsoluteTtlMs = 15 * 60000;
    const absoluteStart = Date.now();
    const nearKey = "sess-near-" + Date.now();
    const nearExp = Date.now() + 60 * 60000;
    const nearSaved = await s.db.saveSession(
      nearKey,
      {
        uid: "ops",
        client: "browser",
        web: true,
        exp: nearExp,
        verified: true,
      },
      nearExp,
    );
    assert.ok(
      nearSaved.exp! >= absoluteStart + 14 * 60000 &&
        nearSaved.exp! <= absoluteStart + 16 * 60000,
      "saveSession 将 initial exp 限制在绝对上限内",
    );
    const nearLoaded = await s.db.loadSession(nearKey);
    assert.ok(
      nearLoaded &&
        nearLoaded.exp! > Date.now() + 14 * 60000 &&
        nearLoaded.exp! <= absoluteStart + 16 * 60000,
      "滑动续期不得越过 absolute_until",
    );
    assert.equal(
      nearLoaded?.authenticatedAt,
      nearSaved.authenticatedAt,
      "滑动续期不得改变首次登录时间",
    );

    s.db.sessionAbsoluteTtlMs = 120 * 60000;
    const farKey = "sess-far-" + Date.now();
    const farExp = Date.now() + 50 * 60000;
    const farSaved = await s.db.saveSession(
      farKey,
      { uid: "ops", client: "browser", web: true, exp: farExp, verified: true },
      farExp,
    );
    const farLoaded = await s.db.loadSession(farKey);
    assert.equal(
      farLoaded?.exp,
      farSaved.exp,
      "绝对上限内剩余超过一半时不重复续期",
    );

    s.db.sessionAbsoluteTtlMs = 15 * 60000;
    await s.db.pool.query(
      "update sessions set absolute_until=$3, until_at=least(until_at,$3) where tenant=$1 and token_hash=$2",
      [s.db.tenant, hash(nearKey), new Date(Date.now() - 1000)],
    );
    assert.equal(
      await s.db.loadSession(nearKey),
      undefined,
      "达到绝对上限后必须拒绝会话，即使期间持续访问",
    );

    await s.db.pool.query(
      "delete from sessions where tenant=$1 and token_hash = any($2::text[])",
      [s.db.tenant, [nearKey, farKey, sevenDayKey].map((k) => hash(k))],
    );
    s.db.sessionTtlMs = 15 * 60000;
    s.db.sessionAbsoluteTtlMs = 15 * 60000;
    const demoLogin = await fetch(s.origin + "/auth/demo", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: s.origin,
      },
      body: JSON.stringify({ uid: "ops" }),
    });
    assert.equal(demoLogin.status, 200);
    const setCookie = demoLogin.headers.get("set-cookie") || "";
    const initialMaxAge = Number(/Max-Age=(\d+)/i.exec(setCookie)?.[1]);
    assert.ok(
      initialMaxAge > 14 * 60 && initialMaxAge <= 15 * 60,
      "登录 Cookie 的 maxAge 必须受绝对上限封顶",
    );
    const rawToken = setCookie.split(";")[0].split("=")[1];
    const cookieHeader = setCookie.split(";")[0];
    const sessionRefresh = await fetch(s.origin + "/auth/session", {
      headers: { cookie: cookieHeader },
    });
    assert.equal(sessionRefresh.status, 200);
    const refreshedCookie = sessionRefresh.headers.get("set-cookie") || "";
    const refreshedMaxAge = Number(/Max-Age=(\d+)/i.exec(refreshedCookie)?.[1]);
    assert.ok(
      refreshedMaxAge > 14 * 60 && refreshedMaxAge <= 15 * 60,
      "已登录请求刷新 Cookie 时仍不得超过 absolute_until",
    );
    const csrf = ((await sessionRefresh.json()) as Obj).identity
      ?.csrf as string;
    const checkout = await fetch(s.origin + "/api/checkout_knowledge", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: cookieHeader,
        origin: s.origin,
        "x-wb-csrf": csrf,
      },
      body: JSON.stringify({
        task: "ops-A-R7",
        id: s.seedData.claim,
        request: "cookie-absolute-cap",
      }),
    });
    assert.equal(checkout.status, 200);
    const checkoutCookie = checkout.headers.get("set-cookie") || "";
    const checkoutMaxAge = Number(/Max-Age=(\d+)/i.exec(checkoutCookie)?.[1]);
    assert.ok(
      checkoutMaxAge > 14 * 60 && checkoutMaxAge <= 15 * 60,
      "正常已登录 API 请求必须按同一绝对到期时间续写 Cookie",
    );
    await s.db.pool.query(
      "update sessions set absolute_until=$3, until_at=least(until_at,$3) where tenant=$1 and token_hash=$2",
      [s.db.tenant, hash(rawToken), new Date(Date.now() - 1000)],
    );
    const expired = await fetch(s.origin + "/auth/session", {
      headers: { cookie: cookieHeader },
    });
    const expiredCookie = expired.headers.get("set-cookie") || "";
    assert.match(expiredCookie, /wb_session=;.*Max-Age=0/i);
    assert.equal(((await expired.json()) as Obj).identity, undefined);
    await s.db.logout(rawToken);
    s.db.sessionTtlMs = 60 * 60000;
    s.db.sessionAbsoluteTtlMs = 8 * 3600000;
  } finally {
    if (prevEnv === undefined) delete process.env.WB_SESSION_MINUTES;
    else process.env.WB_SESSION_MINUTES = prevEnv;
    if (prevAbsoluteEnv === undefined)
      delete process.env.WB_SESSION_ABSOLUTE_MINUTES;
    else process.env.WB_SESSION_ABSOLUTE_MINUTES = prevAbsoluteEnv;
  }
  results.push(
    "S1 OK 会话滑动续期受绝对上限约束，首次登录时间不滑动，达到上限后拒绝继续使用",
  );

  const staleSessionKey = "sess-stale-admin-" + Date.now();
  const liveSessionKey = "sess-live-admin-" + Date.now();
  const sessionStart = Date.now();
  assert.deepEqual(
    [...SENSITIVE_ADMIN_FRESH_OPS].sort(),
    ["channels", "configure_space", "freeze", "traffic_decide"],
    "四类敏感管理操作都必须执行新近认证校验",
  );
  try {
    s.db.flags.now = () => sessionStart;
    await s.db.saveSession(
      staleSessionKey,
      {
        uid: "lead",
        client: "browser",
        web: true,
        exp: Date.now() + 8 * 3600000,
        verified: true,
      },
      Date.now() + 8 * 3600000,
    );
    await s.db.saveSession(
      liveSessionKey,
      {
        uid: "lead",
        client: "browser",
        web: true,
        exp: Date.now() + 8 * 3600000,
        verified: true,
      },
      Date.now() + 8 * 3600000,
    );
    s.db.flags.now = () => sessionStart + 16 * 60000;
    const staleLoaded = await s.db.loadSession(staleSessionKey);
    s.db.flags.now = () => sessionStart + 5 * 60000;
    const liveLoaded = await s.db.loadSession(liveSessionKey);
    s.db.flags.now = () => sessionStart + 5 * 60000;
    assert.ok(staleLoaded && liveLoaded, "管理会话测试样本应可读取");
    const service = new Service(s.db);
    s.db.flags.now = () => sessionStart + 16 * 60000;
    await assert.rejects(
      service.execute(staleLoaded, "freeze", {
        product: "A",
        enabled: true,
        request: "stale-admin-freeze",
      }),
      (e: any) => e?.status === 401 && e?.code === "login",
    );
    s.db.flags.now = () => sessionStart + 5 * 60000;
    const freshFreeze = await service.execute(liveLoaded, "freeze", {
      product: "A",
      enabled: true,
      request: "fresh-admin-freeze",
    });
    assert.equal(
      freshFreeze.frozen,
      true,
      "未超过 15 分钟的敏感管理操作仍可执行",
    );
    await service.execute(liveLoaded, "freeze", {
      product: "A",
      enabled: false,
      request: "fresh-admin-unfreeze",
    });
  } finally {
    delete s.db.flags.now;
    await s.db.pool.query(
      "delete from sessions where tenant=$1 and token_hash = any($2::text[])",
      [s.db.tenant, [staleSessionKey, liveSessionKey].map((key) => hash(key))],
    );
  }
  results.push("S4 OK 敏感管理操作在登录超过 15 分钟后返回 401 并要求重新认证");

  const p1 = await loginWeb("ops");
  try {
    await p1.evaluate(async () => {
      await fetch("/auth/demo", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ uid: "ops" }),
      });
    });
    const cookieStillValid = await p1.evaluate(async () => {
      const j = await (await fetch("/auth/session")).json();
      return !!j.identity;
    });
    assert.equal(cookieStillValid, true, "跨标签登录后 Cookie 会话本身仍有效");

    await p1.locator('button[aria-label="经验库"]').first().click();
    await p1.waitForFunction(
      () => location.hash.includes("knowledge"),
      undefined,
      { timeout: 15000 },
    );
    await p1.waitForTimeout(1200);
    const staleBannerCount = await p1
      .locator(".sticky-err")
      .filter({ hasText: /请登录|登录状态需要更新/ })
      .count();
    assert.equal(
      staleBannerCount,
      0,
      "CSRF 失配但 Cookie 有效时应自动刷新 CSRF 并重试成功，不弹 401 横幅",
    );
  } finally {
    await p1.close();
  }
  results.push(
    "S2 OK 其他标签页登录覆盖 Cookie 导致 CSRF 失配时，go() 自动刷新 session 并用新 CSRF 重试成功、无横幅",
  );

  const p2 = await loginWeb("ops");
  try {
    await s.db.pool.query("delete from sessions where tenant=$1", [
      s.db.tenant,
    ]);
    await p2.locator('button[aria-label="求助广场"]').first().click();
    const banner = p2.locator(".sticky-err");
    await banner.waitFor({ timeout: 15000 });
    await banner.getByText("登录状态需要更新").waitFor({ timeout: 5000 });
    assert.equal(
      await banner
        .getByRole("button", { name: "刷新登录状态", exact: true })
        .count(),
      1,
    );
    assert.equal(
      await banner
        .getByRole("button", { name: "重新登录", exact: true })
        .count(),
      1,
    );
    assert.equal(
      await banner.getByRole("button", { name: "重试", exact: true }).count(),
      0,
      "401 时不得显示盲目重试按钮",
    );
  } finally {
    await p2.close();
  }
  results.push(
    "S3 OK 真掉线 401 显示「刷新登录状态」「重新登录」专用横幅且不再提供盲目「重试」按钮",
  );

  const opsPerson: any = s.base.people.ops;
  const baseFields = {
    task: "ops-A-R7",
    depts: [opsPerson.dept],
    functions: [opsPerson.expert[0]],
  };
  const topicA = await s.api(
    "ops",
    "ask",
    {
      ...baseFields,
      title: "星环导出报表缺行怎么排查",
      body: "导出星环报表时发现缺行，原始记录如何核对？",
      request: "req-dd-topic-1",
    },
    true,
  );
  assert.notEqual(topicA.state, "draft");

  const beforeTopics = await s.read((st) => Object.keys(st.topics).length);
  const dupExisting = await s.api(
    "ops",
    "ask",
    {
      ...baseFields,
      title: "星环导出报表缺行怎么排查",
      body: "导出星环报表时发现缺行，原始记录如何核对？",
      existing: "D-6401221c-1e97-4dc0-8b33-5936afbd1d3d",
      request: "req-dd-topic-2",
    },
    true,
  );
  assert.equal(
    dupExisting.state,
    "merged",
    "传 existing 不得绕过同题同正文合并",
  );
  assert.equal(dupExisting.id, topicA.id);
  assert.equal(
    await s.read((st) => Object.keys(st.topics).length),
    beforeTopics,
    "重复议题不应新建 topic",
  );

  const similarArgs = {
    ...baseFields,
    title: "星环导出报表缺行排查请教",
    body: "已经排除了筛选条件问题，想确认还有哪些核对思路。",
    request: "req-dd-topic-3",
  };
  const topicB = await s.api("ops", "ask", similarArgs, true);
  assert.notEqual(topicB.state, "draft");
  assert.ok(
    Array.isArray(topicB.similar) && topicB.similar.includes(topicA.id),
    "相近标题应返回 similar ID 数组",
  );
  assert.ok(
    Array.isArray(topicB.similarTopics) &&
      topicB.similarTopics.some((x: any) => x.id === topicA.id && x.title),
  );
  const topicBReplay = await s.api("ops", "ask", similarArgs, true);
  assert.equal(topicBReplay.id, topicB.id, "同 request 同参数应幂等回放");
  assert.deepEqual(
    topicBReplay.similarTopics,
    topicB.similarTopics,
    "幂等回放不得丢失 similarTopics",
  );
  assert.ok(
    Array.isArray(topicBReplay.similar) &&
      topicBReplay.similar.includes(topicA.id),
    "幂等回放不得丢失 similar",
  );

  const needBase = {
    task: "ops-A-R7",
    decision: "确定报表是否可归档使用",
    missing: "缺少导出报表缺行独立核对",
    conditions: ["给出独立核对结论"],
    kind: "single",
    visibility: "open",
    necessary: false,
  };
  const subjectVocab = [
    ...new Set(
      Object.values(s.base.people)
        .filter((p: any) => p.active)
        .flatMap((p: any) => p.expert || []),
    ),
  ] as string[];
  const subjectA = subjectVocab[0];
  const subjectB = subjectVocab.find((x) => x !== subjectA)!;
  assert.ok(subjectA && subjectB);

  const n1 = await s.api(
    "ops",
    "register_need",
    {
      ...needBase,
      brief: "核对星环导出报表缺行样本完整性",
      subject: subjectA,
    },
    true,
  );
  assert.notEqual(n1.state, "draft");
  const n2 = await s.api(
    "ops",
    "register_need",
    {
      ...needBase,
      brief: "核对星环导出报表缺行样本完整性复核",
      subject: subjectB,
    },
    true,
  );
  assert.notEqual(n2.id, n1.id, "不同 brief/subject 不应被签名硬合并");
  assert.ok(
    n2.similarNeeds?.some((x: any) => x.id === n1.id),
    "subject 不同但内容相近的求助应通过 similarNeeds 召回",
  );

  const preview = await s.api(
    "ops",
    "register_need",
    {
      ...needBase,
      brief: "星环导出报表缺行怎么核对",
      subject: subjectA,
      checkOnly: true,
    },
    true,
  );
  assert.equal(preview.state, "preview");

  assert.ok(
    preview.similarTopics?.some((x: any) => x.id === topicA.id),
    "checkOnly 预检应返回相似公开议题 similarTopics",
  );

  const hp = await s.api(
    "ops",
    "help_plaza",
    { query: "星环导出报表 缺行" },
    true,
  );
  assert.ok(
    hp.items.some((x: any) => x.topicId === topicA.id || x.id === topicA.id),
    "help_plaza 非连续子串 query 也应经相关性匹配召回",
  );
  results.push(
    "D1 OK ask existing 不再绕过去重、similar/similarTopics 幂等回放保留、register_need 跨 subject 召回与跨类型相似提示生效",
  );

  const p3 = await loginWeb("ops");
  try {
    await p3.getByLabel("当前任务", { exact: true }).selectOption("ops-A-R7");
    await p3.waitForTimeout(600);
    await p3.locator('button:has-text("发起议题"):visible').first().click();
    const dlg = p3.getByRole("dialog");
    await dlg
      .locator("h2")
      .filter({ hasText: "发起议题" })
      .waitFor({ timeout: 10000 });
    const titleInput = dlg.getByLabel(/议题标题/);
    await titleInput.fill("星环导出报表缺行怎么排查");
    const precheck = p3.getByTestId("dedup-precheck");
    await precheck.waitFor({ timeout: 10000 });
    await precheck
      .getByText("星环导出报表缺行怎么排查")
      .first()
      .waitFor({ timeout: 5000 });
    assert.ok(
      (await precheck.locator('a[target="_blank"]').count()) >= 1,
      "相似预检链接应在新标签页打开以保留草稿",
    );

    await titleInput.fill("周末羽毛球俱乐部活动报名闲聊");
    await precheck.waitFor({ state: "detached", timeout: 10000 });
  } finally {
    await p3.close();
  }
  results.push(
    "D2 OK 网页发起议题弹窗实时显示相似未结议题卡片（新标签打开保留草稿），输入无关内容后消失",
  );

  // D3：相似求助按单号直达求助广场定位高亮（含第 2 页目标），相似议题仍直达原讨论；
  // 已结案/已撤回/不可见时按当前可见范围提示且不跳转到无关条目。
  const D3 = "青柠回归测试清单核对";
  const d3Base = {
    task: "ops-A-R7",
    decision: "确认青柠回归测试清单是否可直接复用",
    conditions: ["给出可核对的复用结论"],
    kind: "single",
    visibility: "open",
    necessary: false,
  };
  const d3Topic = await s.api(
    "ops",
    "ask",
    {
      ...baseFields,
      title: D3 + "方式请教",
      body: "想确认青柠回归测试清单核对应该找哪些角色一起看。",
    },
    true,
  );
  assert.ok(
    d3Topic.id && d3Topic.state !== "draft" && d3Topic.state !== "merged",
  );
  let d3Clock = Date.now();
  s.flags.now = () => d3Clock;
  let d3NeedA: any, d3NeedB: any, d3NeedCancel: any, d3NeedSolved: any;
  try {
    d3NeedA = await s.api(
      "ops",
      "register_need",
      {
        ...d3Base,
        brief: D3 + "（甲）",
        missing: "缺少甲样本的独立核对",
        subject: subjectA,
      },
      true,
    );
    d3Clock += 3000;
    d3NeedB = await s.api(
      "ops",
      "register_need",
      {
        ...d3Base,
        brief: D3 + "（乙）",
        missing: "缺少乙样本的独立核对",
        subject: subjectB,
      },
      true,
    );
    d3Clock += 3000;
    d3NeedCancel = await s.api(
      "ops",
      "register_need",
      {
        ...d3Base,
        brief: "撤回样本的相似求助单",
        missing: "缺少撤回样本的独立核对",
        subject: subjectA,
      },
      true,
    );
    d3Clock += 3000;
    d3NeedSolved = await s.api(
      "ops",
      "register_need",
      {
        ...d3Base,
        brief: "结案样本的相似求助单",
        missing: "缺少结案样本的独立核对",
        subject: subjectB,
      },
      true,
    );
    // 后续占位需求更晚创建，把两条相似求助挤到求助广场第 2 页。
    for (let i = 1; i <= 22; i++) {
      d3Clock += 3000;
      await s.api(
        "ops",
        "register_need",
        {
          ...d3Base,
          brief: `占位需求条目第${i}号`,
          decision: `占位决策第${i}号`,
          missing: `占位缺口第${i}号`,
          subject: i % 2 ? subjectA : subjectB,
        },
        true,
      );
    }
  } finally {
    delete s.flags.now;
  }
  const d3Hidden = await s.api(
    "qa",
    "register_need",
    {
      task: "qa-A-R7",
      decision: "仅自己保留的核对样本",
      missing: "仅自己可见的缺口",
      conditions: ["给出独立核对结论"],
      kind: "single",
      visibility: "private",
      necessary: false,
      brief: "私有范围的样本求助单",
      subject: subjectA,
    },
    true,
  );
  const d3Page1 = await s.api(
    "ops",
    "help_plaza",
    {
      sourceType: "all",
      bucket: "open",
      paged: true,
      limit: 20,
      offset: 0,
    },
    true,
  );
  assert.ok(
    !d3Page1.items.some((x: any) => x.id === d3NeedA.id || x.id === d3NeedB.id),
    "两条相似求助都应位于求助广场第 2 页",
  );
  const d3FocusA = await s.api(
    "ops",
    "help_plaza",
    {
      sourceType: "all",
      need: d3NeedA.id,
      paged: true,
      limit: 20,
      offset: 0,
    },
    true,
  );
  assert.equal(
    d3FocusA.focus?.status,
    "open",
    "help_plaza 传 need 应返回未结求助定位信息",
  );
  assert.ok((d3FocusA.focus?.page || 0) >= 2, "定位信息应给出第 2 页页码");

  const d3Cancelled = await s.api(
    "ops",
    "manage_need",
    {
      task: "ops-A-R7",
      id: d3NeedCancel.id,
      action: "cancel",
      reason: "确认不再征集这条求助",
    },
    true,
  );
  assert.equal(d3Cancelled.state, "cancelled");
  await s.change((st) => {
    st.needs[d3NeedSolved.id].state = "solved";
  });
  const d3FocusCancelled = await s.api(
    "ops",
    "help_plaza",
    { need: d3NeedCancel.id },
    true,
  );
  assert.equal(
    d3FocusCancelled.focus?.status,
    "cancelled",
    "已撤回求助应报 cancelled 而不是跳到无关条目",
  );
  const d3FocusSolved = await s.api(
    "ops",
    "help_plaza",
    { need: d3NeedSolved.id },
    true,
  );
  assert.equal(
    d3FocusSolved.focus?.status,
    "solved",
    "已结案求助应报 solved 并给出去向",
  );
  const d3FocusHidden = await s.api(
    "ops",
    "help_plaza",
    { need: d3Hidden.id },
    true,
  );
  assert.equal(d3FocusHidden.focus?.status, "hidden", "不可见求助应报 hidden");
  results.push(
    "D3 OK help_plaza 传 need 返回当前可见范围内的定位（含第 2 页页码）与已结案/已撤回/不可见状态",
  );

  const p5 = await loginWeb("ops");
  try {
    await p5.getByLabel("当前任务", { exact: true }).selectOption("ops-A-R7");
    await p5.waitForTimeout(600);
    await p5.locator('button:has-text("发起议题"):visible').first().click();
    const dlg = p5.getByRole("dialog");
    await dlg
      .locator("h2")
      .filter({ hasText: "发起议题" })
      .waitFor({ timeout: 10000 });
    const titleInput = dlg.getByLabel(/议题标题/);
    await titleInput.fill(D3);
    const precheck = p5.getByTestId("dedup-precheck");
    await precheck.waitFor({ timeout: 12000 });
    const linkA = precheck.locator(`a[data-similar-id="${d3NeedA.id}"]`);
    const linkB = precheck.locator(`a[data-similar-id="${d3NeedB.id}"]`);
    const linkTopic = precheck.locator(`a[data-similar-id="${d3Topic.id}"]`);
    await linkA.waitFor({ timeout: 8000 });
    await linkB.waitFor({ timeout: 8000 });
    await linkTopic.waitFor({ timeout: 8000 });
    assert.equal(
      await linkA.getAttribute("target"),
      "_blank",
      "相似求助应在新标签页打开以保留草稿",
    );
    assert.equal(
      await linkA.getAttribute("href"),
      "/#plaza?need=" + encodeURIComponent(d3NeedA.id),
      "相似求助链接应带目标求助单号，而不是广场首页",
    );
    assert.equal(
      await linkTopic.getAttribute("href"),
      "/#topics?topic=" + encodeURIComponent(d3Topic.id),
      "相似议题仍应直达原讨论",
    );
    const openLink = async (link: any) => {
      const [tab] = await Promise.all([p5.waitForEvent("popup"), link.click()]);
      return tab;
    };

    const tabA = await openLink(linkA);
    await tabA
      .locator(`[data-need-id="${d3NeedA.id}"][data-highlighted="true"]`)
      .waitFor({ timeout: 15000 });
    assert.ok(
      tabA.url().includes("need=" + encodeURIComponent(d3NeedA.id)),
      "新标签页地址应保留目标求助单号: " + tabA.url(),
    );
    await tabA
      .locator('nav[aria-label="分页导航"]')
      .filter({ hasText: "第 2 /" })
      .waitFor({ timeout: 10000 });
    const noteA = tabA.getByTestId("plaza-focus-note");
    assert.equal(await noteA.getAttribute("data-focus-status"), "open");
    assert.match(
      await noteA.innerText(),
      /已定位到相似求助/,
      "应提示已定位到相似求助",
    );
    assert.equal(
      await tabA.locator('[data-highlighted="true"]').count(),
      1,
      "只应高亮目标求助条目",
    );
    await tabA.close();

    const tabB = await openLink(linkB);
    await tabB
      .locator(`[data-need-id="${d3NeedB.id}"][data-highlighted="true"]`)
      .waitFor({ timeout: 15000 });
    assert.ok(tabB.url().includes("need=" + encodeURIComponent(d3NeedB.id)));
    await tabB.close();

    const tabTopic = await openLink(linkTopic);
    await tabTopic
      .locator("h1")
      .filter({ hasText: D3 })
      .waitFor({ timeout: 15000 });
    assert.ok(
      tabTopic.url().includes("topic=" + encodeURIComponent(d3Topic.id)),
      "相似议题新标签页应带原议题编号: " + tabTopic.url(),
    );
    await tabTopic.close();

    assert.equal(
      await titleInput.inputValue(),
      D3,
      "新标签页核对后原表单内容应保留",
    );
    assert.equal(
      await p5.getByRole("dialog").count(),
      1,
      "打开新标签页后原表单弹窗不得被关闭",
    );

    const gotoNeed = async (needId: string) => {
      await p5.goto(s.origin + "/#plaza?need=" + encodeURIComponent(needId));
      await p5.reload();
      await p5.locator("main#main-content").waitFor({ timeout: 15000 });
    };

    await gotoNeed(d3NeedCancel.id);
    const cancelNote = p5.getByTestId("plaza-focus-note");
    await cancelNote.waitFor({ timeout: 15000 });
    assert.equal(
      await cancelNote.getAttribute("data-focus-status"),
      "cancelled",
    );
    assert.match(
      await cancelNote.innerText(),
      /已撤回或取消/,
      "撤回求助应给出可理解的提示",
    );
    assert.equal(
      await p5.locator('[data-highlighted="true"]').count(),
      0,
      "撤回求助不得跳转到无关条目",
    );

    await gotoNeed(d3NeedSolved.id);
    await p5
      .locator(`[data-need-id="${d3NeedSolved.id}"][data-highlighted="true"]`)
      .waitFor({ timeout: 15000 });
    const solvedNote = p5.getByTestId("plaza-focus-note");
    assert.equal(await solvedNote.getAttribute("data-focus-status"), "solved");
    assert.match(
      await solvedNote.innerText(),
      /已结案/,
      "已结案求助应按当前可见范围给出提示",
    );
    assert.ok(
      (
        await p5.locator('.tea-tabs button[aria-pressed="true"]').innerText()
      ).includes("最近解决待沉淀"),
      "已结案求助应切到当前可见的「最近解决待沉淀」分类",
    );

    await gotoNeed(d3Hidden.id);
    const hiddenNote = p5.getByTestId("plaza-focus-note");
    await hiddenNote.waitFor({ timeout: 15000 });
    assert.equal(await hiddenNote.getAttribute("data-focus-status"), "hidden");
    assert.match(
      await hiddenNote.innerText(),
      /不在当前账号的可见范围/,
      "不可见求助应说明可见范围",
    );
    assert.equal(
      await p5.locator('[data-highlighted="true"]').count(),
      0,
      "不可见求助不得跳转到无关条目",
    );
  } finally {
    await p5.close();
  }
  results.push(
    "D4 OK 查重结果点击各条相似求助在新标签页定位并高亮目标单号（含第 2 页），相似议题直达原讨论，已结案/撤回/不可见给出可见范围提示",
  );

  // D5：「看看谁也在问」与表单相似项预检复用同一 help_plaza 映射规则，
  // 并按 product/release/spaceKind/publicOnly 隔离可见范围。
  const readAsOps = (async (op: string, body: Obj = {}) =>
    (await s.api("ops", op, body, true)) as unknown) as WebRead;

  // D3/D4 查重场景同样一致：未结公开求助与议题进入，已结案/已撤回/不可见不进入。
  const d3Scoped = await loadOpenRelated(readAsOps, D3, { product: "A" });
  assert.ok(d3Scoped.some((x) => x.id === d3NeedA.id && x.kind === "need"));
  assert.ok(d3Scoped.some((x) => x.id === d3NeedB.id && x.kind === "need"));
  assert.ok(d3Scoped.some((x) => x.id === d3Topic.id && x.kind === "topic"));
  assert.ok(
    !d3Scoped.some(
      (x) =>
        x.id === d3NeedCancel.id ||
        x.id === d3NeedSolved.id ||
        x.id === d3Hidden.id,
    ),
  );

  // 重置到干净基线，避免前面的 D1–D4 写入耗尽 ops 的写入预算或混入结果。
  await s.reset();
  const d5Key = "青柚薄荷";
  const d5Base = {
    task: "ops-A-R7",
    decision: "核对青柚薄荷可见范围",
    conditions: ["给出可核对的可见范围结论"],
    kind: "single",
    necessary: false,
  };
  const d5OpenA = await s.api(
    "ops",
    "register_need",
    {
      ...d5Base,
      brief: d5Key + "公开求助甲",
      missing: "缺少公开求助甲样本",
      subject: subjectA,
      visibility: "open",
    },
    true,
  );
  const d5OpenT = await s.api(
    "ops",
    "ask",
    {
      ...baseFields,
      title: d5Key + "公开议题乙",
      body: "用于核对青柚薄荷公开议题与求助混排时的返回上限与类型。",
    },
    true,
  );
  const d5OpenA2 = await s.api(
    "ops",
    "register_need",
    {
      ...d5Base,
      brief: d5Key + "公开求助丙",
      missing: "缺少公开求助丙样本",
      subject: subjectB,
      visibility: "open",
    },
    true,
  );
  const d5Directed = await s.api(
    "ops",
    "register_need",
    {
      ...d5Base,
      brief: d5Key + "定向求助丁",
      missing: "缺少定向求助样本",
      subject: subjectA,
      visibility: "direct",
      targetNames: ["明镜"],
    },
    true,
  );
  const d5Private = await s.api(
    "ops",
    "register_need",
    {
      ...d5Base,
      brief: d5Key + "私有求助戊",
      missing: "缺少私有求助样本",
      subject: subjectA,
      visibility: "private",
    },
    true,
  );
  const d5OtherSpace = await s.api(
    "ops",
    "register_need",
    {
      ...d5Base,
      task: "ops-B-R7",
      brief: d5Key + "其他空间己",
      missing: "缺少其他空间样本",
      subject: subjectA,
      visibility: "open",
    },
    true,
  );
  const d5Solved = await s.api(
    "ops",
    "register_need",
    {
      ...d5Base,
      brief: d5Key + "已解决庚",
      missing: "缺少已解决样本",
      subject: subjectA,
      visibility: "open",
    },
    true,
  );
  const d5Cancelled = await s.api(
    "ops",
    "register_need",
    {
      ...d5Base,
      brief: d5Key + "已撤回辛",
      missing: "缺少已撤回样本",
      subject: subjectB,
      visibility: "open",
    },
    true,
  );
  const d5ResolvedTopic = await s.api(
    "ops",
    "ask",
    {
      ...baseFields,
      title: d5Key + "已解决议题壬",
      body: "用于核对已解决议题不进入看看谁也在问的结果。",
    },
    true,
  );
  await s.api(
    "ops",
    "manage_need",
    {
      task: "ops-A-R7",
      id: d5Cancelled.id,
      action: "cancel",
      reason: "核对已撤回求助不进入相关讨论",
    },
    true,
  );
  await s.change((st) => {
    st.needs[d5Solved.id].state = "solved";
    st.topics[d5ResolvedTopic.id].state = "resolved";
  });
  const d5CommonTask = await s.api(
    "ops",
    "create_task",
    {
      product: "GAME-DEV",
      release: "通用",
      title: "青柚薄荷公共工坊任务",
    },
    true,
  );
  const d5CommonGame = await s.api(
    "ops",
    "register_need",
    {
      ...d5Base,
      task: d5CommonTask.id,
      brief: d5Key + "公共工坊癸",
      missing: "缺少公共工坊样本",
      subject: "研发",
      subtopic: "引擎工具链",
      visibility: "open",
    },
    true,
  );
  const d5CommonEngTask = await s.api(
    "ops",
    "create_task",
    {
      product: "ENG-COMMON",
      release: "通用",
      title: "青柚薄荷工程实践任务",
    },
    true,
  );
  const d5CommonEng = await s.api(
    "ops",
    "register_need",
    {
      ...d5Base,
      task: d5CommonEngTask.id,
      brief: d5Key + "工程实践子",
      missing: "缺少工程实践样本",
      subject: "研发",
      subtopic: "构建与工具链",
      visibility: "open",
    },
    true,
  );
  for (const [tag, extra] of [
    ["子一", "限量样本一"],
    ["子二", "限量样本二"],
    ["子三", "限量样本三"],
    ["子四", "限量样本四"],
  ] as [string, string][]) {
    await s.api(
      "ops",
      "register_need",
      {
        ...d5Base,
        decision: "核对海盐柠檬可见范围",
        brief: "海盐柠檬限流" + tag,
        missing: "缺少" + extra,
        subject: subjectA,
        visibility: "open",
      },
      true,
    );
  }

  const d5Scoped = await loadOpenRelated(readAsOps, d5Key, {
    product: "A",
    release: "R7",
    publicOnly: true,
  });
  const d5Ids = d5Scoped.map((x) => x.id).sort();
  assert.deepEqual(
    d5Ids,
    [d5OpenA.id, d5OpenA2.id, d5OpenT.id].sort(),
    "任务来源只应返回当前产品版本内公开未结的求助与议题: " +
      JSON.stringify(d5Scoped),
  );
  assert.deepEqual(
    [...new Set(d5Scoped.map((x) => x.kind))].sort(),
    ["need", "topic"],
    "相似未结公开议题与求助混排时两类都能出现",
  );
  assert.ok(d5Scoped.length <= 3, "最多返回 3 条");
  for (const [name, item] of [
    ["定向求助", d5Directed],
    ["私有求助", d5Private],
    ["其他空间求助", d5OtherSpace],
    ["已解决求助", d5Solved],
    ["已撤回求助", d5Cancelled],
    ["已解决议题", d5ResolvedTopic],
    ["其他公共工坊求助", d5CommonGame],
    ["工程实践公共求助", d5CommonEng],
  ] as [string, any][]) {
    assert.ok(
      !d5Scoped.some((x) => x.id === item.id),
      `${name}不应进入「看看谁也在问」结果`,
    );
  }

  // 带 limit 时截断到 3 条，而服务端候选仍多于 3 条。
  const d5LimitKey = "海盐柠檬";
  const d5RawFull = (await s.api(
    "ops",
    "help_plaza",
    {
      query: d5LimitKey,
      product: "A",
      release: "R7",
      publicOnly: true,
    },
    true,
  )) as any;
  assert.ok(d5RawFull.items.length > 3, "限流关键词应有多于 3 条候选");
  const d5Limited = await loadOpenRelated(
    readAsOps,
    d5LimitKey,
    {
      product: "A",
      release: "R7",
      publicOnly: true,
    },
    3,
  );
  assert.equal(d5Limited.length, 3, "limit 应截断为最多 3 条");
  assert.deepEqual(d5Limited, mapOpenRelatedRows(d5RawFull.items).slice(0, 3));

  // 与既有 dedup-precheck 映射规则一致：原始响应仅过滤已结案/归档/取消并映射字段。
  const d5Raw = (await s.api(
    "ops",
    "help_plaza",
    {
      query: d5Key,
      product: "A",
    },
    true,
  )) as any;
  const d5Expected = d5Raw.items
    .filter(
      (g: any) =>
        g.bucket !== "recentlySolved" &&
        !["solved", "resolved", "archived", "cancelled"].includes(
          String(g.state || ""),
        ),
    )
    .map((g: any) => ({
      id: g.id,
      kind: g.sourceType === "need" ? "need" : "topic",
      title: g.brief,
      topicId: g.sourceType === "topic" ? g.topicId || g.id : undefined,
      state: g.state,
      bucket: g.bucket,
    }));
  assert.deepEqual(
    mapOpenRelatedRows(d5Raw.items),
    d5Expected,
    "复用规则应与既有预检过滤映射一致",
  );
  assert.deepEqual(
    await loadOpenRelated(readAsOps, d5Key, { product: "A" }),
    d5Expected,
  );
  assert.ok(
    d5Raw.items.some((g: any) => g.id === d5Solved.id) &&
      d5Raw.items.some((g: any) => g.id === d5ResolvedTopic.id),
    "已在服务端返回的已解决条目应被映射规则过滤",
  );
  assert.ok(
    !d5Expected.some((x: any) => x.id === d5Directed.id),
    "不传 publicOnly 时定向求助仍由服务端可见范围排除",
  );
  assert.ok(
    d5Expected.some((x: any) => x.id === d5Private.id),
    "本人私有求助在未限定公开时可见，但不会进入公开相关讨论",
  );
  assert.ok(
    !d5Expected.some(
      (x: any) => x.id === d5Solved.id || x.id === d5ResolvedTopic.id,
    ),
    "已解决求助与议题不进入预检",
  );

  // 公共经验库范围按 spaceKind/product 隔离。
  const d5CommonsAll = await loadOpenRelated(readAsOps, d5Key, {
    spaceKind: "commons",
    publicOnly: true,
  });
  assert.ok(d5CommonsAll.some((x) => x.id === d5CommonGame.id));
  assert.ok(d5CommonsAll.some((x) => x.id === d5CommonEng.id));
  assert.ok(
    !d5CommonsAll.some((x) => x.id === d5OpenA.id || x.id === d5OpenT.id),
  );
  const d5CommonsGame = await loadOpenRelated(readAsOps, d5Key, {
    spaceKind: "commons",
    product: "GAME-DEV",
    publicOnly: true,
  });
  assert.deepEqual(
    d5CommonsGame.map((x) => x.id),
    [d5CommonGame.id],
    "公共主题域筛选应只保留所选工坊",
  );
  results.push(
    "D5 OK similarOpen 复用 help_plaza 查重规则并按产品/版本/公共工坊/公开范围隔离，limit 截断最多 3 条且两类混排可见",
  );

  const p4 = await loginWeb("ops");
  try {
    await p4.evaluate(
      "(() => { let hiddenNow = true; Object.defineProperty(document, 'hidden', { configurable: true, get: () => hiddenNow }); window.__setHidden = (v) => { hiddenNow = v; document.dispatchEvent(new Event('visibilitychange')); }; })()",
    );
    let slow = true;
    await p4.route("**/api/home", async (route) => {
      try {
        if (slow) await new Promise((r) => setTimeout(r, 150));
        await route.continue();
      } catch {}
    });
    for (let i = 0; i < 4; i++) {
      await p4.evaluate("window.__setHidden(true)");
      await p4.waitForTimeout(60);
      await p4.evaluate(
        "window.__setHidden(false); window.dispatchEvent(new Event('focus'));",
      );
      await p4
        .locator('button[aria-label="经验库"], button:has-text("经验库")')
        .first()
        .click()
        .catch(() => {});
    }
    slow = false;
    await p4.waitForTimeout(2500);
    await p4.unroute("**/api/home").catch(() => {});
    assert.equal(
      await p4.locator(".recheck-bar").count(),
      0,
      "可见性切换与并发导航/会话同步后重核验条必须消失",
    );
    assert.equal(
      await p4.locator("main#main-content").getAttribute("inert"),
      null,
      "main 不得残留 inert 锁死交互",
    );
  } finally {
    await p4.close();
  }
  results.push(
    "S5 OK 标签页隐藏/可见切换叠加并发导航与 focus 同步后，重核验状态正确复位不卡死",
  );

  assert.ok(skillRevision >= 2026122405);
  console.log(`session-and-dedup checked ${results.length} passed`);
} finally {
  await s.stop();
}
