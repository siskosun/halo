import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { sandbox } from "./sandbox.ts";
import { put, values, type Obj } from "../packages/domain/model.ts";

const eq: typeof assert.strictEqual = assert.strictEqual;
const ok: typeof assert.ok = assert.ok;

const s = await sandbox();
const { api: a, http, origin, read, reset, seedData } = s;
const { common, e1 } = seedData;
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

async function fetchPage(
  path: string,
  token?: string,
  accept?: string,
  cookie?: string,
) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = "Bearer " + token;
  if (accept) headers.accept = accept;
  if (cookie) headers.cookie = cookie;
  const r = await fetch(origin + path, {
    method: "GET",
    headers,
    redirect: "manual",
  });
  return {
    status: r.status,
    contentType: r.headers.get("content-type") || "",
    vary: r.headers.get("vary") || "",
    cacheControl: r.headers.get("cache-control") || "",
    location: r.headers.get("location"),
    text: await r.text(),
  };
}

try {
  await check(
    "KP-001",
    "三通道端到端治理闭环：未过核验零正文零记账 -> 显式取用固化版本 -> 撤回三通道停发且可追踪",
    async () => {
      const SECRET_BODY = "桌面端 Hook 需先由宿主找到 Node 再读路径_V1正文";
      const SECRET_LIMITS = "仅限 Windows 桌面端 R7 宿主启动链路_V1限制";
      const SECRET_VERIFY = "桌面端实测触发 Hook 并核对回执日志_V1验收";
      const SECRET_EXCERPT = "实测原件记录：GUI 进程未继承终端 PATH_V1摘录";
      const NEUTRAL_TITLE = "Windows 桌面端启动 Hook 时找不到 Node 的排查";
      const SCENARIO = "桌面端启动 Hook 触发失败";

      const ev = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "HOOK-LOG-01",
        revision: "1",
        run: "run-hook-1",
        locator: "桌面端启动日志第 12 行",
        body: SECRET_EXCERPT,
      });
      const v1 = await a("dev", "propose", {
        ...common,
        refs: [ev.id],
        body: SECRET_BODY,
        limits: SECRET_LIMITS,
        verify: SECRET_VERIFY,
        trigger: "升级宿主进程启动器后复查",
        exceptions: "仅命令行手工执行脚本不在此列",
      });
      await a("lead", "review", {
        id: v1.id,
        decision: "approve",
        reason,
        neutralTitle: NEUTRAL_TITLE,
        scenario: SCENARIO,
      });

      // Create an out-of-scope task (A·R8) for the same employee (ops)
      const wrongTask = await a("ops", "create_task", {
        title: "R8 Hook 排查任务",
        product: "A",
        release: "R8",
      });
      const rightTask = "ops-A-R7";
      const series = v1.series as string;
      const curPath = `/k/${series}`;
      const revPath = `/k/${series}/revisions/1`;

      // Verify /k/:root cannot accept /k/:id (@v1)
      const mixedRoute = await fetchPage(`/k/${v1.id}`, "ops", "text/html");
      eq(mixedRoute.status, 404);

      // Verify task-scoped wb_ grant isolation on /k/*
      // 1) A grant pinned to A·R8 cannot even see an A·R7 claim (404 at sees() boundary)
      const wrongGrant = (
        await a("ops", "delegate", {
          task: wrongTask.id,
          agent: "scoped-r8",
          abilities: ["inspect_knowledge", "checkout_knowledge"],
          expires: Date.now() + 3600000,
        })
      ).token as string;
      const wrongGrantRes = await fetchPage(
        `${revPath}?format=json`,
        wrongGrant,
      );
      eq(wrongGrantRes.status, 404);
      ok(!wrongGrantRes.text.includes(NEUTRAL_TITLE));
      ok(!wrongGrantRes.text.includes(SECRET_BODY));

      // 2) A grant pinned to A·R7 auto-runs taskCheck against its bound task (still zero body before checkout)
      const rightGrant = (
        await a("ops", "delegate", {
          task: rightTask,
          agent: "scoped-r7",
          abilities: ["inspect_knowledge", "checkout_knowledge"],
          expires: Date.now() + 3600000,
        })
      ).token as string;
      const grantAutoCheck = await fetchPage(
        `${revPath}?format=json`,
        rightGrant,
      );
      eq(grantAutoCheck.status, 200);
      const grantJson = JSON.parse(grantAutoCheck.text);
      eq(grantJson.authorized, false);
      eq(grantJson.taskCheck.task, rightTask);
      eq(grantJson.taskCheck.status, "ok");
      ok(!grantAutoCheck.text.includes(SECRET_BODY));
      // Task-scoped grant CANNOT override ?task= to escape its bound task
      const grantEscape = await fetchPage(
        `${revPath}?task=${wrongTask.id}`,
        rightGrant,
        "text/html",
      );
      eq(grantEscape.status, 403);
      // Grant without inspect_knowledge ability is rejected on /k/*
      const limitedGrant = (
        await a("ops", "delegate", {
          task: rightTask,
          agent: "no-inspect",
          abilities: ["home"],
          expires: Date.now() + 3600000,
        })
      ).token as string;
      const deniedGrant = await fetchPage(revPath, limitedGrant, "text/html");
      eq(deniedGrant.status, 403);

      // Stage 1: Authenticated Agent (ops) WITHOUT passing task scope checkout
      // Test HTML, Markdown (.md & Accept header), and API — ALL 3 must hide body/limits/verify/excerpt & write ZERO issues!
      const htmlPre = await fetchPage(
        `${revPath}?task=${wrongTask.id}`,
        "ops",
        "text/html",
      );
      const mdPreSuffix = await fetchPage(
        `${revPath}.md?task=${wrongTask.id}`,
        "ops",
      );
      const mdPreAccept = await fetchPage(
        `${curPath}?task=${wrongTask.id}`,
        "ops",
        "text/markdown",
      );
      const apiPre = await http("ops", "inspect_knowledge", {
        series,
        rev: 1,
        task: wrongTask.id,
      });

      eq(htmlPre.status, 200);
      ok(htmlPre.contentType.includes("text/html"));
      ok(!htmlPre.text.includes("<script"));
      ok(htmlPre.cacheControl.includes("no-store"));
      eq(mdPreSuffix.status, 200);
      ok(mdPreSuffix.contentType.includes("text/markdown"));
      eq(mdPreAccept.status, 200);
      ok(mdPreAccept.contentType.includes("text/markdown"));
      eq(apiPre.status, 200);
      eq(apiPre.body.authorized, false);
      eq(apiPre.body.can_cite, false);
      eq(apiPre.body.content, undefined);
      eq(apiPre.body.taskCheck.status, "outside");
      eq(apiPre.body.taskCheck.canCheckout, false);

      for (const payload of [
        htmlPre.text,
        mdPreSuffix.text,
        mdPreAccept.text,
        JSON.stringify(apiPre.body),
      ]) {
        ok(payload.includes(NEUTRAL_TITLE), "应展示中性题面");
        for (const forbidden of [
          SECRET_BODY,
          SECRET_LIMITS,
          SECRET_VERIFY,
          SECRET_EXCERPT,
        ]) {
          ok(!payload.includes(forbidden), "未核验通道不得泄露: " + forbidden);
        }
      }

      // Opening links / inspecting MUST NOT create any issues record
      const issuesBefore = await read((st) =>
        values(st.issues).filter((r) => r.owner === "ops" && r.claim === v1.id),
      );
      eq(issuesBefore.length, 0);

      // Attempting checkout with out-of-scope task (A·R8) MUST be refused with ZERO issues written
      const badCheckout = await http("ops", "checkout_knowledge", {
        task: wrongTask.id,
        id: v1.id,
      });
      eq(badCheckout.status, 200);
      eq(badCheckout.body.can_cite, false);
      eq(badCheckout.body.issue_id, null);
      ok(!JSON.stringify(badCheckout.body).includes(SECRET_BODY));
      const issuesAfterBad = await read((st) =>
        values(st.issues).filter((r) => r.owner === "ops" && r.claim === v1.id),
      );
      eq(issuesAfterBad.length, 0);

      // Stage 2: Explicit checkout on matching task (A·R7) records fixed version v1.id
      const goodCheckout = await http("ops", "checkout_knowledge", {
        task: rightTask,
        id: v1.id,
      });
      eq(goodCheckout.status, 200);
      eq(goodCheckout.body.can_cite, true);
      const issueId = goodCheckout.body.issue_id as string;
      ok(issueId);

      const recorded = await read((st) => st.issues[issueId]);
      eq(recorded.claim, v1.id);
      eq(recorded.task, rightTask);
      eq(recorded.owner, "ops");

      // Same Agent reads HTML (no JS needed!), Markdown, and API with issue_id -> all 3 match & include authorized 4-part content
      const htmlAuth = await fetchPage(
        `${revPath}?issue=${issueId}`,
        "ops",
        "text/html",
      );
      const mdAuth = await fetchPage(`${revPath}.md?issue=${issueId}`, "ops");
      const apiAuth = await http("ops", "inspect_knowledge", {
        series,
        rev: 1,
        issue: issueId,
      });
      eq(htmlAuth.status, 200);
      ok(!htmlAuth.text.includes("<script"));
      eq(mdAuth.status, 200);
      eq(apiAuth.status, 200);
      eq(apiAuth.body.authorized, true);
      eq(apiAuth.body.content.issueId, issueId);

      for (const payload of [htmlAuth.text, mdAuth.text]) {
        for (const required of [
          SECRET_BODY,
          SECRET_LIMITS,
          SECRET_VERIFY,
          SECRET_EXCERPT,
          "1. 结论与适用条件",
          "2. 状态与核验日期",
          "3. 操作与验收",
          "4. 依据与变更",
        ]) {
          ok(payload.includes(required), "获准同源视图应包含: " + required);
        }
      }

      // Another Agent (qa) stealing ops's issue_id MUST NOT receive body in any channel
      const stolenHtml = await fetchPage(
        `${revPath}?issue=${issueId}`,
        "qa",
        "text/html",
      );
      const stolenMd = await fetchPage(`${revPath}.md?issue=${issueId}`, "qa");
      const stolenApi = await http("qa", "inspect_knowledge", {
        series,
        rev: 1,
        issue: issueId,
      });
      eq(stolenApi.body.authorized, false);
      for (const payload of [
        stolenHtml.text,
        stolenMd.text,
        JSON.stringify(stolenApi.body),
      ]) {
        ok(!payload.includes(SECRET_BODY));
        ok(!payload.includes(SECRET_EXCERPT));
      }

      // Stage 3: Withdraw v1 -> old links & old issue_id CANNOT re-issue body across HTML/Markdown/API; impact locates ops-A-R7
      await a("lead", "review", {
        id: v1.id,
        decision: "withdraw",
        reason: "复测发现新版本已变更启动机制，撤回旧结论。",
      });

      const htmlAfterWithdraw = await fetchPage(
        `${revPath}?issue=${issueId}`,
        "ops",
        "text/html",
      );
      const mdAfterWithdraw = await fetchPage(
        `${revPath}.md?issue=${issueId}`,
        "ops",
      );
      const curAfterWithdraw = await fetchPage(
        `${curPath}.md?issue=${issueId}`,
        "ops",
      );
      const apiAfterWithdraw = await http("ops", "inspect_knowledge", {
        series,
        rev: 1,
        issue: issueId,
      });

      eq(apiAfterWithdraw.body.authorized, false);
      eq(apiAfterWithdraw.body.state, "withdrawn");
      ok(apiAfterWithdraw.body.statusLabel.includes("已撤回"));
      for (const payload of [
        htmlAfterWithdraw.text,
        mdAfterWithdraw.text,
        curAfterWithdraw.text,
        JSON.stringify(apiAfterWithdraw.body),
      ]) {
        ok(payload.includes("已撤回"));
        for (const forbidden of [
          SECRET_BODY,
          SECRET_LIMITS,
          SECRET_VERIFY,
          SECRET_EXCERPT,
        ]) {
          ok(!payload.includes(forbidden), "撤回后不得继续发放: " + forbidden);
        }
      }

      // Re-checkout after withdraw MUST fail
      const reCheckout = await http("ops", "checkout_knowledge", {
        task: rightTask,
        id: v1.id,
      });
      eq(reCheckout.body.can_cite, false);

      // Recorded task MUST remain traceable in impact with stopped status
      const impact = await http("ops", "impact");
      const hit = (impact.body.rows as Obj[]).find(
        (row) => row.id === issueId && row.task === rightTask,
      );
      ok(hit, "已登记取用任务必须可在 impact 中定位");
      eq(hit.claim, v1.id);
      eq(hit.status, "stopped");
    },
  );

  await check(
    "KP-002",
    "固定历史链接不自动跳转、跨版本凭证不互通、仅人工复核/作者可显式审计被替代版本",
    async () => {
      const BODY_V1 = "旧版第一版结论正文_SUP_V1";
      const BODY_V2 = "新版第二版结论正文_SUP_V2";
      const v1 = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: BODY_V1,
        limits: "R7 主渠道范围_V1",
        verify: "核实方法_V1",
        trigger: "发版后复查",
      });
      await a("lead", "review", {
        id: v1.id,
        decision: "approve",
        reason,
        neutralTitle: "退出上报口径核查",
        scenario: "版本验收",
      });
      const v1Issue = (
        await http("ops", "checkout_knowledge", { task: "ops-A-R7", id: v1.id })
      ).body.issue_id as string;

      // Publish & approve v2 in the same series -> v1 becomes superseded
      const v2 = await a("dev", "propose", {
        ...common,
        base: v1.id,
        refs: [e1],
        body: BODY_V2,
        limits: "R7 主渠道范围_V2",
        verify: "核实方法_V2",
        trigger: "发版后复查",
      });
      await a("lead", "review", {
        id: v2.id,
        decision: "approve",
        reason,
        neutralTitle: "退出上报口径核查",
        scenario: "版本验收",
      });
      eq(v2.series, v1.series);
      const series = v1.series as string;

      // Old revision URL MUST return 200 (NO 301/302 auto-redirect!), show superseded status + manual link to v2
      const oldHtml = await fetchPage(
        `/k/${series}/revisions/1`,
        "ops",
        "text/html",
      );
      eq(oldHtml.status, 200);
      eq(oldHtml.location, null);
      ok(oldHtml.text.includes("已被第 2 版替代"));
      ok(oldHtml.text.includes(`/k/${series}`));
      ok(oldHtml.text.includes(`/k/${series}/revisions/2`));
      ok(!oldHtml.text.includes(BODY_V1));
      ok(!oldHtml.text.includes(BODY_V2));

      // v1 old issue_id cannot unlock v1 (superseded) NOR v2 (/k/:series)
      const oldWithV1Issue = await http("ops", "inspect_knowledge", {
        series,
        rev: 1,
        issue: v1Issue,
      });
      eq(oldWithV1Issue.body.authorized, false);
      const curWithV1Issue = await http("ops", "inspect_knowledge", {
        series,
        issue: v1Issue,
      });
      eq(curWithV1Issue.body.authorized, false);
      ok(!JSON.stringify(curWithV1Issue.body).includes(BODY_V2));

      // v2 issue_id unlocks v2, but CANNOT cross-unlock v1
      const v2Issue = (
        await http("ops", "checkout_knowledge", { task: "ops-A-R7", id: v2.id })
      ).body.issue_id as string;
      const v2Md = await fetchPage(
        `/k/${series}/revisions/2.md?issue=${v2Issue}`,
        "ops",
      );
      eq(v2Md.status, 200);
      ok(v2Md.text.includes(BODY_V2));
      const crossV1 = await fetchPage(
        `/k/${series}/revisions/1.md?issue=${v2Issue}`,
        "ops",
      );
      eq(crossV1.status, 200);
      ok(!crossV1.text.includes(BODY_V1));
      ok(!crossV1.text.includes(BODY_V2));

      // Automated agent (even reviewer's leadbot) requesting ?audit=1 MUST NOT get superseded body
      const botAudit = await fetchPage(
        `/k/${series}/revisions/1.md?audit=1`,
        "leadbot",
      );
      eq(botAudit.status, 200);
      ok(!botAudit.text.includes(BODY_V1));

      // Human reviewer on web explicitly auditing superseded v1 CAN inspect auditArchive marked non-citable
      const humanAudit = await a("lead", "inspect_knowledge", {
        series,
        rev: 1,
        audit: true,
      });
      eq(humanAudit.authorized, false);
      eq(humanAudit.can_cite, false);
      eq(humanAudit.canAuditArchive, true);
      eq(humanAudit.auditArchive.body, BODY_V1);
      ok(humanAudit.auditArchive.notice.includes("仅供审计"));

      // Regular employee on web CANNOT audit superseded body
      const opsAudit = await a("ops", "inspect_knowledge", {
        series,
        rev: 1,
        audit: true,
      });
      eq(opsAudit.canAuditArchive, false);
      eq(opsAudit.auditArchive, undefined);
    },
  );

  await check(
    "KP-003",
    "未登录返回 401、无权产品方与受限原件外部客户端三通道均返回 404 零泄露",
    async () => {
      const restrictedEv = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "PRIV-01",
        revision: "1",
        run: "priv-run",
        locator: "受控环境日志",
        body: "受控环境敏感原文_RESTRICTED",
        restricted: true,
      });
      const claim = await a("dev", "propose", {
        ...common,
        refs: [restrictedEv.id],
        body: "受控正文绝不可对无权方或外部泄露",
        limits: "仅限受控内部环境",
        verify: "核对受控日志",
        trigger: "季度复查",
      });
      await a("lead", "review", {
        id: claim.id,
        decision: "approve",
        reason,
        neutralTitle: "受控环境日志异常排查",
        scenario: "内部排查",
      });
      const series = claim.series as string;

      // Unauthenticated HTML & Markdown -> 401
      const unauthHtml = await fetchPage(
        `/k/${series}`,
        undefined,
        "text/html",
      );
      const unauthMd = await fetchPage(`/k/${series}.md`);
      eq(unauthHtml.status, 401);
      eq(unauthMd.status, 401);
      ok(!unauthHtml.text.includes("受控环境日志异常排查"));
      ok(!unauthMd.text.includes("受控环境日志异常排查"));

      // Product-B-only user (other) -> 404 across all 3 channels
      const otherHtml = await fetchPage(`/k/${series}`, "other", "text/html");
      const otherMd = await fetchPage(`/k/${series}.md`, "other");
      const otherApi = await http("other", "inspect_knowledge", { series });
      eq(otherHtml.status, 404);
      eq(otherMd.status, 404);
      eq(otherApi.status, 404);
      ok(!otherHtml.text.includes("受控环境日志异常排查"));
      ok(!otherMd.text.includes("受控环境日志异常排查"));

      // External client on restricted claim -> 404 across all 3 channels
      const extHtml = await fetchPage(`/k/${series}`, "external", "text/html");
      const extMd = await fetchPage(`/k/${series}.md`, "external");
      const extApi = await http("external", "inspect_knowledge", { series });
      eq(extHtml.status, 404);
      eq(extMd.status, 404);
      eq(extApi.status, 404);
    },
  );

  await check(
    "KP-004",
    "浏览器端单条经验落地页、显式核验取用四段式展示与无 JS 服务端语义页截图验收",
    async () => {
      const BODY = "Windows 桌面端设置路径环境变量不能替代宿主查找 Node。";
      const EXCERPT = "宿主进程直接读取系统 PATH，不会先加载工具子进程配置。";
      const ev = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "WIN-HOOK-02",
        revision: "1",
        run: "win-run-2",
        locator: "桌面端启动追踪第 8 行",
        body: EXCERPT,
      });
      const v1 = await a("dev", "propose", {
        ...common,
        refs: [ev.id],
        body: BODY,
        limits: "仅限 Windows 桌面端 GUI 触发 Hook 场景",
        verify:
          "检查宿主启动环境后在桌面端实际触发一次 Hook，确认收到执行回执。",
        trigger: "宿主升级打包或更换启动脚本时复查",
        exceptions: "终端内直接手动跑脚本不受此限制",
      });
      await a("lead", "review", {
        id: v1.id,
        decision: "approve",
        reason,
        neutralTitle: "Windows 桌面端启动 Hook 时找不到 Node",
        scenario: "桌面端 Hook 启动排查",
      });

      const page = await s.login("ops");
      await page.goto(`${origin}/#k/${v1.series}/revisions/1`);
      const landing = page.getByTestId("knowledge-landing");
      await landing.waitFor({ timeout: 6000 });
      const landingText = await landing.innerText();
      ok(landingText.includes("Windows 桌面端启动 Hook 时找不到 Node"));
      ok(landingText.includes("未核验预览"));
      ok(!landingText.includes(BODY));
      ok(!landingText.includes(EXCERPT));
      eq(
        await page.getByRole("button", { name: /复制同源 Markdown/ }).count(),
        0,
      );
      await s.shot(page, "knowledge-landing");

      await page.setViewportSize({ width: 390, height: 844 });
      ok(!landingText.includes(v1.id));
      // Explicit checkout inside browser
      await page
        .getByRole("button", { name: /按当前任务核验取用/ })
        .first()
        .click();
      const checkout = page.getByTestId("checkout");
      await checkout.waitFor({ timeout: 6000 });
      await checkout.getByText(EXCERPT).waitFor({ timeout: 6000 });
      const title = checkout.getByRole("heading", { name: /本次可引用/ });
      ok(
        await title.evaluate(
          (el) =>
            el === document.activeElement &&
            el.getBoundingClientRect().top >= 0 &&
            el.getBoundingClientRect().bottom <= innerHeight,
        ),
      );
      ok(
        await checkout
          .getByRole("button", { name: "关联交付物" })
          .evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight),
      );
      const outText = await checkout.innerText();
      ok(!outText.includes(v1.id));
      ok(outText.includes("暂无独立复验反馈"));
      await s.shot(page, "knowledge-mobile-success");
      await page.setViewportSize({ width: 1440, height: 900 });
      ok(outText.includes("1. 结论与适用条件"));
      ok(outText.includes("2. 状态与核验日期"));
      ok(outText.includes("3. 操作与验收"));
      ok(outText.includes("4. 依据与变更"));
      ok(outText.includes(BODY));
      ok(
        (await checkout
          .getByRole("button", { name: /复制同源 Markdown/ })
          .count()) === 1,
      );
      await s.shot(page, "knowledge-checked-out");

      // Open the server-rendered semantic HTML page directly in the same browser session
      const ssrHref = await checkout
        .getByRole("link", { name: /直达 HTML/ })
        .getAttribute("href");
      ok(ssrHref && ssrHref.includes("?issue="));
      await page.goto(origin + ssrHref);
      const ssrText = await page.locator("body").innerText();
      ok(ssrText.includes(BODY));
      ok(ssrText.includes(EXCERPT));
      ok(ssrText.includes("1. 结论与适用条件"));
      await s.shot(page, "knowledge-ssr");
      await page.close();
    },
  );

  await check(
    "KP-005",
    "取用凭证随版本、任务和浏览历史失效，重新核验后只登记当前版",
    async () => {
      const publish = async (body: string, base?: string) => {
        const version = await a("dev", "propose", {
          ...common,
          ...(base ? { base } : {}),
          refs: [e1],
          body,
          limits: "限 R7 主渠道",
          verify: "核对退出上报日志",
          trigger: "发版后复查",
        });
        await a("lead", "review", {
          id: version.id,
          decision: "approve",
          reason,
          neutralTitle: "退出上报口径核查",
          scenario: "版本验收",
        });
        return version;
      };
      const v1 = await publish("历史结论_旧版退出口径");
      const body = "现行结论_新版退出口径";
      const v2 = await publish(body, v1.id);
      const page = await s.login("ops");
      const path = `${origin}/#k/${v2.series}/revisions/`;
      const landing = page.getByTestId("knowledge-landing");
      const checkout = page.getByTestId("checkout");
      const dialog = page.getByRole("dialog");
      const checkOutCurrent = async () => {
        await landing
          .getByRole("button", { name: /按当前任务核验取用/ })
          .click();
        await checkout.getByText(body, { exact: true }).waitFor();
        eq(page.url(), path + "2");
      };
      const noCheckout = async () => {
        eq(await checkout.count(), 0);
        eq(
          await page
            .getByRole("button", { name: /登记引用|关联交付物/ })
            .count(),
          0,
        );
        ok(!(await page.locator("body").innerText()).includes(body));
      };
      await page.goto(path + "2");
      await checkOutCurrent();

      // Leave the history request pending, then navigate back before it finishes.
      let release!: () => void;
      const paused = new Promise<void>((resolve) => {
        release = resolve;
      });
      const request = page.waitForRequest("**/api/inspect_knowledge");
      await page.route(
        "**/api/inspect_knowledge",
        async (route) => {
          await paused;
          await route.continue();
        },
        { times: 1 },
      );
      try {
        await checkout.getByRole("button", { name: /第 1 版/ }).click();
        eq((await request).postDataJSON().rev, 1);
        eq(page.url(), path + "1");
        await noCheckout();
        await page.goBack();
        await landing.getByText("第 2 版", { exact: true }).waitFor();
      } finally {
        release();
      }
      const late = await (await request).response();
      ok(late && late.ok());
      await late.finished();
      await noCheckout();
      await checkOutCurrent();
      await checkout.getByRole("button", { name: "关联交付物" }).click();
      await dialog.waitFor();
      await page.goForward();
      await page.getByTestId("history-top-warning").waitFor();
      eq(page.url(), path + "1");
      eq(await dialog.count(), 0);
      await noCheckout();
      await page.goBack();
      await landing.getByText("第 2 版", { exact: true }).waitFor();
      await noCheckout();
      await checkOutCurrent();
      await checkout.getByRole("button", { name: "收起" }).click();
      await landing.waitFor();
      await noCheckout();

      await checkOutCurrent();
      await page.getByRole("button", { name: "返回经验库" }).click();
      await page.waitForURL("**/#knowledge");
      await noCheckout();
      await page.goBack();
      await landing.waitFor();
      await noCheckout();
      await checkOutCurrent();
      const task = page.getByLabel("当前任务");
      await task.selectOption("ops-A-R8");
      await landing.waitFor();
      await noCheckout();
      await task.selectOption("ops-A-R7");
      await checkOutCurrent();
      const issued = () =>
        read((st) => values(st.issues).filter((r) => r.owner === "ops"));
      ok((await issued()).every((r) => !r.cited && r.artifacts.length === 0));
      await checkout.getByRole("button", { name: "登记引用" }).click();
      await page.getByText("已登记引用", { exact: true }).waitFor();
      await checkout.getByRole("button", { name: "关联交付物" }).click();
      await dialog.getByLabel(/报告编号/).fill("REPORT-REV-2");
      await dialog.getByRole("button", { name: "确认提交" }).click();
      await page.waitForURL("**/#impact");
      const cited = (await issued()).filter((r) => r.cited);
      eq(cited.length, 1);
      eq(cited[0].claim, v2.id);
      eq(cited[0].task, "ops-A-R7");
      eq(cited[0].artifacts[0].artifact, "REPORT-REV-2");
      await page.close();
    },
  );

  await check(
    "KP-006",
    "严格模式废弃口径后切回标签页撤下可引用卡片并说明需重新核对口径",
    async () => {
      const BODY = "按新客留存口径核对后，留存率按自然日切天计算。";
      const catalog = {
        product: "A",
        metricId: "kp.retention",
        version: "v1",
        unit: "ratio",
        formula: "retained / total",
        requiredRoles: [
          {
            role: "retained",
            allowedAggregations: ["count_distinct"],
            dedupKey: "user_id",
            filterDimensions: ["app"],
          },
          {
            role: "total",
            allowedAggregations: ["count_distinct"],
            dedupKey: "user_id",
            filterDimensions: ["app"],
          },
        ],
        requiredWindowDays: 7,
        reason,
        contractMode: "strict",
      };
      const contract = {
        metricRef: "kp.retention@v1",
        unit: "ratio",
        formula: "retained / total",
        inputs: [
          {
            role: "retained",
            aggregation: "count_distinct",
            dedupKey: "user_id",
            filters: { app: "wanba" },
          },
          {
            role: "total",
            aggregation: "count_distinct",
            dedupKey: "user_id",
            filters: { app: "wanba" },
          },
        ],
        window: { mature: true, observedDays: 7 },
      };
      eq((await a("lead", "configure_metric", catalog)).state, "active");
      const claim = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: BODY,
        metricContract: contract,
      });
      await a("lead", "review", {
        id: claim.id,
        decision: "approve",
        reason,
        neutralTitle: "新客留存口径核查",
        scenario: "留存口径验收",
      });

      const page = await s.login("ops");
      const landing = page.getByTestId("knowledge-landing");
      const checkout = page.getByTestId("checkout");
      await page.goto(`${origin}/#k/${claim.series}/revisions/1`);
      await page.getByLabel("当前任务").selectOption("ops-A-R7");
      await landing.waitFor({ timeout: 6000 });
      await landing.getByRole("button", { name: /按当前任务核验取用/ }).click();
      await checkout.getByRole("heading", { name: /本次可引用/ }).waitFor();
      await checkout.getByText(BODY, { exact: true }).waitFor();
      eq(
        await checkout
          .getByRole("button", { name: /登记引用|关联交付物/ })
          .count(),
        2,
      );
      await s.shot(page, "metric-checked-out");

      // 管理员把同一口径版本标为废弃并启用严格校验：经验、权限和任务都不变。
      await a("lead", "configure_metric", {
        ...catalog,
        deprecated: true,
        contractMode: "strict",
      });
      const response = page.waitForResponse((r) =>
        r.url().endsWith("/api/revalidate"),
      );
      await page.evaluate(() =>
        document.dispatchEvent(new Event("visibilitychange")),
      );
      eq((await response).status(), 200);
      await page.getByRole("alert").first().waitFor({ timeout: 6000 });
      // 成功卡与原有提交按钮必须消失，正文不再展示
      eq(await checkout.count(), 0);
      eq(
        await page.getByRole("button", { name: /登记引用|关联交付物/ }).count(),
        0,
      );
      const text = await page.locator("body").innerText();
      ok(!text.includes("本次可引用"));
      ok(!text.includes(BODY));
      const alert = await page.getByRole("alert").first().innerText();
      ok(alert.includes("口径"));
      ok(/核对口径|重新取用|重新核验/.test(alert));
      await landing.waitFor({ timeout: 6000 });
      await s.shot(page, "metric-deprecated-landing");

      // 落地页同步给出严格模式口径提示，取用入口保持禁用
      const landingText = await landing.innerText();
      ok(landingText.includes("指标契约在严格模式下存在冲突或未登记版本"));
      ok(
        await landing
          .getByRole("button", { name: /按当前任务核验取用/ })
          .isDisabled(),
      );
      await page.close();
    },
  );
  await check("KP-007", "查询范围隔离、失败重试与公共库续页", async () => {
    const r8 = await a("ops", "create_task", {
      title: "R8 查询切换",
      product: "A",
      release: "R8",
    });
    const page = await s.login("ops");
    const task = page.getByLabel("当前任务", { exact: true });
    const list = page.locator(".knowledgeList");
    const busy = page.locator(".progress");
    const input = page.getByRole("textbox", { name: "搜索", exact: true });
    const retry = page
      .getByRole("alert")
      .getByRole("button", { name: "重试", exact: true });
    const more = page.getByTestId("commons-load-more");
    const row = (body: string) => ({
      id: body + "@1",
      series: body,
      body,
      product: "A",
      release: "R7",
      kind: "method",
      depts: [],
      directRead: true,
      usable: true,
    });
    const cards = Array.from({ length: 21 }, (_, i) =>
      row("公共条目" + (i + 1)),
    );
    const search = "**/api/search_knowledge",
      browse = "**/api/search_commons";
    async function hold(path: string, action: () => Promise<unknown>) {
      let send!: (reply: { json: unknown; status: number }) => void;
      const reply = new Promise<{ json: unknown; status: number }>(
        (resolve) => {
          send = resolve;
        },
      );
      await page.route(
        path,
        async (route) => {
          await route.fulfill(await reply);
        },
        { times: 1 },
      );
      const pending = page.waitForRequest(path);
      await action();
      const req = await pending;
      return {
        body: req.postDataJSON(),
        async finish(json: unknown, status = 200) {
          send({ json, status });
          await (await req.response())!.finished();
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );
        },
      };
    }
    try {
      const initial = await hold(search, () =>
        page.goto(origin + "/#knowledge"),
      );
      await initial.finish([]);
      await busy.waitFor({ state: "hidden" });
      const first = await hold(search, () => task.selectOption("ops-A-R7"));
      await first.finish({ items: [row("旧版本")], hint: "旧提示" });
      await list.getByText("旧版本").waitFor();
      const changed = await hold(search, () => task.selectOption(r8.id));
      eq(changed.body.task, r8.id);
      eq(
        await list.getByRole("button", { name: /复制要点|核验取用/ }).count(),
        0,
      );
      eq(await page.getByText("旧提示").count(), 0);
      await changed.finish({ message: "新范围不可用" }, 503);
      await retry.waitFor();
      eq(await list.locator("li").count(), 0);
      await input.fill("草稿");
      const again = await hold(search, () => retry.click());
      assert.deepEqual(again.body, changed.body);
      await again.finish([row("新版本")]);
      await list.getByText("新版本").waitFor();
      await input.fill("提交词");
      const slow = await hold(search, () => input.press("Enter"));
      const filtered = await hold(search, () =>
        page.getByLabel("全部状态", { exact: true }).selectOption("active"),
      );
      eq(filtered.body.status, "active");
      await filtered.finish([row("筛选结果")]);
      await list.getByText("筛选结果").waitFor();
      await slow.finish([row("过期结果")]);
      eq(await list.getByText("筛选结果").count(), 1);
      const old = await hold(search, () => input.press("Enter"));
      const latest = await hold(search, () => input.press("Enter"));
      await old.finish({ message: "过期失败" }, 503);
      eq(await page.getByRole("alert").count(), 0);
      eq(await busy.count(), 1);
      await latest.finish([row("最新结果")]);
      await busy.waitFor({ state: "hidden" });
      const open = async () => {
        const firstPage = await hold(browse, () =>
          page.getByTestId("knowledge-commons-source").click(),
        );
        eq(firstPage.body.query, "提交词");
        await firstPage.finish({
          items: cards.slice(0, 20),
          nextCursor: "next",
        });
        await more.waitFor();
        return firstPage.body;
      };
      await open();
      const late = await hold(browse, () => more.click());
      const back = await hold(search, () =>
        page.getByTestId("knowledge-task-source").click(),
      );
      await back.finish([row("任务唯一结果")]);
      await list.getByText("任务唯一结果").waitFor();
      await late.finish({ items: cards.slice(20), nextCursor: null });
      eq(await list.locator("li").count(), 1);
      const submitted = await open();
      await input.fill("未提交");
      const second = await hold(browse, () => more.click());
      assert.deepEqual(second.body, { ...submitted, cursor: "next" });
      await second.finish({ message: "续页不可用" }, 503);
      await retry.waitFor();
      eq(await list.locator("li").count(), 20);
      const resumed = await hold(browse, () => retry.click());
      assert.deepEqual(resumed.body, second.body);
      await resumed.finish([cards[19], cards[20], cards[20]]);
      await page.getByText("已到最后一页").waitFor();
      assert.deepEqual(
        await list.locator("h3").allTextContents(),
        cards.map((x) => x.body),
      );
      // The seed topic belongs to A/R7. Only public topics use cursor paging.
      const commonsTask = await a("ops", "create_task", {
        product: "ENG-COMMON",
        release: "通用",
        title: "公共经验续页测试",
      });
      const commonsTopic = await a("ops", "ask", {
        task: commonsTask.id,
        title: "如何确认构建脚本在新环境中的测试结果？",
        body: "需要核对测试环境、命令以及执行结果，如何保留可复现记录？",
        depts: [s.base.people.ops.dept],
        functions: ["测试与调试"],
        subtopic: "测试与调试",
      });
      await page.goto(origin + "/#topics?topic=" + commonsTopic.id);
      const linked = await hold(browse, () =>
        page.getByRole("button", { name: "查看关联经验" }).click(),
      );
      eq(linked.body.topic, commonsTopic.id);
      await linked.finish({ items: [row("原议题")], nextCursor: "topic-page" });
      const continuation = await hold(browse, () => more.click());
      assert.deepEqual(continuation.body, {
        ...linked.body,
        cursor: "topic-page",
      });
      const clear = await hold(browse, () =>
        page.getByRole("button", { name: "清除议题筛选" }).click(),
      );
      eq(clear.body.topic, undefined);
      await continuation.finish({
        items: [row("旧议题")],
        nextCursor: "stale",
      });
      eq(await busy.count(), 1);
      await clear.finish([row("全部议题")]);
      await list.getByText("全部议题").waitFor();
      eq(await more.count(), 0);
      eq(await busy.count(), 0);
    } finally {
      await page.close();
    }
  });
  await check(
    "KP-008",
    "经验列表来源、任务与已提交筛选进入路由：刷新、前进后退与详情返回恢复同一请求条件",
    async () => {
      const r8Task = "ops-A-R8";
      const page = await s.login("ops");
      const list = page.locator(".knowledgeList");
      const search = "**/api/search_knowledge";
      const input = page.getByRole("textbox", { name: "搜索", exact: true });
      const task = page.getByLabel("当前任务", { exact: true });
      const status = page.getByLabel("全部状态", { exact: true });
      const busy = page.locator(".progress");
      const hashState = () => {
        const hash = new URL(page.url()).hash;
        return { hash, params: new URLSearchParams(hash.split("?")[1] || "") };
      };
      const row = (body: string) => ({
        id: body + "@1",
        series: body,
        body,
        product: "A",
        release: "R8",
        kind: "method",
        depts: [],
        directRead: true,
        usable: true,
      });
      async function hold(path: string, action: () => Promise<unknown>) {
        let send!: (reply: { json: unknown; status: number }) => void;
        const reply = new Promise<{ json: unknown; status: number }>(
          (resolve) => {
            send = resolve;
          },
        );
        await page.route(
          path,
          async (route) => {
            await route.fulfill(await reply);
          },
          { times: 1 },
        );
        const pending = page.waitForRequest(path);
        await action();
        const req = await pending;
        return {
          body: req.postDataJSON(),
          async finish(json: unknown, code = 200) {
            send({ json, status: code });
            await (await req.response())!.finished();
            await page.evaluate(
              () =>
                new Promise<void>((resolve) =>
                  requestAnimationFrame(() =>
                    requestAnimationFrame(() => resolve()),
                  ),
                ),
            );
          },
        };
      }
      try {
        const initial = await hold(search, () =>
          page.goto(origin + "/#knowledge"),
        );
        await initial.finish([]);
        await busy.waitFor({ state: "hidden" });
        eq(hashState().hash, "#knowledge", "空参数经验库入口保持默认");

        const switched = await hold(search, () => task.selectOption(r8Task));
        eq(switched.body.task, r8Task);
        eq(hashState().params.get("task"), r8Task, "非默认任务写入路由");
        eq(
          hashState().params.get("source"),
          null,
          "任务来源不额外写 source 参数",
        );
        eq(await list.locator("li").count(), 0, "切换任务先清空旧结果");
        await switched.finish([row("R8 旧结果")]);
        await list.getByText("R8 旧结果").waitFor();

        const filtered = await hold(search, () =>
          status.selectOption("active"),
        );
        eq(filtered.body.task, r8Task);
        eq(filtered.body.status, "active");
        eq(hashState().params.get("status"), "active");
        eq(hashState().params.get("task"), r8Task);
        await filtered.finish([row("筛选甲")]);
        await list.getByText("筛选甲").waitFor();

        await input.fill("未提交草稿");
        assert.ok(
          !decodeURIComponent(hashState().hash).includes("未提交草稿"),
          "未提交输入不写入经验列表路由",
        );
        eq(hashState().params.get("q"), null);

        let reloadedBody: any;
        await page.route(
          search,
          async (route) => {
            reloadedBody = route.request().postDataJSON();
            await route.fulfill({ json: [row("刷新结果")] });
          },
          { times: 1 },
        );
        await page.reload();
        await page
          .getByTestId("knowledge-task-source")
          .waitFor({ timeout: 15000 });
        await list.getByText("刷新结果").waitFor({ timeout: 15000 });
        await busy.waitFor({ state: "hidden" });
        eq(reloadedBody.task, r8Task);
        eq(reloadedBody.status, "active");
        eq(reloadedBody.query, undefined);
        eq(hashState().params.get("task"), r8Task);
        eq(hashState().params.get("status"), "active");
        eq(hashState().params.get("q"), null);
        eq(await task.inputValue(), r8Task, "刷新后任务定位一致");
        eq(await status.inputValue(), "active", "刷新后已提交筛选一致");
        eq(await input.inputValue(), "", "刷新后丢弃未提交草稿输入");

        await input.fill("检索乙");
        const searched = await hold(search, () => input.press("Enter"));
        await searched.finish([row("检索乙")]);
        await list.getByText("检索乙").waitFor({ timeout: 10000 });
        eq(hashState().params.get("q"), "检索乙", "已提交关键词写入路由");
        eq(hashState().params.get("status"), "active");
        eq(hashState().params.get("task"), r8Task);
        await input.fill("未提交草稿改");
        assert.ok(
          !decodeURIComponent(hashState().hash).includes("未提交草稿改"),
          "再次输入未提交草稿仍不改变已提交路由",
        );
        eq(hashState().params.get("q"), "检索乙");

        // 深链（复制链接）与站内历史：真实数据 + 详情返回
        const bodies: any[] = [];
        page.on("request", (r) => {
          if (r.url().endsWith("/api/search_knowledge"))
            bodies.push(r.postDataJSON());
        });
        await page.goto(
          origin + "/#knowledge?task=" + r8Task + "&status=active",
        );
        const claimSubject = "新版退出事件复测";
        await list.getByText(claimSubject).waitFor({ timeout: 15000 });
        await busy.waitFor({ state: "hidden" });
        eq(bodies[bodies.length - 1].task, r8Task);
        eq(bodies[bodies.length - 1].status, "active");
        eq(hashState().params.get("task"), r8Task);
        eq(hashState().params.get("status"), "active");
        eq(await task.inputValue(), r8Task);
        eq(await status.inputValue(), "active");

        const detailButton = list
          .locator("li", { hasText: claimSubject })
          .first()
          .getByRole("button", { name: /范围与状态|查看详情/ });
        await detailButton.click();
        await page.getByTestId("knowledge-landing").waitFor({ timeout: 15000 });
        assert.ok(page.url().includes("#k/"), "列表进入详情走固定版链接");
        const listHash = "#knowledge?task=" + r8Task + "&status=active";
        await page.getByRole("button", { name: "返回经验库" }).click();
        await page.waitForFunction(
          (expect) => location.hash === expect,
          listHash,
          { timeout: 10000 },
        );
        await list.getByText(claimSubject).waitFor({ timeout: 15000 });
        await busy.waitFor({ state: "hidden" });
        eq(await page.getByTestId("knowledge-landing").count(), 0);
        eq(await task.inputValue(), r8Task, "详情返回恢复任务");
        eq(await status.inputValue(), "active", "详情返回恢复已提交筛选");
        const afterBack = bodies[bodies.length - 1];
        eq(afterBack.task, r8Task);
        eq(afterBack.status, "active");

        await page.goForward();
        await page.getByTestId("knowledge-landing").waitFor({ timeout: 15000 });
        assert.ok(page.url().includes("#k/"), "浏览器前进回到详情");
        await page.goBack();
        await page.waitForFunction(
          (expect) => location.hash === expect,
          listHash,
          { timeout: 10000 },
        );
        await list.getByText(claimSubject).waitFor({ timeout: 15000 });
        await busy.waitFor({ state: "hidden" });
        eq(await task.inputValue(), r8Task);
        eq(await status.inputValue(), "active");
        const hash = decodeURIComponent(hashState().hash);
        assert.ok(
          !hash.includes("WB-") && !hash.includes("未提交"),
          "链接不得包含凭证、私稿或正文",
        );
      } finally {
        await page.close();
      }
    },
  );
  await check(
    "KP-009",
    "经验列表深链按当前账号复核任务与议题：跨账号、任务失配与非公开关联缺失都不静默换列表",
    async () => {
      const opsPerson: any = s.base.people.ops;
      const created = await a("ops", "ask", {
        task: "ops-A-R7",
        title: "深链议题定位：退出事件口径复核范围",
        body: "核对深链恢复按议题筛选经验时，是否需要重新确认任务与可见范围。",
        depts: [opsPerson.dept],
        functions: [opsPerson.expert[0]],
      });
      const topicId = created.id as string;
      const topicTitle = "深链议题定位：退出事件口径复核范围";
      const state = (p: any) => {
        const hash = new URL(p.url()).hash;
        return { hash, params: new URLSearchParams(hash.split("?")[1] || "") };
      };
      const invited = await s.read((st) =>
        Object.values(st.invites)
          .filter((i: any) => i.topic === topicId)
          .map((i: any) => i.owner as string),
      );
      const peer = (["dev", "analyst", "qa"] as const).find(
        (u) => !invited.includes(u),
      );
      assert.ok(peer, "需要未被议题邀请的同产品账号验证跨账号不可访问");
      const peerTask = peer + "-A-R7";
      const opsPage = await s.login("ops");
      const qaPage = await s.login(peer);
      const localPage = await s.login("ops");
      try {
        // 任务失配：任务存在但产品/版本与议题不一致，只提示选择匹配任务，不发无关请求
        const mismatchBodies: any[] = [];
        opsPage.on("request", (r) => {
          if (r.url().endsWith("/api/search_knowledge"))
            mismatchBodies.push(r.postDataJSON());
        });
        await opsPage.goto(
          s.origin +
            "/#knowledge?source=task&ktopic=" +
            encodeURIComponent(topicId) +
            "&task=ops-A-R8",
        );
        await opsPage
          .getByText(/请选择与议题匹配的任务/)
          .waitFor({ timeout: 15000 });
        await opsPage.locator(".progress").waitFor({ state: "hidden" });
        eq(mismatchBodies.length, 0, "任务失配时不得发出无关列表请求");
        eq(await opsPage.locator(".knowledgeList > li").count(), 0);
        eq(state(opsPage).params.get("ktopic"), topicId);
        eq(state(opsPage).params.get("task"), "ops-A-R8");

        // 选择匹配任务后按议题请求；刷新仍按同一任务与议题恢复
        await opsPage
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R7");
        await opsPage
          .locator('[data-testid="knowledge-topic-filter"]')
          .filter({ hasText: topicTitle })
          .waitFor({ timeout: 15000 });
        await opsPage.locator(".progress").waitFor({ state: "hidden" });
        const matched = mismatchBodies[mismatchBodies.length - 1];
        eq(matched.task, "ops-A-R7");
        eq(matched.topic, topicId);
        eq(state(opsPage).params.get("task"), "ops-A-R7");
        eq(state(opsPage).params.get("ktopic"), topicId);

        const reloadBodies: any[] = [];
        opsPage.on("request", (r) => {
          if (r.url().endsWith("/api/search_knowledge"))
            reloadBodies.push(r.postDataJSON());
        });
        await opsPage.reload();
        await opsPage
          .locator('[data-testid="knowledge-topic-filter"]')
          .filter({ hasText: topicTitle })
          .waitFor({ timeout: 15000 });
        await opsPage.locator(".progress").waitFor({ state: "hidden" });
        const reloaded = reloadBodies[reloadBodies.length - 1];
        eq(reloaded.task, "ops-A-R7");
        eq(reloaded.topic, topicId);
        eq(state(opsPage).params.get("task"), "ops-A-R7");

        // 跨账号：原任务不可用 -> 提示选择匹配任务，不自动换成对方默认任务列表
        const qaBodies: any[] = [];
        qaPage.on("request", (r) => {
          if (r.url().endsWith("/api/search_knowledge"))
            qaBodies.push(r.postDataJSON());
        });
        await qaPage.goto(
          s.origin +
            "/#knowledge?source=task&ktopic=" +
            encodeURIComponent(topicId) +
            "&task=ops-A-R7",
        );
        await qaPage
          .getByTestId("knowledge-route-notice")
          .filter({ hasText: /原任务不可用/ })
          .waitFor({ timeout: 15000 });
        await qaPage.locator(".progress").waitFor({ state: "hidden" });
        eq(qaBodies.length, 0, "原任务不可用时不得静默改用当前账号默认任务");
        eq(await qaPage.locator(".knowledgeList > li").count(), 0);

        // 对方选择自己同产品/版本的任务：议题对对方处于盲审时暂停按议题筛选，不扩大范围
        await s.change((st: any) => {
          st.topics[topicId].important = true;
          st.invites["blind96-" + peer] = {
            id: "blind96-" + peer,
            topic: topicId,
            owner: peer,
            answered: false,
          };
        });
        await qaPage
          .getByLabel("当前任务", { exact: true })
          .selectOption(peerTask);
        await qaPage
          .getByTestId("knowledge-route-notice")
          .filter({ hasText: /需先完成独立初判/ })
          .waitFor({ timeout: 15000 });
        await qaPage.locator(".progress").waitFor({ state: "hidden" });
        eq(qaBodies.length, 0, "盲审议题暂停取数，不得退化成无关列表");
        eq(await qaPage.locator(".knowledgeList > li").count(), 0);
        await qaPage
          .getByTestId("knowledge-route-notice")
          .getByRole("button", { name: "重置为默认经验库" })
          .click();
        await qaPage
          .locator(".knowledgeList > li")
          .first()
          .waitFor({ timeout: 15000 });
        await qaPage.locator(".progress").waitFor({ state: "hidden" });
        eq(state(qaPage).hash, "#knowledge", "明确重置才回到无参数默认列表");
        eq(
          await qaPage.getByTestId("knowledge-route-notice").count(),
          0,
          "重置后清除安全提示",
        );

        // 议题不可访问（不存在/已撤回）：不发起无关列表请求，给出明确重置
        await opsPage.goto(
          s.origin +
            "/#knowledge?source=task&ktopic=Q-missing-topic-96&task=ops-A-R7",
        );
        await opsPage
          .getByTestId("knowledge-route-notice")
          .filter({ hasText: /关联议题不可访问或已变化/ })
          .waitFor({ timeout: 15000 });
        await opsPage.locator(".progress").waitFor({ state: "hidden" });
        eq(
          mismatchBodies[mismatchBodies.length - 1].topic,
          topicId,
          "不可访问议题不得退化成无关列表请求",
        );
        eq(await opsPage.locator(".knowledgeList > li").count(), 0);

        // 非公开关联：链接只写本地标记，不写议题 id；缺少原账号本地上下文时提示重选且不取数
        const localBodies: any[] = [];
        localPage.on("request", (r) => {
          if (r.url().endsWith("/api/search_knowledge"))
            localBodies.push(r.postDataJSON());
        });
        await localPage.goto(
          s.origin + "/#knowledge?source=task&ktopic=local&task=ops-A-R7",
        );
        await localPage
          .getByTestId("knowledge-route-notice")
          .filter({ hasText: /仅限原账号/ })
          .waitFor({ timeout: 15000 });
        await localPage.locator(".progress").waitFor({ state: "hidden" });
        eq(localBodies.length, 0, "缺少原账号本地上下文时不得扩大检索范围");
        eq(await localPage.locator(".knowledgeList > li").count(), 0);
        assert.ok(
          !decodeURIComponent(state(localPage).hash).includes(topicId),
          "非公开议题关联链路不得写出议题 id",
        );
        eq(state(localPage).params.get("ktopic"), "local");

        // 原账号本地受控历史存在时按同一逻辑恢复，并仍与服务端议题校验一致
        await localPage.evaluate(
          (value) => sessionStorage.setItem("wb-knowledge-local-topic", value),
          JSON.stringify({
            uid: "ops",
            id: topicId,
            title: topicTitle,
            product: "A",
            release: "R7",
          }),
        );
        await localPage.reload();
        await localPage
          .locator('[data-testid="knowledge-topic-filter"]')
          .filter({ hasText: topicTitle })
          .waitFor({ timeout: 15000 });
        await localPage.locator(".progress").waitFor({ state: "hidden" });
        const restored = localBodies[localBodies.length - 1];
        eq(restored.task, "ops-A-R7");
        eq(restored.topic, topicId);
        eq(await localPage.getByTestId("knowledge-route-notice").count(), 0);
      } finally {
        await opsPage.close();
        await qaPage.close();
        await localPage.close();
      }
    },
  );
  await check(
    "KP-010",
    "交付前引用检查与固化版页面一致：可用/失效结论一致、授权内链接可打开、未登记与不可见零泄露",
    async () => {
      const task = "ops-A-R7";
      const seedClaim = seedData.claim as string;
      const cite = async (
        claimId: string,
        artifact: string,
        version: string,
      ) => {
        const r = await a("ops", "checkout_knowledge", { task, id: claimId });
        eq(r.can_cite, true);
        await a("ops", "cite", { task, id: r.issue_id });
        await a("ops", "bind_artifact", {
          task,
          id: r.issue_id,
          artifact,
          version,
        });
        return r.issue_id as string;
      };
      const SECRET_BODY = "私有交付结论正文不得外泄_PAGES";
      const SECRET_TITLE = "私有交付核对标题_PAGES";
      const ev = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "PAGES-1",
        revision: "1",
        run: "run-pages-1",
        locator: "页面核对记录第一行",
        body: "页面核对原始记录。",
      });
      const proposal = await a("dev", "propose", {
        ...common,
        refs: [ev.id],
        body: SECRET_BODY,
      });
      await a("lead", "review", {
        id: proposal.id,
        decision: "approve",
        reason,
        neutralTitle: SECRET_TITLE,
        scenario: "交付前页面核对",
      });
      const secretClaim = proposal.id as string;
      // 可用：种子已批准经验；已撤回：新批准后绑定再撤回；不可见：限定到本人不在的组
      const iUsable = await cite(seedClaim, "PAGES", "v1");
      const evGone = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "PAGES-2",
        revision: "1",
        run: "run-pages-2",
        locator: "页面核对记录第二行",
        body: "页面核对第二份原始记录。",
      });
      const gone = await a("dev", "propose", {
        ...common,
        refs: [evGone.id],
        body: "页面核对第二份结论主体需要独立核对后才能引用。",
      });
      await a("lead", "review", {
        id: gone.id,
        decision: "approve",
        reason,
        neutralTitle: "页面核对第二份标题",
        scenario: "交付前页面核对",
      });
      const goneClaim = gone.id as string;
      const iGone = await cite(goneClaim, "PAGES", "v1");
      const iSecret = await cite(secretClaim, "PAGES", "v1");
      await a("lead", "review", {
        id: goneClaim,
        decision: "withdraw",
        reason: "复测发现口径已变化，撤回该版本。",
      });
      await s.change((st: any) => {
        st.claims[secretClaim].group = "测试组";
      });
      const res = await a("ops", "delivery_check", {
        artifact: "PAGES",
        version: "v1",
      });
      const items = Object.fromEntries(res.items.map((x: Obj) => [x.issue, x]));
      eq(res.registered, 2);
      eq(res.items.length, 2);
      eq(items[iUsable].state, "usable");
      eq(items[iGone].state, "invalid");
      eq(items[iSecret], undefined);
      const resText = JSON.stringify(res);
      for (const secret of [secretClaim, SECRET_BODY, SECRET_TITLE, iSecret])
        ok(!resText.includes(secret), "交付检查泄露：" + secret);
      const versionOf = (id: string) => {
        const m = /^(.+)@v(\d+)$/.exec(id)!;
        return { series: m[1], rev: Number(m[2]) };
      };
      // 固化版页面/接口结论一致，且链接为授权内版本地址
      const pageOf = async (id: string, row: Obj) => {
        const { series, rev } = versionOf(id);
        eq(row.link, "#k/" + encodeURIComponent(series) + "/revisions/" + rev);
        const view = await http("ops", "inspect_knowledge", {
          series,
          rev,
          task,
        });
        eq(view.status, 200);
        eq(view.body.usable, row.state === "usable");
        return view.body;
      };
      const usableView = await pageOf(seedClaim, items[iUsable]);
      eq(usableView.usable, true);
      eq(usableView.taskCheck?.canCheckout, true);
      const goneView = await pageOf(goneClaim, items[iGone]);
      eq(goneView.usable, false);
      ok(/已撤回/.test(goneView.statusLabel), goneView.statusLabel);
      // 清单里的 link 可打开对应固化版
      const opened = await fetchPage(
        "/" + items[iUsable].link.slice(1) + "?format=json",
        "ops",
      );
      eq(opened.status, 200);
      eq(JSON.parse(opened.text).id, seedClaim);
      const openedGone = await fetchPage(
        "/" + items[iGone].link.slice(1) + "?format=json",
        "ops",
      );
      eq(openedGone.status, 200);
      eq(JSON.parse(openedGone.text).usable, false);
      // 不可见记录在页面与接口都不泄露标题与正文
      const secretSeries = versionOf(secretClaim).series;
      const hiddenPage = await fetchPage(
        "/k/" + encodeURIComponent(secretSeries) + "/revisions/1?format=json",
        "ops",
      );
      eq(hiddenPage.status, 404);
      ok(!hiddenPage.text.includes(SECRET_BODY));
      ok(!hiddenPage.text.includes(SECRET_TITLE));
      const hiddenApi = await http("ops", "inspect_knowledge", {
        series: secretSeries,
        rev: 1,
        task,
      });
      eq(hiddenApi.status, 404);
      ok(!JSON.stringify(hiddenApi.body).includes(SECRET_BODY));
      // 作用域是本人记录：他人检查同一报告得到与未登记同形的空结果
      const lead = await a("lead", "delivery_check", {
        artifact: "PAGES",
        version: "v1",
      });
      eq(lead.registered, 0);
      eq(lead.items.length, 0);
      eq(lead.allUsable, false);
      const unknown = await a("ops", "delivery_check", {
        artifact: "PAGES-未登记",
        version: "v1",
      });
      eq(unknown.registered, 0);
      eq(unknown.items.length, 0);
      eq(unknown.allUsable, false);
      const shape = (x: Obj) => ({ ...x, checkedAt: 0, report: null });
      eq(JSON.stringify(shape(lead)), JSON.stringify(shape(unknown)));
      // 列表模式只列出本人可见的已登记报告
      const list = await a("ops", "delivery_check", {});
      const report = list.reports.find(
        (x: Obj) => x.artifact === "PAGES" && x.version === "v1",
      );
      ok(report.registered === 2 && report.needsAction === 1);
      ok(!JSON.stringify(list).includes(secretClaim));
      ok(!JSON.stringify(list).includes(SECRET_TITLE));
    },
  );

  const seriesOf = (claimId: string) => {
    const m = /^(.+)@v(\d+)$/.exec(claimId);
    return m ? m[1] : claimId;
  };
  const makeApproved = async (
    tag: string,
    bodyText: string,
    neutralTitle = "收藏核对方法",
  ) => {
    const ev = await a("dev", "evidence", {
      task: "dev-A-R7",
      source: "FAV-" + tag,
      revision: "1",
      run: "run-fav-" + tag,
      locator: "收藏测试来源记录",
      body: "收藏测试原始依据 " + tag,
    });
    const p = await a("dev", "propose", {
      ...common,
      refs: [ev.id],
      body: bodyText,
      limits: "仅限收藏回归核对范围",
      verify: "逐项核对版本与来源状态",
    });
    await a("lead", "review", {
      id: p.id,
      decision: "approve",
      reason,
      neutralTitle,
      scenario: "收藏版本状态核对",
    });
    return {
      id: p.id as string,
      series: seriesOf(p.id as string),
      evId: ev.id as string,
    };
  };

  await check(
    "KP-011",
    "收藏幂等与跨设备唯一性、请求重放与冲突、取消后凭证与引用保留",
    async () => {
      const seedSeries = seriesOf(seedData.claim as string);
      const ev = await a("dev", "evidence", {
        task: "dev-A-R7",
        source: "FAV-LIGHT-SRC",
        revision: "1",
        run: "run-fav-light",
        locator: "轻量分享依据",
        body: "轻量公共分享来源记录",
      });
      await s.change((st: any) => {
        st.policies["GAME-DEV"].shareMode = "light";
        const base = structuredClone(st.claims[seedData.claim]);
        put(st, "claims", {
          ...base,
          id: "FAV-KP-LIGHT-1@v1",
          series: "FAV-KP-LIGHT-1",
          version: 1,
          product: "GAME-DEV",
          release: "Unity",
          kind: "method",
          state: "shared",
          spaceKind: "commons",
          subtopic: "引擎工具链",
          reviewedBy: undefined,
          refs: [ev.id],
          parents: [],
          mentions: [],
          rebuts: [],
          body: "轻量模式公共个人分享正文",
          neutralTitle: "轻量公共分享方法",
        });
      });

      // Task-free favorites on a light personal share and a reviewed business claim.
      const lightSave = await a("ops", "save_favorite", {
        series: "FAV-KP-LIGHT-1",
        enabled: true,
      });
      eq(lightSave.duplicate, false);
      eq(lightSave.savedVersion, 1);
      const first = await a("ops", "save_favorite", {
        series: seedSeries,
        enabled: true,
      });
      eq(first.duplicate, false);

      // Repeated save with fresh request and cross-device reads stay unique.
      const dup = await a("ops", "save_favorite", {
        series: seedSeries,
        enabled: true,
      });
      eq(dup.duplicate, true);
      eq(dup.id, first.id);
      eq(dup.savedVersion, first.savedVersion);
      const devA: any = await a("ops", "list_favorites", {});
      const devB: any = await a("ops", "list_favorites", {
        limit: 20,
        offset: 0,
      });
      eq(devA.total, 2);
      eq(devB.total, 2);
      eq(devA.items.length, 2);
      const seedItem = devA.items.find((x: Obj) => x.series === seedSeries);
      eq(seedItem.savedVersion, first.savedVersion);
      eq(seedItem.createdAt, first.createdAt ?? seedItem.createdAt);
      const storedRec = await s.read(
        (st: any) => st.favorites[first.id as string],
      );
      eq(
        storedRec.createdAt,
        devB.items.find((x: Obj) => x.series === seedSeries).createdAt,
      );

      // Same request + same body replays receipt without extra writes.
      const req = "kp011-save-same-req";
      const beforeCounts = await s.read((st: any) => ({
        fav: Object.keys(st.favorites).length,
        ops: Object.keys(st.ops).length,
        audit: Object.keys(st.audit).length,
      }));
      const r1 = await a("ops", "save_favorite", {
        series: "FAV-KP-LIGHT-1",
        enabled: false,
        request: req,
      });
      const afterFirst = await s.read((st: any) => ({
        fav: Object.keys(st.favorites).length,
        ops: Object.keys(st.ops).length,
        audit: Object.keys(st.audit).length,
      }));
      eq(afterFirst.ops, beforeCounts.ops + 1);
      eq(afterFirst.fav, beforeCounts.fav - 1);
      const r2 = await a("ops", "save_favorite", {
        series: "FAV-KP-LIGHT-1",
        enabled: false,
        request: req,
      });
      assert.deepEqual(r2, r1);
      const afterReplay = await s.read((st: any) => ({
        fav: Object.keys(st.favorites).length,
        ops: Object.keys(st.ops).length,
        audit: Object.keys(st.audit).length,
      }));
      assert.deepEqual(afterReplay, afterFirst);

      await assert.rejects(
        a("ops", "save_favorite", {
          series: "FAV-KP-LIGHT-1",
          enabled: true,
          request: req,
        }),
        (e: any) => e.status === 409 && e.code === "conflict",
      );
      await assert.rejects(
        a("ops", "save_favorite", {
          series: seedSeries,
          rev: 1,
          enabled: false,
          request: req,
        }),
        (e: any) => e.status === 409,
      );
      await assert.rejects(
        a("ops", "save_favorite", {
          series: seedSeries,
          rev: 999,
          enabled: true,
        }),
        (e: any) => e.status === 404 && e.code === "not_found",
      );

      // Canceling favorite preserves issue checkout credentials and citations.
      const task = "ops-A-R7";
      const co: any = await a("ops", "checkout_knowledge", {
        task,
        id: seedData.claim,
      });
      eq(co.can_cite, true);
      await a("ops", "cite", { task, id: co.issue_id });
      await s.change((st: any) => {
        put(st, "effects", {
          id: "EFFECT-FAV-011",
          issue: co.issue_id,
          owner: "ops",
          product: "A",
          action: "cited",
          state: "active",
          at: Date.now(),
        });
      });
      const ledgersBefore = await s.read((st: any) => ({
        issues: values(st.issues).filter((x) => x.owner === "ops"),
        effects: values(st.effects),
      }));
      ok(ledgersBefore.issues.length > 0);
      ok(
        ledgersBefore.issues.some(
          (x) => x.id === co.issue_id && x.cited === true,
        ),
      );
      ok(ledgersBefore.effects.length > 0);

      await a("ops", "save_favorite", { series: seedSeries, enabled: false });
      const afterCancel: any = await a("ops", "list_favorites", {});
      ok(!afterCancel.items.some((x: Obj) => x.series === seedSeries));
      const repeatCancel = await a("ops", "save_favorite", {
        series: seedSeries,
        enabled: false,
      });
      eq(repeatCancel.state, "removed");
      const ledgersAfter = await s.read((st: any) => ({
        issues: values(st.issues).filter((x) => x.owner === "ops"),
        effects: values(st.effects),
      }));
      eq(JSON.stringify(ledgersAfter), JSON.stringify(ledgersBefore));
    },
  );

  await check(
    "KP-012",
    "版本升级、未决争议、版本撤回与来源撤回提示及双版本路由",
    async () => {
      const v1 = await makeApproved("KP012-V", "收藏版本演进核对结论V1");
      const sv = await a("ops", "save_favorite", {
        series: v1.series,
        rev: 1,
        enabled: true,
      });
      eq(sv.savedVersion, 1);

      const v2 = await a("dev", "propose", {
        ...common,
        base: v1.id,
        body: "收藏版本演进核对结论V2更新版",
      });
      await a("lead", "review", {
        id: v2.id,
        decision: "approve",
        reason,
        neutralTitle: "收藏版本演进核对方法",
        scenario: "版本升级核对",
      });
      const v2Series = seriesOf(v2.id as string);
      eq(v2Series, v1.series);

      let listed: any = await a("ops", "list_favorites", {
        series: [v1.series],
      });
      eq(listed.total, 1);
      eq(listed.items.length, 1);
      let item = listed.items[0];
      eq(item.accessible, true);
      eq(item.savedVersion, 1);
      eq(item.currentVersion, 2);
      ok(item.changes.includes("new_version"));

      const oldPage: any = await a("ops", "inspect_knowledge", {
        series: v1.series,
        rev: 1,
      });
      const curPage: any = await a("ops", "inspect_knowledge", {
        series: v1.series,
      });
      eq(oldPage.id, v1.id);
      eq(oldPage.version, 1);
      eq(curPage.id, v2.id);
      eq(curPage.version, 2);

      // Card duplicate save must not overwrite the original saved version.
      const again = await a("ops", "save_favorite", {
        series: v1.series,
        enabled: true,
      });
      eq(again.duplicate, true);
      eq(again.savedVersion, 1);

      // Unresolved challenge adds disputed badge without removing other badges.
      await a("qa", "challenge", {
        id: v2.id,
        reason: "独立复现发现部分边界条件与结论不符需核查",
      });
      listed = await a("ops", "list_favorites", { series: [v1.series] });
      item = listed.items[0];
      ok(item.changes.includes("disputed"));
      ok(item.changes.includes("new_version"));

      // Version withdraw keeps metadata visible with withdrawn badge.
      const w = await makeApproved("KP012-W", "将被版本撤回的经验");
      await a("ops", "save_favorite", { series: w.series, enabled: true });
      await a("lead", "review", {
        id: w.id,
        decision: "withdraw",
        reason: "复核确认口径已废止，撤回该版本。",
      });
      const wItem = (await a("ops", "list_favorites", { series: [w.series] }))
        .items[0];
      eq(wItem.accessible, true);
      ok(wItem.changes.includes("withdrawn"));

      // Source withdrawal marks evidence source dead while version stays readable.
      const src = await makeApproved("KP012-S", "来源失效但版本可读的收藏经验");
      await a("ops", "save_favorite", { series: src.series, enabled: true });
      const ws: any = await a("dev", "withdraw_source", {
        id: src.evId,
        reason: "原始来源记录撤回失效",
      });
      eq(ws.live, false);
      const sItem = (await a("ops", "list_favorites", { series: [src.series] }))
        .items[0];
      eq(sItem.accessible, true);
      ok(sItem.changes.includes("withdrawn"));
      ok(!sItem.changes.includes("paused"));
    },
  );

  await check(
    "KP-013",
    "撤权失权零敏感字段占位、外部 ACL 正常与撤权核对、404 一致性与严格入参",
    async () => {
      const visibleSeries = seriesOf(seedData.claim as string);
      const hidden = await makeApproved(
        "KP013-H",
        "受限组秘密标题_不得泄露_FAV013",
        "受限组秘密标题不可外泄",
      );
      await a("ops", "save_favorite", { series: visibleSeries, enabled: true });
      await a("ops", "save_favorite", { series: hidden.series, enabled: true });

      // Internal group ACL revocation hides only that series.
      const secretGroup = "受限组FAV013不可见";
      await s.change((st: any) => {
        for (const x of Object.values(st.claims) as Obj[])
          if (x.series === hidden.series) x.group = secretGroup;
      });
      const res1: any = await a("ops", "list_favorites", {});
      eq(res1.total, 2);
      const stillVisible = res1.items.find(
        (x: Obj) => x.series === visibleSeries,
      );
      const locked = res1.items.find((x: Obj) => x.series === hidden.series);
      eq(stillVisible.accessible, true);
      eq(locked.accessible, false);
      assert.deepEqual(Object.keys(locked).sort(), [
        "accessible",
        "createdAt",
        "id",
        "savedVersion",
        "series",
      ]);
      const lockedText = JSON.stringify(locked);
      for (const secret of [
        "受限组秘密标题_不得泄露_FAV013",
        "受限组秘密标题不可外泄",
        "subject",
        "product",
        "currentVersion",
        "changes",
        "savedState",
      ])
        ok(!lockedText.includes(secret), "失权占位泄露字段: " + secret);

      // Saving an inaccessible or nonexistent series returns identical 404.
      for (const series of [hidden.series, "NO-SUCH-FAVORITE-SERIES"]) {
        await assert.rejects(
          a("ops", "save_favorite", { series, enabled: true }),
          (e: any) =>
            e.status === 404 &&
            e.code === "not_found" &&
            e.message === "没有可查看的记录",
        );
      }

      // External sourceCheck ACL: allowed when ACL grants, zero-leak when denied.
      try {
        await s.change((st: any) => {
          st.policies.system.lastSync = Date.now();
        });
        s.flags.sourceCheck = async (_a: any, refs: any[]) =>
          Object.fromEntries(refs.map((r) => [r.id, true]));
        const allowView: any = await a("ops", "list_favorites", {});
        eq(
          allowView.items.find((x: Obj) => x.series === visibleSeries)
            .accessible,
          true,
        );

        await s.change((st: any) => {
          st.policies.system.lastSync = Date.now();
        });
        s.flags.sourceCheck = async () => ({});
        const denyView: any = await a("ops", "list_favorites", {});
        for (const entry of denyView.items) {
          eq(entry.accessible, false);
          assert.deepEqual(Object.keys(entry).sort(), [
            "accessible",
            "createdAt",
            "id",
            "savedVersion",
            "series",
          ]);
        }
      } finally {
        delete s.flags.sourceCheck;
      }

      // Inaccessible favorite can still be removed by owner only.
      const removed: any = await a("ops", "save_favorite", {
        series: hidden.series,
        enabled: false,
      });
      eq(removed.state, "removed");
      const after: any = await a("ops", "list_favorites", {});
      eq(after.total, 1);
      eq(after.items[0].series, visibleSeries);

      // Strict schemas reject caller-supplied owner and invalid pagination.
      await assert.rejects(
        a("ops", "list_favorites", { owner: "lead" }),
        (e: any) => e.status === 400,
      );
      await assert.rejects(
        a("ops", "save_favorite", {
          series: visibleSeries,
          enabled: true,
          owner: "lead",
        }),
        (e: any) => e.status === 400,
      );
      await assert.rejects(
        a("ops", "list_favorites", { series: [] }),
        (e: any) => e.status === 400,
      );
    },
  );

  await check(
    "KP-014",
    "切账号与用户隔离、list_favorites 纯只读零副作用、收藏不挂复用计数",
    async () => {
      const sA = seriesOf(seedData.claim as string);
      const extra = await makeApproved("KP014-X", "复用计数隔离核对经验");
      await a("ops", "save_favorite", { series: sA, enabled: true });
      await a("ops", "save_favorite", { series: extra.series, enabled: true });

      const snapshot = () =>
        s.read((st: any) => ({
          issues: values(st.issues),
          effects: values(st.effects),
          notices: values(st.notices),
          traffic: st.traffic,
          opsKeys: Object.keys(st.ops).sort(),
          auditKeys: Object.keys(st.audit).sort(),
          favs: st.favorites,
        }));
      const beforeRead = await snapshot();
      await a("ops", "list_favorites", {});
      await a("ops", "list_favorites", { limit: 1, offset: 1 });
      await a("ops", "list_favorites", {
        series: [sA, extra.series],
        limit: 100,
      });
      const afterRead = await snapshot();
      eq(JSON.stringify(afterRead), JSON.stringify(beforeRead));

      // Another account sees nothing and gets a distinct id for same series.
      const otherList: any = await a("qa", "list_favorites", {});
      eq(otherList.total, 0);
      eq(otherList.items.length, 0);
      const otherSave = await a("qa", "save_favorite", {
        series: sA,
        enabled: true,
      });
      eq(otherSave.duplicate, false);
      const opsList: any = await a("ops", "list_favorites", {});
      eq(opsList.total, 2);
      ok(!opsList.items.some((x: Obj) => x.id === otherSave.id));
      const qaList: any = await a("qa", "list_favorites", {});
      eq(qaList.total, 1);
      eq(qaList.items[0].series, sA);

      // Enabled:false on an inaccessible series never touches another user's rows.
      const hiddenSeries = extra.series;
      await s.change((st: any) => {
        for (const x of Object.values(st.claims) as Obj[])
          if (x.series === hiddenSeries) x.group = "只有别人在的组FAV014";
      });
      const opsFavRowsBefore = await s.read(
        (st: any) =>
          (Object.values(st.favorites) as Obj[]).filter(
            (r) => r.owner === "ops",
          ).length,
      );
      await a("qa", "save_favorite", {
        series: hiddenSeries,
        enabled: false,
      });
      const opsFavRowsAfter = await s.read(
        (st: any) =>
          (Object.values(st.favorites) as Obj[]).filter(
            (r) => r.owner === "ops",
          ).length,
      );
      eq(opsFavRowsAfter, opsFavRowsBefore);
      const qaAfter = await a("qa", "list_favorites", {});
      eq(qaAfter.total, 1);

      // save_favorite itself leaves issues/effects/notices/traffic untouched.
      const beforeSave = await snapshot();
      await a("ops", "save_favorite", {
        series: seriesOf(seedData.r8 as string),
        enabled: true,
      });
      const afterSave = await snapshot();
      eq(JSON.stringify(afterSave.issues), JSON.stringify(beforeSave.issues));
      eq(JSON.stringify(afterSave.effects), JSON.stringify(beforeSave.effects));
      eq(JSON.stringify(afterSave.notices), JSON.stringify(beforeSave.notices));
      eq(JSON.stringify(afterSave.traffic), JSON.stringify(beforeSave.traffic));
      ok(
        Object.keys(afterSave.favs).length >
          Object.keys(beforeSave.favs).length,
      );
    },
  );

  await check(
    "KP-015",
    "Cookie 会话 HTTP 端到端收藏读写与 CSRF、Origin 防护",
    async () => {
      const series = seriesOf(seedData.claim as string);
      const page = await s.login("ops");
      try {
        const saved = await s.web(page, "save_favorite", {
          series,
          rev: 1,
          enabled: true,
        });
        eq(saved.status, 200);
        eq(saved.body.state, "saved");
        eq(saved.body.savedVersion, 1);

        const listed = await s.web(page, "list_favorites", {
          limit: 20,
          offset: 0,
        });
        eq(listed.status, 200);
        eq(listed.body.total, 1);
        eq(listed.body.items[0].series, series);

        // Missing or wrong CSRF token must fail and not mutate favorites.
        const csrfAttempts = await page.evaluate(
          async ({ series }) => {
            const results: number[] = [];
            const headerVariants: Record<string, string>[] = [
              { "content-type": "application/json" },
              {
                "content-type": "application/json",
                "x-wb-csrf": "wrong-csrf-token",
              },
            ];
            for (const headers of headerVariants) {
              const r = await fetch("/api/save_favorite", {
                method: "POST",
                headers,
                body: JSON.stringify({
                  series,
                  enabled: false,
                  request: "kp015-no-csrf-" + results.length,
                }),
              });
              results.push(r.status);
            }
            return results;
          },
          { series },
        );
        for (const status of csrfAttempts) ok(status === 401 || status === 403);

        // Cross-site Origin with valid cookie + csrf is rejected by origin guard.
        const csrf = await page.evaluate(() =>
          sessionStorage.getItem("contract-test-csrf"),
        );
        const cookieHeader = (await page.context().cookies())
          .map((c) => `${c.name}=${c.value}`)
          .join("; ");
        const crossOrigin = await fetch(origin + "/api/save_favorite", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            cookie: cookieHeader,
            "x-wb-csrf": csrf || "",
            origin: "https://evil.example",
          },
          body: JSON.stringify({
            series,
            enabled: false,
            request: "kp015-cross-origin",
          }),
        });
        eq(crossOrigin.status, 403);

        const stillThere = await s.web(page, "list_favorites", {});
        eq(stillThere.body.total, 1);
        eq(stillThere.body.items[0].series, series);
      } finally {
        await page.close();
      }
    },
  );
} finally {
  await s.stop();
}

writeFileSync(
  ".artifacts/knowledge-pages.json",
  JSON.stringify(results, null, 2),
);
const failed = results.filter((r) => !r.passed).map((r) => r.id);
console.log("knowledge-pages checked", results.length, "failed", failed);
eq(failed.length, 0);
