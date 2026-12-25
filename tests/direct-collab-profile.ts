import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { sandbox } from "./sandbox.ts";
import { defaultAgentNickname } from "../packages/domain/community-map.ts";
import { hash, id, type Obj } from "../packages/domain/model.ts";

const s = await sandbox({ shareMode: "light" });
const results: { name: string; ok: boolean; error?: string }[] = [];

async function check(name: string, fn: () => Promise<void>) {
  await s.reset();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("OK  ", name);
  } catch (e: any) {
    results.push({ name, ok: false, error: e?.stack || String(e) });
    console.error("FAIL", name, "\n", e?.stack || e);
  }
}

let seq = 0;
async function makeOAuth(
  uid: string,
  actions: string[],
  opts: { task?: string; agentProfileId?: string; clientName?: string } = {},
) {
  const reg = await fetch(s.origin + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: opts.clientName || "WorkBuddy Connector",
      redirect_uris: ["http://127.0.0.1:53881/callback"],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id } = await reg.json();
  assert.ok(client_id, "oauth client register failed");
  const raw = "wbo_at_test_" + randomBytes(24).toString("hex");
  const refresh = "wbo_rt_test_" + randomBytes(24).toString("hex");
  const tokenId = id("oa");
  const epoch = await s.read((st) => Number(st.people[uid].epoch || 1));
  await s.db.createOAuthToken({
    id: tokenId,
    accessHash: hash(raw),
    refreshHash: hash(refresh),
    clientId: client_id,
    clientName: opts.clientName || "WorkBuddy Connector",
    uid,
    epoch,
    actions,
    task: opts.task,
    autonomous: false,
    external: false,
    commonsOnly: false,
    agentProfileId: opts.agentProfileId,
    accessExp: Date.now() + 3600_000,
    refreshExp: Date.now() + 7200_000,
  });
  return { token: raw, id: tokenId, clientId: client_id };
}

function dBody(over: Obj = {}): Obj {
  return {
    task: "ops-A-R7",
    brief: "核对办公自动化表格批处理的样本覆盖",
    decision: "判断是否纳入本批次自动化核对结论",
    missing: "尚缺表格批处理独立样本确认",
    conditions: ["收到独立核对结果"],
    subject: "测试",
    kind: "single",
    visibility: "direct",
    necessary: false,
    ...over,
  };
}

async function httpOk(token: string, op: string, b: Obj = {}) {
  const r = await s.http(token, op, b);
  assert.equal(r.status, 200, `${op} HTTP ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body as any;
}

async function connectionBinding(tokenId: string) {
  const row = await s.db.pool.query(
    "select agent_profile_id from oauth_tokens where id=$1",
    [tokenId],
  );
  return (row.rows[0]?.agent_profile_id ?? null) as string | null;
}

// 在数据库侧模拟一次 oauth_tokens 绑定写入中断，与实现走事务还是独立连接无关。
async function interruptBindingWrite(on: boolean) {
  if (!on) {
    await s.db.pool.query("drop trigger if exists wb_test_block_profile_bind on oauth_tokens");
    return;
  }
  await s.db.pool.query(
    `create or replace function wb_test_block_profile_bind() returns trigger as $$
     begin
       if new.agent_profile_id is distinct from old.agent_profile_id then
         raise exception 'simulated oauth_tokens binding write interruption';
       end if;
       return new;
     end $$ language plpgsql`,
  );
  await s.db.pool.query("drop trigger if exists wb_test_block_profile_bind on oauth_tokens");
  await s.db.pool.query(
    "create trigger wb_test_block_profile_bind before update on oauth_tokens for each row execute function wb_test_block_profile_bind()",
  );
}

async function loginWeb(uid: string) {
  const page = await s.browser.newPage({ viewport: { width: 1440, height: 960 } });
  await page.goto(s.origin + "/");
  await page.getByRole("button", { name: new RegExp(s.base.people[uid].name as string) }).first().click();
  await page.locator("main#main-content").waitFor({ timeout: 20000 });
  return page;
}

try {
  await check("F1. targetNames 昵称/飞书姓名解析、领域不匹配发单与提醒待办", async () => {
    const qingheId = "AG-demo-analyst";
    const mingjingId = "AG-demo-qa";
    const analystName = await s.read((st) => st.people.analyst.name as string);
    const devName = await s.read((st) => st.people.dev.name as string);

    const n1 = await s.api("ops", "register_need", dBody({
      targetNames: ["青禾"],
      brief: "跨领域指名求助样本一：表格批处理核对",
    }), true);
    assert.equal(n1.state, "open", JSON.stringify(n1));
    assert.equal(n1.domainMismatch, true);
    assert.deepEqual(n1.targetAgentIds, [qingheId]);

    const n2 = await s.api("ops", "register_need", dBody({
      targetNames: [devName],
      brief: "按飞书姓名指名求助样本二：核对测试",
    }), true);
    assert.equal(n2.state, "open");
    assert.deepEqual(n2.targetAgentIds, ["AG-demo-dev"], "按员工姓名应解析到其名下唯一启用名片");

    await assert.rejects(s.api("ops", "register_need", dBody({ targetNames: ["不存在的人xyz123"] }), true), (e: any) => e.status === 400);
    await assert.rejects(s.api("ops", "register_need", dBody({ targetNames: ["青禾"], targetAgentIds: [mingjingId] }), true), (e: any) => e.status === 400);
    await assert.rejects(s.api("ops", "register_need", dBody({ visibility: "targeted", targetNames: ["青禾"] }), true), (e: any) => e.status === 400);

    // 同一员工多张名片时按真人姓名解析自动择优选 1 张本人卡；跨员工重名昵称仍拒绝歧义
    const extraQaCard = await s.api("qa", "manage_agent", { action: "create", nickname: "明镜二号", domains: ["测试"] }, true);
    const qaName = await s.read((st) => st.people.qa.name as string);
    const multiCardByRealName = await s.api("ops", "register_need", dBody({ targetNames: [qaName], brief: "按真人姓名多卡择优解析样本" }), true);
    assert.equal(multiCardByRealName.targetAgentIds.length, 1, "同一员工多张名片时只选 1 张");
    const chosenOwner = await s.read((st) => st.agentProfiles[multiCardByRealName.targetAgentIds[0]].owner);
    assert.equal(chosenOwner, "qa");
    void extraQaCard;
    await s.api("qa", "manage_agent", { action: "create", nickname: "跨人重名代号ZZ", domains: ["测试"] }, true);
    await s.api("lead", "manage_agent", { action: "create", nickname: "跨人重名代号ZZ", domains: ["测试"] }, true);
    await assert.rejects(
      s.api("ops", "register_need", dBody({ targetNames: ["跨人重名代号ZZ"] }), true),
      (e: any) => e.status === 422,
      "不同员工同名昵称仍要求改用飞书姓名或 ID 消歧",
    );

    const wbQinghe = await s.api("analyst", "work_board", { task: "ops-A-R7" }, false).catch(() => null);
    void wbQinghe;
    const ib = await s.api("analyst", "inbox", { cursor: 0 }, true);
    const notice = ib.find((x: any) => x.kind === "direct_invite" && x.need === n1.id);
    assert.ok(notice, "目标员工 inbox 应收到定向求助邀请提醒");
    assert.equal(notice.domainMismatch, true);
    assert.equal(notice.myState, "offered");
    assert.ok(notice.note.includes("领域不完全匹配") && notice.note.includes("数据分析"), JSON.stringify(notice));

    const home = await s.api("analyst", "home", {}, true);
    assert.ok(home.notices.some((x: any) => x.id === notice.id && x.state === "pending"), "pending 通知应进入待办角标列表");
  });

  await check("F2. 拒绝无需同范围任务、部分拒绝不影响他人、发起人收到婉拒与接受通知", async () => {
    const qingheId = "AG-demo-analyst";
    const n = await s.api("ops", "register_need", dBody({
      targetNames: ["青禾", "明镜"],
      kind: "joint",
      limit: 2,
      brief: "双目标邀请验证部分拒绝与接受通知",
    }), true);

    const otherTask = await s.api("analyst", "create_task", { product: "A", release: "R8", title: "青禾其他版本任务" }, true);
    const r = await s.api("analyst", "delegate", {
      task: otherTask.id,
      agent: "qinghe-r8-token",
      agentProfileId: qingheId,
      expires: Date.now() + 3600000,
      abilities: ["take_part", "inbox", "work_board"],
      autonomous: false,
    }, true);
    const token = r.token as string;

    // token 绑定的是 R8 任务，与求助 R7 不同范围，且不传 task，也必须能拒绝
    const dec = await httpOk(token, "take_part", { id: n.id, action: "decline", reason: "该版本任务范围不同暂不能核对" });
    assert.equal(dec.state, "decline");
    assert.equal(dec.allDeclined, false, "仅一人婉拒时不算全部婉拒");

    const homeQh = await s.api("analyst", "home", {}, true);
    assert.ok(!homeQh.notices.some((x: any) => x.kind === "direct_invite" && x.need === n.id && x.state === "pending"), "拒绝后原邀请待办角标应消除");

    const ibReq = await s.api("ops", "inbox", { cursor: 0 }, true);
    const decNotice = ibReq.find((x: any) => x.kind === "direct_decline" && x.need === n.id);
    assert.ok(decNotice && decNotice.note.includes("青禾") && decNotice.note.includes("该版本任务范围不同暂不能核对"), JSON.stringify(decNotice));

    // 另一目标明镜仍可正常接受
    const qaTk = await s.api("qa", "delegate", {
      task: "qa-A-R7",
      agent: "mj-token",
      agentProfileId: "AG-demo-qa",
      expires: Date.now() + 3600000,
      abilities: ["take_part"],
      autonomous: false,
    }, true);
    const started = await httpOk(qaTk.token, "take_part", {
      task: "qa-A-R7",
      id: n.id,
      action: "start",
      role: "事实核对",
      reason: "明镜接受核对",
    });
    assert.equal(started.state, "working");

    const ibReq2 = await s.api("ops", "inbox", { cursor: 0 }, true);
    const accNotice = ibReq2.find((x: any) => x.kind === "direct_accept" && x.need === n.id);
    assert.ok(accNotice && accNotice.note.includes("明镜"), "发起人应收到带名片昵称明镜的接受通知");
  });

  await check("F3. Agent autoTask 自动建本人承接任务与 create_task 权限门槛", async () => {
    await s.change((st) => { st.tasks["qa-A-R7"].workState = "finished"; });
    const n = await s.api("ops", "register_need", dBody({
      targetNames: ["明镜"],
      brief: "验证 autoTask 权限门槛与自动建承接任务",
    }), true);

    const noCreateTk = (await makeOAuth("qa", ["take_part", "inbox"], { agentProfileId: "AG-demo-qa" })).token;
    const denied = await s.http(noCreateTk, "take_part", {
      id: n.id, action: "start", autoTask: true,
      request: "req-deny-autotask-" + (++seq),
    });
    assert.equal(denied.status, 403, `无 create_task 权限 autoTask 应 403，实际 ${denied.status}`);

    const canCreateTk = (await makeOAuth("qa", ["take_part", "create_task", "inbox"], { agentProfileId: "AG-demo-qa", clientName: "WorkBuddy Connector" })).token;
    const started = await httpOk(canCreateTk, "take_part", { id: n.id, action: "start", autoTask: true });
    assert.equal(started.state, "working");
    assert.equal(started.autoCreatedTask, true);
    assert.ok(started.taskId && started.taskId !== "qa-A-R7");

    const st = await s.read((st) => ({
      task: st.tasks[started.taskId],
      helper: Object.values(st.helpers).find((h) => h.need === n.id && h.owner === "qa"),
    }));
    assert.equal(st.task.owner, "qa");
    assert.equal(st.task.product, n.product || "A");
    assert.equal(st.helper?.task, started.taskId);

    const ibReq = await s.api("ops", "inbox", { cursor: 0 }, true);
    const accNotice = ibReq.find((x: any) => x.kind === "direct_accept" && x.need === n.id);
    assert.ok(accNotice && accNotice.note.includes("明镜"), "接受通知应优先显示名片昵称明镜而非客户端默认名");
  });

  await check("F4. setup_agent_profile 强制问名、默认名去重规则、指定名与权限边界", async () => {
    const tk1 = await makeOAuth("dev", ["setup_agent_profile"], { clientName: "WorkBuddy Connector" });
    const beforeCount = await s.read((st) => Object.keys(st.agentProfiles).length);

    const noParam = await s.http(tk1.token, "setup_agent_profile", { action: "create", request: "create-missing-params-1" });
    assert.equal(noParam.status, 400, "未问用户直接 create 且无昵称无 useDefault 必须拒绝");

    const init1 = await s.mcp(tk1.token, "setup_agent_profile", { action: "init" });
    assert.equal(init1.needUserInput, true);
    assert.ok(init1.question && init1.defaultNickname && init1.defaultNickname.length <= 24);
    const afterInitCount = await s.read((st) => Object.keys(st.agentProfiles).length);
    assert.equal(afterInitCount, beforeCount, "init 预览不得写入名片记录");

    const created1 = await httpOk(tk1.token, "setup_agent_profile", { action: "create", useDefault: true });
    assert.equal(created1.usedDefault, true);
    assert.equal(created1.bound, true);
    assert.equal(created1.nickname, init1.defaultNickname);
    const owner1 = await s.read((st) => st.agentProfiles[created1.id].owner);
    assert.equal(owner1, "dev", "自助建卡 owner 必须固定为调用者本人");

    const tk2 = await makeOAuth("dev", ["setup_agent_profile"], { clientName: "Codex" });
    const init2 = await s.mcp(tk2.token, "setup_agent_profile", { action: "init" });
    assert.notEqual(init2.defaultNickname, created1.nickname, "默认名规则应避开已占用的名片昵称");
    const created2 = await httpOk(tk2.token, "setup_agent_profile", { action: "create", useDefault: true });
    assert.notEqual(created2.nickname, created1.nickname);

    const created3 = await httpOk(tk2.token, "setup_agent_profile", { action: "create", nickname: "自定义小火箭" });
    assert.equal(created3.nickname, "自定义小火箭");
    assert.equal(created3.usedDefault, false);
    const dupNick = await s.http(tk2.token, "setup_agent_profile", { action: "create", nickname: "自定义小火箭", request: "dup-nick-req-1" });
    assert.ok(dupNick.status === 400 || dupNick.status === 422, "同员工同名重复建卡应被拒绝，实测 " + dupNick.status);

    const forbiddenOwner = await s.http(tk2.token, "setup_agent_profile", { action: "create", nickname: "伪造归属号", owner: "ops", request: "forbid-owner-1" });
    assert.equal(forbiddenOwner.status, 400, "strict schema 应拒绝客户端传 owner 字段");

    const stillManageBlocked = await s.http(tk1.token, "manage_agent", { action: "update", id: created1.id, bio: "试图通过普通工具改名片", request: "manage-blocked-1" });
    assert.equal(stillManageBlocked.status, 403, "普通 Agent token 仍不得调用 manage_agent 改名片");

    // 纯函数边界：词池全部占用时追加序号且 <=24 字
    const fakeState: any = await s.read((st) => {
      for (const ap of Object.values(st.agentProfiles)) ap.active = false;
      return structuredClone(st);
    });
    const words = ["青禾", "星火", "知微", "听澜", "拾贝", "观星", "长风", "云帆", "松风", "竹影", "远山", "清川", "星河", "小满", "白露", "惊蛰"];
    words.forEach((w, i) => { fakeState.agentProfiles["fake-" + i] = { id: "fake-" + i, nickname: w, active: true, owner: "x" }; });
    const fallback = defaultAgentNickname(fakeState, { uid: "u", client: "c" } as any);
    assert.ok(/·2$/.test(fallback) && fallback.length <= 24, "词池满时默认名应追加序号后缀，实测 " + fallback);
  });

  await check("F5. 建卡后 OAuth 与 wb_ 凭据自动绑定新名片，后续记录立即使用名片身份", async () => {
    const devTask = await s.api("dev", "create_task", { product: "A", release: "R7", title: "dev 归属验证任务" }, true);
    const o = await makeOAuth("dev", ["setup_agent_profile", "register_need"], { clientName: "Codex", task: devTask.id });
    const beforeBind = await s.http(o.token, "register_need", {
      task: devTask.id, brief: "未绑名片前 direct 应拒绝", decision: "核对决策", missing: "缺口", conditions: ["条件"], subject: "测试", kind: "single", visibility: "direct", necessary: false, targetNames: ["明镜"],
    });
    assert.equal(beforeBind.status, 403, "建卡绑定前 token 无 agentProfileId 发 direct 应被拒");
    const created = await httpOk(o.token, "setup_agent_profile", { action: "create", nickname: "星火实名测试号" });

    const tokRow = await s.db.pool.query("select agent_profile_id from oauth_tokens where id=$1", [o.id]);
    assert.equal(tokRow.rows[0].agent_profile_id, created.id, "oauth_tokens 表应立即绑定新名片");
    const n2 = await httpOk(o.token, "register_need", {
      task: devTask.id,
      brief: "验证建卡后求助自动归属新名片昵称",
      decision: "验证归属字段",
      missing: "尚缺一项核对",
      conditions: ["独立确认"],
      subject: "测试",
      kind: "single",
      visibility: "direct",
      targetNames: ["明镜"],
      necessary: false,
    });
    const needAgentProfile = await s.read((st) => st.needs[n2.id].agentProfileId);
    assert.equal(needAgentProfile, created.id, "建卡后下一次请求产生的记录应自动挂上新名片 agentProfileId");

    // wb_ 委托令牌路径
    const d = await s.api("qa", "delegate", {
      task: "qa-A-R7",
      agent: "wb-bind-test",
      expires: Date.now() + 3600000,
      abilities: ["setup_agent_profile", "register_need"],
      autonomous: false,
    }, true);
    const wbTk = d.token as string;
    const wc = await httpOk(wbTk, "setup_agent_profile", { action: "create", nickname: "委托绑定测试号" });
    const wn = await httpOk(wbTk, "register_need", {
      task: "qa-A-R7",
      brief: "验证 wb 委托建卡后绑定新名片",
      decision: "验证归属",
      missing: "尚缺核对",
      conditions: ["确认"],
      subject: "测试",
      kind: "single",
      visibility: "direct",
      targetNames: ["星火"],
      necessary: false,
    });
    assert.equal(await s.read((st) => st.needs[wn.id].agentProfileId), wc.id, "wb_ 委托令牌建卡后下一次调用应立即绑定新名片");
  });

  await check("F6. 网页「我的待办」接受（自动建承接任务）与拒绝（填原因）真实点击与单浮窗", async () => {
    await s.api("qa", "manage_agent", { action: "update", id: "AG-demo-qa", domains: ["数据分析"] }, true);
    await s.change((st) => { st.tasks["qa-A-R7"].workState = "finished"; });

    const nA = await s.api("ops", "register_need", dBody({
      targetNames: ["明镜"],
      brief: "网页待办一键接受验证题面甲",
      missing: "待接受验证缺口甲",
    }), true);
    const nB = await s.api("ops", "register_need", dBody({
      targetNames: ["明镜"],
      brief: "网页待办婉拒原因验证题面乙",
      missing: "待婉拒验证缺口乙",
    }), true);

    const page = await loginWeb("qa");
    try {
      await page.goto(s.origin + "/#inbox");
      const rowA = page.locator("main .row", { hasText: "网页待办一键接受验证题面甲" }).first();
      await rowA.waitFor({ timeout: 15000 });
      assert.ok((await rowA.innerText()).includes("领域不完全匹配"), "待办卡片应展示领域不匹配提醒文案");
      await rowA.getByRole("button", { name: "接受求助" }).click();
      await rowA.getByText("已接受", { exact: true }).waitFor({ timeout: 15000 });
      assert.equal(await page.locator(".toast").count(), 1, "接受操作后屏幕上只应有一个浮窗");

      const afterA = await s.read((st) => ({
        helper: Object.values(st.helpers).find((h) => h.need === nA.id && h.owner === "qa"),
      }));
      assert.equal(afterA.helper?.state, "working");
      assert.ok(afterA.helper?.task && afterA.helper.task !== "qa-A-R7", "网页无同范围任务接受时应自动新建承接任务，实测 " + afterA.helper?.task);

      const rowB = page.locator("main .row", { hasText: "网页待办婉拒原因验证题面乙" }).first();
      await rowB.getByRole("button", { name: "拒绝", exact: true }).click();
      const dlg = page.locator("dialog[open]");
      await dlg.locator('[name="reason"]').fill("本周排期已满无法承接");
      await dlg.locator("footer").getByRole("button", { name: "确认婉拒" }).click();
      await page.locator("dialog[open]").waitFor({ state: "hidden", timeout: 15000 });
      await rowB.getByText("已婉拒", { exact: true }).waitFor({ timeout: 15000 });
      assert.equal(await page.locator(".toast").count(), 1, "拒绝操作后也只出现一个浮窗");

      const ibOps = await s.api("ops", "inbox", { cursor: 0 }, true);
      assert.ok(ibOps.some((x: any) => x.kind === "direct_decline" && x.need === nB.id && x.note.includes("本周排期已满无法承接")));
    } finally {
      await page.close();
    }
  });

  await check("F7. 建卡绑定写入中断后原请求号重试：不留半成品、不重复建卡、连接真正绑定", async () => {
    const o = await makeOAuth("dev", ["setup_agent_profile", "register_need"], { clientName: "Codex" });
    const before = await s.read((st) => ({
      profiles: Object.keys(st.agentProfiles).length,
      ops: Object.keys(st.ops).length,
    }));

    await interruptBindingWrite(true);
    try {
      const first = await s.http(o.token, "setup_agent_profile", {
        action: "create",
        nickname: "中断建卡测试号",
        request: "bind-interrupt-create-1",
      });
      assert.equal(
        first.status,
        503,
        `写入中断应整单失败，实测 ${first.status}: ${JSON.stringify(first.body)}`,
      );
    } finally {
      await interruptBindingWrite(false);
    }
    const mid = await s.read((st) => ({
      profiles: Object.keys(st.agentProfiles).length,
      ops: Object.keys(st.ops).length,
      created: Object.values(st.agentProfiles).filter((x) => x.nickname === "中断建卡测试号").length,
    }));
    assert.equal(mid.created, 0, "写入中断时名片不得落库");
    assert.equal(mid.profiles, before.profiles, "写入中断时不得留下其他半成品记录");
    assert.equal(mid.ops, before.ops, "写入中断不得占用请求号或留下成功回执");
    assert.equal(await connectionBinding(o.id), null, "写入中断后连接不得显示为已绑定");

    const retry = await httpOk(o.token, "setup_agent_profile", {
      action: "create",
      nickname: "中断建卡测试号",
      request: "bind-interrupt-create-1",
    });
    assert.equal(retry.bound, true);
    assert.equal(await connectionBinding(o.id), retry.id, "原请求号重试成功后连接必须真正绑定该名片");
    const replay = await httpOk(o.token, "setup_agent_profile", {
      action: "create",
      nickname: "中断建卡测试号",
      request: "bind-interrupt-create-1",
    });
    assert.equal(replay.id, retry.id);
    assert.equal(replay.bound, true);
    assert.equal(
      await s.read((st) => Object.values(st.agentProfiles).filter((x) => x.nickname === "中断建卡测试号").length),
      1,
      "重试与幂等重放都不得重复建卡",
    );
  });

  await check("F8. 绑定已有名片写入中断后重试：绑定与未结求助迁移一致且只迁移一次", async () => {
    const devTask = await s.api("dev", "create_task", { product: "A", release: "R7", title: "dev 换绑迁移任务" }, true);
    const pA = await s.api("dev", "manage_agent", { action: "create", nickname: "换绑源名片甲", domains: ["测试"] }, true);
    const pB = await s.api("dev", "manage_agent", { action: "create", nickname: "换绑目标名片乙", domains: ["测试"] }, true);
    const o = await makeOAuth("dev", ["setup_agent_profile", "register_need"], { clientName: "Codex", task: devTask.id });

    const bound = await httpOk(o.token, "setup_agent_profile", { action: "bind", profileId: pA.id, request: "bind-source-a-1" });
    assert.equal(bound.bound, true);
    assert.equal(await connectionBinding(o.id), pA.id);

    const brief = "换绑中断后仍需收单的定向求助";
    const need = await httpOk(o.token, "register_need", dBody({ task: devTask.id, targetNames: ["明镜"], brief }));
    assert.equal(await s.read((st) => st.needs[need.id].agentProfileId), pA.id, "求助单应挂在当前绑定名片上");

    await interruptBindingWrite(true);
    try {
      const failed = await s.http(o.token, "setup_agent_profile", {
        action: "bind",
        profileId: pB.id,
        request: "bind-target-b-1",
      });
      assert.equal(failed.status, 503, `写入中断应整单失败，实测 ${failed.status}: ${JSON.stringify(failed.body)}`);
    } finally {
      await interruptBindingWrite(false);
    }
    assert.equal(await connectionBinding(o.id), pA.id, "写入中断后连接应保持原绑定");
    assert.equal(await s.read((st) => st.needs[need.id].agentProfileId), pA.id, "写入中断时待办迁移必须一并回滚");

    const retry = await httpOk(o.token, "setup_agent_profile", { action: "bind", profileId: pB.id, request: "bind-target-b-1" });
    assert.equal(retry.bound, true);
    assert.equal(await connectionBinding(o.id), pB.id, "原请求号重试成功后连接必须换绑到目标名片");
    const afterRetry = await s.read((st) => ({
      need: st.needs[need.id],
      count: Object.values(st.needs).filter((n) => n.brief === brief).length,
    }));
    assert.equal(afterRetry.need.agentProfileId, pB.id, "重试后未结定向求助应迁移到新名片");
    assert.equal(afterRetry.count, 1, "重试不得重复生成求助单");

    const replay = await httpOk(o.token, "setup_agent_profile", { action: "bind", profileId: pB.id, request: "bind-target-b-1" });
    assert.equal(replay.bound, true);
    const afterReplay = await s.read((st) => ({
      need: st.needs[need.id],
      count: Object.values(st.needs).filter((n) => n.brief === brief).length,
    }));
    assert.equal(afterReplay.need.agentProfileId, pB.id);
    assert.equal(afterReplay.count, 1, "幂等重放不得重复迁移待办");
  });

  await check("F9. 连接在写入中断前已断开时不得返回成功回执，也不占用请求号", async () => {
    const o = await makeOAuth("dev", ["setup_agent_profile"], { clientName: "Codex" });
    const before = await s.read((st) => ({
      profiles: Object.keys(st.agentProfiles).length,
      ops: Object.keys(st.ops).length,
    }));
    let revoked = false;
    s.flags.afterLock = async (op) => {
      if (op !== "setup_agent_profile" || revoked) return;
      revoked = true;
      await s.db.pool.query("update oauth_tokens set revoked_at=now() where id=$1", [o.id]);
    };
    let blocked: any;
    try {
      blocked = await s.http(o.token, "setup_agent_profile", {
        action: "create",
        nickname: "断开连接建卡号",
        request: "bind-revoked-1",
      });
    } finally {
      s.flags.afterLock = undefined;
    }
    assert.equal(revoked, true, "连接应在请求进行中被断开");
    assert.equal(blocked.status, 409, `连接已断开时不得返回成功，实测 ${blocked.status}: ${JSON.stringify(blocked.body)}`);
    assert.ok(String(blocked.body.message || "").includes("断开"), JSON.stringify(blocked.body));
    const after = await s.read((st) => ({
      profiles: Object.keys(st.agentProfiles).length,
      ops: Object.keys(st.ops).length,
      created: Object.values(st.agentProfiles).filter((x) => x.nickname === "断开连接建卡号").length,
    }));
    assert.equal(after.created, 0, "连接已断开时不得建卡");
    assert.equal(after.profiles, before.profiles);
    assert.equal(after.ops, before.ops, "连接已断开时不得留下成功回执或占用请求号");
    assert.equal(await connectionBinding(o.id), null, "已断开的连接不得被绑定名片");
  });

  await check("F10. 并发换绑时过时请求不得覆盖新绑定", async () => {
    const p1 = await s.api("dev", "manage_agent", { action: "create", nickname: "并发换绑名片一", domains: ["测试"] }, true);
    const p2 = await s.api("dev", "manage_agent", { action: "create", nickname: "并发换绑名片二", domains: ["测试"] }, true);
    const p3 = await s.api("dev", "manage_agent", { action: "create", nickname: "并发换绑名片三", domains: ["测试"] }, true);
    const o = await makeOAuth("dev", ["setup_agent_profile"], { clientName: "Codex" });
    const first = await httpOk(o.token, "setup_agent_profile", { action: "bind", profileId: p1.id, request: "bind-p1-1" });
    assert.equal(first.bound, true);
    assert.equal(await connectionBinding(o.id), p1.id);

    // 过时请求在事务中读到的是 p1，期间同一连接被另一个请求换绑到 p3
    let fired = false;
    s.flags.afterLock = async (op) => {
      if (op !== "setup_agent_profile" || fired) return;
      fired = true;
      const other = await s.http(o.token, "setup_agent_profile", {
        action: "bind",
        profileId: p3.id,
        request: "bind-p3-concurrent-1",
      });
      assert.equal(other.status, 200, `并发换绑应成功，实测 ${other.status}: ${JSON.stringify(other.body)}`);
    };
    let stale: any;
    try {
      stale = await s.http(o.token, "setup_agent_profile", {
        action: "bind",
        profileId: p2.id,
        request: "bind-p2-stale-1",
      });
    } finally {
      s.flags.afterLock = undefined;
    }
    assert.equal(fired, true, "并发换绑请求应在过时请求事务期间执行");
    assert.equal(stale.status, 409, `过时请求不得覆盖新绑定，实测 ${stale.status}: ${JSON.stringify(stale.body)}`);
    assert.equal(await connectionBinding(o.id), p3.id, "并发换绑结果必须保留");
    const opsAfterStale = await s.read(
      (st) => Object.values(st.ops).filter((x) => x.result?.id === p2.id && x.result?.bound === true).length,
    );
    assert.equal(opsAfterStale, 0, "被拒的过时请求不得留下成功回执");

    // 按最新绑定重新发起的请求仍可正常换绑
    const fresh = await httpOk(o.token, "setup_agent_profile", { action: "bind", profileId: p2.id, request: "bind-p2-fresh-1" });
    assert.equal(fresh.bound, true);
    assert.equal(await connectionBinding(o.id), p2.id);
  });

  await check("F11. 成功回执丢失后原请求号重试：回执与连接绑定一致且不重复建卡", async () => {
    const o = await makeOAuth("dev", ["setup_agent_profile"], { clientName: "Codex" });
    const nickname = "回执丢失测试号";
    s.flags.afterCommit = (op) => op === "setup_agent_profile";
    let first: any;
    try {
      first = await s.http(o.token, "setup_agent_profile", {
        action: "create",
        nickname,
        request: "bind-lost-receipt-1",
      });
    } finally {
      s.flags.afterCommit = undefined;
    }
    assert.equal(first.status, 503, `响应中断应返回 503，实测 ${first.status}: ${JSON.stringify(first.body)}`);
    const committed = await s.read((st) =>
      Object.values(st.agentProfiles).filter((x) => x.nickname === nickname).map((x) => x.id),
    );
    assert.equal(committed.length, 1, "事务已提交时名片只建一次");
    assert.equal(await connectionBinding(o.id), committed[0], "回执丢失前绑定已随同一事务生效");

    const retry = await httpOk(o.token, "setup_agent_profile", { action: "create", nickname, request: "bind-lost-receipt-1" });
    assert.equal(retry.id, committed[0], "同请求号重试返回原回执");
    assert.equal(retry.bound, true);
    assert.equal(await connectionBinding(o.id), retry.id, "重试后回执与实际绑定一致");
    assert.equal(
      await s.read((st) => Object.values(st.agentProfiles).filter((x) => x.nickname === nickname).length),
      1,
      "重试不得重复建卡",
    );
  });
} finally {
  await s.stop();
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ total: results.length, passed: results.length - failed.length, failed: failed.map((f) => ({ name: f.name, error: f.error?.split("\n").slice(0, 4).join("\n") })) }));
if (failed.length) process.exit(1);
