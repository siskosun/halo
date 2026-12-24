import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { hash, type Obj } from "../packages/domain/model.ts";
import { readSessionMinutes } from "../packages/adapters/identity.ts";
import { skillRevision } from "../packages/domain/release.ts";

const s = await sandbox();
const results: string[] = [];

async function loginWeb(uid: string) {
  const page = await s.browser.newPage({ viewport: { width: 1440, height: 960 } });
  await page.goto(s.origin + "/");
  await page.getByRole("button", { name: new RegExp(s.base.people[uid].name as string) }).first().click();
  await page.locator("main#main-content").waitFor({ timeout: 20000 });
  return page;
}

try {
  const prevEnv = process.env.WB_SESSION_MINUTES;
  try {
    delete process.env.WB_SESSION_MINUTES;
    assert.equal(readSessionMinutes(), 60);
    process.env.WB_SESSION_MINUTES = "10080";
    assert.equal(readSessionMinutes(), 10080);
    process.env.WB_SESSION_MINUTES = "10081";
    assert.throws(() => readSessionMinutes());

    process.env.WB_SESSION_MINUTES = "10080";
    const sevenDayKey = "sess-ttl-7d-" + Date.now();
    const sevenExp = Date.now() + 10 * 60000;
    await s.db.saveSession(sevenDayKey, { uid: "ops", client: "browser", web: true, exp: sevenExp, verified: true }, sevenExp);
    const sevenLoaded = await s.db.loadSession(sevenDayKey);
    assert.ok(sevenLoaded && sevenLoaded.exp! > Date.now() + 6 * 24 * 3600000, "7 天 TTL 下不足半期会话应顺延到约 7 天");

    process.env.WB_SESSION_MINUTES = "60";
    const nearKey = "sess-near-" + Date.now();
    const nearExp = Date.now() + 10 * 60000;
    await s.db.saveSession(nearKey, { uid: "ops", client: "browser", web: true, exp: nearExp, verified: true }, nearExp);
    const nearLoaded = await s.db.loadSession(nearKey);
    assert.ok(nearLoaded && nearLoaded.exp! > Date.now() + 55 * 60000, "不足一半有效期应触发滑动续期");

    const farKey = "sess-far-" + Date.now();
    const farExp = Date.now() + 50 * 60000;
    await s.db.saveSession(farKey, { uid: "ops", client: "browser", web: true, exp: farExp, verified: true }, farExp);
    const farLoaded = await s.db.loadSession(farKey);
    assert.equal(farLoaded?.exp, farExp, "剩余超过一半时不重复续期");

    await s.db.pool.query("delete from sessions where tenant=$1 and token_hash = any($2::text[])", [
      s.db.tenant,
      [nearKey, farKey, sevenDayKey].map((k) => hash(k)),
    ]);
  } finally {
    if (prevEnv === undefined) delete process.env.WB_SESSION_MINUTES;
    else process.env.WB_SESSION_MINUTES = prevEnv;
  }
  results.push("S1 OK 会话时长上限放宽到 10080 分钟（7 天）且 loadSession 按半期滑动续期、cookie 同步逻辑可用");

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
    await p1.waitForFunction(() => location.hash.includes("knowledge"), undefined, { timeout: 15000 });
    await p1.waitForTimeout(1200);
    const staleBannerCount = await p1.locator(".sticky-err").filter({ hasText: /请登录|登录状态需要更新/ }).count();
    assert.equal(staleBannerCount, 0, "CSRF 失配但 Cookie 有效时应自动刷新 CSRF 并重试成功，不弹 401 横幅");
  } finally {
    await p1.close();
  }
  results.push("S2 OK 其他标签页登录覆盖 Cookie 导致 CSRF 失配时，go() 自动刷新 session 并用新 CSRF 重试成功、无横幅");

  const p2 = await loginWeb("ops");
  try {
    await s.db.pool.query("delete from sessions where tenant=$1", [s.db.tenant]);
    await p2.locator('button[aria-label="求助广场"]').first().click();
    const banner = p2.locator(".sticky-err");
    await banner.waitFor({ timeout: 15000 });
    await banner.getByText("登录状态需要更新").waitFor({ timeout: 5000 });
    assert.equal(await banner.getByRole("button", { name: "刷新登录状态", exact: true }).count(), 1);
    assert.equal(await banner.getByRole("button", { name: "重新登录", exact: true }).count(), 1);
    assert.equal(await banner.getByRole("button", { name: "重试", exact: true }).count(), 0, "401 时不得显示盲目重试按钮");
  } finally {
    await p2.close();
  }
  results.push("S3 OK 真掉线 401 显示「刷新登录状态」「重新登录」专用横幅且不再提供盲目「重试」按钮");

  const opsPerson: any = s.base.people.ops;
  const baseFields = {
    task: "ops-A-R7",
    depts: [opsPerson.dept],
    functions: [opsPerson.expert[0]],
  };
  const topicA = await s.api("ops", "ask", {
    ...baseFields,
    title: "星环导出报表缺行怎么排查",
    body: "导出星环报表时发现缺行，原始记录如何核对？",
    request: "req-dd-topic-1",
  }, true);
  assert.notEqual(topicA.state, "draft");

  const beforeTopics = await s.read((st) => Object.keys(st.topics).length);
  const dupExisting = await s.api("ops", "ask", {
    ...baseFields,
    title: "星环导出报表缺行怎么排查",
    body: "导出星环报表时发现缺行，原始记录如何核对？",
    existing: "D-6401221c-1e97-4dc0-8b33-5936afbd1d3d",
    request: "req-dd-topic-2",
  }, true);
  assert.equal(dupExisting.state, "merged", "传 existing 不得绕过同题同正文合并");
  assert.equal(dupExisting.id, topicA.id);
  assert.equal(await s.read((st) => Object.keys(st.topics).length), beforeTopics, "重复议题不应新建 topic");

  const similarArgs = {
    ...baseFields,
    title: "星环导出报表缺行排查请教",
    body: "已经排除了筛选条件问题，想确认还有哪些核对思路。",
    request: "req-dd-topic-3",
  };
  const topicB = await s.api("ops", "ask", similarArgs, true);
  assert.notEqual(topicB.state, "draft");
  assert.ok(Array.isArray(topicB.similar) && topicB.similar.includes(topicA.id), "相近标题应返回 similar ID 数组");
  assert.ok(Array.isArray(topicB.similarTopics) && topicB.similarTopics.some((x: any) => x.id === topicA.id && x.title));
  const topicBReplay = await s.api("ops", "ask", similarArgs, true);
  assert.equal(topicBReplay.id, topicB.id, "同 request 同参数应幂等回放");
  assert.deepEqual(topicBReplay.similarTopics, topicB.similarTopics, "幂等回放不得丢失 similarTopics");
  assert.ok(Array.isArray(topicBReplay.similar) && topicBReplay.similar.includes(topicA.id), "幂等回放不得丢失 similar");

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

  const n1 = await s.api("ops", "register_need", {
    ...needBase,
    brief: "核对星环导出报表缺行样本完整性",
    subject: subjectA,
  }, true);
  assert.notEqual(n1.state, "draft");
  const n2 = await s.api("ops", "register_need", {
    ...needBase,
    brief: "核对星环导出报表缺行样本完整性复核",
    subject: subjectB,
  }, true);
  assert.notEqual(n2.id, n1.id, "不同 brief/subject 不应被签名硬合并");
  assert.ok(n2.similarNeeds?.some((x: any) => x.id === n1.id), "subject 不同但内容相近的求助应通过 similarNeeds 召回");

  const preview = await s.api("ops", "register_need", {
    ...needBase,
    brief: "星环导出报表缺行怎么核对",
    subject: subjectA,
    checkOnly: true,
  }, true);
  assert.equal(preview.state, "preview");

  assert.ok(preview.similarTopics?.some((x: any) => x.id === topicA.id), "checkOnly 预检应返回相似公开议题 similarTopics");

  const hp = await s.api("ops", "help_plaza", { query: "星环导出报表 缺行" }, true);
  assert.ok(hp.items.some((x: any) => x.topicId === topicA.id || x.id === topicA.id), "help_plaza 非连续子串 query 也应经相关性匹配召回");
  results.push("D1 OK ask existing 不再绕过去重、similar/similarTopics 幂等回放保留、register_need 跨 subject 召回与跨类型相似提示生效");

  const p3 = await loginWeb("ops");
  try {
    await p3.getByLabel("当前任务", { exact: true }).selectOption("ops-A-R7");
    await p3.waitForTimeout(600);
    await p3.locator('button:has-text("发起议题"):visible').first().click();
    const dlg = p3.getByRole("dialog");
    await dlg.locator("h2").filter({ hasText: "发起议题" }).waitFor({ timeout: 10000 });
    const titleInput = dlg.getByLabel(/议题标题/);
    await titleInput.fill("星环导出报表缺行怎么排查");
    const precheck = p3.getByTestId("dedup-precheck");
    await precheck.waitFor({ timeout: 10000 });
    await precheck.getByText("星环导出报表缺行怎么排查").first().waitFor({ timeout: 5000 });
    assert.ok((await precheck.locator('a[target="_blank"]').count()) >= 1, "相似预检链接应在新标签页打开以保留草稿");

    await titleInput.fill("周末羽毛球俱乐部活动报名闲聊");
    await precheck.waitFor({ state: "detached", timeout: 10000 });
  } finally {
    await p3.close();
  }
  results.push("D2 OK 网页发起议题弹窗实时显示相似未结议题卡片（新标签打开保留草稿），输入无关内容后消失");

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
      await p4.evaluate("window.__setHidden(false); window.dispatchEvent(new Event('focus'));");
      await p4.locator('button[aria-label="经验库"], button:has-text("经验库")').first().click().catch(() => {});
    }
    slow = false;
    await p4.waitForTimeout(2500);
    await p4.unroute("**/api/home").catch(() => {});
    assert.equal(await p4.locator(".recheck-bar").count(), 0, "可见性切换与并发导航/会话同步后重核验条必须消失");
    assert.equal(await p4.locator("main#main-content").getAttribute("inert"), null, "main 不得残留 inert 锁死交互");
  } finally {
    await p4.close();
  }
  results.push("S5 OK 标签页隐藏/可见切换叠加并发导航与 focus 同步后，重核验状态正确复位不卡死");

  assert.ok(skillRevision >= 2026122405);
  console.log(`session-and-dedup checked ${results.length} passed`);
} finally {
  await s.stop();
}
