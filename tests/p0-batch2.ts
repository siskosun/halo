import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { sandbox } from "./sandbox.ts";
import { diffStructuredClaim } from "../packages/domain/diff.ts";
import { type Obj } from "../packages/domain/model.ts";

const s = await sandbox(),
  {
    api: a,
    db,
    change,
    read,
    seedData: { common, e1, e2, claim },
  } = s;
const task = (u: string) => u + "-A-R7";
const reason = "P0 第二批端到端验收核对";
const eq: typeof assert.equal = assert.equal,
  ok: typeof assert.ok = assert.ok;
const deny = (p: Promise<unknown>) =>
  assert.rejects(p, (e: any) =>
    [400, 401, 403, 404, 409, 422].includes(e.status),
  );

const results: Obj[] = [];
async function check(id: string, name: string, fn: () => Promise<void>) {
  await s.reset();
  const start = performance.now();
  let error: string | undefined;
  try {
    await fn();
  } catch (e: any) {
    error = e.stack;
    console.error(id, "FAIL", e.stack?.split("\n").slice(0, 8).join("\n"));
  }
  results.push({
    id,
    name,
    passed: !error,
    ms: Math.round(performance.now() - start),
    error,
  });
  if (!error) console.log(id, "OK", name);
}

try {
  await check(
    "OPT-013",
    "正文不变但范围放宽、例外删减与有效期延长在复核队列和网页清晰可见",
    async () => {
      const now = Date.now();
      const v1 = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "退出率仅适用于主渠道稳定期样本。",
        limits: "仅主渠道且剔除测试号",
        exceptions: "大促日除外",
        from: now - 3600000,
        until: now + 86400000,
      });
      await a("lead", "review", {
        id: v1.id,
        decision: "approve",
        reason,
        neutralTitle: "主渠道退出率口径",
        scenario: "稳定期统计",
      });
      const v2 = await a("dev", "propose", {
        ...common,
        base: v1.id,
        refs: [e1],
        body: "退出率仅适用于主渠道稳定期样本。",
        limits: "适用于全渠道样本",
        from: now - 3600000,
        until: now + 86400000 * 7,
      });
      const q = await a("lead", "review_queue");
      const item = q.items.find((x: Obj) => x.id === v2.id);
      ok(item?.baseSnapshot);
      const diff = diffStructuredClaim(item.baseSnapshot, item);
      eq(diff.body.hasChanges, false);
      eq(diff.flags.scopeWidened, true);
      eq(diff.flags.exceptionsReduced, true);
      eq(diff.flags.validityExtended, true);

      // Verify real browser rendering of structured diff on 复核台
      const page = await s.login("lead");
      await page.locator('nav[aria-label="主导航"]').getByRole("button", { name: "经验审核", exact: true }).click();
      const box = page.getByTestId("version-diff").first();
      await box.waitFor({ timeout: 6000 });
      const text = await box.textContent();
      ok(
        text?.includes("适用范围/维度变化") &&
          text?.includes("例外条件变更或删减") &&
          text?.includes("有效时段延长"),
      );
      await s.shot(page, "review-diff");
      // Verify desktop right-hand Details slide-over drawer + Escape dismissal
      await page.getByRole("button", { name: "版本记录" }).first().click();
      const drawer = page.getByRole("dialog", { name: "详细记录" });
      await drawer.waitFor({ timeout: 5000 });
      const drawerBox = await drawer.evaluate((el) => {
        const r = el.getBoundingClientRect();
        return { pos: getComputedStyle(el).position, left: r.left, width: r.width };
      });
      eq(drawerBox.pos, "fixed");
      ok(drawerBox.left >= 700 && drawerBox.width >= 380);
      await s.shot(page, "details-drawer");
      await page.keyboard.press("Escape");
      await drawer.waitFor({ state: "hidden", timeout: 5000 });
      // Verify long modal collapses optional/advanced fields by default and expands on click
      await page.locator('nav[aria-label="主导航"]').getByRole("button", { name: "连接 AI 客户端", exact: true }).click();
      await page.getByRole("button", { name: "配置指标口径" }).first().click();
      const more = page.locator("dialog details.form-more");
      await more.waitFor({ timeout: 5000 });
      eq(await more.evaluate((el: HTMLDetailsElement) => el.open), false);
      await s.shot(page, "modal-folded");
      await more.locator("summary").click();
      eq(await more.evaluate((el: HTMLDetailsElement) => el.open), true);
      await page.getByRole("dialog").getByRole("button", { name: "取消" }).click();
      await page.close();
    },
  );

  await check(
    "OPT-014",
    "撤销历史基版来源权限后重开对比，旧内容与元数据不经接口泄露",
    async () => {
      const v1 = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "旧版机密对比正文不许侧漏。",
        limits: "旧版受限范围说明",
      });
      await a("lead", "review", {
        id: v1.id,
        decision: "approve",
        reason,
        neutralTitle: "旧版基线主题",
        scenario: "回归验证",
      });
      const v2 = await a("dev", "propose", {
        ...common,
        base: v1.id,
        refs: [e2],
        body: "新版已切换独立依据。",
        limits: "新版公开范围说明",
      });
      // Confirm readable before revocation
      const before = (await a("lead", "review_queue")).items.find(
        (x: Obj) => x.id === v2.id,
      );
      ok(before?.baseSnapshot?.body.includes("旧版机密对比正文"));
      // Revoke access to e1
      await change((st) => (st.evidence[e1].access = false));
      const after = (await a("lead", "review_queue")).items.find(
        (x: Obj) => x.id === v2.id,
      );
      ok(after);
      eq(after.previous, undefined);
      eq(after.baseSnapshot, undefined);
      ok(!JSON.stringify(after).includes("旧版机密对比正文"));
      ok(!JSON.stringify(after).includes("旧版受限范围说明"));
    },
  );

  await check(
    "OPT-021",
    "同一根因和版本产生多条巡检发现时合并提示并保留各项依赖",
    async () => {
      const ev = await a("dev", "evidence", {
        task: task("dev"),
        source: "PAT-01",
        revision: "1",
        run: "pat-run",
        locator: "首行",
        body: "巡检共用原始来源记录。",
      });
      const c1 = await a("dev", "propose", {
        ...common,
        refs: [ev.id],
        body: "依赖共用来源的第一条主张。",
      });
      const c2 = await a("dev", "propose", {
        ...common,
        refs: [ev.id],
        body: "依赖共用来源的第二条主张。",
      });
      for (const [id, title] of [
        [c1.id, "共用来源一"],
        [c2.id, "共用来源二"],
      ]) {
        await a("lead", "review", {
          id,
          decision: "approve",
          reason,
          neutralTitle: title,
          scenario: "巡检场景",
        });
      }
      // Simulate upstream source tombstone without pausing claims yet so patrol sees both broken_source findings
      await change((st) => (st.evidence[ev.id].live = false));
      const report = await a("lead", "patrol_health", { product: "A" });
      eq(report.complete, true);
      const alert = report.mergedAlerts.find(
        (m: Obj) => m.rootCause === ev.root && m.version === "R7",
      );
      ok(alert);
      eq(alert.findings.length, 2);
      ok(
        alert.impactedClaims.includes(c1.id) &&
          alert.impactedClaims.includes(c2.id),
      );
    },
  );

  await check(
    "OPT-022",
    "同口径半开区间首尾相接允许通过，真实交叉在签认事务阻断且不误报不同指标",
    async () => {
      const mk = (metricId: string, version: string) =>
        a("lead", "configure_metric", {
          product: "A",
          metricId,
          version,
          unit: "ratio",
          formula: "back / total",
          requiredRoles: [
            { role: "back", allowedAggregations: ["count_distinct"] },
            { role: "total", allowedAggregations: ["count_distinct"] },
          ],
          reason,
        });
      await mk("m.ret", "v1");
      await mk("m.ret", "v2");
      await mk("m.crash", "v1");
      const now = Date.now();
      const contract = (metricRef: string) => ({
        metricRef,
        unit: "ratio",
        formula: "back / total",
        inputs: [
          { role: "back", aggregation: "count_distinct" },
          { role: "total", aggregation: "count_distinct" },
        ],
        window: { mature: true },
      });

      const a1 = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "留存口径第一时段生效说明。",
        from: now + 1000,
        until: now + 50000,
        metricContract: contract("m.ret@v1"),
      });
      await a("lead", "review", {
        id: a1.id,
        decision: "approve",
        reason,
        neutralTitle: "留存一期",
        scenario: "分期",
      });

      // Touching half-open interval [now+50000, now+90000): MUST succeed!
      const a2 = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "留存口径第二时段首尾相接生效说明。",
        from: now + 50000,
        until: now + 90000,
        metricContract: contract("m.ret@v2"),
      });
      await a("lead", "review", {
        id: a2.id,
        decision: "approve",
        reason,
        neutralTitle: "留存二期",
        scenario: "分期",
      });

      // Different business metric overlapping [now+1000, now+80000): MUST succeed with zero false overlap!
      const otherMetric = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "崩溃率口径同期生效说明。",
        from: now + 1000,
        until: now + 80000,
        metricContract: contract("m.crash@v1"),
      });
      await a("lead", "review", {
        id: otherMetric.id,
        decision: "approve",
        reason,
        neutralTitle: "崩溃率口径",
        scenario: "同期独立指标",
      });
      const cleanPatrol = await a("lead", "patrol_health", { product: "A" });
      eq(
        cleanPatrol.mergedAlerts.filter((m: Obj) =>
          m.kinds.includes("validity_overlap"),
        ).length,
        0,
      );

      // True overlap on same metric m.ret [now+40000, now+60000): MUST be rejected in review transaction!
      const badOverlap = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "留存口径存在时间交叉冲突。",
        from: now + 40000,
        until: now + 60000,
        metricContract: contract("m.ret@v1"),
      });
      await deny(
        a("lead", "review", {
          id: badOverlap.id,
          decision: "approve",
          reason,
          neutralTitle: "留存冲突",
          scenario: "冲突校验",
        }),
      );
    },
  );

  await check(
    "OPT-023",
    "含受限节点的环路有界退出且不向无权方泄露隐藏节点或计数",
    async () => {
      const c1 = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "可见环路起点主张。",
      });
      await a("lead", "review", {
        id: c1.id,
        decision: "approve",
        reason,
        neutralTitle: "可见起点",
        scenario: "环路验证",
      });
      const c2 = await a("dev", "propose", {
        ...common,
        refs: [e1],
        parents: [c1.id],
        body: "可见环路二跳主张。",
      });
      await a("lead", "review", {
        id: c2.id,
        decision: "approve",
        reason,
        neutralTitle: "可见二跳",
        scenario: "环路验证",
      });
      // Inject a hidden restricted downstream node attached to the visible cycle (c1 <-> c2)
      await change((st) => {
        st.evidence["E-HIDDEN"] = {
          ...st.evidence[e1],
          id: "E-HIDDEN",
          restricted: true,
          privateTo: "lead",
          body: "隐藏私有依据",
        };
        st.claims["WB-K-HIDDEN@v1"] = {
          ...st.claims[c1.id],
          id: "WB-K-HIDDEN@v1",
          series: "WB-K-HIDDEN",
          refs: ["E-HIDDEN"],
          parents: [c1.id],
          mentions: [c2.id],
          privateTo: "lead",
          restricted: true,
        };
        st.claims[c1.id].parents = [c2.id];
      });
      // Unauthorized user cannot inspect hidden node directly
      await deny(a("ops", "impact_graph", { id: "WB-K-HIDDEN@v1" }));
      // Unauthorized user traversing visible cycle never sees hidden neighbor or inflated count
      const g = await a("ops", "impact_graph", {
        id: c1.id,
        direction: "both",
        maxDepth: 5,
        maxNodes: 20,
      });
      ok(!JSON.stringify(g).includes("WB-K-HIDDEN"));
      ok(!JSON.stringify(g).includes("E-HIDDEN"));
      ok(g.nodes.includes(c1.id) && g.nodes.includes(c2.id));
      ok(g.cycles.length >= 1);
      // Authorized owner (lead) can see the hidden node attached downstream
      const gLead = await a("lead", "impact_graph", {
        id: c1.id,
        direction: "both",
        maxDepth: 5,
        maxNodes: 20,
      });
      ok(gLead.nodes.includes("WB-K-HIDDEN@v1"));
      ok(gLead.visitedCount > g.visitedCount);
    },
  );

  await check(
    "OPT-024",
    "多跳撤销仅影响明确依赖不误伤普通提及与反例，且旧检索索引不得复活已撤回内容",
    async () => {
      const src = await a("dev", "evidence", {
        task: task("dev"),
        source: "HOP-01",
        revision: "1",
        run: "hop-run",
        locator: "首行",
        body: "多跳依赖测试源记录。",
      });
      const base = await a("dev", "propose", {
        ...common,
        refs: [src.id],
        body: "多跳源头基础主张。",
      });
      await a("lead", "review", {
        id: base.id,
        decision: "approve",
        reason,
        neutralTitle: "多跳源头基础",
        scenario: "多跳测试",
      });
      const child = await a("dev", "propose", {
        ...common,
        refs: [e2],
        parents: [base.id],
        body: "明确依赖基础主张的下游结论。",
      });
      const mention = await a("dev", "propose", {
        ...common,
        refs: [e2],
        mentions: [base.id],
        body: "仅普通提及基础主张的独立结论。",
      });
      const rebut = await a("dev", "propose", {
        ...common,
        refs: [e2],
        rebuts: [base.id],
        body: "明确反驳基础主张的独立结论。",
      });
      for (const [id, title] of [
        [child.id, "多跳下游依赖"],
        [mention.id, "普通提及对照"],
        [rebut.id, "反例对照"],
      ]) {
        await a("lead", "review", {
          id,
          decision: "approve",
          reason,
          neutralTitle: title,
          scenario: "多跳测试",
        });
      }
      const g = await a("ops", "impact_graph", {
        id: base.id,
        direction: "downstream",
      });
      ok(g.adoptionImpacted.includes(child.id));
      ok(!g.adoptionImpacted.includes(mention.id));
      ok(!g.adoptionImpacted.includes(rebut.id));

      // Capture live search_doc row before withdrawal to simulate stale index purge failure
      const staleRow = (
        await db.pool.query(
          "select * from search_doc where tenant=$1 and id=$2",
          [db.tenant, base.id],
        )
      ).rows[0];
      ok(staleRow);

      await a("dev", "withdraw_source", {
        id: src.id,
        reason: "多跳来源撤回验证",
      });
      eq(await read((st) => st.claims[base.id].state), "paused");
      eq(await read((st) => st.claims[child.id].state), "paused");
      eq(await read((st) => st.claims[mention.id].state), "active");
      eq(await read((st) => st.claims[rebut.id].state), "active");

      // Re-inject stale search_doc row (simulating index purge failure)
      await db.pool.query(
        "insert into search_doc(tenant,id,product,release,terms,normalized,conditions,rev) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing",
        [
          staleRow.tenant,
          staleRow.id,
          staleRow.product,
          staleRow.release,
          staleRow.terms,
          JSON.stringify(staleRow.normalized),
          JSON.stringify(staleRow.conditions),
          staleRow.rev,
        ],
      );
      const found = await a("ops", "search_knowledge", {
        task: task("ops"),
        query: "多跳源头基础",
      });
      ok(!found.some((x: Obj) => x.id === base.id || x.id === child.id));
      eq(
        (await a("ops", "checkout_knowledge", { task: task("ops"), id: base.id }))
          .can_cite,
        false,
      );
      eq(
        (
          await a("ops", "checkout_knowledge", {
            task: task("ops"),
            id: child.id,
          })
        ).can_cite,
        false,
      );
    },
  );

  await check(
    "OPT-025",
    "审核积压时巡检合并静默且不阻塞紧急纠错与风险通道",
    async () => {
      // Lower backlog threshold to 1 pending claim
      await a("lead", "traffic_policy", {
        limits: { backlog: 1 },
        reason,
      });
      await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "用于触发积压静默的待审提案。",
      });
      await change((st) => (st.claims[claim].until = Date.now() - 1000));
      const report = await a("lead", "patrol_health", { product: "A" });
      eq(report.wakeSuppressed, true);
      ok(report.mergedAlerts.length >= 1);
      ok(report.mergedAlerts.every((m: Obj) => m.notify === false));
      // Emergency risk channel remains operational
      const riskResp = await a("ops", "risk", {
        body: "积压期间上报紧急纠错风险。",
      });
      ok(riskResp.id);
    },
  );
} finally {
  writeFileSync(".artifacts/p0-batch2.json", JSON.stringify(results, null, 2));
  await s.stop();
}
const failed = results.filter((x) => !x.passed).map((x) => x.id);
console.log("p0-batch2 checked", results.length, "failed", failed);
assert.equal(failed.length, 0);
