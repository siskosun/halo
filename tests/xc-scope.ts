import assert from "node:assert/strict";
import {
  blank,
  type Item,
  type Ctx,
  type Obj,
} from "../packages/domain/model.ts";
import { assess } from "../packages/domain/fit.ts";
import { issue, recordUse } from "../packages/domain/knowledge.ts";
const task = { id: "t", product: "A", release: "R7", purpose: "核对发布规则" };
const s = blank();
s.policies = {
  system: { id: "system" },
  A: { id: "A", releases: ["R7", "R8"] },
};
s.evidence.ex = {
  id: "ex",
  product: "A",
  release: "R7",
  live: true,
  root: "r",
  source: "demo",
  revision: "1",
  locator: "row",
};
const c = {
  uid: "ops",
  web: true,
  user: { products: ["A"], groups: [] },
  now: 120,
} as unknown as Ctx;
const both = "苹果充值对账按什么结算时区以及订单去重键是什么？";
const ratio = "当前活动灰度比例是多少？";
const zone = "苹果充值对账按北京时间自然日切天结算。";
let seq = 0;
function example(body: string, extra: Obj = {}): Item {
  const id = "claim-" + ++seq;
  return (s.claims[id] = {
    id,
    series: id,
    version: 1,
    product: "A",
    release: "R7",
    aliases: [],
    state: "active",
    reviewedBy: "lead",
    kind: "fact",
    refs: ["ex"],
    functions: [],
    depts: [],
    roots: ["r"],
    parents: [],
    mentions: [],
    rebuts: [],
    body,
    limits: "限本次样本",
    verify: "查看原始记录",
    ...extra,
  } as any);
}
const take = (x: Item, query?: string, t = task) =>
  issue(s, c, t, { task: t.id, id: x.id, query }, "k" + ++seq);
function expect(x: Item, q: string, level: string) {
  const before = Object.keys(s.issues).length,
    fit = assess(q, x, s, c.now);
  assert.equal(fit.answerability, level, JSON.stringify([x.body, q, fit]));
  assert.equal(take(x, q).can_cite, level === "inspect", q);
  assert.equal(
    Object.keys(s.issues).length - before,
    Number(level === "inspect"),
  );
}
expect(example(zone + "按 order_id 去重。"), both, "inspect");
expect(example(zone), both, "partial");
expect(
  example(zone, { exceptions: "去重键尚未确认，不得使用 order_id。" }),
  both,
  "partial",
);
const valid = example(zone + "按 transaction_id 去重。", {
  exceptions: "不得使用 order_id。",
});
expect(valid, both, "inspect");
expect(valid, "苹果充值对账是否可以使用 order_id 去重？", "inspect");
for (const field of ["body", "limits", "exceptions"]) {
  const ban = "不得使用 order_id 和 device_id 去重。";
  const card = (k: string) =>
    example(
      zone + "按 " + k + " 去重。" + (field === "body" ? ban : ""),
      field === "body" ? {} : { [field]: ban },
    );
  expect(card("device_id"), both, "partial");
  expect(card("order_id"), both, "partial");
  expect(card("transaction_id"), both, "inspect");
  expect(
    card("transaction_id"),
    "苹果充值对账是否可以使用 device_id 去重？",
    "inspect",
  );
}
expect(
  example("苹果充值对账按自然日切天，按 order_id 去重。"),
  both,
  "partial",
);
expect(
  example("苹果充值对账按 UTC+8 切天，按 order_id 去重。"),
  both,
  "inspect",
);
expect(
  example("苹果充值对账按自然日结算，按 order_id 去重。", {
    verify: "例如 UTC+8 切天",
    limits: "北京时间",
  }),
  both,
  "partial",
);
expect(
  example(
    "苹果充值对账不按北京时间，按 UTC-5 结算；禁止按 order_id 去重，但按 transaction_id 去重。",
  ),
  both,
  "inspect",
);
const yesterday = example("昨天活动灰度比例为 30%，当前比例待核。");
expect(yesterday, ratio, "gap");
expect(yesterday, "昨日活动灰度比例是多少？", "inspect");
assert.equal(take(yesterday).can_cite, false);
assert.equal(
  take(yesterday, "昨日活动灰度比例是多少？", {
    ...task,
    purpose: "汇报当前值",
  }).can_cite,
  false,
);
assert.equal(take(example("当前活动灰度比例为 20%。"), ratio).can_cite, false);
const window = {
  from: 100,
  until: 200,
  knowledgeUse: "snapshot",
  observedAt: 100,
};
const current = example(
  "昨日活动灰度比例为 30%，当前活动灰度比例为 20%。",
  window,
);
for (const now of [99, 100, 199, 200]) {
  c.now = now;
  assert.equal(take(current, ratio).can_cite, now >= 100 && now < 200);
}
c.now = 120;
expect(current, ratio, "inspect");
for (const status of [
  "已废弃",
  "已下线",
  "已回滚",
  "已撤回",
  "已停止",
  "已取消",
  "未开启",
  "未生效",
  "已关闭",
  "已停用",
  "已过期",
  "已失效",
]) {
  for (const body of [
    "当前活动灰度比例为 30% " + status + "。",
    "当前活动灰度比例为 30%，" + status + "。",
    "当前" + status + "活动，活动灰度比例为 30%。",
  ])
    expect(example(body, window), ratio, "gap");
}
const historyQuery = "昨日活动灰度比例是多少？";
for (const suffix of [
  "。昨日活动灰度比例待核。",
  "。昨天活动灰度比例尚未确认。",
  "。活动灰度比例待核。",
  "，仍待核。",
  "，已回滚。",
])
  expect(example("昨日活动灰度比例为 30%" + suffix), historyQuery, "gap");
for (const field of ["limits", "exceptions"])
  expect(
    example("昨日活动灰度比例为 30%。", {
      [field]: "昨日活动灰度比例待核。",
    }),
    historyQuery,
    "gap",
  );
expect(
  example("2026-12-05 活动灰度比例为 30%。2026年12月5日活动灰度比例待核。"),
  "2026-12-05 活动灰度比例是多少？",
  "gap",
);
expect(
  example("2026年12月5日活动灰度比例为 30%。2026/12/06 活动灰度比例待核。"),
  "2026-12-05 活动灰度比例是多少？",
  "inspect",
);
expect(
  example("昨日活动灰度比例为 30%。前天活动灰度比例待核。昨日活动登录率待核。"),
  historyQuery,
  "inspect",
);
expect(
  example("昨日活动灰度比例已下线，当前活动灰度比例为 30%。", window),
  ratio,
  "inspect",
);
expect(
  example("当前活动灰度状态已关闭。", window),
  "当前活动灰度状态如何？",
  "inspect",
);
expect(
  example("当前活动灰度比例为 30%。示例：当前活动灰度比例待核。", window),
  ratio,
  "inspect",
);
expect(
  example("当前活动灰度比例为 20%，当前活动灰度比例为 30%。", window),
  ratio,
  "gap",
);
expect(example("当前活动灰度比例请查平台，示例：20%。", window), ratio, "gap");
expect(example("昨日活动灰度比例为 20%，当前待核。", window), ratio, "gap");
expect(
  example("当前活动灰度比例为 20%。", { ...window, observedAt: 121 }),
  ratio,
  "gap",
);
for (const body of [
  "当前活动灰度比例待核，当前活动转化率是 30%。",
  "活动灰度比例 30%。当前活动灰度比例待核。",
  "当前活动灰度比例待核，当前活动登录率为 30%。",
  "当前活动灰度比例是 30%。当前活动灰度比例待核。",
  "活动灰度比例是 30%。",
  "当前活动灰度参与者的登录率是 30%。",
  "昨日活动灰度比例为 30%，当前登录率为 40%。",
  "当前活动灰度比例待核。上次活动灰度比例是 40%。",
  "本周活动灰度比例待核，切换到 R7 版本核实。",
  "当前活动灰度比例待核，核验步骤示例为 50%。",
])
  assert.equal(take(example(body, window), ratio).can_cite, false, body);
assert.equal(
  take(
    example("当前活动灰度比例待核，切换到 R7 版本核实。", window),
    "当前活动灰度情况如何？",
  ).can_cite,
  false,
);
assert.equal(
  take(example("订单退款比例为 30%。"), "当前订单退款比例是多少？").can_cite,
  false,
);
assert.equal(
  take(example("昨日订单退款数为 400，今日待核。"), undefined, {
    ...task,
    purpose: "当前值核对",
  }).can_cite,
  false,
);
assert.equal(
  take(example(zone + "按 order_id 去重，按 transaction_id 去重。"), both)
    .can_cite,
  false,
);
assert.equal(
  take(example(zone + "按 UTC-5 结算，按 order_id 去重。"), both).can_cite,
  false,
);
expect(
  example("当前活动灰度比例为 20%。当前活动转化率待核。", window),
  ratio,
  "inspect",
);
expect(example("当前登录率为 40%。", window), "当前登录率是多少？", "inspect");
const procedure = example("先核对分组再查询当前活动灰度比例。", {
  knowledgeUse: "method",
  verify: "比如 80% 时查看实时配置",
});
expect(procedure, ratio, "gap");
expect(procedure, "如何查询当前活动灰度比例？", "inspect");
const issued = take(current, ratio);
const old = s.issues[issued.issue_id!];
assert.ok(old.usage);
delete old.usage;
for (const op of ["cite", "bind_artifact"])
  assert.throws(() => recordUse(s, c, task, { id: old.id }, op), {
    code: "usage_required",
  });
assert.equal(old.cited, false);
assert.equal(take(valid).can_cite, true);
console.log(
  "XC-001–006: field roles, holdouts, windows, usage and legacy requests OK",
);
