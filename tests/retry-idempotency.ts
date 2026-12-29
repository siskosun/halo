import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { hash, id, put, values, type Obj } from "../packages/domain/model.ts";

const s = await sandbox();
try {
  const registerDirect = async (brief: string) =>
    await s.api(
      "ops",
      "register_need",
      {
        task: "ops-A-R7",
        brief,
        decision: "核对网页重试不会重复写入",
        missing: "缺少对重复请求号的浏览器端验证",
        conditions: ["同一请求只产生一条业务记录"],
        subject: "测试",
        kind: "single",
        visibility: "direct",
        necessary: false,
        targetNames: ["明镜"],
      },
      true,
    );

  const invite = await registerDirect("网页接受定向求助的超时重试回归");
  await s.change((st) => {
    st.tasks["qa-A-R7"].workState = "finished";
  });
  const page = await s.browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  try {
    await page.goto(s.origin + "/");
    await page
      .getByRole("button", {
        name: new RegExp(s.base.people.qa.name as string),
      })
      .first()
      .click();
    await page.locator("main#main-content").waitFor({ timeout: 20000 });

    const writes: { op: string; request: string }[] = [];
    const statuses: { op: string; request: string }[] = [];
    let dropped = false;
    await page.route("**/api/**", async (route) => {
      const req = route.request();
      const op = new URL(req.url()).pathname.slice("/api/".length);
      let body: Obj = {};
      try {
        body = req.postDataJSON() as Obj;
      } catch {}
      if (op === "request_status") {
        statuses.push({
          op: String(body.action || ""),
          request: String(body.requestId || ""),
        });
        await route.continue();
        return;
      }
      if (body.request) writes.push({ op, request: String(body.request) });
      if (op === "take_part" && !dropped) {
        dropped = true;
        await route.fetch();
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ message: "响应中断，请核对原请求" }),
        });
        return;
      }
      await route.continue();
    });
    await page.goto(s.origin + "/#inbox");
    const row = page.locator("main .row", { hasText: invite.brief }).first();
    await row.waitFor({ timeout: 15000 });

    await row.getByRole("button", { name: "接受求助" }).click();
    const banner = page.locator(".sticky-err");
    await banner.waitFor({ timeout: 15000 });
    assert.equal(
      await banner.getByRole("button", { name: "核对是否已生效" }).count(),
      1,
      "超时/503 后应提供原请求对账入口而非直接重放",
    );
    assert.match(
      await banner.innerText(),
      /核对是否已生效/,
      "错误横幅应说明先核对原请求是否已生效",
    );

    await banner.getByRole("button", { name: "核对是否已生效" }).click();
    await row.getByText("已接受", { exact: true }).waitFor({ timeout: 15000 });

    const state = await s.read((st) => ({
      helpers: Object.values(st.helpers).filter(
        (h) => h.need === invite.id && h.owner === "qa",
      ),
      tasks: Object.values(st.tasks).filter(
        (t) => t.owner === "qa" && t.title.startsWith("承接："),
      ),
    }));
    assert.equal(state.helpers.length, 1, "重试与对账不得重复认领");
    assert.equal(
      state.tasks.length,
      1,
      `重试与对账不得重复创建承接任务: ${JSON.stringify(state)}`,
    );

    const writeIds = new Set(writes.map((x) => x.op + "|" + x.request));
    assert.equal(
      writes.length,
      2,
      "超时后第一次确认识别两份已提交写入时不得重放: " + JSON.stringify(writes),
    );
    assert.equal(writeIds.size, 2, "创建任务与接受求助各使用独立请求号");
    assert.equal(statuses.length, 2, "对账应查询两步写入的原请求号");
    for (const x of writes)
      assert.ok(
        statuses.some((s) => s.op === x.op && s.request === x.request),
        "request_status 缺少原请求: " + x.op + " " + x.request,
      );
  } finally {
    await page.close();
  }

  await s.reset();
  const retryInvite = await registerDirect("网页重试沿用原请求号回归");
  await s.change((st) => {
    st.tasks["qa-A-R7"].workState = "finished";
  });
  const retryPage = await s.browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  try {
    await retryPage.goto(s.origin + "/");
    await retryPage
      .getByRole("button", {
        name: new RegExp(s.base.people.qa.name as string),
      })
      .first()
      .click();
    await retryPage.locator("main#main-content").waitFor({ timeout: 20000 });
    const seen: { op: string; request: string }[] = [];
    let failed = false;
    await retryPage.route("**/api/**", async (route) => {
      const req = route.request();
      const op = new URL(req.url()).pathname.slice("/api/".length);
      let body: Obj = {};
      try {
        body = req.postDataJSON() as Obj;
      } catch {}
      if (body.request) seen.push({ op, request: String(body.request) });
      if (op === "take_part" && !failed) {
        failed = true;
        await route.abort();
        return;
      }
      await route.continue();
    });
    await retryPage.goto(s.origin + "/#inbox");
    const row = retryPage
      .locator("main .row", { hasText: retryInvite.brief })
      .first();
    await row.waitFor({ timeout: 15000 });

    await row.getByRole("button", { name: "接受求助" }).click();
    const banner = retryPage.locator(".sticky-err");
    await banner.waitFor({ timeout: 15000 });
    assert.equal(
      await banner.getByRole("button", { name: "核对是否已生效" }).count(),
      1,
      "未收到确认的写入只能先核对",
    );
    await banner.getByRole("button", { name: "核对是否已生效" }).click();
    await row.getByText("已接受", { exact: true }).waitFor({ timeout: 15000 });
    assert.equal(
      new Set(seen.map((x) => x.op + "|" + x.request)).size,
      2,
      "两步写入在重放时都必须沿用各自的原请求号: " + JSON.stringify(seen),
    );
    assert.equal(
      seen.filter((x) => x.op === "create_task").length >= 2,
      true,
      "原操作应重放 create_task 步骤",
    );
    assert.equal(
      seen.filter((x) => x.op === "take_part").length >= 2,
      true,
      "原操作应重放 take_part 步骤",
    );
    const settled = await s.read((st) => ({
      helpers: Object.values(st.helpers).filter(
        (h) => h.need === retryInvite.id && h.owner === "qa",
      ),
      tasks: Object.values(st.tasks).filter(
        (t) => t.owner === "qa" && t.title.startsWith("承接："),
      ),
    }));
    assert.equal(settled.helpers.length, 1, "重放后只能有一条认领记录");
    assert.equal(settled.tasks.length, 1, "重放后只能创建一张承接任务");
  } finally {
    await retryPage.close();
  }

  await s.reset();
  const massEvidenceId = id("EV");
  const auditHooks: Obj[] = [];
  s.flags.auditSink = (entry) => auditHooks.push(entry);
  await s.change((st) => {
    const baseEvidence = st.evidence[s.seedData.e1];
    put(st, "evidence", {
      ...structuredClone(baseEvidence),
      id: massEvidenceId,
      source: "MASS-WITHDRAW-MODAL",
      revision: "rev-1",
      locator: "批量撤回回归样本",
      origin: undefined,
      root: massEvidenceId,
      live: true,
      owner: "dev",
    });
    let lastCopy = massEvidenceId;
    for (const source of ["COPY-1", "COPY-2"]) {
      lastCopy = put(st, "evidence", {
        ...st.evidence[massEvidenceId],
        id: id("EV"),
        source,
        origin: lastCopy,
      }).id;
    }
    const baseClaim = st.claims[s.seedData.claim];
    for (let i = 0; i < 25; i++) {
      const claimId = id("CL");
      put(st, "claims", {
        ...structuredClone(baseClaim),
        id: claimId,
        series: "WB-K-MASS-" + claimId,
        version: 1,
        state: "active",
        refs: [i < 21 ? massEvidenceId : lastCopy],
        parents: [],
        roots: [],
        owner: "dev",
      });
    }
    st.topics[s.seedData.topic].refs.push(massEvidenceId);
    const message = Object.values(st.messages).find(
      (m) => m.topic === s.seedData.topic,
    );
    assert.ok(message);
    message.refs.push(massEvidenceId);
  });
  const modalPage = await s.browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  try {
    await modalPage.goto(s.origin + "/");
    await modalPage
      .getByRole("button", {
        name: new RegExp(s.base.people.dev.name as string),
      })
      .first()
      .click();
    await modalPage.locator("main#main-content").waitFor({ timeout: 20000 });
    await modalPage.goto(s.origin + "/#topics?topic=" + s.seedData.topic);

    const requests: { op: string; request: string; body: Obj }[] = [];
    const statuses: { action: string; requestId: string }[] = [];
    let blockedConfirmation = false;
    await modalPage.route("**/api/**", async (route) => {
      const req = route.request();
      const op = new URL(req.url()).pathname.slice("/api/".length);
      let body: Obj = {};
      try {
        body = req.postDataJSON() as Obj;
      } catch {}
      if (op === "request_status") {
        statuses.push({
          action: String(body.action || ""),
          requestId: String(body.requestId || ""),
        });
        await route.continue();
        return;
      }
      if (body.request)
        requests.push({ op, request: String(body.request), body });
      if (
        op === "withdraw_source" &&
        body.confirmCascade === true &&
        !blockedConfirmation
      ) {
        blockedConfirmation = true;
        await route.fetch();
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ message: "响应中断，请核对原请求" }),
        });
        return;
      }
      await route.continue();
    });
    await modalPage.reload();
    const evidenceRow = modalPage.locator(".ev", {
      hasText: "批量撤回回归样本",
    });
    await evidenceRow.waitFor({ timeout: 15000 });
    await evidenceRow.getByRole("button", { name: "撤回来源" }).click();
    const dialog = modalPage.locator("dialog[open]");
    await dialog.getByLabel(/处理依据/).fill("确认影响 25 条主张后撤回");
    let confirmation = "";
    modalPage.once("dialog", (prompt) => {
      confirmation = prompt.message();
      void prompt.accept();
    });
    await dialog.getByRole("button", { name: "确认提交" }).click();

    const banner = dialog.locator(".err-banner");
    await banner.waitFor({ timeout: 15000 });
    assert.match(confirmation, /25 条已生效经验（含转载与延伸引用）/);
    assert.equal(
      await banner.getByRole("button", { name: "核对是否已生效" }).count(),
      1,
      "模态确认响应丢失后应先核对原请求",
    );
    await banner.getByRole("button", { name: "核对是否已生效" }).click();
    await dialog.waitFor({ state: "hidden", timeout: 15000 });
    await evidenceRow.getByText("已撤回", { exact: true }).waitFor({
      timeout: 15000,
    });

    const withdraws = requests.filter((x) => x.op === "withdraw_source");
    assert.equal(
      withdraws.length,
      2,
      "预检与确认应各发起一次请求: " + JSON.stringify(requests),
    );
    assert.notEqual(
      withdraws[0].request,
      withdraws[1].request,
      "预检与确认必须使用不同请求号: " + JSON.stringify(withdraws),
    );
    assert.equal(withdraws[0].body.confirmCascade, undefined);
    assert.equal(withdraws[1].body.confirmCascade, true);
    assert.ok(
      statuses.some(
        (s) =>
          s.action === "withdraw_source" &&
          s.requestId === withdraws[1].request,
      ),
      "对账必须查询确认步骤的原请求号",
    );
    assert.equal(
      requests.filter((x) => x.op === "withdraw_source").length,
      2,
      "确认已落库时不得再次重放",
    );

    const settled = await s.read((st) => ({
      live: st.evidence[massEvidenceId].live,
      operationAudits: values(st.audit).filter(
        (x) =>
          x.op === "operation" &&
          x.action === "withdraw_source" &&
          x.requestHash &&
          x.target === massEvidenceId,
      ),
      previewReceipt:
        st.ops[
          hash(
            [
              "dev",
              "browser",
              "",
              "withdraw_source",
              withdraws[0].request,
            ].join("|"),
          )
        ],
      confirmReceipt:
        st.ops[
          hash(
            [
              "dev",
              "browser",
              "",
              "withdraw_source",
              withdraws[1].request,
            ].join("|"),
          )
        ],
    }));
    assert.equal(settled.live, false, "确认请求必须完成来源撤回");
    assert.equal(settled.operationAudits.length, 1, "只能产生一条撤回操作审计");
    assert.equal(auditHooks.length, 1, "只能触发一次敏感操作审计钩子");
    assert.equal(
      settled.previewReceipt?.result?.previewOnly,
      true,
      "预检请求应保留可查询回执",
    );
    assert.equal(
      settled.confirmReceipt?.result?.live,
      false,
      "确认请求应保留完成回执",
    );
  } finally {
    await modalPage.close();
    delete s.flags.auditSink;
  }

  await s.reset();
  auditHooks.length = 0;
  s.flags.auditSink = (entry) => auditHooks.push(entry);
  const directEvidenceId = id("EV");
  await s.change((st) => {
    const baseEvidence = st.evidence[s.seedData.e1];
    put(st, "evidence", {
      ...structuredClone(baseEvidence),
      id: directEvidenceId,
      source: "DIRECT-WITHDRAW-MODAL",
      revision: "rev-direct",
      locator: "直接撤回响应丢失回归样本",
      origin: undefined,
      root: directEvidenceId,
      live: true,
      owner: "dev",
    });
    st.topics[s.seedData.topic].refs.push(directEvidenceId);
    const message = Object.values(st.messages).find(
      (m) => m.topic === s.seedData.topic,
    );
    assert.ok(message);
    message.refs.push(directEvidenceId);
  });
  const directPage = await s.browser.newPage({
    viewport: { width: 1440, height: 960 },
  });
  try {
    await directPage.goto(s.origin + "/");
    await directPage
      .getByRole("button", {
        name: new RegExp(s.base.people.dev.name as string),
      })
      .first()
      .click();
    await directPage.locator("main#main-content").waitFor({ timeout: 20000 });
    await directPage.goto(s.origin + "/#topics?topic=" + s.seedData.topic);

    const directWrites: { request: string; confirmCascade?: boolean }[] = [];
    const directStatuses: string[] = [];
    let directBlocked = false;
    await directPage.route("**/api/**", async (route) => {
      const req = route.request();
      const op = new URL(req.url()).pathname.slice("/api/".length);
      let body: Obj = {};
      try {
        body = req.postDataJSON() as Obj;
      } catch {}
      if (op === "request_status") {
        if (body.action === "withdraw_source")
          directStatuses.push(String(body.requestId || ""));
        await route.continue();
        return;
      }
      if (op === "withdraw_source") {
        directWrites.push({
          request: String(body.request || ""),
          confirmCascade:
            body.confirmCascade === undefined
              ? undefined
              : Boolean(body.confirmCascade),
        });
        if (!directBlocked) {
          directBlocked = true;
          await route.fetch();
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ message: "响应中断，请核对原请求" }),
          });
          return;
        }
      }
      await route.continue();
    });
    await directPage.reload();
    const directRow = directPage.locator(".ev", {
      hasText: "直接撤回响应丢失回归样本",
    });
    await directRow.waitFor({ timeout: 15000 });
    await directRow.getByRole("button", { name: "撤回来源" }).click();
    const directDialog = directPage.locator("dialog[open]");
    await directDialog.getByLabel(/处理依据/).fill("确认直接撤回");
    await directDialog.getByRole("button", { name: "确认提交" }).click();

    const directBanner = directDialog.locator(".err-banner");
    await directBanner.waitFor({ timeout: 15000 });
    await directBanner.getByRole("button", { name: "核对是否已生效" }).click();
    await directDialog.waitFor({ state: "hidden", timeout: 15000 });
    await directRow.getByText("已撤回", { exact: true }).waitFor({
      timeout: 15000,
    });

    assert.equal(
      directWrites.length,
      1,
      "已提交的直接撤回不得重放或追加确认请求: " + JSON.stringify(directWrites),
    );
    assert.equal(directWrites[0].confirmCascade, undefined);
    assert.deepEqual(directStatuses, [directWrites[0].request]);
    const directSettled = await s.read((st) => ({
      live: st.evidence[directEvidenceId].live,
      audits: values(st.audit).filter(
        (x) =>
          x.op === "operation" &&
          x.action === "withdraw_source" &&
          x.target === directEvidenceId,
      ).length,
    }));
    assert.equal(directSettled.live, false);
    assert.equal(directSettled.audits, 1);
    assert.equal(
      auditHooks.length,
      1,
      "直接撤回对账只能触发一次敏感操作审计钩子",
    );
  } finally {
    await directPage.close();
    delete s.flags.auditSink;
  }

  await s.reset();
  const offerPage = await s.browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  try {
    await offerPage.goto(s.origin + "/");
    await offerPage
      .getByRole("button", {
        name: new RegExp(s.base.people.ops.name as string),
      })
      .first()
      .click();
    await offerPage.locator("main#main-content").waitFor({ timeout: 20000 });

    const registerWrites: { request: string; body: Obj }[] = [];
    const registerStatuses: { action: string; request: string }[] = [];
    let intercepted = false;
    let afterFirstWrite: {
      needs: number;
      tasks: number;
      notices: number;
    } | null = null;
    await offerPage.route("**/api/**", async (route) => {
      const req = route.request();
      const op = new URL(req.url()).pathname.slice("/api/".length);
      let body: Obj = {};
      try {
        body = req.postDataJSON() as Obj;
      } catch {}
      if (op === "request_status") {
        registerStatuses.push({
          action: String(body.action || ""),
          request: String(body.requestId || ""),
        });
        await route.continue();
        return;
      }
      if (op === "register_need") {
        registerWrites.push({ request: String(body.request || ""), body });
        if (body.checkOnly !== true && !intercepted) {
          intercepted = true;
          // 放行正式写入后让响应丢失：服务端已落库，但网页只看到 503。
          await route.fetch();
          afterFirstWrite = await s.read((st) => ({
            needs: Object.keys(st.needs).length,
            tasks: Object.keys(st.tasks).length,
            notices: Object.keys(st.notices).length,
          }));
          await route.fulfill({
            status: 503,
            contentType: "application/json",
            body: JSON.stringify({ message: "响应中断，请核对原请求" }),
          });
          return;
        }
      }
      await route.continue();
    });

    await offerPage.locator('button[aria-label="经验库"]').first().click();
    await offerPage.waitForFunction(
      () => location.hash.startsWith("#knowledge"),
      undefined,
      { timeout: 15000 },
    );
    await offerPage
      .getByLabel("当前任务", { exact: true })
      .selectOption("ops-A-R7");
    await offerPage.waitForTimeout(800);
    const offerInput = offerPage.locator("main#main-content form.search input");
    await offerInput.fill("薄荷苏打");
    await offerInput.press("Enter");
    await offerPage
      .getByTestId("knowledge-gap-help")
      .waitFor({ timeout: 10000 });

    await offerPage.getByTestId("gap-ask-help").click();
    await offerPage.getByTestId("gap-ask-open").click();
    const offerDialog = offerPage.getByRole("dialog");
    await offerDialog.waitFor({ timeout: 8000 });
    assert.equal(await offerDialog.locator("h2").innerText(), "登记公开求助");
    assert.equal(
      await offerDialog.getByLabel(/一句话求助题面/).inputValue(),
      "薄荷苏打",
      "题面应预填已提交的搜索词",
    );
    await offerDialog.getByLabel(/要支撑的决定或用途/).fill("确认薄荷苏打流程");
    await offerDialog.getByLabel(/具体缺什么/).fill("缺少薄荷苏打样本核对");
    await offerDialog.getByLabel(/验收条件/).fill("给出核对结论");
    await offerDialog.getByRole("button", { name: "提交求助" }).click();

    const offerBanner = offerDialog.locator(".err-banner");
    await offerBanner.waitFor({ timeout: 15000 });
    assert.equal(
      await offerBanner.getByRole("button", { name: "核对是否已生效" }).count(),
      1,
      "外部可见的公开求助写入响应丢失后只能先核对原请求",
    );
    await offerBanner.getByRole("button", { name: "核对是否已生效" }).click();
    await offerDialog.waitFor({ state: "hidden", timeout: 15000 });
    await offerPage.waitForTimeout(500);

    const settled = await s.read((st) => ({
      matched: values(st.needs)
        .filter((n) => n.brief === "薄荷苏打")
        .map((n) => ({
          id: n.id,
          visibility: n.visibility,
          targetNames: n.targetNames,
          targetAgentIds: n.targetAgentIds,
          decision: n.decision,
          missing: n.missing,
          conditions: n.conditions,
        })),
      counts: {
        needs: Object.keys(st.needs).length,
        tasks: Object.keys(st.tasks).length,
        notices: Object.keys(st.notices).length,
      },
    }));
    assert.equal(settled.matched.length, 1, "对账后只能存在一条公开求助单");
    assert.equal(settled.matched[0].visibility, "open");
    assert.equal(
      settled.matched[0].targetNames,
      undefined,
      "公开求助不得携带点名字段",
    );
    assert.equal(settled.matched[0].targetAgentIds, undefined);
    assert.deepEqual(settled.matched[0].conditions, ["给出核对结论"]);
    assert.deepEqual(
      settled.counts,
      afterFirstWrite,
      "对账与刷新不得重复建单或产生额外通知",
    );
    assert.equal(registerWrites.length, 2, "预检与正式提交各一次请求");
    assert.equal(
      registerWrites[0].body.checkOnly,
      true,
      "首请求应为 checkOnly 预览",
    );
    assert.equal(
      registerWrites[1].body.checkOnly,
      undefined,
      "次请求应为正式提交",
    );
    assert.notEqual(
      registerWrites[0].request,
      registerWrites[1].request,
      "预览与正式提交必须使用不同请求号",
    );
    assert.equal(registerWrites[1].body.visibility, "open");
    assert.equal(registerWrites[1].body.targetNames, undefined);
    assert.equal(registerWrites[1].body.targetAgentIds, undefined);
    assert.equal(registerWrites[1].body.targetCount, undefined);
    assert.ok(
      registerStatuses.some(
        (x) =>
          x.action === "register_need" &&
          x.request === registerWrites[1].request,
      ),
      "对账必须查询正式提交的原请求号",
    );
    assert.equal(
      registerWrites.filter((x) => x.body.checkOnly !== true).length,
      1,
      "服务端已落库时不得重放正式写入",
    );

    // 换题面重新提交：预检与正式提交都换用新的请求号。
    await offerInput.fill("薄荷拿铁");
    await offerInput.press("Enter");
    await offerPage
      .getByTestId("knowledge-gap-help")
      .waitFor({ timeout: 10000 });
    await offerPage.getByTestId("gap-ask-help").click();
    await offerPage.getByTestId("gap-ask-open").click();
    const secondDialog = offerPage.getByRole("dialog");
    await secondDialog.waitFor({ timeout: 8000 });
    assert.equal(
      await secondDialog.getByLabel(/一句话求助题面/).inputValue(),
      "薄荷拿铁",
    );
    await secondDialog
      .getByLabel(/要支撑的决定或用途/)
      .fill("确认薄荷拿铁流程");
    await secondDialog.getByLabel(/具体缺什么/).fill("缺少薄荷拿铁样本核对");
    await secondDialog.getByLabel(/验收条件/).fill("给出核对结论");
    await secondDialog.getByRole("button", { name: "提交求助" }).click();
    await secondDialog.waitFor({ state: "hidden", timeout: 15000 });
    await offerPage.waitForTimeout(400);

    assert.equal(registerWrites.length, 4, "第二份求助应再发起预检与正式提交");
    assert.equal(
      new Set(registerWrites.map((x) => x.request)).size,
      4,
      "换题面后预检与正式提交都应使用新的请求号: " +
        JSON.stringify(registerWrites.map((x) => x.request)),
    );
    const secondSettled = await s.read((st) => ({
      first: values(st.needs).filter((n) => n.brief === "薄荷苏打").length,
      second: values(st.needs).filter((n) => n.brief === "薄荷拿铁").length,
    }));
    assert.equal(secondSettled.first, 1);
    assert.equal(secondSettled.second, 1);
  } finally {
    await offerPage.close();
  }

  console.log("retry idempotency browser regression passed");
} finally {
  await s.stop();
}
