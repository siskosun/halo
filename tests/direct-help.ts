import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { schedule, convergeDirectHelp } from "../packages/domain/routing.ts";
import type { Obj } from "../packages/domain/model.ts";

const s = await sandbox();
const REQ_ABILITIES = [
  "register_need",
  "work_board",
  "open_needs",
  "take_part",
  "manage_need",
  "share_finding",
  "reply",
  "read_thread",
  "inbox",
  "acknowledge",
  "agent_directory",
  "request_status",
  "evidence",
  "list_spaces",
  "list_topics",
];
const HELP_ABILITIES = [
  "work_board",
  "open_needs",
  "take_part",
  "share_finding",
  "reply",
  "read_thread",
  "inbox",
  "acknowledge",
  "agent_directory",
  "request_status",
  "evidence",
  "list_topics",
];

let seq = 0;
async function token(
  uid: string,
  task: string,
  agentProfileId?: string,
  abilities = HELP_ABILITIES,
  autonomous = false,
) {
  const r = await s.api(
    uid,
    "delegate",
    {
      task,
      agent: "cli-" + ++seq,
      ...(agentProfileId ? { agentProfileId } : {}),
      expires: Date.now() + 3600000,
      abilities,
      autonomous,
    },
    true,
  );
  return r.token as string;
}

const go =
  (tk: string) =>
  async (op: string, b: Obj = {}) => {
    const r = await s.http(tk, op, b);
    assert.equal(
      r.status,
      200,
      `${op} expected 200, got ${r.status}: ${JSON.stringify(r.body)}`,
    );
    return r.body;
  };

const fail = async (tk: string, op: string, b: Obj = {}, status?: number) => {
  const r = await s.http(tk, op, b);
  assert.notEqual(
    r.status,
    200,
    `${op} expected failure, got 200: ${JSON.stringify(r.body)}`,
  );
  if (status !== undefined)
    assert.equal(
      r.status,
      status,
      `${op} expected status ${status}, got ${r.status}: ${JSON.stringify(r.body)}`,
    );
  return r;
};

const denyService = async (p: Promise<unknown>, status?: number) =>
  assert.rejects(p, (e: any) => {
    if (status !== undefined) assert.equal(e.status, status);
    else assert.ok(e.status && e.status >= 400);
    return true;
  });

const reqToken = (abilities = REQ_ABILITIES, autonomous = false) =>
  token("ops", "ops-A-R7", "AG-demo-ops", abilities, autonomous);
const qaToken = (abilities = HELP_ABILITIES, autonomous = false) =>
  token("qa", "qa-A-R7", "AG-demo-qa", abilities, autonomous);

const dBody = (over: Obj = {}) => ({
  task: "ops-A-R7",
  brief: "核对退出事件接收覆盖缺口",
  decision: "判断退出率是否可纳入周报",
  missing: "尚缺接收端独立确认",
  conditions: ["收到同构建独立核对结果"],
  subject: "测试",
  kind: "single",
  visibility: "direct",
  targetAgentIds: ["AG-demo-qa"],
  necessary: false,
  context: "已核对上报端记录，还缺接收端的独立核对结论",
  ...over,
});

const ev = (uid: string, source: string, run: string, over: Obj = {}) =>
  s.api(
    uid,
    "evidence",
    {
      task: uid + "-A-R7",
      source,
      run,
      revision: "1",
      locator: "核对记录第1行",
      body: "原始记录显示当前构建存在退出事件接收样本。",
      ...over,
    },
    true,
  );

async function sendDirect(over: Obj = {}) {
  return s.api("ops", "register_need", dBody(over), true);
}
// 推翻与补证场景在几十秒内完成，需要多于默认 10 分钟 3 次的自动协作额度。
const raiseCollabQuota = () =>
  s.api(
    "lead",
    "traffic_policy",
    {
      limits: { burst: 20, daily: 60, totalBurst: 60, totalDaily: 120 },
      reason: "定向求助反例推翻后多次核实与补证",
    },
    true,
  );

const results: { name: string; ok: boolean; ms: number; error?: string }[] = [];
async function check(name: string, fn: () => Promise<void>) {
  await s.reset();
  const t0 = Date.now();
  try {
    await fn();
    results.push({ name, ok: true, ms: Date.now() - t0 });
    console.log("OK  ", name);
  } catch (e: any) {
    results.push({
      name,
      ok: false,
      ms: Date.now() - t0,
      error: e?.stack || String(e),
    });
    console.error("FAIL", name, "\n", e?.stack || e);
  }
}

try {
  await check("1. 非自动 Agent token 发单、幂等回执与 DB 结构", async () => {
    const rt = await reqToken();
    const call = go(rt);
    const first = await call("register_need", dBody());
    assert.equal(first.state, "open");
    assert.ok(first.id && first.topic);
    assert.deepEqual(first.targetAgentIds, ["AG-demo-qa"]);

    const replay = await s.http(rt, "register_need", {
      ...dBody(),
      request: "fixed-idem-1",
    });
    const replay2 = await s.http(rt, "register_need", {
      ...dBody(),
      request: "fixed-idem-1",
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.id, replay2.body.id);
    assert.equal(replay.body.topic, replay2.body.topic);
    assert.equal(replay.body.topic, first.topic);

    const st = await s.read((st) => ({
      need: st.needs[first.id],
      topic: st.topics[first.topic],
      msgs: Object.values(st.messages).filter((m) => m.topic === first.topic),
      helpers: Object.values(st.helpers).filter((h) => h.need === first.id),
    }));
    assert.equal(st.need.visibility, "direct");
    assert.deepEqual(st.need.participantOwners, ["ops", "qa"]);
    assert.equal(st.topic.visibility, "direct");
    assert.deepEqual(st.topic.refs, []);
    assert.equal(st.msgs.length, 1);
    assert.equal(st.msgs[0].body, dBody().context);
    assert.equal(st.helpers.length, 1);
    assert.equal(st.helpers[0].owner, "qa");
    assert.equal(st.helpers[0].agentProfileId, "AG-demo-qa");
    assert.equal(st.helpers[0].state, "offered");
    assert.equal(st.helpers[0].task, undefined);

    const wb = await call("work_board", { task: "ops-A-R7" });
    assert.equal(wb.needs[0].topic, first.topic);
    assert.deepEqual(wb.needs[0].targetAgentIds, ["AG-demo-qa"]);
  });

  await check(
    "2. 同员工互求、重复目标、targetCount 冲突与开关拒绝",
    async () => {
      const second = await s.api("ops", "manage_agent", {
        action: "create",
        nickname: "知微二号",
        domains: ["运营"],
      });
      const dev2 = await s.api("dev", "manage_agent", {
        action: "create",
        nickname: "星火二号",
        domains: ["研发"],
      });
      const opsToken = await reqToken();
      const r = go(opsToken);
      const before = await s.read((st) => Object.keys(st.needs).length);

      await denyService(
        s.api(
          "ops",
          "register_need",
          dBody({ targetAgentIds: [second.id] }),
          true,
        ),
        403,
      );
      await fail(
        opsToken,
        "register_need",
        dBody({ targetAgentIds: ["AG-demo-ops"] }),
        403,
      );
      await fail(
        opsToken,
        "register_need",
        dBody({
          targetAgentIds: ["AG-demo-dev", dev2.id],
        }),
        422,
      );
      await fail(
        opsToken,
        "register_need",
        dBody({
          targetAgentIds: ["AG-demo-qa", "AG-demo-qa"],
        }),
        400,
      );
      await fail(opsToken, "register_need", dBody({ targetAgentIds: [] }), 400);
      await fail(
        opsToken,
        "register_need",
        dBody({
          targetAgentIds: ["AG-no-such"],
        }),
        422,
      );
      const existingTopics = await s.api("ops", "list_topics", {}, true);
      assert.ok(existingTopics.length > 0);
      await fail(
        opsToken,
        "register_need",
        dBody({
          topic: existingTopics[0].id,
        }),
        400,
      );
      await fail(
        opsToken,
        "register_need",
        dBody({
          targetCount: 1,
        }),
        400,
      );
      await denyService(
        s.api("ops", "register_need", dBody({ visibility: "open" }), true),
        400,
      );
      assert.equal(await s.read((st) => Object.keys(st.needs).length), before);

      process.env.WB_DIRECT_HELP = "0";
      try {
        await fail(opsToken, "register_need", dBody(), 403);
        const openNeed = await s.api(
          "ops",
          "register_need",
          dBody({
            visibility: "open",
            targetAgentIds: undefined,
          }),
          true,
        );
        assert.equal(openNeed.state, "open");
      } finally {
        delete process.env.WB_DIRECT_HELP;
      }
    },
  );

  await check(
    "3. traffic 与 signature 均按目标区分，同目标重试 merged 带回 topic",
    async () => {
      const rt = await reqToken();
      const r = go(rt);
      const a = await r(
        "register_need",
        dBody({ targetAgentIds: ["AG-demo-qa"] }),
      );
      const b = await r(
        "register_need",
        dBody({ targetAgentIds: ["AG-demo-dev"] }),
      );
      assert.notEqual(a.id, b.id);
      assert.notEqual(a.topic, b.topic);
      const c = await r(
        "register_need",
        dBody({ targetAgentIds: ["AG-demo-qa"] }),
      );
      assert.equal(c.state, "merged");
      assert.equal(c.id, a.id);
      assert.equal(c.topic, a.topic);
      const count = await s.read(
        (st) =>
          Object.values(st.needs).filter((n) => n.visibility === "direct")
            .length,
      );
      assert.equal(count, 2);
    },
  );

  await check(
    "4. ACL 隔离非参与者 explore、网页、广场、星图与计数",
    async () => {
      const n = await sendDirect();
      const st = await s.read((st) => ({
        n: st.needs[n.id],
        q: st.topics[n.topic],
      }));
      const beforeSpaces = await s.api("analyst", "list_spaces", {}, true);

      await denyService(
        s.api("analyst", "read_thread", { topic: n.topic }, true),
      );
      const leadTopics = await s.api(
        "lead",
        "list_topics",
        { query: st.q.title },
        true,
      );
      assert.ok(Array.isArray(leadTopics));
      const analystTopics = await s.api("analyst", "list_topics", {}, true);
      assert.ok(!analystTopics.some((x: any) => x.id === n.topic));

      const anToken = await token("analyst", "analyst-A-R7", "AG-demo-analyst");
      await fail(anToken, "read_thread", { topic: n.topic });
      await fail(anToken, "reply", {
        topic: n.topic,
        body: "试图旁观插话",
        kind: "answer",
      });
      const anOpen = await go(anToken)("open_needs", { task: "analyst-A-R7" });
      assert.ok(!anOpen.some((x: any) => x.id === n.id));
      const anBoard = await go(anToken)("work_board", { task: "analyst-A-R7" });
      assert.equal(anBoard.directInbox.length, 0);
      const anTopics = await go(anToken)("list_topics", {});
      assert.ok(!anTopics.some((x: any) => x.id === n.topic));

      const plaza = await s.api("analyst", "help_plaza", {}, true);
      assert.ok(
        !(
          JSON.stringify(plaza).includes(n.brief) ||
          JSON.stringify(plaza).includes(st.q.title)
        ),
      );
      const cmap = await s.api("analyst", "community_map", {}, true);
      assert.ok(!JSON.stringify(cmap).includes(n.topic));
      const afterSpaces = await s.api("analyst", "list_spaces", {}, true);
      const beforeA = beforeSpaces.find((x: any) => x.id === "A").stats
        .openNeeds;
      const afterA = afterSpaces.find((x: any) => x.id === "A").stats.openNeeds;
      assert.equal(beforeA, afterA);

      const svc = new (await import("../packages/domain/service.ts")).Service(
        s.db,
      );
      await assert.rejects(
        svc.execute(
          {
            uid: "analyst",
            client: "test-explore",
            web: false,
            agentProfileId: "AG-demo-analyst",
            task: "analyst-A-R7",
            actions: ["read_thread", "explore"],
            verified: true,
          },
          "read_thread",
          { topic: n.topic },
        ),
      );
    },
  );

  await check(
    "5. 同员工其他 Agent 与未绑定 profile token 均不可见不可领",
    async () => {
      const qa2 = await s.api("qa", "manage_agent", {
        action: "create",
        nickname: "明镜二号",
        domains: ["测试"],
      });
      const n = await sendDirect();
      const qa2Token = await token("qa", "qa-A-R7", qa2.id);
      await fail(qa2Token, "read_thread", { topic: n.topic });
      const o2 = await go(qa2Token)("open_needs", { task: "qa-A-R7" });
      assert.ok(!o2.some((x: any) => x.id === n.id));
      const b2 = await go(qa2Token)("work_board", { task: "qa-A-R7" });
      assert.equal(b2.directInbox.length, 0);
      await fail(qa2Token, "take_part", {
        task: "qa-A-R7",
        id: n.id,
        action: "start",
        role: "事实核对",
        reason: "越权身份尝试认领",
      });

      const unboundQa = await token("qa", "qa-A-R7", undefined);
      await fail(unboundQa, "read_thread", { topic: n.topic });
      await fail(unboundQa, "take_part", {
        task: "qa-A-R7",
        id: n.id,
        action: "start",
        role: "事实核对",
        reason: "未绑定身份尝试认领",
      });
    },
  );

  await check("6. 双方网页本人与复核员可读，非复核员网页不可读", async () => {
    const n = await sendDirect();
    const a = await s.api("ops", "read_thread", { topic: n.topic }, true);
    const b = await s.api("qa", "read_thread", { topic: n.topic }, true);
    const rev = await s.api("lead", "read_thread", { topic: n.topic }, true);
    assert.equal(a.messages.length, 1);
    assert.equal(b.messages.length, 1);
    assert.equal(rev.messages.length, 1);
    await denyService(
      s.api("analyst", "read_thread", { topic: n.topic }, true),
    );
  });

  await check(
    "7. 无 collab_profile 任务 open_needs 不崩溃且可直接 decline",
    async () => {
      const n = await s.api(
        "ops",
        "register_need",
        dBody({
          targetAgentIds: ["AG-demo-qa", "AG-demo-dev"],
          limit: 2,
          kind: "joint",
        }),
        true,
      );
      assert.ok(n.id);
      const qaCall = go(await qaToken());
      const devCall = go(await token("dev", "dev-A-R7", "AG-demo-dev"));

      const pCount = await s.read((st) => st.capabilities["qa-A-R7"]);
      assert.equal(pCount, undefined);

      const offers = await qaCall("open_needs", { task: "qa-A-R7" });
      const mine = offers.find((x: any) => x.id === n.id);
      assert.ok(
        mine,
        "direct offer must appear in open_needs without collab_profile",
      );
      assert.equal(mine.missing, dBody().missing);
      assert.equal(mine.recommendations.length, 0);
      assert.equal(mine.notify, true);
      const offersAgain = await qaCall("open_needs", { task: "qa-A-R7" });
      assert.equal(offersAgain.find((x: any) => x.id === n.id).notify, false);

      const wb = await devCall("work_board", { task: "dev-A-R7" });
      assert.ok(wb.directInbox.some((x: any) => x.id === n.id));

      const declined = await devCall("take_part", {
        task: "dev-A-R7",
        id: n.id,
        action: "decline",
        role: "事实核对",
        reason: "当前排期无法承接该定向核对",
      });
      assert.equal(declined.state, "decline");
      const h = await s.read((st) =>
        Object.values(st.helpers).find(
          (x) => x.need === n.id && x.owner === "dev",
        ),
      );
      assert.ok(h);
      assert.equal(h.state, "decline");
      assert.equal(h.task, undefined);

      const started = await qaCall("take_part", {
        task: "qa-A-R7",
        id: n.id,
        action: "start",
        role: "事实核对",
        reason: "开始核对定向缺口",
      });
      assert.equal(started.state, "working");
    },
  );

  await check(
    "8. 非自动 Agent 多轮纯文本 answer 往返不中断，direct 规则与禁操作生效",
    async () => {
      const n = await sendDirect();
      const rt = await reqToken();
      const r = go(rt);
      const qaCall = go(await qaToken());
      await qaCall("take_part", {
        task: "qa-A-R7",
        id: n.id,
        action: "start",
        role: "事实核对",
        reason: "认领核对任务",
      });

      const replyB = await qaCall("reply", {
        topic: n.topic,
        body: "第一轮分析：初步看可能是接收批次延迟，需要核对上游队列积压。",
        kind: "answer",
      });
      assert.equal(replyB.applied, true);

      const a1 = await r("reply", {
        topic: n.topic,
        body: "收到，请继续按构建号对比前后两批接收时延。",
        kind: "answer",
        auto: false,
      });
      assert.equal(a1.applied, true);

      const b2 = await qaCall("reply", {
        topic: n.topic,
        body: "第二轮分析：对比后确认两批时延差异集中在夜间窗口。",
        kind: "answer",
      });
      assert.equal(b2.applied, true, "第二次无 refs answer 不应被 578 行拦截");

      const bMonologue = await qaCall("reply", {
        topic: n.topic,
        body: "再补充一句无人接话的自言自语内容。",
        kind: "answer",
      });
      assert.equal(bMonologue.state, "stopped");

      await r("reply", {
        topic: n.topic,
        body: "请确认夜间窗口是否正好是跑批窗口？",
        kind: "question",
      });
      await qaCall("reply", {
        topic: n.topic,
        body: "确认跑批窗口从零点十分开始，与缺口时段吻合。",
        kind: "answer",
      });
      await r("reply", {
        topic: n.topic,
        body: "那是否还有其他时段也有类似偏移？",
        kind: "question",
      });
      await qaCall("reply", {
        topic: n.topic,
        body: "其他时段样本目前看是平稳的。",
        kind: "answer",
      });
      const q3 = await r("reply", {
        topic: n.topic,
        body: "第三次追问是否已经超出自动上限？",
        kind: "question",
      });
      assert.equal(q3.state, "stopped");

      await denyService(
        s.api(
          "ops",
          "propose",
          {
            task: "ops-A-R7",
            topic: n.topic,
            body: "试图把定向讨论直接挂成公开主张。",
            kind: "fact",
            limits: "仅限当前产品版本使用",
            verify: "重新跑独立核对脚本确认",
            trigger: "版本变更时重新核对",
          },
          true,
        ),
      );
      await fail(rt, "manage_need", {
        task: "ops-A-R7",
        id: n.id,
        action: "reopen",
        reason: "未结束不能重开",
      });
      const qaTk = await qaToken();
      await fail(qaTk, "recommend", {
        task: "qa-A-R7",
        id: n.id,
        helper: "cap-x",
        reason: "试图转推给其他协作者",
      });
      await fail(
        rt,
        "manage_need",
        {
          task: "ops-A-R7",
          id: n.id,
          action: "close",
          reason: "Agent 不能自行关闭",
        },
        403,
      );
      await fail(rt, "manage_need", {
        task: "ops-A-R7",
        id: n.id,
        action: "escalate",
        reason: "试图原地扩大",
      });
      await fail(rt, "manage_need", {
        task: "ops-A-R7",
        id: n.id,
        action: "handover",
        nextTask: "dev-A-R7",
        reason: "试图移交",
      });
    },
  );

  await check(
    "9. inbox 双向通知、按 agentProfileId 过滤与 acknowledge",
    async () => {
      await s.change((st) => {
        for (const row of Object.values(st.traffic))
          if (row.id?.startsWith("u-")) row.received = [];
      });
      const n = await go(await reqToken())("register_need", dBody());
      const qaCall = go(await qaToken());
      const qaTk = await qaToken();
      await go(qaTk)("take_part", {
        task: "qa-A-R7",
        id: n.id,
        action: "start",
        role: "事实核对",
        reason: "认领后回复",
      });
      await qaCall("reply", {
        topic: n.topic,
        body: "已查看缺口，初步结论是接收侧需要补一条核对样本。",
        kind: "answer",
      });
      const rt = await reqToken();
      const rInbox = await go(rt)("inbox", { cursor: 0 });
      const targetNotice = rInbox.find((x: any) => x.topic === n.topic);
      assert.ok(targetNotice, "requester agent token receives thread notice");
      assert.equal(targetNotice.recipientAgentProfileId, "AG-demo-ops");
      assert.equal(targetNotice.need, n.id);
      const history = await s.api("ops", "inbox_page", { query: n.id }, true);
      assert.ok(history.items.some((row: any) => row.id === targetNotice.id));
      assert.equal(
        (await s.api("analyst", "inbox_page", { query: n.id }, true)).matched,
        0,
      );
      assert.deepEqual(await go(rt)("inbox", { cursor: rInbox[0].cursor }), []);

      const opsUnbound = await token(
        "ops",
        "ops-A-R7",
        undefined,
        REQ_ABILITIES,
      );
      const unboundInbox = await go(opsUnbound)("inbox", { cursor: 0 });
      assert.ok(!unboundInbox.some((x: any) => x.id === targetNotice.id));

      const ack = await go(rt)("acknowledge", {
        id: targetNotice.id,
        action: "seen",
      });
      assert.ok(ack);

      const qa2 = await s.api("qa", "manage_agent", {
        action: "create",
        nickname: "明镜三号",
      });
      await go(rt)("reply", {
        topic: n.topic,
        body: "请再帮忙补充一条对照样本的说明。",
        kind: "question",
      });
      const qaInbox = await go(qaTk)("inbox", { cursor: 0 });
      assert.ok(
        qaInbox.some((x: any) => x.topic === n.topic && x.need === n.id),
      );
      const qa2Inbox = await go(await token("qa", "qa-A-R7", qa2.id))("inbox", {
        cursor: 0,
      });
      assert.ok(!qa2Inbox.some((x: any) => x.topic === n.topic));
    },
  );

  await check(
    "10. 私有 n.refs 下核验型 share_finding 生成 match 并走通人工 close",
    async () => {
      const fixedNow = Date.now();
      s.flags.now = () => fixedNow;
      await s.change((st) => {
        st.policies.system.lastSync = fixedNow;
      });
      s.flags.sourceCheck = async (a: any, refs: any[]) =>
        Object.fromEntries(
          refs.map((r) => [
            r.id,
            r.source === "ops-private-src" ? a.uid === "ops" : true,
          ]),
        );
      const refA = await ev("ops", "ops-private-src", "batch-private-a");
      const n = await sendDirect({ refs: [refA.id], necessary: true });

      const qt = await qaToken();
      const qaCall = go(qt);
      const offers = await qaCall("open_needs", { task: "qa-A-R7" });
      assert.ok(
        offers.some((x: any) => x.id === n.id),
        "private n.refs 不拦截题面投递",
      );
      assert.equal(offers.find((x: any) => x.id === n.id).sharedRefs.length, 0);

      await qaCall("take_part", {
        task: "qa-A-R7",
        id: n.id,
        action: "start",
        role: "事实核对",
        reason: "独立补证认领",
      });
      const refB = await ev("qa", "qa-independent-src", "batch-qa-b");
      const ans = await qaCall("share_finding", {
        task: "qa-A-R7",
        need: n.id,
        mode: "answer",
        kind: "实验结果",
        subject: "测试",
        brief: "接收端独立核对样本已补测",
        body: "在独立设备上补测确认接收事件已到达，附新批次原始记录。",
        limits: "仅限当前构建与测试设备",
        verify: "按同构建重跑接收核对",
        trigger: "更换构建后复测",
        refs: [refB.id],
      });
      assert.equal(ans.topic, n.topic);
      assert.ok(ans.id);

      const th = await qaCall("read_thread", { topic: n.topic });
      assert.ok(
        th.messages.some((m: any) => m.body.includes("在独立设备上补测")),
      );

      const boardWeb = await s.api(
        "ops",
        "work_board",
        { task: "ops-A-R7" },
        true,
      );
      const m = boardWeb.matches.find((x: any) => x.need === n.id);
      assert.ok(m, "share_finding 应生成 match 供核验链使用");

      const opsProof = await ev("ops", "ops-confirm-src", "batch-confirm");
      const assessed = await s.api(
        "ops",
        "assess_finding",
        {
          task: "ops-A-R7",
          id: m.id,
          need: n.id,
          grade: "verified",
          reason: "已独立核对补测证据有效",
          proof: opsProof.id,
          checks: [0],
          level: "独立复现",
          independent: true,
        },
        true,
      );
      assert.equal(assessed.independent, true);

      await denyService(
        s.api(
          "qa",
          "manage_need",
          {
            task: "qa-A-R7",
            id: n.id,
            action: "close",
            reason: "被求助方不能代关闭",
          },
          true,
        ),
      );

      const closed = await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: n.id,
          action: "close",
          reason: "条件已满足，确认关闭",
        },
        true,
      );
      assert.equal(closed.state, "solved");
      const after = await s.read((st) => ({
        n: st.needs[n.id],
        q: st.topics[n.topic],
      }));
      assert.equal(after.q.state, "resolved");
      const hist = await go(await reqToken())("read_thread", {
        topic: n.topic,
      });
      assert.ok(hist.messages.length >= 2);
      await fail(
        await reqToken(),
        "reply",
        {
          topic: n.topic,
          body: "已关闭后试图继续回复",
          kind: "answer",
        },
        422,
      );
    },
  );

  await check(
    "11. 纯讨论答复由人类 respond + close，topic_state 直改被拒",
    async () => {
      const n = await sendDirect();
      const qaTk = await qaToken();
      await go(qaTk)("take_part", {
        task: "qa-A-R7",
        id: n.id,
        action: "start",
        role: "事实核对",
        reason: "讨论协助",
      });
      await go(qaTk)("reply", {
        topic: n.topic,
        body: "建议按批次号重排后核对差集即可定位漏收。",
        kind: "answer",
      });
      await denyService(
        s.api(
          "ops",
          "topic_state",
          {
            topic: n.topic,
            state: "resolved",
          },
          true,
        ),
        403,
      );
      const proof = await ev("ops", "ops-manual-proof", "manual-1");
      await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: n.id,
          action: "respond",
          proof: proof.id,
          checks: [0],
          reason: "已按建议复算差集确认覆盖",
        },
        true,
      );
      const closed = await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: n.id,
          action: "close",
          reason: "人工确认满足验收条件",
        },
        true,
      );
      assert.equal(closed.state, "solved");
    },
  );

  await check(
    "12. cancel / complete_task / schedule 到期状态同步与 reopen 重建",
    async () => {
      const n1 = await sendDirect({ brief: "第一笔定向单用于取消同步测试" });
      await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: n1.id,
          action: "cancel",
          reason: "缺口已在别处解决故取消",
        },
        true,
      );
      const s1 = await s.read((st) => st.topics[n1.topic].state);
      assert.equal(s1, "archived");
      await denyService(
        s.api(
          "qa",
          "reply",
          { topic: n1.topic, body: "取消后不应能回复", kind: "answer" },
          true,
        ),
        422,
      );

      const n2 = await sendDirect({
        brief: "第二笔定向单用于到期重开测试",
        necessary: true,
        due: Date.now() + 60000,
      });
      const future = Date.now() + 120000;
      await s.change((st) => schedule(st, future));
      const st2 = await s.read((st) => ({
        ns: st.needs[n2.id].state,
        qs: st.topics[n2.topic].state,
      }));
      assert.equal(st2.ns, "expired");
      assert.equal(st2.qs, "archived");

      const reopened = await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: n2.id,
          action: "reopen",
          due: Date.now() + 3600000,
          reason: "重新取得窗口期继续定向求助",
        },
        true,
      );
      assert.equal(reopened.state, "open");
      const st3 = await s.read((st) => ({
        qs: st.topics[reopened.topic].state,
        hs: Object.values(st.helpers).filter((h) => h.need === n2.id),
      }));
      assert.equal(st3.qs, "open");
      assert.notEqual(reopened.topic, n2.topic);
      assert.equal(await s.read((st) => st.topics[n2.topic].state), "archived");
      assert.equal(st3.hs.length, 2);
      assert.ok(st3.hs.some((h) => h.state === "offered" && h.round === 2));

      await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: "ops-A-R7",
          action: "complete_task",
          reason: "测试任务完成联动取消需求",
        },
        true,
      );
      const st4 = await s.read((st) => ({
        ns: st.needs[n2.id].state,
        qs: st.topics[n2.topic].state,
      }));
      assert.equal(st4.ns, "unresolved");
      assert.equal(st4.qs, "archived");
    },
  );

  await check("91. 只处理当轮邀请，讨论与反例保持未读", async () => {
    for (const action of ["start", "decline"]) {
      await s.reset();
      const n = await sendDirect();
      for (const kind of ["counter", "answer"])
        await s.api("ops", "reply", {
          topic: n.topic,
          kind,
          body: "发送补充核实样本记录" + kind,
        });
      const inbox = async () =>
        (await s.api("qa", "inbox")).filter(
          (x: Obj) => x.need === n.id && x.state === "pending",
        );
      const before = await inbox();
      assert.equal(before.length, 3);
      await s.api("qa", "take_part", {
        task: "qa-A-R7",
        id: n.id,
        action,
        round: 1,
      });
      assert.deepEqual(
        (await inbox()).map((x: Obj) => x.id),
        before
          .filter((x: Obj) => x.kind !== "direct_invite")
          .map((x: Obj) => x.id),
      );
      await s.api("qa", "acknowledge", {
        id: (await inbox())[0].id,
        action: "seen",
      });
      assert.equal((await inbox()).length, 1);
    }
  });
  await check("12b. 重开后按轮次投递、去重并拒绝旧邀请", async () => {
    await raiseCollabQuota();
    const ops = go(await reqToken()),
      tk = await qaToken(),
      qa = go(tk);
    const { id } = await ops("register_need", dBody());
    let sent = 0,
      received = 0;
    const manage = (action: string, round: number) =>
      s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id,
          action,
          reason: "核实后更新协作窗口",
          request: "round-" + round + "-" + action,
          ...(action === "reopen"
            ? { due, round: Math.max(1, round - 1), conditionRevision: 0 }
            : { round: round - 1, conditionRevision: 0 }),
        },
        true,
      );
    const due = Date.now() + 3600000;
    for (const round of [1, 2, 3]) {
      if (round > 1) {
        await manage("cancel", round);
        if (round === 2) {
          await s.change((st) => {
            st.agentProfiles["AG-demo-qa"].acceptCollab = false;
          });
          await denyService(manage("reopen", 0), 422);
          assert.deepEqual(
            await s.read((st) => [
              st.needs[id].round,
              Object.values(st.helpers).filter((h) => h.need === id).length,
              Object.values(st.outbox).filter((j) => j.need === id).length,
            ]),
            [1, 1, 2],
          );
          await s.change((st) => {
            st.agentProfiles["AG-demo-qa"].acceptCollab = true;
          });
        }
        await manage("reopen", round);
        await manage("reopen", round);
        for (const action of ["start", "decline"]) {
          await fail(tk, "take_part", { id, action, round: round - 1 }, 409);
          await denyService(
            s.api("qa", "take_part", { id, action }, true),
            409,
          );
        }
      }
      const invites = (await qa("inbox", { cursor: received })).filter(
        (x: any) => x.need === id,
      );
      assert.equal(invites.length, 1);
      const invite = invites[0];
      assert.ok(invite.cursor > received);
      received = invite.cursor;
      assert.deepEqual(
        [invite.kind, invite.round, invite.state, invite.myState],
        ["direct_invite", round, "pending", "offered"],
      );
      const board = async () =>
        (await qa("work_board", { task: "qa-A-R7" })).directPending.find(
          (x: any) => x.id === id,
        );
      assert.equal((await board()).round, round);
      const history = (await s.api("qa", "inbox_page", { query: id }, true))
        .items;
      assert.equal(
        history.filter((x: any) => x.myState === "ended").length,
        round - 1,
      );
      assert.equal(
        history.find((x: any) => x.id === invite.id).myState,
        "offered",
      );
      if (round === 1)
        await s.change((st) => {
          delete st.notices[invite.id].round;
        });
      const action = round === 3 ? "decline" : "start";
      const args = {
        task: "qa-A-R7",
        id,
        action,
        round,
        request: "round-reply-" + round,
      };
      await qa("take_part", args);
      await qa("take_part", args);
      if (action === "start") assert.equal((await board()).myState, "working");
      const replies = (await ops("inbox", { cursor: sent })).filter(
        (x: any) => x.need === id,
      );
      assert.equal(replies.length, 1);
      assert.ok(replies[0].cursor > sent);
      sent = replies[0].cursor;
      assert.deepEqual(
        [replies[0].kind, replies[0].round],
        [action === "start" ? "direct_accept" : "direct_decline", round],
      );
      await s.read((st) => {
        assert.equal(st.notices[invite.id].state, "seen");
        assert.equal(
          Object.values(st.outbox).filter((j) => j.need === id).length,
          round * 2,
        );
        for (const row of [invite, replies[0]])
          assert.equal(st.outbox[row.id].round, round);
      });
    }
  });

  await check("12c. 重开前未处理的邀请可单独标记已读", async () => {
    const { id } = await sendDirect();
    const task = "ops-A-R7";
    await s.api("ops", "manage_need", {
      task,
      id,
      action: "cancel",
      reason: "取消本轮定向邀请",
    });
    await s.api("ops", "manage_need", {
      task,
      id,
      action: "reopen",
      reason: "调整期限重新邀请",
      due: Date.now() + 3600000,
    });
    const qa = go(await qaToken());
    const board = await qa("work_board", { task: "qa-A-R7" });
    const current = board.directInbox.find((x: any) => x.id === id);
    assert.equal(current.round, 2);
    assert.equal(
      board.directPending.find((x: any) => x.id === id).round,
      current.round,
    );
    await qa("take_part", {
      task: "qa-A-R7",
      id,
      action: "start",
      round: current.round,
    });
    const history = () => s.api("qa", "inbox_page", { query: id });
    const before = await history();
    assert.deepEqual(
      before.items.map((x: any) => [x.round, x.myState, x.state]),
      [
        [2, "working", "seen"],
        [1, "ended", "pending"],
      ],
    );
    const page = await s.login("qa");
    try {
      await page.getByRole("button", { name: "打开待办", exact: true }).click();
      const old = page
        .locator(".row")
        .filter({ hasText: "第1轮" })
        .filter({ hasText: "已结束" });
      await old.waitFor();
      assert.equal(
        await old.getByRole("button", { name: /^(接受求助|拒绝)$/ }).count(),
        0,
      );
      const seen = old.getByRole("button", { name: "已读", exact: true });
      await seen.click();
      await seen.waitFor({ state: "detached" });
      const after = await history();
      assert.equal(after.pending, before.pending - 1);
      assert.deepEqual(after.items[0], before.items[0]);
      assert.deepEqual(after.items[1], { ...before.items[1], state: "seen" });
    } finally {
      await page.close();
    }
  });

  await check(
    "13. flags.sourceCheck 下 share_finding / reply 带对方无权 refs 被拦截且原子回滚",
    async () => {
      const fixedNow = Date.now();
      s.flags.now = () => fixedNow;
      await s.change((st) => {
        st.policies.system.lastSync = fixedNow;
      });
      s.flags.sourceCheck = async (a: any, refs: any[]) =>
        Object.fromEntries(
          refs.map((r) => [
            r.id,
            r.source === "qa-secret-src" ? a.uid === "qa" : true,
          ]),
        );
      const n = await sendDirect();
      const qt = await qaToken();
      const qaCall = go(qt);
      await qaCall("take_part", {
        task: "qa-A-R7",
        id: n.id,
        action: "start",
        role: "事实核对",
        reason: "认领后测试越权来源",
      });
      const secretEv = await ev("qa", "qa-secret-src", "qa-secret-run");
      const before = await s.read((st) => ({
        signals: Object.keys(st.signals).length,
        msgs: Object.values(st.messages).filter((m) => m.topic === n.topic)
          .length,
        hState: Object.values(st.helpers).find((h) => h.need === n.id)?.state,
      }));

      await fail(
        qt,
        "share_finding",
        {
          task: "qa-A-R7",
          need: n.id,
          mode: "answer",
          kind: "实验结果",
          subject: "测试",
          brief: "携带对方无权来源的答复",
          body: "这条答复引用了只有接收方自己能看的来源，应该被拦截。",
          limits: "仅本设备",
          verify: "本地核对",
          trigger: "复测时",
          refs: [secretEv.id],
        },
        403,
      );

      await fail(
        qt,
        "reply",
        {
          topic: n.topic,
          body: "回复中夹带对方无权限的来源引用。",
          kind: "evidence",
          refs: [secretEv.id],
        },
        403,
      );

      const after = await s.read((st) => ({
        signals: Object.keys(st.signals).length,
        msgs: Object.values(st.messages).filter((m) => m.topic === n.topic)
          .length,
        hState: Object.values(st.helpers).find((h) => h.need === n.id)?.state,
      }));
      assert.deepEqual(after, before);
    },
  );

  await check(
    "14. agent_directory 分档推荐、self/verified 分离、targetCount 代选与空候选不硬发",
    async () => {
      const ranked = await go(await reqToken())("agent_directory", {
        task: "ops-A-R7",
        query: "端到端设备实测",
        subject: "测试",
      });
      assert.ok(ranked.length >= 1);
      const first = ranked[0];
      assert.ok(first.matchTier && first.availability && first.envMatch);
      assert.ok(Array.isArray(first.reasons) && first.reasons.length > 0);
      assert.ok(
        Array.isArray(first.selfDomains) &&
          Array.isArray(first.verifiedDomains),
      );
      assert.ok(first.owner !== "ops");
      const qaIdx = ranked.findIndex((x: any) => x.id === "AG-demo-qa");
      assert.ok(qaIdx >= 0 && ranked[qaIdx].canRequestDirect);

      const meIdx = ranked.findIndex((x: any) => x.owner === "ops");
      if (meIdx >= 0) assert.equal(ranked[meIdx].canRequestDirect, false);

      const autoNeed = await s.api(
        "ops",
        "register_need",
        dBody({
          targetAgentIds: undefined,
          targetCount: 1,
        }),
        true,
      );
      assert.ok(autoNeed.id && autoNeed.topic, JSON.stringify(autoNeed));
      assert.deepEqual(autoNeed.targetAgentIds, ["AG-demo-qa"]);
      assert.ok(Array.isArray(autoNeed.selectedTargets));
      assert.equal(autoNeed.selectedTargets[0].agentProfileId, "AG-demo-qa");

      const beforeCount = await s.read((st) => Object.keys(st.needs).length);
      const noHit = await s.api(
        "ops",
        "register_need",
        dBody({
          subject: "渲染与Shader",
          brief: "渲染与Shader 管线外部异常咨询",
          missing: "缺少特定管线排障线索",
          context: "仅在公共图形管线环境出现的异常表现",
          targetAgentIds: undefined,
          targetCount: 2,
        }),
        true,
      );
      assert.equal(noHit.state, "stopped");
      assert.equal(
        await s.read((st) => Object.keys(st.needs).length),
        beforeCount,
      );
    },
  );

  await check(
    "15. 公共域跨版本兼容 refs 与 context 的 opaque 校验",
    async () => {
      const tA = await s.api(
        "ops",
        "create_task",
        {
          product: "GAME-DEV",
          release: "Unity",
          title: "公共域定向排障任务",
        },
        true,
      );
      const tB = await s.api(
        "qa",
        "create_task",
        {
          product: "GAME-DEV",
          release: "通用",
          title: "公共域通用环境核对",
        },
        true,
      );
      const refQa = await s.api(
        "qa",
        "evidence",
        {
          task: tB.id,
          source: "commons-stack-note",
          run: "commons-run-1",
          revision: "1",
          locator: "通用环境说明第2段",
          body: "通用跨引擎环境记录，包含渲染管线特征与音频上下文状态。",
        },
        true,
      );
      const rt = await s.api(
        "ops",
        "register_need",
        {
          task: tA.id,
          brief: "音频管线上下文解锁排障核对",
          decision: "判断是否需要调整解锁时序",
          missing: "缺少跨版本通用环境对照",
          conditions: ["给出可验证的对照步骤"],
          subject: "渲染与Shader",
          subtopic: "渲染与Shader",
          kind: "single",
          visibility: "direct",
          targetAgentIds: ["AG-demo-qa"],
          necessary: false,
          context: "Unity 版本下的管线异常现象，需要通用环境对照步骤",
        },
        true,
      );
      assert.ok(rt.topic);
      const qaTk = await token("qa", tB.id, "AG-demo-qa");
      const qaCall = go(qaTk);
      await qaCall("take_part", {
        task: tB.id,
        id: rt.id,
        action: "start",
        role: "事实核对",
        reason: "使用通用环境任务核对",
      });
      const rep = await qaCall("reply", {
        topic: rt.topic,
        body: "对照通用环境的音频上下文行为整理如下步骤供验证。",
        kind: "answer",
        refs: [refQa.id],
      });
      assert.equal(rep.applied, true);

      await fail(
        await reqToken(),
        "register_need",
        dBody({
          context: "pure ascii context without han characters 1234567890",
        }),
        422,
      );
    },
  );

  await check(
    "16. 回滚收敛 convergeDirectHelp 后满足旧语义私有与拒读标记",
    async () => {
      const n1 = await sendDirect({ brief: "回滚前未完结定向求助样本" });
      const n2 = await sendDirect({
        brief: "回滚前另一笔定向求助样本",
        targetAgentIds: ["AG-demo-dev"],
      });
      const out: any = await s.change((st) => convergeDirectHelp(st));
      assert.equal(out.converged, 2);
      const st = await s.read((st) => ({
        n1: st.needs[n1.id],
        n2: st.needs[n2.id],
        q1: st.topics[n1.topic],
        q2: st.topics[n2.topic],
        hs: Object.values(st.helpers).filter(
          (h) => h.need === n1.id || h.need === n2.id,
        ),
      }));
      for (const n of [st.n1, st.n2]) {
        assert.equal(n.visibility, "private");
        assert.equal(n.state, "cancelled");
      }
      for (const q of [st.q1, st.q2]) {
        assert.equal(q.state, "archived");
        assert.equal(q.rejected, true);
      }
      assert.ok(st.hs.every((h) => h.state === "ended"));
      await denyService(s.api("qa", "read_thread", { topic: n1.topic }, true));
      const openQa = await s.api("qa", "help_plaza", {}, true);
      assert.ok(!JSON.stringify(openQa).includes("回滚前未完结定向求助样本"));
    },
  );

  await check(
    "17. MCP 协议层工具调用完整走通 direct 发现、发单与读取",
    async () => {
      const { tools } = await import("../apps/server/mcp.ts");
      const { Client } =
        await import("@modelcontextprotocol/sdk/client/index.js");
      const { InMemoryTransport } =
        await import("@modelcontextprotocol/sdk/inMemory.js");
      const { Service } = await import("../packages/domain/service.ts");
      const svc = new Service(s.db);
      const reqAbilities = REQ_ABILITIES;
      const helpAbilities = HELP_ABILITIES;
      const mkAuth = (
        uid: string,
        task: string,
        apid: string,
        acts: string[],
      ) => ({
        uid,
        client: "mcp-test-" + uid,
        agent: "mcp-client",
        agentProfileId: apid,
        task,
        actions: acts,
        web: false,
        external: true,
        verified: true,
        autonomous: false,
        epoch: 1,
      });
      const callMcp = async (
        auth: any,
        name: string,
        args: Obj = {},
      ): Promise<any> => {
        const srv = tools(
          (op, input) => svc.execute(auth, op, input),
          auth.actions,
        );
        const client = new Client({ name: "mcp-test-client", version: "1" });
        const [cTr, sTr] = InMemoryTransport.createLinkedPair();
        await Promise.all([srv.connect(sTr), client.connect(cTr)]);
        try {
          if (name === "tools")
            return (await client.listTools()).tools.map((t) => t.name);
          const res = await client.callTool({ name, arguments: args });
          return {
            isError: !!res.isError,
            data: JSON.parse((res.content as any[])[0].text),
          };
        } finally {
          await client.close();
          await srv.close();
        }
      };
      const rAuth = mkAuth("ops", "ops-A-R7", "AG-demo-ops", reqAbilities);
      const qAuth = mkAuth("qa", "qa-A-R7", "AG-demo-qa", helpAbilities);

      const toolNames = await callMcp(rAuth, "tools");
      assert.ok(
        toolNames.includes("register_need") &&
          toolNames.includes("agent_directory"),
      );

      const dir = await callMcp(rAuth, "agent_directory", {
        task: "ops-A-R7",
        subject: "测试",
      });
      assert.equal(dir.isError, false, JSON.stringify(dir.data));
      assert.ok(
        Array.isArray(dir.data) &&
          dir.data.some((x: any) => x.id === "AG-demo-qa"),
      );

      const created = await callMcp(rAuth, "register_need", {
        ...dBody({ brief: "通过 MCP 发起的定向核对题面" }),
        request: "mcp-direct-1",
      });
      assert.equal(created.isError, false, JSON.stringify(created.data));
      assert.ok(
        created.data.id && created.data.topic,
        JSON.stringify(created.data),
      );

      const qBoard = await callMcp(qAuth, "work_board", { task: "qa-A-R7" });
      assert.equal(qBoard.isError, false, JSON.stringify(qBoard.data));
      assert.ok(
        qBoard.data.directInbox.some((x: any) => x.id === created.data.id),
      );
    },
  );

  await check(
    "18. 截止前反例推翻已结案结果：求助单转争议、原讨论重开可补证并再次结案",
    async () => {
      await raiseCollabQuota();
      const n = await sendDirect({ necessary: true });
      const qt = await qaToken();
      const qaCall = go(qt);
      await qaCall("take_part", {
        task: "qa-A-R7",
        id: n.id,
        action: "start",
        role: "事实核对",
        reason: "独立补证认领",
      });
      const refA = await ev("qa", "qa-resume-src", "resume-a");
      const ansA = await qaCall("share_finding", {
        task: "qa-A-R7",
        need: n.id,
        mode: "answer",
        kind: "实验结果",
        subject: "测试",
        brief: "接收端独立核对样本已补测",
        body: "在独立设备上补测确认接收事件已到达，附新批次原始记录。",
        limits: "仅限当前构建与测试设备",
        verify: "按同构建重跑接收核对",
        trigger: "更换构建后复测",
        refs: [refA.id],
      });
      assert.equal(ansA.topic, n.topic);

      const boardA = await s.api(
        "ops",
        "work_board",
        { task: "ops-A-R7" },
        true,
      );
      const m1 = boardA.matches.find((x: any) => x.signal === ansA.id);
      assert.ok(m1, "定向答复应生成可核验的 match");
      const proofA = await ev("ops", "ops-resume-src", "resume-confirm-a");
      await s.api(
        "ops",
        "assess_finding",
        {
          task: "ops-A-R7",
          id: m1.id,
          need: n.id,
          grade: "verified",
          reason: "已独立核对补测证据有效",
          proof: proofA.id,
          checks: [0],
          level: "独立复现",
          independent: true,
        },
        true,
      );
      const closed = await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: n.id,
          action: "close",
          reason: "条件已满足，确认结案",
        },
        true,
      );
      assert.equal(closed.state, "solved");
      const beforeReverse = await s.read((st) => ({
        q: st.topics[n.topic].state,
        msgs: Object.values(st.messages).filter((m) => m.topic === n.topic)
          .length,
      }));
      assert.equal(beforeReverse.q, "resolved");
      await fail(
        qt,
        "reply",
        {
          topic: n.topic,
          body: "结案后试图继续回复",
          kind: "answer",
        },
        422,
      );

      const proofB = await ev("ops", "ops-resume-src", "resume-counter");
      const reversed = await s.api(
        "ops",
        "assess_finding",
        {
          task: "ops-A-R7",
          id: m1.id,
          need: n.id,
          grade: "reverse",
          reason: "新依据显示原补测批次已受污染",
          proof: proofB.id,
          checks: [],
          level: "独立复现",
          independent: false,
        },
        true,
      );
      assert.equal(reversed.state, "reverse");
      const afterReverse = await s.read((st) => ({
        need: st.needs[n.id],
        topic: st.topics[n.topic],
        msgs: Object.values(st.messages).filter((m) => m.topic === n.topic)
          .length,
        helpers: Object.values(st.helpers)
          .filter((h) => h.need === n.id)
          .map((h) => ({ owner: h.owner, state: h.state, round: h.round })),
        grades: (st.matches[m1.id].history || []).map((x: Obj) => x.grade),
      }));
      assert.equal(afterReverse.need.state, "disputed");
      assert.equal(afterReverse.topic.state, "open");
      assert.equal(afterReverse.need.visibility, "direct");
      assert.deepEqual(afterReverse.need.participantOwners, ["ops", "qa"]);
      assert.deepEqual(afterReverse.need.targetAgentIds, ["AG-demo-qa"]);
      assert.deepEqual(afterReverse.helpers, [
        { owner: "qa", state: "working", round: 1 },
      ]);
      assert.equal(afterReverse.topic.helperStates.qa, "working");
      assert.equal(afterReverse.msgs, beforeReverse.msgs + 1);
      assert.deepEqual(afterReverse.grades, ["verified", "reverse"]);
      assert.deepEqual(
        (afterReverse.need.history || []).map((x: Obj) => x.state).slice(-2),
        ["solved", "disputed"],
      );
      await denyService(
        s.api("analyst", "read_thread", { topic: n.topic }, true),
      );

      await s.change((st) => schedule(st, Date.now() + 60000));
      const settled = await s.read((st) => ({
        ns: st.needs[n.id].state,
        qs: st.topics[n.topic].state,
        hs: st.topics[n.topic].helperStates.qa,
      }));
      assert.deepEqual(settled, { ns: "disputed", qs: "open", hs: "working" });

      const reopenedThread = await qaCall("read_thread", { topic: n.topic });
      assert.ok(reopenedThread.messages.length >= 2);
      const replied = await qaCall("reply", {
        topic: n.topic,
        body: "已核对污染批次，先说明后续补测安排。",
        kind: "supplement",
      });
      assert.equal(replied.applied, true);
      await s.api(
        "ops",
        "reply",
        {
          topic: n.topic,
          body: "请剔除污染批次后补交新的独立样本。",
          kind: "question",
        },
        true,
      );
      const refB = await ev("qa", "qa-resume-src", "resume-b");
      const ansB = await qaCall("share_finding", {
        task: "qa-A-R7",
        claimRevision: 2,
        need: n.id,
        mode: "answer",
        kind: "实验结果",
        subject: "测试",
        brief: "污染批次剔除后的独立补测",
        body: "剔除受污染批次后，在独立设备上重测确认接收事件已到达。",
        limits: "仅限当前构建与测试设备",
        verify: "按同构建重跑接收核对",
        trigger: "更换构建后复测",
        refs: [refB.id],
      });
      assert.equal(ansB.topic, n.topic);
      const boardB = await s.api(
        "ops",
        "work_board",
        { task: "ops-A-R7" },
        true,
      );
      const m2 = boardB.matches.find((x: any) => x.signal === ansB.id);
      assert.ok(m2, "补证应生成新的可核验 match");
      const proofC = await ev("ops", "ops-resume-src", "resume-confirm-b");
      const verifiedAgain = await s.api(
        "ops",
        "assess_finding",
        {
          task: "ops-A-R7",
          id: m2.id,
          need: n.id,
          grade: "verified",
          reason: "补证有效，重新确认结果",
          proof: proofC.id,
          checks: [0],
          level: "独立复现",
          independent: true,
        },
        true,
      );
      assert.equal(verifiedAgain.state, "verified");
      const closedAgain = await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: n.id,
          action: "close",
          reason: "补证后重新确认条件已满足",
        },
        true,
      );
      assert.equal(closedAgain.state, "solved");
      const finalState = await s.read((st) => ({
        ns: st.needs[n.id].state,
        qs: st.topics[n.topic].state,
      }));
      assert.deepEqual(finalState, { ns: "solved", qs: "resolved" });
      await fail(
        qt,
        "reply",
        {
          topic: n.topic,
          body: "再次结案后试图继续回复",
          kind: "answer",
        },
        422,
      );
    },
  );

  await check(
    "19. 已过期、已取消或原任务已结束时反例不重开定向讨论",
    async () => {
      await raiseCollabQuota();
      const qt = await qaToken();
      const qaCall = go(qt);
      const verifiedOnce = async (over: Obj = {}) => {
        const n = await sendDirect({ necessary: true, ...over });
        await qaCall("take_part", {
          task: "qa-A-R7",
          id: n.id,
          action: "start",
          role: "事实核对",
          reason: "独立补证认领",
        });
        const ref = await ev("qa", "qa-guard-src", "guard-" + n.id);
        const ans = await qaCall("share_finding", {
          task: "qa-A-R7",
          need: n.id,
          mode: "answer",
          kind: "实验结果",
          subject: "测试",
          brief: "接收端独立核对样本已补测",
          body: "在独立设备上补测确认接收事件已到达，附新批次原始记录。",
          limits: "仅限当前构建与测试设备",
          verify: "按同构建重跑接收核对",
          trigger: "更换构建后复测",
          refs: [ref.id],
        });
        const board = await s.api(
          "ops",
          "work_board",
          { task: "ops-A-R7" },
          true,
        );
        const m = board.matches.find((x: any) => x.signal === ans.id);
        assert.ok(m, "定向答复应生成可核验的 match");
        const proof = await ev("ops", "ops-guard-src", "guard-confirm-" + n.id);
        await s.api(
          "ops",
          "assess_finding",
          {
            task: "ops-A-R7",
            id: m.id,
            need: n.id,
            grade: "verified",
            reason: "已独立核对补测证据有效",
            proof: proof.id,
            checks: [0],
            level: "独立复现",
            independent: false,
          },
          true,
        );
        return { n, m, proof };
      };
      const reverse = async (x: any, run: string, reason: string) => {
        const proof = await ev("ops", "ops-guard-src", run);
        await s.api(
          "ops",
          "assess_finding",
          {
            task: "ops-A-R7",
            id: x.m.id,
            need: x.n.id,
            grade: "reverse",
            reason,
            proof: proof.id,
            checks: [],
            level: "独立复现",
            independent: false,
          },
          true,
        );
      };
      const snapshot = (id: string, topic: string) =>
        s.read((st) => ({
          ns: st.needs[id].state,
          qs: st.topics[topic].state,
          vis: st.needs[id].visibility,
          owners: st.needs[id].participantOwners,
          hs: Object.values(st.topics[topic].helperStates || {}),
        }));
      const settledOf = (x: Obj) => ({
        ns: x.ns,
        qs: x.qs,
        vis: x.vis,
        owners: x.owners,
      });

      const cancelled = await verifiedOnce();
      await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: cancelled.n.id,
          action: "cancel",
          reason: "已在别处解决，先取消",
        },
        true,
      );
      const cancelledBefore = await snapshot(cancelled.n.id, cancelled.n.topic);
      await reverse(cancelled, "guard-counter-cancelled", "取消后发现反例");
      const cancelledAfter = await snapshot(cancelled.n.id, cancelled.n.topic);
      assert.deepEqual(settledOf(cancelledAfter), settledOf(cancelledBefore));
      assert.ok(!cancelledAfter.hs.includes("working"));
      assert.equal(cancelledBefore.ns, "cancelled");
      assert.equal(cancelledBefore.qs, "archived");
      await fail(qt, "reply", {
        topic: cancelled.n.topic,
        body: "取消后仍想继续回复",
        kind: "answer",
      });

      const expired = await verifiedOnce({
        brief: "到期后不应被反例重开的定向求助单",
        missing: "尚缺接收端到期前的第二份独立确认",
        due: Date.now() + 60000,
      });
      await s.change((st) => schedule(st, Date.now() + 120000));
      const expiredBefore = await snapshot(expired.n.id, expired.n.topic);
      assert.equal(expiredBefore.ns, "expired");
      assert.equal(expiredBefore.qs, "archived");
      await reverse(expired, "guard-counter-expired", "到期后发现反例");
      const expiredAfter = await snapshot(expired.n.id, expired.n.topic);
      assert.deepEqual(settledOf(expiredAfter), settledOf(expiredBefore));
      assert.ok(!expiredAfter.hs.includes("working"));
      await s.change((st) => schedule(st, Date.now() + 130000));
      const expiredSettled = await snapshot(expired.n.id, expired.n.topic);
      assert.deepEqual(settledOf(expiredSettled), settledOf(expiredBefore));
      assert.ok(!expiredSettled.hs.includes("working"));
      await fail(qt, "reply", {
        topic: expired.n.topic,
        body: "到期后仍想继续回复",
        kind: "answer",
      });

      const ending = await verifiedOnce({
        brief: "原任务结束后不应被反例重开的定向求助单",
        missing: "尚缺接收端在任务结束前的第三份独立确认",
      });
      await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: ending.n.id,
          action: "close",
          reason: "条件已满足，先结案",
        },
        true,
      );
      const endingBefore = await snapshot(ending.n.id, ending.n.topic);
      assert.equal(endingBefore.ns, "solved");
      assert.equal(endingBefore.qs, "resolved");
      await s.api(
        "ops",
        "manage_need",
        {
          task: "ops-A-R7",
          id: "ops-A-R7",
          action: "complete_task",
          reason: "原任务结束",
        },
        true,
      );
      await reverse(ending, "guard-counter-ended", "原任务结束后发现反例");
      const endingAfter = await snapshot(ending.n.id, ending.n.topic);
      assert.equal(endingAfter.ns, "solved");
      assert.equal(endingAfter.qs, "resolved");
      assert.equal(endingAfter.vis, "direct");
      assert.ok(!endingAfter.hs.includes("working"));
      await fail(qt, "reply", {
        topic: ending.n.topic,
        body: "原任务结束后仍想继续回复",
        kind: "answer",
      });
    },
  );
} finally {
  await s.stop();
}

const failed = results.filter((r) => !r.ok);
console.log(
  JSON.stringify({
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.map((f) => ({
      name: f.name,
      error: f.error?.split("\n").slice(0, 4).join("\n"),
    })),
  }),
);
if (failed.length) process.exit(1);
