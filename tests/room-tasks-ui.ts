import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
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
import { defaultTopicId } from "../packages/db/room-topics.ts";
import { application } from "../apps/server/http.ts";
import { hash } from "../packages/domain/model.ts";
import {
  roomTaskCodes,
  taskAction,
  taskCreate,
} from "../packages/domain/room-task.ts";
import {
  artifactCreate,
  artifactRefReasons,
} from "../packages/domain/room-artifact.ts";
import {
  artifactKindLabels,
  artifactRefErrorText,
  handoffLinkHref,
  resolveSubmittedVersion,
  suggestTaskTitle,
  taskActionLabels,
  taskActionsFor,
  taskBlockedReasonLabels,
  taskDependencyStateLabels,
  taskDraftPayload,
  taskErrorMessages,
  taskErrorText,
  taskGenericError,
  taskGroupLabels,
  taskGroupOf,
  taskGroupOrder,
  taskStateLabels,
  taskSubmitArtifactId,
  taskUiText,
} from "../apps/web/RoomTasksPanel.tsx";

// T05 (#137) 网页任务面板：分派、进度、交付版本与验收返工。
// A 离线纯函数：分组/操作矩阵/错误文案/外链判定/版本交叉核对/创建载荷/负控；
// B 隔离 PostgreSQL + 真实 Fastify 服务端 HTTP：权限、跨房、状态流转、成果版本、
//   依赖阻塞、上游替换、开关与暂存/过期/结束房间、固定通知与 outbox、幂等重放、
//   零 fetch 外呼与零 /duet/rpc；
// C 真实浏览器（playwright-core，真实构建产物 + 真实服务端）：1440/375 全流程、
//   独立身份、409 保草稿、外链显式打开、只读与撤权、失效来源、依赖反馈与截图。
// 全部为虚构 uid、文本与数据；不连接真实飞书、真实租户或真实设备。

const distIndex = fileURLToPath(new URL("../dist/index.html", import.meta.url));
if (!existsSync(distIndex))
  throw new Error(
    "Web bundle missing: run `npm run build` before room-tasks-ui",
  );
process.env.WB_SHARE_MODE ??= "strict";

const envKeys = [
  "WB_ROOM_ENABLED",
  "WB_ROOM_COLLAB_V1",
  "WB_ROOM_AGENTS_V2",
  "WB_ROOM_ARTIFACT_DOMAINS",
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
      else process.env[key] = saved[key]!;
    }
  }
}

// ========== A. 离线纯函数 ==========
{
  // A1 分组：8 状态映射 5 组，顺序固定，未知状态归入只读已完成组。
  assert.deepEqual(
    [...taskGroupOrder],
    ["waiting", "running", "reviewing", "blocked", "done"],
  );
  assert.deepEqual(
    Object.keys(taskGroupLabels).sort(),
    [...taskGroupOrder].sort(),
  );
  const groupCases: Record<string, string> = {
    proposed: "waiting",
    accepted: "waiting",
    running: "running",
    submitted: "reviewing",
    blocked: "blocked",
    accepted_done: "done",
    declined: "done",
    cancelled: "done",
  };
  assert.equal(Object.keys(groupCases).length, 8);
  for (const [state, group] of Object.entries(groupCases))
    assert.equal(taskGroupOf(state), group, "分组 " + state);
  assert.equal(taskGroupOf("mystery_future_state"), "done");
  assert.equal(taskStateLabels.proposed, "等待受派人本人接单");
  assert.equal(taskStateLabels.accepted, "已接单，待开工");
  assert.equal(taskStateLabels.accepted_done, "已验收");
  assert.equal(taskStateLabels.declined, "已拒绝");
  assert.equal(taskStateLabels.cancelled, "已取消");
  for (const reason of [
    "dependency",
    "revoked",
    "artifact_changed",
    "permission_changed",
  ])
    assert(taskBlockedReasonLabels[reason], "阻塞原因文案 " + reason);
  assert.deepEqual(Object.keys(taskDependencyStateLabels).sort(), [
    "blocked",
    "confirmed",
    "pinned",
  ]);
  assert.equal(artifactKindLabels.text, "纯文本");
  // A2 文案负控：任何固定文案都不得出现「已通过」「已核验」「verified」等假通过字样。
  const allCopy = JSON.stringify({
    group: taskGroupLabels,
    state: taskStateLabels,
    blocked: taskBlockedReasonLabels,
    action: taskActionLabels,
    kind: artifactKindLabels,
    dep: taskDependencyStateLabels,
    err: taskErrorMessages,
    ui: taskUiText,
    generic: taskGenericError,
  });
  assert(
    !/已通过|已核验|verified/.test(allCopy),
    "文案不得出现假通过/已核验字样",
  );
  assert(taskUiText.verification.includes("作者自述"));
  assert(taskUiText.verification.includes("服务未抓取或校验外部链接"));
  assert(taskUiText.staticNote.includes("不会启动"));
  assert(taskUiText.staticNote.includes("工具或模型"));
  assert(taskUiText.empty.includes("转任务"));
  assert(taskUiText.createdNotice("qa").includes("尚待 qa 本人确认接单"));
  assert(!taskUiText.proposedBanner("qa").includes("已启动"));

  // A3 操作矩阵：8 状态 × {发起人, 受派人, 验收人, 无关成员, 非相关房主} 全矩阵，
  // 旁听/已结束全部只读；host 不因身份多出任何代行按钮。
  const actors: Record<string, string> = {
    proposer: "dev",
    owner: "qa",
    reviewer: "ops",
    unrelated: "other",
    hostNonRelated: "lead",
  };
  const none = {
    proposer: [],
    owner: [],
    reviewer: [],
    unrelated: [],
    hostNonRelated: [],
  } as Record<string, string[]>;
  const expected: Record<string, Record<string, string[]>> = {
    proposed: { ...none, proposer: ["cancel"], owner: ["accept", "decline"] },
    accepted: { ...none, proposer: ["cancel"], owner: ["start"] },
    running: {
      ...none,
      proposer: ["cancel"],
      owner: ["new_artifact", "submit"],
    },
    submitted: {
      ...none,
      proposer: ["cancel"],
      reviewer: ["approve", "return"],
    },
    blocked: { ...none, proposer: ["cancel"] },
    accepted_done: { ...none },
    declined: { ...none },
    cancelled: { ...none },
  };
  for (const state of Object.keys(groupCases)) {
    const task = {
      state,
      proposerUid: "dev",
      ownerUid: "qa",
      reviewerUid: "ops",
    };
    for (const [role, uid] of Object.entries(actors)) {
      assert.deepEqual(
        taskActionsFor(task as never, uid),
        expected[state][role],
        `操作矩阵 ${state} × ${role}`,
      );
      assert.deepEqual(
        taskActionsFor(task as never, uid, { observer: true }),
        [],
        `旁听只读 ${state} × ${role}`,
      );
      assert.deepEqual(
        taskActionsFor(task as never, uid, { ended: true }),
        [],
        `已结束只读 ${state} × ${role}`,
      );
    }
  }
  assert.deepEqual(
    taskActionsFor({ state: "future_state" } as never, "qa"),
    [],
  );
  // 负控：host 不在角色里就没有任何按钮；owner 不会出现 reviewer 的验收按钮。
  assert.deepEqual(
    taskActionsFor(
      {
        state: "submitted",
        proposerUid: "lead",
        ownerUid: "qa",
        reviewerUid: "ops",
      } as never,
      "dev",
    ),
    [],
    "非相关 host 无代行按钮",
  );
  assert(
    !taskActionsFor(
      {
        state: "submitted",
        proposerUid: "dev",
        ownerUid: "qa",
        reviewerUid: "ops",
      } as never,
      "qa",
    ).includes("approve"),
  );
  for (const state of Object.keys(groupCases))
    for (const action of taskActionsFor(
      {
        state,
        proposerUid: "dev",
        ownerUid: "qa",
        reviewerUid: "ops",
      } as never,
      "dev",
    ))
      assert(
        !["resume", "revise", "approve", "return", "submit"].includes(action),
        "本单不提供 " + action,
      );

  // A4 错误文案：覆盖全部 roomTaskCodes 与未知 code；T04 新增码走通用文案。
  for (const code of roomTaskCodes) {
    const text = taskErrorText(code);
    assert(typeof text === "string" && text.length > 0, "错误文案 " + code);
    if (code in taskErrorMessages)
      assert.equal(text, taskErrorMessages[code], "错误文案 " + code);
    else assert.equal(text, taskGenericError, "未知/T04 码走通用 " + code);
  }
  for (const code of [
    "lease_expired",
    "lease_held",
    "agent_busy",
    "limit_reached",
    "device_mismatch",
  ])
    assert.equal(
      taskErrorText(code),
      taskGenericError,
      "T04 码不自定义文案 " + code,
    );
  assert.equal(taskErrorText("totally_unknown_code"), taskGenericError);
  assert.equal(taskErrorText(""), taskGenericError);
  const stale = taskErrorText("stale_revision", { version: 5 });
  assert(
    stale.includes("现为第 5 版") &&
      stale.includes("已重新读取") &&
      stale.includes("输入已保留"),
  );
  assert(taskErrorText("stale_revision").includes("已重新读取"));
  assert(
    taskErrorText("source_invalid", {
      reason: "source_topic_mismatch",
    }).includes("不属于当前话题"),
  );
  assert(
    taskErrorText("source_invalid", {
      reason: "source_not_delivered",
    }).includes("尚未投递确认"),
  );
  const refTexts = new Set<string>();
  for (const field of [
    "ownerUid",
    "reviewerUid",
    "agentId",
    "dependsOn",
    "topicId",
  ]) {
    const text = taskErrorText("reference_invalid", { field });
    assert.notEqual(
      text,
      taskErrorMessages.reference_invalid,
      "字段级文案 " + field,
    );
    refTexts.add(text);
  }
  assert.equal(refTexts.size, 5);
  assert.equal(
    taskErrorText("dependency_unmet"),
    "依赖任务尚未验收完成，暂不能开始",
  );
  assert(taskErrorText("denied").includes("房主不能代行"));
  for (const reason of artifactRefReasons) {
    const text = artifactRefErrorText("ref", reason);
    assert(
      text.length > 0 && text !== "交付引用不符合要求，请核对后重试。",
      reason,
    );
    assert.equal(
      taskErrorText("artifact_invalid", { field: "ref", reason }),
      text,
      reason,
    );
    assert(
      !/^https?:|verified/.test(text),
      "原因文案不得是链接或已核验 " + reason,
    );
  }
  assert.equal(
    artifactRefErrorText("ref", "unknown_reason"),
    "交付引用不符合要求，请核对后重试。",
  );

  // A5 外链判定：只有 handoff 存在、kind 为 link/repo 且 https 才返回 href。
  const handoff = { ref: "https://docs.example.test/r/1" };
  assert.equal(
    handoffLinkHref("link", handoff),
    "https://docs.example.test/r/1",
  );
  assert.equal(
    handoffLinkHref("repo", handoff),
    "https://docs.example.test/r/1",
  );
  assert.equal(handoffLinkHref("text", handoff), undefined);
  assert.equal(
    handoffLinkHref("link", { ref: "http://docs.example.test/r/1" }),
    undefined,
  );
  assert.equal(
    handoffLinkHref("link", { ref: "javascript:alert(1)" }),
    undefined,
  );
  assert.equal(handoffLinkHref("link", { ref: "/local/path" }), undefined);
  assert.equal(handoffLinkHref("link", undefined), undefined);
  assert.equal(handoffLinkHref("link", {}), undefined);
  assert.equal(
    handoffLinkHref("repo", { ref: "https://code.example.test/o/r" }),
    "https://code.example.test/o/r",
  );

  // A6 当前提交版本交叉核对：events 最近 submit 与 submittedArtifactId/current 一致才返回，否则不猜。
  const submitEvent = (version: number, artifactId: string) => ({
    version,
    action: "submit",
    actorUid: "qa",
    fromState: "running",
    toState: "submitted",
    attemptId: "att-1",
    attemptNo: 1,
    artifactId,
    artifactVersion: version,
    atMs: 1,
  });
  const artifact = (artifactId: string, version: number, current: boolean) => ({
    artifactId,
    version,
    kind: "text",
    attemptId: "att-1",
    authorUid: "qa",
    createdAtMs: 1,
    current,
    approved: false,
    verification: "author_attested" as const,
  });
  const submitted = (over: Record<string, unknown> = {}) =>
    ({
      state: "submitted",
      submittedArtifactId: "A2",
      events: [
        {
          version: 1,
          action: "create",
          actorUid: "dev",
          fromState: null,
          toState: "proposed",
          atMs: 1,
        },
        submitEvent(1, "A1"),
        submitEvent(2, "A2"),
      ],
      ...over,
    }) as never;
  assert.equal(
    resolveSubmittedVersion(submitted(), [
      artifact("A1", 1, false),
      artifact("A2", 2, true),
    ]),
    2,
  );
  assert.equal(
    resolveSubmittedVersion(
      submitted({ submittedArtifactId: "A1", events: [submitEvent(1, "A1")] }),
      [artifact("A1", 1, true), artifact("A2", 2, false)],
    ),
    1,
  );
  // 缺失任一环都不得猜版本、不得默认第 1 版。
  assert.equal(resolveSubmittedVersion(submitted(), undefined), undefined);
  assert.equal(resolveSubmittedVersion(submitted(), []), undefined);
  assert.equal(
    resolveSubmittedVersion(submitted(), [artifact("A1", 1, true)]),
    undefined,
  );
  assert.equal(
    resolveSubmittedVersion(submitted(), [artifact("A2", 2, false)]),
    undefined,
  );
  assert.equal(
    resolveSubmittedVersion(submitted(), [
      artifact("A1", 1, false),
      artifact("A2", 1, true),
    ]),
    undefined,
  );
  assert.equal(
    resolveSubmittedVersion(submitted({ submittedArtifactId: null }), [
      artifact("A2", 2, true),
    ]),
    undefined,
  );
  assert.equal(
    resolveSubmittedVersion(
      submitted({ events: [submitEvent(2, "A2")], submittedArtifactId: "A1" }),
      [artifact("A1", 2, true)],
    ),
    undefined,
    "事件与提交成果 id 不一致不猜",
  );
  assert.equal(
    resolveSubmittedVersion(submitted({ state: "running" }), [
      artifact("A2", 2, true),
    ]),
    undefined,
  );
  assert.equal(
    resolveSubmittedVersion(submitted({ events: [] }), [
      artifact("A2", 2, true),
    ]),
    undefined,
  );
  assert.equal(
    resolveSubmittedVersion(
      submitted({
        events: [{ ...submitEvent(2, "A2"), artifactVersion: undefined }],
      }),
      [artifact("A2", 2, true)],
    ),
    undefined,
  );

  // A7 待提交成果选择：只取本 attempt 的服务端成果；无可用成果不猜。
  assert.deepEqual(
    taskSubmitArtifactId({ state: "running", attemptId: "att-1" } as never, [
      artifact("A0", 1, false),
      artifact("A1", 2, true),
      { ...artifact("AX", 9, true), attemptId: "att-old" },
    ]),
    { artifactId: "A1", version: 2 },
  );
  assert.deepEqual(
    taskSubmitArtifactId(
      { state: "running", attemptId: "att-2" } as never,
      undefined,
      {
        artifactId: "L1",
        version: 3,
        attemptId: "att-2",
      },
    ),
    { artifactId: "L1", version: 3 },
  );
  assert.equal(
    taskSubmitArtifactId(
      { state: "running", attemptId: "att-2" } as never,
      undefined,
      {
        artifactId: "L1",
        version: 3,
        attemptId: "att-old",
      },
    ),
    undefined,
  );
  assert.equal(
    taskSubmitArtifactId(
      { state: "running", attemptId: "att-2" } as never,
      undefined,
    ),
    undefined,
  );
  assert.equal(
    taskSubmitArtifactId({ state: "submitted", attemptId: "att-1" } as never, [
      artifact("A1", 1, true),
    ]),
    undefined,
  );

  // A8 转任务草稿 → 严格 taskCreate 载荷。
  const topic = randomUUID();
  const draftBase = {
    topicId: topic,
    sourceSeq: 3,
    title: "",
    objective: "第一行目标\n第二行细节",
    acceptance: "可复验条件",
    ownerUid: "qa",
    reviewerUid: "ops",
    agentId: "",
    dependsOn: [] as string[],
  };
  const okDraft = taskDraftPayload(draftBase, "req-1");
  assert.equal(okDraft.ok, true);
  if (okDraft.ok) {
    assert.deepEqual(Object.keys(okDraft.payload).sort(), [
      "acceptance",
      "expectedVersion",
      "objective",
      "ownerUid",
      "requestId",
      "reviewerUid",
      "sourceSeq",
      "title",
      "topicId",
    ]);
    assert.equal(okDraft.payload.expectedVersion, 0);
    assert.equal(okDraft.payload.requestId, "req-1");
    assert.equal(okDraft.payload.title, "第一行目标");
    assert.equal(okDraft.payload.objective, "第一行目标\n第二行细节");
    assert(!("agentId" in okDraft.payload), "空 agentId 省略");
    assert(!("dependsOn" in okDraft.payload), "空 dependsOn 省略");
    assert(
      taskCreate.safeParse(okDraft.payload).success,
      "载荷须通过严格 taskCreate",
    );
    // 负控：未知键被严格 schema 拒绝；owner===reviewer 被 schema refine 拒绝。
    assert.equal(
      taskCreate.safeParse({ ...okDraft.payload, extraKey: 1 }).success,
      false,
    );
    assert.equal(
      taskCreate.safeParse({ ...okDraft.payload, reviewerUid: "qa" }).success,
      false,
    );
  }
  const depIds = Array.from({ length: 12 }, () => randomUUID());
  const agentId = randomUUID();
  const richDraft = taskDraftPayload(
    {
      ...draftBase,
      title: "自定义标题",
      agentId,
      dependsOn: [depIds[0], depIds[1], depIds[0], ...depIds.slice(2)],
    },
    "req-2",
  );
  assert.equal(richDraft.ok, true);
  if (richDraft.ok) {
    assert.equal(richDraft.payload.title, "自定义标题");
    assert.equal(richDraft.payload.agentId, agentId);
    assert.equal(richDraft.payload.dependsOn?.length, 8);
    assert.equal(new Set(richDraft.payload.dependsOn).size, 8);
    assert(taskCreate.safeParse(richDraft.payload).success);
  }
  const conflict = taskDraftPayload(
    { ...draftBase, reviewerUid: "qa" },
    "req-3",
  );
  assert.equal(conflict.ok, false);
  if (!conflict.ok)
    assert.equal(conflict.problem, taskUiText.ownerReviewerConflict);
  for (const bad of [
    { topicId: "" },
    { topicId: "not-a-uuid" },
    { sourceSeq: 0 },
    { sourceSeq: Number.NaN },
    { objective: "   " },
    { acceptance: "" },
    { title: "标".repeat(121) },
    { objective: "目".repeat(2001) },
    { acceptance: "验".repeat(2001) },
    { ownerUid: "" },
    { reviewerUid: " " },
  ]) {
    const out = taskDraftPayload({ ...draftBase, ...bad }, "req-4");
    assert.equal(out.ok, false, "非法草稿须拒绝: " + JSON.stringify(bad));
  }
  assert.equal(suggestTaskTitle("\n  \n首行\n次行"), "首行");
  assert.equal(Array.from(suggestTaskTitle("字".repeat(200))).length, 120);
  console.log("A 离线纯函数、操作矩阵、文案与外链判定通过");
}

// ========== 隔离 PostgreSQL 集群与真实服务端 ==========
const tenant = "fixture";
const tenantKey = "sample";
const pg = await cluster("test-tasks-ui-" + randomUUID());
let app: Awaited<ReturnType<typeof application>> | undefined;
let browser: Browser | undefined;
const db = new Store(await pg.database("wb_room_tasks_ui"), tenant);
try {
  await db.migrate();
  await db.migrate();
  const state = demoState();
  state.policies.system.lastSync = Date.now();
  await db.init(state);
  process.env.WB_ROOM_ENABLED = "true";
  process.env.WB_ROOM_COLLAB_V1 = "true";
  delete process.env.WB_ROOM_AGENTS_V2;
  delete process.env.WB_ROOM_ARTIFACT_DOMAINS;

  const sql = async (query: string, ...args: unknown[]) =>
    (await db.pool.query(query, args)).rows as Record<string, any>[];
  const one = async (query: string, ...args: unknown[]) =>
    (await sql(query, ...args))[0];
  const queue = new RoomQueue(db, tenantKey);
  const rosters: Record<string, string[]> = {
    oc_a: ["dev", "qa", "ops", "lead", "analyst", "new"],
    oc_b: ["dev", "qa", "other", "new"],
    oc_c: ["dev", "qa", "ops"],
    oc_ui4: ["dev", "qa", "ops", "lead", "new"],
    oc_ui3: ["dev", "qa", "ops"],
  };
  const originUrl = new URL("http://127.0.0.1:" + (await port()));
  const origin = originUrl.origin;
  const hostHeader = originUrl.host;
  const server = await application({
    db,
    origin,
    demo: true,
    roomSource: {
      tenantKey,
      listMembers: async (chat) => rosters[chat] ?? [],
    },
  });
  app = server;
  await server.listen({ host: "127.0.0.1", port: Number(originUrl.port) });

  const touchDirectory = () =>
    sql(
      "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($1::bigint)) WHERE tenant=$2 AND kind='policies' AND id='system'",
      Date.now(),
      tenant,
    );
  async function send(text: string, senderId = "dev", chat = "oc_a") {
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
        { tenantKey, chatId: chat, uids: [...(rosters[chat] ?? [])] },
      ),
    );
  }
  async function raw(
    method: "GET" | "POST",
    url: string,
    headers: Record<string, string>,
    payload?: object,
  ) {
    return server.inject({
      method,
      url,
      headers,
      ...(payload !== undefined ? { payload } : {}),
    });
  }
  async function call(
    method: "GET" | "POST",
    url: string,
    headers: Record<string, string>,
    payload?: object,
  ) {
    await touchDirectory();
    return raw(method, url, headers, payload);
  }
  async function login(uid: string) {
    await touchDirectory();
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
  const devH = await login("dev");
  const qaH = await login("qa");
  const opsH = await login("ops");
  const leadH = await login("lead");
  const analystH = await login("analyst");
  const otherH = await login("other");
  const newH = await login("new");

  async function manage(
    roomId: string,
    payload: object,
    headers: Record<string, string>,
  ) {
    const res = await call(
      "POST",
      "/rooms/" + roomId + "/members",
      headers,
      payload,
    );
    assert.equal(res.statusCode, 200, res.body);
    return res.json() as Record<string, any>;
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
    return roomId;
  }
  const deliverRoom = (roomId: string) =>
    sql(
      "UPDATE room_outbox SET state='delivered',needs_check=false WHERE tenant=$1 AND room=$2",
      tenant,
      roomId,
    );
  const deliveredSeqs = async (roomId: string, topicId: string) =>
    (
      await sql(
        `SELECT e.seq FROM room_event e LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
          WHERE e.tenant=$1 AND e.room=$2 AND e.topic_id=$3 AND coalesce(o.state,'delivered')='delivered' ORDER BY e.seq`,
        tenant,
        roomId,
        topicId,
      )
    ).map((row) => Number((row as { seq: number | string }).seq));
  async function device(uid: string) {
    const token = "xd_" + randomBytes(32).toString("base64url");
    const id = randomBytes(16).toString("hex");
    await sql(
      "INSERT INTO duet_device(tenant,id,token_hash,pub,uid,epoch,expires) VALUES($1,$2,$3,'fake',$4,1,now()+interval '1 hour')",
      tenant,
      id,
      hash(token),
      uid,
    );
    return { id, token };
  }
  async function rpcFor(d: { token: string }, payload: object, status = 200) {
    await touchDirectory();
    const res = await raw(
      "POST",
      "/duet/rpc",
      { host: hostHeader, authorization: "Bearer " + d.token },
      payload,
    );
    assert.equal(res.statusCode, status, res.body);
    return res.json() as Record<string, any>;
  }
  const parsed = (res: { body: string }) =>
    res.body ? JSON.parse(res.body) : "";
  const expectEmpty = (
    res: { statusCode: number; body: string },
    status: number,
    label: string,
  ) => {
    assert.equal(res.statusCode, status, label + " status " + res.body);
    assert.equal(res.body, "", label + " 应为空体");
  };

  // ========== B. 隔离 PostgreSQL + 真实 Fastify 服务端 ==========
  let fetchCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((..._args: Parameters<typeof fetch>) => {
    fetchCalls += 1;
    throw new Error("fetch forbidden in task panel flow");
  }) as typeof fetch;
  try {
    // 房间 A：dev 房主/发起人，qa 成员/受派人，ops 成员/验收人，lead 旁听，analyst 待接受邀请。
    const roomA = await newRoom("oc_a", ["qa"]);
    await manage(roomA, { action: "invite", uid: "ops", role: "member" }, devH);
    await manage(roomA, { action: "accept" }, opsH);
    await manage(
      roomA,
      { action: "invite", uid: "lead", role: "observer" },
      devH,
    );
    await manage(roomA, { action: "accept" }, leadH);
    await manage(
      roomA,
      { action: "invite", uid: "analyst", role: "member" },
      devH,
    );
    await deliverRoom(roomA);
    const topicA = defaultTopicId(tenant, roomA);
    const seqsA = await deliveredSeqs(roomA, topicA);
    assert(seqsA.length >= 2, "房间 A 需要多个已投递公开事件");
    // 未投递事件：用于 source_not_delivered。
    await send("尚未投递的虚构消息", "dev", "oc_a");
    const pendingSeqRow = await one(
      `SELECT e.seq FROM room_event e JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
        WHERE e.tenant=$1 AND e.room=$2 AND o.state='pending' ORDER BY e.seq DESC LIMIT 1`,
      tenant,
      roomA,
    );
    assert(pendingSeqRow, "需要一条待投递事件");
    const pendingSeq = Number(pendingSeqRow.seq);
    // 房间 A 第二话题（无事件）用于 source_topic_mismatch 与引用校验。
    const topicA2 = randomUUID();
    await sql(
      "INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires) SELECT tenant,id,$3,'虚构话题二',owner,1,'active',NULL,expires FROM room WHERE tenant=$1 AND id=$2",
      tenant,
      roomA,
      topicA2,
    );

    // 房间 B：跨房引用、暂停/过期/结束。
    const roomB = await newRoom("oc_b", ["qa"]);
    await manage(
      roomB,
      { action: "invite", uid: "other", role: "member" },
      devH,
    );
    await manage(roomB, { action: "accept" }, otherH);
    await deliverRoom(roomB);
    const topicB = defaultTopicId(tenant, roomB);
    const seqsB = await deliveredSeqs(roomB, topicB);
    assert(seqsB.length >= 1);

    // qa 的 v2 Agent 绑定（只作指派信息，不触发任何执行）。
    const devDevice = await device("dev");
    void devDevice;
    const qaDevice = await device("qa");
    const boundAgent = await rpcFor(qaDevice, {
      op: "room_agent_bind",
      roomId: roomA,
      agentsV2: true,
      alias: "C",
      roleText: "虚构执行角色",
      consent: true,
      mode: "review",
      collabV1: true,
    });
    const qaAgentId = boundAgent.agentId as string;
    assert(qaAgentId);
    let rpcCalls = 1;

    const tasksPath = (rid: string) => "/rooms/" + rid + "/tasks";
    const actPath = (rid: string, taskId: string) =>
      tasksPath(rid) + "/" + taskId + "/actions";
    const artPath = (rid: string, taskId: string) =>
      tasksPath(rid) + "/" + taskId + "/artifacts";
    const reqId = (prefix: string) => prefix + "-" + randomUUID();
    const createBody = (
      rid: string | null,
      topicId: string,
      sourceSeq: number,
      over: Record<string, unknown> = {},
    ) => ({
      requestId: reqId("create"),
      expectedVersion: 0,
      topicId,
      sourceSeq,
      title: "虚构任务：核对虚构示例并交付清单",
      objective: "虚构目标：核对虚构示例并给出清单。",
      acceptance: "虚构验收：清单覆盖三项虚构内容并注明来源。",
      ownerUid: "qa",
      reviewerUid: "ops",
      ...over,
    });
    async function createTask(
      rid: string,
      headers: Record<string, string>,
      body: object,
      status = 200,
    ) {
      const res = await call("POST", tasksPath(rid), headers, body);
      assert.equal(res.statusCode, status, "create " + res.body);
      return parsed(res) as Record<string, any>;
    }
    async function actTask(
      rid: string,
      taskId: string,
      headers: Record<string, string>,
      body: object,
      status = 200,
    ) {
      const res = await call("POST", actPath(rid, taskId), headers, body);
      assert.equal(
        res.statusCode,
        status,
        "act " + JSON.stringify(body) + " → " + res.body,
      );
      return parsed(res) as Record<string, any>;
    }
    const actionBody = (
      action: string,
      expectedVersion: number,
      extra: Record<string, unknown> = {},
    ) => ({
      requestId: reqId(action),
      action,
      expectedVersion,
      ...extra,
    });
    async function listTasks(
      rid: string,
      headers: Record<string, string>,
      status = 200,
    ) {
      const res = await call("GET", tasksPath(rid), headers);
      assert.equal(res.statusCode, status, "list " + res.body);
      return parsed(res) as Record<string, any>;
    }
    async function artifactCreateCall(
      rid: string,
      taskId: string,
      headers: Record<string, string>,
      body: object,
      status = 200,
    ) {
      const res = await call("POST", artPath(rid, taskId), headers, body);
      assert.equal(res.statusCode, status, "artifact " + res.body);
      return parsed(res) as Record<string, any>;
    }
    async function listArtifacts(
      rid: string,
      taskId: string,
      headers: Record<string, string>,
      status = 200,
    ) {
      const res = await call("GET", artPath(rid, taskId), headers);
      assert.equal(res.statusCode, status, "artifacts " + res.body);
      return parsed(res) as Record<string, any>;
    }
    const artifactBody = (
      expectedVersion: number,
      attemptId: string,
      over: Record<string, unknown> = {},
    ) => ({
      requestId: reqId("artifact"),
      expectedVersion,
      attemptId,
      kind: "text",
      ref: "虚构成果说明：三项虚构核对完成",
      summary: "虚构摘要：交付虚构清单与三项核对结果",
      verify: "虚构验证：隔离环境重跑虚构核对脚本",
      limits: "虚构限制：只适用于虚构样例，不外推到真实数据",
      ...over,
    });
    const statusEvents = async (rid: string) =>
      sql(
        `SELECT e.seq, e.text, e.actor, e.kind, o.category, o.channel, o.state, o.remote_id
           FROM room_event e LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
          WHERE e.tenant=$1 AND e.room=$2 AND e.kind='status' ORDER BY e.seq`,
        tenant,
        rid,
      );
    const outboxCount = async (rid: string) =>
      Number(
        (
          await one(
            "SELECT count(*)::int AS c FROM room_outbox WHERE tenant=$1 AND room=$2",
            tenant,
            rid,
          )
        ).c,
      );
    const eventCount = async (rid: string) =>
      Number(
        (
          await one(
            "SELECT count(*)::int AS c FROM room_event WHERE tenant=$1 AND room=$2",
            tenant,
            rid,
          )
        ).c,
      );
    const taskRow = async (taskId: string) =>
      one(
        `SELECT state, version, attempt_no, attempt_id::text AS attempt_id, blocked_reason,
                submitted_artifact_id::text AS submitted_artifact_id, approved_artifact_id::text AS approved_artifact_id
           FROM room_task WHERE tenant=$1 AND id=$2`,
        tenant,
        taskId,
      );

    // ---------- B1. 开关关闭：6 条路由全部 404 空体 ----------
    await withEnv({ WB_ROOM_COLLAB_V1: "false" }, async () => {
      const draft = createBody(roomA, topicA, seqsA[0]);
      expectEmpty(
        await call("GET", tasksPath(roomA), devH),
        404,
        "关闭 GET tasks",
      );
      expectEmpty(
        await call("POST", tasksPath(roomA), devH, draft),
        404,
        "关闭 POST tasks",
      );
      expectEmpty(
        await call(
          "POST",
          actPath(roomA, randomUUID()),
          qaH,
          actionBody("accept", 1),
        ),
        404,
        "关闭 POST actions",
      );
      expectEmpty(
        await call("GET", artPath(roomA, randomUUID()), qaH),
        404,
        "关闭 GET artifacts",
      );
      expectEmpty(
        await call(
          "POST",
          artPath(roomA, randomUUID()),
          qaH,
          artifactBody(1, randomUUID()),
        ),
        404,
        "关闭 POST artifacts",
      );
      expectEmpty(
        await call(
          "POST",
          artPath(roomA, randomUUID()) + "/" + randomUUID() + "/share",
          opsH,
          { requestId: reqId("s"), expectedVersion: 1, confirm: true },
        ),
        404,
        "关闭 share",
      );
    });
    console.log("B1 开关关闭 404 空体通过");

    // ---------- B2. 权限、旁听、未接受邀请、非成员 ----------
    {
      const observerList = await listTasks(roomA, leadH);
      assert.deepEqual(observerList.tasks, []);
      const observerCreate = await createTask(
        roomA,
        leadH,
        createBody(roomA, topicA, seqsA[0]),
        409,
      );
      assert.equal(observerCreate.code, "denied");
      expectEmpty(
        await call("GET", tasksPath(roomA), analystH),
        404,
        "未接受邀请 GET 404",
      );
      expectEmpty(
        await call(
          "POST",
          tasksPath(roomA),
          analystH,
          createBody(roomA, topicA, seqsA[0]),
        ),
        404,
        "未接受邀请 POST 404",
      );
      expectEmpty(
        await call("GET", tasksPath(roomA), otherH),
        404,
        "非成员 GET 404",
      );
      expectEmpty(
        await call(
          "POST",
          tasksPath(roomA),
          otherH,
          createBody(roomA, topicA, seqsA[0]),
        ),
        404,
        "非成员 POST 404",
      );
      // 畸形请求：多余键 400、受派人=验收人 400、未知 action 400、taskId 非 UUID 404 空体。
      expectEmpty(
        await raw("POST", tasksPath(roomA), devH, {
          ...createBody(roomA, topicA, seqsA[0]),
          extraKey: 1,
        }),
        400,
        "create 未知键 400",
      );
      expectEmpty(
        await raw(
          "POST",
          tasksPath(roomA),
          devH,
          createBody(roomA, topicA, seqsA[0], { reviewerUid: "qa" }),
        ),
        400,
        "owner=reviewer 400",
      );
      expectEmpty(
        await raw(
          "POST",
          tasksPath(roomA) + "/not-a-uuid/actions",
          qaH,
          actionBody("accept", 1),
        ),
        404,
        "非 UUID taskId 404",
      );
      expectEmpty(
        await raw("GET", tasksPath(roomA) + "?unknown=1", devH),
        400,
        "tasks 未知 query 400",
      );
    }
    console.log("B2 权限、只读与畸形请求通过");

    // ---------- B3. 引用校验与跨房 ----------
    {
      const ownerBad = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA, seqsA[0], { ownerUid: "other" }),
        409,
      );
      assert.equal(ownerBad.code, "reference_invalid");
      assert.equal(ownerBad.field, "ownerUid");
      const reviewerBad = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA, seqsA[0], { reviewerUid: "nobody" }),
        409,
      );
      assert.equal(reviewerBad.code, "reference_invalid");
      assert.equal(reviewerBad.field, "reviewerUid");
      const agentBad = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA, seqsA[0], { agentId: randomUUID() }),
        409,
      );
      assert.equal(agentBad.code, "reference_invalid");
      assert.equal(agentBad.field, "agentId");
      const topicBad = await createTask(
        roomA,
        devH,
        createBody(roomA, randomUUID(), seqsA[0]),
        409,
      );
      assert.equal(topicBad.code, "reference_invalid");
      assert.equal(topicBad.field, "topicId");
      const depBad = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA, seqsA[0], { dependsOn: [randomUUID()] }),
        409,
      );
      assert.equal(depBad.code, "reference_invalid");
      assert.equal(depBad.field, "dependsOn");
      const mismatch = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA2, seqsA[0]),
        409,
      );
      assert.equal(mismatch.code, "source_invalid");
      assert.equal(mismatch.reason, "source_topic_mismatch");
      const pending = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA, pendingSeq),
        409,
      );
      assert.equal(pending.code, "source_invalid");
      assert.equal(pending.reason, "source_not_delivered");
      // 跨房：在房间 B 用房间 A 的任务/话题/来源均被拒绝。
      const crossTopic = await createTask(
        roomB,
        devH,
        createBody(roomB, topicA, seqsB[0]),
        409,
      );
      assert.equal(crossTopic.code, "reference_invalid");
      assert.equal(crossTopic.field, "topicId");
      const roomBTask = await createTask(
        roomB,
        devH,
        createBody(roomB, topicB, seqsB[0], { reviewerUid: "other" }),
      );
      const crossAct = await actTask(
        roomA,
        roomBTask.taskId,
        qaH,
        actionBody("accept", 1),
        409,
      );
      assert.equal(crossAct.code, "task_not_found");
      const crossArt = await call("GET", artPath(roomA, roomBTask.taskId), qaH);
      assert.equal(crossArt.statusCode, 404, "跨房读取成果 404");
    }
    console.log("B3 引用校验与跨房拒绝通过");

    // ---------- B4. 完整两人流程（v1 退回、v2 验收）与固定通知/outbox ----------
    let t1 = "";
    let a1 = "";
    let a2 = "";
    {
      const first = createBody(roomA, topicA, seqsA[0], { agentId: qaAgentId });
      assert(
        taskCreate.safeParse(first).success,
        "创建载荷须通过严格 taskCreate",
      );
      const created = await createTask(roomA, devH, first);
      assert.equal(created.code, "ok");
      t1 = created.taskId;
      assert.equal(created.task.state, "proposed");
      assert.equal(created.task.version, 1);
      assert.equal(created.task.proposerUid, "dev");
      assert.equal(created.task.ownerUid, "qa");
      assert.equal(created.task.reviewerUid, "ops");
      assert.equal(created.task.agentId, qaAgentId);
      assert.equal(created.task.attemptNo, 0);
      assert.equal(created.task.topicId, topicA);
      assert.equal(created.task.sourceSeq, seqsA[0]);
      assert.deepEqual(
        created.task.events.map((e: any) => e.action),
        ["create"],
      );
      // 幂等重放：同 requestId 同载荷返回 replayed，同 requestId 异载荷 409 conflict。
      const replay = await createTask(roomA, devH, first);
      assert.equal(replay.code, "replayed");
      assert.equal(replay.taskId, t1);
      const conflict = await createTask(
        roomA,
        devH,
        { ...first, title: "换标题的虚构任务" },
        409,
      );
      assert.equal(conflict.code, "conflict");
      // host 与验收人均不能代接；旁听不能。
      assert.equal(
        (await actTask(roomA, t1, devH, actionBody("accept", 1), 409)).code,
        "denied",
      );
      assert.equal(
        (await actTask(roomA, t1, opsH, actionBody("accept", 1), 409)).code,
        "denied",
      );
      assert.equal(
        (await actTask(roomA, t1, leadH, actionBody("accept", 1), 409)).code,
        "denied",
      );
      const accepted = await actTask(roomA, t1, qaH, actionBody("accept", 1));
      assert.equal(accepted.task.state, "accepted");
      assert.equal(accepted.task.version, 2);
      // 未开工不能提交、不能建成果；非本人不能开始。
      assert.equal(
        (await actTask(roomA, t1, devH, actionBody("start", 2), 409)).code,
        "denied",
      );
      assert.equal(
        (
          await actTask(
            roomA,
            t1,
            qaH,
            { ...actionBody("submit", 2), artifactId: randomUUID() },
            409,
          )
        ).code,
        "invalid_transition",
      );
      assert.equal(
        (
          await artifactCreateCall(
            roomA,
            t1,
            qaH,
            artifactBody(2, randomUUID()),
            409,
          )
        ).code,
        "invalid_transition",
      );
      const started = await actTask(roomA, t1, qaH, actionBody("start", 2));
      assert.equal(started.task.state, "running");
      assert.equal(started.task.version, 3);
      assert(started.task.attemptId);
      assert.equal(started.task.attemptNo, 1);
      const attempt1 = started.task.attemptId as string;
      // 只有受派人本人能建成果；跨 attempt、非当前执行记录被拒。
      assert.equal(
        (
          await artifactCreateCall(
            roomA,
            t1,
            devH,
            artifactBody(3, attempt1),
            409,
          )
        ).code,
        "denied",
      );
      assert.equal(
        (
          await artifactCreateCall(
            roomA,
            t1,
            qaH,
            artifactBody(3, randomUUID()),
            409,
          )
        ).code,
        "attempt_mismatch",
      );
      const firstArt = artifactBody(3, attempt1);
      assert(
        artifactCreate.safeParse(firstArt).success,
        "成果载荷须通过严格 artifactCreate",
      );
      const art1 = await artifactCreateCall(roomA, t1, qaH, firstArt);
      assert.equal(art1.code, "ok");
      a1 = art1.artifactId;
      assert.equal(art1.artifact.version, 1);
      assert.equal(art1.artifact.kind, "text");
      assert.equal(art1.artifact.current, true);
      assert.equal(art1.artifact.approved, false);
      assert.equal(art1.artifact.verification, "author_attested");
      assert.equal(art1.artifact.handoff.ref, "虚构成果说明：三项虚构核对完成");
      // 重放同一建成果请求。
      assert.equal(
        (await artifactCreateCall(roomA, t1, qaH, firstArt)).code,
        "replayed",
      );
      const art1Replay = await call("POST", artPath(roomA, t1), qaH, firstArt);
      assert.equal(parsed(art1Replay).code, "replayed");
      // 非本人（reviewer/proposer）不能提交。
      assert.equal(
        (
          await actTask(
            roomA,
            t1,
            opsH,
            { ...actionBody("submit", 3), artifactId: a1 },
            409,
          )
        ).code,
        "denied",
      );
      const eventsBeforeSubmit = await eventCount(roomA);
      const submitted = await actTask(roomA, t1, qaH, {
        ...actionBody("submit", 3),
        artifactId: a1,
      });
      assert.equal(submitted.task.state, "submitted");
      assert.equal(submitted.task.version, 4);
      assert.equal(submitted.task.submittedArtifactId, a1);
      // 固定通知：只含动作与版本，不写群外发文本，不含链接/摘要/成员。
      const notices1 = await statusEvents(roomA);
      assert.equal(notices1.length, 1);
      assert.equal(notices1[0].text, "任务交付已提交（第 1 版）");
      assert.equal(notices1[0].actor, "system");
      assert.equal(notices1[0].category, "status");
      assert.equal(notices1[0].channel, "feishu");
      assert.equal(notices1[0].state, "pending");
      assert(
        !/http|虚构摘要|虚构验证|虚构限制|dev|qa|ops|C\b/.test(
          notices1[0].text,
        ),
        "通知不得含链接/摘要/成员",
      );
      assert.equal(await eventCount(roomA), eventsBeforeSubmit + 1);
      // 验收人读取成果：current 指向本次提交。
      const listA = await listArtifacts(roomA, t1, opsH);
      assert.equal(listA.artifacts.length, 1);
      assert.equal(listA.artifacts[0].artifactId, a1);
      assert.equal(listA.artifacts[0].current, true);
      // 退回：非验收人拒绝；空原因/超长原因 400；成功不写时间线与 outbox。
      assert.equal(
        (
          await actTask(
            roomA,
            t1,
            qaH,
            { ...actionBody("return", 4), artifactVersion: 1, note: "x" },
            409,
          )
        ).code,
        "denied",
      );
      expectEmpty(
        await raw("POST", actPath(roomA, t1), opsH, {
          ...actionBody("return", 4),
          artifactVersion: 1,
          note: "",
        }),
        400,
        "退回空原因 400",
      );
      expectEmpty(
        await raw("POST", actPath(roomA, t1), opsH, {
          ...actionBody("return", 4),
          artifactVersion: 1,
          note: "原".repeat(201),
        }),
        400,
        "退回超长原因 400",
      );
      const eventsBeforeReturn = await eventCount(roomA);
      const boxBeforeReturn = await outboxCount(roomA);
      const returned = await actTask(roomA, t1, opsH, {
        ...actionBody("return", 4),
        artifactVersion: 1,
        note: "请补充复验步骤",
      });
      assert.equal(returned.task.state, "accepted");
      assert.equal(returned.task.version, 5);
      assert.equal(returned.task.submittedArtifactId ?? null, null);
      const returnEvent = returned.task.events.at(-1);
      assert.equal(returnEvent.action, "return");
      assert.equal(returnEvent.note, "请补充复验步骤");
      assert.equal(returnEvent.artifactVersion, 1);
      assert.equal(
        await eventCount(roomA),
        eventsBeforeReturn,
        "退回不写时间线",
      );
      assert.equal(
        await outboxCount(roomA),
        boxBeforeReturn,
        "退回不写 outbox",
      );
      // 第二次开工：新 attempt，不复用。
      const started2 = await actTask(roomA, t1, qaH, actionBody("start", 5));
      assert.equal(started2.task.state, "running");
      assert.equal(started2.task.version, 6);
      assert.equal(started2.task.attemptNo, 2);
      assert.notEqual(started2.task.attemptId, attempt1, "attempt 不复用");
      const attempt2 = started2.task.attemptId as string;
      // 配置白名单后 link 成果成功。
      await withEnv(
        { WB_ROOM_ARTIFACT_DOMAINS: "docs.example.test" },
        async () => {
          const linkBody = artifactBody(6, attempt2, {
            kind: "link",
            ref: "https://docs.example.test/reports/137",
          });
          assert(artifactCreate.safeParse(linkBody).success);
          const art2 = await artifactCreateCall(roomA, t1, qaH, linkBody);
          assert.equal(art2.artifact.version, 2);
          a2 = art2.artifactId;
          assert.equal(art2.artifact.kind, "link");
          assert.equal(art2.artifact.current, true);
          assert.equal(
            art2.artifact.handoff.ref,
            "https://docs.example.test/reports/137",
          );
          const listBoth = await listArtifacts(roomA, t1, opsH);
          assert.equal(listBoth.artifacts.length, 2);
          const oldOne = listBoth.artifacts.find(
            (item: any) => item.artifactId === a1,
          );
          assert.equal(oldOne.current, false, "旧版本不再 current");
          assert.equal(oldOne.approved, false);
          // 旧 artifactId 提交失败（失败负控）。
          assert.equal(
            (
              await actTask(
                roomA,
                t1,
                qaH,
                { ...actionBody("submit", 6), artifactId: a1 },
                409,
              )
            ).code,
            "attempt_mismatch",
          );
          // 提交第 2 版。
          const submit2 = await actTask(roomA, t1, qaH, {
            ...actionBody("submit", 6),
            artifactId: a2,
          });
          assert.equal(submit2.task.state, "submitted");
          assert.equal(submit2.task.version, 7);
          const notices2 = await statusEvents(roomA);
          assert.equal(notices2.length, 2);
          assert.equal(notices2[1].text, "任务交付已提交（第 2 版）");
          assert.equal(notices2[1].channel, "feishu");
          assert.equal(notices2[1].state, "pending");
          // 旧版本验收失败，返回最新任务快照。
          const wrongApprove = await actTask(
            roomA,
            t1,
            opsH,
            { ...actionBody("approve", 7), artifactVersion: 1 },
            409,
          );
          assert.equal(wrongApprove.code, "artifact_version_mismatch");
          assert.equal(wrongApprove.task.version, 7);
          assert.equal(wrongApprove.task.state, "submitted");
          // 验收第 2 版。
          const approved = await actTask(roomA, t1, opsH, {
            ...actionBody("approve", 7),
            artifactVersion: 2,
          });
          assert.equal(approved.task.state, "accepted_done");
          assert.equal(approved.task.version, 8);
          assert.equal(approved.task.approvedArtifactId, a2);
          const notices3 = await statusEvents(roomA);
          assert.equal(notices3.length, 3);
          assert.equal(notices3[2].text, "任务交付已验收（第 2 版）");
          // 终态：无动作可做。
          assert.equal(
            (await actTask(roomA, t1, qaH, actionBody("start", 8), 409)).code,
            "invalid_transition",
          );
          assert.equal(
            (await actTask(roomA, t1, devH, actionBody("cancel", 8), 409)).code,
            "invalid_transition",
          );
          assert.equal(
            (
              await actTask(
                roomA,
                t1,
                opsH,
                { ...actionBody("approve", 8), artifactVersion: 2 },
                409,
              )
            ).code,
            "invalid_transition",
          );
          const row = await taskRow(t1);
          assert.equal(row.state, "accepted_done");
          assert.equal(row.version, 8);
          assert.equal(row.attempt_no, 2);
          assert.equal(row.approved_artifact_id, a2);
          const finalTask = (await listTasks(roomA, leadH)).tasks.find(
            (item: any) => item.taskId === t1,
          );
          assert.deepEqual(
            finalTask.events.map((e: any) => e.version),
            [1, 2, 3, 4, 5, 6, 7, 8],
          );
          assert.deepEqual(
            finalTask.events.map((e: any) => e.action),
            [
              "create",
              "accept",
              "start",
              "submit",
              "return",
              "start",
              "submit",
              "approve",
            ],
          );
          assert.equal(finalTask.approvedArtifactId, a2);
          assert.equal(finalTask.submittedArtifactId, a2);
        },
      );
    }
    console.log(
      "B4 完整两人流程、版本连续、旧版本拒绝、固定通知与 outbox 通过",
    );

    // ---------- B5. 成果校验：domain_not_allowed、local_path、scheme、credentials、短 SHA、repo 成功 ----------
    {
      const created = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA, seqsA[1]),
      );
      const tid = created.taskId;
      await actTask(roomA, tid, qaH, actionBody("accept", 1));
      const started = await actTask(roomA, tid, qaH, actionBody("start", 2));
      const attempt = started.task.attemptId as string;
      await withEnv(
        { WB_ROOM_ARTIFACT_DOMAINS: "docs.example.test,code.example.test" },
        async () => {
          const badDomain = await artifactCreateCall(
            roomA,
            tid,
            qaH,
            artifactBody(3, attempt, {
              kind: "link",
              ref: "https://evil.example.test/x",
            }),
            409,
          );
          assert.equal(badDomain.code, "artifact_invalid");
          assert.equal(badDomain.reason, "domain_not_allowed");
          assert.equal(badDomain.field, "ref");
          const local = await artifactCreateCall(
            roomA,
            tid,
            qaH,
            artifactBody(3, attempt, { kind: "link", ref: "/etc/passwd" }),
            409,
          );
          assert.equal(local.reason, "local_path");
          const scheme = await artifactCreateCall(
            roomA,
            tid,
            qaH,
            artifactBody(3, attempt, {
              kind: "link",
              ref: "http://docs.example.test/x",
            }),
            409,
          );
          assert.equal(scheme.reason, "scheme_not_allowed");
          const creds = await artifactCreateCall(
            roomA,
            tid,
            qaH,
            artifactBody(3, attempt, {
              kind: "link",
              ref: "https://user:pass@docs.example.test/x",
            }),
            409,
          );
          assert.equal(creds.reason, "credentials");
          const shortSha = await artifactCreateCall(
            roomA,
            tid,
            qaH,
            artifactBody(3, attempt, {
              kind: "repo",
              ref: "https://code.example.test/o/r",
              commitSha: "0123456789ab",
            }),
            409,
          );
          assert.equal(shortSha.reason, "commit_invalid");
          assert.equal(shortSha.field, "commitSha");
          // 负控：被拒的链接不得出现在成果列表里。
          assert.equal(
            (await listArtifacts(roomA, tid, opsH)).artifacts.length,
            0,
          );
          const sha = "0123456789ABCDEF0123456789abcdef01234567";
          const repoOk = await artifactCreateCall(
            roomA,
            tid,
            qaH,
            artifactBody(3, attempt, {
              kind: "repo",
              ref: "https://code.example.test/o/r",
              commitSha: sha,
            }),
          );
          assert.equal(repoOk.artifact.kind, "repo");
          assert.equal(repoOk.artifact.version, 1);
          assert.equal(
            repoOk.artifact.handoff.commitSha,
            sha.toLowerCase(),
            "commit 规范化小写",
          );
          // 未配置白名单 fail-closed：link 被拒。
        },
      );
      await withEnv({ WB_ROOM_ARTIFACT_DOMAINS: undefined }, async () => {
        const closed = await artifactCreateCall(
          roomA,
          tid,
          qaH,
          artifactBody(3, attempt, {
            kind: "link",
            ref: "https://docs.example.test/reports/137",
          }),
          409,
        );
        assert.equal(closed.code, "artifact_invalid");
        assert.equal(closed.reason, "domain_not_allowed");
      });
    }
    console.log("B5 成果引用校验与白名单通过");

    // ---------- B6. 依赖未完成、依赖被拒绝阻塞、上游替换阻塞 ----------
    let tBlocked = "";
    let tBlocked2 = "";
    {
      // dependency_unmet：依赖 T1 已验收会满足；用未完成任务 Tdep 做未满足依赖。
      const dep = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA, seqsA[0]),
      );
      const tBlockedCreate = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA, seqsA[1], { dependsOn: [dep.taskId] }),
      );
      tBlocked = tBlockedCreate.taskId;
      assert.deepEqual(tBlockedCreate.task.dependsOn, [dep.taskId]);
      await actTask(roomA, tBlocked, qaH, actionBody("accept", 1));
      const unmet = await actTask(
        roomA,
        tBlocked,
        qaH,
        actionBody("start", 2),
        409,
      );
      assert.equal(unmet.code, "dependency_unmet");
      assert.equal(unmet.task.state, "accepted", "依赖未满足不得进入执行中");
      // 依赖被拒绝：在途下游被系统阻塞(dependency)，且不写时间线。
      const eventsBeforeBlock = await eventCount(roomA);
      const declined = await actTask(
        roomA,
        dep.taskId,
        qaH,
        actionBody("decline", 1),
      );
      assert.equal(declined.task.state, "declined");
      const afterDecline = await listTasks(roomA, devH);
      const blockedNow = afterDecline.tasks.find(
        (t: any) => t.taskId === tBlocked,
      );
      assert.equal(blockedNow.state, "blocked");
      assert.equal(blockedNow.blockedReason, "dependency");
      assert.equal(blockedNow.events.at(-1).action, "block");
      assert.equal(blockedNow.events.at(-1).actorUid, "system");
      assert.equal(
        await eventCount(roomA),
        eventsBeforeBlock,
        "系统阻塞不写公开时间线",
      );
      // 阻塞任务不能被启动；仅发起人可取消。
      assert.equal(
        (
          await actTask(
            roomA,
            tBlocked,
            qaH,
            actionBody("start", blockedNow.version),
            409,
          )
        ).code,
        "invalid_transition",
      );
      // 新建依赖未完成任务的依赖同样 dependency_unmet。
      // 上游替换：T7 验收 v2 后，被依赖到 T8；revise 后重新验收 v2 使 T8 blocked(artifact_changed)。
      const up = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA, seqsA[0]),
      );
      const upId = up.taskId;
      await actTask(roomA, upId, qaH, actionBody("accept", 1));
      const upStart1 = await actTask(roomA, upId, qaH, actionBody("start", 2));
      const upArt1 = await artifactCreateCall(
        roomA,
        upId,
        qaH,
        artifactBody(3, upStart1.task.attemptId),
      );
      assert.equal(
        (
          await actTask(roomA, upId, qaH, {
            ...actionBody("submit", 3),
            artifactId: upArt1.artifactId,
          })
        ).task.state,
        "submitted",
      );
      const upApprove1 = await actTask(roomA, upId, opsH, {
        ...actionBody("approve", 4),
        artifactVersion: 1,
      });
      assert.equal(upApprove1.task.state, "accepted_done");
      // 下游 T8：依赖 up，开始执行后固定依赖版本 1。
      const down = await createTask(
        roomA,
        devH,
        createBody(roomA, topicA, seqsA[1], { dependsOn: [upId] }),
      );
      tBlocked2 = down.taskId;
      await actTask(roomA, tBlocked2, qaH, actionBody("accept", 1));
      const downStart = await actTask(
        roomA,
        tBlocked2,
        qaH,
        actionBody("start", 2),
      );
      const pinned = await listTasks(roomA, devH);
      const downNow = pinned.tasks.find((t: any) => t.taskId === tBlocked2);
      assert.equal(downNow.state, "running");
      assert.equal(downNow.dependencies.length, 1);
      assert.equal(downNow.dependencies[0].taskId, upId);
      assert.equal(downNow.dependencies[0].version, 1);
      assert.equal(downNow.dependencies[0].state, "pinned");
      // 发起人 revise 上游，重新验收 v2。
      const revised = await actTask(
        roomA,
        upId,
        devH,
        actionBody("revise", upApprove1.task.version),
      );
      assert.equal(revised.task.state, "accepted");
      const upStart2 = await actTask(
        roomA,
        upId,
        qaH,
        actionBody("start", revised.task.version),
      );
      assert.equal(upStart2.task.state, "running");
      assert.notEqual(upStart2.task.attemptId, upStart1.task.attemptId);
      const upArt2 = await artifactCreateCall(
        roomA,
        upId,
        qaH,
        artifactBody(upStart2.task.version, upStart2.task.attemptId, {
          ref: "虚构成果 v2：替换后的交付",
        }),
      );
      assert.equal(upArt2.artifact.version, 2);
      await actTask(roomA, upId, qaH, {
        ...actionBody("submit", upStart2.task.version),
        artifactId: upArt2.artifactId,
      });
      const upApprove2 = await actTask(roomA, upId, opsH, {
        ...actionBody("approve", upStart2.task.version + 1),
        artifactVersion: 2,
      });
      assert.equal(upApprove2.task.state, "accepted_done");
      // 下游被系统阻塞(artifact_changed)，绑定标记 blocked/upstream_replaced，不自动切最新。
      const latest = await listTasks(roomA, devH);
      const downBlocked = latest.tasks.find((t: any) => t.taskId === tBlocked2);
      assert.equal(downBlocked.state, "blocked");
      assert.equal(downBlocked.blockedReason, "artifact_changed");
      assert.equal(downBlocked.dependencies[0].state, "blocked");
      assert.equal(downBlocked.dependencies[0].reason, "upstream_replaced");
      assert.equal(
        downBlocked.dependencies[0].version,
        1,
        "不得自动切到最新版本",
      );
      const eventsBeforeCancel = await eventCount(roomA);
      const cancelled = await actTask(
        roomA,
        tBlocked2,
        devH,
        actionBody("cancel", downBlocked.version),
      );
      assert.equal(cancelled.task.state, "cancelled");
      assert.equal(
        await eventCount(roomA),
        eventsBeforeCancel,
        "取消不写时间线",
      );
      // 阻塞任务发起人可取消。
      const cancelBlocked = await actTask(
        roomA,
        tBlocked,
        devH,
        actionBody("cancel", blockedNow.version),
      );
      assert.equal(cancelBlocked.task.state, "cancelled");
      assert.equal(
        (
          await actTask(
            roomA,
            tBlocked,
            qaH,
            actionBody("accept", cancelBlocked.task.version),
            409,
          )
        ).code,
        "invalid_transition",
      );
    }
    console.log("B6 依赖未完成、依赖拒绝阻塞与上游替换阻塞通过");

    // ---------- B7. 网页独立房间：状态通知只记网页交付；且不产生飞书行 ----------
    {
      const res = await call("POST", "/rooms", devH, {});
      assert.equal(res.statusCode, 200, res.body);
      const webRoom = parsed(res).roomId as string;
      await manage(
        webRoom,
        { action: "invite", uid: "qa", role: "member" },
        devH,
      );
      await manage(webRoom, { action: "accept" }, qaH);
      const webTopic = defaultTopicId(tenant, webRoom);
      const webSeqs = await deliveredSeqs(webRoom, webTopic);
      assert(webSeqs.length >= 1, "网页房需要已投递公开事件");
      const created = await createTask(
        webRoom,
        devH,
        createBody(webRoom, webTopic, webSeqs[0], { reviewerUid: "dev" }),
      );
      const tid = created.taskId;
      await actTask(webRoom, tid, qaH, actionBody("accept", 1));
      const start = await actTask(webRoom, tid, qaH, actionBody("start", 2));
      const art = await artifactCreateCall(
        webRoom,
        tid,
        qaH,
        artifactBody(3, start.task.attemptId),
      );
      await actTask(webRoom, tid, qaH, {
        ...actionBody("submit", 3),
        artifactId: art.artifactId,
      });
      const submittedNotices = await statusEvents(webRoom);
      assert.equal(submittedNotices.length, 1);
      assert.equal(submittedNotices[0].text, "任务交付已提交（第 1 版）");
      assert.equal(submittedNotices[0].channel, "web");
      assert.equal(submittedNotices[0].state, "delivered");
      assert.equal(submittedNotices[0].remote_id, null);
      const feishuRows = await sql(
        "SELECT count(*)::int AS c FROM room_outbox WHERE tenant=$1 AND room=$2 AND channel='feishu'",
        tenant,
        webRoom,
      );
      assert.equal(feishuRows[0].c, 0, "网页房不得产生飞书 outbox");
      const approve = await actTask(webRoom, tid, devH, {
        ...actionBody("approve", 4),
        artifactVersion: 1,
      });
      assert.equal(approve.task.state, "accepted_done");
      const approvedNotices = await statusEvents(webRoom);
      assert.equal(approvedNotices.length, 2);
      assert.equal(approvedNotices[1].text, "任务交付已验收（第 1 版）");
      assert.equal(approvedNotices[1].channel, "web");
      assert.equal(approvedNotices[1].state, "delivered");
      assert.equal(approvedNotices[1].remote_id, null);
    }
    console.log("B7 网页房固定通知只记网页交付通过");

    // ---------- B8. 暂停/过期/结束房间：写 409 closed/expired，读仍可读 ----------
    {
      const created = await createTask(
        roomB,
        devH,
        createBody(roomB, topicB, seqsB[0], {
          ownerUid: "qa",
          reviewerUid: "other",
        }),
      );
      const tid = created.taskId;
      const peek = async () =>
        (await listTasks(roomB, devH)).tasks.find((t: any) => t.taskId === tid);
      await sql(
        "UPDATE room SET state='paused' WHERE tenant=$1 AND id=$2",
        tenant,
        roomB,
      );
      assert.equal(
        (
          await createTask(
            roomB,
            devH,
            createBody(roomB, topicB, seqsB[0], { reviewerUid: "other" }),
            409,
          )
        ).code,
        "closed",
      );
      assert.equal(
        (await actTask(roomB, tid, qaH, actionBody("accept", 1), 409)).code,
        "closed",
      );
      assert.equal((await peek()).state, "proposed", "暂停时可读且状态不变");
      await sql(
        "UPDATE room SET state='active',expires=clock_timestamp()-interval '1 hour' WHERE tenant=$1 AND id=$2",
        tenant,
        roomB,
      );
      assert.equal(
        (
          await createTask(
            roomB,
            devH,
            createBody(roomB, topicB, seqsB[0], { reviewerUid: "other" }),
            409,
          )
        ).code,
        "expired",
      );
      assert.equal(
        (await actTask(roomB, tid, qaH, actionBody("accept", 1), 409)).code,
        "expired",
      );
      assert.equal((await peek()).state, "proposed", "过期时可读且状态不变");
      await sql(
        "UPDATE room SET state='ended',expires=clock_timestamp()+interval '1 hour' WHERE tenant=$1 AND id=$2",
        tenant,
        roomB,
      );
      assert.equal(
        (
          await createTask(
            roomB,
            devH,
            createBody(roomB, topicB, seqsB[0], { reviewerUid: "other" }),
            409,
          )
        ).code,
        "expired",
      );
      assert.equal(
        (await actTask(roomB, tid, qaH, actionBody("accept", 1), 409)).code,
        "expired",
      );
      assert.equal((await peek()).state, "proposed", "结束时仍可读");
      await sql(
        "UPDATE room SET state='active',expires=clock_timestamp()+interval '1 hour' WHERE tenant=$1 AND id=$2",
        tenant,
        roomB,
      );
    }
    console.log("B8 暂停/过期/结束房间写拒绝与读保留通过");

    // ---------- B9. 全程零 fetch 外呼、零 /duet/rpc（rpc 仅用于 setup 绑定） ----------
    assert.equal(fetchCalls, 0, "面板流程不得调用 fetch");
    assert.equal(rpcCalls, 1, "除 setup 绑定外不得调用 /duet/rpc");
    console.log("B 真实服务端权限、流转、阻塞、通知与零外呼通过");
  } finally {
    globalThis.fetch = realFetch;
  }

  // ========== C. 真实浏览器（playwright-core，真实构建产物 + 真实服务端） ==========
  {
    const cTasksPath = (rid: string) => "/rooms/" + rid + "/tasks";
    const cActPath = (rid: string, taskId: string) =>
      cTasksPath(rid) + "/" + taskId + "/actions";
    const cArtPath = (rid: string, taskId: string) =>
      cTasksPath(rid) + "/" + taskId + "/artifacts";
    const eventCount = async (rid: string) =>
      Number(
        (
          await one(
            "SELECT count(*)::int AS c FROM room_event WHERE tenant=$1 AND room=$2",
            tenant,
            rid,
          )
        ).c,
      );
    const outboxCount = async (rid: string) =>
      Number(
        (
          await one(
            "SELECT count(*)::int AS c FROM room_outbox WHERE tenant=$1 AND room=$2",
            tenant,
            rid,
          )
        ).c,
      );
    const reqId = (prefix: string) => prefix + "-" + randomUUID();
    const actionBody = (
      action: string,
      expectedVersion: number,
      extra: Record<string, unknown> = {},
    ) => ({
      requestId: reqId(action),
      action,
      expectedVersion,
      ...extra,
    });
    const createBody = (
      rid: string | null,
      topicId: string,
      sourceSeq: number,
      over: Record<string, unknown> = {},
    ) => ({
      requestId: reqId("create"),
      expectedVersion: 0,
      topicId,
      sourceSeq,
      title: "虚构任务：核对虚构示例并交付清单",
      objective: "虚构目标：核对虚构示例并给出清单。",
      acceptance: "虚构验收：清单覆盖三项虚构内容并注明来源。",
      ownerUid: "qa",
      reviewerUid: "ops",
      ...over,
    });
    async function rawCall(
      method: "GET" | "POST",
      url: string,
      headers: Record<string, string>,
      payload?: object,
    ) {
      await touchDirectory();
      const res = await server.inject({
        method,
        url,
        headers,
        ...(payload !== undefined ? { payload } : {}),
      });
      return {
        status: res.statusCode,
        body: res.body ? JSON.parse(res.body) : "",
      };
    }
    async function cCreate(
      rid: string,
      headers: Record<string, string>,
      body: object,
      status = 200,
    ) {
      const res = await rawCall("POST", cTasksPath(rid), headers, body);
      assert.equal(res.status, status, "C create " + JSON.stringify(res.body));
      return res.body as Record<string, any>;
    }
    async function cAct(
      rid: string,
      taskId: string,
      headers: Record<string, string>,
      body: object,
      status = 200,
    ) {
      const res = await rawCall("POST", cActPath(rid, taskId), headers, body);
      assert.equal(
        res.status,
        status,
        "C act " + JSON.stringify(body) + " → " + JSON.stringify(res.body),
      );
      return res.body as Record<string, any>;
    }
    async function cArtifact(
      rid: string,
      taskId: string,
      headers: Record<string, string>,
      body: object,
      status = 200,
    ) {
      const res = await rawCall("POST", cArtPath(rid, taskId), headers, body);
      assert.equal(
        res.status,
        status,
        "C artifact " + JSON.stringify(res.body),
      );
      return res.body as Record<string, any>;
    }
    const artifactBody = (
      expectedVersion: number,
      attemptId: string,
      over: Record<string, unknown> = {},
    ) => ({
      requestId: reqId("artifact"),
      expectedVersion,
      attemptId,
      kind: "text",
      ref: "虚构成果说明：三项虚构核对完成",
      summary: "虚构摘要：交付虚构清单与三项核对结果",
      verify: "虚构验证：隔离环境重跑虚构核对脚本",
      limits: "虚构限制：只适用于虚构样例，不外推到真实数据",
      ...over,
    });

    // 房间 1440：dev 房主/发起人、qa 受派人、ops 验收人、lead 旁听、new 稍后加入。
    const qaDeviceUi = await device("qa");
    const room1440 = await newRoom("oc_ui4", ["qa"]);
    await manage(
      room1440,
      { action: "invite", uid: "ops", role: "member" },
      devH,
    );
    await manage(room1440, { action: "accept" }, opsH);
    await manage(
      room1440,
      { action: "invite", uid: "lead", role: "observer" },
      devH,
    );
    await manage(room1440, { action: "accept" }, leadH);
    await deliverRoom(room1440);
    const topic1440 = defaultTopicId(tenant, room1440);
    const seqs1440 = await deliveredSeqs(room1440, topic1440);
    assert(seqs1440.length >= 1, "1440 房间需要已投递公开事件");
    const bound1440 = await rpcFor(qaDeviceUi, {
      op: "room_agent_bind",
      roomId: room1440,
      agentsV2: true,
      alias: "C",
      roleText: "虚构执行角色",
      consent: true,
      mode: "review",
      collabV1: true,
    });
    const qaAgent1440 = bound1440.agentId as string;
    assert(qaAgent1440, "qa 绑定 Agent 应返回 agentId");

    // 房间 375：dev 房主、qa 成员、ops 成员；任务预先经 HTTP 创建。
    const room375 = await newRoom("oc_ui3", ["qa"]);
    await manage(
      room375,
      { action: "invite", uid: "ops", role: "member" },
      devH,
    );
    await manage(room375, { action: "accept" }, opsH);
    await deliverRoom(room375);
    const topic375 = defaultTopicId(tenant, room375);
    const seqs375 = await deliveredSeqs(room375, topic375);
    assert(seqs375.length >= 1, "375 房间需要已投递公开事件");
    const created375 = await cCreate(
      room375,
      devH,
      createBody(room375, topic375, seqs375[0]),
    );
    const task375 = created375.taskId as string;
    await cCreate(
      room375,
      devH,
      createBody(room375, topic375, seqs375[0], {
        title: "移动端另一条等待任务",
      }),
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
    const people = state.people as unknown as Record<string, { name: string }>;
    const personName = (uid: string) => people[uid].name;
    type Kit = {
      page: Page;
      context: BrowserContext;
      errors: string[];
      requests: { method: string; path: string; body?: string }[];
      external: string[];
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
      const external: string[] = [];
      page.on("pageerror", (error) => errors.push(String(error)));
      context.on("request", (request) => {
        const rawUrl = request.url();
        if (!rawUrl.startsWith("http")) return;
        const url = new URL(rawUrl);
        if (url.origin !== origin) {
          external.push(rawUrl);
          return;
        }
        const data = request.postData();
        requests.push({
          method: request.method(),
          path: url.pathname + url.search,
          ...(data ? { body: data } : {}),
        });
      });
      await page.addInitScript(() => {
        const w = window as unknown as {
          __openCalls: number;
          open: (...args: unknown[]) => unknown;
        };
        w.__openCalls = 0;
        const orig = w.open;
        w.open = (...args: unknown[]) => {
          w.__openCalls += 1;
          return typeof orig === "function" ? orig.apply(window, args) : null;
        };
      });
      await context.route("**/*", (route) =>
        route
          .request()
          .url()
          .startsWith(origin + "/")
          ? route.continue()
          : route.abort(),
      );
      page.setDefaultTimeout(15000);
      const kit = { page, context, errors, requests, external };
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
      await picker
        .locator('option[value="' + roomId + '"]')
        .waitFor({ state: "attached" });
      if ((await picker.inputValue()) !== roomId)
        await picker.selectOption(roomId);
    }
    async function enterRooms(kit: Kit, roomId: string) {
      const page = kit.page;
      const nav = page.getByRole("button", { name: "协作室", exact: true });
      const drawer = page.locator("dialog.navigationDrawer");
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
      await page.locator('nav[aria-label="话题"]').waitFor();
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
    async function openRoom(kit: Kit, roomId: string, topicId: string) {
      await enterRooms(kit, roomId);
      await chooseTopic(kit, topicId);
    }
    const waitFor = async (
      check: () => Promise<boolean>,
      label: string,
      attempts = 100,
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

    const panel = (kit: Kit) =>
      kit.page.locator('section.rooms-tasks[aria-label="工作任务"]');
    const card = (kit: Kit, taskId: string) =>
      panel(kit).locator(
        'article.rooms-tasks-task[data-task-id="' + taskId + '"]',
      );
    const groupOf = (kit: Kit, taskId: string) =>
      panel(kit).locator(
        'section.rooms-tasks-group article.rooms-tasks-task[data-task-id="' +
          taskId +
          '"]',
      );
    const groupName = async (kit: Kit, taskId: string) => {
      const holder = groupOf(kit, taskId);
      if ((await holder.count()) === 0) return "";
      return (
        (await holder
          .first()
          .evaluate((el) =>
            el.closest("section.rooms-tasks-group")?.getAttribute("data-group"),
          )) ?? ""
      );
    };
    const waitCard = async (
      kit: Kit,
      taskId: string,
      state: string,
      group: string,
      label: string,
    ) => {
      await waitFor(
        async () => {
          if ((await card(kit, taskId).count()) === 0) return false;
          const data = await card(kit, taskId).getAttribute("data-state");
          return data === state && (await groupName(kit, taskId)) === group;
        },
        label + ` 卡片 ${taskId.slice(0, 8)} → ${group}/${state}`,
      );
    };
    async function waitPost(
      kit: Kit,
      match: (path: string) => boolean,
      trigger: () => Promise<void>,
    ) {
      const [resp] = await Promise.all([
        kit.page.waitForResponse((r) => {
          const url = new URL(r.url());
          return r.request().method() === "POST" && match(url.pathname);
        }),
        trigger(),
      ]);
      let body: any = {};
      try {
        body = await resp.json();
      } catch {}
      const sent = (resp.request().postDataJSON() ?? {}) as Record<string, any>;
      return { status: resp.status(), body, sent };
    }
    const postCreate = (
      kit: Kit,
      roomId: string,
      trigger: () => Promise<void>,
    ) => waitPost(kit, (path) => path === cTasksPath(roomId), trigger);
    const postAction = (
      kit: Kit,
      roomId: string,
      taskId: string,
      trigger: () => Promise<void>,
    ) => waitPost(kit, (path) => path === cActPath(roomId, taskId), trigger);
    const postArtifact = (
      kit: Kit,
      roomId: string,
      taskId: string,
      trigger: () => Promise<void>,
    ) => waitPost(kit, (path) => path === cArtPath(roomId, taskId), trigger);
    const button = (kit: Kit, taskId: string, name: string) =>
      card(kit, taskId).getByRole("button", { name, exact: true });
    const openCalls = (kit: Kit) =>
      kit.page.evaluate(
        () => (window as unknown as { __openCalls: number }).__openCalls ?? -1,
      );

    // ---------- C1. 1440 主流程：dev 转任务 → qa v1 → ops 退回 → qa v2 → ops 验收 ----------
    const dev1440 = await newKit(1440, 900);
    const qa1440 = await newKit(1440, 900);
    const ops1440 = await newKit(1440, 900);
    const lead1440 = await newKit(1440, 900);
    await signIn(dev1440, "dev");
    await signIn(qa1440, "qa");
    await signIn(ops1440, "ops");
    await signIn(lead1440, "lead");
    await openRoom(dev1440, room1440, topic1440);
    await openRoom(qa1440, room1440, topic1440);
    await openRoom(ops1440, room1440, topic1440);
    await openRoom(lead1440, room1440, topic1440);
    await panel(dev1440).waitFor();
    await waitFor(
      async () =>
        (await panel(dev1440).locator(".rooms-tasks-empty").count()) > 0,
      "dev 面板空态",
    );

    // dev：点「转任务」，来源引用条、目标聚焦、填表并创建。
    const sourceSeq = seqs1440[0];
    await dev1440.page
      .locator('button[aria-label="转任务 #' + sourceSeq + '"]')
      .first()
      .waitFor();
    await dev1440.page
      .locator('button[aria-label="转任务 #' + sourceSeq + '"]')
      .first()
      .click();
    await panel(dev1440).locator('[aria-label="来源引用"]').waitFor();
    const sourceText = await panel(dev1440)
      .locator('[aria-label="来源引用"]')
      .innerText();
    assert(sourceText.includes("引用事件 #" + sourceSeq), "来源引用显示序号");
    assert(sourceText.includes("话题 "), "来源引用显示话题");
    await waitFor(
      async () =>
        (await dev1440.page.evaluate(
          () => document.activeElement?.getAttribute("aria-label") ?? "",
        )) === "任务目标",
      "来源引用后目标输入框聚焦",
    );
    await panel(dev1440)
      .locator('textarea[aria-label="任务目标"]')
      .fill("整理虚构清单并核对三项内容");
    await panel(dev1440)
      .locator('textarea[aria-label="验收条件"]')
      .fill("清单覆盖三项虚构内容并注明来源");
    await panel(dev1440)
      .locator('select[aria-label="受派人"]')
      .selectOption("qa");
    await panel(dev1440)
      .locator(
        'select[aria-label="指派 Agent"] option[value="' + qaAgent1440 + '"]',
      )
      .waitFor({ state: "attached" });
    await panel(dev1440)
      .locator('select[aria-label="指派 Agent"]')
      .selectOption(qaAgent1440);
    await panel(dev1440)
      .locator('select[aria-label="验收人"]')
      .selectOption("ops");
    const createdUi = await postCreate(dev1440, room1440, () =>
      panel(dev1440)
        .getByRole("button", { name: "创建任务", exact: true })
        .click(),
    );
    assert.equal(createdUi.status, 200, JSON.stringify(createdUi.body));
    assert.equal(createdUi.body.code, "ok");
    const T1 = createdUi.body.taskId as string;
    assert.deepEqual(Object.keys(createdUi.sent).sort(), [
      "acceptance",
      "agentId",
      "expectedVersion",
      "objective",
      "ownerUid",
      "requestId",
      "reviewerUid",
      "sourceSeq",
      "title",
      "topicId",
    ]);
    assert.equal(createdUi.sent.expectedVersion, 0);
    assert.equal(createdUi.sent.topicId, topic1440);
    assert.equal(createdUi.sent.sourceSeq, sourceSeq);
    assert.equal(createdUi.sent.ownerUid, "qa");
    assert.equal(createdUi.sent.reviewerUid, "ops");
    assert.equal(createdUi.sent.agentId, qaAgent1440);
    assert.equal(createdUi.sent.title, "整理虚构清单并核对三项内容");
    assert(
      taskCreate.safeParse(createdUi.sent).success,
      "创建请求须通过严格 taskCreate",
    );
    await waitCard(dev1440, T1, "proposed", "waiting", "dev 创建后");
    await waitFor(
      async () =>
        (await panel(dev1440).locator(".rooms-tasks-create-notice").count()) >
          0 &&
        (
          await panel(dev1440).locator(".rooms-tasks-create-notice").innerText()
        ).includes("已创建任务，尚待 qa 本人确认接单"),
      "创建成功提示",
    );
    assert(
      (await card(dev1440, T1).innerText()).includes(
        "已创建，尚待 qa 本人确认接单",
      ),
      "等待组卡片显示尚待本人确认",
    );
    assert.equal(
      await button(dev1440, T1, "接单").count(),
      0,
      "dev（非 owner）看不到接单",
    );
    assert(
      (
        await panel(dev1440)
          .locator('section[data-group="waiting"]')
          .innerText()
      ).includes("等待（1）"),
      "等待组计数",
    );
    assert.equal(
      Number(
        (
          await one(
            "SELECT count(*)::int AS c FROM room_task WHERE tenant=$1 AND room=$2",
            tenant,
            room1440,
          )
        ).c,
      ),
      1,
      "DB 中任务数与创建一致",
    );
    // 空表单：没有来源引用时不能创建（取消引用后提示）。
    await dev1440.page
      .locator('button[aria-label="转任务 #' + sourceSeq + '"]')
      .first()
      .click();
    await panel(dev1440)
      .getByRole("button", { name: "取消引用", exact: true })
      .click();
    await waitFor(
      async () =>
        (await panel(dev1440).locator(".rooms-tasks-create").count()) === 0,
      "取消引用后表单收起",
    );

    // qa：接单 → 开始执行 → 保存 v1 → 提交第 1 版。
    await waitCard(qa1440, T1, "proposed", "waiting", "qa 看到待接单");
    const accept1 = await postAction(qa1440, room1440, T1, () =>
      button(qa1440, T1, "接单").click(),
    );
    assert.equal(accept1.status, 200);
    assert.deepEqual(Object.keys(accept1.sent).sort(), [
      "action",
      "expectedVersion",
      "requestId",
    ]);
    assert.equal(accept1.sent.action, "accept");
    assert.equal(accept1.sent.expectedVersion, 1);
    assert(taskAction.safeParse(accept1.sent).success);
    await waitCard(qa1440, T1, "accepted", "waiting", "qa 接单后");
    const start1 = await postAction(qa1440, room1440, T1, () =>
      button(qa1440, T1, "开始执行").click(),
    );
    assert.equal(start1.status, 200);
    assert.equal(start1.sent.action, "start");
    assert.equal(start1.sent.expectedVersion, 2);
    await waitCard(qa1440, T1, "running", "running", "qa 开始执行后");
    await waitFor(
      async () =>
        (await card(qa1440, T1).innerText()).includes("第 1 次执行记录"),
      "第 1 次执行记录",
    );
    await button(qa1440, T1, "新建交付版本").click();
    const form1 = card(qa1440, T1).locator('[aria-label="交付版本表单"]');
    await form1.waitFor();
    await form1
      .locator('textarea[aria-label="交付引用"]')
      .fill("虚构 v1：三项核对清单与来源说明");
    await form1
      .locator('textarea[aria-label="交接说明"]')
      .fill("虚构交接：v1 清单已核对");
    await form1
      .locator('textarea[aria-label="验证方法"]')
      .fill("虚构验证：逐项对照来源重跑");
    await form1
      .locator('textarea[aria-label="已知限制"]')
      .fill("虚构限制：仅虚构样例");
    const saved1 = await postArtifact(qa1440, room1440, T1, () =>
      form1.getByRole("button", { name: "保存为第 1 版", exact: true }).click(),
    );
    assert.equal(saved1.status, 200, JSON.stringify(saved1.body));
    assert.equal(saved1.body.code, "ok");
    assert.deepEqual(Object.keys(saved1.sent).sort(), [
      "attemptId",
      "expectedVersion",
      "kind",
      "limits",
      "ref",
      "requestId",
      "summary",
      "verify",
    ]);
    assert.equal(saved1.sent.expectedVersion, 3);
    assert.equal(saved1.sent.kind, "text");
    assert.equal(saved1.sent.ref, "虚构 v1：三项核对清单与来源说明");
    assert(
      taskAction.safeParse({
        requestId: saved1.sent.requestId,
        action: "start",
        expectedVersion: 3,
      }).success,
    );
    assert(saved1.body.artifact.version === 1, "保存为第 1 版");
    const artifact1 = saved1.body.artifactId as string;
    await waitFor(
      async () =>
        (await card(qa1440, T1).innerText()).includes("已保存第 1 版"),
      "保存第 1 版提示",
    );
    await card(qa1440, T1)
      .locator('article.rooms-tasks-artifact[data-version="1"]')
      .waitFor();
    const submit1 = await postAction(qa1440, room1440, T1, () =>
      button(qa1440, T1, "提交第 1 版").click(),
    );
    assert.equal(submit1.status, 200, JSON.stringify(submit1.body));
    assert.deepEqual(Object.keys(submit1.sent).sort(), [
      "action",
      "artifactId",
      "expectedVersion",
      "requestId",
    ]);
    assert.equal(submit1.sent.action, "submit");
    assert.equal(submit1.sent.expectedVersion, 3);
    assert.equal(submit1.sent.artifactId, artifact1);
    await waitCard(qa1440, T1, "submitted", "reviewing", "qa 提交 v1 后");
    assert.equal(
      await button(qa1440, T1, "退回").count(),
      0,
      "qa（owner）看不到验收/退回",
    );
    const timelineText = async (kit: Kit) =>
      kit.page.locator('ol[aria-label="公开时间线"]').innerText();
    await waitFor(
      async () =>
        (await timelineText(qa1440)).includes("任务交付已提交（第 1 版）"),
      "时间线通知提交第 1 版",
    );
    assert.equal(await openCalls(qa1440), 0, "流程中不调用 window.open");
    assert.equal(qa1440.context.pages().length, 1, "流程中不打开新页面");

    // ops：退回（空原因禁用、填原因后确认），退回不写时间线。
    await waitCard(ops1440, T1, "submitted", "reviewing", "ops 看到待验收");
    await button(ops1440, T1, "退回").click();
    const returnBox = card(ops1440, T1).locator(
      'textarea[aria-label="退回原因"]',
    );
    await returnBox.waitFor();
    const confirmReturn1 = card(ops1440, T1).getByRole("button", {
      name: "确认退回第 1 版",
      exact: true,
    });
    assert.equal(await confirmReturn1.isDisabled(), true, "空原因时确认禁用");
    await returnBox.fill("请补充复验步骤");
    await waitFor(
      async () => await confirmReturn1.isEnabled(),
      "填写原因后可确认",
      20,
    );
    const eventsBeforeReturn = await eventCount(room1440);
    const boxBeforeReturn = await outboxCount(room1440);
    const returned1 = await postAction(ops1440, room1440, T1, () =>
      confirmReturn1.click(),
    );
    assert.equal(returned1.status, 200, JSON.stringify(returned1.body));
    assert.deepEqual(Object.keys(returned1.sent).sort(), [
      "action",
      "artifactVersion",
      "expectedVersion",
      "note",
      "requestId",
    ]);
    assert.equal(returned1.sent.action, "return");
    assert.equal(returned1.sent.artifactVersion, 1);
    assert.equal(returned1.sent.note, "请补充复验步骤");
    assert(taskAction.safeParse(returned1.sent).success);
    await waitCard(ops1440, T1, "accepted", "waiting", "ops 退回后");
    await waitFor(
      async () =>
        (await card(ops1440, T1).innerText()).includes(
          "上次退回：请补充复验步骤（第 1 版）",
        ),
      "卡片显示上次退回原因",
    );
    assert.equal(
      await eventCount(room1440),
      eventsBeforeReturn,
      "退回不写时间线",
    );
    assert.equal(
      await outboxCount(room1440),
      boxBeforeReturn,
      "退回不写 outbox",
    );
    assert(
      !(await timelineText(ops1440)).includes("退回"),
      "时间线不出现退回通知",
    );

    // qa：新 attempt 保存 v2（link 白名单），旧版本被标注，提交第 2 版。
    process.env.WB_ROOM_ARTIFACT_DOMAINS = "docs.example.test";
    await waitCard(qa1440, T1, "accepted", "waiting", "qa 看到退回后待开工");
    const start2 = await postAction(qa1440, room1440, T1, () =>
      button(qa1440, T1, "开始执行").click(),
    );
    assert.equal(start2.status, 200);
    assert.equal(start2.sent.action, "start");
    assert.equal(start2.sent.expectedVersion, 5);
    await waitCard(qa1440, T1, "running", "running", "qa 第二次开工");
    await waitFor(
      async () =>
        (await card(qa1440, T1).innerText()).includes("第 2 次执行记录"),
      "第 2 次执行记录",
    );
    await button(qa1440, T1, "新建交付版本").click();
    const form2 = card(qa1440, T1).locator('[aria-label="交付版本表单"]');
    await form2.waitFor();
    await form2.locator('select[aria-label="交付类型"]').selectOption("link");
    await form2
      .locator('textarea[aria-label="交付引用"]')
      .fill("https://docs.example.test/reports/137");
    await form2
      .locator('textarea[aria-label="交接说明"]')
      .fill("虚构交接：v2 复验步骤");
    await form2
      .locator('textarea[aria-label="验证方法"]')
      .fill("虚构验证：按 v2 步骤重跑");
    await form2
      .locator('textarea[aria-label="已知限制"]')
      .fill("虚构限制：外部链接作者自述");
    const saved2 = await postArtifact(qa1440, room1440, T1, () =>
      form2.getByRole("button", { name: "保存为第 2 版", exact: true }).click(),
    );
    assert.equal(saved2.status, 200, JSON.stringify(saved2.body));
    assert.equal(saved2.body.code, "ok");
    assert.equal(saved2.sent.kind, "link");
    assert.equal(saved2.sent.expectedVersion, 6);
    assert.equal(saved2.sent.ref, "https://docs.example.test/reports/137");
    assert(!("commitSha" in saved2.sent), "link 类型不携带 commitSha");
    assert.equal(saved2.body.artifact.version, 2);
    const artifact2 = saved2.body.artifactId as string;
    assert.equal(
      saved2.body.artifact.handoff.ref,
      "https://docs.example.test/reports/137",
    );
    await waitFor(
      async () =>
        (await card(qa1440, T1).innerText()).includes("已保存第 2 版"),
      "保存第 2 版提示",
    );
    const v1Art = card(qa1440, T1).locator(
      'article.rooms-tasks-artifact[data-version="1"]',
    );
    const v2Art = card(qa1440, T1).locator(
      'article.rooms-tasks-artifact[data-version="2"]',
    );
    await v2Art.waitFor();
    assert.equal(
      await v1Art.getAttribute("data-current"),
      "false",
      "v1 非当前提交",
    );
    const v1Text = await v1Art.innerText();
    assert(v1Text.includes("非当前提交（历史）"), "旧版本标注历史");
    assert(v1Text.includes("未验收/已退回"), "旧版本标注未验收/已退回");
    assert(v1Text.includes("不可再提交或验收"), "旧版本标注不可再提交或验收");
    assert(v1Text.includes("作者自述（服务未抓取或校验外部链接）"));
    assert(
      !/已通过|verified|已核验/.test(await card(qa1440, T1).innerText()),
      "卡片不得出现假通过字样",
    );
    assert.equal(await v2Art.getAttribute("data-current"), "true");
    assert.equal(await v2Art.getAttribute("data-approved"), "false");
    const submit2 = await postAction(qa1440, room1440, T1, () =>
      button(qa1440, T1, "提交第 2 版").click(),
    );
    assert.equal(submit2.status, 200, JSON.stringify(submit2.body));
    assert.equal(submit2.sent.action, "submit");
    assert.equal(submit2.sent.artifactId, artifact2);
    assert.equal(submit2.sent.expectedVersion, 6);
    await waitCard(qa1440, T1, "submitted", "reviewing", "qa 提交 v2 后");
    await waitFor(
      async () =>
        (await timelineText(qa1440)).includes("任务交付已提交（第 2 版）"),
      "时间线通知提交第 2 版",
    );

    // ops：验收第 2 版；终态无操作；旧版本不可再验收。
    await waitCard(
      ops1440,
      T1,
      "submitted",
      "reviewing",
      "ops 看到第 2 版待验收",
    );
    const approve2 = await postAction(ops1440, room1440, T1, () =>
      card(ops1440, T1)
        .getByRole("button", { name: "验收第 2 版", exact: true })
        .click(),
    );
    assert.equal(approve2.status, 200, JSON.stringify(approve2.body));
    assert.deepEqual(Object.keys(approve2.sent).sort(), [
      "action",
      "artifactVersion",
      "expectedVersion",
      "requestId",
    ]);
    assert.equal(approve2.sent.action, "approve");
    assert.equal(approve2.sent.artifactVersion, 2);
    assert.equal(approve2.sent.expectedVersion, 7);
    await waitCard(ops1440, T1, "accepted_done", "done", "ops 验收第 2 版后");
    await waitFor(
      async () =>
        (await timelineText(ops1440)).includes("任务交付已验收（第 2 版）"),
      "时间线通知验收第 2 版",
    );
    assert.equal(
      await card(ops1440, T1).locator(".rooms-tasks-actions").count(),
      0,
      "终态无操作按钮",
    );
    await button(ops1440, T1, "查看交付版本").click();
    await card(ops1440, T1).locator('[aria-label="交付版本"]').waitFor();
    const opsV1 = card(ops1440, T1).locator(
      'article.rooms-tasks-artifact[data-version="1"]',
    );
    const opsV2 = card(ops1440, T1).locator(
      'article.rooms-tasks-artifact[data-version="2"]',
    );
    assert((await opsV1.innerText()).includes("不可再提交或验收"));
    assert((await opsV2.innerText()).includes("已验收"), "v2 已验收");
    assert.equal(await opsV2.getAttribute("data-approved"), "true");
    const t1Row = await one(
      "SELECT state, version, approved_artifact_id::text AS approved, submitted_artifact_id::text AS submitted FROM room_task WHERE tenant=$1 AND id=$2",
      tenant,
      T1,
    );
    assert.equal(t1Row.state, "accepted_done");
    assert.equal(t1Row.version, 8);
    assert.equal(t1Row.approved, artifact2);
    assert.equal(t1Row.submitted, artifact2);
    const statusRows = await sql(
      "SELECT text FROM room_event WHERE tenant=$1 AND room=$2 AND kind='status' ORDER BY seq",
      tenant,
      room1440,
    );
    assert.equal(statusRows.length, 3, "仅 submit/approve 写固定通知");
    assert.deepEqual(
      statusRows.map((row: any) => row.text),
      [
        "任务交付已提交（第 1 版）",
        "任务交付已提交（第 2 版）",
        "任务交付已验收（第 2 版）",
      ],
    );
    const outboxRows = await sql(
      `SELECT o.category, o.channel, o.state, o.text FROM room_outbox o
         JOIN room_event e ON e.tenant=o.tenant AND e.room=o.room AND e.seq=o.seq AND e.kind='status'
        WHERE o.tenant=$1 AND o.room=$2 ORDER BY o.seq`,
      tenant,
      room1440,
    );
    assert.equal(outboxRows.length, 3);
    for (const row of outboxRows) {
      assert.equal(row.channel, "feishu");
      assert.equal(row.state, "pending");
      assert(
        !/https?:|虚构交接|虚构验证|虚构限制/.test(row.text),
        "群通知不含链接/摘要",
      );
    }
    assert.equal(
      Number(
        (
          await one(
            "SELECT count(*)::int AS c FROM room_event WHERE tenant=$1 AND room=$2 AND kind='status'",
            tenant,
            room1440,
          )
        ).c,
      ),
      3,
    );

    // ---------- C2. 外链只在显式点击锚点时尝试打开 ----------
    {
      const anchor = opsV2.locator('a[target="_blank"]');
      assert.equal(await anchor.count(), 1, "link 成果渲染一个外链锚点");
      assert.equal(
        await anchor.getAttribute("href"),
        "https://docs.example.test/reports/137",
      );
      const rel = (await anchor.getAttribute("rel")) ?? "";
      assert(rel.includes("noopener"), "外链带 noopener");
      assert(
        (await opsV2.innerText()).includes(
          "外部链接：作者自述，服务不抓取、不校验、不代理",
        ),
      );
      assert.equal(await openCalls(ops1440), 0, "渲染外链不调用 window.open");
      assert.equal(ops1440.context.pages().length, 1, "点击前不打开新页面");
      assert.deepEqual(
        kits.flatMap((kit) => kit.external),
        [],
        "点击前全程零外域请求",
      );
      assert.equal(
        kits
          .flatMap((kit) => kit.requests)
          .filter((item) => item.path.startsWith("/duet/rpc")).length,
        0,
        "网页流程零 /duet/rpc",
      );
      const before = ops1440.external.length;
      await anchor.click();
      await waitFor(
        async () => ops1440.external.length === before + 1,
        "显式点击外链只产生一次外域导航尝试",
        30,
      );
      assert(
        ops1440.external[before].startsWith(
          "https://docs.example.test/reports/137",
        ),
        "仅用户显式点击的外域地址",
      );
      assert.equal(await openCalls(ops1440), 0, "仍不调用 window.open");
      for (const extra of ops1440.context.pages())
        if (extra !== ops1440.page) await extra.close().catch(() => {});
      assert.equal(ops1440.external.length, before + 1, "没有预取或重复外发");
    }

    // ---------- C3. 依赖未完成可见反馈、不合规外链拒绝 ----------
    async function createTaskViaUi(
      kit: Kit,
      roomId: string,
      spec: {
        objective: string;
        acceptance: string;
        owner: string;
        reviewer: string;
        depends?: string[];
      },
    ) {
      const trigger = kit.page
        .locator(
          'ol[aria-label="公开时间线"] button[aria-label^="转任务 #"]:not([disabled])',
        )
        .first();
      await trigger.waitFor();
      await trigger.click();
      const p = panel(kit);
      await p.locator('[aria-label="来源引用"]').waitFor();
      await p.locator('textarea[aria-label="任务目标"]').fill(spec.objective);
      await p.locator('textarea[aria-label="验收条件"]').fill(spec.acceptance);
      await p.locator('select[aria-label="受派人"]').selectOption(spec.owner);
      await p
        .locator('select[aria-label="验收人"]')
        .selectOption(spec.reviewer);
      for (const dep of spec.depends ?? []) {
        const box = p.locator(
          'input[aria-label="依赖任务 ' + dep.slice(0, 8) + '"]',
        );
        await box.waitFor();
        await box.check();
      }
      const res = await postCreate(kit, roomId, () =>
        p.getByRole("button", { name: "创建任务", exact: true }).click(),
      );
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal(res.body.code, "ok");
      return res.body.taskId as string;
    }
    const T3 = await createTaskViaUi(qa1440, room1440, {
      objective: "依赖目标：未完成的上游任务",
      acceptance: "上游验收条件：完成后核对",
      owner: "qa",
      reviewer: "ops",
    });
    await waitCard(qa1440, T3, "proposed", "waiting", "qa 建 T3");
    const T4 = await createTaskViaUi(qa1440, room1440, {
      objective: "依赖未完成的后续任务",
      acceptance: "依赖 T3 验收后开始",
      owner: "qa",
      reviewer: "ops",
      depends: [T3],
    });
    await waitCard(qa1440, T4, "proposed", "waiting", "qa 建依赖任务 T4");
    const t4Accept = await postAction(qa1440, room1440, T4, () =>
      button(qa1440, T4, "接单").click(),
    );
    assert.equal(t4Accept.status, 200);
    await waitCard(qa1440, T4, "accepted", "waiting", "T4 已接单");
    const unmetUi = await postAction(qa1440, room1440, T4, () =>
      button(qa1440, T4, "开始执行").click(),
    );
    assert.equal(unmetUi.status, 409, "依赖未完成开始执行应 409");
    assert.equal(unmetUi.body.code, "dependency_unmet");
    await waitFor(async () => {
      const alert = card(qa1440, T4).locator(
        'p.rooms-tasks-error[role="alert"]',
      );
      return (
        (await alert.count()) > 0 &&
        (await alert.innerText()).includes("依赖任务尚未验收完成，暂不能开始")
      );
    }, "依赖未完成可见反馈");
    assert.equal(
      await card(qa1440, T4).getAttribute("data-state"),
      "accepted",
      "依赖未完成不得出现假执行中",
    );
    assert(!(await card(qa1440, T4).innerText()).includes("次执行记录"));

    // T3 接单→开始执行→尝试不合规外链：只显示中文原因、无 <a>、草稿保留。
    await postAction(qa1440, room1440, T3, () =>
      button(qa1440, T3, "接单").click(),
    );
    await waitCard(qa1440, T3, "accepted", "waiting", "T3 已接单");
    await postAction(qa1440, room1440, T3, () =>
      button(qa1440, T3, "开始执行").click(),
    );
    await waitCard(qa1440, T3, "running", "running", "T3 执行中");
    await button(qa1440, T3, "新建交付版本").click();
    const badForm = card(qa1440, T3).locator('[aria-label="交付版本表单"]');
    await badForm.waitFor();
    await badForm.locator('select[aria-label="交付类型"]').selectOption("link");
    await badForm
      .locator('textarea[aria-label="交付引用"]')
      .fill("https://evil.example.test/leak");
    await badForm
      .locator('textarea[aria-label="交接说明"]')
      .fill("虚构交接：不应被接受");
    await badForm
      .locator('textarea[aria-label="验证方法"]')
      .fill("虚构验证：不应被接受");
    await badForm
      .locator('textarea[aria-label="已知限制"]')
      .fill("虚构限制：不应被接受");
    const badSaved = await postArtifact(qa1440, room1440, T3, () =>
      badForm
        .getByRole("button", { name: "保存为第 1 版", exact: true })
        .click(),
    );
    assert.equal(badSaved.status, 409, JSON.stringify(badSaved.body));
    assert.equal(badSaved.body.code, "artifact_invalid");
    assert.equal(badSaved.body.reason, "domain_not_allowed");
    await waitFor(async () => {
      const alert = card(qa1440, T3).locator(
        'p.rooms-tasks-error[role="alert"]',
      );
      return (
        (await alert.count()) > 0 &&
        (await alert.innerText()).includes("该链接的域名不在允许列表中，已拒绝")
      );
    }, "不合规外链中文原因");
    assert.equal(
      await card(qa1440, T3).locator("a").count(),
      0,
      "被拒链接不得渲染成可点击链接",
    );
    assert.equal(
      await badForm.locator('textarea[aria-label="交付引用"]').inputValue(),
      "https://evil.example.test/leak",
      "被拒后交付草稿保留",
    );

    // ---------- C4. 上游替换使下游进入阻塞（经 HTTP 推进 T1 到 v3） ----------
    const T5 = await createTaskViaUi(qa1440, room1440, {
      objective: "上游替换后的下游任务",
      acceptance: "依赖 T1 已验收版本",
      owner: "qa",
      reviewer: "ops",
      depends: [T1],
    });
    await waitCard(qa1440, T5, "proposed", "waiting", "qa 建 T5");
    await postAction(qa1440, room1440, T5, () =>
      button(qa1440, T5, "接单").click(),
    );
    await waitCard(qa1440, T5, "accepted", "waiting", "T5 已接单");
    const t5Start = await postAction(qa1440, room1440, T5, () =>
      button(qa1440, T5, "开始执行").click(),
    );
    assert.equal(t5Start.status, 200, JSON.stringify(t5Start.body));
    await waitCard(qa1440, T5, "running", "running", "T5 执行中并固定依赖");
    const listedAfterPin = (await rawCall("GET", cTasksPath(room1440), devH))
      .body as Record<string, any>;
    const t5Pinned = listedAfterPin.tasks.find((t: any) => t.taskId === T5);
    assert.equal(t5Pinned.dependencies[0].state, "pinned");
    assert.equal(t5Pinned.dependencies[0].version, 2);
    // dev revise T1 → qa 新 attempt 提交 v3 → ops 验收 v3；T5 被系统阻塞(artifact_changed)。
    const revised = await cAct(room1440, T1, devH, actionBody("revise", 8));
    assert.equal(revised.task.state, "accepted");
    const t1Start3 = await cAct(
      room1440,
      T1,
      qaH,
      actionBody("start", revised.task.version),
    );
    const t1Attempt3 = t1Start3.task.attemptId as string;
    const t1Art3 = await cArtifact(
      room1440,
      T1,
      qaH,
      artifactBody(t1Start3.task.version, t1Attempt3, {
        ref: "虚构 v3：替换后的交付",
      }),
    );
    assert.equal(t1Art3.artifact.version, 3);
    await cAct(room1440, T1, qaH, {
      ...actionBody("submit", t1Start3.task.version),
      artifactId: t1Art3.artifactId,
    });
    const t1Approve3 = await cAct(room1440, T1, opsH, {
      ...actionBody("approve", t1Start3.task.version + 1),
      artifactVersion: 3,
    });
    assert.equal(t1Approve3.task.state, "accepted_done");
    await waitCard(qa1440, T5, "blocked", "blocked", "T5 进入阻塞组");
    await waitFor(async () => {
      const text = await card(qa1440, T5).innerText();
      return (
        text.includes("阻塞原因：上游成果已被替换，需重新确认") &&
        text.includes("第 2 版已失效（上游已替换）") &&
        text.includes("需重新确认")
      );
    }, "T5 阻塞原因与失效依赖文案");
    const t5Actions = await card(qa1440, T5)
      .locator(".rooms-tasks-actions button")
      .allInnerTexts();
    assert.deepEqual(t5Actions, ["取消"], "阻塞任务仅发起人可取消");
    assert(
      !(
        await card(qa1440, T5).locator(".rooms-tasks-actions").innerText()
      ).includes("开始执行"),
      "阻塞任务操作区不含开始执行",
    );

    // ---------- C5. 409 保草稿：旧 expectedVersion 被拒，输入原样保留且不自动重发 ----------
    const t6 = await cCreate(
      room1440,
      devH,
      createBody(room1440, topic1440, sourceSeq, { title: "并发退回竞态任务" }),
    );
    const T6 = t6.taskId as string;
    await cAct(room1440, T6, qaH, actionBody("accept", 1));
    const t6Start = await cAct(room1440, T6, qaH, actionBody("start", 2));
    const t6StartAttempt = t6Start.task.attemptId as string;
    const t6Art1 = await cArtifact(
      room1440,
      T6,
      qaH,
      artifactBody(3, t6StartAttempt),
    );
    await cAct(room1440, T6, qaH, {
      ...actionBody("submit", 3),
      artifactId: t6Art1.artifactId,
    });
    await waitCard(ops1440, T6, "submitted", "reviewing", "ops 看到 T6 待验收");
    // ops 轮询已冻结（document.hidden=true），先填写退回原因但暂不提交。
    const T6ApproveBefore = ops1440.requests.length;
    await button(ops1440, T6, "退回").click();
    const staleBox = card(ops1440, T6).locator(
      'textarea[aria-label="退回原因"]',
    );
    await staleBox.waitFor();
    await staleBox.fill("先填写的原因，不能被清空");
    await waitFor(
      async () =>
        await card(ops1440, T6)
          .getByRole("button", { name: "确认退回第 1 版", exact: true })
          .isEnabled(),
      "T6 退回可确认",
      20,
    );
    await ops1440.page.evaluate(() => {
      Object.defineProperty(document, "hidden", {
        value: true,
        configurable: true,
      });
    });
    // 并发行人（ops 本人经 HTTP）把任务推进到第 2 版提交，页面视图保持陈旧。
    await cAct(
      room1440,
      T6,
      opsH,
      actionBody("return", 4, { artifactVersion: 1, note: "第一次退回" }),
    );
    const t6Start2 = await cAct(room1440, T6, qaH, actionBody("start", 5));
    const t6Art2 = await cArtifact(
      room1440,
      T6,
      qaH,
      artifactBody(6, t6Start2.task.attemptId, { ref: "虚构 v2：竞态后重提" }),
    );
    const t6Submit2 = await cAct(room1440, T6, qaH, {
      ...actionBody("submit", 6),
      artifactId: t6Art2.artifactId,
    });
    assert.equal(t6Submit2.task.version, 7);
    const staleResp = await postAction(ops1440, room1440, T6, () =>
      card(ops1440, T6)
        .getByRole("button", { name: "确认退回第 1 版", exact: true })
        .click(),
    );
    assert.equal(
      staleResp.status,
      409,
      "陈旧退回应 409: " + JSON.stringify(staleResp.body),
    );
    assert.equal(staleResp.sent.expectedVersion, 4, "提交的是页面陈旧版本");
    assert(
      ["stale_revision", "artifact_version_mismatch"].includes(
        staleResp.body.code,
      ),
      "409 码应为 stale_revision/artifact_version_mismatch: " +
        staleResp.body.code,
    );
    await waitFor(async () => {
      const alert = card(ops1440, T6).locator(
        'p.rooms-tasks-error[role="alert"]',
      );
      return (
        (await alert.count()) > 0 &&
        (await alert.innerText()).includes("已重新读取") &&
        (await alert.innerText()).includes("输入已保留")
      );
    }, "409 错误文案含已重新读取与输入已保留");
    assert.equal(
      await card(ops1440, T6)
        .locator('textarea[aria-label="退回原因"]')
        .inputValue(),
      "先填写的原因，不能被清空",
      "409 后退回原因草稿原样保留",
    );
    await waitFor(
      async () => (await card(ops1440, T6).innerText()).includes("版本 v7"),
      "409 后按响应快照更新任务版本",
    );
    const actionsForT6 = () =>
      ops1440.requests.filter(
        (item) =>
          item.method === "POST" && item.path === cActPath(room1440, T6),
      ).length;
    const after409 = actionsForT6();
    await ops1440.page.waitForTimeout(1600);
    assert.equal(actionsForT6(), after409, "409 后不得自动重发");
    assert.equal(ops1440.requests.length >= T6ApproveBefore, true);
    // 解除页面冻结，供后续截图与轮询。
    await ops1440.page.evaluate(() => {
      delete (document as unknown as { hidden?: boolean }).hidden;
    });

    // ---------- C6. 失效来源：后加入成员看不到早期消息，只提示不猜 ----------
    await manage(
      room1440,
      { action: "invite", uid: "new", role: "member" },
      devH,
    );
    await manage(room1440, { action: "accept" }, newH);
    const new1440 = await newKit(1440, 900);
    await signIn(new1440, "new");
    await openRoom(new1440, room1440, topic1440);
    await waitCard(new1440, T1, "accepted_done", "done", "new 看到任务列表");
    const jump = card(new1440, T1).locator(
      'button[aria-label="跳转到来源消息 #' + sourceSeq + '"]',
    );
    assert.equal(await jump.count(), 1, "卡片来源按钮");
    await jump.click();
    await waitFor(async () => {
      const note = panel(new1440).locator("p.rooms-tasks-source-note");
      return (
        (await note.count()) > 0 &&
        (await note.innerText()) === taskUiText.sourceMissing
      );
    }, "失效来源提示");
    assert.equal(
      await new1440.page
        .locator('ol[aria-label="公开时间线"] li[data-seq="' + sourceSeq + '"]')
        .count(),
      0,
      "不可见来源不应被猜测定位",
    );
    // 401 撤权：GET /tasks 401 走既有撤销提示。
    const tasksOnly = new RegExp("/rooms/" + room1440 + "/tasks$");
    let forced401 = 0;
    await new1440.page.route(tasksOnly, (route) => {
      forced401 += 1;
      return route.fulfill({ status: 401, body: "" });
    });
    await waitFor(
      async () =>
        (await new1440.page.locator("section.rooms-tasks").count()) === 0 &&
        (await new1440.page
          .locator(".rooms-note[role=alert]")
          .filter({ hasText: "无权访问" })
          .count()) > 0,
      "面板 401 触发 onRevoke 清屏",
    );
    assert(forced401 >= 1, "应确实收到 401");
    await new1440.page.unroute(tasksOnly);

    // ---------- C7. 旁听只读；410 撤权 ----------
    await panel(lead1440).waitFor();
    await waitFor(
      async () =>
        (await panel(lead1440).innerText()).includes(
          taskUiText.readOnlyObserver,
        ),
      "旁听只读提示",
    );
    assert.equal(
      await panel(lead1440).locator(".rooms-tasks-actions button").count(),
      0,
      "旁听无任何操作按钮",
    );
    assert.equal(
      await panel(lead1440).locator(".rooms-tasks-create").count(),
      0,
      "旁听无创建表单",
    );
    assert.equal(
      await lead1440.page.locator('button[aria-label^="转任务 #"]').count(),
      0,
      "旁听不显示转任务入口",
    );
    assert.equal(
      await lead1440.page
        .locator('button[aria-label^="转任务 #"]:not([disabled])')
        .count(),
      0,
    );
    assert.equal(
      lead1440.requests.filter(
        (item) =>
          item.method === "POST" && item.path.startsWith("/rooms/" + room1440),
      ).length,
      0,
      "旁听只读不发写请求",
    );
    const leadTasks = new RegExp("/rooms/" + room1440 + "/tasks$");
    let forced410 = 0;
    await lead1440.page.route(leadTasks, (route) => {
      forced410 += 1;
      return route.fulfill({ status: 410, body: "" });
    });
    await waitFor(
      async () =>
        (await lead1440.page.locator("section.rooms-tasks").count()) === 0 &&
        (await lead1440.page
          .locator(".rooms-note[role=alert]")
          .filter({ hasText: "无权访问" })
          .count()) > 0,
      "面板 410 触发 onRevoke 清屏",
    );
    assert(forced410 >= 1, "应确实收到 410");

    // ---------- C8. 375：真实点击 接单→开始执行→保存并提交 v1；退回；再提交 v2 并验收 ----------
    const qa375 = await newKit(375, 812);
    const ops375 = await newKit(375, 812);
    await signIn(qa375, "qa");
    await signIn(ops375, "ops");
    await openRoom(qa375, room375, topic375);
    await openRoom(ops375, room375, topic375);
    await waitCard(qa375, task375, "proposed", "waiting", "375 qa 看到待接单");
    const mAccept = await postAction(qa375, room375, task375, () =>
      button(qa375, task375, "接单").click(),
    );
    assert.equal(mAccept.status, 200, JSON.stringify(mAccept.body));
    await waitCard(qa375, task375, "accepted", "waiting", "375 接单后");
    const mStart = await postAction(qa375, room375, task375, () =>
      button(qa375, task375, "开始执行").click(),
    );
    assert.equal(mStart.status, 200, JSON.stringify(mStart.body));
    await waitCard(qa375, task375, "running", "running", "375 开始执行后");
    await button(qa375, task375, "新建交付版本").click();
    const mForm1 = card(qa375, task375).locator('[aria-label="交付版本表单"]');
    await mForm1.waitFor();
    await mForm1
      .locator('textarea[aria-label="交付引用"]')
      .fill("移动端 v1：交付说明");
    await mForm1
      .locator('textarea[aria-label="交接说明"]')
      .fill("移动端交接 v1");
    await mForm1
      .locator('textarea[aria-label="验证方法"]')
      .fill("移动端验证 v1");
    await mForm1
      .locator('textarea[aria-label="已知限制"]')
      .fill("移动端限制 v1");
    const mSaved1 = await postArtifact(qa375, room375, task375, () =>
      mForm1
        .getByRole("button", { name: "保存为第 1 版", exact: true })
        .click(),
    );
    assert.equal(mSaved1.status, 200, JSON.stringify(mSaved1.body));
    await waitFor(
      async () =>
        (await card(qa375, task375).innerText()).includes("已保存第 1 版"),
      "375 保存第 1 版",
    );
    const mSubmit1 = await postAction(qa375, room375, task375, () =>
      button(qa375, task375, "提交第 1 版").click(),
    );
    assert.equal(mSubmit1.status, 200, JSON.stringify(mSubmit1.body));
    await waitCard(qa375, task375, "submitted", "reviewing", "375 提交 v1 后");
    // ops375：退回。
    await waitCard(
      ops375,
      task375,
      "submitted",
      "reviewing",
      "375 ops 看到待验收",
    );
    await button(ops375, task375, "退回").click();
    await card(ops375, task375)
      .locator('textarea[aria-label="退回原因"]')
      .fill("移动端退回：请补充步骤");
    const mConfirm = card(ops375, task375).getByRole("button", {
      name: "确认退回第 1 版",
      exact: true,
    });
    await waitFor(async () => await mConfirm.isEnabled(), "375 退回可确认", 20);
    const mReturn = await postAction(ops375, room375, task375, () =>
      mConfirm.click(),
    );
    assert.equal(mReturn.status, 200, JSON.stringify(mReturn.body));
    await waitCard(ops375, task375, "accepted", "waiting", "375 退回后");
    await waitFor(
      async () =>
        (await card(ops375, task375).innerText()).includes(
          "上次退回：移动端退回：请补充步骤",
        ),
      "375 显示上次退回原因",
    );
    // qa375：再次开工、保存并提交 v2。
    await waitCard(qa375, task375, "accepted", "waiting", "375 qa 看到退回后");
    await postAction(qa375, room375, task375, () =>
      button(qa375, task375, "开始执行").click(),
    );
    await waitCard(qa375, task375, "running", "running", "375 第二次开工");
    await waitFor(
      async () =>
        (await card(qa375, task375).innerText()).includes("第 2 次执行记录"),
      "375 第 2 次执行记录",
    );
    await button(qa375, task375, "新建交付版本").click();
    const mForm2 = card(qa375, task375).locator('[aria-label="交付版本表单"]');
    await mForm2.waitFor();
    await mForm2
      .locator('textarea[aria-label="交付引用"]')
      .fill("移动端 v2：补充步骤后的交付");
    await mForm2
      .locator('textarea[aria-label="交接说明"]')
      .fill("移动端交接 v2");
    await mForm2
      .locator('textarea[aria-label="验证方法"]')
      .fill("移动端验证 v2");
    await mForm2
      .locator('textarea[aria-label="已知限制"]')
      .fill("移动端限制 v2");
    const mSaved2 = await postArtifact(qa375, room375, task375, () =>
      mForm2
        .getByRole("button", { name: "保存为第 2 版", exact: true })
        .click(),
    );
    assert.equal(mSaved2.status, 200, JSON.stringify(mSaved2.body));
    await waitFor(
      async () =>
        (await card(qa375, task375).innerText()).includes("已保存第 2 版"),
      "375 保存第 2 版",
    );
    const mSubmit2 = await postAction(qa375, room375, task375, () =>
      button(qa375, task375, "提交第 2 版").click(),
    );
    assert.equal(mSubmit2.status, 200, JSON.stringify(mSubmit2.body));
    await waitCard(qa375, task375, "submitted", "reviewing", "375 提交 v2 后");
    await waitFor(
      async () =>
        (await timelineText(qa375)).includes("任务交付已提交（第 2 版）"),
      "375 时间线通知提交第 2 版",
    );
    await shot(qa375.page, "docs/rooms-tasks-375.png");
    // ops375：验收第 2 版。
    await waitCard(
      ops375,
      task375,
      "submitted",
      "reviewing",
      "375 ops 看到第 2 版",
    );
    const mApprove = await postAction(ops375, room375, task375, () =>
      card(ops375, task375)
        .getByRole("button", { name: "验收第 2 版", exact: true })
        .click(),
    );
    assert.equal(mApprove.status, 200, JSON.stringify(mApprove.body));
    await waitCard(
      ops375,
      task375,
      "accepted_done",
      "done",
      "375 验收第 2 版后",
    );
    await waitFor(
      async () =>
        (await timelineText(ops375)).includes("任务交付已验收（第 2 版）"),
      "375 时间线通知验收第 2 版",
    );
    assert.equal(await openCalls(qa375), 0);
    assert.equal(await openCalls(ops375), 0);
    assert.equal(qa375.context.pages().length, 1);
    assert.equal(ops375.context.pages().length, 1);
    const width375 = await ops375.page.evaluate(() => ({
      client: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
    assert(
      width375.scroll <= width375.client + 1,
      "375 验收页无横向溢出: " + JSON.stringify(width375),
    );
    const row375 = await one(
      "SELECT state, version FROM room_task WHERE tenant=$1 AND id=$2",
      tenant,
      task375,
    );
    assert.equal(row375.state, "accepted_done");
    assert.equal(row375.version, 8);

    // ---------- C9. 1440 面板截图 ----------
    await waitCard(dev1440, T1, "accepted_done", "done", "dev 看到 T1 已验收");
    await waitCard(dev1440, T5, "blocked", "blocked", "dev 看到 T5 阻塞");
    await waitFor(
      async () =>
        (await panel(dev1440).innerText()).includes(
          "阻塞原因：上游成果已被替换",
        ),
      "1440 面板含阻塞分组",
    );
    await shot(dev1440.page, "docs/rooms-tasks-1440.png");

    // ---------- C10. 协作能力关闭：面板不渲染、不请求、不 revoke ----------
    await withEnv({ WB_ROOM_COLLAB_V1: "false" }, async () => {
      const legacy = await newKit(1440, 900);
      await signIn(legacy, "dev");
      await legacy.page
        .getByRole("button", { name: "协作室", exact: true })
        .click();
      const picker = legacy.page.locator('select[aria-label="选择房间"]');
      await picker.waitFor();
      await picker
        .locator('option[value="' + room375 + '"]')
        .waitFor({ state: "attached" });
      await picker.selectOption(room375);
      await legacy.page.locator('textarea[aria-label="公开发言"]').waitFor();
      await legacy.page.waitForTimeout(900);
      assert.equal(
        await legacy.page.locator("section.rooms-tasks").count(),
        0,
        "协作能力关闭时任务面板不渲染",
      );
      assert.equal(
        await legacy.page
          .locator(".rooms-note[role=alert]")
          .filter({ hasText: "无权访问" })
          .count(),
        0,
        "能力关闭不得撤销房间",
      );
      assert.equal(
        legacy.requests.filter((item) =>
          item.path.split("?")[0].endsWith("/tasks"),
        ).length,
        0,
        "能力关闭时不请求 /tasks",
      );
    });

    // ---------- C11. 全流程零脚本错误、除显式外链点击外零外域请求 ----------
    for (const kit of kits) {
      if (kit.page.isClosed()) continue;
      assert.deepEqual(
        kit.errors,
        [],
        "页面脚本错误: " + kit.errors.join("; "),
      );
    }
    for (const kit of kits) {
      if (kit === ops1440) continue;
      assert.deepEqual(kit.external, [], "除显式外链点击外零外域请求");
    }
    assert(ops1440.external.length >= 1, "显式外链点击应产生外域导航尝试");
    for (const url of ops1440.external)
      assert(
        url.startsWith("https://docs.example.test/reports/137"),
        "外域请求只能来自显式点击的锚点地址: " + url,
      );
    assert.equal(
      kits
        .flatMap((kit) => kit.requests)
        .filter((item) => item.path.startsWith("/duet/rpc")).length,
      0,
      "全部网页流程零 /duet/rpc",
    );
    console.log(
      "C 1440 主流程、409 保草稿、外链显式打开、失效来源、只读撤权、375 操作与双截图通过",
    );
  }
} finally {
  restoreEnv();
  if (browser) await browser.close().catch(() => {});
  if (app) await app.close().catch(() => {});
  await db.close().catch(() => {});
  pg.stop();
}
