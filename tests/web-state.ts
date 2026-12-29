import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
const s = await sandbox();

try {
  const topic = s.seedData.topic;
  const raw = "演示反例私稿中存在零宽字符。\u200b";
  const text = "只在两台离线设备出现的反例，请核实上报队列。";
  const d = await s.api("ops", "reply", { topic, kind: "counter", body: raw });
  assert.equal(d.state, "draft");
  const p = await s.login("ops");
  await p.goto(s.origin + "/#settings");
  const button = p
    .locator("section.sheet", { hasText: "演示反例私稿" })
    .getByRole("button", { name: "修改后发布" });
  const submit = async () => {
    await button.click();
    await p!.locator('dialog [name="body"]').fill(text);
    await p!.getByRole("button", { name: "确认提交" }).click();
  };
  await p.route(
    "**/api/reply",
    async (r) => {
      const response = await r.fetch();
      assert.equal(response.status(), 200);
      await r.fulfill({
        status: 503,
        json: { message: "响应中断，请核对原请求" },
      });
    },
    { times: 1 },
  );
  await submit();
  await p.getByRole("button", { name: "核对是否已生效" }).click();
  await p.locator("dialog").waitFor({ state: "detached" });
  assert.deepEqual(
    await s.read((st) => ({
      draftPresent: !!st.drafts[d.id],
      posts: Object.values(st.messages).filter(
        (x) => x.topic === topic && x.body === text,
      ).length,
    })),
    { draftPresent: false, posts: 1 },
  );
  await p.close();
  const updated = await s.api("ops", "reply", {
    topic,
    kind: "counter",
    body: raw + "另一条",
  });
  await s.change((st) => {
    st.drafts[updated.id].revision = 2;
  });
  await assert.rejects(
    s.api("ops", "discard_draft", { id: updated.id, revision: 1 }),
    { status: 409 },
  );
  assert.equal(await s.read((st) => st.drafts[updated.id].revision), 2);
  for (const mode of ["normal", "lost", "changed"]) {
    await s.reset();
    const original = {
      task: "qa-A-R7",
      source: "sample-test",
      revision: "1",
      run: "sample",
      locator: "样本第1行",
      body: "接收记录实测样本。",
    };
    const draft = await s.api("qa", "evidence", {
      ...original,
      body: original.body + "\u200b",
    });
    assert.equal(draft.state, "draft");
    assert.equal(draft.applied, false);
    const page = await s.login("qa");
    await page.goto(s.origin + "/#settings");
    await page
      .locator("section.sheet", { hasText: "接收记录实测样本" })
      .getByRole("button", { name: "修改后发布" })
      .click();
    await page.locator('dialog [name="body"]').fill(original.body);
    const writes: string[] = [];
    await page.route("**/api/evidence", async (route) => {
      writes.push(route.request().postDataJSON().request);
      const result = await route.fetch();
      assert.equal(result.status(), 200);
      assert.equal((await result.json()).applied, true);
      if (mode === "normal") return route.fulfill({ response: result });
      if (mode === "changed")
        await s.change((st) => {
          st.drafts[draft.id].revision = 2;
          st.drafts[draft.id].body = "更新版原件草稿";
        });
      return route.fulfill({ status: 503, json: { message: "回包中断" } });
    });
    const cleanup = page.waitForResponse("**/api/discard_draft");
    await page.getByRole("button", { name: "确认提交" }).click();
    if (mode !== "normal")
      await page.getByRole("button", { name: "核对是否已生效" }).click();
    assert.equal((await cleanup).status(), mode === "changed" ? 409 : 200);
    assert.equal(writes.length, 1);
    const receipt = await s.api("qa", "request_status", {
      action: "evidence",
      requestId: writes[0],
    });
    assert.equal(receipt.applied, true);
    const saved = await s.read((st) => st.drafts[draft.id]);
    if (mode === "changed") assert.equal(saved.body, "更新版原件草稿");
    else assert.equal(saved, undefined);
    assert.equal(
      await s.read(
        (st) =>
          Object.values(st.evidence).filter((e) => e.source === original.source)
            .length,
      ),
      1,
    );
    const duplicate = await s.api("qa", "evidence", original);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.applied, false);
    await page.close();
  }
  await s.reset();
  {
    function deferred() {
      let resolve!: () => void;
      const promise = new Promise<void>((ok) => {
        resolve = ok;
      });
      return { resolve, promise };
    }
    const task = "qa-A-R7";
    const register = async (owner: string, brief: string, decision: string) =>
      s.api(owner, "register_need", {
        task: owner + "-A-R7",
        brief,
        decision,
        missing: "尚缺接收端独立确认",
        conditions: ["收到同构建独立核对结果"],
        subject: "测试",
        kind: "single",
        visibility: "direct",
        targetAgentIds: ["AG-demo-qa"],
        necessary: true,
        context: "已核对上报端记录，还缺接收端的独立核对结论",
      });
    const a = await register(
      "ops",
      "甲单核对退出事件接收覆盖缺口",
      "判断退出率是否可纳入周报",
    );
    const b = await register(
      "dev",
      "乙单核对登录活动上报问题",
      "决定是否重开登录活动",
    );
    const p = await s.login("qa");
    await p.goto(s.origin + "/#inbox");
    const select = p.locator('select[aria-label="当前任务"]');
    if ((await select.inputValue()) !== task) await select.selectOption(task);
    const accept = (text: string) =>
      p!
        .locator("main .row", { hasText: text })
        .first()
        .getByRole("button", { name: "接受求助" })
        .click();
    const waitA = deferred(),
      waitB = deferred(),
      gotA = deferred(),
      gotB = deferred();
    const actions: any[] = [];
    p.on("request", (r) => {
      if (/\/(take_part|request_status)$/.test(r.url()))
        actions.push([r.url().split("/").pop(), r.postDataJSON()]);
    });
    await p.route(
      "**/api/take_part",
      async (r) => {
        const id = r.request().postDataJSON().id;
        const resp = await r.fetch();
        if (id === a.id) {
          assert.equal(resp.status(), 200);
          gotA.resolve();
          await waitA.promise;
          await r.fulfill({ status: 503, json: { message: "甲单连接中断" } });
        } else if (id === b.id) {
          assert.equal(resp.status(), 200);
          gotB.resolve();
          await waitB.promise;
          await r.fulfill({ response: resp });
        }
      },
      { times: 2 },
    );
    await accept("甲单");
    await gotA.promise;
    await accept("乙单");
    await gotB.promise;
    waitA.resolve();
    const retry = p
      .locator(".sticky-err")
      .getByRole("button", { name: "核对是否已生效" });
    await retry.waitFor();

    const next = p.waitForResponse("**/api/request_status");
    await retry.click();
    assert.equal((await next).status(), 200);
    assert.equal(actions[2][1].requestId, actions[0][1].request);
    await p
      .locator("main .row", { hasText: "甲单" })
      .first()
      .getByText("已接受", { exact: true })
      .waitFor();
    assert.equal(actions.length, 3);
    await select.selectOption("qa-A-R8");
    await p.locator(".progress").waitFor({ state: "hidden" });
    await p.goto(s.origin + "/#knowledge");
    await p.getByTestId("knowledge-task-source").waitFor();
    const refreshed = p.waitForResponse("**/api/home");
    waitB.resolve();
    await refreshed;
    await p.locator(".progress").waitFor({ state: "hidden" });
    assert.equal(await select.inputValue(), "qa-A-R8");
    assert.equal(actions.length, 3);
    await p.close();
  }
  await s.reset();
  {
    const task = "qa-A-R7";
    const create = async (owner: string, brief: string, decision: string) =>
      s.api(owner, "register_need", {
        task: owner + "-A-R7",
        brief,
        decision,
        missing: "尚缺接收端独立确认",
        conditions: ["收到同构建独立核对结果"],
        subject: "测试",
        kind: "single",
        visibility: "direct",
        targetAgentIds: ["AG-demo-qa"],
        necessary: true,
        context: "已核对上报端记录，还缺接收端的独立核对结论",
      });
    const a = await create(
      "ops",
      "甲单核对退出事件接收覆盖缺口",
      "判断退出率是否可纳入周报",
    );
    const b = await create(
      "dev",
      "乙单核对登录活动上报问题",
      "决定是否重开登录活动",
    );
    for (const n of [a, b])
      await s.api("qa", "take_part", {
        task,
        id: n.id,
        action: "start",
        round: n.round || 1,
        role: "事实核对",
        reason: "独立补证认领",
      });
    const ref = await s.api("qa", "evidence", {
      task,
      source: "qa-independent-src",
      run: "batch-qa-b",
      revision: "1",
      locator: "核对记录第1行",
      body: "原始记录显示当前构建存在退出事件接收样本。",
    });
    const p = await s.login("qa");
    const open = async (id: string) => {
      await p!.goto(s.origin + "/#coop?need=" + id);
      const select = p!.locator('select[aria-label="当前任务"]');
      await select.waitFor();
      if ((await select.inputValue()) !== task) await select.selectOption(task);
      await p!
        .locator('[data-need-id="' + id + '"]')
        .getByRole("button", { name: "提交答复" })
        .click();
    };
    await open(a.id);
    const field = (k: string) => p!.locator('dialog [name="' + k + '"]');
    const text =
      "甲单专用记录，独立补测确认退出事件已到达，附甲单批次原始记录。";
    for (const [k, v] of Object.entries({
      body: text,
      limits: "仅限当前构建与测试设备",
      verify: "按同构建重跑接收核对",
      trigger: "更换构建后复测",
    }))
      await field(k).fill(v);
    await field("kind").selectOption("实验结果");
    await p.locator('dialog [name="refs"][value="' + ref.id + '"]').check();
    await p.waitForFunction(() =>
      Object.keys(sessionStorage).some(
        (k) =>
          k.includes("share_finding") &&
          sessionStorage[k].includes("甲单专用记录"),
      ),
    );
    p.once("dialog", (d) => d.accept());
    await p.reload();
    await p.locator('select[aria-label="当前任务"]').waitFor();
    await open(b.id);
    assert.equal(await field("body").inputValue(), "");
    assert.equal(await p.locator('dialog [name="refs"]:checked').count(), 0);
    await p.reload();
    await open(a.id);
    assert.equal(await field("body").inputValue(), text);
    for (const action of ["cancel", "reopen"])
      await s.api("ops", "manage_need", {
        id: a.id,
        task: "ops-A-R7",
        action,
        reason: "更新测试期限与条件",
      });
    await s.api("qa", "take_part", {
      task,
      id: a.id,
      action: "start",
      round: 2,
    });
    p.once("dialog", (d) => d.accept());
    await p.reload();
    await open(a.id);
    assert.equal(await field("body").inputValue(), "");
    await p.close();
  }
} finally {
  await s.stop();
}
