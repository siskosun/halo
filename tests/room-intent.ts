import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  collabRequest,
  controlActions,
  controlRequest,
  expectedTurns,
  limits,
  type CollabMode,
} from "../packages/contracts/room-collab.ts";
import { isLegacyRoomCommand, parseRoom } from "../packages/domain/room.ts";
import {
  intentNotices,
  parseIntent,
  trustedIntentSources,
  type IntentResult,
} from "../packages/domain/room-intent.ts";

type FixtureCase = { id: string; input: any; expect: IntentResult };
type Fixture = { version: number; cases: FixtureCase[] };

const fixture: Fixture = JSON.parse(
  readFileSync(new URL("./fixtures/room-intent.json", import.meta.url), "utf8"),
);

assert.equal(fixture.version, 1, "fixture 版本");
assert.ok(Array.isArray(fixture.cases) && fixture.cases.length >= 60);
assert.deepEqual(
  [...trustedIntentSources],
  ["member_mention", "web_member", "owner_direct"],
);

// 1. 逐行断言 fixture，并确认解析器不修改输入。
const ids = new Set<string>();
for (const testCase of fixture.cases) {
  assert.ok(
    testCase.id && !ids.has(testCase.id),
    "用例 id 唯一: " + testCase.id,
  );
  ids.add(testCase.id);
  const before = JSON.stringify(testCase.input);
  const actual = parseIntent(testCase.input);
  assert.deepEqual(actual, testCase.expect, testCase.id);
  assert.equal(
    JSON.stringify(testCase.input),
    before,
    testCase.id + " 不得修改输入",
  );
}
console.log("OK fixture", fixture.cases.length);

// 2. 旧 parseRoom 行为回归（本单只追加谓词，不改旧语义）。
assert.deepEqual(parseRoom("开房"), { kind: "开房" });
assert.deepEqual(parseRoom("暂停"), { kind: "暂停" });
assert.deepEqual(parseRoom("讨论 2轮 这个方案有没有风险"), {
  kind: "discussion",
  question: "这个方案有没有风险",
  rounds: 2,
});
assert.deepEqual(parseRoom("A 这个方案"), {
  kind: "question",
  slot: "A",
  question: "这个方案",
});
assert.deepEqual(parseRoom("补充 还要看日志"), {
  kind: "supplement",
  question: "还要看日志",
});
assert.deepEqual(parseRoom("讨论 4轮 x"), { kind: "invalid" });
assert.deepEqual(parseRoom("补充"), { kind: "invalid" });
assert.deepEqual(parseRoom("随便聊聊"), { kind: "help" });
for (const text of [
  "开房",
  "加入",
  "状态",
  "暂停",
  "继续",
  "结束",
  "退出",
  "讨论 2轮 这个方案",
  "补充 还要看日志",
  "A 这个方案",
  "讨论 4轮 x",
  "补充",
])
  assert.equal(isLegacyRoomCommand(text), true, "旧命令: " + text);
for (const text of [
  "请青禾看看这个方案有没有风险",
  "先暂停一下",
  "补充一下：还要看日志",
  "青禾、星火各看一次：这个超时问题怎么复现",
])
  assert.equal(isLegacyRoomCommand(text), false, "非旧命令: " + text);

// 3. 源码约束：只允许依赖合同与 room.ts；禁止 I/O、时钟、随机、进程环境与网络。
const source = readFileSync(
  new URL("../packages/domain/room-intent.ts", import.meta.url),
  "utf8",
);
for (const forbidden of [
  "@larksuiteoapi",
  "room-feishu",
  "process.env",
  "process.platform",
  "Math.random",
  "Date.now",
  "new Date",
  "fetch(",
  "node:fs",
  "node:child_process",
  "node:net",
  "node:http",
  "node:crypto",
  "setTimeout",
  "require(",
])
  assert.equal(
    source.includes(forbidden),
    false,
    "room-intent.ts 不得含 " + forbidden,
  );
const imports = [...source.matchAll(/from\s+["']([^"']+)["']/gu)].map(
  (match) => match[1],
);
assert.deepEqual(
  [...new Set(imports)].sort(),
  ["../contracts/room-collab.ts", "./room.ts"],
  "room-intent.ts 运行时只依赖合同与 room.ts",
);

// 4. 输出不含私有键、授权字段或伪造的 A00 标识；missing 的 draft 才允许出现。
const forbiddenKeys = [
  "tid",
  "threadId",
  "toolLog",
  "token",
  "profileId",
  "permissions",
  "permission",
  "authorized",
  "consent",
  "tools",
  "grant",
  "capabilities",
  "secret",
  "password",
  "roomId",
  "topicId",
  "requestId",
  "expectedRevision",
  "sourceSeq",
];
function keysOf(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(keysOf);
  if (value && typeof value === "object")
    return Object.entries(value).flatMap(([key, nested]) => [
      key,
      ...keysOf(nested),
    ]);
  return [];
}
for (const testCase of fixture.cases) {
  const keys = keysOf(testCase.expect);
  const found = keys.filter((key) => forbiddenKeys.includes(key));
  assert.deepEqual(
    found,
    [],
    testCase.id + " 输出含禁止键: " + found.join(","),
  );
  const draftOutsideMissing =
    testCase.expect.kind === "missing" ? [] : keys.filter((k) => k === "draft");
  assert.deepEqual(
    draftOutsideMissing,
    [],
    testCase.id + " 仅 missing 含 draft",
  );
}

// 5. 讨论/控制请求与 A00 严格合同一致；roles 不进入 collabRequest 载荷。
const roomId = "12345678-1234-4123-a123-123456789abc";
const topicId = "22345678-1234-4234-b234-223456789abc";
const modes = new Set<string>();
const actions = new Set<string>();
const missingItems = new Set<string>();
const transitions = new Set<string>();
let discussCount = 0;
let controlCount = 0;
let roleCount = 0;
let materialsCount = 0;
let legacyCount = 0;
for (const testCase of fixture.cases) {
  const result = testCase.expect;
  if (result.kind === "none") {
    if (result.reason === "legacy_command") legacyCount++;
    continue;
  }
  if (result.kind === "materials_only") {
    materialsCount++;
    assert.ok(result.material.text.trim().length > 0, testCase.id);
    for (const ref of result.refs) assert.ok(ref.messageId, testCase.id);
    continue;
  }
  if (result.kind === "candidate") {
    transitions.add(result.transition);
    assert.equal(result.notice, intentNotices[result.transition], testCase.id);
    for (const phrase of ["只有讨论能力", "需本人确认授权", "不能"])
      assert.ok(
        result.notice.includes(phrase),
        testCase.id + " 提示含 " + phrase,
      );
    continue;
  }
  if (result.kind === "missing") {
    assert.ok(result.items.length > 0, testCase.id);
    for (const item of result.items) missingItems.add(item);
    assert.equal(typeof result.draft.utterance, "string", testCase.id);
    if (result.draft.selection !== undefined)
      assert.deepEqual(Object.keys(result.draft.selection), ["messageId"]);
    continue;
  }
  const request = result.request;
  if (request.type === "discuss") {
    discussCount++;
    modes.add(request.mode);
    assert.ok(request.question.trim().length > 0, testCase.id);
    if (request.roles.length > 0) {
      roleCount++;
      for (const role of request.roles) {
        assert.ok(role.uid && role.role.trim().length > 0, testCase.id);
        assert.ok(
          request.targets.some((target) => target.uid === role.uid),
          testCase.id + " roles 应属于本次目标",
        );
      }
    }
    const payload = {
      roomId,
      topicId,
      requestId: "r-" + testCase.id,
      expectedRevision: 1,
      mode: request.mode,
      question: request.question,
      targets: request.targets,
      rounds: request.rounds,
      ...(request.material !== undefined ? { material: request.material } : {}),
      ...(request.sourceRef !== undefined ? { sourceSeq: 1 } : {}),
    };
    const parsed = collabRequest.safeParse(payload);
    assert.equal(
      parsed.success,
      true,
      testCase.id +
        " 应对齐 A00 collabRequest: " +
        JSON.stringify(parsed.success ? null : parsed.error.issues),
    );
    if (!parsed.success) continue;
    const turns = expectedTurns(parsed.data);
    if (request.mode === "independent") {
      assert.equal(request.targets.length, 2, testCase.id);
      assert.ok(
        turns.turns.every((turn) => turn.sees === "frozen_input"),
        testCase.id + " independent 全部 frozen_input",
      );
    }
    if (request.mode === "chain") {
      assert.equal(request.targets.length, 2, testCase.id);
      assert.deepEqual(
        turns.turns.map((turn) => turn.sees),
        ["frozen_input", "previous_delivered"],
        testCase.id + " chain 后位只引用前位已送达",
      );
      assert.deepEqual(
        turns.turns.map((turn) => turn.uid),
        request.targets.map((target) => target.uid),
        testCase.id + " chain 按 [提案者, 点评者] 有序",
      );
    }
    if (request.mode === "discuss") {
      assert.ok(
        request.targets.length >= 1 && request.targets.length <= limits.targets,
      );
      assert.ok(request.rounds >= 1 && request.rounds <= limits.rounds);
      assert.ok(request.targets.length * request.rounds <= limits.turns);
    }
    // roles 不放入 A00 严格请求体：载荷不含 roles 键仍通过 schema。
    assert.equal("roles" in payload, false);
  } else {
    controlCount++;
    actions.add(request.action);
    if (request.action === "append" || request.action === "replace") {
      assert.ok(request.text !== undefined && request.text.trim().length > 0);
    } else {
      assert.equal("text" in request, false, testCase.id);
      assert.equal("sourceRef" in request, false, testCase.id);
    }
    const parsed = controlRequest.safeParse({
      roomId,
      topicId,
      requestId: "c-" + testCase.id,
      expectedRevision: 1,
      action: request.action,
      ...(request.text !== undefined ? { text: request.text } : {}),
      ...(request.sourceRef !== undefined ? { sourceSeq: 1 } : {}),
    });
    assert.equal(
      parsed.success,
      true,
      testCase.id +
        " 应对齐 A00 controlRequest: " +
        JSON.stringify(parsed.success ? null : parsed.error.issues),
    );
  }
}
assert.ok(discussCount > 0 && controlCount > 0);
assert.deepEqual([...modes].sort(), [
  "chain",
  "discuss",
  "independent",
  "solo",
]);
assert.deepEqual([...actions].sort(), [...controlActions].sort());
assert.deepEqual([...transitions].sort(), ["relay_execution", "reporting"]);
for (const item of [
  "ambiguous_name",
  "unauthorized_target",
  "missing_target",
  "invalid_target_count",
  "ambiguous_mode",
  "rounds_exceeded",
  "paste_material",
  "empty_question",
  "ambiguous_topic",
  "empty_text",
])
  assert.equal(missingItems.has(item), true, "fixture 应覆盖缺项 " + item);
assert.ok(legacyCount >= 6, "旧命令优先覆盖");
assert.ok(materialsCount >= 2, "仅材料覆盖");
assert.ok(roleCount >= 2, "临时职责覆盖");

// 6. 「各看一次」= independent（2 目标同输入）；「星火评青禾」= chain（有序）。
function discussOf(id: string) {
  const testCase = fixture.cases.find((item) => item.id === id);
  assert.ok(testCase, "缺少用例 " + id);
  const result = testCase.expect;
  assert.equal(result.kind, "request", id);
  if (result.kind !== "request" || result.request.type !== "discuss")
    throw new Error(id + " 应为讨论请求");
  return result.request;
}
const independent = discussOf("intent-independent");
const chain = discussOf("intent-chain-review");
assert.equal(independent.mode, "independent");
assert.equal(chain.mode, "chain");
assert.deepEqual(
  independent.targets.map((target) => target.uid),
  ["u-qinghe", "u-xinghuo"],
  "independent 目标为青禾、星火",
);
assert.deepEqual(
  chain.targets.map((target) => target.uid),
  ["u-qinghe", "u-xinghuo"],
  "chain 顺序为 [提案者青禾, 点评者星火]",
);
assert.deepEqual(
  independent.targets,
  chain.targets,
  "同组目标在两种模式下 uid/agentId 相同",
);
assert.deepEqual(independent.roles, [], "「各看一次」不带临时职责");
assert.deepEqual(chain.roles, [], "「星火评青禾」不带临时职责");
const independentTurns = expectedTurns({
  roomId,
  topicId,
  requestId: "r-independent",
  expectedRevision: 1,
  mode: independent.mode as CollabMode,
  question: independent.question,
  targets: independent.targets,
  rounds: independent.rounds,
});
const chainTurns = expectedTurns({
  roomId,
  topicId,
  requestId: "r-chain",
  expectedRevision: 1,
  mode: chain.mode as CollabMode,
  question: chain.question,
  targets: chain.targets,
  rounds: chain.rounds,
});
assert.deepEqual(
  independentTurns.turns.map((turn) => turn.sees),
  ["frozen_input", "frozen_input"],
);
assert.deepEqual(
  chainTurns.turns.map((turn) => turn.sees),
  ["frozen_input", "previous_delivered"],
);
assert.notDeepEqual(independentTurns.turns, chainTurns.turns);
console.log("room-intent OK");
