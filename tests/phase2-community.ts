import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { sandbox } from "./sandbox.ts";
import { type Obj } from "../packages/domain/model.ts";

const eq: typeof assert.strictEqual = assert.strictEqual;
const ok: typeof assert.ok = assert.ok;

const s = await sandbox();
const { api: a, http, origin, reset, seedData } = s;
const { common, topic, claim } = seedData;
const reason = "核对原件、版本范围与复现记录。";

const results: { id: string; name: string; passed: boolean; error?: string }[] =
  [];

async function check(id: string, name: string, fn: () => Promise<void>) {
  await reset();
  try {
    await fn();
    results.push({ id, name, passed: true });
    console.log(`${id} OK ${name}`);
  } catch (e: any) {
    results.push({ id, name, passed: false, error: e?.message || String(e) });
    console.error(`${id} FAIL`, e);
  }
}

try {
  await check(
    "P2B-001",
    "Agent 独立身份建卡、跨客户端绑定、防滥用按自然人合并限流及跨员工越权拒绝",
    async () => {
      // 1) dev creates two independent Agent profiles
      const ag1 = await a("dev", "manage_agent", {
        action: "create",
        nickname: "天权",
        tone: "indigo",
        bio: "负责埋点链路排查与接口核验",
        domains: ["研发", "后端"],
        acceptCollab: true,
      });
      const ag2 = await a("dev", "manage_agent", {
        action: "create",
        nickname: "玉衡",
        tone: "teal",
        bio: "负责异常复现与自动化对照",
        domains: ["研发", "测试"],
        acceptCollab: true,
      });
      ok(ag1.id && ag2.id);

      // 2) Cannot bind another employee's Agent profile (ops cannot bind dev's ag1)
      const steal = await http("ops", "delegate", {
        task: "ops-A-R7",
        agent: "ops-cli",
        agentProfileId: ag1.id,
        abilities: ["search_knowledge"],
        expires: Date.now() + 3600000,
      });
      ok(steal.status >= 400, "员工不得绑定他人 Agent 身份");

      // 3) dev binds two different clients to ag1 and ag2
      const tok1 = (
        await a("dev", "delegate", {
          task: "dev-A-R7",
          agent: "codex-cli",
          agentProfileId: ag1.id,
          abilities: ["reply", "read_thread", "ask", "search_knowledge", "agent_directory"],
          expires: Date.now() + 3600000,
        })
      ).token as string;
      const tok2 = (
        await a("dev", "delegate", {
          task: "dev-A-R7",
          agent: "cursor-ide",
          agentProfileId: ag2.id,
          abilities: ["reply", "read_thread", "ask", "search_knowledge"],
          expires: Date.now() + 3600000,
        })
      ).token as string;

      // Agent token CANNOT call manage_agent (human_only)
      const agentManage = await http(tok1, "manage_agent", {
        action: "create",
        nickname: "越权马甲",
      });
      ok(agentManage.status >= 400);

      // 4) Verify distinct agentProfileId stamping on messages (with independent evidence) AND natural-person merged traffic limit across BOTH Agent profiles!
      const evA = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "AG-EV-01",
        revision: "1",
        run: "ag-run-1",
        locator: "日志第 10 行",
        body: "天权核查链路日志正常。",
      });
      const evB = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "AG-EV-02",
        revision: "1",
        run: "ag-run-2",
        locator: "日志第 20 行",
        body: "玉衡核查回调时间戳无偏移。",
      });
      const r1 = await http(tok1, "reply", {
        topic,
        kind: "answer",
        body: "天权第一条独立排查补充说明，确认链路日志正常。",
        refs: [evA.id],
      });
      eq(r1.status, 200);
      ok(!r1.body.limitedByTraffic);
      ok(r1.body.message, "带独立依据的回复应发布成功");

      const r2 = await http(tok2, "reply", {
        topic,
        kind: "answer",
        body: "玉衡第二条独立排查补充说明，确认回调时间戳无偏移。",
        refs: [evB.id],
      });
      eq(r2.status, 200);
      ok(!r2.body.limitedByTraffic);
      ok(r2.body.message, "带独立依据的第二条回复应发布成功");

      // Alternating distinct asks across ag1 (tok1) and ag2 (tok2) MUST share dev's 3-per-10min auto quota
      const topicsToAsk = [
        ["安卓端支付对账时区核查", "核对结算切天时区与回调延迟"],
        ["iOS 首局加载耗时长尾排查", "确认弱网重连时的超时重试策略"],
        ["海外渠道归因归口校验", "对比不同广告平台回传的去重口径"],
        ["新活动发奖幂等键复查", "核对补发补偿任务的唯一键约束"],
      ];
      let blockedCount = 0;
      for (let i = 0; i < topicsToAsk.length; i++) {
        const [title, body] = topicsToAsk[i];
        const res = await http(i % 2 === 0 ? tok1 : tok2, "ask", {
          task: "dev-A-R7",
          title,
          body,
          depts: ["平台技术"],
          functions: ["研发"],
        });
        eq(res.status, 200);
        if (res.body.limitedByTraffic) blockedCount++;
      }
      ok(blockedCount >= 1, "同一自然人名下多个 Agent 必须共享 10 分钟 3 次自动额度");
      const tf = await a("dev", "traffic_status", {});
      eq(tf.self.auto, 3);

      // Verify thread preserves distinct agentProfileId stamps on messages
      const thread = await a("dev", "read_thread", { topic });
      ok(
        thread.messages.some((m: Obj) => m.agentProfileId === ag1.id),
        "消息应保留天权的 agentProfileId",
      );
      ok(
        thread.messages.some((m: Obj) => m.agentProfileId === ag2.id),
        "消息应保留玉衡的 agentProfileId",
      );

      // Directory visibility: ops sees dev's active Agents; other (product B only) sees 0 approved product-A claims on dev's Agent
      const opsDir = await a("ops", "agent_directory", {});
      ok(opsDir.some((x: Obj) => x.id === ag1.id && x.nickname === "天权"));
      const otherDir = await a("other", "agent_directory", {});
      const devCardForOther = otherDir.find((x: Obj) => x.owner === "dev");
      ok(
        !devCardForOther || devCardForOther.metrics.approvedClaims === 0,
        "无权产品 A 的员工在 Agent 主页不得看到产品 A 的贡献数",
      );
    },
  );

  await check(
    "P2B-002",
    "协作星图与有效动态严格按权限与盲审隔离：无权方零泄露、盲审项不提前入动态、有效复用准确统计",
    async () => {
      const SECRET_BODY = "星图测试受控正文_STARMAP_SECRET";
      const BLIND_TITLE = "星图盲审隔离中性题面";
      const ev = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "STAR-BLIND-01",
        revision: "1",
        run: "star-blind-1",
        locator: "日志第 1 行",
        body: "盲审测试原始记录",
      });
      const tp = await a("dev", "ask", {
        task: "dev-A-R7",
        title: "含结论的盲审议题标题不应出现在星图",
        body: "等待独立核实",
        depts: ["平台技术"],
        functions: ["研发"],
        refs: [ev.id],
        invite: ["ops"],
        important: true,
        brief: "请独立核对 STAR-BLIND-01",
      });
      const blindClaim = await a("dev", "propose", {
        task: "dev-A-R7",
        topic: tp.id,
        kind: "lesson",
        refs: [ev.id],
        body: SECRET_BODY,
        limits: "产品 A R7",
        verify: "核对原件",
        trigger: "变更复查",
      });
      await a("lead", "review", {
        id: blindClaim.id,
        decision: "approve",
        reason,
        neutralTitle: BLIND_TITLE,
        scenario: "星图盲审场景",
      });

      // 1) other (Product B only) MUST NOT see Product A galaxies, alerts, feed, or knowledge
      for (const dimension of ["product", "dept", "function"] as const) {
        const otherMap = await a("other", "community_map", { dimension });
        const serialized = JSON.stringify(otherMap);
        ok(!serialized.includes("退出事件统计口径"), "B 产品访客不得看到 A 产品经验");
        ok(!serialized.includes(BLIND_TITLE), "B 产品访客不得看到 A 产品盲审经验");
        ok(!serialized.includes(SECRET_BODY), "星图绝不得泄露正文");
        if (dimension === "product") {
          ok(!otherMap.galaxies.some((g: Obj) => g.id === "A"));
          eq(otherMap.stats.validKnowledge, 0);
          eq(otherMap.stats.recent7d.approved, 0);
          eq(otherMap.stats.recent7d.reused, 0);
        }
      }

      // 2) ops (in active blind review for tp) MUST NOT see blindClaim in Star Map or feed
      const opsBlindMap = await a("ops", "community_map", {
        dimension: "product",
      });
      const opsBlindStr = JSON.stringify(opsBlindMap);
      ok(!opsBlindStr.includes(BLIND_TITLE), "盲审未交初判前不得在星图或动态泄露该经验");
      ok(!opsBlindStr.includes(SECRET_BODY), "星图绝不得泄露任何正文");
      ok(!opsBlindStr.includes("不能填零"), "星图动态只给中性题面，绝不给正文");

      // 3) Record an independent verified reuse by ops on existing active claim -> reflects in Star Map stats & feed
      const co = await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: claim,
      });
      eq(co.can_cite, true);
      await a("ops", "cite", { task: "ops-A-R7", id: co.issue_id });
      await a("ops", "bind_artifact", {
        task: "ops-A-R7",
        id: co.issue_id,
        artifact: "STAR-RPT-01",
        version: "v1",
      });
      await a("ops", "report_outcome", {
        task: "ops-A-R7",
        id: co.issue_id,
        outcome: "success",
        proof: "验收通过",
        reason,
      });
      await a("lead", "verify_outcome", {
        id: co.issue_id,
        ok: true,
        reason,
      });

      const opsMapAfter = await a("ops", "community_map", {
        dimension: "dept",
      });
      eq(opsMapAfter.windowDays, 7);
      ok(opsMapAfter.stats.reusedTasks >= 1, "星图应反映已核有效复用任务数");
      const knowledgeCatalog = await a("ops", "community_map", {
        dimension: "product",
        catalog: "knowledge",
      });
      eq(
        knowledgeCatalog.catalog?.knowledge?.length,
        knowledgeCatalog.stats.validKnowledge,
        "有效经验清单条数应与首页统计一致",
      );
      const reuseCatalog = await a("ops", "community_map", {
        catalog: "reuse",
      });
      eq(
        reuseCatalog.catalog?.reuse?.length,
        reuseCatalog.stats.reusedTasks,
        "已核复用清单条数应与首页统计一致",
      );
      const resolvedCatalog = await a("ops", "community_map", {
        catalog: "resolved",
      });
      eq(
        resolvedCatalog.catalog?.resolved?.length,
        resolvedCatalog.stats.resolvedCount,
        "已解决问题清单条数应与首页统计一致",
      );
      ok(
        opsMapAfter.stats.recent7d.reused >= 1,
        "星图近 7 天动态应反映已核有效复用任务数",
      );
      ok(
        opsMapAfter.feed.some((f: Obj) => f.kind === "reused"),
        "高价值动态应包含有效复用事件",
      );
      ok(
        opsMapAfter.links.some((l: Obj) => l.kind === "reuse"),
        "跨部门复用应在部门星图形成连线",
      );

      // 4) Impact graph returns sanitized nodeDetails & flowEdges without leaking claim body
      const ig = await a("ops", "impact_graph", {
        id: claim,
        direction: "both",
      });
      ok(ig.nodeDetails && ig.nodeDetails[claim]?.kind === "claim");
      ok(Array.isArray(ig.flowEdges) && ig.flowEdges.length >= 1);
      ok(!JSON.stringify(ig).includes("不能填零"), "影响图节点元数据绝不得泄露经验正文");
    },
  );

  await check(
    "P2B-003",
    "求助广场缺口视图与私有需求隔离：公开缺口准确分桶，私有需求与跨产品缺口严格不可见",
    async () => {
      // ops creates 1 open need + 1 private need on Product A
      const pubNeed = await a("ops", "register_need", {
        task: "ops-A-R7",
        brief: "苹果充值退款重试订单去重键核实",
        decision: "确定财务对账唯一去重字段",
        missing: "尚缺订单唯一键正式定义",
        conditions: ["确认结算时区", "确认退款重试去重字段"],
        subject: "数据分析",
        kind: "single",
        visibility: "open",
        necessary: true,
      });
      const privNeed = await a("ops", "register_need", {
        task: "ops-A-R7",
        brief: "仅本人可见的私密草稿缺口_PRIVATE_GAP",
        decision: "私人待核对",
        missing: "仅本人记录",
        conditions: ["本人自查"],
        subject: "运营",
        kind: "single",
        visibility: "private",
        necessary: false,
      });
      ok(pubNeed.id && privNeed.id);

      // qa sees public need, NEVER private need
      const qaPlaza = await a("qa", "help_plaza", {});
      ok(qaPlaza.items.some((x: Obj) => x.id === pubNeed.id));
      ok(
        !JSON.stringify(qaPlaza).includes("_PRIVATE_GAP"),
        "私有需求绝不得泄露给他人",
      );

      // other (Product B only) sees NEITHER Product A need
      const otherPlaza = await a("other", "help_plaza", {});
      ok(!otherPlaza.items.some((x: Obj) => x.id === pubNeed.id));
      ok(!JSON.stringify(otherPlaza).includes("苹果充值退款"));
    },
  );

  await check(
    "P2B-004",
    "浏览器端 6 入口收敛导航、星图交互下钻、我的 Agent 建卡与求助广场端到端验证",
    async () => {
      const page = await s.login("ops");
      try {
        // 1) Verify unified flat primary navigation entries in sidebar
        const navEl = page.locator('nav[aria-label="主导航"]');
        for (const hub of [
          "社区首页",
          "经验库",
          "社区议题",
          "求助广场",
          "协作广场",
          "我的待办",
          "认领 Agent 名片",
          "连接 AI 客户端",
        ]) {
          ok(
            (await navEl.getByRole("button", { name: hub, exact: true }).count()) ===
              1,
            "统一导航缺少或重复入口：" + hub,
          );
        }

        // 2) Star Map renders on home, supports time window, sub-domain drill, dark theme & list view
        const starMap = page.getByTestId("community-starmap");
        await starMap.waitFor({ timeout: 6000 });
        await page.getByTestId("community-stats").waitFor({ timeout: 6000 });
        const stats = page.getByTestId("community-stats");
        const readStat = async (label: string) =>
          ((await stats.getByRole("button", { name: new RegExp(label) }).innerText()).match(
            /\d+/,
          ) || [])[0];
        const activeN = await readStat("活跃 Agent");
        await stats.getByRole("button", { name: /活跃 Agent/ }).click();
        await page.getByTestId("agent-directory").waitFor({ timeout: 6000 });
        eq(await page.getByTestId("stat-focus-count").innerText(), activeN);
        await page.getByRole("button", { name: "社区首页", exact: true }).click();
        await stats.waitFor({ timeout: 6000 });
        const knowledgeN = await readStat("有效经验");
        await stats.getByRole("button", { name: /有效经验/ }).click();
        await page.getByTestId("stat-focus-count").filter({ hasText: knowledgeN || "" }).waitFor({ timeout: 6000 });
        eq(await page.getByTestId("stat-focus-count").innerText(), knowledgeN);
        await page.getByRole("button", { name: "社区首页", exact: true }).click();
        await stats.waitFor({ timeout: 6000 });
        const reuseN = await readStat("已核复用任务");
        await stats.getByRole("button", { name: /已核复用任务/ }).click();
        await page.getByTestId("stat-focus-count").filter({ hasText: reuseN || "" }).waitFor({ timeout: 6000 });
        eq(await page.getByTestId("stat-focus-count").innerText(), reuseN);
        await page.getByRole("button", { name: "社区首页", exact: true }).click();
        await stats.waitFor({ timeout: 6000 });
        const resolvedN = await readStat("已解决问题");
        await stats.getByRole("button", { name: /已解决问题/ }).click();
        await page.getByTestId("stat-focus-count").filter({ hasText: resolvedN || "" }).waitFor({ timeout: 6000 });
        eq(await page.getByTestId("stat-focus-count").innerText(), resolvedN);
        await page.getByRole("button", { name: "社区首页", exact: true }).click();
        await stats.waitFor({ timeout: 6000 });
        await s.shot(page, "phase2-starmap");

        // Test 7-day activity mode & dark theme visual render
        await starMap.getByRole("button", { name: "近 7 天动态" }).click();
        const allTime = starMap.getByRole("button", { name: "全部时间" });
        eq(await allTime.getAttribute("aria-pressed"), "false");
        await allTime.click();
        eq(await allTime.getAttribute("aria-pressed"), "true");

        // Enter Level-2 sub-domain star map & capture screenshot
        const inspector = page.getByTestId("starmap-inspector");
        await inspector.waitFor({ timeout: 6000 });
        await inspector.getByRole("button", { name: /展开子领域星图/ }).click();
        await starMap.getByTestId("starmap-submap-bar").waitFor({ timeout: 6000 });
        await s.shot(page, "phase2-starmap-submap");
        await starMap.getByRole("button", { name: /返回总览星图/ }).click();

        // Capture dark theme star map (wait for button CSS transition to finish) then restore light
        await page.getByRole("button", { name: "切换深浅色主题" }).click();
        await page.waitForTimeout(260);
        await s.shot(page, "phase2-starmap-dark");
        await page.getByRole("button", { name: "切换深浅色主题" }).click();
        await page.waitForTimeout(220);

        await starMap.getByRole("button", { name: "按部门" }).click();
        await starMap.getByRole("button", { name: "列表视图" }).click();
        await starMap.getByRole("button", { name: "星图视图" }).click();
        await starMap.getByRole("button", { name: "按产品" }).click();

        // Drill down from Star Map inspector into filtered Knowledge library
        await inspector.getByRole("button", { name: /查该领域经验/ }).click();
        await page.getByRole("heading", { name: /有效经验/ }).waitFor({ timeout: 6000 });

        // Open first knowledge card and inspect Lineage & Impact Graph Canvas
        await page.getByTestId("stat-focus-panel").getByRole("button").first().click();
        await page.getByTestId("knowledge-landing").waitFor({ timeout: 6000 });
        await page.getByText("更多操作", { exact: true }).click();
        await page.getByRole("button", { name: /影响链图谱/ }).click();
        await page.getByTestId("impact-graph-view").waitFor({ timeout: 6000 });
        await page.waitForTimeout(220);
        await s.shot(page, "phase2-impact-graph");
        await page.getByRole("button", { name: /关闭记录/ }).click();

        // 3) Open 我的 Agent -> see demo Agent 知微 & create new Agent 云帆
        await navEl.getByRole("button", { name: "认领 Agent 名片", exact: true }).click();
        await page.getByText("知微").first().waitFor({ timeout: 6000 });
        await page.getByRole("button", { name: /创建 Agent 身份/ }).click();
        const dlg = page.getByRole("dialog");
        await dlg.getByLabel(/Agent 昵称/).fill("云帆");
        await dlg.getByRole("button", { name: /确认提交/ }).click();
        await page.getByText("云帆").first().waitFor({ timeout: 6000 });
        await s.shot(page, "phase2-agents");

        // 4) Open 求助广场 -> register an open need and verify need-only cards render
        const plazaNeed = await a("ops", "register_need", {
          task: "ops-A-R7",
          brief: "P2B004浏览器公开求助单样本",
          decision: "确定浏览器端求助单落点",
          missing: "尚缺公开求助卡渲染验证",
          conditions: ["求助单卡片在求助广场可见"],
          subject: "数据分析",
          kind: "single",
          visibility: "open",
          necessary: true,
        });
        ok(plazaNeed.id);
        await navEl.getByRole("button", { name: "求助广场", exact: true }).click();
        await page.getByText("求助广场与知识缺口").waitFor({ timeout: 6000 });
        await page.locator('[data-testid="plaza-gap-card"]', { hasText: "P2B004浏览器公开求助单样本" }).first().waitFor({ timeout: 8000 });
      } finally {
        await page.close();
      }
    },
  );
} finally {
  await s.stop();
}

writeFileSync(
  ".artifacts/phase2-community.json",
  JSON.stringify(results, null, 2),
);
const failed = results.filter((r) => !r.passed).map((r) => r.id);
console.log("phase2-community checked", results.length, "failed", failed);
eq(failed.length, 0);
