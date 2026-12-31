import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  COLLAB_FLAG,
  COLLAB_VERSION,
  collabV1Enabled,
  negotiate,
  negotiation,
  negotiationRequest,
  collabRequest,
  expectedTurns,
  collabPublicEvent,
  publicAuthor,
  controlMatrix,
  controlPhases,
  controlActions,
  controlBoundaries,
  controlRequest,
  controlVerdict,
  requestVerdict,
  payloadDigest,
  retryByCode,
  retryFor,
  transportRetry,
  resultCodes,
  retries,
  deliveries,
  eventKinds,
  privateTodo,
  todoVerdict,
  todoStates,
  todoActionNames,
  todoActionsFor,
  failureNotices,
  limits,
  schemas,
  type ControlAction,
  type ControlPhase,
} from "../packages/contracts/room.ts";

type Fixture = {
  version: number;
  flag: { name: string; cases: any[] };
  negotiation: { positive: any; cases: any[] };
  contexts: Record<string, any>;
  todoViews: Record<string, any>;
  requests: any[];
  publicEvents: any[];
  controls: {
    states: any[];
    boundaries: any[];
    requests: any[];
  };
  results: any[];
  transport: { id: string; retry: string; note: string };
  todos: any[];
  legacy: Record<string, any> & {
    v1: { path: string; sha256: string };
    v2: { path: string; sha256: string };
  };
};

const fixture: Fixture = JSON.parse(
  readFileSync(new URL("./fixtures/room-collab.json", import.meta.url), "utf8"),
);

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([key, nested]) => [
      key,
      ...keysOf(nested),
    ]);
  return [];
}

const publicForbidden = [
  "tid",
  "threadId",
  "draft",
  "toolLog",
  "token",
  "directory",
  "profileId",
];
const todoForbidden = [
  "tid",
  "threadId",
  "draft",
  "toolLog",
  "token",
  "directory",
];

function assertPrivateFree(value: unknown, forbidden: string[], label: string) {
  const found = keysOf(value).filter((key) => forbidden.includes(key));
  assert.deepEqual(found, [], label + " 泄露私有键: " + found.join(","));
}

function context(name: string) {
  const value = fixture.contexts[name];
  assert.ok(value, "缺少 context: " + name);
  return value;
}

function viewOf(name: string) {
  const value = fixture.todoViews[name];
  assert.ok(value, "缺少 todoView: " + name);
  return value;
}

function storedOf(testCase: any) {
  if (!testCase.stored) return undefined;
  return {
    requestId: testCase.stored.requestId,
    roomId: testCase.stored.roomId,
    topicId: testCase.stored.topicId,
    actorUid: testCase.stored.actorUid,
    digest: payloadDigest(testCase.stored.payload),
  };
}

// 1. 版本、功能位与开关矩阵
assert.equal(COLLAB_VERSION, fixture.version, "合同版本");
assert.equal(COLLAB_FLAG, fixture.flag.name, "功能位名称");
assert.equal(COLLAB_FLAG, "WB_ROOM_COLLAB_V1");
for (const testCase of fixture.flag.cases) {
  assert.equal(collabV1Enabled(testCase.env), testCase.expect, testCase.id);
  assert.equal(typeof collabV1Enabled(testCase.env), "boolean", testCase.id);
}
assert.equal(collabV1Enabled({}), false, "功能位默认关闭");
console.log("OK flag matrix", fixture.flag.cases.length);

// 2. 能力协商
assert.equal(
  negotiation.safeParse(fixture.negotiation.positive).success,
  true,
  "协商成功响应",
);
assert.equal(negotiationRequest.safeParse({ collabV1: true }).success, true);
for (const bad of [
  { agentsV2: true },
  { collabV1: true },
  { agentsV2: true, collabV1: false },
  { agentsV2: true, collabV1: true, tid: "local-thread" },
]) {
  assert.equal(
    negotiation.safeParse(bad).success,
    false,
    "协商成功响应拒绝 " + JSON.stringify(bad),
  );
}
for (const testCase of fixture.negotiation.cases) {
  const decision = negotiate(testCase.env, testCase.flags);
  assert.equal(decision.code, testCase.expect, testCase.id);
  assert.equal(
    decision.pushCollab,
    testCase.expect === "ok",
    testCase.id + " 仅在协商成功时推送新版字段",
  );
}
assert.deepEqual(
  Object.keys(schemas).sort(),
  [
    "controlRequest",
    "negotiation",
    "negotiationRequest",
    "privateTodo",
    "publicAuthor",
    "publicEvent",
    "request",
    "result",
  ],
  "概念 schema 映射",
);
console.log("OK negotiation", fixture.negotiation.cases.length);

// 3. 上下文自身一致性：调用者必须在成员表中且角色一致
for (const [name, scope] of Object.entries(fixture.contexts)) {
  const self = scope.members.find(
    (member: any) => member.uid === scope.caller.uid,
  );
  assert.ok(self, name + " 调用者应在成员表");
  assert.equal(self.role, scope.caller.role, name + " 调用者角色一致");
  if (self.role === "host" || self.role === "member")
    assert.equal(self.authorized, true, name + " 活跃成员授权有效");
}

// 载荷摘要稳定且与键顺序无关
assert.equal(
  payloadDigest({ b: 1, a: [2, { d: 4, c: 3 }] }),
  payloadDigest({ a: [2, { c: 3, d: 4 }], b: 1 }),
  "载荷摘要与键顺序无关",
);
assert.notEqual(
  payloadDigest({ a: 1 }),
  payloadDigest({ a: 2 }),
  "不同载荷摘要不同",
);

// 4. Request：正例、负例、expectedTurns 与幂等重放
const okModes = new Set<string>();
for (const testCase of fixture.requests) {
  assert.ok(
    testCase.id && typeof testCase.expect === "string",
    "用例含 id/expect",
  );
  const parsed = collabRequest.safeParse(testCase.request);
  if (testCase.expect === "invalid") {
    assert.equal(parsed.success, false, testCase.id + " 应被 schema 拒绝");
    continue;
  }
  assert.ok(
    parsed.success,
    testCase.id +
      " 应通过 schema: " +
      (parsed.success ? "" : JSON.stringify(parsed.error.issues)),
  );
  if (!parsed.success) continue;
  assertPrivateFree(testCase.request, publicForbidden, testCase.id);
  const verdict = requestVerdict(
    parsed.data,
    context(testCase.scope),
    storedOf(testCase),
  );
  assert.equal(verdict, testCase.expect, testCase.id + " 裁决");
  if (testCase.expect === "ok") {
    okModes.add(parsed.data.mode);
    assert.ok(testCase.expected, testCase.id + " 正例应附 expectedTurns");
    const plan = expectedTurns(parsed.data);
    assert.deepEqual(plan, testCase.expected, testCase.id + " expectedTurns");
    assert.equal(plan.totalTurns, plan.turns.length, testCase.id + " 次数");
    assert.equal(plan.mode, parsed.data.mode, testCase.id + " 模式");
    assert.ok(
      plan.turns.every((turn, index) => turn.index === index + 1),
      testCase.id + " turn 序号连续",
    );
    assert.equal(
      plan.totalTurns,
      parsed.data.targets.length * (parsed.data.rounds ?? 1),
      testCase.id + " 次数为目标数乘轮数",
    );
  }
}
assert.deepEqual(
  [...okModes].sort(),
  ["chain", "discuss", "independent", "solo"],
  "覆盖四种模式正例",
);
console.log("OK requests", fixture.requests.length);

// 5. 公开事件：字段、作者、类型、送达状态与隐私
const authorKinds = new Set<string>();
const seenKinds = new Set<string>();
const seenDeliveries = new Set<string>();
for (const testCase of fixture.publicEvents) {
  const parsed = collabPublicEvent.safeParse(testCase.event);
  if (testCase.expect === "invalid") {
    assert.equal(parsed.success, false, testCase.id + " 应被 schema 拒绝");
    continue;
  }
  assert.equal(testCase.expect, "ok", testCase.id);
  assert.ok(
    parsed.success,
    testCase.id +
      " 应通过 schema: " +
      (parsed.success ? "" : JSON.stringify(parsed.error.issues)),
  );
  if (!parsed.success) continue;
  assertPrivateFree(testCase.event, publicForbidden, testCase.id);
  authorKinds.add(testCase.event.author.kind);
  seenKinds.add(testCase.event.kind);
  seenDeliveries.add(testCase.event.delivery);
  assert.equal(
    parsed.data.agentId !== undefined,
    testCase.event.author.kind === "agent",
    testCase.id + " agentId 当且仅当作者为 agent",
  );
}
assert.deepEqual(
  [...authorKinds].sort(),
  ["agent", "member", "system"],
  "覆盖三种作者",
);
assert.equal(publicAuthor.safeParse({ kind: "system" }).success, true);
assert.equal(
  publicAuthor.safeParse({ kind: "system", uid: "dev" }).success,
  false,
  "system 作者不得带 uid",
);
assert.equal(
  publicAuthor.safeParse({ kind: "agent", uid: "dev", alias: "A" }).success,
  true,
);
assert.equal(
  publicAuthor.safeParse({ kind: "agent", uid: "dev", alias: "G" }).success,
  false,
  "agent 别名仅 A 到 F",
);
assert.deepEqual(
  [...seenKinds].sort(),
  [...eventKinds].sort(),
  "覆盖所有事件类型",
);
assert.deepEqual(
  [...seenDeliveries].sort(),
  [...deliveries].sort(),
  "覆盖四种送达状态",
);
for (const text of Object.values(failureNotices)) {
  assert.ok(
    fixture.publicEvents.some(
      (testCase) =>
        testCase.expect === "ok" &&
        testCase.event.kind === "answer" &&
        testCase.event.text === text,
    ),
    "固定失败文案缺少正例: " + text,
  );
}
assert.ok(
  fixture.publicEvents.some(
    (testCase) =>
      testCase.expect === "ok" &&
      testCase.event.author.kind === "agent" &&
      testCase.event.text.startsWith("【A · ") &&
      testCase.event.text.includes("】\n"),
  ),
  "Agent 公开答复前缀正例",
);
// 负例里所有含私有键的事件都必须是因为 schema 拒绝
for (const testCase of fixture.publicEvents.filter((item) =>
  item.id.includes("unknown-key"),
)) {
  assert.ok(
    keysOf(testCase.event).some((key) => publicForbidden.includes(key)),
    testCase.id + " 应含待拒绝私有键",
  );
}
console.log("OK public events", fixture.publicEvents.length);

// 6. 控制：6 动作 x 4 阶段状态表、边界、权限与幂等
assert.equal(
  fixture.controls.states.length,
  controlActions.length * controlPhases.length,
  "状态表覆盖 6 动作 x 4 阶段",
);
const seenStates = new Set<string>();
for (const testCase of fixture.controls.states) {
  seenStates.add(testCase.action + "/" + testCase.phase);
  const cell =
    controlMatrix[testCase.action as ControlAction]?.[
      testCase.phase as ControlPhase
    ];
  assert.ok(cell, testCase.id + " 状态单元格存在");
  assert.equal(cell.code, testCase.code, testCase.id + " 去向码");
  assert.equal(cell.retry, testCase.retry, testCase.id + " 重试");
  assert.ok(
    (retries as readonly string[]).includes(cell.retry),
    testCase.id + " 重试枚举合法",
  );
  if ((resultCodes as readonly string[]).includes(cell.code))
    assert.equal(
      cell.retry,
      retryByCode[cell.code as keyof typeof retryByCode],
      testCase.id + " 去向码作为 Result.code 时 retry 与 retryByCode 交叉一致",
    );
  assert.ok(cell.effect.length > 0 && cell.recover.length > 0, testCase.id);
}
for (const action of controlActions)
  for (const phase of controlPhases)
    assert.ok(seenStates.has(action + "/" + phase), action + "/" + phase);

const seenBoundaries = new Set<string>();
for (const testCase of fixture.controls.boundaries) {
  seenBoundaries.add(testCase.key);
  const boundary = (controlBoundaries as Record<string, any>)[testCase.key];
  assert.ok(boundary, testCase.id + " 边界存在");
  assert.equal(boundary.code, testCase.code, testCase.id + " 边界结果码");
  assert.equal(boundary.retry, testCase.retry, testCase.id + " 边界重试");
  assert.ok(
    (resultCodes as readonly string[]).includes(boundary.code),
    testCase.id + " 边界结果码属于 Result.code",
  );
  assert.equal(
    boundary.retry,
    retryByCode[boundary.code as keyof typeof retryByCode],
    testCase.id + " 边界 retry 与 retryByCode 交叉一致",
  );
}
assert.deepEqual(
  [...seenBoundaries].sort(),
  Object.keys(controlBoundaries).sort(),
  "覆盖四类边界",
);
// 每个边界按自身 code/retry 组装为 Result 必须通过 schema；denied 不得配 new_request_after_change
const resultIdentifiers = fixture.results[0].result;
for (const [key, boundary] of Object.entries(controlBoundaries)) {
  const boundaryResult = {
    requestId: "req-boundary-" + key,
    roomId: resultIdentifiers.roomId,
    topicId: resultIdentifiers.topicId,
    code: boundary.code,
    revision: 1,
    retry: boundary.retry,
  };
  assert.equal(
    schemas.result.safeParse(boundaryResult).success,
    true,
    "边界 " + key + " 生成的 Result 应通过 schema",
  );
}
assert.equal(
  schemas.result.safeParse({
    requestId: "req-boundary-roster-changed",
    roomId: resultIdentifiers.roomId,
    topicId: resultIdentifiers.topicId,
    code: "denied",
    revision: 1,
    retry: "new_request_after_change",
  }).success,
  false,
  "denied 不得搭配 new_request_after_change",
);

const okControlActions = new Set<string>();
for (const testCase of fixture.controls.requests) {
  assert.ok(
    testCase.id && typeof testCase.expect === "string",
    "用例含 id/expect",
  );
  const parsed = controlRequest.safeParse(testCase.control);
  if (testCase.expect === "invalid") {
    assert.equal(parsed.success, false, testCase.id + " 应被 schema 拒绝");
    continue;
  }
  assert.ok(
    parsed.success,
    testCase.id +
      " 应通过 schema: " +
      (parsed.success ? "" : JSON.stringify(parsed.error.issues)),
  );
  if (!parsed.success) continue;
  assertPrivateFree(testCase.control, publicForbidden, testCase.id);
  const verdict = controlVerdict(
    parsed.data,
    context(testCase.scope),
    storedOf(testCase),
  );
  assert.equal(verdict, testCase.expect, testCase.id + " 裁决");
  if (testCase.expect === "ok") okControlActions.add(parsed.data.action);
}
assert.deepEqual(
  [...okControlActions].sort(),
  [...controlActions].sort(),
  "六个控制动作均有正例",
);
console.log(
  "OK controls",
  fixture.controls.states.length + fixture.controls.requests.length,
);

// 7. 结果与重试矩阵
const positiveCodes = new Set<string>();
for (const testCase of fixture.results) {
  const parsed = schemas.result.safeParse(testCase.result);
  if (testCase.expect === "invalid") {
    assert.equal(parsed.success, false, testCase.id + " 应被 schema 拒绝");
    continue;
  }
  assert.equal(testCase.expect, "ok", testCase.id);
  assert.ok(
    parsed.success,
    testCase.id +
      " 应通过 schema: " +
      (parsed.success ? "" : JSON.stringify(parsed.error.issues)),
  );
  if (!parsed.success) continue;
  assertPrivateFree(testCase.result, publicForbidden, testCase.id);
  assert.equal(
    parsed.data.retry,
    retryFor(parsed.data.code),
    testCase.id + " 重试由结果码唯一确定",
  );
  assert.equal(parsed.data.retry, retryByCode[parsed.data.code], testCase.id);
  positiveCodes.add(parsed.data.code);
}
assert.deepEqual(
  [...positiveCodes].sort(),
  [...resultCodes].sort(),
  "覆盖全部结果码",
);
assert.equal(fixture.transport.retry, "same_request_id");
assert.equal(transportRetry, fixture.transport.retry, "传输未决重试");
assert.equal(retryFor("uncertain"), "reconcile_receipt");
assert.equal(retryFor("stale_revision"), "new_request_after_change");
assert.equal(retryFor("conflict"), "new_request_after_change");
assert.equal(retryFor("close" as any), undefined, "未知结果码不映射");
const usedRetries = new Set<string>([
  ...Object.values(retryByCode),
  transportRetry,
]);
assert.deepEqual(
  [...usedRetries].sort(),
  [...retries].sort(),
  "覆盖全部重试策略",
);
console.log("OK results", fixture.results.length);

// 8. 私有待办：本人可读、他人与跨房统一 404、泄漏拒绝
const todoAllowedKeys = [
  "todoId",
  "roomId",
  "topicId",
  "requestId",
  "ownerUid",
  "state",
  "revision",
  "expiresAtMs",
  "publicSeq",
  "profileId",
  "actions",
];
const positiveTodoStates = new Set<string>();
for (const testCase of fixture.todos) {
  const view = viewOf(testCase.view);
  if (testCase.todo === null) {
    assert.equal(testCase.expect, "not_found", testCase.id);
    assert.equal(todoVerdict(null, view), "not_found", testCase.id);
    continue;
  }
  const parsed = privateTodo.safeParse(testCase.todo);
  if (testCase.expect === "invalid") {
    assert.equal(parsed.success, false, testCase.id + " 应被 schema 拒绝");
    continue;
  }
  assert.ok(
    parsed.success,
    testCase.id +
      " 应通过 schema: " +
      (parsed.success ? "" : JSON.stringify(parsed.error.issues)),
  );
  if (!parsed.success) continue;
  assertPrivateFree(testCase.todo, todoForbidden, testCase.id);
  assert.deepEqual(
    Object.keys(testCase.todo).filter((key) => !todoAllowedKeys.includes(key)),
    [],
    testCase.id + " 正例不得夹带未知字段",
  );
  const verdict = todoVerdict(parsed.data, view);
  assert.equal(verdict, testCase.expect, testCase.id + " 裁决");
  if (testCase.expect === "ok") {
    positiveTodoStates.add(parsed.data.state);
    assert.equal(parsed.data.ownerUid, view.callerUid, testCase.id + " 仅本人");
    assert.deepEqual(
      parsed.data.actions,
      todoActionsFor(parsed.data.state),
      testCase.id + " 动作由状态计算",
    );
    for (const action of parsed.data.actions)
      assert.ok(
        (todoActionNames as readonly string[]).includes(action),
        testCase.id + " 动作名合法",
      );
  }
}
assert.deepEqual(
  [...positiveTodoStates].sort(),
  [...todoStates].sort(),
  "覆盖全部待办状态",
);
for (const testCase of fixture.todos.filter((item) =>
  item.id.startsWith("todo-leak-"),
)) {
  assert.ok(
    keysOf(testCase.todo).some(
      (key) => todoForbidden.includes(key) || !todoAllowedKeys.includes(key),
    ),
    testCase.id + " 应含泄漏或未知字段",
  );
}
console.log("OK todos", fixture.todos.length);

// 9. 旧协议 fixture 字节不变且原样可读
for (const key of ["v1", "v2"] as const) {
  const legacy = fixture.legacy[key];
  const raw = readFileSync(legacy.path, "utf8");
  assert.equal(sha256(raw), legacy.sha256, legacy.path + " 字节保持不变");
  const parsed = JSON.parse(raw);
  assert.ok(
    Array.isArray(parsed) && parsed.length > 0,
    legacy.path + " 仍为 request/response 样例",
  );
  for (const entry of parsed) {
    assert.ok(entry.request && entry.response, legacy.path + " 结构保持");
    assert.equal(
      collabRequest.safeParse(entry.request).success,
      false,
      legacy.path + " 旧请求不得被识别为 collabV1 请求",
    );
  }
  for (const forbidden of [
    "collabV1",
    "topicId",
    "requestId",
    "expectedRevision",
    "sourceSeq",
    "todoId",
    "profileId",
  ]) {
    assert.ok(
      !keysOf(parsed).includes(forbidden),
      legacy.path + " 不应含新字段 " + forbidden,
    );
  }
  assert.ok(!raw.includes("collabV1"), legacy.path);
}
console.log("OK legacy fixtures");

// 10. 合同模块边界与文档 / 配置防漂移
const collabSource = readFileSync("packages/contracts/room-collab.ts", "utf8");
const imports = [...collabSource.matchAll(/from\s+"([^"]+)"/g)].map(
  (match) => match[1],
);
assert.deepEqual(
  imports,
  ["zod"],
  "room-collab.ts 只依赖 zod，不连层或反向导入",
);
const roomSource = readFileSync("packages/contracts/room.ts", "utf8");
assert.ok(
  roomSource.includes('export * from "./room-collab.ts";'),
  "room.ts 仅追加 room-collab.ts 重导出",
);
for (const line of [
  'export type { RoomInput } from "../adapters/room-feishu.ts";',
  'export type Slot = "A" | "B" | "C" | "D" | "E" | "F";',
  "export type PublicEvent = { seq: number; actor: string; text: string };",
  "export type VerifiedSender = { tenant: string; uid: string; epoch: number };",
  "export type RoomResult = { code: string; roomId?: string; seq?: number };",
]) {
  assert.ok(roomSource.includes(line), "room.ts 旧导出保持不变: " + line);
}

const doc = readFileSync("docs/room-collab.md", "utf8");
for (const token of [
  "WB_ROOM_COLLAB_V1",
  "默认关闭",
  "agentsV2",
  "collabV1",
  "tid",
  "profileId",
  "same_request_id",
  "reconcile_receipt",
  "new_request_after_change",
  "生成中",
  "预览中",
  "已提交",
  "已送达",
]) {
  assert.ok(doc.includes(token), "room-collab.md 缺少 " + token);
}
for (const action of controlActions) {
  assert.ok(doc.includes(action), "room-collab.md 缺少控制动作 " + action);
  for (const phase of controlPhases) {
    const cell = controlMatrix[action][phase];
    const label = action + "/" + phase;
    assert.ok(doc.includes(cell.code), "room-collab.md 缺少去向码 " + label);
    assert.ok(doc.includes(cell.effect), "room-collab.md 缺少影响 " + label);
    assert.ok(doc.includes(cell.recover), "room-collab.md 缺少恢复 " + label);
  }
}
for (const boundary of Object.values(controlBoundaries)) {
  assert.ok(doc.includes(boundary.effect), "room-collab.md 缺少边界影响");
  assert.ok(doc.includes(boundary.recover), "room-collab.md 缺少边界恢复");
  const row = doc.split("\n").find((line) => line.includes(boundary.effect));
  assert.ok(
    row !== undefined &&
      row.includes("| " + boundary.code + " |") &&
      row.endsWith("| " + boundary.retry + " |"),
    "room-collab.md 边界行的结果码与重试须与合同一致",
  );
}
for (const delivery of deliveries)
  assert.ok(doc.includes(delivery), "room-collab.md 缺少送达状态 " + delivery);
for (const retry of retries)
  assert.ok(doc.includes(retry), "room-collab.md 缺少重试策略 " + retry);
for (const code of resultCodes)
  assert.ok(doc.includes(code), "room-collab.md 缺少结果码 " + code);
for (const consumer of [
  "B01",
  "B02",
  "B07",
  "CTRL",
  "B06",
  "B03",
  "B04",
  "B05",
]) {
  assert.ok(doc.includes(consumer), "room-collab.md 缺少消费者 " + consumer);
}
assert.ok(doc.includes("不接生产路由"), "room-collab.md 说明单不接生产路由");
assert.ok(doc.includes("不新增迁移"), "room-collab.md 说明不新增迁移");

for (const path of ["docs/room-v1.md", "docs/room-web.md"]) {
  const text = readFileSync(path, "utf8");
  for (const token of [
    "room-collab.md",
    "WB_ROOM_COLLAB_V1",
    "collabV1",
    "agentsV2",
    "默认关闭",
  ]) {
    assert.ok(text.includes(token), path + " 缺少 " + token);
  }
}

const env = readFileSync(".env.example", "utf8");
assert.match(
  env,
  /默认关闭[^\n]*\nWB_ROOM_COLLAB_V1=$/m,
  ".env.example 登记 WB_ROOM_COLLAB_V1 默认关闭",
);
const deploy = readFileSync("docs/部署与恢复.md", "utf8").split(
  "## 发布预构建产物",
)[0];
const deployRow = deploy
  .split("\n")
  .find((line) => line.includes("| WB_ROOM_COLLAB_V1 |"));
assert.ok(deployRow, "部署与恢复.md 登记 WB_ROOM_COLLAB_V1");
assert.match(deployRow!, /默认关闭/);
assert.match(deployRow!, /room-collab\.md/);
assert.equal(limits.perMinute, 12, "每房每分钟派发上限沿用 12");
console.log("OK docs and config");
console.log("room-collab-contract OK");
