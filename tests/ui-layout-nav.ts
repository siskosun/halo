import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { id, put } from "../packages/domain/model.ts";

const s = await sandbox();
const results: string[] = [];
const run = async (name: string, fn: () => Promise<void>) => {
  await fn();
  results.push(name);
  console.log("OK", name);
};

function parseRgb(css: string): [number, number, number] {
  const m = css.match(/rgba?\(([^)]+)\)/);
  if (!m) throw new Error("非 RGB 颜色值: " + css);
  const parts = m[1].split(",").map((x) => parseFloat(x.trim()));
  return [parts[0], parts[1], parts[2]];
}
function relLum([r, g, b]: number[]) {
  const f = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}
function contrastRatio(a: number[], b: number[]) {
  const l1 = relLum(a),
    l2 = relLum(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

try {
  await run("UIN-01 新导航直白命名、无灰字副标题、我的 Agent 与接入独立引导卡版式可点击跳转", async () => {
    const page = await s.login("lead");
    try {
      await page.getByTestId("community-starmap").waitFor({ timeout: 15000 });
      assert.ok((await page.title()).includes("星图"), "默认首页标题保留星图标识");
      const nav = page.locator('nav[aria-label="主导航"]');
      const expected = [
        "社区首页",
        "经验库",
        "社区议题",
        "求助广场",
        "协作广场",
        "我的待办",
        "认领 Agent 名片",
        "连接 AI 客户端",
        "经验审核",
        "复验任务",
        "引用与纠错",
      ];
      for (const label of expected)
        assert.equal(
          await nav.getByRole("button", { name: label, exact: true }).count(),
          1,
          "导航缺少或重复入口: " + label,
        );
      for (const legacy of ["复核台", "独立核验", "星图"])
        assert.equal(
          await nav.getByRole("button", { name: legacy, exact: true }).count(),
          0,
          "不应再出现旧导航名: " + legacy,
        );
      assert.equal(await nav.locator(".navItemHint").count(), 0, "移除标签下方灰色小字容器");
      assert.equal(await nav.locator("button.navItemBtn small").count(), 0, "普通标签下无 small 副标题");

      const card = page.getByTestId("agent-onboard-card");
      await card.waitFor({ timeout: 8000 });
      const cardBg = await card.evaluate(
        (el) => getComputedStyle(el).backgroundColor,
      );
      const plainBtnBg = await nav
        .getByRole("button", { name: "经验库", exact: true })
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      assert.notEqual(cardBg, plainBtnBg, "引导卡容器版式与普通标签底色不同");
      assert.notEqual(cardBg, "rgba(0, 0, 0, 0)");
      assert.equal(await card.locator(".onboardStepNum").nth(0).innerText(), "1");
      assert.equal(await card.locator(".onboardStepNum").nth(1).innerText(), "2");

      await page.getByTestId("nav-agent-profile").click();
      await page.getByRole("heading", { name: "我的 Agent 与社区名片" }).waitFor({ timeout: 10000 });
      assert.equal(
        await page.getByTestId("nav-agent-profile").getAttribute("aria-current"),
        "page",
      );
      await page.getByTestId("nav-agent-connect").click();
      await page.getByTestId("admin-fold").waitFor({ timeout: 10000 });
      assert.equal(
        await page.getByTestId("nav-agent-connect").getAttribute("aria-current"),
        "page",
      );

      // Two confusing pages get distinct headings consistent with nav.
      await nav.getByRole("button", { name: "经验审核", exact: true }).click();
      await page.getByRole("heading", { name: "经验审核", exact: true }).waitFor({ timeout: 10000 });
      await nav.getByRole("button", { name: "复验任务", exact: true }).click();
      await page.getByRole("heading", { name: "复验任务", exact: true }).waitFor({ timeout: 10000 });

      // Admin fold group collapses and re-expands.
      await page.getByTestId("nav-agent-connect").click();
      const fold = page.getByTestId("admin-fold");
      await fold.waitFor({ timeout: 10000 });
      assert.equal(await fold.evaluate((el: HTMLDetailsElement) => el.open), true);
      await fold.locator(":scope > summary").click();
      assert.equal(await fold.evaluate((el: HTMLDetailsElement) => el.open), false);
      assert.equal(await page.getByTestId("commons-spaces-admin").isVisible(), false);
      await fold.locator(":scope > summary").click();
      assert.equal(await fold.evaluate((el: HTMLDetailsElement) => el.open), true);
    } finally {
      await page.close();
    }
  });

  await run("UIN-02 首页与左侧「我的待办」红色数字角标使用真实 pending 总数并随清零消失", async () => {
    const opsBefore = await s.db.pool.query(
      "select count(*)::int as n from record where tenant=$1 and kind='notices' and body->>'owner'='ops' and body->>'state'='pending'",
      [s.db.tenant],
    );
    await s.change((st) => {
      for (let i = 0; i < 7; i++) {
        const nid = id("NT");
        put(st, "notices", {
          id: nid,
          owner: "ops",
          event: "uibadge-ev-" + i,
          kind: "following",
          object: "obj",
          state: "pending",
          cursor: 500000 + i,
          at: Date.now() + i,
          chain: "uibadge",
        });
      }
    });
    const expected = Number(opsBefore.rows[0].n) + 7;
    assert.ok(expected > 7 && expected < 99);
    const page = await s.login("ops");
    try {
      const homeBadge = page.getByTestId("home-todo-badge");
      await homeBadge.waitFor({ timeout: 10000 });
      assert.equal(parseInt((await homeBadge.innerText()).trim(), 10), expected);
      const homeColor = parseRgb(
        await homeBadge.evaluate((el) => getComputedStyle(el).backgroundColor),
      );
      assert.ok(homeColor[0] > 170 && homeColor[1] < 90 && homeColor[2] < 90, "首页我的待办角标为红色: " + homeColor);

      const navBadge = page.getByTestId("nav-inbox-badge");
      await navBadge.waitFor({ timeout: 8000 });
      assert.equal(Number((await navBadge.innerText()).trim()), expected);
      const navColor = parseRgb(
        await navBadge.evaluate((el) => getComputedStyle(el).backgroundColor),
      );
      assert.ok(navColor[0] > 170 && navColor[1] < 90 && navColor[2] < 90, "左侧我的待办角标为红色");
      const badgeContrast = contrastRatio([255, 255, 255], homeColor);
      assert.ok(badgeContrast >= 4.5, "红底白字对比度达标: " + badgeContrast.toFixed(2));

      await s.change((st) => {
        for (const n of Object.values(st.notices))
          if (n.owner === "ops" && n.state === "pending") n.state = "seen";
      });
      await page.getByRole("button", { name: "刷新", exact: true }).click();
      await page.getByTestId("home-todo-badge").waitFor({ state: "detached", timeout: 10000 });
      await page.getByTestId("nav-inbox-badge").waitFor({ state: "detached", timeout: 10000 });
      await s.shot(page, "ui-nav-onboard-clean");
    } finally {
      await page.close();
    }
  });

  await run("UIN-03 社区议题服务端分页显示准确总数并可翻页", async () => {
    await s.change((st) => {
      const baseT = structuredClone(st.topics[s.seedData.topic]);
      for (let i = 0; i < 26; i++) {
        const tid = id("T");
        put(st, "topics", {
          ...structuredClone(baseT),
          id: tid,
          title: "UI分页议题样本 " + i,
          visibility: "open",
          state: "open",
          owner: "ops",
          product: "A",
          release: "R7",
          at: Date.now() + i,
          mergedInto: undefined,
        });
      }
    });
    const meta = (await s.api(
      "ops",
      "list_topics",
      { paged: true, limit: 1, offset: 0 },
      true,
    )) as any;
    assert.ok(meta.total >= 26);
    const page = await s.login("ops");
    try {
      const nav = page.locator('nav[aria-label="主导航"]');
      await nav.getByRole("button", { name: "社区议题", exact: true }).click();
      const pag = page.locator('nav[aria-label="分页导航"]');
      await pag.filter({ hasText: `共 ${meta.total} 条` }).waitFor({ timeout: 10000 });
      assert.ok((await pag.innerText()).includes("第 1 /"));
      await pag.getByRole("button", { name: "下一页", exact: true }).click();
      await pag.filter({ hasText: "第 2 /" }).waitFor({ timeout: 10000 });
      assert.equal(await pag.getByRole("button", { name: "上一页", exact: true }).isDisabled(), false);
    } finally {
      await page.close();
    }
  });

  await run("UIN-04 求助广场「去协作广场认领」携带单号定位高亮；agent_directory 失败显式提示可重试", async () => {
    const need = await s.api(
      "ops",
      "register_need",
      {
        task: "ops-A-R7",
        brief: "UIN-04 定位认领专属公开求助单",
        decision: "验证从求助广场跳转协作广场定位",
        missing: "缺少跨页定位回执",
        conditions: ["卡片在协作广场被高亮定位"],
        subject: "运营",
        kind: "single",
        visibility: "open",
        necessary: false,
      },
      true,
    );
    assert.ok(need.id);
    const page = await s.login("ops");
    try {
      await page.getByLabel("当前任务", { exact: true }).selectOption("ops-A-R7");
      await page.locator('nav[aria-label="主导航"]').getByRole("button", { name: "求助广场", exact: true }).click();
      const card = page.locator('[data-testid="plaza-gap-card"]', { hasText: "UIN-04 定位认领专属公开求助单" }).first();
      await card.waitFor({ timeout: 10000 });
      await card.getByRole("button", { name: /去协作广场认领/ }).click();
      const focused = page.locator(`[data-need-id="${need.id}"][data-highlighted="true"]`);
      await focused.waitFor({ timeout: 12000 });
      assert.ok(page.url().includes("need=" + encodeURIComponent(need.id)), "URL 带单号定位参数: " + page.url());

    } finally {
      await page.close();
    }

    const p2 = await s.login("ops");
    try {
      let failOnce = true;
      await p2.route("**/api/agent_directory", async (route) => {
        if (failOnce) {
          failOnce = false;
          return route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ error: "unavailable", message: "模拟名片目录暂时不可用" }),
          });
        }
        return route.continue();
      });
      await p2.locator('nav[aria-label="主导航"]').getByRole("button", { name: "协作广场", exact: true }).click();
      const dirErr = p2.getByTestId("coop-dir-error");
      await dirErr.waitFor({ timeout: 10000 });
      await dirErr.getByRole("button", { name: "重试", exact: true }).click();
      await dirErr.waitFor({ state: "detached", timeout: 10000 });
    } finally {
      await p2.close();
    }
  });

  await run("UIN-05 核验偏好以服务端保存值为准且截止日期本地格式化正确", async () => {
    const untilMs = new Date();
    untilMs.setDate(untilMs.getDate() + 5);
    untilMs.setHours(14, 30, 0, 0);
    await s.api(
      "ops",
      "review_participation",
      {
        task: "ops-A-R7",
        enabled: true,
        domains: ["metric"],
        agent: "test-client",
        model: "GPT-6",
        tools: ["bash", "node"],
        daily: 9,
        concurrent: 3,
        until: untilMs.getTime(),
      },
      true,
    );
    const page = await s.login("ops");
    try {
      await page.getByLabel("当前任务", { exact: true }).selectOption("ops-A-R7");
      await page.locator('nav[aria-label="主导航"]').getByRole("button", { name: "复验任务", exact: true }).click();
      await page.getByRole("heading", { name: "复验任务", exact: true }).waitFor({ timeout: 10000 });
      await page.getByRole("button", { name: "管理参与范围", exact: true }).click();
      const dlg = page.getByRole("dialog");
      await dlg.getByLabel("每日领单上限").waitFor({ timeout: 8000 });
      assert.equal(await dlg.getByLabel("每日领单上限").inputValue(), "9");
      assert.equal(await dlg.getByLabel("同时领单上限").inputValue(), "3");
      assert.equal(await dlg.getByLabel("模型或人工环境").inputValue(), "GPT-6");
      const pad = (n: number) => String(n).padStart(2, "0");
      const expectedUntil = `${untilMs.getFullYear()}-${pad(untilMs.getMonth() + 1)}-${pad(untilMs.getDate())}T14:30`;
      assert.equal(await dlg.getByLabel("截止日期").inputValue(), expectedUntil);
      await dlg.getByRole("button", { name: "取消", exact: true }).click();
      await dlg.waitFor({ state: "detached", timeout: 8000 });
    } finally {
      await page.close();
    }
  });

  await run("UIN-06 关系图谱节点文字在深色主题下对比度达标（≥4.5:1）", async () => {
    const page = await s.login("ops");
    try {
      await page.getByTestId("community-starmap").waitFor({ timeout: 15000 });
      await page.locator('nav[aria-label="主导航"]').getByRole("button", { name: "经验库", exact: true }).click();
      await page.getByRole("button", { name: "范围与状态" }).first().waitFor({ timeout: 10000 });
      await page.getByRole("button", { name: "范围与状态" }).first().click();
      await page.getByTestId("knowledge-landing").waitFor({ timeout: 8000 });
      await page.getByText("更多操作", { exact: true }).click();
      await page.getByRole("button", { name: /影响链图谱/ }).click();
      await page.getByTestId("impact-graph-view").waitFor({ timeout: 10000 });
      await page.evaluate(
        "document.documentElement.dataset.theme = 'dark'; localStorage.setItem('wb-theme', 'dark')",
      );
      await page.waitForTimeout(200);
      const colors = await page.evaluate(() => {
        const eyebrow = document.querySelector(".igraphNodeEyebrow");
        const title = document.querySelector(".igraphNodeTitle");
        const box = document.querySelector(".igraphNodeBox");
        if (!eyebrow || !title || !box) return null;
        return {
          e: getComputedStyle(eyebrow).fill,
          t: getComputedStyle(title).fill,
          b: getComputedStyle(box).fill,
        };
      });
      assert.ok(colors, "图谱节点已渲染");
      const cEye = contrastRatio(parseRgb(colors.e), parseRgb(colors.b));
      const cTitle = contrastRatio(parseRgb(colors.t), parseRgb(colors.b));
      assert.ok(cEye >= 4.5, "深色下 eyebrow 文字对比度不足: " + cEye.toFixed(2) + " " + JSON.stringify(colors));
      assert.ok(cTitle >= 4.5, "深色下标题对比度不足: " + cTitle.toFixed(2));
    } finally {
      await page.close();
    }
  });

  console.log(`ui-layout-nav checked ${results.length} passed`);
} finally {
  await s.stop();
}
