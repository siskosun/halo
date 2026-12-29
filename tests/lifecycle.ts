import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { controls } from "../packages/domain/routing.ts";
import { MAX_ATTEMPTS, tick } from "../apps/worker/main.ts";
import type { Obj } from "../packages/domain/model.ts";

const s = await sandbox();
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

try {
  const manage = (id: string, action: string, extra: Obj = {}) =>
    s.api("ops", "manage_need", {
      task: "ops-A-R7",
      id,
      action,
      reason: "人工核对后调整协作状态",
      ...extra,
    });
  const take = (id: string, round = 1) =>
    s.api("qa", "take_part", { id, round, action: "start", task: "qa-A-R7" });
  const reply = (topic: string) =>
    s.api("qa", "reply", {
      topic,
      kind: "answer",
      body: "同步一条独立样本的核验记录。",
    });
  const supplement = (topic: string) =>
    s.api("qa", "supplement", {
      task: "qa-A-R7",
      topic,
      source: "qa-test",
      revision: "1",
      run: "one",
      locator: "样本第1行",
      body: "独立设备已核对记录与事件",
    });
  const rejectSupplement = async (topic: string) => {
    const before = await s.read((st) => st.evidence);
    await assert.rejects(supplement(topic), { status: 422 });
    assert.deepEqual(await s.read((st) => st.evidence), before);
  };
  for (const action of [
    "offered",
    "seen",
    "start",
    "decline",
    "cancel",
    "expiry",
    "reopen",
    "race",
  ]) {
    await s.reset();
    const n = await s.api("ops", "register_need", dBody());
    const evt = await s.read(
      (st) =>
        Object.values(st.outbox).find(
          (j) => j.need === n.id && j.kind === "direct_invite",
        )!.id,
    );
    if (action === "seen")
      await s.api("qa", "acknowledge", { id: evt, action: "seen" });
    else if (action === "expiry") {
      await s.change((st) => {
        st.needs[n.id].due = Date.now() - 1;
      });
      await assert.rejects(reply(n.topic));
      await rejectSupplement(n.topic);
      await assert.rejects(manage(n.id, "wait"));
    } else if (action === "reopen") {
      await reply(n.topic);
      await manage(n.id, "cancel");
      const fresh = await manage(n.id, "reopen");
      await take(n.id, 2);
      await assert.rejects(reply(n.topic));
      await rejectSupplement(n.topic);
      const added = await supplement(fresh.topic);
      assert.equal(added.state, "open");
      assert.ok(
        await s.read(
          (st) =>
            st.evidence[added.evidence] &&
            Object.values(st.messages).some(
              (m) =>
                m.topic === fresh.topic && m.refs?.includes(added.evidence),
            ),
        ),
      );
      await reply(fresh.topic);
      for (const op of [
        "cancel",
        "wait",
        "dispute",
        "unresolved",
        "unverified",
      ])
        await assert.rejects(
          manage(n.id, op, { round: 1, conditionRevision: 0 }),
          { status: 409 },
        );
    } else if (action === "race") {
      const original = s.db.tx.bind(s.db);
      let changed = false;
      s.db.tx = new Proxy(original, {
        async apply(target, self, args: Parameters<typeof original>) {
          if (
            args[0] === "notification_acl" &&
            args[4]?.b.id === evt &&
            !changed
          ) {
            changed = true;
            await manage(n.id, "cancel");
          }
          return target.apply(self, args);
        },
      });
    } else if (action === "cancel")
      await s.api("ops", "manage_need", {
        task: "ops-A-R7",
        id: n.id,
        action,
        reason: "人工核对后调整协作状态",
      });
    else if (action !== "offered")
      await s.api("qa", "take_part", {
        task: "qa-A-R7",
        id: n.id,
        action,
        round: 1,
      });
    const sent: string[] = [];
    for (let i = 0; i < 2; i++)
      await tick(s.db, async (_, id) => {
        sent.push(id);
      });
    assert.equal(
      sent.filter((x) => x === evt).length,
      ["seen", "offered"].includes(action) ? 1 : 0,
      action,
    );
    const out = await s.read((st) => st.outbox[evt]);
    assert.equal(out.state, "done");
    if (!["seen", "offered"].includes(action)) {
      assert.equal(out.tries, 0);
      assert.equal(out.skipReason, "invitation_inactive");
    }
    if (["decline", "start"].includes(action))
      assert.ok(
        await s.read((st) =>
          sent.some(
            (k) =>
              st.outbox[k].kind ===
              "direct_" + (action === "start" ? "accept" : "decline"),
          ),
        ),
      );
  }
  await s.reset();
  // The relay accepted the final attempt but the settlement transaction failed.
  const held = await s.api("ops", "register_need", dBody());
  const event = await s.read(
    (st) =>
      Object.values(st.outbox).find(
        (j) => j.need === held.id && j.kind === "direct_invite",
      )!.id,
  );
  await s.change((st) => {
    st.outbox[event].tries = MAX_ATTEMPTS - 1;
  });
  const deliveries: string[] = [];
  const relay = async (_: string, id: string) => {
    if (id === event) deliveries.push(id);
  };
  s.flags.fail = (op) => op === "delivery";
  try {
    await assert.rejects(tick(s.db, relay));
  } finally {
    delete s.flags.fail;
  }
  assert.deepEqual(deliveries, [event]);
  assert.equal(await s.read((st) => st.outbox[event].state), "sending");
  await manage(held.id, "cancel");
  await s.change((st) => {
    st.outbox[event].next = Date.now() - 1;
  });
  await tick(s.db, relay);
  await tick(s.db, relay);
  assert.deepEqual(deliveries, [event]);
  const uncertain = await s.read((st) => st.outbox[event]);
  assert.equal(uncertain.state, "manual");
  assert.equal(uncertain.reconcile, true);
  assert.equal(uncertain.tries, MAX_ATTEMPTS);
  assert.equal(uncertain.lease, undefined);
  await s.reset();
  const first = await s.api("ops", "register_need", dBody());
  await manage(first.id, "unresolved");
  await assert.rejects(manage(first.id, "dispute"));
  const prior = process.env.WB_DIRECT_OFFERED_CAP;
  try {
    process.env.WB_DIRECT_OFFERED_CAP = "1";
    await s.api(
      "ops",
      "register_need",
      dBody({ missing: "另一个岗位的设备尚缺核实" }),
    );
    await assert.rejects(manage(first.id, "reopen"), { status: 422 });
  } finally {
    if (prior === undefined) delete process.env.WB_DIRECT_OFFERED_CAP;
    else process.env.WB_DIRECT_OFFERED_CAP = prior;
  }
  await s.reset();
  const n = await s.api(
    "ops",
    "register_need",
    dBody({ window: "过去七天", claim: s.seedData.claim }),
  );
  await take(n.id);
  const evidence = await s.api("qa", "evidence", {
    task: "qa-A-R7",
    source: "qa-test",
    revision: "1",
    run: "one",
    locator: "样本第1行",
    body: "独立设备已核对记录与事件",
  });
  const answer = (extra: Obj = {}) =>
    s.api("qa", "share_finding", {
      task: "qa-A-R7",
      need: n.id,
      mode: "answer",
      kind: "实验结果",
      subject: "测试",
      brief: "接收端独立核对样本已补测",
      body: "新设备接收事件已到达，附新批次原始记录。",
      limits: "仅限当前构建与测试设备",
      verify: "按同构建重跑接收核对",
      trigger: "更换构建后复测",
      refs: [evidence.id],
      window: "过去七天",
      ...extra,
    });
  await s.api("lead", "collab_policy", {
    product: "A",
    ...controls,
    matching: false,
  });
  await assert.rejects(answer(), { status: 409 });
  await s.api("lead", "collab_policy", { product: "A", ...controls });
  await assert.rejects(answer({ window: "过去三十天" }), { status: 422 });
  await manage(n.id, "append_conditions", {
    round: 1,
    conditionRevision: 0,
    conditions: ["补齐另一台设备的独立结果"],
  });
  await assert.rejects(answer(), { status: 409 });
  assert.equal(
    (await s.api("qa", "work_board", { task: "qa-A-R7" })).directInbox[0]
      .myState,
    "working",
  );
  const current = { round: 1, conditionRevision: 1, claimRevision: 1 };
  const source = await s.read((st) => st.evidence[s.seedData.e1].source);
  await s.change((st) => {
    st.policies.system.lastSync = Date.now();
  });
  s.flags.sourceCheck = async (auth, refs) =>
    Object.fromEntries(
      refs.map((r) => [r.id, auth.uid !== "ops" || r.source !== source]),
    );
  await assert.rejects(answer(current), { status: 422 });
  delete s.flags.sourceCheck;
  const result = await answer({
    round: 1,
    conditionRevision: 1,
    claimRevision: 1,
  });
  assert.ok(
    (await s.api("ops", "work_board", { task: "ops-A-R7" })).matches.some(
      (m: Obj) => m.signal === result.id,
    ),
  );
  const withdrawn = await s.api(
    "ops",
    "register_need",
    dBody({
      window: "过去七天",
      claim: s.seedData.claim,
      missing: "另一批独立样本尚待复验",
    }),
  );
  await take(withdrawn.id);
  await s.api("dev", "withdraw_source", {
    id: s.seedData.e1,
    reason: "源记录已作废请撤销相关引用",
    confirmCascade: true,
  });
  await assert.rejects(answer({ need: withdrawn.id }), { status: 422 });
  const snapshot = await s.read((st) => ({
    state: Object.values(st.helpers).find((h) => h.need === withdrawn.id)
      ?.state,
    matches: Object.values(st.matches).filter((m) => m.need === withdrawn.id)
      .length,
    signals: Object.values(st.signals).filter((f) => f.need === withdrawn.id)
      .length,
  }));
  assert.deepEqual(snapshot, { state: "working", matches: 0, signals: 0 });
} finally {
  await s.stop();
}
