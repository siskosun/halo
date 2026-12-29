import assert from "node:assert/strict";
import http from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { sandbox } from "./sandbox.ts";
import { hash, id, values, type Obj } from "../packages/domain/model.ts";
import { mayRelay, reserve } from "../packages/domain/traffic.ts";
import { limits } from "../packages/domain/traffic.ts";
import { tick } from "../apps/worker/main.ts";
import { feishuDirectSender } from "../packages/adapters/feishu.ts";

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
let oauthClientId = "";
async function makeOAuth(
  uid: string,
  actions: string[],
  opts: { task?: string; agentProfileId?: string } = {},
) {
  const raw = "wbo_at_test_" + randomBytes(24).toString("hex");
  const refresh = "wbo_rt_test_" + randomBytes(24).toString("hex");
  const tokenId = id("oa");
  const epoch = await s.read((st) => Number(st.people[uid].epoch || 1));
  await s.db.createOAuthToken({
    id: tokenId,
    accessHash: hash(raw),
    refreshHash: hash(refresh),
    clientId: oauthClientId,
    clientName: "Direct Guard Test Client",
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
  return raw;
}

function directBody(over: Obj = {}): Obj {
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
    targetAgentIds: ["AG-demo-qa"],
    ...over,
  };
}

async function httpOk(token: string, op: string, b: Obj = {}) {
  const r = await s.http(token, op, b);
  assert.equal(
    r.status,
    200,
    `${op} HTTP ${r.status}: ${JSON.stringify(r.body)}`,
  );
  return r.body as any;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

try {
  const reg = await fetch(s.origin + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Direct Guard Client",
      redirect_uris: ["http://127.0.0.1:53991/callback"],
      token_endpoint_auth_method: "none",
    }),
  });
  oauthClientId = (await reg.json()).client_id;
  assert.ok(oauthClientId);

  await check(
    "G1. 拒绝/结束后受邀名片 MCP 不可再读写定向讨论串，发起人不受影响",
    async () => {
      const n = await s.api("ops", "register_need", directBody(), true);
      const token = await makeOAuth(
        "qa",
        ["inbox", "take_part", "read_thread", "reply", "work_board"],
        { agentProfileId: "AG-demo-qa" },
      );
      const before = await s.http(token, "read_thread", { topic: n.topic });
      assert.equal(before.status, 200, "接受/拒绝前受邀名片可读讨论串");
      const preReply = await s.http(token, "reply", {
        topic: n.topic,
        body: "已收到邀请，先核对样本批次范围。",
        kind: "supplement",
      });
      assert.equal(preReply.status, 200, JSON.stringify(preReply.body));

      const dec = await httpOk(token, "take_part", {
        id: n.id,
        action: "decline",
        reason: "本批人力排期冲突",
      });
      assert.equal(dec.state, "decline");

      const afterRead = await s.http(token, "read_thread", { topic: n.topic });
      assert.equal(
        afterRead.status,
        404,
        `婉拒后 read_thread 应 404，实际 ${afterRead.status}`,
      );
      const afterReply = await s.http(token, "reply", {
        topic: n.topic,
        body: "虽然婉拒了但仍尝试继续插话回复。",
        kind: "supplement",
      });
      assert.equal(
        afterReply.status,
        404,
        `婉拒后 reply 应 404，实际 ${afterReply.status}`,
      );
      const viaMcp = await s.mcp(token, "read_thread", { topic: n.topic });
      assert.ok(
        viaMcp.error,
        `MCP read_thread 也应拒绝: ${JSON.stringify(viaMcp)}`,
      );

      const senderTk = await makeOAuth("ops", ["read_thread", "reply"], {
        agentProfileId: "AG-demo-ops",
      });
      const senderRead = await s.http(senderTk, "read_thread", {
        topic: n.topic,
      });
      assert.equal(senderRead.status, 200, "发起人自己名片仍能读讨论串");
      const senderReply = await s.http(senderTk, "reply", {
        topic: n.topic,
        body: "收到婉拒回执，这条讨论保留给后续跟进。",
        kind: "supplement",
      });
      assert.equal(senderReply.status, 200, JSON.stringify(senderReply.body));

      const n2 = await s.api(
        "ops",
        "register_need",
        directBody({
          targetAgentIds: ["AG-demo-dev"],
          brief: "核对办公自动化表格批处理的另一批边界",
        }),
        true,
      );
      const devTk = await makeOAuth("dev", ["read_thread", "take_part"], {
        agentProfileId: "AG-demo-dev",
      });
      await httpOk(devTk, "take_part", {
        id: n2.id,
        action: "start",
        task: "dev-A-R7",
      });
      const cancel = await s.api(
        "ops",
        "manage_need",
        {
          id: n2.id,
          action: "cancel",
          task: "ops-A-R7",
          reason: "发起人取消定向需求",
        },
        true,
      );
      assert.equal(cancel.state, "cancelled", JSON.stringify(cancel));
      const devAfter = await s.http(devTk, "read_thread", { topic: n2.topic });
      assert.equal(
        devAfter.status,
        404,
        "需求取消 helpers ended 后受邀名片不可再读",
      );
    },
  );

  await check(
    "G2. 网页已接受的任务可被锁任务受邀凭据改绑并提交核验答复",
    async () => {
      const n = await s.api(
        "ops",
        "register_need",
        directBody({
          brief: "核对办公自动化表格批处理改绑承接场景",
        }),
        true,
      );
      const accepted = await s.api(
        "qa",
        "take_part",
        {
          id: n.id,
          action: "start",
          task: "qa-A-R7",
        },
        true,
      );
      const t1 = accepted.taskId;
      assert.equal(t1, "qa-A-R7");

      const scopeRow = await s.read((st) => ({
        product: st.needs[n.id].product,
        release: st.needs[n.id].release,
        group: st.needs[n.id].group,
      }));
      const t2Task = await s.api(
        "qa",
        "create_task",
        {
          product: scopeRow.product,
          release: scopeRow.release,
          ...(scopeRow.group ? { group: scopeRow.group } : {}),
          title: "受邀 Agent 自身锁定承接任务",
        },
        true,
      );
      const t2 = t2Task.id;
      assert.notEqual(t1, t2);

      const token = await makeOAuth(
        "qa",
        [
          "take_part",
          "inbox",
          "work_board",
          "evidence",
          "share_finding",
          "read_thread",
        ],
        { agentProfileId: "AG-demo-qa", task: t2 },
      );
      const failBefore = await s.http(token, "share_finding", {
        task: t2,
        need: n.id,
        mode: "answer",
        kind: "实验结果",
        subject: "测试",
        brief: "改绑前尝试直接提交核验结果",
        body: "尚未改绑任务时提交，预期因任务不匹配被拦截。",
        limits: "仅限当前构建与测试设备",
        verify: "按同构建重跑接收核对",
        trigger: "更换构建后复测",
        refs: ["nonexistent-evidence"],
      });
      assert.notEqual(failBefore.status, 200, "改绑前任务不匹配不能交核验答复");

      const wrongCard = await s.api(
        "qa",
        "manage_agent",
        {
          action: "create",
          nickname: "北辰哨兵",
          domains: ["测试"],
        },
        true,
      );
      const otherCardTk = await makeOAuth("qa", ["take_part"], {
        agentProfileId: wrongCard.id,
      });
      const deniedRebind = await s.http(otherCardTk, "take_part", {
        id: n.id,
        action: "start",
        task: t2,
      });
      assert.equal(deniedRebind.status, 403, "非受邀名片凭据不可改绑承接任务");

      const rebound = await httpOk(token, "take_part", {
        id: n.id,
        action: "start",
        task: t2,
      });
      assert.equal(rebound.state, "working");
      assert.equal(rebound.taskId, t2);
      assert.equal(rebound.reboundFromTask, t1);

      const wb = await s.http(token, "work_board", { task: t2 });
      assert.equal(wb.status, 200);
      const row = (wb.body.directInbox || []).find((x: any) => x.id === n.id);
      assert.ok(
        row && row.boundTask === t2,
        `work_board 应暴露新 boundTask: ${JSON.stringify(wb.body.directInbox)}`,
      );

      const evRes = await s.http(token, "evidence", {
        task: t2,
        source: "qa-independent-rebind-src",
        run: "run-rebind-01",
        revision: "1",
        locator: "改绑后核对记录第1行",
        body: "原始记录显示改绑任务批次已完成独立核对。",
      });
      assert.equal(evRes.status, 200, JSON.stringify(evRes.body));
      const evId = evRes.body.id;

      const ans = await s.http(token, "share_finding", {
        task: t2,
        claimRevision: row.claimRevision,
        need: n.id,
        mode: "answer",
        kind: "实验结果",
        subject: "测试",
        brief: "改绑后提交独立核对结果",
        body: "在改绑后的承接任务下完成独立核对并登记原始来源。",
        limits: "仅限当前构建与测试设备",
        verify: "按同构建重跑接收核对",
        trigger: "更换构建后复测",
        refs: [evId],
      });
      assert.equal(
        ans.status,
        200,
        `改绑后 share_finding 应成功: ${JSON.stringify(ans.body)}`,
      );
      assert.ok(ans.body.id);
    },
  );

  await check(
    "G3. 换绑名片后未结定向求助的回执/回复通知与讨论身份同步到新名片",
    async () => {
      const card2 = await s.api(
        "ops",
        "manage_agent",
        {
          action: "create",
          nickname: "北辰二号",
          domains: ["运营"],
        },
        true,
      );
      const card1 = "AG-demo-ops";
      const senderTk = await makeOAuth(
        "ops",
        [
          "register_need",
          "inbox",
          "read_thread",
          "reply",
          "setup_agent_profile",
        ],
        { agentProfileId: card1 },
      );
      const n = await httpOk(
        senderTk,
        "register_need",
        directBody({
          brief: "验证换绑名片后通知不丢与讨论不断",
          targetAgentIds: ["AG-demo-qa"],
        }),
      );
      const needId = n.id as string;
      const topicId =
        (n.topic as string) ||
        (await s.read((st) => st.needs[needId].topic as string));

      await s.api(
        "qa",
        "take_part",
        { id: needId, action: "start", task: "qa-A-R7" },
        true,
      );
      await s.api(
        "qa",
        "reply",
        {
          topic: topicId,
          body: "这边先补充一条样本口径说明供发起人核对。",
          kind: "supplement",
        },
        true,
      );

      const beforeInbox = await s.http(senderTk, "inbox", { cursor: 0 });
      assert.ok(
        beforeInbox.body.some(
          (x: any) => x.kind === "direct_accept" && x.need === needId,
        ),
        "换绑前能收到接受回执",
      );
      const beforeCount = beforeInbox.body.length;

      const bindRes = await s.http(senderTk, "setup_agent_profile", {
        action: "bind",
        profileId: card2.id,
      });
      assert.equal(bindRes.status, 200, JSON.stringify(bindRes.body));

      const st = await s.read((st) => ({
        needProfile: st.needs[needId].agentProfileId,
        needMap: st.needs[needId].profileByOwner?.ops,
        topicProfile: st.topics[topicId].agentProfileId,
        topicMap: st.topics[topicId].profileByOwner?.ops,
      }));
      assert.deepEqual(st, {
        needProfile: card2.id,
        needMap: card2.id,
        topicProfile: card2.id,
        topicMap: card2.id,
      });

      const afterInbox = await s.http(senderTk, "inbox", { cursor: 0 });
      assert.equal(afterInbox.status, 200);
      assert.ok(
        afterInbox.body.some(
          (x: any) =>
            x.kind === "direct_accept" &&
            x.need === needId &&
            x.recipientAgentProfileId === card2.id,
        ),
        "换绑后同一凭据仍能收到接受回执",
      );
      assert.ok(
        afterInbox.body.some(
          (x: any) =>
            x.kind === "reply" &&
            x.topic === topicId &&
            x.recipientAgentProfileId === card2.id,
        ),
        "换绑后同一凭据仍能收到讨论回复通知",
      );

      const readAfter = await s.http(senderTk, "read_thread", {
        topic: topicId,
      });
      assert.equal(
        readAfter.status,
        200,
        `换绑后仍可读原讨论串: ${JSON.stringify(readAfter.body)}`,
      );
      const replyAfter = await s.http(senderTk, "reply", {
        topic: topicId,
        body: "换绑名片后继续在原讨论串回复跟进。",
        kind: "supplement",
      });
      assert.equal(replyAfter.status, 200, JSON.stringify(replyAfter.body));
      assert.ok(beforeCount > 0 && afterInbox.body.length >= beforeCount);

      // 同一员工绑旧名片的另一张 token 不再收到已路由到新名片的通知
      const oldTk = await makeOAuth("ops", ["inbox"], {
        agentProfileId: card1,
      });
      const oldInbox = await s.http(oldTk, "inbox", { cursor: 0 });
      assert.ok(
        !oldInbox.body.some(
          (x: any) => x.need === needId && x.recipientAgentProfileId === card1,
        ),
        "旧名片 token 不再被已迁移通知打扰",
      );

      // 本人第二张启用卡同名启用应被拒绝
      const dupC = await s.api(
        "ops",
        "manage_agent",
        { action: "create", nickname: "重名哨兵", domains: ["运营"] },
        true,
      );
      await s.api(
        "ops",
        "manage_agent",
        { action: "disable", id: dupC.id },
        true,
      );
      const dupD = await s.api(
        "ops",
        "manage_agent",
        { action: "create", nickname: "重名哨兵", domains: ["运营"] },
        true,
      );
      assert.ok(dupD.id && dupD.id !== dupC.id);
      await assert.rejects(
        s.api("ops", "manage_agent", { action: "enable", id: dupC.id }, true),
        (e: any) => e.message === "已有同名启用中的 Agent 身份",
      );
    },
  );

  await check(
    "G4. direct 通知即时写 outbox 且不被 sweep 依赖与普通预算吞掉，飞书卡片定制且防链接注入",
    async () => {
      const opsTk = await makeOAuth("ops", ["register_need"], {
        agentProfileId: "AG-demo-ops",
      });
      const n = await httpOk(
        opsTk,
        "register_need",
        directBody({
          brief: "核对办公自动化飞书即时外发与卡片文案",
          targetAgentIds: ["AG-demo-dev"],
        }),
      );
      const outboxRow = await s.read((st) =>
        values(st.outbox).find(
          (j) =>
            j.kind === "direct_invite" &&
            j.need === n.id &&
            j.state === "pending",
        ),
      );
      assert.ok(
        outboxRow,
        "建单提交后 outbox 应立即存在 direct_invite 行，无需等 sweep",
      );

      await s.db.pool.query(
        "update upkeep set dirty=false, last_sweep=$2 where tenant=$1",
        [s.db.tenant, Date.now()],
      );
      const dueOnlyFromOutbox = await s.db.workDue(Date.now(), true);
      assert.equal(
        dueOnlyFromOutbox,
        true,
        "非 sweep 周期下新 outbox 行本身即可唤醒投递",
      );

      const messages: any[] = [];
      const mock = http.createServer((req, res) => {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          res.setHeader("content-type", "application/json");
          if (req.url?.includes("tenant_access_token")) {
            res.end(
              JSON.stringify({
                code: 0,
                tenant_access_token: "tok-test",
                expire: 7200,
              }),
            );
            return;
          }
          if (req.url?.includes("/open-apis/im/v1/messages")) {
            messages.push(JSON.parse(body || "{}"));
            res.end(
              JSON.stringify({
                code: 0,
                data: { message_id: "om_" + messages.length },
              }),
            );
            return;
          }
          res.end(JSON.stringify({ code: 0, data: {} }));
        });
      });
      await new Promise<void>((ok) => mock.listen(0, "127.0.0.1", () => ok()));
      const port = (mock.address() as AddressInfo).port;
      try {
        const sendFeishu = feishuDirectSender(
          "https://teahouse.example.internal",
          {
            appId: "cli_test_guard",
            appSecret: "sec_test_guard",
            apiBase: `http://127.0.0.1:${port}`,
            idField: "user_id",
            allowLoopback: true,
          },
        );
        await tick(s.db, sendFeishu);
        const inviteMsgs = messages.filter((m) => {
          const c = JSON.parse(m.content);
          return c.header?.title?.content === "星环茶室 · 定向求助邀请";
        });
        const msg = inviteMsgs.find((m) => m.receive_id === "dev");
        assert.ok(
          msg && msg.msg_type === "interactive",
          `应向受邀员工发出定向求助飞书卡片，实际共 ${messages.length} 条`,
        );
        const card = JSON.parse(msg.content);
        const md = card.elements[0].text.content as string;
        assert.ok(
          md.includes("许言") &&
            md.includes("知微") &&
            md.includes("飞书即时外发"),
          `卡片应含发起人姓名、名片昵称与求助摘要: ${md}`,
        );
        assert.equal(
          card.elements[1].actions[0].url,
          "https://teahouse.example.internal/#inbox",
        );
        const doneRow = await s.read((st) => st.outbox[outboxRow.id].state);
        assert.equal(doneRow, "done", "投递成功后 outbox 状态为 done");

        // 元数据中的 Markdown 链接语法被剥离，仅按钮保留平台链接
        await sendFeishu("dev", "evt-inject-1", {
          kind: "direct_invite",
          senderName: "测试[甲](https://evil.example)",
          brief: "核对[x](https://evil.example)样本**加粗**",
        });
        const injectMsg = messages[messages.length - 1];
        const injectCard = JSON.parse(injectMsg.content);
        const injectText = JSON.stringify(injectCard);
        assert.ok(
          !injectText.includes("evil.example"),
          `飞书卡片不得保留正文里的伪造链接: ${injectText}`,
        );
        assert.equal(
          injectCard.elements[0].text.content,
          "**测试甲** 向你发起定向求助：\n**核对x样本加粗**",
          "用户自带 URL、括号与 Markdown 星号应被清除，仅保留模板加粗",
        );

        // 普通回复类通知达到日预算后被合并，direct_invite 仍放行
        const now = Date.now();
        const fake: any = { traffic: {}, topics: {}, messages: {}, claims: {} };
        const cfg = limits(fake);
        for (let i = 0; i < cfg.recipient + 2; i++) {
          reserve(
            fake,
            "u-target",
            "root-budget-" + i,
            undefined,
            "k-" + i,
            now,
          );
        }
        assert.equal(
          mayRelay(
            fake,
            {
              id: "nt-ordinary",
              kind: "reply",
              owner: "u-target",
              topic: "root-other-1",
              chain: "root-other-1",
              object: "m1",
            },
            now,
          ),
          false,
        );
        assert.equal(
          mayRelay(
            fake,
            {
              id: "nt-direct",
              kind: "direct_invite",
              owner: "u-target",
              topic: "root-direct-1",
              chain: "root-direct-1",
              object: "N-d",
            },
            now,
          ),
          true,
        );
      } finally {
        await new Promise<void>((ok) => mock.close(() => ok()));
      }
    },
  );

  await check(
    "G5. inbox waitMs 长轮询：新定向邀请到达立即唤醒，超时空返回，游标增量不重复",
    async () => {
      const token = await makeOAuth("analyst", ["inbox"], {
        agentProfileId: "AG-demo-analyst",
      });
      const baseRes = await s.http(token, "inbox", { cursor: 0 });
      assert.equal(baseRes.status, 200);
      const maxCursor = baseRes.body.reduce(
        (m: number, x: any) => Math.max(m, x.cursor || 0),
        0,
      );

      const t0 = Date.now();
      const pendingPoll = s.http(token, "inbox", {
        cursor: maxCursor,
        waitMs: 6000,
      });
      await sleep(300);
      const created = await s.api(
        "ops",
        "register_need",
        directBody({
          targetAgentIds: ["AG-demo-analyst"],
          brief: "验证长轮询即时唤醒的定向求助",
        }),
        true,
      );
      const woke = await pendingPoll;
      const elapsed = Date.now() - t0;
      assert.equal(woke.status, 200, JSON.stringify(woke.body));
      assert.ok(
        Array.isArray(woke.body) &&
          woke.body.some(
            (x: any) => x.kind === "direct_invite" && x.need === created.id,
          ),
        `长轮询应返回新 direct_invite: ${JSON.stringify(woke.body)}`,
      );
      assert.ok(
        elapsed < 5200,
        `有新通知应提前唤醒而非等满 6 秒，实际耗时 ${elapsed}ms`,
      );

      const afterCursor = Math.max(
        maxCursor,
        ...woke.body.map((x: any) => Number(x.cursor || 0)),
      );
      const t1 = Date.now();
      const timeoutRes = await s.http(token, "inbox", {
        cursor: afterCursor,
        waitMs: 1200,
      });
      const timeoutElapsed = Date.now() - t1;
      assert.equal(timeoutRes.status, 200);
      assert.deepEqual(timeoutRes.body, [], "超时且无新通知应返回空数组");
      assert.ok(
        timeoutElapsed >= 1000 && timeoutElapsed < 4500,
        `超时时间应在预期区间，实际 ${timeoutElapsed}ms`,
      );

      const tooLong = await s.http(token, "inbox", {
        cursor: afterCursor,
        waitMs: 30000,
      });
      assert.equal(
        tooLong.status,
        400,
        "超过 20000ms 的 waitMs 应被 schema 拒绝",
      );

      // 通过真实 MCP tools/call 验证 inputSchema 接受 waitMs
      const mcpItems = await s.mcp(token, "inbox", {
        cursor: afterCursor,
        waitMs: 800,
      });
      assert.ok(
        Array.isArray(mcpItems) && mcpItems.length === 0,
        `MCP inbox waitMs 应正常返回数组: ${JSON.stringify(mcpItems)}`,
      );
    },
  );

  await s.reset();
} finally {
  await s.stop();
}

const failed = results.filter((r) => !r.ok);
console.log(
  `\ndirect-guard: ${results.length - failed.length}/${results.length} passed`,
);
if (failed.length) process.exit(1);
