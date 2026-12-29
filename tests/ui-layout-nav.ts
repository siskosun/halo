import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { recordAuditHookFailure } from "../packages/db/telemetry.ts";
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
  await run(
    "UIN-01 新导航直白命名、无灰字副标题、我的 Agent 与接入独立引导卡版式可点击跳转",
    async () => {
      const page = await s.login("lead");
      try {
        await page.getByTestId("community-starmap").waitFor({ timeout: 15000 });
        assert.ok(
          (await page.title()).includes("星图"),
          "默认首页标题保留星图标识",
        );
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
            await nav
              .getByRole("button", { name: legacy, exact: true })
              .count(),
            0,
            "不应再出现旧导航名: " + legacy,
          );
        assert.equal(
          await nav.locator(".navItemHint").count(),
          0,
          "移除标签下方灰色小字容器",
        );
        assert.equal(
          await nav.locator("button.navItemBtn small").count(),
          0,
          "普通标签下无 small 副标题",
        );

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
        assert.equal(
          await card.locator(".onboardStepNum").nth(0).innerText(),
          "1",
        );
        assert.equal(
          await card.locator(".onboardStepNum").nth(1).innerText(),
          "2",
        );
        assert.equal(
          await card.locator("small, p").count(),
          0,
          "引导卡内不得再放首尾灰色小字",
        );

        await page.getByTestId("nav-agent-profile").click();
        await page
          .getByRole("heading", { name: "我的 Agent 与社区名片" })
          .waitFor({ timeout: 10000 });
        assert.equal(
          await page
            .getByTestId("nav-agent-profile")
            .getAttribute("aria-current"),
          "page",
        );
        await page.getByTestId("nav-agent-connect").click();
        await page.getByTestId("admin-fold").waitFor({ timeout: 10000 });
        assert.equal(
          await page
            .getByTestId("nav-agent-connect")
            .getAttribute("aria-current"),
          "page",
        );

        // Two confusing pages get distinct headings consistent with nav.
        await nav
          .getByRole("button", { name: "经验审核", exact: true })
          .click();
        await page
          .getByRole("heading", { name: "经验审核", exact: true })
          .waitFor({ timeout: 10000 });
        await nav
          .getByRole("button", { name: "复验任务", exact: true })
          .click();
        await page
          .getByRole("heading", { name: "复验任务", exact: true })
          .waitFor({ timeout: 10000 });

        // Admin fold group collapses and re-expands.
        await page.getByTestId("nav-agent-connect").click();
        const fold = page.getByTestId("admin-fold");
        await fold.waitFor({ timeout: 10000 });
        assert.equal(
          await fold.evaluate((el: HTMLDetailsElement) => el.open),
          true,
        );
        await fold.locator(":scope > summary").click();
        assert.equal(
          await fold.evaluate((el: HTMLDetailsElement) => el.open),
          false,
        );
        assert.equal(
          await page.getByTestId("commons-spaces-admin").isVisible(),
          false,
        );
        await fold.locator(":scope > summary").click();
        assert.equal(
          await fold.evaluate((el: HTMLDetailsElement) => el.open),
          true,
        );
      } finally {
        await page.close();
      }
    },
  );

  await run(
    "UIN-02 首页与左侧「我的待办」红色数字角标使用真实 pending 总数并随清零消失",
    async () => {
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
        assert.equal(
          parseInt((await homeBadge.innerText()).trim(), 10),
          expected,
        );
        const homeColor = parseRgb(
          await homeBadge.evaluate(
            (el) => getComputedStyle(el).backgroundColor,
          ),
        );
        assert.ok(
          homeColor[0] > 170 && homeColor[1] < 90 && homeColor[2] < 90,
          "首页我的待办角标为红色: " + homeColor,
        );

        const navBadge = page.getByTestId("nav-inbox-badge");
        await navBadge.waitFor({ timeout: 8000 });
        assert.equal(Number((await navBadge.innerText()).trim()), expected);
        const navColor = parseRgb(
          await navBadge.evaluate((el) => getComputedStyle(el).backgroundColor),
        );
        assert.ok(
          navColor[0] > 170 && navColor[1] < 90 && navColor[2] < 90,
          "左侧我的待办角标为红色",
        );
        const badgeContrast = contrastRatio([255, 255, 255], homeColor);
        assert.ok(
          badgeContrast >= 4.5,
          "红底白字对比度达标: " + badgeContrast.toFixed(2),
        );

        await s.change((st) => {
          for (const n of Object.values(st.notices))
            if (n.owner === "ops" && n.state === "pending") n.state = "seen";
        });
        await page.getByRole("button", { name: "刷新", exact: true }).click();
        await page
          .getByTestId("home-todo-badge")
          .waitFor({ state: "detached", timeout: 10000 });
        await page
          .getByTestId("nav-inbox-badge")
          .waitFor({ state: "detached", timeout: 10000 });
        await s.shot(page, "ui-nav-onboard-clean");
      } finally {
        await page.close();
      }
    },
  );

  await run("UIN-02b 最近 200 条均已读时，筛选并处理第 201 条", async () => {
    await s.change((st) => {
      const cur =
        Math.max(0, ...Object.values(st.notices).map((n) => n.cursor)) + 1;
      for (let i = 0; i <= 200; i++) {
        put(st, "notices", {
          id: id("NT"),
          owner: "ops",
          event: "old-" + i,
          kind: "following",
          object: "obj",
          state: i ? "seen" : "pending",
          cursor: cur + i,
          at: Date.now(),
          chain: "older",
        });
      }
    });
    const page = await s.login("ops");
    try {
      await page.getByRole("button", { name: "查看全部 1 条待办" }).click();
      await page.getByRole("button", { name: "下一页" }).click();
      await page.getByText(/第 2 \/ /).waitFor();
      const input = page.getByRole("searchbox", { name: "筛选待办与通知" });
      await input.fill("关注动态");
      await page.getByText(/第 1 \/ /).waitFor();
      await input.fill("待处理");
      await page.getByText("匹配 1 条").waitFor();
      await page.getByRole("button", { name: "已读", exact: true }).click();
      await page.getByText("匹配 0 条").waitFor();
      await page.getByText(/待处理 0 · 全部/).waitFor();
      await page.getByTestId("nav-inbox-badge").waitFor({ state: "detached" });
    } finally {
      await page.close();
    }
  });

  await run(
    "UIN-03 社区议题分页总数准确，切回标签页后按原游标继续阅读",
    async () => {
      await s.change((st) => {
        const baseT = structuredClone(st.topics[s.seedData.topic]);
        for (let i = 0; i < 60; i++) {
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
        { paged: true, limit: 60, offset: 0 },
        true,
      )) as any;
      assert.ok(meta.total >= 60);
      const ids = (items: { id: string }[]) => items.map((x) => x.id);
      const original = ids(meta.items);
      const page = await s.login("ops");
      try {
        const nav = page.locator('nav[aria-label="主导航"]');
        await nav
          .getByRole("button", { name: "社区议题", exact: true })
          .click();
        const pag = page.locator('nav[aria-label="分页导航"]');
        await pag
          .filter({ hasText: `共 ${meta.total} 条` })
          .waitFor({ timeout: 10000 });
        assert.ok((await pag.innerText()).includes("第 1 /"));
        const next = pag.getByRole("button", { name: "下一页", exact: true });
        const readPage = async (action: () => Promise<void>) => {
          const [response] = await Promise.all([
            page.waitForResponse("**/api/list_topics"),
            action(),
          ]);
          assert.equal(response.status(), 200);
          return {
            cursor: response.request().postDataJSON().cursor,
            ids: ids((await response.json()).items),
          };
        };
        const second = await readPage(() => next.click());
        await pag.filter({ hasText: "第 2 /" }).waitFor({ timeout: 10000 });
        assert.equal(
          await pag
            .getByRole("button", { name: "上一页", exact: true })
            .isDisabled(),
          false,
        );
        assert.ok(second.cursor);
        assert.deepEqual(second.ids, original.slice(20, 40));

        const visibility = (hidden: boolean) =>
          page.evaluate((value) => {
            Object.defineProperty(document, "hidden", {
              configurable: true,
              value,
            });
            document.dispatchEvent(new Event("visibilitychange"));
          }, hidden);
        await visibility(true);
        await s.change((st) => {
          const newest = st.topics[original[0]];
          put(st, "topics", {
            ...newest,
            id: id("T"),
            title: "隐藏期间前插的公开议题",
            at: newest.at + 1,
          });
        });
        const resumed = await readPage(() => visibility(false));
        assert.equal(
          resumed.cursor,
          second.cursor,
          "可见性重验须沿用第 2 页起点",
        );
        assert.deepEqual(resumed.ids, second.ids);
        await pag
          .filter({ hasText: `共 ${meta.total + 1} 条 · 第 2 /` })
          .waitFor();
        const third = await readPage(() => next.click());
        await pag.filter({ hasText: "第 3 /" }).waitFor();
        assert.deepEqual(third.ids, original.slice(40, 60));
      } finally {
        await page.close();
      }
    },
  );

  await run(
    "UIN-03b 社区议题按标题排序在服务端分页前生效，跨页拼接一致且切换排序重置分页",
    async () => {
      const ids = (items: { id: string }[]) => items.map((x) => x.id);
      const byTitle = (a: { title: string; id: string }, b: typeof a) =>
        a.title.localeCompare(b.title, "zh-CN") || a.id.localeCompare(b.id);
      const sampleTitles = ["A排序样本10"];
      for (let i = 11; i <= 34; i++) sampleTitles.push(`Z排序样本${i}`);
      sampleTitles.push(
        "同名排序样本甲",
        "同名排序样本甲",
        "Beta 排序样本",
        "alpha 排序样本",
        "Gamma 排序样本",
        "2026 排序样本",
        "中文 B 排序样本",
        "排序样本 omega",
        "C 排序样本",
        "D 排序样本",
        "E 排序样本",
      );
      for (let i = 0; i < 10; i++) sampleTitles.push(`标题排序样本${i}`);
      const added: { id: string; title: string }[] = [];
      await s.change((st) => {
        const baseT = structuredClone(st.topics[s.seedData.topic]);
        const baseAt = Date.now() - 30 * 24 * 3600 * 1000;
        let step = 0;
        for (const title of sampleTitles) {
          const tid = id("T");
          put(st, "topics", {
            ...structuredClone(baseT),
            id: tid,
            title,
            visibility: "open",
            state: "open",
            owner: "ops",
            product: "A",
            release: "R7",
            mergedInto: undefined,
            at: baseAt + step++ * 1000,
          });
          added.push({ id: tid, title });
        }
      });
      assert.ok(sampleTitles.length >= 41);
      type Row = {
        id: string;
        title: string;
        state?: string;
        visibility?: string;
      };
      const collect = async (params: Record<string, unknown>, limit = 100) => {
        const items: Row[] = [];
        let cursor: string | undefined;
        let total = -1;
        let pages = 0;
        for (;;) {
          const res = (await s.api(
            "ops",
            "list_topics",
            {
              ...params,
              paged: true,
              limit,
              ...(cursor ? { cursor } : {}),
            },
            true,
          )) as any;
          items.push(...res.items);
          total = res.total;
          pages++;
          assert.ok(pages < 100, "分页未终止");
          if (!res.nextCursor) break;
          cursor = res.nextCursor;
        }
        return { items, total, pages };
      };
      const publicOnly = (xs: Row[]) =>
        xs.filter((x) => x.visibility !== "direct");

      // 默认（不传 sort）与显式 sort=recent 兼容，结果保持旧行为。
      const recentLegacy = await collect({});
      const recentExplicit = await collect({ sort: "recent" });
      assert.ok(recentLegacy.total >= sampleTitles.length);
      assert.equal(recentLegacy.items.length, recentLegacy.total);
      assert.deepEqual(
        ids(recentLegacy.items),
        ids(recentExplicit.items),
        "不传 sort 与 sort=recent 结果逐项相同",
      );
      const recentArray = (await s.api(
        "ops",
        "list_topics",
        {},
        true,
      )) as Row[];
      const recentExplicitArray = (await s.api(
        "ops",
        "list_topics",
        { sort: "recent" },
        true,
      )) as Row[];
      assert.ok(Array.isArray(recentArray), "旧客户端不传 paged 仍返回数组");
      assert.deepEqual(
        ids(publicOnly(recentArray)),
        ids(recentLegacy.items),
        "未分页数组与分页拼接结果一致",
      );
      assert.deepEqual(
        ids(publicOnly(recentArray)),
        ids(publicOnly(recentExplicitArray)),
      );

      // 标题排序：逐页拼接 === 对全部可见结果执行同一稳定排序。
      const expectedTitle = [...recentLegacy.items].sort(byTitle);
      const expectedTitleIds = ids(expectedTitle);
      assert.notDeepEqual(
        ids(recentLegacy.items),
        expectedTitleIds,
        "标题排序应与默认排序明显不同",
      );
      const titleAll = await collect({ sort: "title" });
      assert.equal(titleAll.total, recentLegacy.total);
      assert.deepEqual(
        ids(titleAll.items),
        expectedTitleIds,
        "服务端标题排序应为全量稳定的标题顺序",
      );
      const titleArray = publicOnly(
        (await s.api("ops", "list_topics", { sort: "title" }, true)) as Row[],
      );
      assert.deepEqual(ids(titleArray), expectedTitleIds);
      assert.ok(
        added.every((x) => expectedTitleIds.includes(x.id)),
        "新增的排序样本应全部出现在可见标题排序结果中",
      );

      // 复现 Issue：按标题排序时最早的 A 样本必须排在 Z 样本之前；按时间排序相反。
      const aId = added[0].id;
      const zId = added.find((x) => x.title === "Z排序样本11")!.id;
      assert.ok(
        expectedTitleIds.indexOf(aId) < expectedTitleIds.indexOf(zId),
        "标题排序中 A排序样本10 应排在 Z排序样本11 之前",
      );
      assert.ok(
        ids(recentLegacy.items).indexOf(zId) <
          ids(recentLegacy.items).indexOf(aId),
        "默认时间排序中较新的 Z 样本应排在最早的 A 样本之前",
      );

      // 按 offset 与按 cursor 逐页拼接都等于全量标题顺序，无漏项、无重复。
      const viaOffset: string[] = [];
      for (let offset = 0; offset < titleAll.total; offset += 20) {
        const res = (await s.api(
          "ops",
          "list_topics",
          { sort: "title", paged: true, limit: 20, offset },
          true,
        )) as any;
        assert.ok(res.items.length <= 20);
        viaOffset.push(...ids(res.items));
      }
      assert.deepEqual(viaOffset, expectedTitleIds);
      const viaCursor = await collect({ sort: "title" }, 20);
      assert.deepEqual(ids(viaCursor.items), expectedTitleIds);
      assert.equal(viaCursor.items.length, titleAll.total);
      assert.equal(new Set(ids(viaCursor.items)).size, titleAll.total);
      assert.equal(viaCursor.pages, Math.ceil(titleAll.total / 20));

      // 同名并列按唯一编号升序，跨页边界两侧不重不漏。
      const dupIds = added
        .filter((x) => x.title === "同名排序样本甲")
        .map((x) => x.id);
      assert.equal(dupIds.length, 2);
      const dupSorted = [...dupIds].sort((a, b) => a.localeCompare(b));
      const dupPos = expectedTitleIds.indexOf(dupSorted[0]);
      assert.equal(
        expectedTitleIds[dupPos + 1],
        dupSorted[1],
        "同名并列应紧邻且按编号升序",
      );
      const dupScope = await collect(
        { query: "同名排序样本甲", status: "open", sort: "title" },
        20,
      );
      const dupScopeIds = ids(dupScope.items);
      const dupScopePos = dupScopeIds.indexOf(dupSorted[0]);
      assert.ok(
        dupScopePos >= 0 && dupScopeIds[dupScopePos + 1] === dupSorted[1],
      );
      const boundaryFirst = (await s.api(
        "ops",
        "list_topics",
        {
          query: "同名排序样本甲",
          status: "open",
          sort: "title",
          paged: true,
          limit: dupScopePos + 1,
        },
        true,
      )) as any;
      assert.equal(
        boundaryFirst.items[boundaryFirst.items.length - 1].id,
        dupSorted[0],
      );
      assert.ok(boundaryFirst.nextCursor);
      const boundarySecond = (await s.api(
        "ops",
        "list_topics",
        {
          query: "同名排序样本甲",
          status: "open",
          sort: "title",
          paged: true,
          limit: 1,
          cursor: boundaryFirst.nextCursor,
        },
        true,
      )) as any;
      assert.equal(
        boundarySecond.items[0].id,
        dupSorted[1],
        "跨页边界的同名并列不重不漏",
      );

      // 搜索筛选下逐页拼接等于对全部过滤结果执行同一排序。
      const queryExpected = publicOnly(
        (await s.api(
          "ops",
          "list_topics",
          { query: "排序样本", status: "open" },
          true,
        )) as Row[],
      ).sort(byTitle);
      const queryPages = await collect(
        { query: "排序样本", status: "open", sort: "title" },
        20,
      );
      assert.ok(
        added.every((x) => ids(queryExpected).includes(x.id)),
        "搜索筛选应包含全部排序样本",
      );
      assert.ok(queryPages.items.every((x) => x.state === "open"));
      assert.deepEqual(
        ids(queryPages.items),
        ids(queryExpected),
        "带搜索筛选的标题排序逐页拼接应等于全量同一排序",
      );

      // 跨排序游标与非法游标拒绝。
      const rejectCursor = async (params: Record<string, unknown>) => {
        await assert.rejects(
          () => s.api("ops", "list_topics", params, true),
          (e: any) => e.status === 400 && e.code === "invalid_cursor",
        );
      };
      const titleFirst = (await s.api(
        "ops",
        "list_topics",
        { sort: "title", paged: true, limit: 20 },
        true,
      )) as any;
      const recentFirst = (await s.api(
        "ops",
        "list_topics",
        { paged: true, limit: 20 },
        true,
      )) as any;
      assert.ok(titleFirst.nextCursor && recentFirst.nextCursor);
      await rejectCursor({
        sort: "recent",
        paged: true,
        limit: 20,
        cursor: titleFirst.nextCursor,
      });
      await rejectCursor({
        paged: true,
        limit: 20,
        cursor: titleFirst.nextCursor,
      });
      await rejectCursor({
        sort: "title",
        paged: true,
        limit: 20,
        cursor: recentFirst.nextCursor,
      });
      for (const cursor of ["!", "e30", titleFirst.nextCursor + "!"])
        await rejectCursor({
          sort: "title",
          paged: true,
          limit: 20,
          cursor,
        });

      // 浏览器：默认页、切换标题排序、翻页拼接、切回默认排序重置分页。
      const recentFirst20 = recentLegacy.items.slice(0, 20);
      const titleFirst20 = expectedTitle.slice(0, 20);
      const total = recentLegacy.total;
      const page = await s.login("ops");
      try {
        const nav = page.locator('nav[aria-label="主导航"]');
        const pag = page.locator('nav[aria-label="分页导航"]');
        const select = page.locator('select[aria-label="议题排序方式"]');
        const readTopicsResponse = async (action: () => Promise<unknown>) => {
          const [response] = await Promise.all([
            page.waitForResponse("**/api/list_topics"),
            action(),
          ]);
          assert.equal(response.status(), 200);
          return {
            request: response.request().postDataJSON(),
            body: await response.json(),
          };
        };
        const first = await readTopicsResponse(() =>
          nav.getByRole("button", { name: "社区议题", exact: true }).click(),
        );
        assert.equal(first.request.sort, "recent");
        assert.equal(first.request.limit, 20);
        assert.equal(first.request.cursor, undefined);
        assert.ok(!first.request.offset);
        assert.deepEqual(ids(first.body.items), ids(recentFirst20));
        await pag
          .filter({ hasText: `共 ${total} 条` })
          .waitFor({ timeout: 10000 });
        assert.ok((await pag.innerText()).includes("第 1 /"));

        const titleOne = await readTopicsResponse(() =>
          select.selectOption("title"),
        );
        assert.equal(titleOne.request.sort, "title");
        assert.equal(titleOne.request.limit, 20);
        assert.equal(titleOne.request.cursor, undefined);
        assert.ok(!titleOne.request.offset);
        assert.deepEqual(ids(titleOne.body.items), ids(titleFirst20));
        assert.notDeepEqual(
          ids(titleOne.body.items),
          ids(first.body.items),
          "按标题排序第一页应按标题顺序而不是默认时间顺序",
        );
        assert.deepEqual(
          await page.locator(".row.topic strong").allTextContents(),
          titleFirst20.map((x) => x.title),
          "页面展示顺序应与服务端标题排序一致",
        );
        await pag.filter({ hasText: "第 1 /" }).waitFor({ timeout: 10000 });

        const next = pag.getByRole("button", { name: "下一页", exact: true });
        const titleTwo = await readTopicsResponse(() => next.click());
        assert.equal(titleTwo.request.sort, "title");
        assert.equal(titleTwo.request.limit, 20);
        assert.ok(titleTwo.request.cursor);
        assert.deepEqual(
          ids(titleTwo.body.items),
          expectedTitleIds.slice(20, 40),
        );
        await pag.filter({ hasText: "第 2 /" }).waitFor({ timeout: 10000 });

        const backRecent = await readTopicsResponse(() =>
          select.selectOption("recent"),
        );
        assert.equal(backRecent.request.sort, "recent");
        assert.equal(backRecent.request.limit, 20);
        assert.equal(backRecent.request.cursor, undefined);
        assert.ok(!backRecent.request.offset);
        assert.deepEqual(ids(backRecent.body.items), ids(recentFirst20));
        await pag.filter({ hasText: "第 1 /" }).waitFor({ timeout: 10000 });

        const titleAgain = await readTopicsResponse(() =>
          select.selectOption("title"),
        );
        assert.equal(titleAgain.request.sort, "title");
        assert.equal(titleAgain.request.limit, 20);
        assert.equal(titleAgain.request.cursor, undefined);
        assert.ok(!titleAgain.request.offset);
        assert.deepEqual(ids(titleAgain.body.items), ids(titleFirst20));
        await pag.filter({ hasText: "第 1 /" }).waitFor({ timeout: 10000 });

        const browserIds = ids(titleAgain.body.items);
        let pageNo = 1;
        let cursor = titleAgain.body.nextCursor;
        while (cursor) {
          const response = await readTopicsResponse(() => next.click());
          pageNo++;
          assert.equal(response.request.sort, "title");
          assert.equal(response.request.limit, 20);
          assert.equal(response.request.cursor, cursor);
          assert.ok(response.body.items.length <= 20);
          browserIds.push(...ids(response.body.items));
          await pag
            .filter({ hasText: `第 ${pageNo} /` })
            .waitFor({ timeout: 10000 });
          cursor = response.body.nextCursor;
        }
        assert.ok(pageNo > 1);
        assert.equal(pageNo, Math.ceil(total / 20));
        assert.deepEqual(browserIds, expectedTitleIds);
        assert.equal(new Set(browserIds).size, total);
        assert.ok(
          browserIds.indexOf(aId) < browserIds.indexOf(zId),
          "浏览器完整标题排序中最早的 A排序样本10 应排在 Z排序样本11 之前",
        );
        assert.ok(
          (await pag.innerText()).includes(`共 ${total} 条`),
          "分页文案总条数应准确",
        );
      } finally {
        await page.close();
      }
    },
  );

  await run(
    "UIN-04 求助广场「去协作广场认领」携带单号定位高亮；agent_directory 失败显式提示可重试",
    async () => {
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
        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R7");
        await page
          .locator('nav[aria-label="主导航"]')
          .getByRole("button", { name: "求助广场", exact: true })
          .click();
        const card = page
          .locator('[data-testid="plaza-gap-card"]', {
            hasText: "UIN-04 定位认领专属公开求助单",
          })
          .first();
        await card.waitFor({ timeout: 10000 });
        await card.getByRole("button", { name: /去协作广场认领/ }).click();
        const focused = page.locator(
          `[data-need-id="${need.id}"][data-highlighted="true"]`,
        );
        await focused.waitFor({ timeout: 12000 });
        assert.ok(
          page.url().includes("need=" + encodeURIComponent(need.id)),
          "URL 带单号定位参数: " + page.url(),
        );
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
              body: JSON.stringify({
                error: "unavailable",
                message: "模拟名片目录暂时不可用",
              }),
            });
          }
          return route.continue();
        });
        await p2
          .locator('nav[aria-label="主导航"]')
          .getByRole("button", { name: "协作广场", exact: true })
          .click();
        const dirErr = p2.getByTestId("coop-dir-error");
        await dirErr.waitFor({ timeout: 10000 });
        await dirErr.getByRole("button", { name: "重试", exact: true }).click();
        await dirErr.waitFor({ state: "detached", timeout: 10000 });
      } finally {
        await p2.close();
      }
    },
  );

  await run(
    "UIN-05 核验偏好以服务端保存值为准且截止日期本地格式化正确",
    async () => {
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
        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R7");
        await page
          .locator('nav[aria-label="主导航"]')
          .getByRole("button", { name: "复验任务", exact: true })
          .click();
        await page
          .getByRole("heading", { name: "复验任务", exact: true })
          .waitFor({ timeout: 10000 });
        await page
          .getByRole("button", { name: "管理参与范围", exact: true })
          .click();
        const dlg = page.getByRole("dialog");
        await dlg.getByLabel("每日领单上限").waitFor({ timeout: 8000 });
        assert.equal(await dlg.getByLabel("每日领单上限").inputValue(), "9");
        assert.equal(await dlg.getByLabel("同时领单上限").inputValue(), "3");
        assert.equal(
          await dlg.getByLabel("模型或人工环境").inputValue(),
          "GPT-6",
        );
        const pad = (n: number) => String(n).padStart(2, "0");
        const expectedUntil = `${untilMs.getFullYear()}-${pad(untilMs.getMonth() + 1)}-${pad(untilMs.getDate())}T14:30`;
        assert.equal(
          await dlg.getByLabel("截止日期").inputValue(),
          expectedUntil,
        );
        await dlg.getByRole("button", { name: "取消", exact: true }).click();
        await dlg.waitFor({ state: "detached", timeout: 8000 });
      } finally {
        await page.close();
      }
    },
  );

  await run(
    "UIN-06 关系图谱节点文字在深色主题下对比度达标（≥4.5:1）",
    async () => {
      const page = await s.login("ops");
      try {
        await page.getByTestId("community-starmap").waitFor({ timeout: 15000 });
        await page
          .locator('nav[aria-label="主导航"]')
          .getByRole("button", { name: "经验库", exact: true })
          .click();
        await page
          .getByRole("button", { name: "范围与状态" })
          .first()
          .waitFor({ timeout: 10000 });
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
        assert.ok(
          cEye >= 4.5,
          "深色下 eyebrow 文字对比度不足: " +
            cEye.toFixed(2) +
            " " +
            JSON.stringify(colors),
        );
        assert.ok(cTitle >= 4.5, "深色下标题对比度不足: " + cTitle.toFixed(2));
      } finally {
        await page.close();
      }
    },
  );

  await run(
    "UIN-07 复验/求助/协作共享样式全局加载且布局不随访问顺序退化，引导卡各宽度不溢出无小字",
    async () => {
      // Enter verify directly without visiting coop first; check desktop, narrow rail, and mobile.
      for (const [label, vp] of [
        ["wide", { width: 1440, height: 960 }],
        ["narrowRail", { width: 1024, height: 840 }],
      ] as const) {
        const page = await s.login("lead");
        try {
          await page.setViewportSize(vp);
          await page
            .getByTestId("community-starmap")
            .waitFor({ timeout: 15000 });
          await page
            .locator('nav[aria-label="主导航"]')
            .getByRole("button", { name: "复验任务", exact: true })
            .click();
          await page
            .getByRole("heading", { name: "复验任务", exact: true })
            .waitFor({ timeout: 10000 });
          const m = await page.evaluate(() => {
            const intro = document.querySelector(".tea-intro") as HTMLElement;
            const ir = intro.getBoundingClientRect();
            const h2 = intro.querySelector("h2")!.getBoundingClientRect();
            const btn = (
              intro.querySelector(".teaIntroBtn") as HTMLElement
            ).getBoundingClientRect();
            const tabs = document.querySelector(".tea-tabs") as HTMLElement;
            const tcs = getComputedStyle(tabs);
            const fb = tabs.querySelector("button")!.getBoundingClientRect();
            const afterW = getComputedStyle(
              tabs.querySelector('[aria-pressed="true"]')!,
              "::after",
            ).borderBottomWidth;
            const card = document.querySelector(
              '[data-testid="agent-onboard-card"]',
            ) as HTMLElement;
            const cr = card.getBoundingClientRect();
            const btns = [...card.querySelectorAll("button")].map((b) => {
              const br = b.getBoundingClientRect();
              const be = b.querySelector("b") as HTMLElement;
              const l = be.getBoundingClientRect();
              return {
                ok:
                  l.right <= br.right - 4 &&
                  br.right <= cr.right + 0.5 &&
                  be.scrollWidth <= be.clientWidth + 1 &&
                  l.height < 22,
              };
            });
            return {
              introDisplay: getComputedStyle(intro).display,
              introH: ir.height,
              btnRightOfH2: btn.left > h2.right,
              btnInsideIntro: btn.right <= ir.right,
              tabsDisplay: tcs.display,
              tabsWrap: tcs.flexWrap,
              tabH: fb.height,
              afterW,
              btnsOk: btns.every((x) => x.ok),
              cardSmallCount: card.querySelectorAll("small, p").length,
            };
          });
          assert.equal(m.introDisplay, "flex", label);
          assert.ok(
            m.introH < 140,
            `${label} 复验头部卡片高度紧凑: ${m.introH}`,
          );
          assert.ok(
            m.btnRightOfH2 && m.btnInsideIntro,
            label + " 桌面参与范围按钮在右侧",
          );
          assert.equal(m.tabsDisplay, "flex");
          assert.equal(m.tabsWrap, "nowrap");
          assert.ok(m.tabH <= 46, label + " 标签按钮紧凑不叠块");
          assert.equal(m.afterW, "3px", "选中标签有下划线形状指示，不只靠颜色");
          assert.ok(m.btnsOk, label + " 引导卡按钮文字完全在按钮内且单行");
          assert.equal(m.cardSmallCount, 0);

          if (label === "wide") {
            await page
              .locator('nav[aria-label="主导航"]')
              .getByRole("button", { name: "求助广场", exact: true })
              .click();
            await page
              .getByRole("heading", { name: "求助广场与知识缺口" })
              .waitFor({ timeout: 10000 });
            const ph = await page
              .locator(".tea-tabs button")
              .first()
              .evaluate((el) => el.getBoundingClientRect().height);
            assert.ok(ph <= 46, "求助广场分类标签同样紧凑不叠块");
            await page
              .locator('nav[aria-label="主导航"]')
              .getByRole("button", { name: "协作广场", exact: true })
              .click();
            await page
              .getByRole("heading", { name: "协作广场", exact: true })
              .waitFor({ timeout: 10000 });
            const ch = await page
              .locator(".tea-tabs button")
              .first()
              .evaluate((el) => el.getBoundingClientRect().height);
            assert.ok(ch <= 46, "协作广场分类标签同样紧凑");
          }
        } finally {
          await page.close();
        }
      }

      // New user without profile gets step-1 highlight ring without extra inline badge text.
      const np = await s.login("new");
      try {
        await np.getByTestId("agent-onboard-card").waitFor({ timeout: 12000 });
        const nInfo = await np
          .getByTestId("agent-onboard-card")
          .evaluate((card) => {
            const cr = card.getBoundingClientRect();
            const b1 = card.querySelector("button")!;
            const be = b1.querySelector("b") as HTMLElement;
            const l = be.getBoundingClientRect();
            const br = b1.getBoundingClientRect();
            return {
              nextStep: b1.classList.contains("onboardNextStep"),
              hasEm: b1.querySelectorAll("em").length,
              fits:
                l.right <= br.right - 4 &&
                be.scrollWidth <= be.clientWidth + 1 &&
                br.right <= cr.right + 0.5,
            };
          });
        assert.equal(nInfo.nextStep, true);
        assert.equal(nInfo.hasEm, 0);
        assert.ok(nInfo.fits);
      } finally {
        await np.close();
      }

      // Mobile verify card never stretches vertically and has no grey eyebrow.
      const mp = await s.login("lead");
      try {
        await mp.setViewportSize({ width: 390, height: 844 });
        await mp.goto(s.origin + "/#verify");
        await mp
          .getByRole("heading", { name: "复验任务", exact: true })
          .waitFor({ timeout: 15000 });
        const mm = await mp.evaluate(() => {
          const intro = document.querySelector(".tea-intro") as HTMLElement;
          return {
            h: intro.getBoundingClientRect().height,
            smallCount: intro.querySelectorAll("small").length,
            overflow:
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          };
        });
        assert.ok(mm.h < 200, "移动端复验头部高度正常不拉伸: " + mm.h);
        assert.equal(mm.smallCount, 0);
        assert.ok(mm.overflow <= 1, "移动端复验页无横向溢出");
      } finally {
        await mp.close();
      }
    },
  );

  await run(
    "设置页仅管理员可查看敏感操作，支持查询、翻页与请求失败恢复",
    async () => {
      for (let i = 0; i < 11; i++)
        await s.api("lead", "freeze", { product: "A", enabled: i % 2 === 1 });
      await s.api("lead", "traffic_decide", {
        employee: "ops",
        level: "normal",
        reason: "人工核实通过 wb_session=hidden-https; wb_lan_4397=hidden-lan",
      });
      const spaceIds = ["wb_design", "wb_product"];
      for (const id of spaceIds)
        await s.api("lead", "configure_space", {
          id,
          name: "合成测试空间",
          description: "验证管理轨迹精确查询",
          subtopics: ["审计"],
        });
      recordAuditHookFailure(s.db.tenant);
      const page = await s.login("lead");
      try {
        await page.getByTestId("nav-agent-connect").click();
        const panel = page.getByRole("region", { name: "敏感操作轨迹" });
        await panel.getByText(/外发失败 1 次，最近一次/).waitFor();
        await panel.getByText("查看记录与筛选").click();
        await panel.getByRole("button", { name: "下一页" }).click();
        await panel.getByText("第 2 页").waitFor();
        await panel.getByRole("button", { name: "上一页" }).click();
        await panel.getByText("第 1 页").waitFor();
        await panel.getByLabel("操作者 ID").fill("lead");
        await panel.getByLabel("目标 ID").fill("ops");
        await panel.getByRole("button", { name: "查询" }).click();
        await panel.getByText("第 1 页").waitFor({ state: "hidden" });
        await panel.getByText(/人工核实通过/).waitFor();
        assert.equal(await panel.getByRole("article").count(), 1);
        assert.doesNotMatch(await panel.innerText(), /hidden-https|hidden-lan/);
        for (const width of [1400, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await panel.screenshot({
            path: `.artifacts/admin-audit-${width}.png`,
          });
          assert.ok(
            await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
          );
        }
        for (const id of spaceIds) {
          await panel.getByLabel("目标 ID").fill(id);
          await panel.getByRole("button", { name: "查询" }).click();
          await panel.getByText("目标 " + id, { exact: true }).waitFor();
          assert.equal(await panel.getByRole("article").count(), 1);
        }
        await panel.getByLabel("目标 ID").fill("no-such-target");
        await panel.getByRole("button", { name: "查询" }).click();
        await panel.getByText(/没有符合条件的敏感操作记录/).waitFor();
        await page.route(
          "**/admin/sensitive-audit*",
          (route) => route.abort(),
          { times: 1 },
        );
        await panel.getByRole("button", { name: "重置" }).click();
        await panel.getByRole("alert").waitFor();
        await panel.getByRole("button", { name: "刷新记录" }).click();
        await panel.getByText("第 1 页").waitFor();
      } finally {
        await page.close();
      }
      const member = await s.login("ops");
      try {
        await member.getByTestId("nav-agent-connect").click();
        await member.getByRole("heading", { name: "当前任务" }).waitFor();
        assert.equal(
          await member.getByRole("region", { name: "敏感操作轨迹" }).count(),
          0,
        );
      } finally {
        await member.close();
      }
    },
  );
  await run(
    "UIN-08 星图开放议题/待处理求助口径拆分：390px 与桌面文案、aria、计数键盘点击、筛选落地与空态、无横向溢出",
    async () => {
      await s.reset();
      const demoMap: any = await s.api(
        "ops",
        "community_map",
        { dimension: "product" },
        true,
      );
      const demoA = demoMap.galaxies.find((g: any) => g.id === "A");
      assert.equal(demoA.openTopicsCount, 4);
      assert.equal(demoA.pendingNeedsCount, 0);
      const topicsMeta: any = await s.api(
        "ops",
        "list_topics",
        { paged: true, limit: 100, status: "open", products: ["A"] },
        true,
      );
      assert.equal(topicsMeta.total, 4);
      for (const [width, height, tag] of [
        [1440, 900, "desktop"],
        [390, 844, "mobile"],
      ] as const) {
        const page = await s.login("ops", width);
        try {
          await page.setViewportSize({ width, height });
          const map = page.getByTestId("community-starmap");
          await map.waitFor({ timeout: 15000 });
          const goHome = async () => {
            await page.evaluate(() => {
              history.pushState(null, "", "#home");
              window.dispatchEvent(new PopStateEvent("popstate"));
            });
            await page
              .getByTestId("community-starmap")
              .waitFor({ timeout: 15000 });
          };
          const main = page.locator("main#main-content");
          const homeText = await main.innerText();
          assert.ok(
            homeText.includes("开放议题") && homeText.includes("待处理求助"),
            tag + " 首页应分别展示开放议题与待处理求助",
          );
          assert.doesNotMatch(homeText, /待解问题|待解缺口/);
          const topicsSection = page.getByTestId("home-open-topics");
          await topicsSection.waitFor();
          assert.ok(
            (await topicsSection.innerText()).includes(
              `（${demoMap.stats.openTopicsCount}）`,
            ),
            tag + " 首页开放议题与统计一致",
          );
          assert.ok(
            (await page.getByTestId("home-open-gaps").innerText()).includes(
              "暂无公开求助",
            ),
            tag + " 演示态无公开求助应写明暂无公开求助",
          );
          assert.match(
            await page
              .getByRole("button", { name: "查看开放议题" })
              .innerText(),
            new RegExp(String(demoMap.stats.openTopicsCount)),
          );
          assert.match(
            await page
              .getByRole("button", { name: "查看待处理求助" })
              .innerText(),
            /0/,
          );
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth + 1,
            ),
            tag + " 首页无横向溢出",
          );
          await s.shot(page, "uin08-home-" + tag);

          if (width > 760) {
            // 桌面星图检查器 KPI 计数是真实按钮，键盘 Enter 下钻
            await map.getByRole("button", { name: "展开完整星图" }).click();
            const inspector = map.getByTestId("starmap-inspector");
            await inspector.waitFor({ timeout: 10000 });
            const kpiTopics = inspector
              .getByRole("button", { name: /查看.*开放议题/ })
              .first();
            assert.match(
              (await kpiTopics.getAttribute("aria-label")) || "",
              /开放议题/,
            );
            await kpiTopics.focus();
            await page.keyboard.press("Enter");
            await page.waitForFunction(() =>
              location.hash.includes("status=open"),
            );
            const p = new URLSearchParams(
              new URL(page.url()).hash.split("?")[1] || "",
            );
            assert.equal(p.get("status"), "open");
            assert.ok(
              p.get("products") || p.get("depts") || p.get("functions"),
              "检查器下钻应带维度筛选",
            );
            await page
              .getByRole("heading", { name: /社区议题/ })
              .waitFor({ timeout: 10000 });
            assert.ok(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= innerWidth + 1,
              ),
              "桌面议题落地页无横向溢出",
            );
            await goHome();
          }

          const star = page.getByTestId("community-starmap");
          const listToggle = star.getByRole("button", { name: "列表视图" });
          if (await listToggle.count()) await listToggle.click();
          const listA = star
            .locator(".starListItem")
            .filter({ hasText: "产品A" })
            .first();
          await listA.waitFor({ timeout: 10000 });
          const aText = await listA.innerText();
          assert.match(aText, /开放议题\s*4/, tag + " 列表卡片显示开放议题 4");
          assert.doesNotMatch(aText, /待解问题|待解缺口/);
          const cardAria = await listA
            .locator(".starListCard")
            .getAttribute("aria-label");
          assert.match(cardAria || "", /开放议题 4 项/);
          assert.match(cardAria || "", /待处理求助 0 项/);
          assert.ok(
            await listA
              .getByRole("button", { name: /看产品A开放议题/ })
              .isVisible(),
          );
          assert.ok(
            await listA
              .getByRole("button", { name: /看产品A待处理求助/ })
              .isVisible(),
          );
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth + 1,
            ),
            tag + " 星图列表无横向溢出",
          );
          await s.shot(page, "uin08-list-" + tag);

          // 键盘 Enter 打开开放议题计数 -> 同范围开放议题列表
          const topicsBtn = listA.getByRole("button", {
            name: /看产品A开放议题/,
          });
          await topicsBtn.focus();
          await page.keyboard.press("Enter");
          await page.waitForFunction(
            () =>
              location.hash.includes("status=open") &&
              location.hash.includes("products=A"),
          );
          await page
            .getByRole("heading", { name: /社区议题/ })
            .waitFor({ timeout: 10000 });
          await page.waitForFunction(
            () =>
              document.querySelectorAll("main#main-content .row.topic")
                .length === 4,
          );
          assert.equal(
            await page.getByLabel("全部状态", { exact: true }).inputValue(),
            "open",
          );
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth + 1,
            ),
            tag + " 议题筛选落地页无横向溢出",
          );
          await s.shot(page, "uin08-topics-" + tag);
          await page.getByRole("button", { name: /清空筛选/ }).click();
          await page.waitForFunction(() => !location.hash.includes("status="));
          await page.waitForFunction(
            () =>
              document.querySelectorAll("main#main-content .row.topic").length >
              4,
          );

          // 键盘 Enter 打开待处理求助计数 -> 同范围求助广场 + 空态 + 可清除范围
          await goHome();
          const star2 = page.getByTestId("community-starmap");
          await star2.waitFor({ timeout: 15000 });
          if (await star2.getByRole("button", { name: "列表视图" }).count())
            await star2.getByRole("button", { name: "列表视图" }).click();
          const listA2 = star2
            .locator(".starListItem")
            .filter({ hasText: "产品A" })
            .first();
          await listA2.waitFor({ timeout: 10000 });
          const needsBtn = listA2.getByRole("button", {
            name: /看产品A待处理求助/,
          });
          await needsBtn.focus();
          await page.keyboard.press("Enter");
          await page.waitForFunction(
            () =>
              location.hash.startsWith("#plaza") &&
              location.hash.includes("products=A"),
          );
          await page
            .getByRole("heading", { name: "求助广场与知识缺口" })
            .waitFor({ timeout: 10000 });
          const scope = page.getByTestId("plaza-scope-bar");
          await scope.waitFor({ timeout: 10000 });
          assert.ok((await scope.innerText()).includes("产品A"));
          await page
            .getByText(/该分类下暂无公开求助单/)
            .waitFor({ timeout: 10000 });
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth + 1,
            ),
            tag + " 求助广场空态无横向溢出",
          );
          await s.shot(page, "uin08-plaza-empty-" + tag);
          await page.getByRole("button", { name: "清除范围筛选" }).click();
          await page.waitForFunction(() => location.hash === "#plaza");
          await scope.waitFor({ state: "detached", timeout: 10000 });
        } finally {
          await page.close();
        }
      }

      // 761–1024px（含 iPad 竖屏 768/820）今日工作四入口不得越出按钮边框或抢占相邻按钮命中区
      const geoPage = await s.login("ops", 1440);
      try {
        await geoPage
          .getByTestId("community-starmap")
          .waitFor({ timeout: 15000 });
        const measureQueue = () =>
          geoPage.evaluate(() => {
            const queue = document.querySelector(".homeQueue") as HTMLElement;
            const buttons = [...queue.querySelectorAll("button")].map((b) => {
              const br = b.getBoundingClientRect();
              const outside = [...b.querySelectorAll("*")]
                .filter((el) => {
                  const r = el.getBoundingClientRect();
                  return (
                    r.width > 0 &&
                    r.height > 0 &&
                    (r.right > br.right + 0.5 || r.left < br.left - 0.5)
                  );
                })
                .map((el) => {
                  const r = el.getBoundingClientRect();
                  return {
                    tag: el.tagName.toLowerCase(),
                    overRight: +(r.right - br.right).toFixed(1),
                    overLeft: +(br.left - r.left).toFixed(1),
                  };
                });
              return {
                left: br.left,
                right: br.right,
                top: br.top,
                midY: br.top + br.height / 2,
                scrollOverflow: b.scrollWidth - b.clientWidth,
                outside,
              };
            });
            const gapHits: string[] = [];
            for (const a of buttons) {
              const next = buttons
                .filter(
                  (b) =>
                    b !== a && Math.abs(a.top - b.top) <= 2 && b.left > a.right,
                )
                .sort((x, y) => x.left - y.left)[0];
              if (!next) continue;
              const x = (a.right + next.left) / 2;
              const hit = document.elementFromPoint(x, a.midY);
              if (!hit) continue;
              const owner = hit.closest(".homeQueue button");
              if (owner || hit.closest("svg"))
                gapHits.push(
                  `${x.toFixed(1)}:${owner ? "button" : hit.tagName}`,
                );
            }
            return {
              columns: getComputedStyle(queue)
                .gridTemplateColumns.split(" ")
                .filter(Boolean).length,
              buttons,
              gapHits,
              docOverflow:
                document.documentElement.scrollWidth -
                document.documentElement.clientWidth,
            };
          });
        const assertQueueFits = (
          geo: Awaited<ReturnType<typeof measureQueue>>,
          label: string,
        ) => {
          assert.equal(geo.docOverflow, 0, label + " 首页无横向溢出");
          for (const [i, b] of geo.buttons.entries()) {
            assert.equal(
              b.scrollOverflow,
              0,
              `${label} 第 ${i + 1} 个入口内容不得超出按钮: ${JSON.stringify(b.outside)}`,
            );
            assert.deepEqual(
              b.outside,
              [],
              `${label} 第 ${i + 1} 个入口子元素不得越出按钮边界`,
            );
          }
          assert.deepEqual(
            geo.gapHits,
            [],
            `${label} 按钮间隙不得命中按钮或箭头: ${geo.gapHits.join(";")}`,
          );
        };
        for (const width of [761, 768, 820, 900, 960, 1024, 1025, 1280]) {
          await geoPage.setViewportSize({ width, height: 900 });
          await geoPage.waitForTimeout(60);
          const geo = await measureQueue();
          assertQueueFits(geo, width + "px");
          assert.equal(
            geo.columns,
            width <= 1024 ? 2 : 4,
            `${width}px 今日工作列数`,
          );
        }
        // 最宽角标（99+）下，平板宽度与 4 列切换点仍不得越界
        await geoPage.evaluate(() => {
          const buttons = [...document.querySelectorAll(".homeQueue button")];
          for (const b of buttons.slice(0, 2)) {
            const strong = b.querySelector("strong");
            if (strong) strong.textContent = "99+";
          }
        });
        for (const width of [768, 820, 1024, 1025, 1280]) {
          await geoPage.setViewportSize({ width, height: 900 });
          await geoPage.waitForTimeout(60);
          const geo = await measureQueue();
          assertQueueFits(geo, `${width}px 99+ 角标`);
        }
        await geoPage.setViewportSize({ width: 820, height: 900 });
        await geoPage.waitForTimeout(60);
        await s.shot(geoPage, "uin08-home-820");
      } finally {
        await geoPage.close();
      }

      // 加入公开求助后首页预览非空且入口可达
      const need = (await s.api(
        "ops",
        "register_need",
        {
          task: "ops-A-R7",
          brief: "UIN08公开求助样本",
          decision: "验证求助入口可达",
          missing: "尚缺验证",
          conditions: ["求助卡片在广场可达"],
          subject: "数据分析",
          kind: "single",
          visibility: "open",
          necessary: true,
        },
        true,
      )) as any;
      assert.ok(need.id);
      const page2 = await s.login("ops", 390);
      try {
        await page2.getByTestId("home-open-topics").waitFor({ timeout: 15000 });
        const gaps = page2.getByTestId("home-open-gaps");
        await gaps.getByText("UIN08公开求助样本").waitFor({ timeout: 10000 });
        assert.ok(!(await gaps.innerText()).includes("暂无公开求助"));
        assert.match(
          await page2
            .getByRole("button", { name: "查看待处理求助" })
            .innerText(),
          /1/,
        );
        await page2.getByRole("button", { name: "查看待处理求助" }).click();
        await page2.waitForFunction(() => location.hash.startsWith("#plaza"));
        await page2
          .getByTestId("plaza-gap-card")
          .filter({ hasText: "UIN08公开求助样本" })
          .first()
          .waitFor({ timeout: 10000 });
        assert.ok(
          await page2.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
        );
        await s.shot(page2, "uin08-plaza-need-mobile");
      } finally {
        await page2.close();
      }
    },
  );
  const seriesOfClaim = (claimId: string) => {
    const m = /^(.+)@v(\d+)$/.exec(claimId);
    return m ? m[1] : claimId;
  };
  const cnIndex = (n: number): string => {
    const d = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
    if (n <= 10) return n === 10 ? "十" : d[n];
    if (n < 20) return "十" + d[n - 10];
    return "二" + (n === 20 ? "十" : "十" + d[n - 20]);
  };
  const makeUinApproved = async (
    tag: string,
    bodyText: string,
    neutralTitle: string,
  ) => {
    const ev = await s.api("dev", "evidence", {
      task: "dev-A-R7",
      source: "UIN-FAV-" + tag,
      revision: "1",
      run: "run-uin-fav-" + tag,
      locator: "收藏界面回归来源记录",
      body: "收藏界面回归原始依据 " + tag,
    });
    const p = await s.api("dev", "propose", {
      ...s.seedData.common,
      refs: [ev.id],
      body: bodyText,
      limits: "仅限收藏界面回归核对范围",
      verify: "逐项核对版本与收藏状态",
    });
    await s.api("lead", "review", {
      id: p.id,
      decision: "approve",
      reason: "核对原件、版本范围与复现记录。",
      neutralTitle,
      scenario: "收藏界面版本核对",
    });
    return { id: p.id as string, series: seriesOfClaim(p.id as string) };
  };
  const approveNextVersion = async (baseId: string, body: string) => {
    const p = await s.api("dev", "propose", {
      ...s.seedData.common,
      base: baseId,
      body,
    });
    await s.api("lead", "review", {
      id: p.id,
      decision: "approve",
      reason: "核对原件、版本范围与复现记录。",
      neutralTitle: "收藏演进主样本升级方法",
      scenario: "收藏界面版本升级核对",
    });
    return p.id as string;
  };

  await run(
    "UIN-09 桌面 1400/1280px 收藏全流程：卡片/详情同步、我的收藏双版本与返回、popstate、分页与无横向溢出",
    async () => {
      await s.reset();
      const main = await makeUinApproved(
        "01",
        "收藏夹主流程第一版正文样本",
        "收藏演进主样本方法",
      );
      const page = await s.login("ops", 1400);
      page.setDefaultTimeout(12000);
      try {
        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R7");
        const nav = page.locator('nav[aria-label="主导航"]');
        await nav.getByRole("button", { name: "经验库", exact: true }).click();
        await page.getByTestId("knowledge-favorites-source").waitFor();
        const searchBox = page.getByRole("textbox", {
          name: "搜索",
          exact: true,
        });
        await searchBox.fill("收藏夹主流程第一版正文样本");
        await searchBox.press("Enter");

        const toggleId = `favorite-toggle-${main.series}`;
        const toggle = page.getByTestId(toggleId);
        await toggle.waitFor({ state: "visible", timeout: 15000 });
        assert.equal(await toggle.getAttribute("aria-pressed"), "false");
        assert.equal((await toggle.innerText()).trim(), "收藏");
        await toggle.click();
        await page
          .locator(`[data-testid="${toggleId}"][aria-pressed="true"]`)
          .waitFor();
        assert.equal((await toggle.innerText()).trim(), "取消收藏");

        // 从任务卡进入详情：收藏态同步。
        const cardLi = toggle.locator("xpath=ancestor::li[1]");
        await cardLi
          .getByRole("button", { name: /查看详情|范围与状态/ })
          .click();
        await page.getByTestId("favorite-detail-bar").waitFor();
        assert.ok(new URL(page.url()).hash.startsWith("#k/"));
        const detailToggle = page.getByTestId("favorite-detail-toggle");
        assert.equal(await detailToggle.getAttribute("aria-pressed"), "true");
        await page
          .getByTestId("favorite-detail-bar")
          .getByText("收藏的是第 1 版", { exact: true })
          .waitFor();

        // checkout 详情形态：核验取用后收藏操作条仍存在且状态同步，可取消并重新收藏。
        await page.getByRole("button", { name: /按当前任务核验取用/ }).click();
        await page
          .getByRole("heading", { name: "本次可引用" })
          .waitFor({ timeout: 15000 });
        assert.ok(await detailToggle.isVisible());
        assert.equal(await detailToggle.getAttribute("aria-pressed"), "true");
        await detailToggle.click();
        await page
          .locator(
            '[data-testid="favorite-detail-toggle"][aria-pressed="false"]',
          )
          .waitFor();
        await detailToggle.click();
        await page
          .locator(
            '[data-testid="favorite-detail-toggle"][aria-pressed="true"]',
          )
          .waitFor();

        // 返回列表后进入「我的收藏」，提示文案与条目正确。
        await page.getByRole("button", { name: /返回经验库/ }).click();
        await page.getByTestId("knowledge-favorites-source").waitFor();
        await page.getByTestId("knowledge-favorites-source").click();
        await page
          .locator(
            '[data-testid="knowledge-favorites-source"][aria-pressed="true"]',
          )
          .waitFor();
        const panel = page.getByTestId("favorites-panel");
        await panel
          .getByText("收藏仅本人可见，不等于引用或采用", { exact: false })
          .waitFor();
        assert.ok(new URL(page.url()).hash.includes("source=favorites"));
        const item = panel.locator('[data-testid="favorite-item"]', {
          hasText: "收藏演进主样本方法",
        });
        await item.waitFor();
        assert.ok((await item.innerText()).includes("收藏第 1 版"));
        assert.equal(
          await item.getByTestId("favorite-badge-new_version").count(),
          0,
        );

        // 发布 v2 后重新进入收藏夹出现「有新版本」徽标。
        const v2Id = await approveNextVersion(
          main.id,
          "收藏夹主流程第二版升级正文样本",
        );
        assert.equal(seriesOfClaim(v2Id), main.series);
        await page.getByTestId("knowledge-commons-source").click();
        await page
          .locator(
            '[data-testid="knowledge-commons-source"][aria-pressed="true"]',
          )
          .waitFor();
        await page.getByTestId("knowledge-favorites-source").click();
        await item.getByTestId("favorite-badge-new_version").waitFor();
        assert.equal(
          (
            await item.getByTestId("favorite-badge-new_version").innerText()
          ).trim(),
          "有新版本",
        );
        await item
          .getByText("查看收藏版（第 1 版）", { exact: true })
          .waitFor();
        await item
          .getByText("查看现行版（第 2 版）", { exact: true })
          .waitFor();

        // 查看收藏版 -> #k/.../revisions/1 且详情为第 1 版。
        await item.getByTestId("favorite-open-saved").click();
        await page.getByTestId("favorite-detail-bar").waitFor();
        assert.equal(
          new URL(page.url()).hash,
          `#k/${encodeURIComponent(main.series)}/revisions/1`,
        );
        await page
          .locator('[data-testid="knowledge-landing"] .khero')
          .getByText("第 1 版", { exact: true })
          .waitFor();

        // 「返回经验库」恢复收藏夹列表而非任务列表。
        await page.getByRole("button", { name: /返回经验库/ }).click();
        await panel.waitFor();
        assert.ok(new URL(page.url()).hash.includes("source=favorites"));

        // 浏览器 goBack()/popstate 也恢复收藏夹。
        await item.getByTestId("favorite-open-saved").click();
        await page.getByTestId("favorite-detail-bar").waitFor();
        await page.goBack();
        await panel.waitFor();
        assert.ok(new URL(page.url()).hash.includes("source=favorites"));
        await page
          .locator(
            '[data-testid="knowledge-favorites-source"][aria-pressed="true"]',
          )
          .waitFor();

        // 查看现行版 -> 裸 #k/:series 且详情为现行第 2 版。
        await item.getByTestId("favorite-open-current").click();
        await page.getByTestId("favorite-detail-bar").waitFor();
        assert.equal(
          new URL(page.url()).hash,
          `#k/${encodeURIComponent(main.series)}`,
        );
        await page
          .locator('[data-testid="knowledge-landing"] .khero')
          .getByText("第 2 版", { exact: true })
          .waitFor();
        await page.getByRole("button", { name: /返回经验库/ }).click();
        await panel.waitFor();
        assert.ok(new URL(page.url()).hash.includes("source=favorites"));

        // 超过 20 条时分页 <Pagination> 翻页正常且跨页无重复。
        const extraSeries: string[] = [];
        await s.change((st) => {
          const tpl = structuredClone(st.claims[main.id]) as Record<
            string,
            any
          >;
          for (let i = 1; i <= 24; i++) {
            const sid = `UIN09-PAGE-${String(i).padStart(3, "0")}`;
            st.claims[sid + "@v1"] = {
              ...structuredClone(tpl),
              id: sid + "@v1",
              series: sid,
              version: 1,
              state: "active",
              supersededBy: undefined,
              neutralTitle: `分页收藏样本${cnIndex(i)}方法`,
              body: `分页收藏样本第${cnIndex(i)}号正文`,
              at: Date.now() + i,
            } as any;
            extraSeries.push(sid);
          }
        });
        for (const sid of extraSeries)
          await s.api("ops", "save_favorite", { series: sid, enabled: true });

        await page.getByTestId("knowledge-commons-source").click();
        await page
          .locator(
            '[data-testid="knowledge-commons-source"][aria-pressed="true"]',
          )
          .waitFor();
        await page.getByTestId("knowledge-favorites-source").click();
        await panel.locator('[data-testid="favorite-item"]').first().waitFor();
        const totalFav = (
          (await s.api("ops", "list_favorites", {})) as { total: number }
        ).total;
        assert.ok(totalFav > 20, "收藏总数应超过 20: " + totalFav);
        const pag = panel.locator('nav[aria-label="分页导航"]');
        await pag.filter({ hasText: `共 ${totalFav} 条` }).waitFor();
        assert.equal(await panel.getByTestId("favorite-item").count(), 20);
        const p1Texts = await panel
          .getByTestId("favorite-item")
          .allInnerTexts();
        const pageTwoRespPromise = page.waitForResponse(
          (r) =>
            r.url().includes("/api/list_favorites") &&
            r.request().postDataJSON()?.offset === 20,
          { timeout: 15000 },
        );
        await pag.getByRole("button", { name: "下一页", exact: true }).click();
        const pageTwoResp = await pageTwoRespPromise;
        assert.equal(pageTwoResp.status(), 200);
        const pageTwoBody = (await pageTwoResp.json()) as {
          items: { subject?: string }[];
        };
        assert.equal(pageTwoBody.items.length, totalFav - 20);
        await page.waitForFunction(
          (subjects: string[]) => {
            const els = [
              ...document.querySelectorAll(
                '[data-testid="favorites-panel"] [data-testid="favorite-item"]',
              ),
            ];
            if (els.length !== subjects.length) return false;
            const texts = els.map((el) => el.textContent || "");
            return subjects.every((s) => texts.some((t) => t.includes(s)));
          },
          pageTwoBody.items.map((x) => String(x.subject)),
          { timeout: 15000 },
        );
        const p2Texts = await panel
          .getByTestId("favorite-item")
          .allInnerTexts();
        assert.equal(p2Texts.length, totalFav - 20);
        for (const t of p2Texts)
          assert.ok(!p1Texts.includes(t), "跨页出现重复收藏条目");
        await pag.getByRole("button", { name: "上一页", exact: true }).click();
        await pag.filter({ hasText: "第 1 /" }).waitFor();

        for (const width of [1400, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          await page.waitForTimeout(80);
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth + 1,
            ),
            width + "px 收藏夹页面无横向溢出",
          );
          assert.ok(
            await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
            width + "px 收藏面板内部无横向溢出",
          );
          await s.shot(page, `uin09-favorites-${width}`);
        }
      } finally {
        await page.close();
      }
    },
  );

  await run(
    "UIN-09b 390px 徽标/双版本/失权移除可点无溢出、切账号不串显、浏览收藏无写请求抓包",
    async () => {
      const { reads } = await import("../packages/contracts/actions.ts");
      await s.reset();
      const main = await makeUinApproved(
        "B1",
        "移动端收藏演进第一版正文样本",
        "移动端收藏演进方法",
      );
      const keep = await makeUinApproved(
        "B2",
        "移动端普通收藏正文样本",
        "移动端普通收藏方法",
      );
      const locked = await makeUinApproved(
        "B3",
        "移动端失权秘密正文绝不可泄露",
        "移动端失权秘密标题绝不可见",
      );
      await s.api("ops", "save_favorite", {
        series: main.series,
        rev: 1,
        enabled: true,
      });
      await s.api("ops", "save_favorite", {
        series: keep.series,
        rev: 1,
        enabled: true,
      });
      await s.api("ops", "save_favorite", {
        series: locked.series,
        rev: 1,
        enabled: true,
      });
      await approveNextVersion(main.id, "移动端收藏演进第二版正文样本");
      await s.change((st) => {
        for (const c of Object.values(st.claims))
          if (c.series === locked.series)
            (c as Record<string, any>).group = "UIN09B受限不可见组";
      });
      const checkBefore = (await s.api("ops", "list_favorites", {})) as {
        items: any[];
      };
      assert.equal(checkBefore.items.length, 3);
      assert.equal(
        checkBefore.items.find((x) => x.series === locked.series).accessible,
        false,
      );

      // dev 自己的收藏与 ops 完全不同，用于切账号对照。
      const devOnly = await makeUinApproved(
        "D1",
        "开发账号专属收藏正文样本",
        "开发账号专属收藏方法",
      );
      await s.api("dev", "save_favorite", {
        series: devOnly.series,
        enabled: true,
      });

      const page = await s.login("ops", 390);
      page.setDefaultTimeout(12000);
      const nonReadOps: string[] = [];
      const saveOps: string[] = [];
      const forbiddenWrites: string[] = [];
      page.on("request", (req) => {
        const url = req.url();
        const prefix = s.origin + "/api/";
        if (!url.startsWith(prefix)) return;
        const op = url.slice(prefix.length).split("?")[0];
        if (op === "checkout_knowledge" || op === "cite")
          forbiddenWrites.push(op);
        if (op === "save_favorite") saveOps.push(op);
        else if (!reads.includes(op)) nonReadOps.push(op);
      });
      try {
        await page.goto(s.origin + "/#knowledge?source=favorites");
        await page.reload({ waitUntil: "domcontentloaded" });
        const panel = page.getByTestId("favorites-panel");
        await panel.getByTestId("favorite-item").first().waitFor();
        await panel.getByTestId("favorite-badge-new_version").first().waitFor();
        await panel
          .locator('[data-testid="favorite-item"]', {
            hasText: "移动端收藏演进方法",
          })
          .waitFor();
        assert.ok(
          await panel.getByText("收藏仅本人可见", { exact: false }).isVisible(),
        );

        const overflowOk = async () =>
          page.evaluate(() => {
            const p = document.querySelector(
              '[data-testid="favorites-panel"]',
            ) as HTMLElement | null;
            if (!p) return false;
            const r = p.getBoundingClientRect();
            return (
              document.documentElement.scrollWidth <= innerWidth + 1 &&
              p.scrollWidth <= p.clientWidth + 1 &&
              r.right <= innerWidth + 1
            );
          });
        assert.ok(await overflowOk(), "390px 收藏面板与页面无横向溢出");

        // 纯浏览收藏夹与双版本详情：不发出任何 save_favorite / checkout_knowledge / cite / 非 reads 写请求。
        const mainItem = panel.locator('[data-testid="favorite-item"]', {
          hasText: "移动端收藏演进方法",
        });
        const savedBtn = mainItem.getByTestId("favorite-open-saved");
        const currentBtn = mainItem.getByTestId("favorite-open-current");
        assert.ok(
          (await savedBtn.isVisible()) && (await currentBtn.isVisible()),
        );
        await savedBtn.click();
        await page.getByTestId("favorite-detail-bar").waitFor();
        assert.ok(await page.getByTestId("favorite-detail-toggle").isVisible());
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
          "390px 收藏详情页无横向溢出",
        );
        await page.getByRole("button", { name: /返回经验库/ }).click();
        await panel.getByTestId("favorite-item").first().waitFor();
        await mainItem.getByTestId("favorite-open-current").click();
        await page.getByTestId("favorite-detail-bar").waitFor();
        await page.goBack();
        await panel.getByTestId("favorite-item").first().waitFor();

        assert.deepEqual(nonReadOps, [], "浏览收藏不应发出非 reads 写请求");
        assert.deepEqual(saveOps, [], "浏览收藏不应主动触发 save_favorite");
        assert.deepEqual(forbiddenWrites, [], "浏览收藏不应发出取用/引用请求");

        // 失权占位零泄露且「移除收藏」按钮可点击；点击后仅发出 save_favorite 写请求。
        const lockedItem = panel.locator('[data-testid="favorite-item"]', {
          hasText: "原经验已不在当前可见范围",
        });
        await lockedItem.waitFor();
        const lockedText = await lockedItem.innerText();
        assert.ok(!lockedText.includes("移动端失权秘密"));
        assert.ok(!lockedText.includes(locked.series));
        const removeBtn = lockedItem.getByTestId(
          "favorite-remove-inaccessible",
        );
        assert.ok(
          (await removeBtn.isVisible()) && (await removeBtn.isEnabled()),
        );
        await removeBtn.click();
        await lockedItem.waitFor({ state: "detached" });
        assert.ok(saveOps.length >= 1, "用户主动移除应触发 save_favorite");
        assert.deepEqual(nonReadOps, []);
        assert.deepEqual(forbiddenWrites, []);

        // 切账号（同一浏览器切换为 dev 会话后整页重新进入收藏夹）不串显 ops 数据。
        const page2 = await s.login("dev", 390);
        page2.setDefaultTimeout(12000);
        try {
          await page2.addInitScript(() => {
            const w = window as unknown as { __opsLeak: string[] };
            w.__opsLeak = [];
            const start = () => {
              const obs = new MutationObserver(() => {
                const txt = document.body ? document.body.innerText || "" : "";
                for (const marker of [
                  "移动端收藏演进方法",
                  "移动端普通收藏方法",
                ])
                  if (txt.includes(marker)) w.__opsLeak.push(marker);
              });
              obs.observe(document.documentElement, {
                childList: true,
                subtree: true,
                characterData: true,
              });
            };
            if (document.documentElement) start();
            else
              document.addEventListener("DOMContentLoaded", start, {
                once: true,
              });
          });
          await page2.goto("about:blank");
          await page2.goto(s.origin + "/#knowledge?source=favorites", {
            waitUntil: "domcontentloaded",
          });
          const panel2 = page2.getByTestId("favorites-panel");
          await panel2
            .getByText("开发账号专属收藏方法", { exact: true })
            .waitFor({ timeout: 15000 });
          const text2 = await panel2.innerText();
          assert.ok(text2.includes("开发账号专属收藏方法"));
          assert.ok(!text2.includes("移动端收藏演进方法"));
          assert.ok(!text2.includes("移动端普通收藏方法"));
          assert.deepEqual(
            await page2.evaluate(
              () => (window as unknown as { __opsLeak: string[] }).__opsLeak,
            ),
            [],
            "切账号后不得闪现前一账号收藏标题",
          );
          assert.ok(
            await page2.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth + 1,
            ),
          );
          await s.shot(page2, "uin09b-favorites-mobile-dev");
        } finally {
          await page2.close();
        }
      } finally {
        await page.close();
      }
    },
  );

  console.log(`ui-layout-nav checked ${results.length} passed`);
} finally {
  await s.stop();
}
