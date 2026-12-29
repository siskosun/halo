import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { schemas } from "../packages/contracts/actions.ts";
import {
  COLLAB_PRESETS,
  matchCollabPreset,
  collabProfilePayload,
} from "../apps/web/collabPresets.ts";
import type { CollabPresetKey } from "../apps/web/collabPresets.ts";
import { knowledgeHash, loginReturnPath } from "../apps/web/client.ts";

const s = await sandbox();
const results: string[] = [];

async function loginWeb(uid: string, width = 1440, height = 960) {
  const page = await s.browser.newPage({ viewport: { width, height } });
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
  const validActions = [
    "register_need",
    "take_part",
    "share_finding",
    "follow_up",
    "ask",
    "reply",
  ];
  for (const key of Object.keys(COLLAB_PRESETS) as CollabPresetKey[]) {
    const payload = collabProfilePayload(key, {
      task: "ops-A-R7",
      subjects: Array.from({ length: 20 }, (_, i) => "职能" + i),
      enabled: validActions,
      agent: "bot-client",
    });
    assert.equal(
      payload.muted,
      false,
      "预设档不得设置 muted=true（避免拦截定向邀请接受）",
    );
    assert.equal(payload.subjects.length, 12);
    assert.equal(matchCollabPreset(payload), key, "档位映射可无损往返识别");
    const parsed = schemas.collab_profile.safeParse({
      ...payload,
      request: "req-preset-unit-" + key,
    });
    assert.ok(
      parsed.success,
      `预设档 ${key} 必须通过 collab_profile schema: ${parsed.success ? "" : JSON.stringify(parsed.error.issues)}`,
    );
  }
  const directOnly = collabProfilePayload("directOnly", {
    task: "ops-A-R7",
    subjects: ["运营"],
  });
  assert.equal(directOnly.discover, false);
  assert.equal(directOnly.muted, false);
  assert.equal(directOnly.daily, 6);
  results.push(
    "IA1 OK 三档协作预设映射均可通过服务端 schema 且 muted=false 不挡定向邀请，往返匹配一致",
  );

  const opsPerson: any = s.base.people.ops;
  const markerTitle = "普通闲聊讨论帖专属标记甲";
  await s.api(
    "ops",
    "ask",
    {
      task: "ops-A-R7",
      title: markerTitle,
      body: "这是一条用于验证普通讨论帖不混入求助广场的测试议题正文。",
      depts: [opsPerson.dept],
      functions: [opsPerson.expert[0]],
    },
    true,
  );

  const page = await loginWeb("ops");
  try {
    await page.getByTestId("community-starmap").waitFor({ timeout: 15000 });
    const nav = page.locator('nav[aria-label="主导航"]');
    const coreLabels = [
      "社区首页",
      "经验库",
      "社区议题",
      "求助广场",
      "协作广场",
      "我的待办",
      "认领 Agent 名片",
      "连接 AI 客户端",
    ];
    for (const label of coreLabels) {
      assert.equal(
        await nav.getByRole("button", { name: label, exact: true }).count(),
        1,
        `统一导航入口「${label}」应恰好出现一个`,
      );
    }
    const navLabels = await nav
      .locator("button.navHub")
      .evaluateAll((els) =>
        els.map((el) => el.getAttribute("aria-label") || ""),
      );
    assert.equal(
      new Set(navLabels).size,
      navLabels.length,
      "左侧导航按钮不得有重复入口",
    );
    for (const l of ["协作", "治理中心"]) assert.ok(!navLabels.includes(l));
    for (const label of ["复验任务", "引用与纠错"])
      assert.ok(navLabels.includes(label));
    assert.ok(
      !navLabels.includes("复核台") && !navLabels.includes("独立核验"),
      "不得再出现难区分的旧标签名",
    );
    assert.equal(await page.getByTestId("ui-mode-toggle").count(), 0);
    assert.equal(await page.locator("details.navMore").count(), 0);
    assert.equal(await page.locator(".navSectionTitle").count(), 4);
    assert.equal(
      await page.evaluate(() => localStorage.getItem("wb-ui-mode")),
      null,
      "旧 wb-ui-mode 本地存储键已清理",
    );
  } finally {
    await page.close();
  }
  results.push(
    "IA2 OK 只保留一种左侧平铺导航布局（4 个非按钮分组小标题 + 页面直达项），无精简/完整切换与折叠藏项，默认落点统一",
  );

  const p = await loginWeb("ops");
  try {
    const nav = p.locator('nav[aria-label="主导航"]');
    await nav.getByRole("button", { name: "求助广场", exact: true }).click();
    await p
      .getByRole("heading", { name: "求助广场与知识缺口" })
      .waitFor({ timeout: 15000 });
    assert.ok(
      !(await p.locator("main#main-content").innerText()).includes(markerTitle),
      "普通讨论议题不得混入求助广场求助单列表",
    );

    await p
      .getByRole("button", { name: "登记公开求助", exact: true })
      .first()
      .click();
    const dlgOpen = p.getByRole("dialog");
    await dlgOpen
      .locator("h2")
      .filter({ hasText: "登记公开求助" })
      .waitFor({ timeout: 8000 });
    assert.equal(
      await dlgOpen.locator('[name="visibility"]').count(),
      0,
      "公开求助表单不再让用户在 4 种 visibility 中猜测",
    );
    assert.equal(await dlgOpen.getByLabel(/求助对象/).count(), 0);
    await dlgOpen
      .getByLabel(/一句话求助题面/)
      .fill("需要同事帮忙核实一组报表口径样本");
    await dlgOpen.getByLabel(/要支撑的决定/).fill("决定是否采用新的核对口径");
    await dlgOpen.getByLabel(/具体缺什么/).fill("缺少一份独立的口径核对结论");
    await dlgOpen
      .getByLabel(/验收条件/)
      .fill("给出核对步骤和结论\n说明适用边界");
    await dlgOpen
      .getByRole("button", { name: "提交求助", exact: true })
      .click();
    await dlgOpen.waitFor({ state: "detached", timeout: 15000 });

    const savedNeed = await s.read((st) =>
      Object.values(st.needs).find(
        (n: any) =>
          n.owner === "ops" && String(n.brief || "").includes("报表口径样本"),
      ),
    );
    assert.ok(savedNeed, "公开求助表单提交后应真实落库 needs");
    assert.equal((savedNeed as any).visibility, "open");
    await p
      .locator('[data-testid="plaza-gap-card"]', { hasText: "报表口径样本" })
      .first()
      .waitFor({ timeout: 10000 });

    await p
      .getByRole("button", { name: "向指定同事求助", exact: true })
      .click();
    const dlgDirect = p.getByRole("dialog");
    await dlgDirect
      .locator("h2")
      .filter({ hasText: "发起定向求助" })
      .waitFor({ timeout: 8000 });
    assert.equal(await dlgDirect.getByLabel(/求助对象/).count(), 1);
    assert.equal(await dlgDirect.locator('[name="visibility"]').count(), 0);
    assert.equal(
      await dlgDirect.locator('[name="topic"]').count(),
      0,
      "direct 表单不得给可选关联议题字段以免误传 topic",
    );
    await dlgDirect.getByRole("button", { name: "取消", exact: true }).click();
    await dlgDirect.waitFor({ state: "detached", timeout: 8000 });

    await nav.getByRole("button", { name: "社区议题", exact: true }).click();
    await p.locator(".pageRelationBar").waitFor({ timeout: 15000 });
    await p
      .locator(".pageRelationBar")
      .getByText(/这里是公开讨论帖/)
      .waitFor({ timeout: 5000 });
    await p.getByRole("button", { name: "登记公开求助", exact: true }).click();
    const dlgFromTopics = p.getByRole("dialog");
    await dlgFromTopics
      .locator("h2")
      .filter({ hasText: "登记公开求助" })
      .waitFor({ timeout: 8000 });
    await dlgFromTopics
      .getByRole("button", { name: "取消", exact: true })
      .click();
    await dlgFromTopics.waitFor({ state: "detached", timeout: 8000 });

    await nav.getByRole("button", { name: "协作广场", exact: true }).click();
    await p
      .getByRole("button", { name: "协作偏好", exact: true })
      .waitFor({ timeout: 15000 });
    await p.screenshot({ path: ".artifacts/ia-unified-desktop.png" });

    await p.getByRole("button", { name: "协作偏好", exact: true }).click();
    const dlgPref = p.getByRole("dialog");
    await dlgPref
      .locator("h2")
      .filter({ hasText: "我的协作偏好" })
      .waitFor({ timeout: 8000 });
    assert.equal(
      await dlgPref.locator('input[type="radio"]').count(),
      3,
      "协作偏好只给 3 个清晰默认档位单选卡",
    );
    assert.equal(
      await dlgPref.locator('input[type="checkbox"]').count(),
      0,
      "不再铺开多选动作复选框",
    );
    assert.equal(await dlgPref.locator("textarea").count(), 0);
    assert.equal(
      await dlgPref.locator('input[type="text"]').count(),
      0,
      "不再铺客户端名/工具列表等自由文本字段",
    );
    assert.ok(
      (await dlgPref.locator('input[type="radio"]:checked').count()) <= 1,
    );
    await dlgPref.getByText("只接点名求助", { exact: true }).click();
    assert.equal(
      await dlgPref.locator('input[value="directOnly"]').isChecked(),
      true,
    );
    await p.screenshot({ path: ".artifacts/collab-preset-dialog.png" });
    await dlgPref
      .getByRole("button", { name: "保存协作偏好", exact: true })
      .click();
    await dlgPref.waitFor({ state: "detached", timeout: 15000 });

    const savedProfile = await s.read((st) =>
      Object.values(st.capabilities).find(
        (c: any) => c.owner === "ops" && c.discover === false && c.daily === 6,
      ),
    );
    assert.ok(
      savedProfile,
      "选择只接点名求助后应保存 discover=false 到 capabilities",
    );
    assert.equal((savedProfile as any).muted, false);

    const opsProfile = await s.api(
      "ops",
      "manage_agent",
      {
        action: "create",
        nickname: "导航预设验证名片",
        domains: ["运营"],
      },
      true,
    );
    const inv = await s.api(
      "qa",
      "register_need",
      {
        task: "qa-A-R7",
        brief: "验证只接点名求助档位下仍可收到定向邀请",
        decision: "确认定向邀请不受档位影响",
        missing: "缺少定向邀请送达确认",
        conditions: ["定向邀请出现在收件列表"],
        subject: opsPerson.expert[0],
        kind: "single",
        visibility: "direct",
        targetNames: ["导航预设验证名片"],
        necessary: false,
      },
      true,
    );
    assert.notEqual(inv.state, "draft");
    assert.ok(opsProfile);
    const opsBoard = await s.api(
      "ops",
      "work_board",
      { task: "ops-A-R7" },
      true,
    );
    assert.ok(
      (opsBoard.directPending || []).some((x: any) => x.id === inv.id),
      "directOnly 档位下 direct 定向邀请仍进入 directPending",
    );

    await p.setViewportSize({ width: 390, height: 844 });
    await p.getByRole("button", { name: "展开菜单" }).click();
    const drawerNav = p.locator('nav[aria-label="主导航"]');
    for (const label of [
      "社区首页",
      "经验库",
      "社区议题",
      "求助广场",
      "协作广场",
      "我的待办",
    ]) {
      assert.ok(
        await drawerNav
          .getByRole("button", { name: label, exact: true })
          .isVisible(),
      );
    }
    assert.equal(await p.getByTestId("ui-mode-toggle").count(), 0);
    await p.screenshot({ path: ".artifacts/ia-unified-mobile-drawer.png" });
    await p.getByRole("button", { name: /关闭菜单/ }).click();
  } finally {
    await p.close();
  }
  results.push(
    "IA3 OK 求助广场只展示求助单不含普通议题，公开/定向入口直达对应精简表单，议题页与协作页关系跳转清晰",
  );
  results.push(
    "IA4 OK 协作偏好弹窗只有 3 张原生 radio 预设卡无杂项字段，保存后持久化生效且定向邀请照常送达；移动端抽屉同一棵导航",
  );

  const cancelledTask = await s.api(
    "ops",
    "create_task",
    {
      product: "A",
      release: "R7",
      title: "模拟代建后已取消任务",
    },
    true,
  );
  const activeTask = await s.api(
    "ops",
    "create_task",
    {
      product: "A",
      release: "R7",
      title: "模拟正常进行中任务",
    },
    true,
  );
  await s.change((st: any) => {
    st.tasks[cancelledTask.id].workState = "cancelled";
    st.tasks[cancelledTask.id].at = Date.now() + 60000;
    st.tasks[activeTask.id].at = Date.now();
  });
  const ro = await s.api(
    "ops",
    "review_offers",
    { task: cancelledTask.id },
    true,
  );
  const ls = await s.api(
    "ops",
    "limited_search",
    { task: cancelledTask.id },
    true,
  );
  assert.deepEqual(ro, [], "已取消任务 review_offers 应返回空列表而非 404");
  assert.deepEqual(ls, [], "已取消任务 limited_search 应返回空列表而非 404");
  const missingTaskErr = await s
    .api("ops", "review_offers", { task: "T-missing-nonexistent" }, true)
    .then(
      () => null,
      (e: any) => e,
    );
  assert.ok(
    missingTaskErr && !String(missingTaskErr.message).includes("资料不可用"),
    "不存在任务错误文案不得再是笼统的资料不可用",
  );

  const pv = await loginWeb("ops");
  try {
    const sel = pv.getByLabel("当前任务", { exact: true });
    await sel.waitFor({ timeout: 15000 });
    await pv.waitForTimeout(1000);
    const defaultTaskVal = await sel.inputValue();
    assert.notEqual(
      defaultTaskVal,
      cancelledTask.id,
      "最新任务虽已取消，默认选中的当前任务必须是进行中的任务",
    );
    assert.equal(defaultTaskVal, activeTask.id);
    await pv
      .locator('nav[aria-label="主导航"]')
      .getByRole("button", { name: "复验任务", exact: true })
      .click();
    await pv.locator(".tea").waitFor({ timeout: 15000 });
    assert.equal(
      await pv.locator(".sticky-err").count(),
      0,
      "默认进行中任务打开独立核验不得弹资料不可用横幅",
    );

    await pv
      .getByLabel("当前任务", { exact: true })
      .selectOption(cancelledTask.id);
    await pv
      .getByTestId("verify-ended-task-notice")
      .waitFor({ timeout: 10000 });
    assert.equal(
      await pv.locator(".sticky-err").count(),
      0,
      "手动切到已取消任务时独立核验页也应正常展示并给出状态说明而非整页报错",
    );
    const optText = await pv
      .getByLabel("当前任务", { exact: true })
      .locator(`option[value="${cancelledTask.id}"]`)
      .innerText();
    assert.ok(optText.includes("已取消"), "已取消任务在下拉中应标注已取消");
  } finally {
    await pv.close();
  }
  results.push(
    "IA5 OK 已取消/已结束任务的只读核验列表返回空且文案明确；默认任务不选已取消项、下拉分组标注、独立核验页不再 404 报错",
  );

  // 经验列表路由：来源、已提交筛选进入白名单路由；未提交输入不写链接；超长回跳不截断条件。
  // 目标回跳长度落在 240~256 之间：旧逻辑会截断出半截查询，现在只回到页面级落点。
  const longHash = knowledgeHash({
    source: "commons",
    q: "检".repeat(24),
  });
  assert.ok(
    ("/" + longHash).length > 240 && ("/" + longHash).length <= 256,
    "构造的长条件经验列表链接应落在回跳截断区间",
  );
  assert.equal(
    loginReturnPath({ hash: longHash }),
    "/#knowledge",
    "超长列表条件登录回跳只回到页面级落点，不得截断成另一组筛选",
  );
  assert.equal(
    loginReturnPath({
      hash: "#knowledge?source=commons&task=ops-A-R8&q=" + "检".repeat(260),
    }),
    undefined,
    "超过站内回跳上限的经验列表链接整体丢弃，不退化成半截条件",
  );
  const moderateHash = knowledgeHash({
    source: "commons",
    q: "构建",
    filters: { products: ["GAME-DEV"] },
  });
  assert.ok(("/" + moderateHash).length <= 240);
  assert.equal(
    loginReturnPath({ hash: moderateHash }),
    "/" + moderateHash,
    "未超长的列表链接登录回跳保留来源、关键词与筛选",
  );
  const localHash = knowledgeHash({
    source: "task",
    localTopic: true,
    task: "ops-A-R7",
    filters: { products: ["A"], evil: ["x"] },
  });
  assert.ok(localHash.includes("ktopic=local"), "非公开议题关联只写本地标记");
  assert.ok(
    !localHash.includes("evil") && !localHash.includes("Q-"),
    "列表路由只序列化白名单字段",
  );

  const routePage = await loginWeb("ops");
  try {
    const hashState = () => {
      const hash = new URL(routePage.url()).hash;
      return { hash, params: new URLSearchParams(hash.split("?")[1] || "") };
    };
    const progress = routePage.locator(".progress");
    const input = routePage.getByRole("textbox", { name: "搜索", exact: true });
    const allowedKeys = new Set([
      "source",
      "ktopic",
      "task",
      "q",
      "products",
      "releases",
      "depts",
      "functions",
      "kinds",
      "status",
      "subtopic",
      "includeCommons",
    ]);
    const assertWhitelisted = () => {
      for (const key of hashState().params.keys())
        assert.ok(allowedKeys.has(key), "经验列表链接出现白名单外参数: " + key);
    };
    const nav = routePage.locator('nav[aria-label="主导航"]');
    await nav.getByRole("button", { name: "经验库", exact: true }).click();
    await routePage
      .getByTestId("knowledge-task-source")
      .waitFor({ timeout: 15000 });
    await progress.waitFor({ state: "hidden" });
    assert.equal(
      hashState().hash,
      "#knowledge",
      "无参数经验库入口保留默认 #knowledge",
    );

    await routePage.getByTestId("knowledge-commons-source").click();
    await routePage
      .locator('[data-testid="knowledge-commons-source"][aria-pressed="true"]')
      .waitFor({ timeout: 10000 });
    await progress.waitFor({ state: "hidden" });
    assert.equal(
      hashState().params.get("source"),
      "commons",
      "公共库来源写入路由",
    );
    assert.equal(
      hashState().params.get("task"),
      null,
      "公共库路由不携带任务定位",
    );

    const seen: any[] = [];
    const collect = (r: any) => {
      if (r.url().endsWith("/api/search_commons")) seen.push(r.postDataJSON());
    };
    routePage.on("request", collect);
    await routePage
      .getByLabel("主题域", { exact: true })
      .selectOption("GAME-DEV");
    await routePage
      .getByLabel("子专题", { exact: true })
      .selectOption("渲染与Shader");
    await input.fill("公共检索甲");
    await input.press("Enter");
    await routePage.waitForFunction(
      () =>
        location.hash.includes("source=commons") &&
        location.hash.includes("products=GAME-DEV") &&
        location.hash.includes("q="),
      undefined,
      { timeout: 10000 },
    );
    await progress.waitFor({ state: "hidden" });
    const committed = hashState();
    assertWhitelisted();
    assert.equal(committed.params.get("products"), "GAME-DEV");
    assert.equal(committed.params.get("subtopic"), "渲染与Shader");
    assert.equal(committed.params.get("q"), "公共检索甲");
    const lastBody = seen[seen.length - 1];
    assert.equal(lastBody.product, "GAME-DEV");
    assert.equal(lastBody.subtopic, "渲染与Shader");
    assert.equal(lastBody.query, "公共检索甲");

    // 未提交输入不进入链接；刷新只恢复已提交条件
    await input.fill("未提交草稿词");
    assert.ok(
      !decodeURIComponent(new URL(routePage.url()).hash).includes(
        "未提交草稿词",
      ),
      "未提交的输入不得写入经验列表路由",
    );
    const reloadBodies: any[] = [];
    routePage.on("request", (r) => {
      if (r.url().endsWith("/api/search_commons"))
        reloadBodies.push(r.postDataJSON());
    });
    await routePage.reload();
    await routePage
      .getByTestId("knowledge-commons-source")
      .waitFor({ timeout: 15000 });
    await progress.waitFor({ state: "hidden" });
    await routePage.waitForFunction(
      () =>
        (
          document.querySelector(
            'select[aria-label="主题域"]',
          ) as HTMLSelectElement | null
        )?.value === "GAME-DEV",
      undefined,
      { timeout: 10000 },
    );
    assert.equal(hashState().params.get("source"), "commons");
    assert.equal(hashState().params.get("q"), "公共检索甲");
    assert.equal(
      await input.inputValue(),
      "公共检索甲",
      "刷新恢复已提交检索词而非未提交草稿",
    );
    assert.equal(
      await routePage.getByLabel("主题域", { exact: true }).inputValue(),
      "GAME-DEV",
    );
    assert.equal(
      await routePage.getByLabel("子专题", { exact: true }).inputValue(),
      "渲染与Shader",
    );
    assert.equal(
      await routePage
        .getByTestId("knowledge-commons-source")
        .getAttribute("aria-pressed"),
      "true",
    );
    const reloaded = reloadBodies[reloadBodies.length - 1];
    assert.ok(reloaded, "刷新后应按恢复的条件重新取数");
    assert.equal(reloaded.product, "GAME-DEV");
    assert.equal(reloaded.subtopic, "渲染与Shader");
    assert.equal(reloaded.query, "公共检索甲");

    // 前进/后退恢复来源与已提交筛选
    await routePage.getByLabel("主题域", { exact: true }).selectOption("");
    await routePage.waitForFunction(
      () => !location.hash.includes("products="),
      undefined,
      { timeout: 10000 },
    );
    await progress.waitFor({ state: "hidden" });
    assert.equal(hashState().params.get("source"), "commons");
    assert.equal(hashState().params.get("q"), "公共检索甲");
    await routePage.goBack();
    await routePage.waitForFunction(
      () => location.hash.includes("products=GAME-DEV"),
      undefined,
      { timeout: 10000 },
    );
    await routePage
      .getByTestId("knowledge-commons-source")
      .waitFor({ timeout: 15000 });
    await progress.waitFor({ state: "hidden" });
    assert.equal(
      await routePage.getByLabel("主题域", { exact: true }).inputValue(),
      "GAME-DEV",
    );
    assert.equal(
      await routePage.getByLabel("子专题", { exact: true }).inputValue(),
      "渲染与Shader",
    );
    assert.equal(await input.inputValue(), "公共检索甲");
    assert.equal(hashState().params.get("q"), "公共检索甲");
    await routePage.goForward();
    await routePage.waitForFunction(
      () => !location.hash.includes("products="),
      undefined,
      { timeout: 10000 },
    );
    await routePage
      .getByTestId("knowledge-commons-source")
      .waitFor({ timeout: 15000 });
    await progress.waitFor({ state: "hidden" });
    assert.equal(
      await routePage.getByLabel("主题域", { exact: true }).inputValue(),
      "",
    );
    assert.equal(hashState().params.get("q"), "公共检索甲");

    // 空参数链接仍回到默认「当前任务」来源
    await routePage.goto(s.origin + "/#knowledge");
    await routePage
      .getByTestId("knowledge-task-source")
      .waitFor({ timeout: 15000 });
    await progress.waitFor({ state: "hidden" });
    assert.equal(hashState().hash, "#knowledge");
    assert.equal(
      await routePage
        .getByTestId("knowledge-task-source")
        .getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(await input.inputValue(), "");
  } finally {
    await routePage.close();
  }
  results.push(
    "IA6 OK 经验列表来源/已提交筛选进出白名单路由，未提交输入不写链接，刷新与前进后退恢复同一请求条件，空参数链接保持默认，超长条件登录回跳不截断",
  );

  console.log(`ia-pref-nav checked ${results.length} passed`);
} finally {
  await s.stop();
}
