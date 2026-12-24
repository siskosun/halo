import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { sandbox } from "./sandbox.ts";
import { id, values, hash, type Obj } from "../packages/domain/model.ts";
import { controls, schedule } from "../packages/domain/routing.ts";
import { tick } from "../apps/worker/main.ts";
import { notice } from "../packages/domain/knowledge.ts";
const env = await sandbox();
const {
  api: a,
  http,
  mcp,
  read,
  change,
  flags,
  seedData: { topic, claim, common, e1 },
} = env;
const eq: typeof assert.equal = assert.equal,
  ok: typeof assert.ok = assert.ok;
const task = "ops-A-R7",
  reason = "核实传播范围并按本次决定处理",
  subject = "数据分析";
// Seed events use wall time minus 28 hours. Keep every quota fixture on
// the next UTC day so demo events cannot enter its window or expire a grant.
const fixtureDay = new Date();
fixtureDay.setUTCDate(fixtureDay.getUTCDate()+1);
const atUTC = (h:number,m:number)=>new Date(fixtureDay).setUTCHours(h,m,0,0);
const now0 = atUTC(2,1);
let clock = now0;
const advance = (minutes: number) => (clock += minutes * 60000);
const cfg = (limits: Obj) => a("lead", "traffic_policy", { limits, reason });
const status = async (u = "ops") => (await a(u, "traffic_status")).self;
const set = (level: string, employee = "ops") =>
  a("lead", "traffic_decide", { employee, level, reason });
const prompt = (i: number | string, x: Obj = {}) => ({
  task,
  title: "入场指标如何核实第" + i + "批材料",
  body: "请核对本次试验的接收情况，第" + i + "批。",
  functions: ["测试"],
  depts: ["质量保障"],
  invite: ["qa"],
  ...x,
});
const ask = (i: number | string, x: Obj = {}) =>
  a("ops", "ask", prompt(i, x), false, "bot" + i);
const ev = (i: number | string, x: Obj = {}) => ({
  task,
  source: "device-" + i,
  revision: "1",
  run: "run-" + i,
  locator: "第七行记录",
  body: "本次设备验证已核实接收记录。",
  ...x,
});
const need = (i: number, x: Obj = {}) => ({
  task,
  brief: "核对退出事件批次" + i,
  decision: "判断这个比率能否用于报告",
  missing: "还需确认退出事件是否有接收记录" + i,
  conditions: ["收到同构建独立记录"],
  subject,
  kind: "single",
  visibility: "targeted",
  necessary: true,
  ...x,
});
const profile = (u: string) =>
  a(u, "collab_profile", {
    task: u + "-A-R7",
    discover: true,
    subjects: [subject],
    tools: ["验收"],
    model: "m1",
    enabled: [
      "share_finding",
      "register_need",
      "ask",
      "reply",
      "recommend",
      "take_part",
    ],
    muted: false,
  });
const share = (ref: string, x: Obj = {}) => ({
  task,
  kind: "实验结果",
  mode: "match",
  brief: "核对退出事件",
  subject,
  body: "核对退出事件的接收记录后仍有缺失",
  limits: "仅本轮设备",
  verify: "核对接收端版本",
  trigger: "版本变更后重新核验",
  refs: [ref],
  ...x,
});
const grant = async (agent: string, autonomous = false) =>
  (
    await a("ops", "delegate", {
      task,
      agent,
      expires: clock + 3600000,
      autonomous,
      abilities: [
        "ask",
        "reply",
        "register_need",
        "share_finding",
        "challenge",
        "risk",
        "inbox",
        "request_status",
      ],
    })
  ).token;
const blocked = (x: Obj) => {
  eq(x.state, "stopped");
  eq(x.applied, false);
  ok(x.stopReason);
};
const stats = async () =>
  read((s) =>
    [
      s.topics,
      s.messages,
      s.invites,
      s.notices,
      s.outbox,
      s.evidence,
      s.needs,
      s.helpers,
      s.signals,
      s.matches,
      s.claims,
    ].map((x) => values(x).length),
  );
const rows: Obj[] = [];
async function test(name: string, run: () => Promise<unknown>) {
  await env.reset();
  clock = now0;
  flags.now = () => clock;
  const start = Date.now(),
    key = "AB-" + String(rows.length + 1).padStart(3, "0");
  let error = "";
  try {
    await run();
  } catch (e) {
    error = String((e as any).stack ?? e)
      .split("\n")
      .slice(0, 4)
      .join("\n");
    console.error(key, error);
  }
  // Exclude historical demo events without comparing two different clocks.
  const historical = new Set(
    values(env.base.traffic).flatMap((p) =>
      [...(p.events ?? []), ...(p.received ?? [])].map((v) => v.at),
    ),
  );
  const snapshot = await read((s) =>
    values(s.traffic)
      .filter((x) => x.owner)
      .map((x) => ({
        employee: x.owner,
        sent: x.events.filter((v: Obj) => !historical.has(v.at) && !v.urgent)
          .length,
        urgent: x.events.filter((v: Obj) => !historical.has(v.at) && v.urgent)
          .length,
        reminders: x.received.filter((v: Obj) => !historical.has(v.at)).length,
        suppressed: x.summary.count || 0,
        level: x.level,
      })),
  );
  rows.push({
    id: key,
    name,
    passed: !error,
    error,
    ms: Date.now() - start,
    snapshot,
    actions: env.trace().map((x) => x.op),
  });
  console.log(key, error ? "FAIL" : "PASS", name);
  writeFileSync(".artifacts/traffic-tests.json", JSON.stringify(rows, null, 2));
}
try {
  await test("绕开笔谈直接调用 HTTP、MCP 与不同模型共用三条短时额度", async () => {
    ok((await http("ops", "ask", prompt(1))).body.id);
    ok((await mcp("external", "ask", prompt(2))).id);
    ok((await ask(3)).id);
    const before = await stats();
    blocked((await http("ops", "ask", prompt(4))).body);
    assert.deepEqual(await stats(), before);
    eq((await status()).auto, 3);
  });
  await test("模拟篡改技能伪造员工、紧急标记或跳过限额均不受理", async () => {
    for (const x of [
      { uid: "lead" },
      { web: true },
      { urgent: true },
      { skipQuota: true },
      { kind: "counter" },
    ])
      eq((await http("ops", "ask", prompt(1, x))).status, 400);
    eq((await status()).sent, 0);
  });
  await test("两个真实委托并发争抢最后三个名额，拒绝的请求不落帖也不外发", async () => {
    const tokens = await Promise.all([grant("alpha"), grant("beta")]);
    const before = await stats();
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        http(tokens[i % 2], "ask", prompt(i)),
      ),
    );
    eq(results.filter((r) => r.body.message && r.body.applied).length, 3);
    eq(results.filter((r) => r.body.state === "stopped").length, 5);
    const after = await stats();
    for (const j of [0, 1, 2, 3, 4]) eq(after[j] - before[j], 3);
  });
  await test("换产品、版本、回复类别或自行声明反例不能绕过总额", async () => {
    await ask(1);
    await ask(2, { task: "ops-B-R7" });
    await ask(3, { task: "ops-A-R8" });
    blocked(
      await a(
        "ops",
        "reply",
        { topic, kind: "counter", body: "旧口径存在待复核的情况" },
        false,
      ),
    );
    blocked(await a("ops", "evidence", ev(1), false));
  });
  await test("同一请求并发与跨进程重放只扣一次，换内容冲突", async () => {
    const x = prompt(1, { request: "once" }),
      r = await Promise.all([http("ops", "ask", x), http("ops", "ask", x)]);
    eq(r[0].body.id, r[1].body.id);
    ok(r[0].body.id);
    eq((await status()).auto, 1);
    await env.restart();
    eq((await http("ops", "ask", x)).body.id, r[0].body.id);
    eq((await http("ops", "ask", { ...x, title: "改动标题" })).status, 409);
    eq((await status()).auto, 1);
  });
  await test("拒绝回执可查询，冷却后同一请求不会补发", async () => {
    await cfg({ burst: 1 });
    await ask(1);
    const x = prompt(2, { request: "refused" });
    blocked((await http("ops", "ask", x)).body);
    const receipt = (
      await http("ops", "request_status", {
        action: "ask",
        requestId: "refused",
      })
    ).body;
    eq(receipt.state, "stopped");
    eq(receipt.applied, false);
    advance(11);
    blocked((await http("ops", "ask", x)).body);
    eq((await status()).summary.count, 1);
    ok((await ask(2)).id);
  });
  await test("滚动十分钟边界与北京时间跨日独立计算", async () => {
    await cfg({ burst: 1, daily: 1 });
    clock = atUTC(15,58);
    ok((await ask(1)).id);
    advance(3);
    blocked(await ask(2));
    eq((await status()).auto, 0);
    advance(7);
    ok((await ask(3)).id);
    advance(10);
    blocked(await ask(4));
  });
  await test("正常高峰手工工作与第二位员工不被单人自动限流连带阻断", async () => {
    for (let i = 0; i < 3; i++) ok((await ask(i)).id);
    blocked(await ask(4));
    for (let i = 0; i < 10; i++)
      ok((await a("ops", "ask", prompt("手工" + i))).id);
    ok((await a("dev", "ask", prompt(90, { task: "dev-A-R7" }), false)).id);
    eq((await status()).sent, 13);
  });
  await test("自动求助日限跨普通提问与结构化需求", async () => {
    await cfg({ questions: 1 });
    await profile("ops");
    await a("lead", "collab_policy", {
      ...controls,
      product: "A",
      automatic: true,
    });
    const g = await grant("pilot", true);
    ok((await http(g, "register_need", need(1))).body.id);
    advance(11);
    blocked(await ask(3));
    eq((await status()).auto, 1);
  });
  await test("自动候选日限覆盖反例标签，个人草稿不占传播额度", async () => {
    await cfg({ candidates: 1 });
    await profile("ops");
    await a("lead", "collab_policy", {
      ...controls,
      product: "A",
      automatic: true,
    });
    const g = await grant("pilot", true),
      one = await a("ops", "evidence", ev(1)),
      two = await a("ops", "evidence", ev(2));
    eq(
      (await http(g, "share_finding", share(one.id, { mode: "private" }))).body
        .state,
      "draft",
    );
    eq((await http(g, "share_finding", share(one.id))).body.state, "candidate");
    blocked(
      (await http(g, "share_finding", share(two.id, { kind: "反例" }))).body,
    );
    eq((await status()).auto, 1);
  });
  await test("补证被限时来源、原帖、投递和订阅写入一起回滚", async () => {
    await cfg({ burst: 1 });
    await ask(1);
    const before = await stats();
    const r = await a("ops", "supplement", { ...ev(11), topic });
    ok(r.id);
    await cfg({ totalBurst: 2 });
    const next = await stats();
    blocked(await a("ops", "supplement", { ...ev(12), topic }));
    assert.deepEqual(await stats(), next);
    eq(next[5], before[5] + 1);
  });
  await test("同源转载改写类别不再推动同一议题，另一业务对象可使用", async () => {
    const e = await a("ops", "evidence", ev(1)),
      alias = await a("ops", "evidence", ev(2, { origin: e.id }));
    const r = (q: string, ref: string, body: string, kind: string) =>
      a("ops", "reply", { topic: q, kind, refs: [ref], body }, false);
    ok((await r(topic, e.id, "独立接收端数据已核实", "answer")).message);
    blocked(
      await r(topic, alias.id, "修改表述后重复提供同一个依据", "counter"),
    );
    const other = await a("ops", "ask", prompt(8));
    ok((await r(other.id, e.id, "另一对象有不同的使用条件", "answer")).message);
  });
  await test("产品积压时只停止对应范围自动传播，清理后恢复", async () => {
    await cfg({ backlog: 1 });
    const pending = await a("dev", "propose", {
      ...common,
      body: "本轮事件覆盖仍需测试。",
    });
    eq(pending.state, "pending");
    blocked(await ask(1));
    ok((await ask(2, { task: "ops-B-R7" })).id);
    await a("lead", "review", { id: pending.id, decision: "reject", reason });
    ok((await ask(3)).id);
    eq((await status()).level, "normal");
  });
  await test("产品积压分钟阈值独立生效，紧急通道不受影响", async () => {
    await cfg({ queuedMinutes: 1 });
    await a("dev", "propose", { ...common, body: "实际退出上报仍未覆盖。" });
    blocked(await ask(1));
    ok(
      (
        await a(
          "ops",
          "risk",
          { body: "发现统计口径可能误用，需尽快复核。" },
          false,
        )
      ).id,
    );
  });
  await test("Agent 改写批次不能制造新根，人工独立复测保留但同源传播去重", async () => {
    const one = await a("ops", "evidence", ev(15), false);
    const two = await a(
      "ops",
      "evidence",
      ev(15, { run: "renamed" }),
      false,
      "different",
    );
    eq(two.id, one.id);
    eq(two.root, one.root);
    eq(two.duplicate, true);
    eq((await status()).sent, 1);
    await assert.rejects(
      a(
        "ops",
        "evidence",
        ev(15, { run: "changed", body: "已有记录换了未经确认的内容" }),
        false,
      ),
    );
    const more = await a("ops", "evidence", ev(15, { run: "separate-lab" }));
    assert.notEqual(more.root, one.root);
    ok(
      (
        await a(
          "ops",
          "reply",
          {
            topic,
            kind: "answer",
            refs: [one.id],
            body: "原始设备接收情况已经核实。",
          },
          false,
        )
      ).message,
    );
    blocked(
      await a(
        "ops",
        "reply",
        {
          topic,
          kind: "counter",
          refs: [more.id],
          body: "更改类别后复述同一个材料。",
        },
        false,
      ),
    );
  });
  await test("普通收件方预算跨发起人和社区提醒合并，无多余发件箱记录", async () => {
    await cfg({ recipient: 1 });
    const q = await ask(1),
      q2 = await a("dev", "ask", prompt(2, { task: "dev-A-R7" }));
    const sent = await read((s) =>
      values(s.outbox).filter(
        (j) => [q.id, q2.id].includes(j.topic) && j.owner === "qa",
      ),
    );
    eq(sent.length, 1);
    eq(sent[0].topic, q.id);
    eq((await status("qa")).summary.count, 1);
  });
  await test("邀请和社区帖子共享接收预算，静默保留授权手工查看", async () => {
    await cfg({ recipient: 1 });
    await profile("qa");
    await ask(1);
    const n = await a("ops", "register_need", need(2));
    const list = await a("qa", "open_needs", { task: "qa-A-R7" });
    eq(list.find((x: Obj) => x.id === n.id).notify, false);
    eq((await status("qa")).received, 1);
    eq((await status("qa")).summary.count, 1);
  });
  await test("同一邀请跨客户端并发拉取只触发一次", async () => {
    await profile("qa");
    const n = await a("ops", "register_need", need(2));
    const lists = await Promise.all(
      [1, 2, 3].map(() => a("qa", "open_needs", { task: "qa-A-R7" })),
    );
    eq(
      lists.filter((xs) => xs.find((v: Obj) => v.id === n.id)?.notify).length,
      1,
    );
    eq((await status("qa")).received, 1);
  });
  await test("整链触达只允许指定人数，超额订阅不进入自动投递", async () => {
    await cfg({ reach: 1 });
    await a("new", "subscribe", { product: "A", enabled: true });
    const q = await ask(3, { invite: ["qa", "dev"] });
    const jobs = await read((s) =>
      values(s.outbox).filter((x) => x.topic === q.id),
    );
    eq(jobs.length, 1);
    ok((await status()).summary.count > 0);
  });
  await test("链消息数按多人合并，后续级联不写入", async () => {
    await cfg({ messages: 2 });
    const q = await ask(3);
    ok(
      (
        await a("qa", "reply", {
          topic: q.id,
          kind: "answer",
          body: "已核实设备记录并等待结果",
        })
      ).message,
    );
    const before = await stats();
    blocked(
      await a("dev", "reply", {
        topic: q.id,
        kind: "counter",
        body: "新一轮发现反例需要复核",
      }),
    );
    assert.deepEqual(await stats(), before);
    eq(
      await read(
        (s) => values(s.messages).filter((x) => x.topic === q.id).length,
      ),
      2,
    );
  });
  await test("回复树深度按真实父消息累计，换人换类仍受限", async () => {
    await cfg({ depth: 1 });
    const q = await ask(1);
    const r = await a("dev", "reply", {
      topic: q.id,
      kind: "answer",
      body: "已收到待查记录。",
      parent: q.message,
    });
    ok(r.message);
    blocked(
      await a("qa", "reply", {
        topic: q.id,
        kind: "counter",
        parent: r.message,
        body: "另一个接收端有误差。",
      }),
    );
  });
  await test("推荐限额和协作链深度共同生效，失败不遗留受邀人", async () => {
    await cfg({ depth: 1 });
    await profile("dev");
    const n = await a("ops", "register_need", need(1));
    await profile("qa");
    await profile("new");
    const rec = (u: string, v: string) =>
      a(u, "recommend", {
        task: u + "-A-R7",
        id: n.id,
        helper: v + "-A-R7",
        reason,
      });
    eq((await rec("dev", "qa")).state, "suggested");
    blocked(await rec("qa", "new"));
    eq(
      await read(
        (s) => values(s.helpers).filter((h) => h.need === n.id).length,
      ),
      2,
    );
  });
  await test("定向答复不能借另一个同范围议题绕开原链", async () => {
    await profile("dev");
    const q = await ask(1),
      other = await ask(2);
    const n = await a("ops", "register_need", need(1, { topic: q.id }));
    await a("dev", "take_part", {
      task: "dev-A-R7",
      id: n.id,
      action: "start",
      reason,
      role: "事实核对",
    });
    const e = await a("dev", "evidence", ev(1, { task: "dev-A-R7" }));
    await assert.rejects(
      a(
        "dev",
        "share_finding",
        share(e.id, {
          task: "dev-A-R7",
          mode: "answer",
          need: n.id,
          topic: other.id,
        }),
      ),
      /定向答复/,
    );
    eq(await read((s) => values(s.matches).length), 0);
  });
  await test("反复超限依次进入限流、转审、隔离和停用，复核队列可见", async () => {
    await cfg({
      burst: 1,
      throttleAt: 1,
      reviewAt: 2,
      isolateAt: 3,
      disableAt: 4,
    });
    await ask(1);
    for (const [i, level] of [
      "throttle",
      "review",
      "quarantine",
      "disabled",
    ].entries()) {
      blocked(await ask(i + 2));
      eq((await status()).level, level);
    }
    eq((await http("ops", "ask", prompt(8))).status, 403);
    const team = (await a("lead", "traffic_status")).team;
    ok(team.find((x: Obj) => x.uid === "ops").review);
    eq((await a("qa", "traffic_status")).team.length, 0);
  });
  await test("短时误伤到期自动恢复，保留历史使用量", async () => {
    await cfg({ burst: 1, throttleAt: 1, cooldown: 10 });
    await ask(1);
    blocked(await ask(2));
    advance(11);
    eq((await status()).level, "normal");
    ok((await ask(3)).id);
    eq((await status()).auto, 2);
  });
  await test("隔离后申诉、拒绝重复、人工恢复，恢复不重放旧内容也不清零", async () => {
    await ask(1);
    await set("quarantine");
    blocked(await ask(2));
    await a("ops", "traffic_appeal", { reason });
    await assert.rejects(a("ops", "traffic_appeal", { reason }));
    ok((await status()).appeal);
    await set("normal");
    ok(!(await status()).appeal);
    eq((await status()).auto, 1);
    ok((await ask(3)).id);
    eq((await status()).auto, 2);
  });
  await test("普通员工、Agent 和本人不能代审，错序配置与敏感申诉被拒", async () => {
    await assert.rejects(
      a("qa", "traffic_policy", { limits: { burst: 2 }, reason }),
    );
    await assert.rejects(set("normal", "lead"));
    await assert.rejects(cfg({ reviewAt: 1 }));
    await assert.rejects(cfg({ burst: 0 }));
    eq(
      (
        await http("leadbot", "traffic_decide", {
          employee: "ops",
          level: "disabled",
          reason,
        })
      ).status,
      403,
    );
    await set("review");
    await assert.rejects(
      a("ops", "traffic_appeal", { reason: "密码=合成验证样本" }),
    );
  });
  await test("停用后 Agent 仅保留只读收尾，紧急上报与争议须本人网页操作", async () => {
    await set("disabled");
    try {
      await assert.rejects(
        a("ops", "risk", { body: "停用期尝试上报风险。" }, false),
        (e: any) => e.status === 403 && e.code === "suspended",
      );
      await assert.rejects(
        a("ops", "challenge", { id: claim, reason }, false),
        (e: any) => e.status === 403 && e.code === "suspended",
      );
      await assert.rejects(
        a("ops", "report_outcome", { task, id: "iss_nonexistent_suspend_check", outcome: "counter", reason }, false),
        (e: any) => e.status === 403 && e.code === "suspended",
      );
      const inboxOut = await a("ops", "inbox", {}, false);
      ok(Array.isArray(inboxOut));
      await a("ops", "traffic_appeal", { reason: "停用影响正常协作，申请复核" });
      ok((await status()).appeal);
    } finally {
      await set("normal");
    }
  });
  await test("反例复核独立于普通配额和接收打扰预算", async () => {
    await cfg({ recipient: 1, burst: 1 });
    await ask(1, { invite: ["lead"] });
    blocked(await ask(2));
    const r = await a("ops", "challenge", { id: claim, reason }, false);
    ok(r.id);
    ok(
      await read((s) =>
        values(s.notices).some(
          (x) => x.kind === "dispute" && x.event === r.id && x.owner === "lead",
        ),
      ),
    );
  });
  await test("隔离期间后台补位和已排队普通投递停止，紧急提醒可送达", async () => {
    clock = Date.now();
    await cfg({ recipient: 3 });
    await profile("qa");
    const n = await a("ops", "register_need", need(1));
    const q = await ask(3);
    await set("quarantine");
    await profile("dev");
    await change((s) => schedule(s, clock + 86400000));
    eq(
      await read(
        (s) =>
          values(s.helpers).filter((h) => h.need === n.id && h.owner === "dev")
            .length,
      ),
      0,
    );
    const urgent = await a(
      "ops",
      "risk",
      { body: "急需核查合成数据口径问题。" },
      false,
    );
    const sent: string[] = [];
    await tick(env.db, async (_, id) => {
      sent.push(id);
    });
    const jobs = await read((s) => sent.map((k) => s.outbox[k]));
    ok(!jobs.some((j) => j.topic === q.id));
    ok(jobs.some((j) => j.object === urgent.id));
  });
  await test("跨日投递按实际日期复核接收预算，不重复扣同日重试", async () => {
    const { mayRelay } = await import("../packages/domain/traffic.ts");
    await cfg({ recipient: 1 });
    clock = atUTC(15,59);
    const x = await ask(10);
    advance(2);
    const y = await ask(20);
    await change((s) => {
      const of = (k: string) => values(s.outbox).find((x) => x.topic === k)!;
      eq(mayRelay(s, of(x.id), clock), false);
      eq(mayRelay(s, of(y.id), clock), true);
      eq(mayRelay(s, of(y.id), clock), true);
    });
    eq((await status("qa")).received, 1);
  });
  await test("延迟邀请在实际可见日复核接收额度，静默后不自动补发", async () => {
    await cfg({ recipient: 1 });
    clock = atUTC(15,59);
    await profile("qa");
    await change((s) => {
      s.capabilities["qa-A-R7"].digest = true;
    });
    const n = await a("ops", "register_need", need(1));
    advance(241);
    await ask(2);
    const list = () => a("qa", "open_needs", { task: "qa-A-R7" });
    eq((await list()).find((x: Obj) => x.id === n.id).notify, false);
    advance(1440);
    eq((await list()).find((x: Obj) => x.id === n.id).notify, false);
  });
  await test("事务故障零扣费零触达，响应丢失按请求恢复一次", async () => {
    const before = await stats();
    flags.fail = (op) => op === "ask";
    await assert.rejects(ask(1));
    delete flags.fail;
    assert.deepEqual(await stats(), before);
    eq((await status()).auto, 0);
    flags.afterCommit = (op) => op === "ask";
    await assert.rejects(ask(2, { request: "lost" }));
    delete flags.afterCommit;
    ok((await ask(2, { request: "lost" })).id);
    eq((await status()).auto, 1);
  });
  await test("提醒超额不阻断系统纠错和原件撤回", async () => {
    await cfg({ recipient: 1 });
    await ask(1);
    await change((s) =>
      notice(s, "qa", "recheck-test", "recheck", claim, clock),
    );
    ok(
      await read((s) =>
        values(s.outbox).some((x) => x.event === "recheck-test"),
      ),
    );
    await set("disabled", "dev");
    await a("dev", "withdraw_source", { id: e1, reason });
    eq(await read((s) => s.evidence[e1].live), false);
  });
  await test("审核员受限时重开影子单不产生新轮次，人工重复送审只唤醒一次", async () => {
    const { defaults } = await import("../packages/contracts/governance.ts");
    await a("lead", "configure_review", {
      ...defaults,
      task: "lead-A-R7",
      mode: "shadow",
      domain: "general",
      reason,
      notify: true,
    });
    const x = {
      ...common,
      domain: "general",
      body: "本次合成样例尚需接收侧独立核实。",
    };
    const first = await a("dev", "propose", x),
      second = await a("dev", "propose", x);
    eq(first.state, "pending");
    eq(second.state, "pending");
    const prior = (await status("lead")).sent;
    const open = () =>
      a("lead", "open_review", {
        id: first.id,
        task: "lead-A-R7",
        domain: "general",
        reason,
      });
    const existing = await open();
    ok(existing.duplicate && existing.id);
    eq((await open()).id, existing.id);
    eq((await status("lead")).sent, prior);
    eq(await read((s) => values(s.packets).length), 1);
    await change((s) => {
      s.people.analyst.admin = true;
    });
    await a("analyst", "traffic_decide", {
      employee: "lead",
      level: "quarantine",
      reason,
    });
    blocked(
      await a("lead", "open_review", {
        id: first.id,
        task: "lead-A-R7",
        domain: "general",
        reason,
        restart: true,
      }),
    );
    eq(await read((s) => values(s.packets).length), 1);
  });
  await test("网页实际申诉与管理员恢复，手机端无横向溢出", async () => {
    delete flags.now;
    await set("quarantine");
    const p = await env.login("ops", 390);
    await p.goto(env.origin + "/#settings");
    const box = p.locator(".flowdesk");
    await box.getByPlaceholder("请勿填写敏感原值或原件正文").fill(reason);
    await box.getByText("提交申诉", { exact: true }).click();
    await box.getByText("已提交申诉，等待管理员处理。").waitFor();
    await env.shot(p, "traffic-mobile");
    await p.close();
    const admin = await env.login("lead");
    await admin.goto(env.origin + "/#settings");
    const d = admin.locator(".flowdesk details").first();
    await d.locator("summary").click();
    await d.locator("select").first().selectOption("ops");
    await d.locator("select").last().selectOption("normal");
    await d.locator("input").fill(reason);
    await env.shot(admin, "traffic-admin");
    let sawConfirm = false;
    admin.on("dialog", async (dlg) => {
      sawConfirm = true;
      await dlg.accept();
    });
    await d.getByText("保存处理决定").click();
    await admin
      .locator(".flowdesk")
      .getByText(/已保存/)
      .waitFor();
    ok(sawConfirm, "管理员调整流控前出现二次确认");
    eq((await status()).level, "normal");
    await admin.close();
  });
  await test("默认日额度二十次跨客户端合并，下一日恢复", async () => {
    for (let i = 0; i < 20; i++) {
      if (i % 3 === 0) advance(11);
      ok((await a("ops", "evidence", ev(i), false, "m" + i)).id);
    }
    advance(11);
    blocked(await ask(99));
    eq((await status()).auto, 20);
    advance(1440);
    ok((await ask(100)).id);
  });
  await test("自动重复送审同一业务主张免重复打扰，不同主张可独立审查", async () => {
    const x = { ...common, body: "核实本批次缺少一条退出记录。" };
    const first = await a("dev", "propose", x, false);
    eq(first.state, "pending");
    const before = await stats();
    blocked(
      await a(
        "dev",
        "propose",
        { ...x, body: "核实本批次缺少一条退出记录！" },
        false,
        "otherClient",
      ),
    );
    assert.deepEqual(await stats(), before);
    const next = await a(
      "dev",
      "propose",
      { ...x, body: "当前样本只能判断测试设备的情况。" },
      false,
    );
    eq(next.state, "pending");
  });
  await test("待审议题的作者被隔离后，管理员无法误触发后续传播", async () => {
    await a("lead", "channels", {
      product: "A",
      moderate: true,
      pauseAgents: false,
      pauseRelay: false,
    });
    const x = await ask(9);
    eq(x.state, "pending");
    await set("quarantine");
    blocked(await a("lead", "moderate", { id: x.id, decision: "publish" }));
    eq(await read((s) => s.topics[x.id].state), "pending");
    await set("normal");
    eq(
      (await a("lead", "moderate", { id: x.id, decision: "publish" })).state,
      "open",
    );
  });
  await test("积压和接收预算同样抑制后到的匹配结果，授权正文可手动核实", async () => {
    await cfg({ recipient: 1 });
    await profile("dev");
    const n = await a("ops", "register_need", need(1));
    await a("qa", "ask", prompt(1, { task: "qa-A-R7", invite: ["ops"] }));
    await a("dev", "take_part", {
      task: "dev-A-R7",
      id: n.id,
      action: "start",
      reason,
      role: "事实核对",
    });
    const proof = await a("dev", "evidence", ev(18, { task: "dev-A-R7" }));
    await a(
      "dev",
      "share_finding",
      share(proof.id, { task: "dev-A-R7", mode: "answer", need: n.id }),
    );
    const board = await a("ops", "work_board", { task });
    eq(board.matches.length, 1);
    eq(board.matches[0].notify, false);
    eq((await status()).received, 1);
    await advance(5);
    await cfg({ backlog: 1 });
    await a("dev", "propose", {
      ...common,
      body: "本次退出样本仍需重新核实。",
    });
    const second = await a("ops", "register_need", need(2));
    eq(
      await read(
        (s) => values(s.helpers).filter((h) => h.need === second.id).length,
      ),
      0,
    );
  });
} finally {
  await env.stop();
}
console.log(
  "traffic",
  rows.length,
  "failed",
  rows.filter((x) => !x.passed).map((x) => x.id),
);
assert.equal(rows.length, 40);
assert.equal(rows.filter((x) => !x.passed).length, 0);
