import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";
import { cluster, port } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { application } from "../apps/server/http.ts";
import { roomBridge } from "../apps/worker/room-bridge.ts";
import type { RoomOptions } from "../packages/adapters/room-feishu.ts";
import { hash } from "../packages/domain/model.ts";
import { defaultTopicId } from "../packages/db/room-topics.ts";
import { reportsEnabled } from "../packages/db/room-report.ts";
import {
  parseReportSwitch,
  reportSwitchPrompts,
  type ReportSwitchParse,
  type ReportSwitchRequest,
} from "../packages/domain/room-intent.ts";
import { classifyReportInstruction } from "../packages/domain/room-report.ts";
import {
  reportSwitchNoticeFor,
  reportSwitchNotices,
  reportSwitchRequestId,
} from "../packages/db/room-report-switch.ts";
import {
  renderReportText,
  reportPhaseLabel,
  reportPhases,
  reportTerminalBases,
} from "../packages/db/room-report-outbox.ts";
import {
  deliveryStatusLabels,
  deliveryStatusOf,
  publicPhaseLabel,
  reportAudienceLabels,
  reportDeliveryGuidance,
  reportEmptyText,
  reportModeLabels,
  reportResultNotices,
  reportSwitchAct,
  reportSwitchHint,
  reportSwitchShortcuts,
  reportTriggerLabels,
  reportUncertainNote,
} from "../apps/web/RoomReportPanel.tsx";

// C04 (#162)：汇报自然语言切换（飞书群 + 网页面板）与网页只读公开快照。
// A 离线纯函数（parseReportSwitch、决策路由、文案与状态映射）；
// B 隔离 PostgreSQL + 真实 HTTP 服务端的两条只读路由与权限/白名单/只读快照；
// C 真实 feishu 适配器（假 WS/假 API）+ BridgeQueue.consume + worker 的群内切换；
// D 真实浏览器（playwright-core）1440/375 走查与截图。
// 全部为虚构 uid、文本与数据；不连接真实飞书、真实租户或真实设备。

const distIndex = fileURLToPath(new URL("../dist/index.html", import.meta.url));
if (!existsSync(distIndex))
  throw new Error(
    "Web bundle missing: run `npm run build` before room-report-ui",
  );
process.env.WB_SHARE_MODE ??= "strict";

type Headers = Record<string, string>;

const envKeys = [
  "WB_ROOM_ENABLED",
  "WB_ROOM_COLLAB_V1",
  "WB_ROOM_AGENTS_V2",
] as const;
const savedEnv = Object.fromEntries(
  envKeys.map((key) => [key, process.env[key]]),
) as Record<(typeof envKeys)[number], string | undefined>;
function restoreEnv() {
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

// ========== A. 离线纯函数 ==========
{
  const ins = (text: string) => ({
    type: "report" as const,
    action: "instruction" as const,
    text,
  });
  const upd = (
    mode: "final" | "milestone",
    trigger: "on_result" | "on_milestone",
  ) => ({
    type: "report" as const,
    action: "update" as const,
    mode,
    trigger,
  });
  const req = (
    request: ReportSwitchRequest,
    normalized: string,
  ): ReportSwitchParse => ({ kind: "request", request, normalized });
  const missing = (utterance: string): ReportSwitchParse => ({
    kind: "missing",
    items: ["ambiguous_switch"],
    utterance,
  });
  const stopOf = (normalized: string): ReportSwitchParse =>
    req({ type: "report", action: "stop" }, normalized);
  const none: ReportSwitchParse = { kind: "none" };

  // 正例：四个示例句 + 「请/麻烦」前缀 + 尾标点 + 各固定说法。
  const positives: [string, ReportSwitchParse][] = [
    ["先给我看", req(ins("先给我看"), "先给我看")],
    ["请先给我看！", req(ins("先给我看"), "先给我看")],
    ["麻烦先给我看", req(ins("先给我看"), "先给我看")],
    ["先给我看。", req(ins("先给我看"), "先给我看")],
    ["先给我确认", req(ins("先给我确认"), "先给我确认")],
    ["发群前先让我审核", req(ins("发群前先让我审核"), "发群前先让我审核")],
    ["发群前先审", req(ins("发群前先审"), "发群前先审")],
    [
      "替换为：结果先给我确认，群里先不发",
      req(
        ins("替换为：结果先给我确认，群里先不发"),
        "替换为：结果先给我确认，群里先不发",
      ),
    ],
    ["先不要自动发了", req(ins("先不要自动发了"), "先不要自动发了")],
    ["先别发了", stopOf("先别发了")],
    ["先别发了，继续做", stopOf("先别发了，继续做")],
    ["停止汇报", stopOf("停止汇报")],
    ["请先别发了", stopOf("先别发了")],
    ["不用发了", stopOf("不用发了")],
    ["做完只发结果", req(upd("final", "on_result"), "做完只发结果")],
    ["只发最后结果", req(upd("final", "on_result"), "只发最后结果")],
    ["只发结果", req(upd("final", "on_result"), "只发结果")],
    ["麻烦你做完只发结果。", req(upd("final", "on_result"), "做完只发结果")],
    ["今天同步进度", req(upd("milestone", "on_milestone"), "今天同步进度")],
    ["同步进度", req(upd("milestone", "on_milestone"), "同步进度")],
    ["可以直接发群", req(ins("可以直接发群"), "可以直接发群")],
    [
      "可以直接发到群里吧",
      req(ins("可以直接发到群里吧"), "可以直接发到群里吧"),
    ],
    ["不用审核直接发", req(ins("不用审核直接发"), "不用审核直接发")],
    ["自动发到群", req(ins("自动发到群"), "自动发到群")],
    ["允许发群", req(ins("允许发群"), "允许发群")],
  ];
  for (const [text, expected] of positives) {
    assert.deepEqual(
      parseReportSwitch({ text, source: "web_member" }),
      expected,
      "网页正例: " + text,
    );
    assert.deepEqual(
      parseReportSwitch({ text, source: "member_mention" }),
      expected,
      "飞书正例: " + text,
    );
  }
  // 歧义句：只回缺项，绝不产出请求、绝不猜测、绝不冻结。
  for (const text of [
    "群里先不发",
    "先别发到群",
    "发到群里时大家看一下",
    "把结果发到群里",
    "先不发群",
    "汇报先停一下",
    "帮我停掉汇报",
  ]) {
    const parsed = parseReportSwitch({ text, source: "web_member" });
    assert.deepEqual(parsed, missing(text), "歧义句只回缺项: " + text);
    assert.equal(
      classifyReportInstruction(text, "control").kind,
      "ambiguous",
      "歧义句与 C01 一致: " + text,
    );
  }
  // 反例：普通聊天、致谢、倒装、旧命令、材料/引用、疑问、空串均为 none。
  for (const text of [
    "今天进度不错",
    "谢谢先给我看",
    "给我先看",
    "暂停",
    "结束",
    "补充 内容",
    "替换 内容",
    "",
    "   ",
    "材料：这是材料",
    "先给我看\n材料：x",
    "引用：先给我看",
    "原文：先给我看",
    "先给我看？",
    "先给我看 ```code```",
    "大家好，今天的进度不错",
  ]) {
    assert.deepEqual(
      parseReportSwitch({ text, source: "web_member" }),
      none,
      "反例: " + JSON.stringify(text),
    );
    assert.deepEqual(
      parseReportSwitch({ text, source: "member_mention" }),
      none,
      "飞书反例: " + JSON.stringify(text),
    );
  }
  // 超长：沿用 800 码点上限，只回 text_too_long 缺项。
  const tooLong = "先给我看".repeat(300);
  const longParsed = parseReportSwitch({ text: tooLong, source: "web_member" });
  assert.deepEqual(longParsed, {
    kind: "missing",
    items: ["text_too_long"],
    utterance: tooLong,
  });
  assert.equal(
    reportSwitchPrompts.text_too_long,
    "内容过长，请精简到一句话内再说一次。",
  );
  assert.equal(
    reportSwitchPrompts.ambiguous_switch,
    "请说清楚要切换成哪一种：先给我看 / 做完只发结果 / 今天同步进度 / 先别发了，继续做。",
  );
  // 非法输入不抛错、不改输入、同输入同输出。
  const frozen = Object.freeze({
    text: "  先给我看！ ",
    source: "web_member" as const,
  });
  const first = parseReportSwitch(frozen);
  const second = parseReportSwitch(frozen);
  assert.deepEqual(first, second);
  assert.deepEqual(frozen, { text: "  先给我看！ ", source: "web_member" });
  assert.deepEqual(first, req(ins("先给我看"), "先给我看"));
  for (const bad of [
    { text: "先给我看", source: "other" },
    { text: 7, source: "web_member" },
    null,
    undefined,
  ])
    assert.deepEqual(
      parseReportSwitch(bad as never),
      none,
      "非法输入: " + JSON.stringify(bad),
    );

  // 语序/说法变化矩阵：只允许收紧、missing 或 none；update 只来自 C04 两类
  // 整句模板；任何 instruction 都由 C01 自己的分类驱动（扩大只能是 C01 的
  // widen → confirm_required 待确认方案，不能绕过 C01）。
  const tightening = new Set([
    "widen",
    "negate",
    "require_review",
    "replace_require_review",
  ]);
  for (const text of [
    "给我先看",
    "先确认发群前",
    "先看给我",
    "请 先给我看",
    "先给我看吧",
    "先给我看 然后发群",
    "先审核再发",
    "先审再发",
    "发群前给我确认",
    "给我确认一下",
    "不要直接发群",
    "不要自动发群",
    "别发到群里",
    "先不发群",
    "发到群里时大家看一下",
    "把结果发到群里",
    "先别发了继续做",
    "今天同步进度吧",
    "今天给我同步进度",
    "发我结果",
    "汇报先停一下",
    "暂停汇报",
    "帮我停掉汇报",
  ]) {
    const parsed = parseReportSwitch({ text, source: "web_member" });
    assert.deepEqual(
      parsed,
      parseReportSwitch({ text, source: "member_mention" }),
      "两来源一致: " + text,
    );
    if (parsed.kind !== "request") continue;
    if (parsed.request.action === "update")
      assert.fail("语序变化不得产出 update 扩宽目标: " + text);
    if (parsed.request.action === "stop") continue;
    const kind = classifyReportInstruction(parsed.request.text, "control").kind;
    assert(
      tightening.has(kind),
      "instruction 必须由 C01 分类驱动(" + kind + "): " + text,
    );
    if (kind === "widen")
      assert.equal(
        classifyReportInstruction(parsed.normalized, "control").kind,
        "widen",
        "widen 只来自 C01 原文: " + text,
      );
  }
  // 与 C01 单一事实源一致：widen/negate/require_review/replace_require_review
  // 句子由解析器原样转发为 instruction。
  for (const [text, expectedKind] of [
    ["可以先不要自动发了", "negate"],
    ["可以直接发群", "widen"],
    ["不用审核直接发", "widen"],
    ["自动发到群", "widen"],
    ["允许发群", "widen"],
    ["先给我看", "require_review"],
    ["替换为：结果先给我确认，群里先不发", "replace_require_review"],
  ] as [string, string][]) {
    const direct = classifyReportInstruction(text, "control");
    assert.equal(direct.kind, expectedKind, "C01 结论: " + text);
    const parsed = parseReportSwitch({ text, source: "web_member" });
    assert.equal(parsed.kind, "request", "应转发给 C01: " + text);
    assert.equal(
      parsed.kind === "request" ? parsed.request.action : "",
      "instruction",
    );
    assert.equal(
      classifyReportInstruction(
        (parsed as { request: { text: string } }).request.text,
        "control",
      ).kind,
      expectedKind,
      "转发后 C01 结论一致: " + text,
    );
  }
  // 解析器永不产出 confirm（群内/网页文本都不能直接确认扩大）。
  for (const [text] of positives) {
    const parsed = parseReportSwitch({ text, source: "member_mention" });
    assert.notEqual(
      parsed.kind === "request"
        ? (parsed.request as { action: string }).action
        : "",
      "confirm",
    );
  }

  // 固定回执：前缀、无输入回显、结果码映射与 requestId 派生的幂等形状。
  for (const [key, text] of Object.entries(reportSwitchNotices)) {
    assert(text.startsWith("【星环】"), "回执须带【星环】前缀: " + key);
    assert(text.length <= 80, "回执须短且固定: " + key);
  }
  assert.equal(
    reportSwitchNotices.stopped,
    "【星环】已按你的指令暂停自动汇报；工作继续，原进度与已公开内容保留。",
  );
  assert.equal(
    reportSwitchNotices.review_required,
    "【星环】已按你的指令收紧为：自动外发前先由本人审核。",
  );
  assert.equal(
    reportSwitchNotices.replace_review,
    "【星环】已按你的指令收紧为：先由本人审核，且不自动发到群。",
  );
  assert(reportSwitchNotices.confirm_required.includes("需要你本人核对确认"));
  assert(reportSwitchNotices.no_report.includes("没有你本人的汇报约定"));
  assert(reportSwitchNotices.ambiguous_report.includes("多条汇报约定"));
  assert.equal(reportSwitchNoticeFor("stopped"), reportSwitchNotices.stopped);
  assert.equal(
    reportSwitchNoticeFor("review_required"),
    reportSwitchNotices.review_required,
  );
  assert.equal(
    reportSwitchNoticeFor("replace_review"),
    reportSwitchNotices.replace_review,
  );
  assert.equal(
    reportSwitchNoticeFor("confirm_required"),
    reportSwitchNotices.confirm_required,
  );
  assert.equal(
    reportSwitchNoticeFor("no_report"),
    reportSwitchNotices.no_report,
  );
  assert.equal(
    reportSwitchNoticeFor("ambiguous_report"),
    reportSwitchNotices.ambiguous_report,
  );
  assert.equal(reportSwitchNoticeFor("ok"), reportSwitchNotices.ok);
  for (const code of [
    "missing",
    "denied",
    "stale_revision",
    "expired",
    "frozen",
    "conflict",
    "invalid",
    "unexpected",
  ])
    assert.equal(
      reportSwitchNoticeFor(code),
      reportSwitchNotices.denied,
      "未明确接受的结果统一按未变更提示: " + code,
    );
  const rid = reportSwitchRequestId("om_fixture_1");
  assert.equal(rid, "fs_" + hash("om_fixture_1"));
  assert.match(rid, /^[A-Za-z0-9_-]{1,128}$/);
  assert.equal(reportSwitchRequestId("om_fixture_1"), rid);
  assert.notEqual(reportSwitchRequestId("om_fixture_2"), rid);
  // 回执永不回显输入原文。
  for (const sample of [
    "先给我看",
    "做完只发结果",
    "今天同步进度",
    "群里先不发",
  ])
    assert(!JSON.stringify(reportSwitchNotices).includes(sample));

  // 面板纯函数：模式/受众/触发文案、五态映射与动作载荷。
  assert.deepEqual(reportModeLabels, {
    off: "已停发",
    review: "先给我看",
    final: "只发结果",
    milestone: "同步进度",
    live: "实时进度",
  });
  assert.deepEqual(reportAudienceLabels, {
    self: "仅本人",
    room: "房间",
    group: "飞书群",
  });
  assert.deepEqual(deliveryStatusLabels, {
    review: "待审",
    submitted: "已提交",
    uncertain: "回执不明",
    delivered: "已送达",
    stopped: "停止",
    idle: "尚未投递",
  });
  const allowed = { effectiveAudience: "group", outbound: "allowed" };
  const review = { effectiveAudience: "group", outbound: "review" };
  const stoppedPub = { effectiveAudience: "group", outbound: "stopped" };
  assert.equal(
    deliveryStatusOf({ mode: "review", publication: review, deliveries: [] }),
    "review",
  );
  assert.equal(
    deliveryStatusOf({
      mode: "live",
      publication: allowed,
      deliveries: [{ state: "pending", needsCheck: false }],
    }),
    "submitted",
  );
  assert.equal(
    deliveryStatusOf({
      mode: "live",
      publication: allowed,
      deliveries: [
        { state: "delivered", needsCheck: false },
        { state: "uncertain", needsCheck: true },
      ],
    }),
    "uncertain",
    "回执不明优先展示",
  );
  assert.equal(
    deliveryStatusOf({
      mode: "live",
      publication: allowed,
      deliveries: [{ state: "delivered", needsCheck: false }],
    }),
    "delivered",
  );
  assert.equal(
    deliveryStatusOf({
      mode: "live",
      publication: stoppedPub,
      deliveries: [{ state: "delivered", needsCheck: false }],
    }),
    "stopped",
  );
  assert.equal(
    deliveryStatusOf({
      mode: "off",
      publication: stoppedPub,
      deliveries: [],
    }),
    "stopped",
  );
  assert.equal(
    deliveryStatusOf({ mode: "live", publication: allowed, deliveries: [] }),
    "idle",
  );
  assert.deepEqual(reportSwitchAct({ type: "report", action: "stop" }, 4), {
    action: "stop",
  });
  assert.deepEqual(
    reportSwitchAct(
      { type: "report", action: "update", mode: "final", trigger: "on_result" },
      4,
    ),
    {
      action: "update",
      expectedVersion: 4,
      mode: "final",
      trigger: "on_result",
    },
  );
  assert.deepEqual(
    reportSwitchAct(
      {
        type: "report",
        action: "update",
        mode: "milestone",
        trigger: "on_milestone",
      },
      4,
    ),
    {
      action: "update",
      expectedVersion: 4,
      mode: "milestone",
      trigger: "on_milestone",
    },
  );
  assert.deepEqual(
    reportSwitchAct(
      { type: "report", action: "instruction", text: "先给我看" },
      4,
    ),
    { action: "instruction", expectedVersion: 4, text: "先给我看" },
  );
  assert.deepEqual(
    [...reportSwitchShortcuts],
    ["先给我看", "做完只发结果", "今天同步进度", "先别发了，继续做"],
  );
  assert(reportEmptyText.includes("请先选择本人的工作"));
  assert(reportDeliveryGuidance.includes("回到绑定电脑"));
  assert(reportUncertainNote.includes("不会自动重发"));
  assert(reportSwitchHint.includes("先给我看"));
  for (const code of [
    "ok",
    "stopped",
    "review_required",
    "replace_review",
    "confirm_required",
    "confirmed",
    "withdrawn",
    "stale_revision",
    "denied",
    "conflict",
  ])
    assert(
      typeof reportResultNotices[code] === "string" &&
        reportResultNotices[code].length > 0,
      code,
    );
  // 公开快照阶段中文与服务端 reportPhaseLabel 同源同字。
  for (const phase of reportPhases)
    for (const basis of [undefined, null, ...reportTerminalBases])
      assert.equal(
        publicPhaseLabel(phase, basis),
        reportPhaseLabel(phase, basis),
        "阶段文案一致: " + phase + "/" + String(basis),
      );

  // 文档小节存在且提到两条只读路由与截图。
  const reportDoc = readFileSync("docs/room-reports.md", "utf8");
  const webDoc = readFileSync("docs/room-web.md", "utf8");
  const feishuDoc = readFileSync("docs/room-feishu.md", "utf8");
  assert(reportDoc.includes("## 自然语言切换与网页只读视图（C04 #162）"));
  assert(reportDoc.includes("/reports/public"));
  assert(reportDoc.includes("/delivery"));
  assert(reportDoc.includes("parseReportSwitch"));
  assert(reportDoc.includes("confirm_required"));
  assert(webDoc.includes("## 汇报面板与公开快照（C04 #162）"));
  assert(webDoc.includes("/rooms/:id/reports/public"));
  assert(webDoc.includes("rooms-report-1440.png"));
  assert(feishuDoc.includes("## 群内自然语言切换汇报（C04 #162）"));
  assert(feishuDoc.includes("applyReportSwitchTx"));
  assert(feishuDoc.includes("【星环】"));

  // 开关交集：reportsEnabled 不新增环境变量。
  assert.equal(
    reportsEnabled({ WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "true" }),
    true,
  );
  for (const off of [
    {},
    { WB_ROOM_ENABLED: "true" },
    { WB_ROOM_COLLAB_V1: "true" },
    {
      WB_ROOM_COLLAB_V1: "true",
      WB_ROOM_ENABLED: "true",
      WB_ROOM_AGENTS_V2: "false",
    },
  ] as Record<string, string | undefined>[])
    assert.equal(reportsEnabled(off), false, JSON.stringify(off));

  // 迁移清单：本单无新增迁移，store.ts 清单与 migrations 目录双向一致。
  const migrationFiles = readdirSync("migrations")
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const storeSource = readFileSync("packages/db/store.ts", "utf8");
  const start = storeSource.indexOf("for (const file of [");
  const block = storeSource.slice(start, storeSource.indexOf("])", start));
  const listed = [...block.matchAll(/"([^"]+\.sql)"/g)]
    .map((match) => match[1])
    .sort();
  assert.deepEqual(listed, migrationFiles, "store.ts 迁移清单与目录一致");
  assert(
    listed.includes("room_reports.sql") &&
      listed.includes("room_report_delivery.sql") &&
      !listed.some((file) => /report_ui|report_switch/.test(file)),
    "复用既有 5+2 张 room_report* 表，无新增迁移",
  );
  console.log("A 离线纯函数、文案映射、文档与迁移清单通过");
}

// ========== 隔离 PostgreSQL 集群与真实服务端 ==========
const tenant = "fixture";
const tenantKey = "sample";
const pg = await cluster("test-report-ui-" + randomUUID());
let app: Awaited<ReturnType<typeof application>> | undefined;
let browser: Browser | undefined;
let keepFresh: NodeJS.Timeout | undefined;
const db = new Store(await pg.database("wb_report_ui"), tenant);
try {
  await db.migrate();
  await db.migrate();
  const state = demoState();
  state.policies.system.lastSync = Date.now();
  await db.init(state);
  process.env.WB_ROOM_ENABLED = "true";
  process.env.WB_ROOM_COLLAB_V1 = "true";
  delete process.env.WB_ROOM_AGENTS_V2;

  const queue = new RoomQueue(db, tenantKey);
  const bridgeQueue = new BridgeQueue(db, tenantKey);
  const sql = async (q: string, ...args: unknown[]) =>
    (await db.pool.query(q, args)).rows as Record<string, any>[];
  const one = async (q: string, ...args: unknown[]) =>
    (await sql(q, ...args))[0];
  const touchDirectory = () =>
    sql(
      "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($1::bigint)) WHERE tenant=$2 AND kind='policies' AND id='system'",
      Date.now(),
      tenant,
    );

  // 聊天与名单：oc_inv 额外含 other（用于未接受邀请），其余默认 dev/qa/ops。
  const CHAT_B = "oc_b1";
  const CHAT_OBS = "oc_obs";
  const CHAT_INV = "oc_inv";
  const CHAT_C1 = "oc_c1";
  const CHAT_C2 = "oc_c2";
  const CHAT_C3 = "oc_c3";
  const CHAT_C4 = "oc_c4";
  const CHAT_C5 = "oc_c5";
  const CHAT_C6 = "oc_c6";
  const CHAT_C7 = "oc_c7";
  const CHAT_LEG = "oc_leg";
  const CHAT_UI = "oc_ui";
  const CHATS = [
    CHAT_B,
    CHAT_OBS,
    CHAT_INV,
    CHAT_C1,
    CHAT_C2,
    CHAT_C3,
    CHAT_C4,
    CHAT_C5,
    CHAT_C6,
    CHAT_C7,
    CHAT_LEG,
    CHAT_UI,
  ];
  const rosterDefault = ["dev", "qa", "ops"];
  // 浏览器段撤权用：按聊天临时覆盖成员目录（其余时候与默认名单一致）。
  const rosters: Record<string, string[]> = {};
  const rosterFor = (chat: string) =>
    rosters[chat] ??
    (chat === CHAT_INV ? ["dev", "qa", "ops", "other"] : rosterDefault);

  // 传统群入口（开房/加入）用于搭建房间：与既有测试同一路径。
  async function send(text: string, senderId = "dev", chat = CHAT_B) {
    const input = {
      tenantKey,
      chatId: chat,
      text,
      senderId,
      messageId: randomUUID(),
      eventId: randomUUID(),
      createdAtMs: Date.now(),
    };
    await queue.enqueue(input);
    return queue.transaction((tx) =>
      queue.apply(
        tx,
        input,
        { tenant, uid: senderId, epoch: 1 },
        { tenantKey, chatId: chat, uids: [...rosterFor(chat)] },
      ),
    );
  }
  async function newRoom(chat: string, joiners: string[] = ["qa"]) {
    await touchDirectory();
    const opened = await send("开房", "dev", chat);
    const roomId = opened.roomId as string;
    assert(roomId, "开房应返回房间: " + JSON.stringify(opened));
    for (const uid of joiners) {
      const joined = await send("加入", uid, chat);
      assert.equal(
        joined.code,
        "joined",
        "加入 " + uid + ": " + JSON.stringify(joined),
      );
    }
    // 排空建房产生的 legacy 群回执，后续 tick 只处理汇报相关队列。
    for (let round = 0; round < 4; round++) await tick();
    return roomId;
  }

  // 真实 HTTP 服务（inject 与浏览器共用同一监听端口）。
  const originUrl = new URL("http://127.0.0.1:" + (await port()));
  const origin = originUrl.origin;
  const hostHeader = originUrl.host;
  app = await application({
    db,
    origin,
    demo: true,
    roomSource: { tenantKey, listMembers: async (chat) => rosterFor(chat) },
  });
  await app.listen({ host: "127.0.0.1", port: Number(originUrl.port) });
  const server = app;

  async function raw(
    method: "GET" | "POST",
    url: string,
    headers?: Headers,
    payload?: unknown,
  ) {
    const res = await server.inject({
      method,
      url,
      headers: headers ?? { host: hostHeader },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    let body: any = res.body;
    try {
      body = res.body ? JSON.parse(res.body) : "";
    } catch {}
    return { status: res.statusCode, body, raw: res.body };
  }
  async function login(uid: string): Promise<Headers> {
    const res = await server.inject({
      method: "POST",
      url: "/auth/demo",
      headers: { host: hostHeader, origin },
      payload: { uid },
    });
    assert.equal(res.statusCode, 200, res.body);
    return {
      host: hostHeader,
      origin,
      cookie: res.cookies.map((c) => c.name + "=" + c.value).join("; "),
      "x-wb-csrf": (res.json() as { csrf: string }).csrf,
    };
  }
  const devHeaders = await login("dev");
  const qaHeaders = await login("qa");
  const opsHeaders = await login("ops");
  const otherHeaders = await login("other");

  async function withEnv(
    overrides: Record<string, string | undefined>,
    fn: () => Promise<void>,
  ) {
    const saved: Record<string, string | undefined> = {};
    for (const key of Object.keys(overrides)) {
      saved[key] = process.env[key];
      if (overrides[key] === undefined) delete process.env[key];
      else process.env[key] = overrides[key];
    }
    try {
      await fn();
    } finally {
      for (const key of Object.keys(overrides)) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  }

  // 假飞书：适配器只收到 fake call，发送记录进 messages（群/私聊都可区分）。
  const env = {
    FEISHU_APP_ID: "cli_1111111111111111",
    FEISHU_APP_SECRET: "fake",
    FEISHU_ID_FIELD: "user_id",
    WB_ROOM_TENANT_KEY: tenantKey,
    WB_ROOM_CHAT_IDS: CHATS.join(","),
    WB_ROOM_BOT_OPEN_ID: "ou_bot",
    WB_ROOM_ENABLED: "true",
    WB_ROOM_EXCLUSIVE: "true",
    WB_ROOM_COLLAB_V1: "true",
    WB_ROOM_AGENTS_V2: "true",
  };
  let failure = "";
  const messages: { uuid: string; chat: string; text: string }[] = [];
  let adapterCalls = 0;
  let dispatcher:
    { invoke: (data: object, options: object) => Promise<unknown> } | undefined;
  const options: RoomOptions = {
    env,
    makeWS(params) {
      return {
        async start({ eventDispatcher }) {
          dispatcher = eventDispatcher as unknown as typeof dispatcher;
          params.onReady?.();
        },
        close() {},
      };
    },
    async call(path, body) {
      adapterCalls++;
      const ok = (data: object) => Response.json({ code: 0, data });
      if (path.includes("is_in_chat")) return ok({ is_in_chat: true });
      if (!body) {
        const chat = /\/chats\/([^/]+)\/members/.exec(path)?.[1] ?? "";
        return ok({
          items: rosterFor(chat).map((member_id) => ({
            member_id,
            member_id_type: "user_id",
          })),
          has_more: false,
        });
      }
      const { uuid, receive_id, content } = body as Record<string, string>;
      if (failure === "denied") return Response.json({ code: 230002 });
      if (failure === "429")
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "12" },
        });
      messages.push({
        uuid,
        chat: receive_id,
        text: (JSON.parse(content) as { text: string }).text,
      });
      return ok({ message_id: "om_" + uuid.slice(0, 8) });
    },
  };
  const bridge = roomBridge(db, "https://example.test", "feishu", {
    ...options,
    env,
  })!;
  assert(bridge, "feishu 假适配器桥接应可创建");
  const tick = async () => {
    await touchDirectory();
    await bridge.tick();
  };
  const revisionOf = async (id: string) =>
    (
      await one(
        "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        id,
      )
    ).revision as number;
  const postWeb = (url: string, payload: object, h: Headers) =>
    raw("POST", url, h, payload);

  let reqSeq = 0;
  async function createReport(
    roomId: string,
    opts: {
      mode: string;
      trigger?: string;
      audience?: "room" | "group" | "self";
      authors?: string[];
      expiresAtMs?: number;
      by?: Headers;
    },
  ) {
    await touchDirectory();
    const rv = await revisionOf(roomId);
    const res = await postWeb(
      "/rooms/" + roomId + "/reports",
      {
        requestId: "cr-" + ++reqSeq,
        expectedVersion: rv,
        topicId: defaultTopicId(tenant, roomId),
        audience: opts.audience ?? "group",
        mode: opts.mode,
        ...(opts.trigger ? { trigger: opts.trigger } : {}),
        ...(opts.authors ? { authors: opts.authors } : {}),
        expiresAtMs: opts.expiresAtMs ?? Date.now() + 3600000,
        consent: true,
      },
      opts.by ?? devHeaders,
    );
    assert.equal(res.status, 200, "创建约定失败: " + res.raw);
    assert.equal(res.body.code, "ok", res.raw);
    return res.body.reportId as string;
  }
  let actSeq = 0;
  async function actReport(
    roomId: string,
    reportId: string,
    action: string,
    extra: object = {},
    h = devHeaders,
  ) {
    await touchDirectory();
    const row = await one(
      "SELECT policy_version FROM room_report WHERE tenant=$1 AND id=$2",
      tenant,
      reportId,
    );
    return postWeb(
      "/rooms/" + roomId + "/reports/" + reportId,
      {
        requestId: "act-" + ++actSeq,
        action,
        expectedVersion: row.policy_version,
        ...extra,
      },
      h,
    );
  }
  async function manage(
    roomId: string,
    payload: object,
    h: Headers,
    status = 200,
  ) {
    const res = await raw("POST", "/rooms/" + roomId + "/members", h, payload);
    assert.equal(res.status, status, res.raw);
    return res;
  }
  async function device(
    uid: string,
    token = "xd_" + randomBytes(32).toString("base64url"),
    id = randomBytes(16).toString("hex"),
  ) {
    await sql(
      "INSERT INTO duet_device(tenant,id,token_hash,pub,uid,epoch,expires) VALUES($1,$2,$3,'fake',$4,1,now()+interval '1 hour')",
      tenant,
      id,
      hash(token),
      uid,
    );
    return { id, token };
  }
  type Device = Awaited<ReturnType<typeof device>>;
  async function rpc(d: Device, payload: object, status = 200): Promise<any> {
    await touchDirectory();
    const res = await server.inject({
      method: "POST",
      url: "/duet/rpc",
      headers: { host: hostHeader, authorization: "Bearer " + d.token },
      payload,
    });
    assert.equal(
      res.statusCode,
      status,
      JSON.stringify(payload).slice(0, 140) +
        " => " +
        res.statusCode +
        " " +
        res.body,
    );
    return res.json();
  }
  const devDevice = await device("dev");
  const qaDevice = await device("qa");
  const t0 = Date.now();
  let evSeq = 0;
  const submitReport = async (
    d: Device,
    roomId: string,
    reportId: string,
    extra: Record<string, unknown> = {},
    status = 200,
  ) => {
    const pv = (
      await one(
        "SELECT policy_version FROM room_report WHERE tenant=$1 AND id=$2",
        tenant,
        reportId,
      )
    ).policy_version as number;
    return rpc(
      d,
      {
        roomId,
        agentsV2: true,
        collabV1: true,
        op: "room_report_submit",
        reportId,
        sourceEventId: "ev-" + ++evSeq,
        policyVersion: pv,
        phase: "progress",
        artifactVersion: 1,
        occurredAt: t0,
        summary: { heading: "公开摘要" },
        ...extra,
      },
      status,
    );
  };
  // 作者本人同意（author_consent → 待确认），再由 owner 本人确认生效；
  // 作者未同意前有效受众为 self，外发为停止。
  async function authorConsent(
    roomId: string,
    reportId: string,
    authorHeaders: Headers,
    maxAudience: "room" | "group" = "group",
  ) {
    const step = await actReport(
      roomId,
      reportId,
      "author_consent",
      { maxAudience },
      authorHeaders,
    );
    assert.equal(step.status, 200, step.raw);
    assert.equal(step.body.code, "confirm_required", step.raw);
    const planId = step.body.pending?.planId;
    assert(planId, "author_consent 应产生待确认方案: " + step.raw);
    const confirmed = await actReport(
      roomId,
      reportId,
      "confirm",
      { planId, consent: true },
      devHeaders,
    );
    assert.equal(confirmed.status, 200, confirmed.raw);
    assert.equal(confirmed.body.code, "confirmed", confirmed.raw);
  }

  // 飞书事件注入：真实 roomFeishu 适配器（假 WS 派发）+ BridgeQueue.consume + worker。
  type EmitOptions = {
    uid?: string;
    id?: string;
    chat?: string;
    senderType?: string;
    openId?: string;
    mentions?: { key: string; id?: { open_id?: string } }[];
    raw?: string;
    chatType?: string;
  };
  const emit = async (text: string, o: EmitOptions = {}) => {
    assert(dispatcher, "适配器尚未启动");
    const uid = o.uid ?? "dev";
    const message: Record<string, unknown> = {
      chat_type: o.chatType ?? "group",
      chat_id: o.chat ?? CHAT_B,
      message_type: "text",
      message_id: o.id ?? randomUUID(),
      create_time: String(Date.now()),
      content: JSON.stringify({ text: o.raw ?? "@_user_1 " + text }),
      mentions: o.mentions ?? [{ key: "@_user_1", id: { open_id: "ou_bot" } }],
    };
    await Promise.resolve(
      dispatcher.invoke(
        {
          schema: "2.0",
          header: {
            event_type: "im.message.receive_v1",
            app_id: env.FEISHU_APP_ID,
            tenant_key: tenantKey,
            event_id: randomUUID(),
          },
          event: {
            sender: {
              sender_type: o.senderType ?? "user",
              sender_id: {
                user_id: uid,
                ...(o.openId ? { open_id: o.openId } : {}),
              },
            },
            message,
          },
        },
        { needCheck: false },
      ),
    ).catch(() => {});
  };
  const say = async (text: string, o: EmitOptions = {}) => {
    await emit(text, o);
    await tick();
  };
  const reportRow = (id: string) =>
    one(
      "SELECT mode,audience,trigger,state,policy_version FROM room_report WHERE tenant=$1 AND id=$2",
      tenant,
      id,
    );
  const changeRows = (id: string) =>
    sql(
      "SELECT version,actor_uid,source,decision,mode,audience,trigger FROM room_report_change WHERE tenant=$1 AND report=$2 ORDER BY version",
      tenant,
      id,
    );
  const entryRows = (chat: string, messageId: string) =>
    sql(
      "SELECT kind,target_uid,text,state FROM room_entry_outbox WHERE tenant=$1 AND chat_id=$2 AND inbound_message_id=$3",
      tenant,
      chat,
      messageId,
    );
  const inboxRow = (chat: string, messageId: string) =>
    one(
      "SELECT state,input,result FROM room_inbox WHERE tenant=$1 AND chat_id=$2 AND message_id=$3",
      tenant,
      chat,
      messageId,
    );
  const textMessages = (chat: string, text: string) =>
    messages.filter((item) => item.chat === chat && item.text === text);

  try {
    await tick();

    // ---------- B. 路由与只读（真实服务端 + 隔离 PG） ----------
    {
      const bRoom = await newRoom(CHAT_B);
      const R1 = await createReport(bRoom, {
        mode: "live",
        trigger: "on_progress",
        authors: ["qa"],
      });
      await authorConsent(bRoom, R1, qaHeaders);
      const sub1 = await submitReport(devDevice, bRoom, R1, {
        sourceEventId: "b1-1",
        summary: { heading: "B1 公开摘要" },
      });
      assert.equal(sub1.code, "ok");
      assert.equal(sub1.receipt.state, "pending");

      const deliveryUrl = (roomId: string, reportId: string) =>
        "/rooms/" + roomId + "/reports/" + reportId + "/delivery";
      const publicUrl = (roomId: string) =>
        "/rooms/" + roomId + "/reports/public";

      // 未送达（pending）不写入 room_report_public：公开列表为空。
      const pubBefore = await raw("GET", publicUrl(bRoom), devHeaders);
      assert.equal(pubBefore.status, 200, pubBefore.raw);
      assert.deepEqual(pubBefore.body, { snapshots: [] });
      const delPending = await raw("GET", deliveryUrl(bRoom, R1), devHeaders);
      assert.equal(delPending.status, 200, delPending.raw);
      assert.deepEqual(Object.keys(delPending.body).sort(), [
        "deliveries",
        "publication",
        "reportId",
      ]);
      assert.deepEqual(delPending.body.publication, {
        effectiveAudience: "group",
        outbound: "allowed",
      });
      assert.equal(delPending.body.deliveries.length, 1);
      assert.equal(delPending.body.deliveries[0].state, "pending");
      assert.equal(delPending.body.deliveries[0].needsCheck, false);
      assert.equal(
        deliveryStatusOf({
          mode: "live",
          publication: delPending.body.publication,
          deliveries: delPending.body.deliveries,
        }),
        "submitted",
        "待发包 → 已提交",
      );

      // 送达后：公开快照与假飞书收到的固定模板文本同源同字。
      await tick();
      const r1Msg = messages.find(
        (item) => item.chat === CHAT_B && item.text.includes("B1 公开摘要"),
      );
      assert(r1Msg, "假飞书应收到已送达的固定模板文本");
      assert.equal(
        r1Msg.text,
        renderReportText({ heading: "B1 公开摘要" }, "progress"),
      );
      const pub1 = await raw("GET", publicUrl(bRoom), devHeaders);
      assert.equal(pub1.status, 200, pub1.raw);
      const snap = pub1.body.snapshots.find(
        (item: any) => item.reportId === R1,
      );
      assert(snap, "已送达报告应出现在公开快照");
      assert.deepEqual(Object.keys(snap).sort(), [
        "artifactVersion",
        "audience",
        "deliveredAtMs",
        "occurredAtMs",
        "phase",
        "policyVersion",
        "reportId",
        "round",
        "text",
        "topicId",
      ]);
      const pubRow = await one(
        `SELECT p.audience,p.phase,p.round,p.artifact_version,p.policy_version,
                floor(extract(epoch FROM p.occurred_at)*1000)::float8 AS occurred_ms,
                floor(extract(epoch FROM p.delivered_at)*1000)::float8 AS delivered_ms,
                r.topic_id
         FROM room_report_public p JOIN room_report r ON r.tenant=p.tenant AND r.room=p.room AND r.id=p.report
         WHERE p.tenant=$1 AND p.report=$2 ORDER BY p.round DESC LIMIT 1`,
        tenant,
        R1,
      );
      assert.equal(snap.audience, pubRow.audience);
      assert.equal(snap.phase, pubRow.phase);
      assert.equal(snap.round, Number(pubRow.round));
      assert.equal(snap.round, 1);
      assert.equal(snap.artifactVersion, Number(pubRow.artifact_version));
      assert.equal(snap.policyVersion, Number(pubRow.policy_version));
      assert.equal(snap.occurredAtMs, Number(pubRow.occurred_ms));
      assert.equal(snap.deliveredAtMs, Number(pubRow.delivered_ms));
      assert.equal(snap.topicId, pubRow.topic_id);
      assert.equal(snap.text, r1Msg.text);
      const delDelivered = await raw("GET", deliveryUrl(bRoom, R1), devHeaders);
      assert.equal(delDelivered.status, 200, delDelivered.raw);
      assert.deepEqual(Object.keys(delDelivered.body.snapshot).sort(), [
        "artifactVersion",
        "audience",
        "occurredAtMs",
        "phase",
        "policyVersion",
        "round",
      ]);
      assert.equal(delDelivered.body.snapshot.round, 1);
      assert.equal(
        deliveryStatusOf({
          mode: "live",
          publication: delDelivered.body.publication,
          deliveries: delDelivered.body.deliveries,
        }),
        "delivered",
      );
      const deliveryRow = delDelivered.body.deliveries[0];
      assert.deepEqual(Object.keys(deliveryRow).sort(), [
        "attempts",
        "audience",
        "deliveredAtMs",
        "kind",
        "needsCheck",
        "phase",
        "state",
        "updatedAtMs",
      ]);
      assert.equal(deliveryRow.state, "delivered");
      assert.equal(deliveryRow.kind, "progress");
      // delivery DTO 白名单：无 text/summary/uuid/remoteId/device_id。
      const delJson = JSON.stringify(delDelivered.body);
      for (const banned of [
        "remoteId",
        "uuid",
        '"text"',
        "summary",
        "device",
        "evidence",
      ])
        assert(!delJson.includes(banned), "delivery 不得暴露 " + banned);

      // 其余四态：待审（review）、回执不明（uncertain）、停止（stopped）。
      const Rrev = await createReport(bRoom, {
        mode: "review",
        trigger: "on_result",
      });
      const subRev = await submitReport(devDevice, bRoom, Rrev, {
        sourceEventId: "rev-1",
        summary: { heading: "B1 待审摘要" },
      });
      assert.equal(subRev.code, "review");
      assert.equal(subRev.receipt, null);
      const delReview = await raw("GET", deliveryUrl(bRoom, Rrev), devHeaders);
      assert.equal(delReview.status, 200, delReview.raw);
      assert.equal(delReview.body.publication.outbound, "review");
      assert.deepEqual(delReview.body.deliveries, []);
      assert.equal(
        deliveryStatusOf({
          mode: "review",
          publication: delReview.body.publication,
          deliveries: delReview.body.deliveries,
        }),
        "review",
      );

      const Runc = await createReport(bRoom, {
        mode: "live",
        trigger: "on_progress",
      });
      failure = "denied";
      const subUnc = await submitReport(devDevice, bRoom, Runc, {
        sourceEventId: "unc-1",
        summary: { heading: "B1 不明摘要" },
      });
      assert.equal(subUnc.code, "ok");
      await tick();
      failure = "";
      const delUnc = await raw("GET", deliveryUrl(bRoom, Runc), devHeaders);
      assert.equal(delUnc.status, 200, delUnc.raw);
      assert.equal(delUnc.body.deliveries[0].state, "uncertain");
      assert.equal(delUnc.body.deliveries[0].needsCheck, true);
      assert.equal(delUnc.body.snapshot, undefined);
      assert.equal(
        deliveryStatusOf({
          mode: "live",
          publication: delUnc.body.publication,
          deliveries: delUnc.body.deliveries,
        }),
        "uncertain",
      );

      const Rstop = await createReport(bRoom, {
        mode: "live",
        trigger: "on_progress",
      });
      const subStop = await submitReport(devDevice, bRoom, Rstop, {
        sourceEventId: "stop-1",
        summary: { heading: "B1 停发前摘要" },
      });
      assert.equal(subStop.code, "ok");
      await tick();
      const stopped = await actReport(bRoom, Rstop, "stop");
      assert.equal(stopped.status, 200, stopped.raw);
      assert.equal(stopped.body.code, "stopped");
      const delStop = await raw("GET", deliveryUrl(bRoom, Rstop), devHeaders);
      assert.equal(delStop.status, 200, delStop.raw);
      assert.equal(delStop.body.publication.outbound, "stopped");
      assert.equal(delStop.body.deliveries[0].state, "delivered");
      assert.equal(
        deliveryStatusOf({
          mode: "live",
          publication: delStop.body.publication,
          deliveries: delStop.body.deliveries,
        }),
        "stopped",
      );

      // 公开列表只含已送达报告（R1、Rstop），绝不含待审/不明；逐键白名单。
      const pubAll = await raw("GET", publicUrl(bRoom), devHeaders);
      assert.equal(pubAll.status, 200, pubAll.raw);
      const ids = pubAll.body.snapshots
        .map((item: any) => item.reportId)
        .sort();
      assert.deepEqual(ids, [R1, Rstop].sort());
      for (const item of pubAll.body.snapshots) {
        for (const key of Object.keys(item))
          assert(
            [
              "reportId",
              "topicId",
              "audience",
              "phase",
              "terminalBasis",
              "round",
              "artifactVersion",
              "policyVersion",
              "occurredAtMs",
              "deliveredAtMs",
              "text",
            ].includes(key),
            "public 出现白名单外键: " + key,
          );
      }
      const pubJson = JSON.stringify(pubAll.body);
      for (const banned of [
        "workRef",
        "taskId",
        "ownerUid",
        '"uid"',
        "summary",
        "evidence",
        '"device"',
        "remoteId",
        '"uuid"',
        "pending",
        "draft",
        "草稿",
        "不明摘要",
        "待审摘要",
      ])
        assert(!pubJson.includes(banned), "public 不得暴露 " + banned);

      // topicId 过滤：本话题有快照，别的话题为空。
      const topic = defaultTopicId(tenant, bRoom);
      const pubTopic = await raw(
        "GET",
        publicUrl(bRoom) + "?topicId=" + topic,
        devHeaders,
      );
      assert.equal(pubTopic.status, 200);
      assert.equal(pubTopic.body.snapshots.length, 2);
      const pubOther = await raw(
        "GET",
        publicUrl(bRoom) + "?topicId=" + randomUUID(),
        devHeaders,
      );
      assert.equal(pubOther.status, 200);
      assert.deepEqual(pubOther.body, { snapshots: [] });

      // 只读：两次 GET 前后全部相关表逐行不变、适配器零调用、零新外发。
      const tables = [
        "room",
        "room_job",
        "room_outbox",
        "room_report",
        "room_report_author",
        "room_report_pending",
        "room_report_change",
        "room_report_outbox",
        "room_report_public",
        "room_inbox",
      ];
      const snapshotTables = async () => {
        const out: Record<string, string[]> = {};
        for (const table of tables)
          out[table] = (
            await sql(
              "SELECT row_to_json(t)::text AS j FROM " +
                table +
                " t WHERE t.tenant=$1 ORDER BY 1",
              tenant,
            )
          ).map((row) => row.j as string);
        return out;
      };
      await touchDirectory();
      const tablesBefore = await snapshotTables();
      const callsBefore = adapterCalls;
      const msgsBefore = messages.length;
      for (const url of [
        publicUrl(bRoom),
        deliveryUrl(bRoom, R1),
        deliveryUrl(bRoom, Rstop),
        deliveryUrl(bRoom, Rrev),
        deliveryUrl(bRoom, Runc),
      ])
        assert.equal((await raw("GET", url, devHeaders)).status, 200, url);
      // 作者（qa）只看得到自己参与的约定的 delivery；其余 404 不泄露存在性。
      assert.equal((await raw("GET", publicUrl(bRoom), qaHeaders)).status, 200);
      assert.equal(
        (await raw("GET", deliveryUrl(bRoom, R1), qaHeaders)).status,
        200,
      );
      for (const other of [Rstop, Rrev, Runc])
        assert.equal(
          (await raw("GET", deliveryUrl(bRoom, other), qaHeaders)).status,
          404,
          "非本人约定作者不可读 delivery",
        );
      assert.deepEqual(
        await snapshotTables(),
        tablesBefore,
        "只读路由不得写任何表",
      );
      assert.equal(adapterCalls, callsBefore, "只读路由零适配器/模型调用");
      assert.equal(messages.length, msgsBefore, "只读路由零外发");

      // 权限：未登录/非成员/未接受邀请/坏 query/坏 id 一律 404 空体或 400。
      const empty404 = async (url: string, h?: Headers) => {
        const res = await raw("GET", url, h);
        assert.equal(
          res.status,
          404,
          url + " => " + res.status + " " + res.raw,
        );
        assert.equal(res.raw, "", "404 必须空体: " + url);
      };
      await empty404(publicUrl(bRoom));
      await empty404(deliveryUrl(bRoom, R1));
      await empty404(publicUrl(bRoom), { host: hostHeader });
      await empty404(deliveryUrl(bRoom, R1), opsHeaders);
      await empty404(publicUrl(bRoom), opsHeaders);
      await empty404(deliveryUrl(bRoom, Rrev), qaHeaders);
      await empty404(deliveryUrl(bRoom, randomUUID()), devHeaders);
      await empty404(deliveryUrl(bRoom, "not-a-uuid"), devHeaders);
      for (const [url, h] of [
        [publicUrl(bRoom) + "?x=1", devHeaders],
        [publicUrl(bRoom) + "?topicId=bad", devHeaders],
        [deliveryUrl(bRoom, R1) + "?x=1", devHeaders],
      ] as [string, Headers][]) {
        const res = await raw("GET", url, h);
        assert.equal(res.status, 400, url + " => " + res.raw);
        assert.equal(res.raw, "");
      }
      // 开关关闭（交集任一缺失）→ 与既有 /reports 一样 404 空体。
      for (const overrides of [
        { WB_ROOM_COLLAB_V1: undefined },
        { WB_ROOM_COLLAB_V1: "1" },
        { WB_ROOM_ENABLED: "false" },
        { WB_ROOM_AGENTS_V2: "false" },
      ] as Record<string, string | undefined>[]) {
        await withEnv(overrides, async () => {
          await empty404(publicUrl(bRoom), devHeaders);
          await empty404(deliveryUrl(bRoom, R1), devHeaders);
          await empty404("/rooms/" + bRoom + "/reports", devHeaders);
        });
      }
      // 作者（qa）可读自己的 delivery；owner 也可读；旁观者/旁听只可读 public。
      const qaDel = await raw("GET", deliveryUrl(bRoom, R1), qaHeaders);
      assert.equal(qaDel.status, 200, qaDel.raw);
      assert.equal(qaDel.body.reportId, R1);
      const qaPub = await raw("GET", publicUrl(bRoom), qaHeaders);
      assert.equal(qaPub.status, 200);
      assert.equal(qaPub.body.snapshots.length, 2);

      // 旁听（observer）：public 可读、delivery 404。
      const obsRoom = await newRoom(CHAT_OBS);
      await touchDirectory();
      await manage(
        obsRoom,
        { action: "invite", uid: "ops", role: "observer" },
        devHeaders,
      );
      await manage(obsRoom, { action: "accept" }, opsHeaders);
      const Robs = await createReport(obsRoom, {
        mode: "live",
        trigger: "on_progress",
      });
      assert.equal(
        (
          await submitReport(devDevice, obsRoom, Robs, {
            sourceEventId: "obs-1",
            summary: { heading: "旁听可见公开摘要" },
          })
        ).code,
        "ok",
      );
      await tick();
      const obsPub = await raw("GET", publicUrl(obsRoom), opsHeaders);
      assert.equal(obsPub.status, 200, obsPub.raw);
      assert.equal(obsPub.body.snapshots.length, 1);
      assert.equal(obsPub.body.snapshots[0].reportId, Robs);
      assert.equal(obsPub.body.snapshots[0].text, "【进度】\n旁听可见公开摘要");
      await empty404(deliveryUrl(obsRoom, Robs), opsHeaders);
      assert.equal(
        (await raw("GET", deliveryUrl(obsRoom, Robs), devHeaders)).status,
        200,
      );

      // 已邀请未接受（invited）：公开与投递都 404 空体。
      const invRoom = await newRoom(CHAT_INV);
      await touchDirectory();
      await manage(
        invRoom,
        { action: "invite", uid: "other", role: "member" },
        devHeaders,
      );
      await empty404(publicUrl(invRoom), otherHeaders);
      await empty404(deliveryUrl(invRoom, R1), otherHeaders);
      await empty404("/rooms/" + invRoom + "/reports", otherHeaders);
      assert.equal(
        (await raw("GET", publicUrl(invRoom), devHeaders)).status,
        200,
      );

      // 网页独立房间（origin=web，chat_id NULL）：既有 /reports 与新路由全 404。
      const webRes = await raw("POST", "/rooms", devHeaders, {});
      assert.equal(webRes.status, 200, webRes.raw);
      const webRoom = webRes.body.roomId as string;
      const webMsgs = messages.length;
      for (const url of [
        "/rooms/" + webRoom + "/reports",
        publicUrl(webRoom),
        deliveryUrl(webRoom, R1),
      ])
        await empty404(url, devHeaders);
      assert.equal(messages.length, webMsgs, "网页房零群外发");
      console.log("B 只读路由、权限、白名单、五态与只读快照通过");
    }

    // ---------- C. 飞书群内自然语言切换（真实适配器/consume/worker） ----------
    {
      // C1：先给我看（收紧）→ 重放幂等 → 先别发了，继续做（停发不改工作/房间）。
      const c1 = await newRoom(CHAT_C1);
      const C1 = await createReport(c1, {
        mode: "live",
        trigger: "on_progress",
      });
      assert.equal(
        (
          await submitReport(devDevice, c1, C1, {
            sourceEventId: "c1-pre",
            summary: { heading: "C1 停发前公开" },
          })
        ).code,
        "ok",
      );
      await tick();
      const c1PubBefore = await sql(
        "SELECT row_to_json(t)::text AS j FROM room_report_public t WHERE t.tenant=$1 AND t.report=$2 ORDER BY 1",
        tenant,
        C1,
      );
      assert.equal(c1PubBefore.length, 1);

      await say("先给我看", { uid: "dev", chat: CHAT_C1, id: "om-c1-review" });
      assert.deepEqual(await reportRow(C1), {
        mode: "review",
        audience: "group",
        trigger: "on_progress",
        state: "active",
        policy_version: 2,
      });
      const c1Changes = (await changeRows(C1)).filter(
        (row) => Number(row.version) >= 2,
      );
      assert.equal(c1Changes.length, 1);
      assert.deepEqual(
        {
          version: Number(c1Changes[0].version),
          actor: c1Changes[0].actor_uid,
          source: c1Changes[0].source,
          mode: c1Changes[0].mode,
        },
        { version: 2, actor: "dev", source: "instruction", mode: "review" },
        "change.source 归一为既有 instruction 枚举",
      );
      const c1Entry = await entryRows(CHAT_C1, "om-c1-review");
      assert.equal(c1Entry.length, 1);
      assert.equal(c1Entry[0].kind, "notice");
      assert.equal(c1Entry[0].text, reportSwitchNotices.review_required);
      assert.equal(
        c1Entry[0].text.includes("先给我看"),
        false,
        "回执不回显输入原文",
      );
      assert.deepEqual((await inboxRow(CHAT_C1, "om-c1-review")).result, {
        code: "review_required",
      });
      assert.equal((await inboxRow(CHAT_C1, "om-c1-review")).state, "done");
      assert.equal((await inboxRow(CHAT_C1, "om-c1-review")).input, null);
      assert.equal(
        textMessages(CHAT_C1, reportSwitchNotices.review_required).length,
        1,
        "假飞书恰收到 1 条固定模板群回执",
      );

      // 同 messageId 重放：同 requestId 幂等域返回原结果，不重复 version+1。
      const changeRowsBeforeReplay = (await changeRows(C1)).length;
      const replayInput = {
        tenantKey,
        chatId: CHAT_C1,
        text: "先给我看",
        senderId: "dev",
        messageId: "om-c1-review",
        eventId: randomUUID(),
        createdAtMs: Date.now(),
      };
      await sql(
        "UPDATE room_inbox SET state='pending', input=$4::jsonb WHERE tenant=$1 AND chat_id=$2 AND message_id=$3",
        tenant,
        CHAT_C1,
        "om-c1-review",
        replayInput,
      );
      const replayCode = await bridgeQueue.consume(
        replayInput,
        rosterFor(CHAT_C1),
      );
      assert.equal(replayCode, "review_required", "同消息重放返回原结果");
      assert.equal((await reportRow(C1)).policy_version, 2);
      assert.equal((await changeRows(C1)).length, changeRowsBeforeReplay);
      assert.equal((await entryRows(CHAT_C1, "om-c1-review")).length, 1);
      assert.equal(
        textMessages(CHAT_C1, reportSwitchNotices.review_required).length,
        1,
        "重放不重复发送回执",
      );

      // 先别发了，继续做：停发但工作/房间/已公开快照全部不动。
      const beforeStop = {
        room: await one(
          "SELECT state,revision,reopen_required FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          c1,
        ),
        jobs: await sql(
          "SELECT row_to_json(t)::text AS j FROM room_job t WHERE t.tenant=$1 ORDER BY 1",
          tenant,
        ),
        outbox: await sql(
          "SELECT row_to_json(t)::text AS j FROM room_outbox t WHERE t.tenant=$1 AND t.room=$2 ORDER BY 1",
          tenant,
          c1,
        ),
        pub: await sql(
          "SELECT row_to_json(t)::text AS j FROM room_report_public t WHERE t.tenant=$1 AND t.report=$2 ORDER BY 1",
          tenant,
          C1,
        ),
      };
      await say("先别发了，继续做", {
        uid: "dev",
        chat: CHAT_C1,
        id: "om-c1-stop",
      });
      assert.deepEqual(await reportRow(C1), {
        mode: "off",
        audience: "group",
        trigger: "on_progress",
        state: "active",
        policy_version: 3,
      });
      const c1StopChange = await one(
        "SELECT source,decision,mode,state FROM room_report_change WHERE tenant=$1 AND report=$2 ORDER BY version DESC LIMIT 1",
        tenant,
        C1,
      );
      assert.equal(c1StopChange.source, "instruction");
      assert.equal(c1StopChange.mode, "off");
      assert.equal(c1StopChange.state, "active");
      assert.equal(
        (await entryRows(CHAT_C1, "om-c1-stop"))[0].text,
        reportSwitchNotices.stopped,
      );
      assert.deepEqual((await inboxRow(CHAT_C1, "om-c1-stop")).result, {
        code: "stopped",
      });
      assert.deepEqual(
        {
          room: await one(
            "SELECT state,revision,reopen_required FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            c1,
          ),
          jobs: await sql(
            "SELECT row_to_json(t)::text AS j FROM room_job t WHERE t.tenant=$1 ORDER BY 1",
            tenant,
          ),
          outbox: await sql(
            "SELECT row_to_json(t)::text AS j FROM room_outbox t WHERE t.tenant=$1 AND t.room=$2 ORDER BY 1",
            tenant,
            c1,
          ),
          pub: await sql(
            "SELECT row_to_json(t)::text AS j FROM room_report_public t WHERE t.tenant=$1 AND t.report=$2 ORDER BY 1",
            tenant,
            C1,
          ),
        },
        beforeStop,
        "停发不改房间/任务/已公开快照",
      );
      assert.equal(
        textMessages(CHAT_C1, reportSwitchNotices.stopped).length,
        1,
      );

      // C2：review 下「做完只发结果」→ 扩大为待确认方案，不直接生效。
      const c2 = await newRoom(CHAT_C2);
      const C2 = await createReport(c2, {
        mode: "review",
        trigger: "on_result",
      });
      await say("做完只发结果", {
        uid: "dev",
        chat: CHAT_C2,
        id: "om-c2-final",
      });
      const c2Row = await reportRow(C2);
      assert.equal(c2Row.mode, "review", "确认前不生效");
      assert.equal(c2Row.policy_version, 1, "待确认不增版本");
      assert.equal(
        (
          await sql(
            "SELECT 1 FROM room_report_outbox WHERE tenant=$1 AND report=$2",
            tenant,
            C2,
          )
        ).length,
        0,
        "待确认零外发行",
      );
      const c2Pending = await sql(
        "SELECT kind,plan,base_version,state FROM room_report_pending WHERE tenant=$1 AND report=$2",
        tenant,
        C2,
      );
      assert.equal(c2Pending.length, 1);
      assert.equal(c2Pending[0].kind, "widen_auto");
      assert.equal(c2Pending[0].state, "pending");
      assert.equal(c2Pending[0].plan.target.mode, "final");
      assert.equal(c2Pending[0].plan.target.trigger, "on_result");
      assert.equal(
        (await entryRows(CHAT_C2, "om-c2-final"))[0].text,
        reportSwitchNotices.confirm_required,
        "群回执只给确认指引，群内永不确认",
      );
      assert.deepEqual((await inboxRow(CHAT_C2, "om-c2-final")).result, {
        code: "confirm_required",
      });
      assert.equal(
        textMessages(CHAT_C2, reportSwitchNotices.confirm_required).length,
        1,
      );

      // C3：「可以直接发群」→ 仅 C01 widen 产出待确认方案，零外发。
      const c3 = await newRoom(CHAT_C3);
      const C3 = await createReport(c3, {
        mode: "review",
        trigger: "on_result",
        audience: "room",
      });
      await say("可以直接发群", {
        uid: "dev",
        chat: CHAT_C3,
        id: "om-c3-widen",
      });
      const c3Row = await reportRow(C3);
      assert.equal(c3Row.mode, "review");
      assert.equal(c3Row.audience, "room");
      assert.equal(c3Row.policy_version, 1);
      const c3Pending = await sql(
        "SELECT kind,plan,state FROM room_report_pending WHERE tenant=$1 AND report=$2",
        tenant,
        C3,
      );
      assert.equal(c3Pending.length, 1);
      assert.equal(c3Pending[0].kind, "widen_auto");
      assert.equal(c3Pending[0].state, "pending");
      assert.equal(c3Pending[0].plan.target.audience, "group");
      assert.equal(
        (
          await sql(
            "SELECT 1 FROM room_report_outbox WHERE tenant=$1 AND report=$2",
            tenant,
            C3,
          )
        ).length,
        0,
      );
      assert.equal(
        (await entryRows(CHAT_C3, "om-c3-widen"))[0].text,
        reportSwitchNotices.confirm_required,
      );

      // C4：歧义句「群里先不发」→ 只回缺项，不冻结、不改版本、不发请求。
      const c4 = await newRoom(CHAT_C4);
      const C4 = await createReport(c4, {
        mode: "review",
        trigger: "on_result",
      });
      const c4Before = {
        row: await reportRow(C4),
        pending: await sql(
          "SELECT 1 FROM room_report_pending WHERE tenant=$1 AND report=$2",
          tenant,
          C4,
        ),
        changes: await changeRows(C4),
      };
      await say("群里先不发", { uid: "dev", chat: CHAT_C4, id: "om-c4-amb" });
      assert.deepEqual(
        {
          row: await reportRow(C4),
          pending: await sql(
            "SELECT 1 FROM room_report_pending WHERE tenant=$1 AND report=$2",
            tenant,
            C4,
          ),
          changes: await changeRows(C4),
        },
        c4Before,
        "歧义只回缺项，不改约定、不冻结、不建待确认",
      );
      assert.equal((await reportRow(C4)).state, "active");
      assert.equal(
        (await entryRows(CHAT_C4, "om-c4-amb"))[0].text,
        "【星环】" + reportSwitchPrompts.ambiguous_switch,
      );
      assert.deepEqual((await inboxRow(CHAT_C4, "om-c4-amb")).result, {
        code: "missing",
      });
      await say("发到群里时大家看一下", {
        uid: "dev",
        chat: CHAT_C4,
        id: "om-c4-amb2",
      });
      assert.equal(
        (await entryRows(CHAT_C4, "om-c4-amb2"))[0].text,
        "【星环】" + reportSwitchPrompts.ambiguous_switch,
      );
      assert.deepEqual(await reportRow(C4), c4Before.row);

      // C5：无本人约定 → 固定提示；他人（dev）约定不受影响。
      const c5 = await newRoom(CHAT_C5);
      const C5 = await createReport(c5, {
        mode: "live",
        trigger: "on_progress",
      });
      const c5Before = {
        row: await reportRow(C5),
        changes: await changeRows(C5),
        outbox: await sql(
          "SELECT 1 FROM room_report_outbox WHERE tenant=$1 AND report=$2",
          tenant,
          C5,
        ),
      };
      await say("先给我看", { uid: "qa", chat: CHAT_C5, id: "om-c5-none" });
      assert.equal(
        (await entryRows(CHAT_C5, "om-c5-none"))[0].text,
        reportSwitchNotices.no_report,
      );
      assert.deepEqual((await inboxRow(CHAT_C5, "om-c5-none")).result, {
        code: "no_report",
      });
      assert.deepEqual(
        {
          row: await reportRow(C5),
          changes: await changeRows(C5),
          outbox: await sql(
            "SELECT 1 FROM room_report_outbox WHERE tenant=$1 AND report=$2",
            tenant,
            C5,
          ),
        },
        c5Before,
        "无本人约定不改任何人约定",
      );

      // C6：本人多条约定 → 固定提示，不猜测具体工作。
      const c6 = await newRoom(CHAT_C6);
      const C6a = await createReport(c6, {
        mode: "live",
        trigger: "on_progress",
      });
      const C6b = await createReport(c6, {
        mode: "final",
        trigger: "on_result",
      });
      const c6Before = {
        a: await reportRow(C6a),
        b: await reportRow(C6b),
        pending: await sql(
          "SELECT 1 FROM room_report_pending WHERE tenant=$1 AND report=ANY($2::uuid[])",
          tenant,
          [C6a, C6b],
        ),
      };
      await say("先给我看", { uid: "dev", chat: CHAT_C6, id: "om-c6-multi" });
      assert.equal(
        (await entryRows(CHAT_C6, "om-c6-multi"))[0].text,
        reportSwitchNotices.ambiguous_report,
      );
      assert.deepEqual((await inboxRow(CHAT_C6, "om-c6-multi")).result, {
        code: "ambiguous_report",
      });
      assert.deepEqual(
        {
          a: await reportRow(C6a),
          b: await reportRow(C6b),
          pending: await sql(
            "SELECT 1 FROM room_report_pending WHERE tenant=$1 AND report=ANY($2::uuid[])",
            tenant,
            [C6a, C6b],
          ),
        },
        c6Before,
        "多条约定时不改任何一条",
      );

      // C7：reportsEnabled 关闭 → switch 层不处理，legacy 路径原样，零新回执。
      const c7 = await newRoom(CHAT_C7);
      const C7 = await createReport(c7, {
        mode: "live",
        trigger: "on_progress",
      });
      const c7Before = await reportRow(C7);
      await withEnv({ WB_ROOM_COLLAB_V1: undefined }, async () => {
        await say("先给我看", { uid: "dev", chat: CHAT_C7, id: "om-c7-off" });
      });
      assert.deepEqual(await reportRow(C7), c7Before);
      assert.equal((await entryRows(CHAT_C7, "om-c7-off")).length, 0);
      const c7Inbox = await inboxRow(CHAT_C7, "om-c7-off");
      assert.equal(c7Inbox.state, "done");
      assert.notEqual(c7Inbox.result?.code, "review_required");

      // 同一批 legacy 文本：开关开/关 consume 结果逐字一致（回执文本与结果码）。
      const legRoom = await newRoom(CHAT_LEG);
      assert(legRoom);
      const probeLegacy = async (text: string, id: string) => {
        const before = new Set(
          (
            await sql(
              "SELECT id::text AS id FROM room_outbox WHERE tenant=$1 AND room=$2",
              tenant,
              legRoom,
            )
          ).map((row) => row.id as string),
        );
        await emit(text, { uid: "dev", chat: CHAT_LEG, id });
        await tick();
        const inbox = await inboxRow(CHAT_LEG, id);
        const fresh = (
          await sql(
            "SELECT id::text AS id,category,text,state FROM room_outbox WHERE tenant=$1 AND room=$2 ORDER BY id",
            tenant,
            legRoom,
          )
        ).filter((row) => !before.has(row.id as string));
        return {
          code: inbox.result?.code,
          keys: Object.keys(inbox.result ?? {}).sort(),
          state: inbox.state,
          rows: fresh.map((row) => ({
            category: row.category,
            text: row.text,
            state: row.state,
          })),
        };
      };
      for (const text of ["状态", "大家好"]) {
        const on = await probeLegacy(
          text,
          "om-leg-on-" + (text === "状态" ? "s" : "h"),
        );
        let off: Awaited<ReturnType<typeof probeLegacy>> | undefined;
        await withEnv({ WB_ROOM_COLLAB_V1: undefined }, async () => {
          off = await probeLegacy(
            text,
            "om-leg-off-" + (text === "状态" ? "s" : "h"),
          );
        });
        assert.deepEqual(off, on, "legacy 文本开关开/关逐字一致: " + text);
        assert.equal(on.state, "done");
      }

      // 普通群发言（未提机器人）与机器人回声：适配器不接收，零 room_inbox、零触发。
      const c6RowBefore = await reportRow(C6a);
      const inboxCount = async () =>
        Number(
          (
            await one(
              "SELECT count(*)::int AS n FROM room_inbox WHERE tenant=$1 AND chat_id=$2",
              tenant,
              CHAT_C6,
            )
          ).n,
        );
      const c6InboxBefore = await inboxCount();
      await emit("先给我看", {
        uid: "dev",
        chat: CHAT_C6,
        id: "om-c6-nomention",
        raw: "先给我看",
        mentions: [],
      });
      await tick();
      await emit("先给我看", {
        uid: "bot",
        chat: CHAT_C6,
        id: "om-c6-bot",
        senderType: "app",
      });
      await tick();
      await emit("先给我看", {
        uid: "dev",
        openId: "ou_bot",
        chat: CHAT_C6,
        id: "om-c6-botopen",
      });
      await tick();
      assert.equal(
        await inboxCount(),
        c6InboxBefore,
        "普通发言/回声不入 room_inbox",
      );
      assert.deepEqual(
        await reportRow(C6a),
        c6RowBefore,
        "普通发言/回声零触发",
      );
      assert.equal(
        (
          await sql(
            "SELECT 1 FROM room_inbox WHERE tenant=$1 AND message_id IN ('om-c6-nomention','om-c6-bot','om-c6-botopen')",
            tenant,
          )
        ).length,
        0,
      );
      // 固定回执是出站行，不会被再次消费：再 tick 不新增 inbox / 不再发送 / 不改版本。
      const c1InboxRows = (
        await sql(
          "SELECT message_id FROM room_inbox WHERE tenant=$1 AND chat_id=$2",
          tenant,
          CHAT_C1,
        )
      ).length;
      const c1Msgs = messages.filter((item) => item.chat === CHAT_C1).length;
      const c1RowBefore = await reportRow(C1);
      await tick();
      assert.equal(
        (
          await sql(
            "SELECT message_id FROM room_inbox WHERE tenant=$1 AND chat_id=$2",
            tenant,
            CHAT_C1,
          )
        ).length,
        c1InboxRows,
        "出站回执不回流 room_inbox",
      );
      assert.equal(
        messages.filter((item) => item.chat === CHAT_C1).length,
        c1Msgs,
        "再 tick 不重复发送",
      );
      assert.deepEqual(await reportRow(C1), c1RowBefore);
      console.log("C 飞书群内自然语言切换、重放幂等、待确认与 legacy 一致通过");
    }

    // ---------- D. 浏览器走查（playwright-core，真实 build + 真实服务端） ----------
    {
      // UI 房：dev 房主（约定 owner）、qa 成员（authors 作者）、ops 旁听（observer）。
      // 名单 dev/qa/ops 与开房快照一致；ops 以 observer 接受邀请不改变快照。
      const uiRoom = await newRoom(CHAT_UI, ["qa"]);
      await touchDirectory();
      await manage(
        uiRoom,
        { action: "invite", uid: "ops", role: "observer" },
        devHeaders,
      );
      await manage(uiRoom, { action: "accept" }, opsHeaders);
      const uiTopic = defaultTopicId(tenant, uiRoom);
      const RUI = await createReport(uiRoom, {
        mode: "review",
        trigger: "on_result",
        audience: "group",
        authors: ["qa"],
      });
      await authorConsent(uiRoom, RUI, qaHeaders);
      const rui8 = RUI.slice(0, 8);
      assert.deepEqual(
        await reportRow(RUI),
        {
          mode: "review",
          audience: "group",
          trigger: "on_result",
          state: "active",
          policy_version: 2,
        },
        "初始约定 review v2（作者已同意）",
      );

      browser = await chromium.launch({
        executablePath: [
          process.env.WB_BROWSER,
          "C:/Program Files/Google/Chrome/Application/chrome.exe",
          "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
          "/usr/bin/chromium",
        ].find((item): item is string => !!item && existsSync(item)),
        headless: true,
      });
      const people = state.people as unknown as Record<
        string,
        { name: string }
      >;
      const personName = (uid: string) => people[uid].name;
      type Kit = {
        page: Page;
        context: BrowserContext;
        errors: string[];
        requests: { method: string; path: string; body?: string }[];
      };
      const kits: Kit[] = [];
      async function newKit(width: number, height: number): Promise<Kit> {
        const context = await browser!.newContext({
          viewport: { width, height },
          locale: "zh-CN",
          serviceWorkers: "block",
        });
        const page = await context.newPage();
        const errors: string[] = [];
        const requests: Kit["requests"] = [];
        page.on("pageerror", (error) => errors.push(String(error)));
        page.on("request", (request) => {
          const url = new URL(request.url());
          if (url.origin !== origin) return;
          const data = request.postData();
          requests.push({
            method: request.method(),
            path: url.pathname + url.search,
            ...(data ? { body: data } : {}),
          });
        });
        await page.route("**/*", (route) =>
          route
            .request()
            .url()
            .startsWith(origin + "/")
            ? route.continue()
            : route.abort(),
        );
        page.setDefaultTimeout(15000);
        const kit = { page, context, errors, requests };
        kits.push(kit);
        return kit;
      }
      async function signIn(kit: Kit, uid: string) {
        const { page } = kit;
        await page.goto(origin);
        await page
          .getByRole("button", { name: new RegExp(personName(uid)) })
          .click();
        await page.locator(".compactHero h1").waitFor();
      }
      async function chooseRoom(kit: Kit, roomId: string) {
        const { page } = kit;
        const picker = page.locator('select[aria-label="选择房间"]');
        await picker.waitFor();
        await page
          .locator(
            'select[aria-label="选择房间"] option[value="' + roomId + '"]',
          )
          .waitFor({ state: "attached" });
        if ((await picker.inputValue()) !== roomId)
          await picker.selectOption(roomId);
        await page.locator('nav[aria-label="话题"]').waitFor();
      }
      async function enterRooms(kit: Kit, roomId: string) {
        const page = kit.page;
        const nav = page.getByRole("button", { name: "协作室", exact: true });
        const drawer = page.locator("dialog.navigationDrawer");
        // 窄屏（375）导航在抽屉菜单里：先展开菜单，点完导航再收起抽屉。
        if (!(await nav.isVisible().catch(() => false))) {
          const menu = page.getByLabel("展开菜单");
          if (await menu.isVisible().catch(() => false)) await menu.click();
          await drawer.waitFor();
        }
        await nav.click();
        if ((await drawer.count()) > 0) {
          await page.keyboard.press("Escape");
          await drawer.waitFor({ state: "detached" });
        }
        await chooseRoom(kit, roomId);
      }
      async function chooseTopic(kit: Kit, topicId: string) {
        const { page } = kit;
        const picker = page.locator('select[aria-label="选择话题"]');
        await picker
          .locator('option[value="' + topicId + '"]')
          .waitFor({ state: "attached" });
        if ((await picker.inputValue()) !== topicId)
          await picker.selectOption(topicId);
      }
      const openUi = async (kit: Kit) => {
        await enterRooms(kit, uiRoom);
        await chooseTopic(kit, uiTopic);
      };
      const waitFor = async (
        check: () => Promise<boolean>,
        label: string,
        attempts = 80,
      ) => {
        for (let index = 0; index < attempts; index++) {
          if (await check()) return;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error("等待超时: " + label);
      };
      async function shot(page: Page, file: string) {
        const width = await page.evaluate(() => ({
          client: document.documentElement.clientWidth,
          scroll: document.documentElement.scrollWidth,
        }));
        assert(
          width.scroll <= width.client + 1,
          file + " 横向溢出: " + JSON.stringify(width),
        );
        await page.screenshot({ path: file, fullPage: true });
        assert(existsSync(file), "截图文件应存在: " + file);
      }

      // 面板定位与读屏辅助。
      const panelOf = (kit: Kit) =>
        kit.page.locator('section.rooms-report[aria-label="汇报"]');
      const ownerCard = (kit: Kit) =>
        kit.page.locator(
          'section.rooms-report article[aria-label="本人汇报 ' + rui8 + '"]',
        );
      const authorCard = (kit: Kit) =>
        kit.page.locator(
          'section.rooms-report article[aria-label="参与汇报 ' + rui8 + '"]',
        );
      const snapshotCard = (kit: Kit) =>
        kit.page.locator(
          'section.rooms-report article[aria-label="公开快照 ' + rui8 + '"]',
        );
      const noteOf = (kit: Kit) =>
        kit.page.locator('section.rooms-report > p[role="status"]');
      const inputOf = (kit: Kit) =>
        panelOf(kit).locator('input[aria-label="汇报指令"]');
      const confirmCard = (kit: Kit) =>
        panelOf(kit).locator(".rooms-report-confirm");
      const checkboxOf = (kit: Kit) =>
        panelOf(kit).locator('input[aria-label="我已核对以上变化"]');
      const buttonOf = (kit: Kit, name: string) =>
        confirmCard(kit).getByRole("button", { name, exact: true });
      const shortcut = (kit: Kit, name: string) =>
        panelOf(kit)
          .locator(".rooms-report-switch")
          .getByRole("button", { name, exact: true });
      const submitButton = (kit: Kit) =>
        panelOf(kit)
          .locator(".rooms-report-switch")
          .getByRole("button", { name: "提交", exact: true });
      const reportPosts = (kit: Kit) =>
        kit.requests.filter(
          (item) =>
            item.method === "POST" &&
            item.path.split("?")[0] === "/rooms/" + uiRoom + "/reports/" + RUI,
        );
      const actPost = (kit: Kit) =>
        kit.page.waitForResponse((resp) => {
          const url = new URL(resp.url());
          return (
            resp.request().method() === "POST" &&
            url.pathname === "/rooms/" + uiRoom + "/reports/" + RUI
          );
        });
      type ActResult = {
        status: number;
        code: string;
        planId?: string;
        sent: Record<string, any>;
      };
      async function act(
        kit: Kit,
        trigger: () => Promise<void>,
      ): Promise<ActResult> {
        const waiting = actPost(kit);
        await trigger();
        const resp = await waiting;
        let body: any = {};
        try {
          body = await resp.json();
        } catch {}
        return {
          status: resp.status(),
          code: String(body.code ?? ""),
          ...(body.pending?.planId ? { planId: body.pending.planId } : {}),
          sent: resp.request().postDataJSON() as Record<string, any>,
        };
      }
      async function submitText(
        kit: Kit,
        text: string,
        how: "enter" | "submit",
      ) {
        await inputOf(kit).fill(text);
        return act(kit, () =>
          how === "enter"
            ? inputOf(kit).press("Enter")
            : submitButton(kit).click(),
        );
      }
      async function clickShortcut(kit: Kit, name: string) {
        return act(kit, () => shortcut(kit, name).click());
      }
      async function expectNote(kit: Kit, text: string, label: string) {
        await waitFor(
          async () => {
            const note = noteOf(kit);
            return (
              (await note.count()) > 0 &&
              (await note.first().innerText()) === text
            );
          },
          label + " 提示: " + text,
        );
      }
      async function expectPendingTarget(
        kit: Kit,
        lines: string[],
        label: string,
      ) {
        const card = confirmCard(kit);
        await waitFor(
          async () => (await card.count()) > 0,
          "待确认卡片 " + label,
        );
        const target = card.locator("ul.rooms-report-target");
        await waitFor(
          async () => {
            if ((await target.count()) === 0) return false;
            const text = await target.first().innerText();
            return lines.every((line) => text.includes(line));
          },
          "待确认目标 " + label + " " + lines.join("|"),
        );
        const items = card.locator("ul.rooms-report-checklist li");
        assert.equal(await items.count(), 6, "核对清单 6 项: " + label);
        for (let index = 0; index < 6; index++)
          assert.equal(
            await items.nth(index).getAttribute("data-ok"),
            "true",
            "核对清单应全部通过: " + label + " #" + index,
          );
        return card;
      }
      async function confirmByUi(kit: Kit, label: string) {
        const card = await expectPendingTarget(kit, [], label);
        const button = buttonOf(kit, "确认");
        assert.equal(
          await button.isDisabled(),
          true,
          "未勾选不可确认: " + label,
        );
        assert.equal(
          await checkboxOf(kit).isChecked(),
          false,
          "默认未勾选: " + label,
        );
        await checkboxOf(kit).check();
        await waitFor(
          async () => await button.isEnabled(),
          "勾选后可确认: " + label,
          20,
        );
        await waitFor(
          async () =>
            !(await checkboxOf(kit).isDisabled()) &&
            (await checkboxOf(kit).isChecked()),
          "勾选状态生效: " + label,
          20,
        );
        const done = await act(kit, () => button.click());
        assert.equal(done.status, 200, "确认应 200: " + label);
        assert.equal(done.code, "confirmed", "确认应 confirmed: " + label);
        await expectNote(kit, reportResultNotices.confirmed, label);
        await waitFor(
          async () => (await confirmCard(kit).count()) === 0,
          "确认后卡片消失: " + label,
        );
        return done;
      }
      async function expectOwner(
        kit: Kit,
        mode: string,
        trigger: string,
        version: number,
        status: string,
        outbound: string,
      ) {
        const art = ownerCard(kit);
        await waitFor(
          async () => {
            if ((await art.count()) === 0) return false;
            const row = art.locator(".rooms-row").first();
            if ((await row.count()) === 0) return false;
            const text = await row.innerText();
            return (
              text.includes("本人约定") &&
              text.includes("模式：" + reportModeLabels[mode]) &&
              text.includes("受众：飞书群") &&
              text.includes("触发：" + reportTriggerLabels[trigger]) &&
              text.includes("版本 v" + version) &&
              text.includes("状态：进行中") &&
              /到期 \d/.test(text)
            );
          },
          "本人约定 " + mode + "/" + trigger + " v" + version,
        );
        await waitFor(async () => {
          const small = art.locator("small.rooms-report-status");
          return (
            (await small.count()) > 0 &&
            (await small.getAttribute("data-state")) === status
          );
        }, "投递状态 " + status);
        assert.equal(
          await art.locator("small.rooms-report-status").innerText(),
          deliveryStatusLabels[status as keyof typeof deliveryStatusLabels],
          "投递状态文案 " + status,
        );
        const effective = art.locator(".rooms-row", { hasText: "当前生效" });
        await waitFor(async () => {
          if ((await effective.count()) === 0) return false;
          const text = await effective.first().innerText();
          return (
            text.includes("受众 飞书群") && text.includes("外发 " + outbound)
          );
        }, "当前生效 外发 " + outbound);
      }
      async function expectAuthor(
        kit: Kit,
        mode: string,
        trigger: string,
        version: number,
      ) {
        const art = authorCard(kit);
        await waitFor(
          async () => {
            if ((await art.count()) === 0) return false;
            const row = art.locator(".rooms-row").first();
            if ((await row.count()) === 0) return false;
            const text = await row.innerText();
            return (
              text.includes("我参与的约定") &&
              text.includes("模式：" + reportModeLabels[mode]) &&
              text.includes("受众：飞书群") &&
              text.includes("触发：" + reportTriggerLabels[trigger]) &&
              text.includes("状态：进行中") &&
              text.includes("版本 v" + version) &&
              text.includes("我的作者上限：飞书群") &&
              text.includes("我的同意：已同意")
            );
          },
          "参与约定 " + mode + " v" + version,
        );
        const panel = panelOf(kit);
        const text = await panel.innerText();
        assert(!text.includes("本人约定"), "作者不得看到他人约定正文");
        assert(!text.includes("切换汇报只改"), "作者不得看到切换控件说明");
        assert.equal(
          await panel.locator(".rooms-report-switch").count(),
          0,
          "作者无切换控件",
        );
        assert.equal(
          await panel.locator('input[aria-label="汇报指令"]').count(),
          0,
          "作者无汇报指令输入框",
        );
        assert.equal(
          await panel.locator(".rooms-report-confirm").count(),
          0,
          "作者无待确认卡片",
        );
      }
      async function expectSnapshot(
        kit: Kit,
        round: number,
        policyVersion: number,
        phase: string,
      ) {
        const art = snapshotCard(kit);
        await waitFor(
          async () => {
            if ((await art.count()) === 0) return false;
            const text = await art.first().innerText();
            return (
              text.includes("阶段：" + phase) &&
              text.includes("第 " + round + " 轮") &&
              text.includes("版本 v1 / 策略 v" + policyVersion) &&
              /更新 \d/.test(text)
            );
          },
          "公开快照 " + phase + " 第 " + round + " 轮 策略 v" + policyVersion,
        );
      }
      async function expectObserver(
        kit: Kit,
        expected: {
          round: number;
          policyVersion: number;
          phase: string;
        } | null,
      ) {
        const panel = panelOf(kit);
        await waitFor(
          async () => (await panel.count()) > 0,
          "旁观者可见汇报区（仅公开内容）",
        );
        const text = await panel.innerText();
        for (const forbidden of [
          "本人约定",
          "我参与的约定",
          "当前生效",
          "汇报指令",
          "待确认变化",
          "我已核对以上变化",
          "我的作者上限",
          "切换汇报只改",
        ])
          assert(
            !text.includes(forbidden),
            "旁观者不得看到私有内容: " + forbidden,
          );
        assert.equal(
          await panel.locator("article.rooms-report-item").count(),
          0,
          "旁观者无约定卡片",
        );
        assert.equal(
          await panel.locator(".rooms-report-switch").count(),
          0,
          "旁观者无切换控件",
        );
        assert.equal(
          await panel.locator("small.rooms-report-status").count(),
          0,
          "旁观者无投递状态",
        );
        assert.equal(
          await panel.locator("input").count(),
          0,
          "旁观者无输入控件",
        );
        assert.equal(
          await panel.locator(".rooms-report-confirm").count(),
          0,
          "旁观者无待确认卡片",
        );
        assert.equal(
          await panel.locator("pre.rooms-report-text").count(),
          0,
          "旁观者只看到元数据，不展开正文",
        );
        if (expected === null) {
          await waitFor(
            async () => (await panel.innerText()).includes("暂无已公开内容"),
            "旁观者看到暂无公开内容",
          );
          assert.equal(
            await panel.locator("article.rooms-report-snapshot").count(),
            0,
          );
        } else {
          await expectSnapshot(
            kit,
            expected.round,
            expected.policyVersion,
            expected.phase,
          );
        }
      }
      // 写请求白名单：只允许登录/登出、应用既有的只读投影 RPC（POST /api/<op>，
      // 登录后首页与导航角标加载）与面板自己的汇报动作 POST。/requests 任何方法
      // 都为零；/summaries、/agents 只允许页面既有面板的只读轮询（GET），模型
      // 派发/请求类写调用为零；/rooms/<房>/reports* 只允许面板自己的读与动作。
      const checkNetwork = (kit: Kit, from: number, label: string) => {
        const slice = kit.requests.slice(from);
        let summaryReads = 0;
        for (const item of slice) {
          const path = item.path.split("?")[0];
          assert(
            !/\/requests$/.test(path),
            label + " 不得调用 /requests: " + item.method + " " + item.path,
          );
          if (path.includes("/summaries") || /\/agents$/.test(path)) {
            assert.equal(
              item.method,
              "GET",
              label + " 不得有模型派发写调用: " + item.method + " " + item.path,
            );
            summaryReads += 1;
          }
        }
        const writes = slice.filter((item) => item.method !== "GET");
        for (const item of writes) {
          const path = item.path.split("?")[0];
          assert(
            path === "/auth/demo" ||
              path === "/auth/logout" ||
              path.startsWith("/api/") ||
              path === "/rooms/" + uiRoom + "/reports/" + RUI,
            label + " 意外的写请求: " + item.method + " " + item.path,
          );
        }
        return { total: slice.length, writes: writes.length, summaryReads };
      };
      const expectRow = (
        expected: {
          mode: string;
          trigger: string;
          state?: string;
          policy_version: number;
        },
        label: string,
      ) =>
        reportRow(RUI).then((row) =>
          assert.deepEqual(
            row,
            {
              mode: expected.mode,
              audience: "group",
              trigger: expected.trigger,
              state: expected.state ?? "active",
              policy_version: expected.policy_version,
            },
            label,
          ),
        );
      const openPending = () =>
        sql(
          "SELECT id::text AS id,kind,base_version FROM room_report_pending WHERE tenant=$1 AND report=$2 AND state='pending'",
          tenant,
          RUI,
        );
      const changesAbove = async (version: number) =>
        (await changeRows(RUI)).filter((row) => Number(row.version) > version);
      const publicRows = () =>
        sql(
          "SELECT row_to_json(t)::text AS j FROM room_report_public t WHERE t.tenant=$1 AND t.report=$2 ORDER BY 1",
          tenant,
          RUI,
        );
      const roomState = () =>
        one(
          "SELECT state,revision,reopen_required FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          uiRoom,
        );
      const roomJobs = () =>
        sql(
          "SELECT row_to_json(t)::text AS j FROM room_job t WHERE t.tenant=$1 AND t.room=$2 ORDER BY 1",
          tenant,
          uiRoom,
        );

      const expectedText1 = renderReportText(
        { heading: "界面公开摘要一" },
        "progress",
      );
      const expectedText2 = renderReportText(
        { heading: "界面公开摘要二" },
        "terminal",
        "result",
      );

      // 目录保持新鲜（浏览器走查较长，避免把房间拖入「目录不新鲜」的 404）。
      keepFresh = setInterval(() => {
        void touchDirectory().catch(() => {});
      }, 5000);

      // ===== 1440：三视角 × review → final → milestone → live =====
      const devKit = await newKit(1440, 900);
      const qaKit = await newKit(1440, 900);
      const opsKit = await newKit(1440, 900);
      await signIn(devKit, "dev");
      await signIn(qaKit, "qa");
      await signIn(opsKit, "ops");
      await openUi(devKit);
      await openUi(qaKit);
      await openUi(opsKit);
      await expectOwner(
        devKit,
        "review",
        "on_result",
        2,
        "review",
        "先由本人审核",
      );
      await expectAuthor(qaKit, "review", "on_result", 2);
      await expectObserver(opsKit, null);
      assert.equal(
        await panelOf(opsKit).locator(".rooms-report-empty").count(),
        1,
        "旁观者空态文案",
      );

      // (1) 语序变化与歧义句：不误授权、零写请求。
      const posts0 = reportPosts(devKit).length;
      await inputOf(devKit).fill("群里先不发");
      await inputOf(devKit).press("Enter");
      await expectNote(
        devKit,
        reportSwitchPrompts.ambiguous_switch,
        "歧义句只问缺项",
      );
      await inputOf(devKit).fill("给我先看");
      await inputOf(devKit).press("Enter");
      await expectNote(devKit, reportSwitchHint, "倒装句不识别也不误授权");
      await devKit.page.waitForTimeout(400);
      assert.equal(reportPosts(devKit).length, posts0, "歧义/不识别句零写请求");
      await expectRow(
        { mode: "review", trigger: "on_result", policy_version: 2 },
        "歧义句不冻结不改版本",
      );
      assert.equal((await openPending()).length, 0, "歧义句不产生待确认");
      // 加字句（C01 widen）只产生待确认，确认前不扩大；「撤回方案」后零变更。
      const widenWord = await submitText(devKit, "可以直接发到群里吧", "enter");
      assert.equal(widenWord.status, 200);
      assert.equal(widenWord.code, "confirm_required");
      await expectPendingTarget(
        devKit,
        ["模式：实时进度", "受众：飞书群", "触发：完成时"],
        "加字 widen 待确认",
      );
      await expectRow(
        { mode: "review", trigger: "on_result", policy_version: 2 },
        "待确认前不扩大",
      );
      const pendingWiden = await openPending();
      assert.equal(pendingWiden.length, 1);
      assert.equal(pendingWiden[0].id, widenWord.planId);
      assert.equal(pendingWiden[0].kind, "widen_auto");
      const withdrawn = await act(devKit, () =>
        buttonOf(devKit, "撤回方案").click(),
      );
      assert.equal(withdrawn.status, 200);
      assert.equal(withdrawn.code, "withdrawn");
      await expectNote(devKit, reportResultNotices.withdrawn, "撤回方案");
      await waitFor(
        async () => (await confirmCard(devKit).count()) === 0,
        "撤回后卡片消失",
      );
      assert.equal((await openPending()).length, 0, "撤回后无待确认");
      await expectRow(
        { mode: "review", trigger: "on_result", policy_version: 2 },
        "撤回后不生效",
      );
      assert.equal((await changesAbove(2)).length, 0, "撤回不产生新版本变更");
      await expectOwner(
        devKit,
        "review",
        "on_result",
        2,
        "review",
        "先由本人审核",
      );

      // (2) final：回车提交「做完只发结果」→ 待确认 → 勾选 → 确认生效。
      const toFinal = await submitText(devKit, "做完只发结果", "enter");
      assert.equal(toFinal.status, 200);
      assert.equal(toFinal.code, "confirm_required");
      assert.deepEqual(toFinal.sent, {
        requestId: toFinal.sent.requestId,
        action: "update",
        expectedVersion: 2,
        mode: "final",
        trigger: "on_result",
      });
      assert.match(String(toFinal.sent.requestId), /^[A-Za-z0-9_-]{1,128}$/);
      await expectPendingTarget(
        devKit,
        ["模式：只发结果", "受众：飞书群", "触发：完成时"],
        "final 待确认",
      );
      await expectRow(
        { mode: "review", trigger: "on_result", policy_version: 2 },
        "确认前 final 不生效",
      );
      await expectAuthor(qaKit, "review", "on_result", 2);
      await expectObserver(opsKit, null);
      await confirmByUi(devKit, "final");
      await expectOwner(devKit, "final", "on_result", 3, "idle", "可自动外发");
      await expectAuthor(qaKit, "final", "on_result", 3);
      await expectObserver(opsKit, null);
      await expectRow(
        { mode: "final", trigger: "on_result", policy_version: 3 },
        "final 生效 v3",
      );

      // (3) milestone：快捷按钮「今天同步进度」→ 双标签同时确认只成功一次。
      const toMilestone = await clickShortcut(devKit, "今天同步进度");
      assert.equal(toMilestone.status, 200);
      assert.equal(toMilestone.code, "confirm_required");
      assert.deepEqual(toMilestone.sent, {
        requestId: toMilestone.sent.requestId,
        action: "update",
        expectedVersion: 3,
        mode: "milestone",
        trigger: "on_milestone",
      });
      await expectPendingTarget(
        devKit,
        ["模式：同步进度", "受众：飞书群", "触发：阶段完成时"],
        "milestone 待确认",
      );
      await expectRow(
        { mode: "final", trigger: "on_result", policy_version: 3 },
        "确认前 milestone 不生效",
      );
      const devTab2 = await newKit(1440, 900);
      await signIn(devTab2, "dev");
      await openUi(devTab2);
      await waitFor(
        async () => (await confirmCard(devTab2).count()) > 0,
        "第二标签待确认卡片",
      );
      await checkboxOf(devTab2).check();
      await checkboxOf(devKit).check();
      await waitFor(
        async () => await buttonOf(devKit, "确认").isEnabled(),
        "第一标签确认可点",
        20,
      );
      await waitFor(
        async () => await buttonOf(devTab2, "确认").isEnabled(),
        "第二标签确认可点",
        20,
      );
      const [raceA, raceB] = await Promise.all([
        act(devKit, () => buttonOf(devKit, "确认").click()),
        act(devTab2, () => buttonOf(devTab2, "确认").click()),
      ]);
      const race = [raceA, raceB].sort((a, b) => a.status - b.status);
      assert.deepEqual(
        race.map((item) => item.status),
        [200, 409],
        "双标签只成功一次: " + JSON.stringify([raceA, raceB]),
      );
      assert.equal(race[0].code, "confirmed");
      assert.equal(race[1].code, "no_pending");
      assert.notEqual(
        raceA.sent.requestId,
        raceB.sent.requestId,
        "两标签各自请求编号",
      );
      await expectRow(
        { mode: "milestone", trigger: "on_milestone", policy_version: 4 },
        "双标签确认只 +1 版本",
      );
      await expectOwner(
        devKit,
        "milestone",
        "on_milestone",
        4,
        "idle",
        "可自动外发",
      );
      await expectAuthor(qaKit, "milestone", "on_milestone", 4);
      await expectObserver(opsKit, null);
      await devTab2.context.close();

      // (4) live：输入加字 widen → Esc 取消（零请求）→ 同 requestId 重放 → 确认。
      const toLive = await submitText(devKit, "可以直接发群", "submit");
      assert.equal(toLive.status, 200);
      assert.equal(toLive.code, "confirm_required");
      assert.deepEqual(toLive.sent, {
        requestId: toLive.sent.requestId,
        action: "instruction",
        expectedVersion: 4,
        text: "可以直接发群",
      });
      await expectPendingTarget(
        devKit,
        ["模式：实时进度", "受众：飞书群", "触发：阶段完成时"],
        "live 待确认",
      );
      const postsBeforeEsc = reportPosts(devKit).length;
      await inputOf(devKit).press("Escape");
      await waitFor(
        async () => (await confirmCard(devKit).count()) === 0,
        "Esc 收起待确认卡片",
      );
      assert.equal(await inputOf(devKit).inputValue(), "", "Esc 清空输入");
      await devKit.page.waitForTimeout(400);
      assert.equal(reportPosts(devKit).length, postsBeforeEsc, "Esc 不发请求");
      await expectRow(
        { mode: "milestone", trigger: "on_milestone", policy_version: 4 },
        "Esc 不改版本",
      );
      assert.equal((await openPending()).length, 1, "Esc 不撤回服务端待确认");
      const liveReplay = await submitText(devKit, "可以直接发群", "enter");
      assert.equal(liveReplay.status, 200);
      assert.equal(liveReplay.code, "confirm_required");
      assert.equal(
        liveReplay.sent.requestId,
        toLive.sent.requestId,
        "同文本重放复用同一 requestId",
      );
      assert.equal(liveReplay.planId, toLive.planId, "重放返回同一待确认方案");
      assert.equal((await openPending()).length, 1, "重放不产生重复待确认");
      await expectRow(
        { mode: "milestone", trigger: "on_milestone", policy_version: 4 },
        "重放不改版本",
      );
      await expectPendingTarget(
        devKit,
        ["模式：实时进度", "受众：飞书群", "触发：阶段完成时"],
        "重放后待确认",
      );
      // 同 requestId 直接重放（模拟响应丢失后的客户端重试）：返回原结果、不重复生效。
      const replayDirect = await postWeb(
        "/rooms/" + uiRoom + "/reports/" + RUI,
        liveReplay.sent,
        devHeaders,
      );
      assert.equal(replayDirect.status, 200, replayDirect.raw);
      assert.equal(replayDirect.body.code, "confirm_required");
      assert.equal((await openPending()).length, 1);
      await expectRow(
        { mode: "milestone", trigger: "on_milestone", policy_version: 4 },
        "直接重放不改版本",
      );
      await confirmByUi(devKit, "live");
      await expectOwner(
        devKit,
        "live",
        "on_milestone",
        5,
        "idle",
        "可自动外发",
      );
      await expectAuthor(qaKit, "live", "on_milestone", 5);
      await expectObserver(opsKit, null);
      await expectRow(
        { mode: "live", trigger: "on_milestone", policy_version: 5 },
        "live 生效 v5",
      );

      // (5) 送达 → 最近公开内容、已送达状态、展开只读文本（与飞书同字）。
      const sub1 = await submitReport(devDevice, uiRoom, RUI, {
        sourceEventId: "ui-1",
        summary: { heading: "界面公开摘要一" },
      });
      assert.equal(sub1.code, "ok");
      assert.equal(sub1.receipt.state, "pending");
      await tick();
      assert(
        messages.some(
          (item) => item.chat === CHAT_UI && item.text === expectedText1,
        ),
        "假飞书应收到界面公开摘要一",
      );
      await expectOwner(
        devKit,
        "live",
        "on_milestone",
        5,
        "delivered",
        "可自动外发",
      );
      await expectSnapshot(devKit, 1, 5, "进度");
      await expectSnapshot(qaKit, 1, 5, "进度");
      await expectObserver(opsKit, {
        round: 1,
        policyVersion: 5,
        phase: "进度",
      });
      const postsBeforeExpand = reportPosts(devKit).length;
      const expand = panelOf(devKit)
        .locator(".rooms-report-public")
        .getByRole("button", { name: "查看最近公开内容", exact: true });
      assert.equal(await expand.getAttribute("aria-expanded"), "false");
      await expand.click();
      assert.equal(await expand.getAttribute("aria-expanded"), "true");
      const pre1 = panelOf(devKit).locator("pre.rooms-report-text");
      await pre1.waitFor();
      assert.equal(
        await pre1.textContent(),
        expectedText1,
        "展开文本与飞书同源同字",
      );
      await devKit.page.waitForTimeout(400);
      assert.equal(
        reportPosts(devKit).length,
        postsBeforeExpand,
        "展开只读不写",
      );
      checkNetwork(devKit, 0, "1440 dev");
      checkNetwork(qaKit, 0, "1440 qa");
      checkNetwork(opsKit, 0, "1440 ops");
      await shot(devKit.page, "docs/rooms-report-1440.png");
      console.log(
        "D1 1440：三视角×四模式、待确认竞态/重放/取消/语序、已送达与截图通过",
      );

      // ===== 375：三视角 × live → review → final → milestone → 停止/恢复 =====
      for (const kit of [devKit, qaKit, opsKit])
        await kit.page.setViewportSize({ width: 375, height: 812 });
      const reqMark = {
        dev: devKit.requests.length,
        qa: qaKit.requests.length,
        ops: opsKit.requests.length,
      };
      // 375 初始 live + 已送达 + 公开快照。
      await expectOwner(
        devKit,
        "live",
        "on_milestone",
        5,
        "delivered",
        "可自动外发",
      );
      await expectSnapshot(devKit, 1, 5, "进度");
      await expectAuthor(qaKit, "live", "on_milestone", 5);
      await expectSnapshot(qaKit, 1, 5, "进度");
      await expectObserver(opsKit, {
        round: 1,
        policyVersion: 5,
        phase: "进度",
      });
      const pre375 = panelOf(devKit).locator("pre.rooms-report-text");
      await pre375.waitFor();
      assert.equal(
        await pre375.textContent(),
        expectedText1,
        "375 展开文本同一只读快照",
      );
      await shot(devKit.page, "docs/rooms-report-375.png");

      // review：快捷按钮「先给我看」立即收紧。
      const toReview = await clickShortcut(devKit, "先给我看");
      assert.equal(toReview.status, 200);
      assert.equal(toReview.code, "review_required");
      assert.deepEqual(toReview.sent, {
        requestId: toReview.sent.requestId,
        action: "instruction",
        expectedVersion: 5,
        text: "先给我看",
      });
      await expectNote(devKit, reportResultNotices.review_required, "先给我看");
      await expectOwner(
        devKit,
        "review",
        "on_milestone",
        6,
        "review",
        "先由本人审核",
      );
      await expectAuthor(qaKit, "review", "on_milestone", 6);
      await expectObserver(opsKit, {
        round: 1,
        policyVersion: 5,
        phase: "进度",
      });
      await expectRow(
        { mode: "review", trigger: "on_milestone", policy_version: 6 },
        "review v6",
      );

      // final：输入「做完只发结果」+ 提交按钮 → 取消（零请求）→ 同 requestId 重放 → 确认。
      const toFinal2 = await submitText(devKit, "做完只发结果", "submit");
      assert.equal(toFinal2.status, 200);
      assert.equal(toFinal2.code, "confirm_required");
      assert.deepEqual(toFinal2.sent, {
        requestId: toFinal2.sent.requestId,
        action: "update",
        expectedVersion: 6,
        mode: "final",
        trigger: "on_result",
      });
      assert.deepEqual(
        Object.keys(toFinal2.sent).sort(),
        Object.keys(toFinal.sent).sort(),
        "回车与点击提交产生同一动作形状",
      );
      await expectPendingTarget(
        devKit,
        ["模式：只发结果", "受众：飞书群", "触发：完成时"],
        "375 final 待确认",
      );
      const postsBeforeCancel = reportPosts(devKit).length;
      await buttonOf(devKit, "取消").click();
      await waitFor(
        async () => (await confirmCard(devKit).count()) === 0,
        "取消后卡片收起",
      );
      assert.equal(await inputOf(devKit).inputValue(), "", "取消清空输入");
      await devKit.page.waitForTimeout(400);
      assert.equal(
        reportPosts(devKit).length,
        postsBeforeCancel,
        "取消不发请求",
      );
      await expectRow(
        { mode: "review", trigger: "on_milestone", policy_version: 6 },
        "取消不改版本",
      );
      assert.equal((await openPending()).length, 1, "取消不撤回服务端待确认");
      const finalReplay = await submitText(devKit, "做完只发结果", "enter");
      assert.equal(finalReplay.status, 200);
      assert.equal(finalReplay.code, "confirm_required");
      assert.equal(
        finalReplay.sent.requestId,
        toFinal2.sent.requestId,
        "同文本重放复用 requestId",
      );
      assert.equal(
        finalReplay.planId,
        toFinal2.planId,
        "重放返回同一待确认方案",
      );
      assert.equal((await openPending()).length, 1, "重放不重复建待确认");
      await confirmByUi(devKit, "375 final");
      await expectOwner(
        devKit,
        "final",
        "on_result",
        7,
        "delivered",
        "可自动外发",
      );
      await expectAuthor(qaKit, "final", "on_result", 7);
      await expectObserver(opsKit, {
        round: 1,
        policyVersion: 5,
        phase: "进度",
      });
      await expectRow(
        { mode: "final", trigger: "on_result", policy_version: 7 },
        "final v7",
      );

      // milestone：快捷按钮「今天同步进度」→ 确认。
      const toMilestone2 = await clickShortcut(devKit, "今天同步进度");
      assert.equal(toMilestone2.status, 200);
      assert.equal(toMilestone2.code, "confirm_required");
      await expectPendingTarget(
        devKit,
        ["模式：同步进度", "受众：飞书群", "触发：阶段完成时"],
        "375 milestone 待确认",
      );
      await confirmByUi(devKit, "375 milestone");
      await expectOwner(
        devKit,
        "milestone",
        "on_milestone",
        8,
        "delivered",
        "可自动外发",
      );
      await expectAuthor(qaKit, "milestone", "on_milestone", 8);
      await expectObserver(opsKit, {
        round: 1,
        policyVersion: 5,
        phase: "进度",
      });
      await expectRow(
        { mode: "milestone", trigger: "on_milestone", policy_version: 8 },
        "milestone v8",
      );

      // 关闭：快捷按钮「先别发了，继续做」→ 停止；房间/任务/公开快照不变。
      const beforeStop = {
        room: await roomState(),
        jobs: await roomJobs(),
        pub: await publicRows(),
      };
      const stopped = await clickShortcut(devKit, "先别发了，继续做");
      assert.equal(stopped.status, 200);
      assert.equal(stopped.code, "stopped");
      assert.deepEqual(stopped.sent, {
        requestId: stopped.sent.requestId,
        action: "stop",
      });
      await expectNote(devKit, reportResultNotices.stopped, "先别发了，继续做");
      await expectOwner(devKit, "off", "on_milestone", 9, "stopped", "已停止");
      await expectAuthor(qaKit, "off", "on_milestone", 9);
      await expectObserver(opsKit, {
        round: 1,
        policyVersion: 5,
        phase: "进度",
      });
      await expectRow(
        {
          mode: "off",
          trigger: "on_milestone",
          state: "active",
          policy_version: 9,
        },
        "停止 v9 且工作继续",
      );
      assert.deepEqual(
        await roomState(),
        beforeStop.room,
        "停发不改房间状态/版本",
      );
      assert.deepEqual(await roomJobs(), beforeStop.jobs, "停发不改任务");
      assert.deepEqual(
        await publicRows(),
        beforeStop.pub,
        "停发不改已公开快照（round/occurredAt 不变）",
      );

      // 恢复：再次「先给我看」→ review；快照不倒退。
      const backReview = await clickShortcut(devKit, "先给我看");
      assert.equal(backReview.status, 200);
      assert.equal(backReview.code, "review_required");
      await expectOwner(
        devKit,
        "review",
        "on_milestone",
        10,
        "review",
        "先由本人审核",
      );
      await expectAuthor(qaKit, "review", "on_milestone", 10);
      await expectObserver(opsKit, {
        round: 1,
        policyVersion: 5,
        phase: "进度",
      });
      await expectRow(
        { mode: "review", trigger: "on_milestone", policy_version: 10 },
        "恢复 review v10",
      );
      assert.deepEqual(await publicRows(), beforeStop.pub, "恢复时快照不倒退");
      assert.deepEqual(await roomState(), beforeStop.room, "恢复不改房间");

      // 确认恢复到可自动外发（milestone）后再次投递：round 递增、面板与飞书同源同值。
      const againMilestone = await clickShortcut(devKit, "今天同步进度");
      assert.equal(againMilestone.code, "confirm_required");
      await expectPendingTarget(
        devKit,
        ["模式：同步进度", "受众：飞书群", "触发：阶段完成时"],
        "恢复 milestone 待确认",
      );
      await confirmByUi(devKit, "恢复 milestone");
      await expectOwner(
        devKit,
        "milestone",
        "on_milestone",
        11,
        "delivered",
        "可自动外发",
      );
      // C02 的进度合并语义：同一约定每个受众只有首条进度走飞书，后续进度只进网页
      // 快照（channel=web 即时 delivered）；终态结果按固定模板经飞书外发并推进快照。
      const sub2 = await submitReport(devDevice, uiRoom, RUI, {
        sourceEventId: "ui-2",
        phase: "terminal",
        terminalBasis: "result",
        summary: { heading: "界面公开摘要二" },
      });
      assert.equal(sub2.code, "ok");
      assert.equal(sub2.receipt.state, "pending");
      await tick();
      assert(
        messages.some(
          (item) => item.chat === CHAT_UI && item.text === expectedText2,
        ),
        "假飞书应收到界面公开摘要二（结果）",
      );
      assert.equal(
        expectedText2,
        "【结果】\n界面公开摘要二",
        "终态结果固定模板",
      );
      await expectSnapshot(devKit, 2, 11, "结果");
      await expectSnapshot(qaKit, 2, 11, "结果");
      await expectObserver(opsKit, {
        round: 2,
        policyVersion: 11,
        phase: "结果",
      });
      const pre2 = panelOf(devKit).locator("pre.rooms-report-text");
      await waitFor(
        async () =>
          (await pre2.count()) > 0 &&
          (await pre2.textContent()) === expectedText2,
        "面板公开文本与飞书同值（第 2 轮）",
      );
      assert.equal(
        messages.filter(
          (item) => item.chat === CHAT_UI && item.text === expectedText2,
        ).length,
        1,
        "同一公开内容只发一次",
      );
      // 公开快照每个受众一行，round 为确认投递计数器：1 → 2，occurredAt 不提前。
      const snapshotRow = await one(
        "SELECT round,occurred_at::text AS occurred_at FROM room_report_public WHERE tenant=$1 AND report=$2",
        tenant,
        RUI,
      );
      assert.equal(Number(snapshotRow.round), 2, "round 递增 1→2");
      const occurredBefore = Date.parse(
        JSON.parse(beforeStop.pub[0].j).occurred_at,
      );
      assert(
        Date.parse(snapshotRow.occurred_at) >= occurredBefore,
        "occurredAt 不提前",
      );
      checkNetwork(devKit, reqMark.dev, "375 dev");
      checkNetwork(qaKit, reqMark.qa, "375 qa");
      checkNetwork(opsKit, reqMark.ops, "375 ops");
      await shot(devKit.page, "docs/rooms-report-375.png");
      console.log(
        "D4 375：三视角×四模式、停止与恢复快照不倒退、再投递与截图通过",
      );

      // 网页独立房间：不挂载「汇报」面板、零 /reports 请求、零群外发。
      const webRes = await raw("POST", "/rooms", devHeaders, {});
      assert.equal(webRes.status, 200, webRes.raw);
      const webRoomId = webRes.body.roomId as string;
      const msgsBeforeWeb = messages.length;
      const reqsBeforeWeb = devKit.requests.length;
      await devKit.page
        .locator(
          'select[aria-label="选择房间"] option[value="' + webRoomId + '"]',
        )
        .waitFor({ state: "attached" });
      await devKit.page
        .locator('select[aria-label="选择房间"]')
        .selectOption(webRoomId);
      await devKit.page.getByText("网页独立房间不连接飞书群").first().waitFor();
      await devKit.page.waitForTimeout(1200);
      assert.equal(
        await devKit.page.locator('section[aria-label="汇报"]').count(),
        0,
        "网页独立房间不挂载汇报面板",
      );
      assert.equal(
        await devKit.page.locator("section.rooms-report").count(),
        0,
      );
      assert.equal(
        devKit.requests
          .slice(reqsBeforeWeb)
          .filter((item) =>
            item.path.startsWith("/rooms/" + webRoomId + "/reports"),
          ).length,
        0,
        "网页房零 /reports 请求",
      );
      assert.equal(messages.length, msgsBeforeWeb, "网页房零群外发");
      await chooseRoom(devKit, uiRoom);
      await chooseTopic(devKit, uiTopic);
      await expectOwner(
        devKit,
        "milestone",
        "on_milestone",
        11,
        "delivered",
        "可自动外发",
      );

      // 撤权（面板 onRevoke）：/reports 返回 410 → onRevoke 清屏。
      const listPattern = new RegExp("/rooms/" + uiRoom + "/reports\\?");
      let forced410 = 0;
      await devKit.page.route(listPattern, (route) => {
        forced410 += 1;
        return route.fulfill({ status: 410, body: "" });
      });
      await waitFor(
        async () =>
          (await devKit.page.locator("section.rooms-report").count()) === 0 &&
          (await devKit.page
            .locator(".rooms-note[role=alert]")
            .filter({ hasText: "无权访问" })
            .count()) > 0,
        "面板 410 触发 onRevoke 清屏",
      );
      assert(forced410 >= 1, "应确实收到 410");
      assert.equal(
        await devKit.page.locator('nav[aria-label="话题"]').count(),
        0,
        "清屏后话题导航消失",
      );
      assert.equal(
        await devKit.page.locator("section.rooms-inbox").count(),
        0,
        "清屏后待办消失",
      );
      assert.equal(
        await devKit.page.locator('section[aria-label="汇报"]').count(),
        0,
      );
      await devKit.page.unroute(listPattern);
      await chooseRoom(devKit, uiRoom);
      await chooseTopic(devKit, uiTopic);
      await expectOwner(
        devKit,
        "milestone",
        "on_milestone",
        11,
        "delivered",
        "可自动外发",
      );

      // 切账号：退出 dev → 以 qa 登录 → 只看到本人参与视角，不留上一账号视图。
      // 375 窄屏下侧栏在抽屉里，先展开菜单再点退出登录。
      const menu = devKit.page.getByLabel("展开菜单");
      if (await menu.isVisible().catch(() => false)) await menu.click();
      await devKit.page.getByLabel("退出登录").click();
      await devKit.page
        .getByRole("button", { name: new RegExp(personName("qa")) })
        .waitFor();
      await devKit.page
        .getByRole("button", { name: new RegExp(personName("qa")) })
        .click();
      await devKit.page.locator(".compactHero h1").waitFor();
      await openUi(devKit);
      await expectAuthor(devKit, "milestone", "on_milestone", 11);
      assert.equal(
        await ownerCard(devKit).count(),
        0,
        "切账号后无上一账号约定",
      );
      const devLeft = await devKit.page.evaluate((roomId) => {
        const out: string[] = [];
        for (const store of [localStorage, sessionStorage]) {
          for (let index = 0; index < store.length; index++) {
            const key = store.key(index) ?? "";
            if (key.includes(":dev:") && key.includes(roomId)) out.push(key);
          }
        }
        return out;
      }, uiRoom);
      assert.deepEqual(devLeft, [], "切账号清除上一身份该房缓存");

      // 真实撤权：成员目录不再包含 qa → 页面经 accessLost 走 revoke 清屏。
      rosters[CHAT_UI] = ["dev", "ops"];
      await waitFor(
        async () =>
          (await devKit.page.locator("section.rooms-report").count()) === 0 &&
          (await devKit.page
            .locator(".rooms-note[role=alert]")
            .filter({ hasText: "无权访问" })
            .count()) > 0,
        "目录撤权清屏",
      );
      assert.equal(
        await devKit.page.locator('nav[aria-label="话题"]').count(),
        0,
      );
      assert.equal(await devKit.page.locator("section.rooms-inbox").count(), 0);
      const qaLeft = await devKit.page.evaluate((roomId) => {
        const out: string[] = [];
        for (const store of [localStorage, sessionStorage]) {
          for (let index = 0; index < store.length; index++) {
            const key = store.key(index) ?? "";
            if (key.includes(":qa:") && key.includes(roomId)) out.push(key);
          }
        }
        return out;
      }, uiRoom);
      assert.deepEqual(qaLeft, [], "撤权后该房缓存全部清除");
      delete rosters[CHAT_UI];

      for (const kit of kits) {
        if (kit.page.isClosed()) continue;
        assert.deepEqual(
          kit.errors,
          [],
          "页面脚本错误: " + kit.errors.join("; "),
        );
      }
      console.log("D 浏览器走查、三视角、四模式、白名单、撤权与切账号通过");
    }
  } finally {
    await bridge.stop();
  }
  console.log("room-report-ui A/B/C/D OK");
} finally {
  restoreEnv();
  if (keepFresh) clearInterval(keepFresh);
  if (browser) await browser.close().catch(() => {});
  if (app) await app.close().catch(() => {});
  await db.close().catch(() => {});
  pg.stop();
}
