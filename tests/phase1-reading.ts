import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { sandbox } from "./sandbox.ts";
import { type Obj } from "../packages/domain/model.ts";
import { defaults as govDefaults } from "../packages/contracts/governance.ts";

const eq: typeof assert.strictEqual = assert.strictEqual;
const ok: typeof assert.ok = assert.ok;

const s = await sandbox();
const { api: a, http, origin, reset, seedData } = s;
const { common, e1, claim, r8 } = seedData;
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

async function fetchPage(path: string, token?: string, accept?: string) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = "Bearer " + token;
  if (accept) headers.accept = accept;
  const r = await fetch(origin + path, {
    method: "GET",
    headers,
    redirect: "manual",
  });
  return { status: r.status, text: await r.text() };
}

try {
  await check(
    "P1A-001",
    "议题独立初判盲审态跨入口同权隔离：未交初判前 HTML/MD/JSON/检索/适配/取用零泄露，提交初判后恢复",
    async () => {
      const SECRET_BODY = "盲审隔离测试结论：该口径存在双倍计数_BLIND_TOPIC";
      const NEUTRAL = "盲审口径核对议题经验";
      const ev = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "BLIND-EV-01",
        revision: "1",
        run: "blind-run-1",
        locator: "日志第 19 行",
        body: "原始日志：重复上报计数记录",
      });
      const tp = await a("dev", "ask", {
        task: "dev-A-R7",
        title: "含结论的原题不应泄露",
        body: "待核实计数逻辑",
        depts: ["平台技术"],
        functions: ["研发", "运营"],
        refs: [ev.id],
        invite: ["ops"],
        important: true,
        brief: "请独立核对 BLIND-EV-01 日志计数是否存在重复",
      });
      const v1 = await a("dev", "propose", {
        task: "dev-A-R7",
        topic: tp.id,
        kind: "lesson",
        refs: [ev.id],
        body: SECRET_BODY,
        limits: "仅限产品 A R7 计数统计",
        verify: "核对原件日志去重键",
        trigger: "修改埋点上报逻辑后复查",
      });
      await a("lead", "review", {
        id: v1.id,
        decision: "approve",
        reason,
        neutralTitle: NEUTRAL,
        scenario: "计数口径核查",
      });

      // ops has unanswered important invite -> MUST be blind-isolated across EVERY channel
      const htmlBlind = await fetchPage(`/k/${v1.series}`, "ops", "text/html");
      const mdBlind = await fetchPage(`/k/${v1.series}.md`, "ops");
      const jsonBlind = await fetchPage(
        `/k/${v1.series}?format=json`,
        "ops",
      );
      const apiBlind = await http("ops", "inspect_knowledge", {
        series: v1.series,
        task: "ops-A-R7",
      });
      eq(htmlBlind.status, 404);
      eq(mdBlind.status, 404);
      eq(jsonBlind.status, 404);
      eq(apiBlind.status, 404);
      for (const txt of [htmlBlind.text, mdBlind.text, jsonBlind.text]) {
        ok(!txt.includes(SECRET_BODY));
        ok(!txt.includes(NEUTRAL));
      }

      const srDefault = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        query: NEUTRAL,
      });
      const srBlocked = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        query: NEUTRAL,
        includeBlocked: true,
      });
      ok(!srDefault.some((x: Obj) => x.id === v1.id));
      ok(!srBlocked.some((x: Obj) => x.id === v1.id));

      const coBlind = await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: v1.id,
      });
      eq(coBlind.can_cite, false);
      eq(coBlind.issue_id, null);

      const fitBlind = await http("ops", "review_fit", {
        task: "ops-A-R7",
        id: v1.id,
        query: "该口径是否重复计数",
      });
      ok(fitBlind.status >= 400);

      // Submit initial blind judgment -> isolation lifts immediately across all channels
      await a("ops", "reply", {
        topic: tp.id,
        kind: "initial",
        body: "我已独立核对原件日志，确认存在重复计数。",
        refs: [ev.id],
      });

      const apiOpen = await http("ops", "inspect_knowledge", {
        series: v1.series,
        task: "ops-A-R7",
      });
      eq(apiOpen.status, 200);
      eq(apiOpen.body.authorized, false);
      eq(apiOpen.body.subject, NEUTRAL);

      const srOpen = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        query: NEUTRAL,
      });
      ok(srOpen.some((x: Obj) => x.id === v1.id));

      const coOpen = await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: v1.id,
      });
      eq(coOpen.can_cite, true);
      eq(coOpen.card.body, SECRET_BODY);
    },
  );

  await check(
    "P1A-002",
    "独立核验盲审租约态跨入口隔离：认领修订版盲审未封存前不得查看同系列旧版与差异，弃权后恢复",
    async () => {
      const V1_BODY = "原版本结论：独立核验盲审期间不可侧读_GOV_V1";
      const V2_BODY = "修订版本结论：新增排除条件_GOV_V2";
      const ev = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "GOV-BLIND-01",
        revision: "1",
        run: "gov-blind-1",
        locator: "验证记录第 3 节",
        body: "独立复现记录原文",
      });
      const v1 = await a("dev", "propose", {
        ...common,
        refs: [ev.id],
        body: V1_BODY,
        limits: "产品 A R7",
        verify: "核对验证记录",
        trigger: "变更后复查",
      });
      await a("lead", "review", {
        id: v1.id,
        decision: "approve",
        reason,
        neutralTitle: "独立核验盲审系列测试",
        scenario: "核验测试",
      });

      // Enable shadow independent review for general domain on A·R7
      await a("lead", "configure_review", {
        ...govDefaults,
        task: "lead-A-R7",
        domain: "general",
        mode: "shadow",
        accepting: true,
        slots: 2,
        owner: "lead",
        reason: "启用影子独立核验",
      });

      // qa opts into independent verification
      await a("qa", "review_participation", {
        task: "qa-A-R7",
        enabled: true,
        domains: ["general"],
        model: "人工",
        tools: [],
        daily: 4,
        concurrent: 2,
        until: Date.now() + 86400000,
      });

      // dev submits v2 revision -> automatically opens independent review packet for v2 (same series!)
      const v2 = await a("dev", "propose", {
        ...common,
        base: v1.id,
        refs: [ev.id],
        domain: "general",
        body: V2_BODY,
        limits: "产品 A R7 修订范围",
        verify: "核对修订验证记录",
        trigger: "变更后复查",
      });
      const offers = await a("qa", "review_offers", { task: "qa-A-R7" });
      ok(offers.length >= 1, "应有待领独立核验单");
      const packetId = offers[0].id as string;

      // qa takes blind lease
      await a("qa", "take_review", {
        task: "qa-A-R7",
        id: packetId,
        action: "take",
        direction: "核对来源",
        reason: "认领独立核验盲审任务",
      });

      // While holding active unsubmitted blind lease on v2 (same series as v1):
      // qa MUST be blind-isolated from v1 across HTML / MD / JSON / search / checkout!
      eq((await fetchPage(`/k/${v1.series}`, "qa", "text/html")).status, 404);
      eq((await fetchPage(`/k/${v1.series}.md`, "qa")).status, 404);
      eq(
        (await http("qa", "inspect_knowledge", { id: v1.id, task: "qa-A-R7" }))
          .status,
        404,
      );
      ok(
        !(
          await a("qa", "search_knowledge", {
            task: "qa-A-R7",
            query: "独立核验盲审系列测试",
            includeBlocked: true,
          })
        ).some((x: Obj) => x.id === v1.id),
      );
      eq(
        (await a("qa", "checkout_knowledge", { task: "qa-A-R7", id: v1.id }))
          .can_cite,
        false,
      );

      // After qa abstains from blind lease, access to v1 immediately restores
      await a("qa", "take_review", {
        task: "qa-A-R7",
        id: packetId,
        action: "abstain",
        direction: "核对来源",
        reason: "本轮暂不参与，退出盲审租约",
      });
      eq(
        (await http("qa", "inspect_knowledge", { id: v1.id, task: "qa-A-R7" }))
          .status,
        200,
      );
      eq(
        (await a("qa", "checkout_knowledge", { task: "qa-A-R7", id: v1.id }))
          .can_cite,
        true,
      );
    },
  );

  await check(
    "P1A-003",
    "历史版警示置顶与获准详情页安全 VersionDiff：未核验零差异、正常基线给变更、已撤回基线不泄旧正文",
    async () => {
      const OLD_SECRET_BODY = "旧版受控正文：退出事件不可用于统计_V1_SECRET";
      const NEW_BODY = "新版结论：修正范围并新增复核条件_V2";
      const ev1 = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "DIFF-SRC-01",
        revision: "1",
        run: "diff-run-1",
        locator: "日志 A",
        body: "依据一原文",
      });
      const ev2 = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "DIFF-SRC-02",
        revision: "1",
        run: "diff-run-2",
        locator: "日志 B",
        body: "依据二原文",
      });
      const v1 = await a("dev", "propose", {
        ...common,
        kind: "lesson",
        refs: [ev1.id],
        body: OLD_SECRET_BODY,
        limits: "仅限渠道 A 内部测试",
        verify: "核对日志 A",
        trigger: "发版前复查",
        exceptions: "灰度测试设备除外",
      });
      await a("lead", "review", {
        id: v1.id,
        decision: "approve",
        reason,
        neutralTitle: "差异对比测试经验",
        scenario: "版本演进核查",
      });

      const v2 = await a("dev", "propose", {
        ...common,
        base: v1.id,
        kind: "lesson",
        refs: [ev2.id],
        body: NEW_BODY,
        limits: "产品 A R7 全渠道适用",
        verify: "核对日志 B",
        trigger: "发版前复查",
      });
      await a("lead", "review", {
        id: v2.id,
        decision: "approve",
        reason,
        neutralTitle: "差异对比测试经验",
        scenario: "版本演进核查",
      });

      // 1) Superseded v1: warning MUST appear BEFORE title/heading in HTML and Markdown
      const v1Html = await fetchPage(`/k/${v1.series}/revisions/1`, "ops", "text/html");
      const v1Md = await fetchPage(`/k/${v1.series}/revisions/1.md`, "ops");
      eq(v1Html.status, 200);
      eq(v1Md.status, 200);
      ok(
        v1Html.text.indexOf("不可取用") < v1Html.text.indexOf("<h1>"),
        "HTML 历史版不可取用警示必须在 <h1> 之前",
      );
      ok(
        v1Md.text.indexOf("不可取用") < v1Md.text.indexOf("# 差异对比测试经验"),
        "Markdown 历史版不可取用警示必须在主标题之前",
      );

      // 2) Unverified preview of v2 MUST NOT expose versionDiff or old/new body
      const v2Pre = await http("ops", "inspect_knowledge", {
        series: v1.series,
        rev: 2,
        task: "ops-A-R7",
      });
      eq(v2Pre.status, 200);
      eq(v2Pre.body.authorized, false);
      eq(v2Pre.body.content, undefined);

      // 3) Checked-out v2 against superseded v1 -> exposes safe versionDiff with flags & text diff
      const coV2Res = await http("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: v2.id,
      });
      eq(coV2Res.status, 200);
      const coV2 = coV2Res.body;
      eq(coV2.can_cite, true);
      const v2Auth = await http("ops", "inspect_knowledge", {
        id: v2.id,
        task: "ops-A-R7",
        issue: coV2.issue_id,
      });
      eq(v2Auth.status, 200);
      eq(v2Auth.body.authorized, true);
      const vd = v2Auth.body.content.versionDiff;
      ok(vd, "获准详情应返回 versionDiff");
      eq(vd.baseVersion, 1);
      eq(vd.canShowTextDiff, true);
      eq(vd.flags.scopeWidened, true);
      eq(vd.flags.exceptionsReduced, true);
      eq(vd.flags.evidenceChanged, true);
      ok(vd.highlights.some((h: string) => h.includes("适用范围")));
      ok(vd.highlights.some((h: string) => h.includes("例外条件")));

      // Verify Markdown and HTML also include versionDiff highlights
      const v2AuthMd = await fetchPage(
        `/k/${v1.series}/revisions/2.md?issue=${coV2.issue_id}`,
        "ops",
      );
      ok(v2AuthMd.text.includes("较第 1 版变更"));
      ok(v2AuthMd.text.includes("适用范围"));

      // 4) If base claim v1 is marked withdrawn, versionDiff MUST NOT leak OLD_SECRET_BODY or field before-text!
      await s.change((st) => {
        st.claims[v1.id].state = "withdrawn";
        st.evidence[ev1.id].live = false;
      });
      const v2Safe = await http("ops", "inspect_knowledge", {
        id: v2.id,
        task: "ops-A-R7",
        issue: coV2.issue_id,
      });
      const vdSafe = v2Safe.body.content.versionDiff;
      eq(vdSafe.canShowTextDiff, false);
      eq(vdSafe.fieldChanges, undefined);
      eq(vdSafe.bodyDiff, undefined);
      ok(vdSafe.restrictedReason.includes("已撤回"));
      ok(vdSafe.flags.evidenceWithdrawn === true);
      ok(
        !JSON.stringify(v2Safe.body).includes(OLD_SECRET_BODY),
        "已撤回基线绝不得借 versionDiff 泄露旧正文",
      );
      ok(
        !JSON.stringify(v2Safe.body).includes("灰度测试设备除外"),
        "已撤回基线绝不得泄露旧例外字段全文",
      );
    },
  );

  await check(
    "P1A-004",
    "检索版本/状态/类型筛选与 Agent 阻断性反例捕获：默认保持严格过滤，按需带回阻断告警且零越权泄漏",
    async () => {
      // Propose a lesson claim & a case claim on A·R7
      const evLesson = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "LESSON-SRC-01",
        revision: "1",
        run: "lesson-1",
        locator: "归因报告第 4 节",
        body: "老客召回误算为自然新增的复盘记录",
      });
      const lessonClaim = await a("dev", "propose", {
        ...common,
        kind: "lesson",
        refs: [evLesson.id],
        body: "老客重新激活不能直接计入买量新增增量_LESSON_BODY",
        limits: "仅限产品 A R7 归因复盘",
        verify: "剔除历史活跃用户后重算",
        trigger: "归因口径变更时复查",
        counter: "若渠道协议明确包含召回考核则另计",
      });
      await a("lead", "review", {
        id: lessonClaim.id,
        decision: "approve",
        reason,
        neutralTitle: "买量归因增量计算避坑",
        scenario: "投放归因复盘",
      });

      // Filter by kind="lesson"
      const lessonHits = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        kinds: ["lesson"],
      });
      eq(lessonHits.length, 1);
      eq(lessonHits[0].id, lessonClaim.id);
      eq(lessonHits[0].kind, "lesson");
      eq(lessonHits[0].usable, true);
      eq(lessonHits[0].hasCounter, true);
      ok(typeof lessonHits[0].reviewedAt === "number");
      ok(!JSON.stringify(lessonHits).includes("_LESSON_BODY"));
      ok(!JSON.stringify(lessonHits).includes("召回考核则另计"));

      // Filter by release="R8" from R7 task -> surfaces R8 item clearly marked outside & unusable
      const r8Hits = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        releases: ["R8"],
      });
      ok(r8Hits.some((x: Obj) => x.id === r8));
      const r8Row = r8Hits.find((x: Obj) => x.id === r8);
      eq(r8Row.usable, false);
      eq(r8Row.taskFit, "outside");
      ok(r8Row.blockedReason.includes("版本"));

      // Validator submits reproducible counterexample -> hold dispute pauses claim
      const counterEv = await a("qa", "evidence", {
        task: "qa-A-R7",
        source: "COUNTER-QA-01",
        revision: "1",
        run: "counter-run-1",
        locator: "独立测试报告第 2 页",
        body: "同范围实测发现新口径冲突",
      });
      await a("qa", "challenge", {
        id: lessonClaim.id,
        reason: "已在同版本独立复现口径冲突",
        ref: counterEv.id,
        reproduced: true,
      });

      // Default search_knowledge hides held claim (backward-compatible)
      const defaultAfterHold = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        query: "买量归因",
      });
      eq(defaultAfterHold.length, 0);

      // Search with includeBlocked=true OR status="blocked" surfaces neutral blocking alert!
      const withBlocked = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        query: "买量归因",
        includeBlocked: true,
      });
      eq(withBlocked.length, 1);
      eq(withBlocked[0].id, lessonClaim.id);
      eq(withBlocked[0].usable, false);
      eq(withBlocked[0].hasDispute, true);
      ok(withBlocked[0].blockedReason.includes("反例"));
      ok(!JSON.stringify(withBlocked).includes("_LESSON_BODY"));

      const statusBlocked = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        status: "blocked",
      });
      ok(statusBlocked.some((x: Obj) => x.id === lessonClaim.id));

      // Unauthorized user (product B only) gets ZERO blocked items (no existence leakage!)
      const otherBlocked = await a("other", "search_knowledge", {
        task: "other-B-R7",
        query: "买量归因",
        includeBlocked: true,
      });
      eq(otherBlocked.length, 0);
    },
  );

  await check(
    "P1A-005",
    "浏览器端列表扫读筛选、阻断告警卡片、历史版置顶警示与获准详情版本差异端到端验证",
    async () => {
      const ev1 = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "UI-DIFF-01",
        revision: "1",
        run: "ui-diff-1",
        locator: "日志一",
        body: "依据一",
      });
      const ev2 = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "UI-DIFF-02",
        revision: "1",
        run: "ui-diff-2",
        locator: "日志二",
        body: "依据二",
      });
      const v1 = await a("dev", "propose", {
        ...common,
        kind: "lesson",
        refs: [ev1.id],
        body: "旧版教训正文_UI_V1",
        limits: "仅限渠道 A",
        verify: "核对日志一",
        trigger: "变更复查",
        exceptions: "渠道 B 除外",
      });
      await a("lead", "review", {
        id: v1.id,
        decision: "approve",
        reason,
        neutralTitle: "UI 扫描与版本差异测试",
        scenario: "前端端到端验证",
      });
      const v2 = await a("dev", "propose", {
        ...common,
        base: v1.id,
        kind: "lesson",
        refs: [ev2.id],
        body: "新版教训正文_UI_V2",
        limits: "全渠道适用",
        verify: "核对日志二",
        trigger: "变更复查",
      });
      await a("lead", "review", {
        id: v2.id,
        decision: "approve",
        reason,
        neutralTitle: "UI 扫描与版本差异测试",
        scenario: "前端端到端验证",
      });

      const page = await s.login("ops");
      try {
        await page.getByRole("button", { name: "经验库" }).click();
        await page.getByText("UI 扫描与版本差异测试").first().waitFor({ timeout: 6000 });

        // Filter by 教训 -> shows both usable v2 and blocked superseded v1 (no checkout button on blocked!)
        await page.getByLabel("全部类型").selectOption("lesson");
        await page.getByTestId("candidate-usable").first().waitFor({ timeout: 6000 });
        await page.getByTestId("candidate-blocked").first().waitFor({ timeout: 6000 });

        const blockedCard = page.getByTestId("candidate-blocked").first();
        const blockedText = await blockedCard.innerText();
        ok(blockedText.includes("已被新版替代"));
        ok(!blockedText.includes("旧版教训正文_UI_V1"));
        eq(await blockedCard.getByRole("button", { name: /核验取用/ }).count(), 0);

        // Open superseded v1 landing -> top warning appears BEFORE h1
        await blockedCard.getByRole("button", { name: "查看状态" }).click();
        const landing = page.getByTestId("knowledge-landing");
        await landing.waitFor({ timeout: 6000 });
        const topWarn = page.getByTestId("history-top-warning");
        await topWarn.waitFor({ timeout: 6000 });
        const orderOk = await landing.evaluate((el) => {
          const warn = el.querySelector('[data-testid="history-top-warning"]');
          const h1 = el.querySelector("h1");
          return !!(
            warn &&
            h1 &&
            (warn.compareDocumentPosition(h1) & Node.DOCUMENT_POSITION_FOLLOWING)
          );
        });
        ok(orderOk, "历史版置顶警示必须位于 <h1> 之前");

        // Jump to latest active v2 and explicitly checkout -> version diff renders
        await topWarn.getByRole("button", { name: /前往最新现行版/ }).click();
        await page.getByRole("button", { name: /按当前任务核验取用/ }).click();
        const diffBox = page.getByTestId("knowledge-version-diff");
        await diffBox.waitFor({ timeout: 6000 });
        const diffText = await diffBox.innerText();
        ok(diffText.includes("较第 1 版变更"));
        ok(diffText.includes("适用范围"));
        ok(
          (await page.getByRole("button", { name: /交给我的 Agent/ }).count()) >= 1,
        );
        await s.shot(page, "phase1-knowledge-diff");
      } finally {
        await page.close();
      }
    },
  );
} finally {
  await s.stop();
}

writeFileSync(
  ".artifacts/phase1-reading.json",
  JSON.stringify(results, null, 2),
);
const failed = results.filter((r) => !r.passed).map((r) => r.id);
console.log("phase1-reading checked", results.length, "failed", failed);
eq(failed.length, 0);
