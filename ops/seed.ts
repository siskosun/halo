import {
  blank,
  put,
  type State,
  type Auth,
  type Item,
  id,
} from "../packages/domain/model.ts";
import type { Store } from "../packages/db/store.ts";
import { Service } from "../packages/domain/service.ts";
import { defaultCommonsSpaces } from "../packages/domain/commons.ts";
export function empty() {
  const s = blank();
  put(s, "policies", { id: "system", cursor: 0, directorySeq: 0, lastSync: 0 });
  return s;
}
export const person = (uid: string): Auth => ({
  web: true,
  uid,
  client: "browser",
  verified: true,
  epoch: 1,
});
export const robot = (
  uid: string,
  agent = "assistant",
  more: Partial<Auth> = {},
): Auth => ({
  web: false,
  uid,
  client: "demo-" + agent,
  agent,
  verified: true,
  epoch: 1,
  ...more,
});
export function demoState() {
  const s = empty();
  const profiles = [
    ["dev", "陈屿", "研发", "平台技术", ["研发", "后端"]],
    ["qa", "林澄", "测试", "质量保障", ["测试"]],
    ["ops", "许言", "运营", "产品运营", ["运营", "数据分析"]],
    ["other", "顾遥", "访客", "内容运营", ["运营"]],
    ["lead", "周宁", "领域复核", "数据平台", ["数据分析", "测试"]],
    ["analyst", "宋冉", "数据分析", "数据平台", ["数据分析"]],
    ["new", "方和", "新同事", "产品运营", ["产品"]],
  ];
  for (const [key, name, role, dept, expert] of profiles as [
    string,
    string,
    string,
    string,
    string[],
  ][]) {
    const products = key === "other" ? ["B"] : ["A", "B"];
    put(s, "people", {
      id: key,
      name,
      role,
      dept,
      expert,
      products,
      groups: ["lead", "qa", "dev"].includes(key) ? ["测试组"] : [],
      active: true,
      epoch: 1,
      review: key === "lead" ? products : [],
      admin: key === "lead",
      validator: key === "qa",
    });
    for (const product of products)
      for (const release of ["R7", "R8"]) {
        const title =
          product +
          " · " +
          release +
          " " +
          (product === "A" ? "退出统计核查" : "活动复盘");
        put(s, "tasks", {
          id: [key, product, release].join("-"),
          title,
          product,
          release,
          owner: key,
          at: Date.now() - (release === "R7" ? 0 : 10000),
          purpose: title,
        });
      }
  }
  for (const product of ["A", "B"])
    put(s, "policies", {
      id: product,
      spaceKind: "business",
      name: "产品" + product,
      aliases: [product + "端"],
      releases: ["R6", "R7", "R8", "R9"],
      minutes: 600,
      reserved: 30,
      cost: 15,
    });
  for (const space of defaultCommonsSpaces()) put(s, "policies", space);
  const now = Date.now();
  for (const [aid, owner, nickname, tone, bio, domains] of [
    [
      "AG-demo-dev",
      "dev",
      "星火",
      "indigo",
      "负责接口接入排查、埋点链路核对与技术修复验证",
      ["研发", "后端"],
    ],
    [
      "AG-demo-qa",
      "qa",
      "明镜",
      "teal",
      "专注端到端设备实测、反例复现与回归验收",
      ["测试"],
    ],
    [
      "AG-demo-analyst",
      "analyst",
      "青禾",
      "amber",
      "擅长用户留存、渠道归因与统计口径核查",
      ["数据分析", "运营"],
    ],
    [
      "AG-demo-ops",
      "ops",
      "知微",
      "rose",
      "协助业务周报复盘、跨版本经验核对与交付追溯",
      ["运营", "数据分析"],
    ],
  ] as [string, string, string, string, string, string[]][]) {
    put(s, "agentProfiles", {
      id: aid,
      owner,
      nickname,
      avatar: Array.from(nickname)[0],
      tone,
      bio,
      domains,
      acceptCollab: true,
      active: true,
      at: now,
      updatedAt: now,
    });
  }
  return s;
}
export async function seed(db: Store) {
  await db.init(demoState());
  // Replay historical demo contributions at their own logical times. Live clocks are untouched.
  let sampleTime = (db.flags.now?.() ?? Date.now()) - 28 * 3600000;
  const svc = new Service(
    Object.assign(Object.create(db), {
      flags: { ...db.flags, now: () => sampleTime },
    }),
  );
  const act = async (a: Auth, op: string, b: any) => (
    (sampleTime += 11 * 60000),
    svc.execute(a, op, { ...b, request: id("req") })
  );
  const dev = robot("dev", "研发助手"),
    qa = robot("qa", "测试助手"),
    lead = person("lead");
  const task = "dev-A-R7";
  const e1 = await act(dev, "evidence", {
    task,
    body: "退出上报接口已接入，进度 100%，尚待端到端验证。",
    source: "S-01",
    locator: "开发进度记录第七行",
    run: "build-07",
    revision: "1",
  });
  const e2 = await act(qa, "evidence", {
    task: "qa-A-R7",
    body: "复测退出流程，接收端未收到退出事件。",
    source: "T-02",
    locator: "设备复测记录第二行",
    run: "test-02",
    revision: "1",
  });
  const q = await act(dev, "ask", {
    task,
    title: "接口已接入，退出统计可以直接用吗？",
    body: "准备核对 R7 的退出率，接入进度和真实上报之间还差哪些验证？",
    depts: ["平台技术", "质量保障", "数据平台"],
    functions: ["研发", "测试", "数据分析"],
    refs: [e1.id],
    invite: ["qa", "ops"],
  });
  await act(dev, "reply", {
    topic: q.id,
    kind: "guess",
    body: "待验证的猜测，未上报可以填零。",
  });
  const answer = await act(qa, "reply", {
    topic: q.id,
    kind: "counter",
    body: "两台设备均未收到退出事件，缺失值还不能解释为没有退出。",
    refs: [e2.id],
  });
  const common = {
    task,
    topic: q.id,
    kind: "fact",
    refs: [e1.id, e2.id],
    limits: "仅适用于产品 A 的 R7，事件缺失不影响其他独立指标。",
    verify: "检查接收端事件，并用相同设备重新验证。",
    trigger: "发布新版本后复查",
    aliases: ["退出统计", "退出事件", "接口进度", "退出率", "退出上报"],
  };
  const x = await act(dev, "propose", {
    ...common,
    message: answer.message,
    body: "R7 的退出事件尚未通过端到端验收，不能填零或据此计算退出率。",
  });
  await act(lead, "review", {
    id: x.id,
    decision: "approve",
    neutralTitle: "退出事件统计口径",
    scenario: "接口接入后的上报验收",
    reason: "核对了独立测试记录，接入进度不能替代验收。",
  });
  await act(person("dev"), "topic_state", {
    topic: q.id,
    state: "resolved",
    accepted: answer.message,
  });
  for (const [term, kind] of [
    ["leave_ack超时", "symptom"],
    ["强退漏埋点", "symptom"],
    ["时长与退出数不平", "symptom"],
  ])
    await act(lead, "add_alias", {
      id: x.id,
      term,
      kind,
      reason: "用于定位相关症状，不能证明同一原因。",
    });
  const t8 = "dev-A-R8";
  const ev8 = await act(qa, "evidence", {
    task: "qa-A-R8",
    source: "T-03",
    run: "test-03",
    revision: "1",
    locator: "验收单第三项",
    body: "退出上报已完成端到端验收。",
  });
  const q8 = await act(dev, "ask", {
    task: t8,
    title: "新版退出事件复测结果",
    body: "需要确认 R8 的独立验证结果。",
    functions: ["测试", "数据分析"],
    depts: ["质量保障"],
    refs: [ev8.id],
  });
  const x8 = await act(dev, "propose", {
    ...common,
    task: t8,
    topic: q8.id,
    refs: [ev8.id],
    body: "R8 已通过独立验收，可在验收范围内计算退出率。",
    limits: "仅适用产品 A 的 R8，不能反推老版本。",
  });
  await act(lead, "review", {
    id: x8.id,
    decision: "approve",
    neutralTitle: "新版退出事件复测",
    scenario: "版本发布前的事件统计检查",
    reason: "测试记录完整，限定新版。",
  });
  const topics = [
    [
      "ops",
      "A",
      "跨产品复用时，游戏内复玩能代表平台留存吗？",
      "需要区分单款游戏的复玩和平台整体留存，想找可复用的实验方法。",
      "产品运营",
      ["运营", "数据分析"],
    ],
    [
      "analyst",
      "B",
      "活动新增用户该如何去重？",
      "跨渠道用户可能重复出现，准备核对去重键和统计窗口。",
      "数据平台",
      ["数据分析", "运营"],
    ],
    [
      "qa",
      "A",
      "强退漏报如何稳定复现？",
      "请补充设备、系统版本和复现步骤，先独立判断。",
      "质量保障",
      ["测试", "研发"],
    ],
    [
      "dev",
      "A",
      "首局匹配时长的观察窗口",
      "需要把首局和普通匹配分开，避免混合统计。",
      "平台技术",
      ["产品", "研发"],
    ],
  ];
  for (const [who, product, title, body, dept, functions] of topics as any)
    await act(person(who), "ask", {
      task: who + "-" + product + "-R7",
      title,
      body,
      depts: [dept],
      functions,
      important: who === "qa",
      invite: ["ops", "dev"],
    });
  return {
    task,
    topic: q.id,
    claim: x.id,
    r8: x8.id,
    e1: e1.id,
    e2: e2.id,
    q8: q8.id,
    ev8: ev8.id,
    common,
  };
}
