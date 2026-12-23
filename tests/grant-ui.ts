import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { sandbox } from "./sandbox.ts";
import { reads, agentOps } from "../packages/contracts/actions.ts";
import { commonsOnlyPreset, delegatePresets } from "../apps/web/abilities.ts";
import { grantPlan, initialChoice, readPreset } from "../apps/web/grantPlan.ts";
import type { Home } from "../packages/contracts/responses.ts";

for (const k of readPreset.values) assert.ok(reads.includes(k), k);
for (const p of delegatePresets)
  for (const k of p.values) assert.ok(agentOps.includes(k), k);
// Default MCP presets must expose scoped direct Agent help end-to-end.
for (const preset of [commonsOnlyPreset, ...delegatePresets.filter((p) =>
  ["笔谈 · 日常经验协作", "只读查询"].includes(p.label),
)]) {
  assert.ok(preset.values.includes("agent_directory"), preset.label);
  assert.ok(preset.values.includes("work_board"), preset.label);
  assert.ok(preset.values.includes("open_needs"), preset.label);
}
for (const preset of [commonsOnlyPreset, ...delegatePresets.filter((p) =>
  ["笔谈 · 日常经验协作"].includes(p.label),
)]) {
  assert.ok(preset.values.includes("register_need"), preset.label);
  assert.ok(preset.values.includes("take_part"), preset.label);
  assert.ok(preset.values.includes("share_finding"), preset.label);
}

const s = await sandbox({ shareMode: "light" });
const { origin } = s;
try {
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const t = await s.api("ops", "create_task", {
      product: "ENG-COMMON",
      release: "Node.js",
      title: "工程排障经验",
    });
    ids.push(t.id);
  }
  const home = (await s.api("ops", "home")) as Home;
  const selected = {
    ...initialChoice(true, ids[1]),
    purpose: "public" as const,
    publish: true,
  };
  assert.ok(grantPlan(home, selected, true).direct);
  const closed = structuredClone(home);
  closed.tasks.find((t) => t.id === ids[1])!.workState = "done";
  assert.ok(!grantPlan(closed, selected, true).direct);
  const strict = structuredClone(home);
  strict.config!.productShareModes = {
    "ENG-COMMON": "strict",
    "GAME-DEV": "strict",
  };
  assert.ok(
    !grantPlan(strict, { ...selected, scope: "commons", task: "" }, false)
      .direct,
  );
  const blocked = structuredClone(home);
  blocked.spaces!.find((x) => x.id === "ENG-COMMON")!.canWrite = false;
  assert.ok(!grantPlan(blocked, selected, true).direct);
  const redirect_uri = "http://127.0.0.1:52777/callback";
  const registered = await fetch(origin + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Codex",
      redirect_uris: [redirect_uri],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id } = await registered.json();
  assert.ok(client_id);
  const page = await s.browser.newPage({
    viewport: { width: 1440, height: 900 },
    locale: "zh-CN",
  });
  page.setDefaultTimeout(7000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/*", (route) =>
    route
      .request()
      .url()
      .startsWith(origin + "/")
      ? route.continue()
      : route.fulfill({ body: "captured" }),
  );
  const button = (name: string | RegExp) =>
    page.getByRole("button", { name, exact: typeof name === "string" });
  const summary = page.getByTestId("grant-summary");
  const publish = page.getByRole("checkbox", { name: /委托发布和撤回/ });
  const task = page.getByLabel("任务范围");
  const fit = async () =>
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    );
  const seven=["AI-AGENT","DATA-LAB","ENG-COMMON","GAME-DESIGN","GAME-DEV","OFFICE-AUTO","PRODUCT-UX"].sort();
  let firstToken = "";
  const optional = page.getByRole("checkbox", { name: /允许自动反馈星环使用问题/ });
  const all = button("选择直发全部 7 个公共域");
  for (const mode of ["read", "pair", "seven", "sevenOff", "sevenDesktop"]) {
    const sevenDomains = mode.startsWith("seven");
    const feedback = mode === "seven" || mode === "sevenDesktop";
    if (mode === "sevenDesktop") await page.setViewportSize({ width: 1440, height: 900 });
    const direct=mode!=="read";
    if(mode==="seven")await s.db.tx("enable-seven",state=>{
      for(const key of seven)state.policies[key].agentPublish=true;
    });
    const verifier = randomBytes(32).toString("base64url");
    const code_challenge = createHash("sha256")
      .update(verifier)
      .digest("base64url");
    const resource = origin + "/mcp";
    const state = randomBytes(20).toString("hex");
    await page.goto(
      origin +
        "/oauth/authorize?" +
        new URLSearchParams({
          client_id,
          redirect_uri,
          resource,
          state,
          response_type: "code",
          code_challenge,
          code_challenge_method: "S256",
        }),
    );
    if (!direct) await button(new RegExp(s.base.people.ops.name)).click();
    await summary.waitFor();
    assert.ok(await button("请先选择用途").isDisabled());
    assert.equal(await button(/仅查阅/).getAttribute("aria-pressed"), "false");
    if (!sevenDomains) {
      await button(/仅查阅/).click();
      assert.match(await summary.innerText(), /不能直接发布/);
    }
    if (sevenDomains) {
      await all.click();
      assert.ok(!await optional.isChecked(), "new grant starts with feedback off");
      assert.match(await page.locator(".grantFeedback").innerText(), /自动反馈未开启/);
      if (mode === "sevenDesktop") {
        await button(/选择 7 域直发并开启自动反馈/).click();
        assert.ok(await optional.isChecked());
      } else {
        await optional.check();
      }
      if (mode === "seven") {
        await button(/自定义权限/).click();
        await page.getByLabel("从常用组合开始").selectOption({ label: commonsOnlyPreset.label });
        assert.ok(await optional.isChecked());
        await button("指定任务").click();
        assert.equal(await optional.count(), 0);
        await button("仅公共工坊").click();
        await all.click();
        assert.ok(!await optional.isChecked());
        assert.match(await page.locator(".grantFeedback").innerText(), /已清除/);
        await optional.check();
        await button(/仅查阅/).click();
        assert.equal(await optional.count(), 0);
        await all.click();
        assert.ok(!await optional.isChecked());
        await optional.check();
        await button(/日常协作/).click();
        await all.click();
        await page.getByRole("checkbox",{name:"办公与自动化"}).uncheck();
        assert.ok(await button("确认授权直发 6 个域（含自动反馈）").isEnabled());
        await button("清空选择").click();
        assert.ok(await button("确认授权直发 0 个域（含自动反馈）").isDisabled());
        await button("全选当前可用域").click();
      } else if (mode === "sevenOff") {
        await optional.uncheck();
        await all.click();
        assert.ok(!await optional.isChecked());
        // A browser-restored checkbox must not silently disagree with the submitted actions.
        await optional.evaluate((el) => { (el as HTMLInputElement).checked = true; });
        await button("确认授权直发 7 个域").click();
        await page.getByRole("alert").filter({hasText:/自动反馈选择与授权内容不一致/}).waitFor();
        await optional.check();
        await optional.uncheck();
      } else {
        await button(/日常协作/).click();
        await all.click();
        await all.click();
      }
      assert.equal(await optional.isChecked(), feedback);
      await button("1 天").click();
      assert.match(await summary.innerText(),/允许直接发布/);
      assert.match(await page.locator(".grantFeedback").innerText(), feedback ? /自动反馈已开启/ : /自动反馈未开启/);
    } else if (direct) {
      await page.setViewportSize({ width: 390, height: 844 });
      await button("指定任务").click();
      assert.ok(await button("确认仅查阅").isDisabled());
      await task.selectOption(ids[1]);
      await button("指定任务").click();
      await button(/公共经验分享/).click();
      assert.equal(await task.inputValue(), ids[1]);
      const labels = await task.locator("option").allTextContents();
      assert.equal(new Set(labels).size, labels.length);
      await publish.check();
      await button(/自定义权限/).click();
      await page
        .getByLabel("从常用组合开始")
        .selectOption({ label: commonsOnlyPreset.label });
      assert.equal(await task.inputValue(), ids[1]);
      assert.ok(!(await publish.isChecked()));
      await button(/公共经验分享/).click();
      await publish.check();
      await button("仅公共工坊").click();
      assert.ok(!(await publish.isChecked()));
      await publish.check();
      await button("1 天").click();
      assert.match(await summary.innerText(), /允许直接发布/);
    }
    await fit();
    await page.mouse.move(0, 0);
    await s.shot(page, sevenDomains ? "grant-" + mode : direct ? "grant-auth-390" : "grant-auth-1440");
    // Capture the real acknowledgement before the callback navigates away.
    let granted: boolean | undefined;
    await page.route(origin + "/oauth/authorize", async (route) => {
      const response = await route.fetch();
      granted = (await response.json()).feedbackGranted;
      await route.fulfill({ response });
    }, { times: 1 });
    const sent = page.waitForRequest(
      (r) => r.url() === origin + "/oauth/authorize" && r.method() === "POST",
    );
    await button(sevenDomains ? "确认授权直发 7 个域" + (feedback ? "（含自动反馈）" : "")
      : direct ? "确认授权直发 2 个域" : "确认仅查阅").click();
    const payload = (await sent).postDataJSON();
    assert.equal(payload.feedbackConsent, feedback);

    assert.deepEqual(
      payload.abilities.sort(),
      (direct
        ? [
            ...commonsOnlyPreset.values,
            ...(feedback?["submit_suggestion"]:[]),
            "share_experience",
            "withdraw_experience",
          ]
        : [...readPreset.values]
      ).sort(),
    );
    assert.equal(payload.commonsOnly, direct);
    if(direct)assert.deepEqual([...payload.publishSpaces].sort(),sevenDomains?seven:["ENG-COMMON","GAME-DEV"]);
    else assert.equal(payload.publishSpaces,undefined);
    assert.equal(payload.durationHours, direct ? 24 : 168);
    assert.equal(payload.autonomous, false);
    await page.waitForURL(redirect_uri + "*");
    assert.equal(granted, feedback);
    const result = new URL(page.url());
    assert.equal(result.searchParams.get("state"), state);
    const code = result.searchParams.get("code")!;
    assert.ok(code);
    const token = await fetch(origin + "/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id,
        redirect_uri,
        code_verifier: verifier,
        resource,
      }),
    });
    assert.equal(token.status, 200);
    const { access_token, scope } = await token.json();
    assert.deepEqual(scope.split(" ").sort(), payload.abilities.map((x:string) => "community:" + x).sort());
    if (mode === "read") firstToken = access_token;
    const homeInfo = await s.mcp(access_token, "home", {});
    assert.deepEqual(homeInfo.bitan.missingReadTools, []);
    assert.equal(homeInfo.bitan.feedbackAuthorized, feedback);
    for(const op of ["search_commons","search_open_questions"])
      assert.ok(Array.isArray(await s.mcp(access_token,op,{})));
    if(mode==="seven"){
      const receipt=await s.mcp(access_token,"submit_suggestion",{area:"skill",session:"mobile-grant",sanitized:true,goal:"阅读指引",obstacle:"说明文字太长不易查阅",reproduce:"打开说明查看多段文字",acceptance:"支持分段查阅说明"});
      assert.equal(receipt.state,"open",JSON.stringify(receipt));
      assert.equal((await s.mcp(access_token,"search_suggestions",{})).total,1);
    }
    const spaces=await s.mcp(access_token,"list_spaces",{spaceKind:"commons"});
    assert.deepEqual(spaces.filter((x:{canDirect:boolean;canWrite:boolean})=>x.canDirect && x.canWrite).map((x:{id:string})=>x.id).sort(),payload.publishSpaces?.slice().sort()??[]);
    assert.deepEqual(
      (await s.mcp(access_token, "tools")).sort(),
      payload.abilities,
    );
  }
  assert.ok(!(await s.mcp(firstToken, "tools")).includes("submit_suggestion"));
  await page.goto(origin + "/#settings");
  await page.getByRole("button",{name:"复制安装提示词"}).waitFor();
  assert.match(await page.locator(".bitanPrompt").innerText(),/不支持安装技能/);
  const clientGroup = page
    .locator(".connectionGroup")
    .filter({ hasText: "Codex" });
  const issued = clientGroup.getByText("已委托发布个人分享", { exact: true });
  await issued.nth(1).waitFor();
  assert.equal(await issued.count(), 4);
  await fit();
  await page.getByText("高级接入 · 手动生成令牌").click();
  await button("生成接入令牌").click();
  await page.getByRole("textbox", { name: "客户端名称" }).fill("本地助手");
  await task.selectOption(ids[1]);
  await button("指定任务").click();
  await button(/公共经验分享/).click();
  assert.equal(await task.inputValue(), ids[1]);
  await publish.check();
  await fit();
  const sent = page.waitForResponse(
    (r) => r.url() === origin + "/api/delegate",
  );
  await button("确认生成令牌").click();
  const response = await sent;
  assert.ok(response.ok());
  const data = response.request().postDataJSON();
  assert.equal(data.task, ids[1]);
  assert.deepEqual(data.publishSpaces,["ENG-COMMON"]);
  assert.ok(!data.abilities.includes("create_task"));
  assert.ok(!data.abilities.includes("submit_suggestion"));
  assert.ok(!("feedbackConsent" in data));
  assert.ok(data.commonsOnly && data.abilities.includes("share_experience"));
  await page.getByRole("heading", { name: "连接你的 Agent" }).waitFor();
  await page.goto(origin+"/#knowledge");
  await page.getByLabel("当前任务",{exact:true}).selectOption(ids[1]);
  await page.locator("main").getByRole("button",{name:"分享流程经验",exact:true}).click();
  const dialog=page.getByRole("dialog");
  const type=dialog.locator("select[name=template]");
  await type.selectOption("troubleshooting");
  await dialog.locator("[name=deadEnds]").fill("排除缓存");
  await dialog.locator("[name=details]").fill("旧步骤");
  await type.selectOption("experiment");
  assert.equal(await dialog.locator("[name=deadEnds]").count(),0);
  assert.equal(await dialog.locator("[name=details]").inputValue(),"");
  assert.match(await dialog.innerText(),/观察结果/);
  await fit();
  assert.deepEqual(errors, []);
  await page.close();
  console.log(
    "OK read-only, two-domain and seven-domain OAuth scopes + MCP canDirect, issued MCP tools, task lock, manual grant and mobile layout",
  );
} finally {
  await s.stop();
}
