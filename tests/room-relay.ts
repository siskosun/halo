import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import type { PoolClient } from "pg";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { hash } from "../packages/domain/model.ts";
import { roomCommand } from "../apps/server/room-rpc.ts";
import {
  RELAY_DEFAULT_LIMIT,
  RELAY_MAX_LIMIT,
  RELAY_MIN_LIMIT,
  relayActivePhases,
  relayAdvance,
  relayBlockReasonFrom,
  relayBlockReasonLabels,
  relayBlockReasons,
  relayCodeStatus,
  relayConfirm,
  relayControl,
  relayDeliveryStates,
  relayEvents,
  relayGet,
  relayPartyRoles,
  relayPartyStates,
  relayPhaseLabels,
  relayPhases,
  relayPropose,
  relayReady,
  relayReportPhases,
  relayReportTerminalBases,
  relayResult,
  relayRoleLabels,
  relayRoundKinds,
  relayRoundLabels,
  relayRoundName,
  relayRoundOutcomes,
  relaySamples,
  relayScopeCanonical,
  relayScopeDigestInput,
  relayScopeSchema,
  relaySummary,
  relaySummaryPhase,
  relaySummarySchema,
  relayTerminalPhases,
  relayTransitions,
  relayViewKeys,
  relayViewSchema,
  relayWidenReasons,
  scopeWidens,
  type RelayDigestContext,
  type RelayEvent,
  type RelayParty,
  type RelayScope,
  type RelayState,
} from "../packages/domain/room-relay.ts";
import {
  relayEnabled as relayEnabledInDb,
  relayGetTx,
  relayOpTx,
  sweepRelayTx,
  type RelayCaller,
} from "../packages/db/room-relay.ts";
import {
  relayEnabled as relayEnabledInWorker,
  relayTick,
  roomTasksSweeper,
  startRoomTasks,
} from "../apps/worker/room-tasks.ts";
import {
  sweepDispatchTx,
  sweepRevoked,
  tasksEnabled,
} from "../packages/db/room-task.ts";
import {
  reportPhases,
  reportSummarySchema,
  reportSubmitPayload,
  reportSubmitTx,
  reportTerminalBases,
} from "../packages/db/room-report-outbox.ts";
import { loadReportRoom } from "../packages/db/room-report.ts";

// D01 (#163) 有限次接力状态机：按版本交接、同版复测、修复上限 2 次。
// 覆盖：三套枚举/名称/摘要/状态机/范围变宽/阻塞映射 fixture 双向校验；五个
// task_relay_* 信封正反样例（domain schema 与 roomCommand 两层）；relayAdvance
// 全矩阵与三题材七条纯路径；relayScopeCanonical/scopeWidens/relayReady；
// relaySummary 严格 schema 与 C02 reportSummarySchema/reportSubmitPayload 一致；
// 迁移空库/旧库/重复执行/约束反例/级联删除/既有表零触碰；开关关闭 400 与
// relayTick 零写入；门控与鉴权（400/401/403/404）；propose/confirm 三权分离、
// 变宽重确认、收窄无需重确认、代确认与越权拒绝；七条 DB 全流程
// （path.initial_pass / path.not_reproduced / path.fix1_pass / path.fix2_pass /
// path.limit_failed / path.wrong_version / path.replay）；四类阻塞不扣次数并回到
// 原阶段；暂停只停新派发与新提交、不写租约不虚报终止；授权到期转 stopped；
// C02 摘要仅在 task_relay_get 投影中交给报告 owner 设备经 reportSubmitTx 投递；
// task_relay_get 只读零写入与投影白名单；重放/冲突/重复 tick 不多建任务；
// fetch 零调用与文档一致性。全部为虚构材料。

// ---------- 0. 纯函数与 fixture ----------
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/room-relay.json", import.meta.url), "utf8"),
) as any;
assert.equal(fixture.version, 1);
assert.deepEqual([...relayPhases], fixture.enums.phases);
assert.deepEqual([...relayTerminalPhases], fixture.enums.terminalPhases);
assert.deepEqual([...relayActivePhases], fixture.enums.activePhases);
assert.deepEqual([...relayBlockReasons], fixture.enums.blockReasons);
assert.deepEqual([...relayRoundKinds], fixture.enums.roundKinds);
assert.deepEqual([...relayRoundOutcomes], fixture.enums.roundOutcomes);
assert.deepEqual([...relayDeliveryStates], fixture.enums.deliveryStates);
assert.deepEqual([...relayPartyRoles], fixture.enums.partyRoles);
assert.deepEqual([...relayPartyStates], fixture.enums.partyStates);
assert.deepEqual([...relayEvents], fixture.enums.events);
assert.deepEqual([...relayReportPhases], fixture.enums.reportPhases);
assert.deepEqual(
  [...relayReportTerminalBases],
  fixture.enums.reportTerminalBases,
);
assert.deepEqual([...relayReportPhases], [...reportPhases]);
assert.deepEqual([...relayReportTerminalBases], [...reportTerminalBases]);
assert.equal(RELAY_MIN_LIMIT, fixture.enums.limits.min);
assert.equal(RELAY_DEFAULT_LIMIT, fixture.enums.limits.default);
assert.equal(RELAY_MAX_LIMIT, fixture.enums.limits.max);
assert.equal(RELAY_MIN_LIMIT, 1);
assert.equal(RELAY_DEFAULT_LIMIT, 2);
assert.equal(RELAY_MAX_LIMIT, 2);
assert.deepEqual({ ...relayRoleLabels }, fixture.enums.roles);
assert.deepEqual(
  { ...relayRoundLabels },
  { check: "首测", fix: "修订", retest: "复核" },
);
for (const item of fixture.enums.roundNames)
  assert.equal(relayRoundName(item.kind, item.attemptNo), item.expect);
assert.equal(relayRoundName("check", 0), "首测（不计次数）");
assert.equal(relayRoundName("fix", 1), "修订 第 1 轮");
assert.equal(relayRoundName("retest", 2), "复核 第 2 轮");
assert.equal(Object.keys(relayRoundLabels).length, 3);
assert.equal(relayBlockReasons.length, 4);
for (const reason of relayBlockReasons)
  assert(relayBlockReasonLabels[reason].length >= 2, reason);
for (const phase of relayPhases)
  assert(relayPhaseLabels[phase].length >= 2, phase);
assert.deepEqual(
  Object.keys(relaySamples).sort(),
  [...fixture.enums.samples].sort(),
);
assert.equal(fixture.enums.samples.length, 3);
for (const key of ["software_fix", "material_tidy", "evidence_review"]) {
  const theme = relaySamples[key];
  assert(theme, "缺少样例题材 " + key);
  assert.equal(theme.key, key);
  assert(theme.steps.length >= 3, key + " 样例步骤不足");
  assert(theme.goal.length > 0 && theme.acceptance.length > 0);
  // 样例只作为数据进入范围合同，不改变任何枚举。
  relayScopeSchema.parse({
    people: [
      { role: "proposer", uid: "dev" },
      { role: "tester", uid: "qa" },
      { role: "fixer", uid: "qa" },
      { role: "acceptor", uid: "ops" },
    ],
    deadlineMs: 1000,
    steps: theme.steps.map((step) => ({ ...step })),
  });
}
for (const [code, status] of Object.entries(fixture.enums.codes))
  assert.equal(relayCodeStatus(code), status, code);
assert.equal(relayCodeStatus("ok"), 200);
assert.equal(relayCodeStatus("replayed"), 200);
assert.equal(relayCodeStatus("invalid"), 400);
assert.equal(relayCodeStatus("denied"), 403);
assert.equal(relayCodeStatus("not_found"), 404);
assert.equal(relayCodeStatus("mystery_code"), 409);
for (const code of ["conflict", "stale_revision", "confirm_required"])
  assert.notEqual(relayCodeStatus(code), 200);

// 信封正反样例：domain schema 与 roomCommand 两层都断言。
const relaySchemas: Record<string, any> = {
  task_relay_propose: relayPropose,
  task_relay_confirm: relayConfirm,
  task_relay_result: relayResult,
  task_relay_control: relayControl,
  task_relay_get: relayGet,
};
assert.equal(Object.keys(relaySchemas).length, 5);
const seenOps = new Set<string>();
for (const item of fixture.commands.valid) {
  const schema = relaySchemas[item.op];
  assert(schema, "未知正例 op " + item.op);
  seenOps.add(item.op);
  const parsed = schema.safeParse(item);
  assert(
    parsed.success,
    "正例被 schema 拒绝: " + JSON.stringify(parsed.error?.issues),
  );
  const envelope = roomCommand.safeParse(item);
  assert(
    envelope.success,
    "正例被 roomCommand 拒绝: " + JSON.stringify(envelope.error?.issues),
  );
  assert.equal(
    schema.safeParse({ ...item, unknownKey: 1 }).success,
    false,
    item.op + " schema 必须拒绝未知键",
  );
  assert.equal(
    roomCommand.safeParse({ ...item, unknownKey: 1 }).success,
    false,
    item.op + " roomCommand 必须拒绝未知键",
  );
}
assert.deepEqual(
  [...seenOps].sort(),
  Object.keys(relaySchemas).sort(),
  "五个 op 都要有正例",
);
assert(fixture.commands.invalid.length >= 20, "反例不足");
for (const item of fixture.commands.invalid) {
  const schema = relaySchemas[item.payload.op];
  if (schema)
    assert.equal(
      schema.safeParse(item.payload).success,
      false,
      "反例被 schema 接受: " + item.label,
    );
  assert.equal(
    roomCommand.safeParse(item.payload).success,
    false,
    "反例被 roomCommand 接受: " + item.label,
  );
}
// 负控：缺协商字面量与未知 op 必须被拒。
assert.equal(
  relayGet.safeParse({ op: "task_relay_get", roomId: randomUUID() }).success,
  false,
);
assert.equal(
  roomCommand.safeParse({ op: "task_relay_bogus", roomId: randomUUID() })
    .success,
  false,
);
console.log("纯函数枚举、名称与信封正反样例通过");

// 状态机唯一事实源与转移矩阵。
assert.deepEqual(
  new Set(relayTransitions.map((row) => row.event)),
  new Set(relayEvents),
  "relayTransitions 必须覆盖全部事件",
);
for (const row of relayTransitions)
  for (const from of row.from)
    assert(
      (relayPhases as readonly string[]).includes(from),
      "转移来源不在枚举中 " + row.event + ":" + from,
    );
assert(fixture.matrix.length >= 50, "转移矩阵样例不足");
for (const row of fixture.matrix) {
  const state: RelayState = {
    phase: row.phase,
    attempt: row.attempt ?? 0,
    limit: row.limit ?? RELAY_DEFAULT_LIMIT,
    roundCount: row.roundCount ?? 0,
    ...(row.blockedFrom ? { blockedFrom: row.blockedFrom } : {}),
    ...(row.blockReason ? { blockReason: row.blockReason } : {}),
    ...(row.pausedFrom ? { pausedFrom: row.pausedFrom } : {}),
    ...(row.consentFrom ? { consentFrom: row.consentFrom } : {}),
  };
  const event: RelayEvent =
    row.event === "blocked"
      ? { type: "blocked", reason: row.eventReason }
      : ({ type: row.event } as RelayEvent);
  const result = relayAdvance(state, event);
  assert.equal(result.ok, row.ok, row.label);
  if (!row.ok) {
    assert.equal(result.code, row.code ?? "invalid_transition", row.label);
    assert.equal(result.next, undefined, row.label);
    continue;
  }
  assert.equal(result.code, "ok", row.label);
  const next = result.next;
  assert(next, row.label);
  assert.equal(next.phase, row.to, row.label);
  assert.equal(
    next.attempt,
    row.attemptAfter ?? state.attempt,
    row.label + " attempt",
  );
  assert.equal(
    Boolean(next.closeRound),
    row.closeRound === true,
    row.label + " closeRound",
  );
  assert.equal(next.roundOutcome, row.outcome, row.label + " outcome");
  assert.equal(next.delivery, row.delivery, row.label + " delivery");
  if (row.createRound)
    assert.deepEqual(
      next.createRound,
      row.createRound,
      row.label + " createRound",
    );
  else assert.equal(next.createRound, undefined, row.label + " createRound");
  if (row.event === "blocked") {
    assert.equal(next.blockedFrom, row.blockedFrom, row.label + " blockedFrom");
    assert.equal(next.blockReason, row.eventReason, row.label + " blockReason");
  } else {
    assert.equal(next.blockedFrom, undefined, row.label + " blockedFrom");
    assert.equal(next.blockReason, undefined, row.label + " blockReason");
  }
  if (row.event === "pause")
    assert.equal(next.pausedFrom, state.phase, row.label + " pausedFrom");
  else assert.equal(next.pausedFrom, undefined, row.label + " pausedFrom");
  assert.equal(next.consentFrom, undefined, row.label + " consentFrom");
  assert(next.attempt <= state.limit, row.label + " attempt<=limit");
  assert(next.attempt <= RELAY_MAX_LIMIT, row.label + " attempt<=2");
  if (next.createRound?.kind === "fix")
    assert(next.createRound.attemptNo <= RELAY_MAX_LIMIT);
}
// 负控：不存在的来源状态即便事件合法也不得推进。
assert.equal(
  relayAdvance(
    { phase: "passed", attempt: 0, limit: 2, roundCount: 1 },
    { type: "consent_complete" },
  ).ok,
  false,
);
assert.equal(
  relayAdvance(
    { phase: "check", attempt: 0, limit: 2, roundCount: 1 },
    { type: "result_defect_confirmed" },
  ).next?.createRound?.attemptNo,
  1,
);
console.log("relayAdvance 全矩阵通过");

// ---------- 纯状态机：三题材七条路径 ----------
type PureRun = {
  state: RelayState;
  created: { kind: string; attemptNo: number }[];
  outcomes: string[];
};
function pureStep(run: PureRun, event: RelayEvent): void {
  const res = relayAdvance(run.state, event);
  assert(
    res.ok && res.next,
    "预期可推进 " + JSON.stringify(event) + " at " + JSON.stringify(run.state),
  );
  const next = res.next!;
  if (next.createRound) run.created.push(next.createRound);
  if (next.roundOutcome) run.outcomes.push(next.roundOutcome);
  run.state = {
    phase: next.phase,
    attempt: next.attempt,
    limit: run.state.limit,
    roundCount: run.state.roundCount + (next.createRound ? 1 : 0),
    ...(next.blockReason ? { blockReason: next.blockReason } : {}),
    ...(next.blockedFrom ? { blockedFrom: next.blockedFrom } : {}),
    ...(next.pausedFrom ? { pausedFrom: next.pausedFrom } : {}),
    ...(next.consentFrom ? { consentFrom: next.consentFrom } : {}),
  };
  assert(run.state.attempt <= run.state.limit, "attempt 不得超过 limit");
  assert(run.state.attempt <= RELAY_MAX_LIMIT);
}
function pureReject(run: PureRun, event: RelayEvent): void {
  const res = relayAdvance(run.state, event);
  assert.equal(res.ok, false, "预期被拒 " + JSON.stringify(event));
  assert.equal(res.code, "invalid_transition");
}
for (const themeKey of fixture.enums.samples as string[]) {
  const theme = relaySamples[themeKey];
  const scope: RelayScope = {
    people: [
      { role: "proposer", uid: "dev" },
      { role: "tester", uid: "qa" },
      { role: "fixer", uid: "qa" },
      { role: "acceptor", uid: "ops" },
    ],
    devices: [{ role: "tester", deviceId: "device-" + themeKey }],
    deadlineMs: 10000,
    steps: theme.steps.map((step) => ({ ...step })),
  };
  relayScopeSchema.parse(scope);
  const fresh = (): PureRun => ({
    state: { phase: "pending_consent", attempt: 0, limit: 2, roundCount: 0 },
    created: [],
    outcomes: [],
  });
  // path.initial_pass
  {
    const run = fresh();
    pureStep(run, { type: "consent_complete" });
    pureStep(run, { type: "round_task_claimed" });
    pureStep(run, { type: "round_submitted" });
    pureStep(run, { type: "round_delivery_returned" });
    pureStep(run, { type: "round_delivery_approved" });
    pureStep(run, { type: "result_passed" });
    assert.equal(run.state.phase, "passed");
    assert.equal(run.state.attempt, 0);
    assert.deepEqual(run.created, [{ kind: "check", attemptNo: 0 }]);
    assert.deepEqual(run.outcomes, ["passed"]);
  }
  // path.not_reproduced
  {
    const run = fresh();
    pureStep(run, { type: "consent_complete" });
    pureStep(run, { type: "result_not_reproduced" });
    assert.equal(run.state.phase, "not_reproduced");
    assert.equal(run.state.attempt, 0);
    assert.equal(run.created.length, 1);
  }
  // path.fix1_pass
  {
    const run = fresh();
    pureStep(run, { type: "consent_complete" });
    pureStep(run, { type: "result_defect_confirmed" });
    assert.equal(run.state.phase, "fix");
    assert.equal(run.state.attempt, 1);
    pureReject(run, { type: "result_passed" });
    pureStep(run, { type: "round_delivery_approved" });
    assert.equal(run.state.phase, "retest");
    pureStep(run, { type: "result_passed" });
    assert.equal(run.state.phase, "passed");
    assert.equal(run.state.attempt, 1);
    assert.deepEqual(run.created, [
      { kind: "check", attemptNo: 0 },
      { kind: "fix", attemptNo: 1 },
      { kind: "retest", attemptNo: 1 },
    ]);
  }
  // path.fix2_pass
  {
    const run = fresh();
    pureStep(run, { type: "consent_complete" });
    pureStep(run, { type: "result_defect_confirmed" });
    pureStep(run, { type: "round_delivery_approved" });
    pureStep(run, { type: "result_failed" });
    assert.equal(run.state.phase, "fix");
    assert.equal(run.state.attempt, 2);
    pureStep(run, { type: "round_delivery_approved" });
    pureStep(run, { type: "result_passed" });
    assert.equal(run.state.phase, "passed");
    assert.equal(run.state.attempt, 2);
    assert.equal(run.created.length, 5);
    assert.deepEqual(run.created.at(-1), { kind: "retest", attemptNo: 2 });
  }
  // path.limit_failed：第三次修复请求必须是新 relay，旧状态机直接停在上限。
  {
    const run = fresh();
    pureStep(run, { type: "consent_complete" });
    pureStep(run, { type: "result_defect_confirmed" });
    pureStep(run, { type: "round_delivery_approved" });
    pureStep(run, { type: "result_failed" });
    pureStep(run, { type: "round_delivery_approved" });
    pureStep(run, { type: "result_failed" });
    assert.equal(run.state.phase, "limit_reached");
    assert.equal(run.state.attempt, 2);
    assert.equal(run.created.length, 5);
    pureReject(run, { type: "result_failed" });
    pureReject(run, { type: "round_delivery_approved" });
    pureReject(run, { type: "result_passed" });
    pureReject(run, { type: "resume_from_block" });
    pureReject(run, { type: "resume" });
    assert.equal(run.created.length, 5);
  }
  // path.wrong_version：错误版本只阻塞、不扣次数，恢复回到原阶段。
  {
    const run = fresh();
    pureStep(run, { type: "consent_complete" });
    pureStep(run, { type: "result_defect_confirmed" });
    pureStep(run, { type: "round_delivery_approved" });
    assert.equal(run.state.phase, "retest");
    pureStep(run, { type: "blocked", reason: "version_mismatch" });
    assert.equal(run.state.phase, "blocked");
    assert.equal(run.state.attempt, 1);
    assert.equal(run.state.blockedFrom, "retest");
    assert.equal(run.state.blockReason, "version_mismatch");
    pureReject(run, { type: "result_passed" });
    pureStep(run, { type: "resume_from_block" });
    assert.equal(run.state.phase, "retest");
    assert.equal(run.state.attempt, 1);
    pureStep(run, { type: "result_passed" });
    assert.equal(run.state.phase, "passed");
    assert.equal(run.state.attempt, 1);
  }
  // path.replay：重复事件不得二次推进。
  {
    const run = fresh();
    pureStep(run, { type: "consent_complete" });
    pureReject(run, { type: "consent_complete" });
    pureStep(run, { type: "round_task_claimed" });
    pureStep(run, { type: "round_task_claimed" });
    pureStep(run, { type: "result_passed" });
    pureReject(run, { type: "result_passed" });
    assert.equal(run.created.length, 1);
    assert.equal(run.state.phase, "passed");
  }
}
console.log("三题材七条纯状态机路径通过");

// ---------- 范围规范化、变宽与就绪 ----------
const widenBase = fixture.widening.base as any;
const baseScope = relayScopeSchema.parse(structuredClone(widenBase.scope));
const baseCtx: RelayDigestContext = {
  scope: baseScope,
  participants: {
    proposerUid: widenBase.scope.people.find((p: any) => p.role === "proposer")
      .uid,
    testerUid: widenBase.scope.people.find((p: any) => p.role === "tester").uid,
    fixerUid: widenBase.scope.people.find((p: any) => p.role === "fixer").uid,
    acceptorUid: widenBase.scope.people.find((p: any) => p.role === "acceptor")
      .uid,
  },
  goal: widenBase.goal,
  acceptance: widenBase.acceptance,
  inputArtifactId: randomUUID(),
  inputArtifactVersion: 1,
};
function widenNext(patch: Record<string, unknown>): RelayScope {
  const next = structuredClone(baseScope) as any;
  const input: any = {
    scope: next,
    goal: baseCtx.goal,
    acceptance: baseCtx.acceptance,
    inputArtifactId: baseCtx.inputArtifactId,
    inputArtifactVersion: baseCtx.inputArtifactVersion,
  };
  for (const [key, value] of Object.entries(patch)) {
    if (key.startsWith("scope."))
      input.scope[key.slice(6)] = structuredClone(value);
    else input[key] = value;
  }
  return relayScopeSchema.parse(input.scope);
}
// 确定性：people/devices 排序无关；steps 保持声明顺序（序列有意义）。
{
  const shuffled = structuredClone(baseScope);
  shuffled.people = [...shuffled.people].reverse();
  shuffled.devices = [...(shuffled.devices ?? [])].reverse();
  assert.equal(relayScopeCanonical(shuffled), relayScopeCanonical(baseScope));
  const reordered = structuredClone(baseScope);
  reordered.steps = [...reordered.steps].reverse();
  assert.notEqual(
    relayScopeCanonical(reordered),
    relayScopeCanonical(baseScope),
  );
  assert.equal(
    relayScopeCanonical({ ...baseScope, devices: undefined }),
    relayScopeCanonical({ ...baseScope, devices: [] }),
  );
  // 不同角色的设备视图互不可见：每方只看到自己的设备承诺。
  const proposer = relayScopeDigestInput(baseCtx, "proposer");
  const tester = relayScopeDigestInput(baseCtx, "tester");
  const acceptor = relayScopeDigestInput(baseCtx, "acceptor");
  assert(!proposer.includes("device-t") && !proposer.includes("device-a"));
  assert(tester.includes("device-t") && !tester.includes("device-a"));
  assert(acceptor.includes("device-a") && !acceptor.includes("device-t"));
  assert.notEqual(proposer, tester);
  assert.notEqual(tester, acceptor);
}
for (const item of fixture.widening.cases) {
  const prev = {
    scope: baseScope,
    goal: baseCtx.goal,
    acceptance: baseCtx.acceptance,
    inputArtifactId: baseCtx.inputArtifactId,
    inputArtifactVersion: baseCtx.inputArtifactVersion,
  };
  const nextScope = widenNext(item.patch ?? {});
  const next = {
    ...prev,
    scope: nextScope,
    ...(item.patch?.goal !== undefined ? { goal: item.patch.goal } : {}),
    ...(item.patch?.acceptance !== undefined
      ? { acceptance: item.patch.acceptance }
      : {}),
    ...(item.patch?.inputArtifactVersion !== undefined
      ? { inputArtifactVersion: item.patch.inputArtifactVersion }
      : {}),
  };
  const verdict = scopeWidens(prev, next);
  assert.equal(verdict.widened, item.widened, item.label);
  assert.deepEqual(verdict.reasons, item.reasons, item.label + " reasons");
  assert.deepEqual(verdict.affected, item.affected, item.label + " affected");
}
assert.deepEqual([...relayWidenReasons].sort(), [
  "acceptance",
  "deadline",
  "devices",
  "goal",
  "input",
  "people",
  "steps",
]);
// relayReady：四方 digest 都对上才就绪。
{
  const digest = (value: string) => hash(value);
  const parties: RelayParty[] = relayPartyRoles.map((role) => ({
    role,
    uid:
      role === "proposer"
        ? baseCtx.participants.proposerUid
        : role === "tester"
          ? baseCtx.participants.testerUid
          : role === "fixer"
            ? baseCtx.participants.fixerUid
            : baseCtx.participants.acceptorUid,
    state: "confirmed",
    consent: true,
    scopeDigest: digest(relayScopeDigestInput(baseCtx, role)),
  }));
  assert.equal(relayReady(baseCtx, parties, digest), true);
  assert.equal(
    relayReady(
      baseCtx,
      parties.map((party) =>
        party.role === "fixer"
          ? { ...party, state: "required" as const }
          : party,
      ),
      digest,
    ),
    false,
  );
  assert.equal(
    relayReady(
      baseCtx,
      parties.map((party) =>
        party.role === "tester"
          ? { ...party, scopeDigest: digest("old-scope") }
          : party,
      ),
      digest,
    ),
    false,
  );
  assert.equal(relayReady(baseCtx, parties.slice(1), digest), false);
  assert.equal(
    relayReady(
      baseCtx,
      parties.map((party) => ({ ...party, consent: false })),
      digest,
    ),
    false,
  );
  // 范围变宽后旧确认失效。
  const wider = { ...baseCtx, scope: widenNext({ "scope.deadlineMs": 9000 }) };
  assert.equal(relayReady(wider, parties, digest), false);
}
// 阻塞映射。
for (const item of fixture.blockReasons)
  assert.equal(relayBlockReasonFrom(item.source), item.expect, item.label);
console.log("范围变宽、就绪与阻塞映射通过");

// ---------- C02 摘要 ----------
const evidence = fixture.root.evidenceA as string;
for (const item of fixture.summary) {
  const relay = {
    phase: item.relay.phase,
    attempt: item.relay.attempt,
    limit: item.relay.limit,
    ...(item.relay.blockReason ? { blockReason: item.relay.blockReason } : {}),
  };
  const summary = relaySummary(relay, item.rounds ?? []);
  assert.equal(summary.phase, item.phase, item.label);
  assert.equal(summary.terminalBasis, item.terminalBasis, item.label);
  assert.equal(summary.summary.heading, item.heading, item.label);
  assert(relaySummarySchema.safeParse(summary.summary).success, item.label);
  assert(reportSummarySchema.safeParse(summary.summary).success, item.label);
  assert([...summary.summary.heading].length <= 120);
  for (const bullet of summary.summary.bullets ?? [])
    assert([...bullet].length <= 280);
  assert((summary.summary.bullets ?? []).length <= 6);
  // 与 C02 提交载荷同一规则：terminal 必带 terminalBasis，非 terminal 不得带。
  const base = {
    reportId: randomUUID(),
    sourceEventId: "relay-sum-" + randomUUID().slice(0, 8).replaceAll("-", ""),
    policyVersion: 1,
    artifactVersion: 1,
    occurredAt: Date.now(),
    summary: summary.summary,
  };
  const payload = {
    ...base,
    phase: summary.phase,
    ...(summary.terminalBasis ? { terminalBasis: summary.terminalBasis } : {}),
  };
  assert(
    reportSubmitPayload.safeParse(payload).success,
    item.label + " C02 载荷须合法",
  );
  if (summary.phase === "terminal") {
    assert.equal(
      reportSubmitPayload.safeParse({ ...base, phase: "terminal" }).success,
      false,
      "终态缺少 terminalBasis 必须被拒",
    );
  } else {
    assert.equal(
      reportSubmitPayload.safeParse({
        ...base,
        phase: summary.phase,
        terminalBasis: "result",
      }).success,
      false,
      "非终态携带 terminalBasis 必须被拒",
    );
  }
  // 成功与未通过同一函数同一 schema：仅 terminalBasis 不同。
  if (summary.terminalBasis === "result") {
    const failed = relaySummary(
      { ...relay, phase: "limit_reached" },
      item.rounds ?? [],
    );
    assert.equal(failed.phase, "terminal");
    assert.equal(failed.terminalBasis, "failed");
    assert.deepEqual(Object.keys(failed).sort(), Object.keys(summary).sort());
  }
}
assert.deepEqual(relaySummaryPhase({ phase: "passed", attempt: 0, limit: 2 }), {
  phase: "terminal",
  terminalBasis: "result",
});
assert.deepEqual(
  relaySummaryPhase({ phase: "not_reproduced", attempt: 0, limit: 2 }),
  { phase: "terminal", terminalBasis: "not_reproduced" },
);
assert.deepEqual(
  relaySummaryPhase({ phase: "limit_reached", attempt: 2, limit: 2 }),
  { phase: "terminal", terminalBasis: "failed" },
);
assert.deepEqual(
  relaySummaryPhase({ phase: "stopped", attempt: 0, limit: 2 }),
  { phase: "terminal", terminalBasis: "failed" },
);
assert.deepEqual(
  relaySummaryPhase({
    phase: "blocked",
    attempt: 1,
    limit: 2,
    blockReason: "disconnected",
  }),
  { phase: "blocked" },
);
for (const phase of [
  "pending_consent",
  "check",
  "fix",
  "retest",
  "paused",
] as const)
  assert.deepEqual(
    relaySummaryPhase({ phase, attempt: 0, limit: 2 }),
    { phase: "progress" },
    phase,
  );
// 摘要不含交接正文、ref、uid、设备或草稿；证据只保留 uuid 且最多 6 个。
{
  const long = relaySummary(
    { phase: "limit_reached", attempt: 2, limit: 2 },
    [],
    [
      evidence,
      fixture.root.evidenceB,
      "not-a-uuid",
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ],
  );
  assert.equal(long.summary.evidenceEventIds?.length, 6);
  assert(
    long.summary.evidenceEventIds!.every((id) => /^[0-9a-f-]{36}$/.test(id)),
  );
  assert.equal(long.summary.evidenceEventIds![0], evidence);
  const text = JSON.stringify(long.summary);
  assert(
    !text.includes("http") && !text.includes("dev") && !text.includes("uid"),
  );
  assert(new Set(long.summary.bullets).size <= 6);
  const bullets = long.summary.bullets ?? [];
  assert(bullets.length <= 6);
  assert(
    bullets.some((line) => line.includes("需发起人决定是否重新确认新任务")),
  );
  const blocked = relaySummary(
    { phase: "blocked", attempt: 1, limit: 2, blockReason: "version_mismatch" },
    [],
  );
  assert(
    blocked.summary.bullets!.some(
      (line) => line.includes("版本不符") && line.includes("不扣修复次数"),
    ),
  );
  const pending = relaySummary(
    { phase: "pending_consent", attempt: 0, limit: 2 },
    [],
  );
  assert(
    pending.summary.bullets!.some(
      (line) => line.includes("需各方本人确认") && line.includes("发起人"),
    ),
  );
}
for (const item of fixture.summaryInvalid) {
  assert.equal(
    relaySummarySchema.safeParse(item.payload).success,
    false,
    "relaySummarySchema 须拒绝: " + item.label,
  );
  assert.equal(
    reportSummarySchema.safeParse(item.payload).success,
    false,
    "reportSummarySchema 须拒绝: " + item.label,
  );
}
assert.deepEqual(
  Object.keys(relayViewSchema.shape).sort(),
  [...relayViewKeys].sort(),
  "投影白名单与 relayViewSchema 必须一致",
);
console.log("relaySummary 与 C02 摘要 schema 一致通过");

// ---------- 隔离 PostgreSQL 场景 ----------
const pg = await cluster("test-relay-" + randomUUID());
const tenant = "fixture";
const tenantKey = "sample";
const origin = "http://127.0.0.1";
const dbName = "wb_room_relay";
const db = new Store(await pg.database(dbName), tenant);
const realFetch = globalThis.fetch;
let fetchCalls = 0;
let app: Awaited<ReturnType<typeof application>> | undefined;
try {
  globalThis.fetch = (async () => {
    fetchCalls++;
    throw new Error("fetch forbidden in relay flow");
  }) as typeof fetch;

  // 1.1 空库迁移两次（幂等）：五表、列集合、索引齐备。
  await db.migrate();
  await db.migrate();
  const sql = async (query: string, ...args: unknown[]) =>
    (await db.pool.query(query, args)).rows as any[];
  const one = async (query: string, ...args: unknown[]) =>
    (await sql(query, ...args))[0];
  const columnsOf = async (table: string) =>
    (
      await sql(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY column_name",
        table,
      )
    ).map((row: { column_name: string }) => row.column_name as string);
  const expectedColumns: Record<string, string[]> = {
    room_relay: [
      "acceptance",
      "acceptor_uid",
      "attempt",
      "block_reason",
      "blocked_from",
      "consent_from",
      "created_at",
      "fixer_uid",
      "goal",
      "id",
      "input_artifact_id",
      "input_artifact_version",
      "limit_max",
      "paused_from",
      "phase",
      "proposer_uid",
      "report_id",
      "room",
      "scope",
      "source_seq",
      "tenant",
      "tester_uid",
      "topic_id",
      "updated_at",
      "version",
    ],
    room_relay_party: [
      "consent",
      "relay",
      "role",
      "room",
      "scope_digest",
      "state",
      "tenant",
      "uid",
      "updated_at",
    ],
    room_relay_round: [
      "attempt_no",
      "closed_at",
      "created_at",
      "delivered_artifact_id",
      "delivered_artifact_version",
      "delivered_at",
      "delivery_state",
      "input_artifact_id",
      "input_artifact_version",
      "kind",
      "outcome",
      "relay",
      "responsible_uid",
      "room",
      "round_no",
      "task",
      "tenant",
      "verification_basis",
    ],
    room_relay_event: [
      "created_at",
      "digest",
      "event_key",
      "relay",
      "result",
      "room",
      "tenant",
    ],
    room_relay_request: [
      "command",
      "created_at",
      "digest",
      "request_id",
      "result",
      "room",
      "tenant",
      "uid",
    ],
  };
  assert.deepEqual(Object.keys(expectedColumns).sort(), [
    "room_relay",
    "room_relay_event",
    "room_relay_party",
    "room_relay_request",
    "room_relay_round",
  ]);
  for (const [table, columns] of Object.entries(expectedColumns)) {
    assert.equal(
      (
        await one(
          "SELECT to_regclass('public.' || $1) IS NOT NULL AS ok",
          table,
        )
      ).ok,
      true,
      "空库迁移须建 " + table,
    );
    assert.deepEqual(await columnsOf(table), columns, table + " 列集合");
  }
  const indexRows = await sql(
    "SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename IN ('room_relay','room_relay_party','room_relay_round','room_relay_event','room_relay_request') ORDER BY indexname",
  );
  const indexNames = new Set(
    indexRows.map((row: { indexname: string }) => row.indexname),
  );
  for (const expected of [
    "room_relay_room_phase",
    "room_relay_topic",
    "room_relay_round_relay",
    "room_relay_round_task",
  ])
    assert(indexNames.has(expected), "缺少索引 " + expected);
  const relayTables = await sql(
    "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'room_relay%' ORDER BY table_name",
  );
  assert.deepEqual(
    relayTables.map((row: { table_name: string }) => row.table_name),
    [
      "room_relay",
      "room_relay_event",
      "room_relay_party",
      "room_relay_request",
      "room_relay_round",
    ],
  );

  // 1.2 旧库升级：先按 HEAD 的 35 个前置迁移建库（不含 room_relay.sql），
  // 记录既有表列定义，再经 Store.migrate() 跑两次，只新增五表、既有表零变化。
  {
    const legacyMigrations = [
      "001_community.sql",
      "002_index.sql",
      "003_oauth_broker.sql",
      "004_agent_profiles.sql",
      "005_commons_spaces.sql",
      "006_rate_limits.sql",
      "007_publish_spaces.sql",
      "008_security_hardening.sql",
      "009_notice_cursor_seq.sql",
      "010_session_absolute_until.sql",
      "011_usage_gate.sql",
      "012_write_budgets.sql",
      "013_projection_indexes.sql",
      "014_source_keys.sql",
      "duet_v1.sql",
      "room_v1.sql",
      "room_rpc.sql",
      "room_bridge.sql",
      "room_dialogue.sql",
      "room_web.sql",
      "room_agents.sql",
      "room_topics.sql",
      "room_requests.sql",
      "room_sync.sql",
      "room_profiles.sql",
      "room_controls.sql",
      "room_reports.sql",
      "room_invitations.sql",
      "room_group_entry.sql",
      "room_report_delivery.sql",
      "room_web_origin.sql",
      "room_return.sql",
      "room_tasks.sql",
      "room_artifacts.sql",
      "room_dispatch.sql",
    ];
    assert.equal(legacyMigrations.length, 35);
    const legacyUrl = await pg.database("wb_relay_legacy");
    const legacyClient = new Client({ connectionString: legacyUrl });
    await legacyClient.connect();
    const tableDefs = async (client: Client | PoolClient) =>
      (
        await client.query<{ def: string }>(
          `SELECT table_name || ':' || string_agg(column_name || ' ' || data_type || ' ' || is_nullable, ',' ORDER BY ordinal_position) AS def
             FROM information_schema.columns
            WHERE table_schema='public' AND table_name NOT LIKE 'room_relay%'
            GROUP BY table_name ORDER BY table_name`,
        )
      ).rows.map((row) => row.def);
    try {
      await legacyClient.query(
        "set wanba.writer_version='" + WRITER_VERSION + "'",
      );
      for (const file of legacyMigrations)
        await legacyClient.query(readFileSync("migrations/" + file, "utf8"));
      const beforeRelay = await legacyClient.query(
        "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name LIKE 'room_relay%'",
      );
      assert.equal(beforeRelay.rowCount, 0, "旧库不应已有 relay 表");
    } finally {
      await legacyClient.end();
    }
    const legacyDb = new Store(legacyUrl, tenant);
    try {
      const legacySql = async (query: string) =>
        (await legacyDb.pool.query(query)).rows as any[];
      // 记录迁移前既有表列定义（通过新连接读取同一库）。
      const probe = new Client({ connectionString: legacyUrl });
      await probe.connect();
      let beforeDefs: string[] = [];
      try {
        beforeDefs = await tableDefs(probe);
      } finally {
        await probe.end();
      }
      assert(beforeDefs.length > 10, "旧库既有表不足");
      await legacyDb.migrate();
      await legacyDb.migrate();
      for (const table of Object.keys(expectedColumns)) {
        const exists = await legacySql(
          "SELECT to_regclass('public." + table + "') IS NOT NULL AS ok",
        );
        assert.equal(exists[0].ok, true, "旧库重跑迁移须建 " + table);
      }
      const afterProbe = new Client({ connectionString: legacyUrl });
      await afterProbe.connect();
      try {
        const afterDefs = await tableDefs(afterProbe);
        assert.deepEqual(afterDefs, beforeDefs, "迁移不得改动任何既有表列");
      } finally {
        await afterProbe.end();
      }
    } finally {
      await legacyDb.close().catch(() => {});
    }
  }
  console.log("迁移空库、旧库与重复执行幂等通过");

  // ---------- 应用与设备 ----------
  const state = demoState();
  state.policies.system.lastSync = Date.now();
  await db.init(state);
  process.env.WB_ROOM_ENABLED = "true";
  process.env.WB_ROOM_COLLAB_V1 = "true";
  delete process.env.WB_ROOM_AGENTS_V2;
  delete process.env.WB_ROOM_ARTIFACT_DOMAINS;
  delete process.env.WB_DUET_DISABLED;

  // 开关交集：与 tasksEnabled 完全一致，无新变量。
  for (const env of [
    {},
    { WB_ROOM_ENABLED: "true" },
    { WB_ROOM_COLLAB_V1: "true" },
    { WB_ROOM_ENABLED: "true", WB_ROOM_COLLAB_V1: "false" },
    { WB_ROOM_ENABLED: "TRUE", WB_ROOM_COLLAB_V1: "true" },
    { WB_ROOM_ENABLED: "true", WB_ROOM_COLLAB_V1: "1" },
    {
      WB_ROOM_ENABLED: "true",
      WB_ROOM_COLLAB_V1: "true",
      WB_ROOM_AGENTS_V2: "false",
    },
  ]) {
    assert.equal(relayEnabledInDb(env), false, JSON.stringify(env));
    assert.equal(relayEnabledInWorker(env), false, JSON.stringify(env));
    assert.equal(relayEnabledInDb(env), tasksEnabled(env));
  }
  assert.equal(
    relayEnabledInDb({ WB_ROOM_ENABLED: "true", WB_ROOM_COLLAB_V1: "true" }),
    tasksEnabled({ WB_ROOM_ENABLED: "true", WB_ROOM_COLLAB_V1: "true" }),
  );
  assert.equal(
    relayEnabledInDb({ WB_ROOM_ENABLED: "true", WB_ROOM_COLLAB_V1: "true" }),
    true,
  );
  assert.equal(relayEnabledInWorker(process.env), true, "测试环境开关应打开");
  const stopOff = startRoomTasks(db, {});
  assert.equal(typeof stopOff, "function");
  await stopOff();
  const stopOn = startRoomTasks(db, {
    WB_ROOM_ENABLED: "true",
    WB_DUET_DISABLED: "false",
  });
  assert.equal(typeof stopOn, "function");
  await stopOn();

  const queue = new RoomQueue(db, tenantKey);
  const roster = ["dev", "qa", "ops", "lead", "analyst", "new"];
  app = await application({
    db,
    origin,
    demo: true,
    roomSource: { tenantKey, listMembers: async () => roster },
  });
  const freshDirectory = () =>
    sql(
      "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
      tenant,
      Date.now(),
    );
  const raw = (
    method: "GET" | "POST",
    url: string,
    headers: Record<string, string>,
    payload?: object,
  ) =>
    app!.inject({
      method,
      url,
      headers,
      ...(payload !== undefined ? { payload } : {}),
    });
  const call = async (
    method: "GET" | "POST",
    url: string,
    headers: Record<string, string>,
    payload?: object,
  ) => {
    await freshDirectory();
    return raw(method, url, headers, payload);
  };
  async function login(uid: string) {
    await freshDirectory();
    const res = await app!.inject({
      method: "POST",
      url: "/auth/demo",
      headers: { host: "127.0.0.1", origin },
      payload: { uid },
    });
    assert.equal(res.statusCode, 200, res.body);
    return {
      host: "127.0.0.1",
      origin,
      cookie: res.cookies.map((c) => c.name + "=" + c.value).join("; "),
      "x-wb-csrf": res.json().csrf,
    } as Record<string, string>;
  }
  const devH = await login("dev");
  const qaH = await login("qa");
  const opsH = await login("ops");
  const leadH = await login("lead");
  const analystH = await login("analyst");
  const H: Record<string, Record<string, string>> = {
    dev: devH,
    qa: qaH,
    ops: opsH,
    lead: leadH,
    analyst: analystH,
  };
  async function send(text: string, senderId: string, chat: string) {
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
        { tenant, uid: senderId, epoch: 1 } as any,
        { tenantKey, chatId: chat, uids: roster } as any,
      ),
    );
  }
  async function manage(
    roomId: string,
    payload: object,
    headers: Record<string, string>,
    status = 200,
  ) {
    const res = await call(
      "POST",
      "/rooms/" + roomId + "/members",
      headers,
      payload,
    );
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  }
  type Device = { id: string; token: string; uid: string };
  async function device(uid: string): Promise<Device> {
    const token = "xd_" + randomBytes(32).toString("base64url");
    const id = randomBytes(16).toString("hex");
    await sql(
      "INSERT INTO duet_device(tenant,id,token_hash,pub,uid,epoch,expires) VALUES($1,$2,$3,'fake',$4,1,now()+interval '30 days')",
      tenant,
      id,
      hash(token),
      uid,
    );
    return { id, token, uid };
  }
  async function rpc(d: Device, payload: object, status = 200) {
    await freshDirectory();
    const res = await raw(
      "POST",
      "/duet/rpc",
      { host: "127.0.0.1", authorization: "Bearer " + d.token },
      payload,
    );
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  }
  async function expectProblem(
    d: Device,
    payload: object,
    status: number,
    code: string,
    messagePart?: string,
  ) {
    await freshDirectory();
    const res = await raw(
      "POST",
      "/duet/rpc",
      { host: "127.0.0.1", authorization: "Bearer " + d.token },
      payload,
    );
    assert.equal(res.statusCode, status, res.body);
    const body = res.json();
    assert.equal(body.error, code, res.body);
    if (messagePart !== undefined)
      assert(
        String(body.message).includes(messagePart),
        "message " + JSON.stringify(body.message) + " 缺少 " + messagePart,
      );
    return body;
  }
  async function openRoom(chat: string, members: string[], observer?: string) {
    const opened = await send("开房", "dev", chat);
    const roomId = opened.roomId as string;
    assert(roomId, "开房失败 " + JSON.stringify(opened));
    for (const uid of members) {
      if (uid === "qa") {
        const joined = await send("加入", "qa", chat);
        assert.equal(joined.code, "joined");
      } else {
        await manage(roomId, { action: "invite", uid, role: "member" }, devH);
        await manage(roomId, { action: "accept" }, H[uid]);
      }
    }
    if (observer) {
      await manage(
        roomId,
        { action: "invite", uid: observer, role: "observer" },
        devH,
      );
      await manage(roomId, { action: "accept" }, H[observer]);
    }
    return roomId;
  }
  async function roomInfo(roomId: string) {
    const topicId = (
      await one(
        "SELECT id::text AS id FROM room_topic WHERE tenant=$1 AND room=$2 ORDER BY created_at NULLS LAST, id LIMIT 1",
        tenant,
        roomId,
      )
    ).id as string;
    await sql(
      "UPDATE room_outbox SET state='delivered',needs_check=false WHERE tenant=$1 AND room=$2",
      tenant,
      roomId,
    );
    const row = await one(
      `SELECT e.seq FROM room_event e LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
         WHERE e.tenant=$1 AND e.room=$2 AND coalesce(o.state,'delivered')='delivered' ORDER BY e.seq LIMIT 1`,
      tenant,
      roomId,
    );
    assert(row, "房间缺少已投递公开事件");
    return { topicId, sourceSeq: Number(row.seq) };
  }
  const tasksPath = (roomId: string) => "/rooms/" + roomId + "/tasks";
  let seqNo = 0;
  const nextId = (prefix: string) =>
    `${prefix}-${++seqNo}-${randomBytes(2).toString("hex")}`;
  async function createTask(
    roomId: string,
    src: { topicId: string; sourceSeq: number },
    overrides: Record<string, unknown> = {},
  ) {
    const res = await call("POST", tasksPath(roomId), devH, {
      requestId: nextId("tc"),
      expectedVersion: 0,
      topicId: src.topicId,
      sourceSeq: src.sourceSeq,
      title: "虚构任务：准备已验收的输入成果",
      objective: "虚构目标：准备虚构输入。",
      acceptance: "虚构验收：逐项注明虚构来源。",
      ownerUid: "qa",
      reviewerUid: "ops",
      ...overrides,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.code, "ok", res.body);
    return body;
  }
  async function taskAct(
    roomId: string,
    taskId: string,
    headers: Record<string, string>,
    payload: Record<string, unknown>,
    status = 200,
  ) {
    const res = await call(
      "POST",
      tasksPath(roomId) + "/" + taskId + "/actions",
      headers,
      { requestId: nextId("ta"), ...payload },
    );
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  }
  const txRun = async <T>(
    action: (tx: PoolClient) => Promise<T>,
  ): Promise<T> => {
    await freshDirectory();
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const out = await action(client);
      await client.query("COMMIT");
      return out;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };
  async function expectSqlError(
    query: string,
    args: unknown[],
    pattern: RegExp,
  ) {
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      let failed: any;
      try {
        await client.query(query, args);
      } catch (error) {
        failed = error;
      }
      await client.query("ROLLBACK");
      assert(failed, "必须被数据库约束拒绝: " + query);
      assert(
        pattern.test(String(failed.message)),
        "错误信息不符: " + String(failed.message),
      );
    } finally {
      client.release();
    }
  }
  const dDev = await device("dev");
  const dQa = await device("qa");
  const dOps = await device("ops");
  const dLead = await device("lead");
  const dAnalyst = await device("analyst");
  const dNew = await device("new");
  const dBad = await device("dev");
  await sql("UPDATE duet_device SET revoked=true WHERE id=$1", dBad.id);

  // 快照与静默断言。
  const quietTables = [
    "room_event",
    "room_outbox",
    "room_job",
    "room_request",
    "room_request_turn",
  ];
  const reportTables = [
    "room_report",
    "room_report_author",
    "room_report_outbox",
    "room_report_public",
  ];
  const countTables = [
    "room_task",
    "room_task_action",
    "room_task_request",
    "room_task_lease",
    "room_artifact",
    "room_task_dependency",
    ...quietTables,
    ...reportTables,
    "room_relay",
    "room_relay_party",
    "room_relay_round",
    "room_relay_event",
    "room_relay_request",
  ];
  async function snapshot(roomId: string) {
    const counts: Record<string, number> = {};
    for (const table of countTables)
      counts[table] = Number(
        (
          await one(
            `SELECT count(*)::int AS c FROM ${table} WHERE tenant=$1 AND room=$2`,
            tenant,
            roomId,
          )
        ).c,
      );
    const room = await one(
      "SELECT revision,next_seq,state,reopen_required FROM room WHERE tenant=$1 AND id=$2",
      tenant,
      roomId,
    );
    return {
      counts,
      revision: Number(room.revision),
      next_seq: Number(room.next_seq),
      state: room.state,
      reopen_required: room.reopen_required,
    };
  }
  function assertRelayQuiet(
    before: Awaited<ReturnType<typeof snapshot>>,
    after: Awaited<ReturnType<typeof snapshot>>,
    label: string,
  ) {
    for (const table of [...quietTables, ...reportTables])
      assert.equal(
        after.counts[table],
        before.counts[table],
        label + " 意外写入 " + table,
      );
    assert.equal(after.revision, before.revision, label + " 改了 revision");
    assert.equal(after.next_seq, before.next_seq, label + " 改了 next_seq");
  }
  function assertSnapshotEqual(
    before: Awaited<ReturnType<typeof snapshot>>,
    after: Awaited<ReturnType<typeof snapshot>>,
    label: string,
  ) {
    assert.deepEqual(after, before, label + " 必须零写入");
  }

  // 输入成果：一个先经 T04 领取/提交、再经 T03 验收的普通任务成果。
  const submitBody = (
    roomId: string,
    taskId: string,
    attemptId: string,
    expectedVersion: number,
    overrides: Record<string, unknown> = {},
  ) => ({
    op: "task_submit",
    roomId,
    agentsV2: true,
    collabV1: true,
    taskId,
    attemptId,
    requestId: nextId("submit"),
    expectedVersion,
    kind: "text",
    ref: "虚构交付说明：三项虚构核对完成",
    summary: "虚构摘要：交付虚构清单与核对结果",
    verify: "虚构验证：隔离环境重跑虚构核对脚本",
    limits: "虚构限制：只适用于虚构样例",
    ...overrides,
  });
  const claimBody = (
    roomId: string,
    taskId: string,
    expectedVersion: number,
  ) => ({
    op: "task_claim",
    roomId,
    agentsV2: true,
    collabV1: true,
    taskId,
    requestId: nextId("claim"),
    expectedVersion,
  });
  const taskRow = async (roomId: string, taskId: string) =>
    one(
      `SELECT state,version,title,owner_uid,reviewer_uid,blocked_reason,depends_on::text[] AS depends_on,
              approved_artifact_id::text AS approved_artifact_id,submitted_artifact_id::text AS submitted_artifact_id
         FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3`,
      tenant,
      roomId,
      taskId,
    );
  const prepareInput = async (
    roomId: string,
    src: { topicId: string; sourceSeq: number },
    owner = "qa",
  ) => {
    const created = await createTask(roomId, src, { ownerUid: owner });
    const accepted = await taskAct(roomId, created.taskId, H[owner], {
      action: "accept",
      expectedVersion: created.task.version,
    });
    assert.equal(accepted.task.state, "accepted");
    const d = owner === "dev" ? dDev : owner === "qa" ? dQa : dOps;
    const claimed = await rpc(
      d,
      claimBody(roomId, created.taskId, accepted.task.version),
    );
    assert.equal(claimed.code, "ok", JSON.stringify(claimed));
    const submitted = await rpc(
      d,
      submitBody(
        roomId,
        created.taskId,
        claimed.attemptId,
        claimed.task.version,
        { ref: "虚构输入交付：已核对的虚构输入" },
      ),
    );
    assert.equal(submitted.code, "ok", JSON.stringify(submitted));
    const approved = await taskAct(roomId, created.taskId, opsH, {
      action: "approve",
      expectedVersion: submitted.task.version,
      artifactVersion: submitted.artifactVersion,
    });
    assert.equal(
      approved.task.state,
      "accepted_done",
      JSON.stringify(approved),
    );
    assert.equal(approved.task.approvedArtifactId, submitted.artifactId);
    return {
      taskId: created.taskId as string,
      artifactId: submitted.artifactId as string,
      artifactVersion: Number(submitted.artifactVersion),
    };
  };

  // ---------- 接力请求构造 ----------
  const scopeFor = (
    deadlineMs: number,
    overrides: Record<string, unknown> = {},
    theme = "software_fix",
  ) => ({
    people: [
      { role: "proposer", uid: "dev" },
      { role: "tester", uid: "qa" },
      { role: "fixer", uid: "qa" },
      { role: "acceptor", uid: "ops" },
    ],
    devices: [
      { role: "tester", deviceId: dQa.id },
      { role: "acceptor", deviceId: dOps.id },
    ],
    deadlineMs,
    steps: relaySamples[theme].steps.map((step) => ({ ...step })),
    ...overrides,
  });
  const steps1 = relaySamples.software_fix.steps.map((step) => ({ ...step }));
  const proposeBody = (
    roomId: string,
    src: { topicId: string; sourceSeq: number },
    input: { artifactId: string; artifactVersion: number },
    overrides: Record<string, unknown> = {},
  ) => ({
    op: "task_relay_propose",
    roomId,
    agentsV2: true,
    collabV1: true,
    requestId: nextId("rp"),
    expectedVersion: 0,
    topicId: src.topicId,
    sourceSeq: src.sourceSeq,
    goal: relaySamples.software_fix.goal,
    acceptance: relaySamples.software_fix.acceptance,
    scope: scopeFor(Date.now() + 3600_000),
    participants: { testerUid: "qa", fixerUid: "qa", acceptorUid: "ops" },
    inputArtifactId: input.artifactId,
    inputArtifactVersion: input.artifactVersion,
    limit: 2,
    ...overrides,
  });
  const confirmBody = (
    roomId: string,
    relayId: string,
    expectedVersion: number,
    overrides: Record<string, unknown> = {},
  ) => ({
    op: "task_relay_confirm",
    roomId,
    agentsV2: true,
    collabV1: true,
    requestId: nextId("rc"),
    expectedVersion,
    relayId,
    consent: true,
    ...overrides,
  });
  const resultBody = (
    roomId: string,
    relayId: string,
    expectedVersion: number,
    roundNo: number,
    outcome: string,
    artifactId: string,
    artifactVersion: number,
    overrides: Record<string, unknown> = {},
  ) => ({
    op: "task_relay_result",
    roomId,
    agentsV2: true,
    collabV1: true,
    requestId: nextId("rr"),
    expectedVersion,
    relayId,
    roundNo,
    outcome,
    artifactId,
    artifactVersion,
    ...overrides,
  });
  const controlBody = (
    roomId: string,
    relayId: string,
    expectedVersion: number,
    action: string,
    overrides: Record<string, unknown> = {},
  ) => ({
    op: "task_relay_control",
    roomId,
    agentsV2: true,
    collabV1: true,
    requestId: nextId("rx"),
    expectedVersion,
    relayId,
    action,
    ...overrides,
  });
  const getBody = (roomId: string, relayId?: string) => ({
    op: "task_relay_get",
    roomId,
    agentsV2: true,
    collabV1: true,
    ...(relayId ? { relayId } : {}),
  });

  function assertViewKeys(view: any, label: string) {
    const optionalKeys = [
      "blockReason",
      "blockedFrom",
      "pausedFrom",
      "reportId",
    ];
    for (const key of Object.keys(view))
      assert(
        (relayViewKeys as readonly string[]).includes(key),
        label + " 投影出现白名单外键: " + key,
      );
    for (const key of relayViewKeys)
      if (!optionalKeys.includes(key))
        assert(
          Object.prototype.hasOwnProperty.call(view, key),
          label + " 投影缺少必出键: " + key,
        );
    for (const key of optionalKeys)
      if (Object.prototype.hasOwnProperty.call(view, key))
        assert.notEqual(
          view[key],
          undefined,
          label + " 可选键不得为 undefined",
        );
    relayViewSchema.parse(view);
    for (const round of view.rounds) {
      assert.deepEqual(
        Object.keys(round).sort(),
        [
          "roundNo",
          "kind",
          "attemptNo",
          "taskId",
          "inputArtifactId",
          "inputArtifactVersion",
          "deliveryState",
          ...(round.deliveredArtifactId ? ["deliveredArtifactId"] : []),
          ...(round.deliveredArtifactVersion
            ? ["deliveredArtifactVersion"]
            : []),
          ...(round.deliveredAtMs !== undefined ? ["deliveredAtMs"] : []),
          ...(round.verificationBasis !== undefined
            ? ["verificationBasis"]
            : []),
          ...(round.outcome !== undefined ? ["outcome"] : []),
          ...(round.responsibleUid !== undefined ? ["responsibleUid"] : []),
          ...(round.closedAtMs !== undefined ? ["closedAtMs"] : []),
          "createdAtMs",
        ].sort(),
        label + " 轮次投影键",
      );
    }
  }
  async function getRelay(
    d: Device,
    roomId: string,
    relayId?: string,
  ): Promise<any> {
    const res = await rpc(d, getBody(roomId, relayId));
    assert.equal(res.code, "ok", JSON.stringify(res));
    if (relayId) {
      assertViewKeys(res.relay, "get " + relayId);
      assert.equal(res.relay.relayId, relayId);
      return res.relay;
    }
    assert(Array.isArray(res.relays));
    return res.relays;
  }
  async function propose(
    roomId: string,
    src: { topicId: string; sourceSeq: number },
    input: { artifactId: string; artifactVersion: number },
    overrides: Record<string, unknown> = {},
  ) {
    const res = await rpc(dDev, proposeBody(roomId, src, input, overrides));
    assert.equal(res.code, "ok", JSON.stringify(res));
    assertViewKeys(res.relay, "propose");
    return res.relay as any;
  }
  async function consentAll(roomId: string, relayId: string) {
    for (const d of [dDev, dQa, dOps]) {
      const view = await getRelay(d, roomId, relayId);
      const res = await rpc(d, confirmBody(roomId, relayId, view.version));
      assert.equal(res.code, "ok", JSON.stringify(res));
      assertViewKeys(res.relay, "confirm");
    }
    return getRelay(dDev, roomId, relayId);
  }
  const roundRows = (roomId: string, relayId: string) =>
    sql(
      `SELECT round_no,kind,attempt_no,task::text AS task,input_artifact_id::text AS input_artifact_id,
              input_artifact_version,delivery_state,delivered_artifact_id::text AS delivered_artifact_id,
              delivered_artifact_version,delivered_at IS NOT NULL AS has_delivered_at,verification_basis,
              outcome,responsible_uid,closed_at IS NOT NULL AS has_closed_at
         FROM room_relay_round WHERE tenant=$1 AND room=$2 AND relay=$3 ORDER BY round_no`,
      tenant,
      roomId,
      relayId,
    );
  const relayRow = (roomId: string, relayId: string) =>
    one(
      `SELECT phase,attempt,limit_max,version,block_reason,blocked_from,paused_from,consent_from,
              scope->>'deadlineMs' AS deadline_ms,report_id
         FROM room_relay WHERE tenant=$1 AND room=$2 AND id=$3`,
      tenant,
      roomId,
      relayId,
    );
  const leaseOf = (roomId: string, attemptId: string) =>
    one(
      `SELECT state,end_reason,ended_at,stop_requested_at,stop_reason
         FROM room_task_lease WHERE tenant=$1 AND room=$2 AND attempt_id=$3`,
      tenant,
      roomId,
      attemptId,
    );
  async function claimRound(
    roomId: string,
    taskId: string,
    d: Device,
  ): Promise<any> {
    const task = await taskRow(roomId, taskId);
    const res = await rpc(d, claimBody(roomId, taskId, Number(task.version)));
    assert.equal(res.code, "ok", JSON.stringify(res));
    return res;
  }
  async function submitRound(
    roomId: string,
    taskId: string,
    claim: any,
    d: Device,
    overrides: Record<string, unknown> = {},
  ): Promise<any> {
    const res = await rpc(
      d,
      submitBody(
        roomId,
        taskId,
        claim.attemptId,
        claim.task.version,
        overrides,
      ),
    );
    assert.equal(res.code, "ok", JSON.stringify(res));
    return res;
  }
  async function approveTask(
    roomId: string,
    taskId: string,
    artifactId: string,
    artifactVersion: number,
  ): Promise<any> {
    const task = await taskRow(roomId, taskId);
    const res = await taskAct(roomId, taskId, opsH, {
      action: "approve",
      expectedVersion: Number(task.version),
      artifactVersion,
    });
    assert.equal(res.task.state, "accepted_done", JSON.stringify(res));
    assert.equal(res.task.approvedArtifactId, artifactId);
    return res;
  }
  const tick = (nowMs: number = Date.now()) => relayTick(db, nowMs);

  // 每个房间：开房 + 已验收输入成果。
  const newRoom = async (
    chat: string,
    members: string[] = ["qa", "ops"],
    observer: string | undefined = "lead",
  ) => {
    const roomId = await openRoom(chat, members, observer);
    const src = await roomInfo(roomId);
    const input = await prepareInput(roomId, src);
    return { roomId, src, input };
  };

  // ---------- 1.3 约束反例、开关关闭与级联（R1 房内） ----------
  const R1 = await newRoom("relay-r1", ["qa", "ops", "analyst"], "lead");
  const rid1 = R1.roomId;
  {
    const CHECK = /violates check constraint/;
    const baseRelay = (over: Record<string, unknown> = {}) => ({
      id: randomUUID(),
      topic_id: R1.src.topicId,
      source_seq: R1.src.sourceSeq,
      goal: "虚构目标",
      acceptance: "虚构验收",
      scope: scopeFor(Date.now() + 3600_000),
      proposer_uid: "dev",
      tester_uid: "qa",
      fixer_uid: "qa",
      acceptor_uid: "ops",
      input_artifact_id: R1.input.artifactId,
      input_artifact_version: R1.input.artifactVersion,
      limit_max: 2,
      attempt: 0,
      phase: "stopped",
      block_reason: null,
      blocked_from: null,
      paused_from: null,
      consent_from: null,
      report_id: null,
      ...over,
    });
    const relayInsertSql = `INSERT INTO room_relay(tenant,room,id,topic_id,source_seq,goal,acceptance,scope,
      proposer_uid,tester_uid,fixer_uid,acceptor_uid,input_artifact_id,input_artifact_version,
      limit_max,attempt,phase,block_reason,blocked_from,paused_from,consent_from,report_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)`;
    const relayInsertArgs = (r: any) => [
      tenant,
      rid1,
      r.id,
      r.topic_id,
      r.source_seq,
      r.goal,
      r.acceptance,
      typeof r.scope === "string" ? r.scope : JSON.stringify(r.scope),
      r.proposer_uid,
      r.tester_uid,
      r.fixer_uid,
      r.acceptor_uid,
      r.input_artifact_id,
      r.input_artifact_version,
      r.limit_max,
      r.attempt,
      r.phase,
      r.block_reason,
      r.blocked_from,
      r.paused_from,
      r.consent_from,
      r.report_id,
    ];
    const insertRelayOk = async (over: Record<string, unknown> = {}) => {
      const r = baseRelay(over);
      await db.pool.query(relayInsertSql, relayInsertArgs(r));
      return r;
    };
    const insertRelayBad = (over: Record<string, unknown>, pattern = CHECK) =>
      expectSqlError(relayInsertSql, relayInsertArgs(baseRelay(over)), pattern);
    await insertRelayBad({ limit_max: 3 });
    await insertRelayBad({ limit_max: 0 });
    await insertRelayBad({ limit_max: 1, attempt: 2 });
    await insertRelayBad({ attempt: 3 });
    await insertRelayBad({ phase: "check", block_reason: "disconnected" });
    await insertRelayBad({
      phase: "blocked",
      block_reason: null,
      blocked_from: "check",
    });
    await insertRelayBad({
      phase: "blocked",
      block_reason: "mystery",
      blocked_from: "check",
    });
    await insertRelayBad({
      phase: "blocked",
      block_reason: "disconnected",
      blocked_from: null,
    });
    await insertRelayBad({
      phase: "blocked",
      block_reason: "disconnected",
      blocked_from: "passed",
    });
    await insertRelayBad({ phase: "paused", paused_from: null });
    await insertRelayBad({ phase: "check", paused_from: "check" });
    await insertRelayBad({ phase: "paused", paused_from: "passed" });
    await insertRelayBad({ phase: "fix", consent_from: "check" });
    await insertRelayBad({ phase: "pending_consent", consent_from: "passed" });
    await insertRelayBad({ acceptor_uid: "qa" });
    await insertRelayBad({ goal: "" });
    await insertRelayBad({ report_id: "bad report id" });
    await insertRelayBad({
      scope: { ...scopeFor(Date.now() + 3600_000), huge: "x".repeat(9000) },
    });
    await insertRelayBad({ phase: "bogus" });
    const cr = await insertRelayOk();
    // 合法边界：paused / blocked 配对与 limit=1 上限恰好等于 attempt。
    const pausedOk = await insertRelayOk({
      phase: "paused",
      paused_from: "check",
    });
    assert(pausedOk.id);
    const blockedOk = await insertRelayOk({
      phase: "blocked",
      block_reason: "disconnected",
      blocked_from: "retest",
      attempt: 2,
      limit_max: 2,
    });
    assert(blockedOk.id);
    await insertRelayOk({
      phase: "pending_consent",
      consent_from: "fix",
      attempt: 1,
      limit_max: 1,
    });
    const partySql = `INSERT INTO room_relay_party(tenant,room,relay,role,uid,scope_digest,state,consent)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)`;
    const partyArgs = (over: Record<string, unknown> = {}) => [
      tenant,
      rid1,
      cr.id,
      over.role ?? "proposer",
      over.uid ?? "dev",
      over.scope_digest ?? null,
      over.state ?? "required",
      over.consent ?? false,
    ];
    await db.pool.query(partySql, partyArgs());
    await expectSqlError(
      partySql,
      partyArgs({
        role: "tester",
        uid: "qa",
        state: "confirmed",
        consent: true,
      }),
      CHECK,
    );
    await expectSqlError(
      partySql,
      partyArgs({
        role: "tester",
        uid: "qa",
        state: "confirmed",
        consent: false,
        scope_digest: "a".repeat(64),
      }),
      CHECK,
    );
    await expectSqlError(partySql, partyArgs({ role: "viewer" }), CHECK);
    await expectSqlError(
      partySql,
      partyArgs({ role: "tester", uid: "qa", state: "pending" }),
      CHECK,
    );
    await expectSqlError(
      partySql,
      partyArgs({
        role: "tester",
        uid: "qa",
        state: "confirmed",
        consent: true,
        scope_digest: "a".repeat(200),
      }),
      CHECK,
    );
    // 合法确认行：confirmed = consent AND digest IS NOT NULL。
    await db.pool.query(
      partySql,
      partyArgs({
        role: "tester",
        uid: "qa",
        state: "confirmed",
        consent: true,
        scope_digest: "b".repeat(64),
      }),
    );
    const throwTask = await createTask(rid1, R1.src, {
      title: "虚构任务：约束反例占位",
    });
    const roundSql = `INSERT INTO room_relay_round(tenant,room,relay,round_no,kind,attempt_no,task,
      input_artifact_id,input_artifact_version,delivery_state,delivered_artifact_id,
      delivered_artifact_version,delivered_at,verification_basis,outcome,responsible_uid)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`;
    const roundArgs = (over: Record<string, unknown> = {}) => {
      const r: Record<string, any> = {
        round_no: 1,
        kind: "check",
        attempt_no: 0,
        task: throwTask.taskId,
        input_artifact_id: R1.input.artifactId,
        input_artifact_version: 1,
        delivery_state: "pending",
        delivered_artifact_id: null,
        delivered_artifact_version: null,
        delivered_at: null,
        verification_basis: null,
        outcome: null,
        responsible_uid: null,
        ...over,
      };
      return [
        tenant,
        rid1,
        cr.id,
        r.round_no,
        r.kind,
        r.attempt_no,
        r.task,
        r.input_artifact_id,
        r.input_artifact_version,
        r.delivery_state,
        r.delivered_artifact_id,
        r.delivered_artifact_version,
        r.delivered_at,
        r.verification_basis,
        r.outcome,
        r.responsible_uid,
      ];
    };
    await db.pool.query(roundSql, roundArgs());
    await expectSqlError(
      roundSql,
      roundArgs({ round_no: 2, kind: "fix", attempt_no: 0 }),
      CHECK,
    );
    await expectSqlError(
      roundSql,
      roundArgs({ round_no: 2, kind: "check", attempt_no: 1 }),
      CHECK,
    );
    await expectSqlError(
      roundSql,
      roundArgs({ round_no: 2, kind: "fix", attempt_no: 3 }),
      CHECK,
    );
    await expectSqlError(
      roundSql,
      roundArgs({
        round_no: 2,
        kind: "retest",
        attempt_no: 1,
        delivery_state: "delivered",
      }),
      CHECK,
    );
    await expectSqlError(
      roundSql,
      roundArgs({
        round_no: 2,
        kind: "retest",
        attempt_no: 1,
        delivered_artifact_id: R1.input.artifactId,
        delivered_artifact_version: 1,
      }),
      CHECK,
    );
    await expectSqlError(
      roundSql,
      roundArgs({
        round_no: 2,
        kind: "retest",
        attempt_no: 1,
        delivery_state: "delivered",
        delivered_artifact_id: R1.input.artifactId,
        delivered_artifact_version: 1,
      }),
      CHECK,
    );
    await expectSqlError(
      roundSql,
      roundArgs({
        round_no: 2,
        kind: "retest",
        attempt_no: 1,
        outcome: "bogus",
      }),
      CHECK,
    );
    await expectSqlError(
      roundSql,
      roundArgs({
        round_no: 2,
        kind: "retest",
        attempt_no: 1,
        verification_basis: "x".repeat(2001),
      }),
      CHECK,
    );
    await expectSqlError(
      roundSql,
      roundArgs({
        round_no: 2,
        kind: "retest",
        attempt_no: 1,
        delivery_state: "lost",
      }),
      CHECK,
    );
    await expectSqlError(
      roundSql,
      roundArgs({ round_no: 1, kind: "retest", attempt_no: 1 }),
      /duplicate key|unique constraint/,
    );
    await expectSqlError(
      roundSql,
      roundArgs({ round_no: 2, kind: "retest", attempt_no: 1 }),
      /duplicate key|unique constraint/,
    );
    const eventSql = `INSERT INTO room_relay_event(tenant,room,relay,event_key,digest,result)
      VALUES($1,$2,$3,$4,$5,'{}'::jsonb)`;
    await db.pool.query(eventSql, [
      tenant,
      rid1,
      cr.id,
      "evt-1",
      "a".repeat(64),
    ]);
    await expectSqlError(
      eventSql,
      [tenant, rid1, cr.id, "evt-1", "b".repeat(64)],
      /duplicate key|unique constraint/,
    );
    await expectSqlError(
      eventSql,
      [tenant, rid1, cr.id, "", "a".repeat(64)],
      CHECK,
    );
    const reqSql = `INSERT INTO room_relay_request(tenant,room,uid,request_id,command,digest,result)
      VALUES($1,$2,$3,$4,$5,$6,'{}'::jsonb)`;
    await db.pool.query(reqSql, [
      tenant,
      rid1,
      "dev",
      "constraint-req-1",
      "relay:control",
      "c".repeat(64),
    ]);
    await expectSqlError(
      reqSql,
      [
        tenant,
        rid1,
        "dev",
        "constraint-req-1",
        "relay:control",
        "c".repeat(64),
      ],
      /duplicate key|unique constraint/,
    );
    await expectSqlError(
      reqSql,
      [tenant, rid1, "dev", "bad id!", "relay:control", "c".repeat(64)],
      CHECK,
    );
    // 删除任务级联删除其 relay 轮次行；relay 行本身保留。
    await sql(
      "DELETE FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3",
      tenant,
      rid1,
      throwTask.taskId,
    );
    assert.equal(
      (
        await one(
          "SELECT count(*)::int AS c FROM room_relay_round WHERE tenant=$1 AND room=$2 AND relay=$3",
          tenant,
          rid1,
          cr.id,
        )
      ).c,
      0,
      "删除任务须级联删除其轮次行",
    );
    assert.equal(
      (
        await one(
          "SELECT count(*)::int AS c FROM room_relay WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          rid1,
          cr.id,
        )
      ).c,
      1,
    );
    // 开关关闭时 relayTick 直接返回 0 且零写入。
    const beforeOffTick = await snapshot(rid1);
    assert.equal(await relayTick(db, Date.now(), {}), 0);
    assert.equal(
      await relayTick(db, Date.now(), { WB_ROOM_ENABLED: "true" }),
      0,
    );
    assert.equal(
      await relayTick(db, Date.now(), {
        WB_ROOM_ENABLED: "true",
        WB_ROOM_COLLAB_V1: "true",
        WB_ROOM_AGENTS_V2: "false",
      }),
      0,
    );
    assertSnapshotEqual(
      beforeOffTick,
      await snapshot(rid1),
      "关闭时 relayTick",
    );
  }
  console.log("约束反例、级联删除与关闭时 relayTick 零写入通过");

  // ---------- G0. 门控与鉴权（400/401/403/404），先于账本与任何写入 ----------
  {
    const beforeGate = await snapshot(rid1);
    const restores: (() => void)[] = [];
    const off = (key: string, value: string | undefined) => {
      const env = process.env as Record<string, string | undefined>;
      const old = env[key];
      if (value === undefined) delete env[key];
      else env[key] = value;
      return () => {
        if (old === undefined) delete env[key];
        else env[key] = old;
      };
    };
    try {
      await expectProblem(
        dNew,
        proposeBody(rid1, R1.src, R1.input),
        404,
        "unavailable",
      );
      await expectProblem(
        dLead,
        proposeBody(rid1, R1.src, R1.input),
        403,
        "forbidden",
      );
      await expectProblem(
        dBad,
        proposeBody(rid1, R1.src, R1.input),
        401,
        "unavailable",
        "设备未授权",
      );
      await expectProblem(
        dDev,
        { ...proposeBody(rid1, R1.src, R1.input), agentsV2: undefined },
        400,
        "unavailable",
      );
      await expectProblem(
        dDev,
        { ...proposeBody(rid1, R1.src, R1.input), collabV1: undefined },
        400,
        "unavailable",
      );
      await expectProblem(
        dDev,
        { ...proposeBody(rid1, R1.src, R1.input), unknownKey: 1 },
        400,
        "unavailable",
      );
      await expectProblem(
        dDev,
        proposeBody(rid1, R1.src, R1.input, { limit: 3 }),
        400,
        "unavailable",
      );
      await expectProblem(
        dDev,
        proposeBody(rid1, R1.src, R1.input, { limit: 0 }),
        400,
        "unavailable",
      );
      await expectProblem(
        dDev,
        proposeBody(rid1, R1.src, {
          artifactId: R1.input.artifactId,
          artifactVersion: 99,
        }),
        400,
        "invalid",
      );
      await expectProblem(
        dDev,
        proposeBody(rid1, R1.src, {
          artifactId: randomUUID(),
          artifactVersion: 1,
        }),
        400,
        "invalid",
      );
      await expectProblem(
        dDev,
        proposeBody(rid1, R1.src, R1.input, { sourceSeq: 999999 }),
        400,
        "invalid",
      );
      await expectProblem(
        dDev,
        proposeBody(rid1, R1.src, R1.input, { expectedVersion: 1 }),
        409,
        "stale_revision",
      );
      await expectProblem(
        dDev,
        proposeBody(rid1, R1.src, R1.input, { topicId: randomUUID() }),
        400,
        "invalid",
      );
      // 五个 op 在开关关闭时都是 400「协议不匹配」且在门控处被拒。
      for (const [key, value] of [
        ["WB_ROOM_COLLAB_V1", "false"],
        ["WB_ROOM_AGENTS_V2", "false"],
      ] as const) {
        const restore = off(key, value);
        restores.push(restore);
        try {
          for (const payload of [
            proposeBody(rid1, R1.src, R1.input),
            confirmBody(rid1, randomUUID(), 1),
            resultBody(rid1, randomUUID(), 1, 1, "passed", randomUUID(), 1),
            controlBody(rid1, randomUUID(), 1, "pause"),
            getBody(rid1),
          ])
            await expectProblem(
              dDev,
              payload,
              400,
              "unavailable",
              "协议不匹配",
            );
        } finally {
          restore();
        }
      }
      {
        const restore = off("WB_ROOM_ENABLED", "false");
        try {
          await expectProblem(dDev, getBody(rid1), 404, "unavailable");
          await expectProblem(
            dDev,
            proposeBody(rid1, R1.src, R1.input),
            404,
            "unavailable",
          );
        } finally {
          restore();
        }
      }
    } finally {
      for (const restore of restores.reverse()) restore();
    }
    assertSnapshotEqual(beforeGate, await snapshot(rid1), "门控拒绝");
  }
  console.log("门控与鉴权（400/401/403/404）通过");

  // ---------- G1. path.initial_pass（含三权分离、变宽/收窄、重放、get、C02、暂停/停止/到期） ----------
  {
    const beforePropose = await snapshot(rid1);
    const propReqId = nextId("rp-prop");
    const propPayload = proposeBody(rid1, R1.src, R1.input, {
      requestId: propReqId,
      reportId: "01J-relay-report-1",
    });
    const prop = await rpc(dDev, propPayload);
    assert.equal(prop.code, "ok", JSON.stringify(prop));
    const R1a = prop.relayId as string;
    assertViewKeys(prop.relay, "propose");
    assert.equal(prop.relay.phase, "pending_consent");
    assert.equal(prop.relay.attempt, 0);
    assert.equal(prop.relay.limit, 2);
    assert.equal(prop.relay.version, 1);
    assert.equal(prop.relay.reportId, "01J-relay-report-1");
    assert.equal(prop.relay.participants.proposerUid, "dev");
    assert.equal(prop.relay.participants.testerUid, "qa");
    assert.equal(prop.relay.participants.fixerUid, "qa");
    assert.equal(prop.relay.participants.acceptorUid, "ops");
    assert.equal(prop.relay.parties.length, 4);
    for (const party of prop.relay.parties) {
      assert.equal(party.state, "required");
      assert.equal(party.consent, false);
      assert.equal(party.scopeDigest, undefined);
    }
    assert.equal(prop.relay.rounds.length, 0);
    assert.equal(prop.relay.summary.phase, "progress");
    assert.equal(prop.relay.summary.terminalBasis, undefined);
    assert.equal(prop.relay.responsibleRole, "proposer");
    assert.equal(prop.relay.responsibleUid, "dev");
    assert.equal(prop.relay.inputArtifactId, R1.input.artifactId);
    assert.equal(prop.relay.inputArtifactVersion, R1.input.artifactVersion);
    const afterPropose = await snapshot(rid1);
    assertRelayQuiet(beforePropose, afterPropose, "propose");
    assert.equal(
      afterPropose.counts.room_relay,
      beforePropose.counts.room_relay + 1,
    );
    assert.equal(
      afterPropose.counts.room_relay_party,
      beforePropose.counts.room_relay_party + 4,
    );
    assert.equal(
      afterPropose.counts.room_relay_request,
      beforePropose.counts.room_relay_request + 1,
    );
    assert.equal(afterPropose.counts.room_relay_round, 0);
    assert.equal(afterPropose.counts.room_task, beforePropose.counts.room_task);
    assert.equal(
      afterPropose.counts.room_report,
      0,
      "reportId 不创建 room_report",
    );
    assert.equal(afterPropose.counts.room_report_outbox, 0);

    // 重放：同 requestId 同载荷 → replayed；异载荷 → conflict；都不新增行。
    const replayProp = await rpc(dDev, propPayload);
    assert.equal(replayProp.code, "replayed");
    assert.equal(replayProp.replayed, true);
    assert.equal(replayProp.relayId, R1a);
    assert.equal(replayProp.relay.version, 1);
    await expectProblem(dDev, { ...propPayload, limit: 1 }, 409, "conflict");
    assert.equal(
      (await snapshot(rid1)).counts.room_relay,
      afterPropose.counts.room_relay,
    );

    // confirm 负控。
    await expectProblem(
      dDev,
      confirmBody(rid1, R1a, 99),
      409,
      "stale_revision",
    );
    await expectProblem(dAnalyst, confirmBody(rid1, R1a, 1), 403, "denied");
    await expectProblem(dLead, confirmBody(rid1, R1a, 1), 403, "forbidden");
    await expectProblem(
      dQa,
      confirmBody(rid1, R1a, 1, { scope: scopeFor(Date.now() + 7200_000) }),
      403,
      "denied",
    );
    await expectProblem(
      dDev,
      confirmBody(rid1, R1a, 1, { consent: false }),
      400,
      "unavailable",
    );
    await expectProblem(
      dQa,
      confirmBody(rid1, R1a, 1, { relayId: randomUUID() }),
      404,
      "not_found",
    );

    // 变宽：desipo 新增设备 + 期限后移 → confirm_required、受影响方回到 required、不建任务。
    const deadline = Date.now() + 7200_000;
    const wideScope = scopeFor(deadline);
    wideScope.devices.push({ role: "fixer", deviceId: dQa.id });
    const beforeWiden = await snapshot(rid1);
    const widenReq = confirmBody(rid1, R1a, 1, { scope: wideScope });
    await expectProblem(
      dDev,
      widenReq,
      409,
      "confirm_required",
      "授权范围已扩大",
    );
    const widenedView = await getRelay(dDev, rid1, R1a);
    assert.equal(widenedView.version, 2);
    assert.equal(widenedView.phase, "pending_consent");
    assert.equal(widenedView.scope.devices.length, 3);
    assert(
      widenedView.parties.every((party: any) => party.state === "required"),
    );
    assert(
      widenedView.parties.every(
        (party: any) => party.scopeDigest === undefined,
      ),
    );
    assert.equal((await snapshot(rid1)).counts.room_relay_round, 0);
    assert.equal(
      (await snapshot(rid1)).counts.room_task,
      beforeWiden.counts.room_task,
    );
    assertRelayQuiet(beforeWiden, await snapshot(rid1), "变宽");
    // 被拒请求不入账：同一请求重发出因版本已变返回 stale_revision，不二次生效。
    await expectProblem(dDev, widenReq, 409, "stale_revision");

    // 本人确认：dev 确认自己的行（v3），重放同结果。
    const devConfirmPayload = confirmBody(rid1, R1a, 2);
    const devConfirm = await rpc(dDev, devConfirmPayload);
    assert.equal(devConfirm.code, "ok");
    assert.equal(devConfirm.relay.version, 3);
    assert.equal(devConfirm.relay.phase, "pending_consent");
    assert.equal(
      devConfirm.relay.parties.find((party: any) => party.role === "proposer")
        .state,
      "confirmed",
    );
    assert(
      devConfirm.relay.parties
        .filter((party: any) => party.role !== "proposer")
        .every((party: any) => party.state === "required"),
    );
    const devReplay = await rpc(dDev, devConfirmPayload);
    assert.equal(devReplay.code, "replayed");
    assert.equal(devReplay.relay.version, 3);

    // 收窄（去掉 fixer 设备、期限不变）无需重确认：已确认方保持确认，version+1。
    const narrowScope = scopeFor(deadline);
    const narrowed = await rpc(
      dDev,
      confirmBody(rid1, R1a, 3, { scope: narrowScope }),
    );
    assert.equal(narrowed.code, "ok", JSON.stringify(narrowed));
    assert.equal(narrowed.relay.version, 4);
    assert.equal(narrowed.relay.phase, "pending_consent");
    assert.equal(narrowed.relay.scope.devices.length, 2);
    assert.equal(
      narrowed.relay.parties.find((party: any) => party.role === "proposer")
        .state,
      "confirmed",
    );

    // qa 同时确认 tester 与 fixer 两行；ops 确认后四方就绪 → check（首测不计次数）。
    const beforeConsent = await snapshot(rid1);
    const qaConfirm = await rpc(dQa, confirmBody(rid1, R1a, 4));
    assert.equal(qaConfirm.code, "ok");
    assert.equal(qaConfirm.relay.version, 5);
    assert.equal(qaConfirm.relay.phase, "pending_consent");
    assert.equal(
      qaConfirm.relay.parties.find((party: any) => party.role === "tester")
        .state,
      "confirmed",
    );
    assert.equal(
      qaConfirm.relay.parties.find((party: any) => party.role === "fixer")
        .state,
      "confirmed",
    );
    const opsConfirm = await rpc(dOps, confirmBody(rid1, R1a, 5));
    assert.equal(opsConfirm.code, "ok", JSON.stringify(opsConfirm));
    const checkView = opsConfirm.relay;
    assert.equal(checkView.phase, "check");
    assert.equal(checkView.attempt, 0);
    assert.equal(checkView.version, 6);
    assert.equal(checkView.rounds.length, 1);
    assert.equal((await relayRow(rid1, R1a)).consent_from, null);
    const checkRound = checkView.rounds[0];
    assert.equal(checkRound.kind, "check");
    assert.equal(checkRound.attemptNo, 0);
    assert.equal(checkRound.deliveryState, "pending");
    assert.equal(checkRound.inputArtifactId, R1.input.artifactId);
    assert.equal(checkRound.inputArtifactVersion, R1.input.artifactVersion);
    assert.equal(checkRound.responsibleUid, "qa");
    assert.equal(checkRound.outcome, undefined);
    const checkTaskId = checkRound.taskId as string;
    const checkTask = await taskRow(rid1, checkTaskId);
    assert.equal(checkTask.state, "accepted");
    assert.equal(Number(checkTask.version), 2);
    assert.equal(checkTask.title, "首测（不计次数）");
    assert.equal(checkTask.owner_uid, "qa");
    assert.equal(checkTask.reviewer_uid, "ops");
    assert.deepEqual(checkTask.depends_on, []);
    const checkActs = await sql(
      "SELECT version,action,actor_uid,from_state,to_state FROM room_task_action WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY version",
      tenant,
      rid1,
      checkTaskId,
    );
    assert.deepEqual(
      checkActs.map(
        (row: any) =>
          `${row.version}:${row.action}:${row.actor_uid}:${row.from_state}>${row.to_state}`,
      ),
      ["1:create:dev:null>proposed", "2:accept:qa:proposed>accepted"],
    );
    const afterConsent = await snapshot(rid1);
    assertRelayQuiet(beforeConsent, afterConsent, "confirm");
    assert.equal(afterConsent.counts.room_relay_round, 1);
    assert.equal(
      afterConsent.counts.room_task,
      beforeConsent.counts.room_task + 1,
    );
    assert.equal(
      afterConsent.counts.room_task_action,
      beforeConsent.counts.room_task_action + 2,
    );
    assert.equal(
      afterConsent.counts.room_task_lease,
      beforeConsent.counts.room_task_lease,
    );

    // task_relay_get：纯读零写入、投影白名单、成员可读、旁听 403、非成员 404。
    const beforeGet = await snapshot(rid1);
    const oneGet = await rpc(dQa, getBody(rid1, R1a));
    assert.equal(oneGet.code, "ok");
    assertViewKeys(oneGet.relay, "get");
    assert.equal(oneGet.relay.relayId, R1a);
    const listGet = await rpc(dDev, getBody(rid1));
    assert.equal(listGet.code, "ok");
    // 本房还留有 §1.3 合法边界样例插入的 relay，列表返回本房全部 relay。
    const listedRelay = listGet.relays.find(
      (item: any) => item.relayId === R1a,
    );
    assert(listedRelay, "列表必须包含 R1a");
    for (const item of listGet.relays) assertViewKeys(item, "get list");
    const analystGet = await rpc(dAnalyst, getBody(rid1, R1a));
    assert.equal(analystGet.code, "ok");
    const viewText = JSON.stringify(oneGet);
    for (const forbidden of [
      "token",
      "duet_device",
      "room_relay_event",
      "password",
    ])
      assert(!viewText.includes(forbidden), "投影泄露 " + forbidden);
    assertSnapshotEqual(beforeGet, await snapshot(rid1), "get 只读");
    await expectProblem(dLead, getBody(rid1, R1a), 403, "forbidden");
    await expectProblem(dNew, getBody(rid1, R1a), 404, "unavailable");
    await expectProblem(dDev, getBody(rid1, randomUUID()), 404, "not_found");

    // C02：check 阶段的进度摘要经 reportSubmitTx 投递（同一下游、无旁路）。
    const reportId = (
      await one(
        "INSERT INTO room_report(tenant,room,topic_id,owner_uid,audience,mode,trigger,consent,expires) VALUES($1,$2,$3,'dev','group','live','on_progress',true,now()+interval '5 hours') RETURNING id::text AS id",
        tenant,
        rid1,
        R1.src.topicId,
      )
    ).id as string;
    const submitReport = async (
      summary: any,
      sourceEventId: string,
      occurredAt: number,
    ) => {
      const payload = {
        reportId,
        sourceEventId,
        policyVersion: 1,
        phase: summary.phase,
        ...(summary.terminalBasis
          ? { terminalBasis: summary.terminalBasis }
          : {}),
        artifactVersion: 1,
        occurredAt,
        summary: summary.summary,
      };
      assert(reportSubmitPayload.safeParse(payload).success, "C02 载荷须合法");
      return txRun(async (tx) => {
        const reportRoom = await loadReportRoom(tx, tenant, rid1);
        assert(reportRoom, "报告房间不存在");
        return reportSubmitTx(
          tx,
          tenant,
          reportRoom!,
          { id: dDev.id, uid: "dev" },
          payload,
        );
      });
    };
    const progressAt = Date.now();
    const progressRes = await submitReport(
      checkView.summary,
      "relay-progress-1",
      progressAt,
    );
    assert.equal(progressRes.code, "ok", JSON.stringify(progressRes));
    const outbox1 = await sql(
      "SELECT kind,phase,terminal_basis,state,audience,text FROM room_report_outbox WHERE tenant=$1 AND report=$2 ORDER BY created_at,id",
      tenant,
      reportId,
    );
    assert.equal(outbox1.length, 1);
    assert.equal(outbox1[0].kind, "progress");
    assert.equal(outbox1[0].state, "pending");

    // 首测领取/提交走 T04；业务结论走 T03 验收后的 relay_result。
    const c1 = await claimRound(rid1, checkTaskId, dQa);
    assert.deepEqual(c1.inputs, []);
    assert.equal(c1.attemptNo, 1);
    const sub1 = await submitRound(rid1, checkTaskId, c1, dQa);
    assert.equal(sub1.artifactVersion, 1);
    const beforeResultNeg = await snapshot(rid1);
    const viewAfterSubmit = await getRelay(dDev, rid1, R1a);
    assert.equal(viewAfterSubmit.phase, "check");
    assert.equal(viewAfterSubmit.attempt, 0);
    assert.equal(viewAfterSubmit.rounds[0].deliveryState, "pending");
    await expectProblem(
      dQa,
      resultBody(
        rid1,
        R1a,
        viewAfterSubmit.version,
        1,
        "passed",
        sub1.artifactId,
        sub1.artifactVersion,
      ),
      403,
      "denied",
    );
    await expectProblem(
      dOps,
      resultBody(
        rid1,
        R1a,
        viewAfterSubmit.version,
        1,
        "passed",
        sub1.artifactId,
        sub1.artifactVersion,
      ),
      409,
      "acceptance_pending",
    );
    assertSnapshotEqual(
      beforeResultNeg,
      await snapshot(rid1),
      "未验收/执行人结论拒绝",
    );

    // T03 return（交付被退回）不推进、不扣次数、不记交付。
    const ret = await taskAct(rid1, checkTaskId, opsH, {
      action: "return",
      expectedVersion: Number((await taskRow(rid1, checkTaskId)).version),
      artifactVersion: sub1.artifactVersion,
      note: "虚构：请补充复现步骤",
    });
    assert.equal(ret.task.state, "accepted");
    const afterReturn = await getRelay(dDev, rid1, R1a);
    assert.equal(afterReturn.phase, "check");
    assert.equal(afterReturn.attempt, 0);
    assert.equal(afterReturn.rounds[0].deliveryState, "pending");
    await tick();
    const afterReturnTick = await getRelay(dDev, rid1, R1a);
    assert.equal(afterReturnTick.rounds[0].deliveryState, "pending");
    await expectProblem(
      dOps,
      resultBody(
        rid1,
        R1a,
        afterReturnTick.version,
        1,
        "passed",
        sub1.artifactId,
        sub1.artifactVersion,
      ),
      409,
      "acceptance_pending",
    );
    // 重新领取（新 T04 attempt）并提交新成果；验收前不记交付，验收后 tick 才记交付。
    const c2 = await claimRound(rid1, checkTaskId, dQa);
    assert.equal(c2.attemptNo, 2);
    assert.notEqual(c2.attemptId, c1.attemptId);
    const sub2 = await submitRound(rid1, checkTaskId, c2, dQa, {
      ref: "虚构交付说明：补充复现步骤后的交付",
    });
    await tick();
    const beforeApprove = await getRelay(dDev, rid1, R1a);
    assert.equal(beforeApprove.rounds[0].deliveryState, "pending");
    await approveTask(rid1, checkTaskId, sub2.artifactId, sub2.artifactVersion);
    const deliveredView = await getRelay(dDev, rid1, R1a);
    assert.equal(deliveredView.rounds[0].deliveryState, "pending");
    assert.equal(deliveredView.phase, "check");
    await tick();
    const delivered = await getRelay(dDev, rid1, R1a);
    const dRound = delivered.rounds[0];
    assert.equal(dRound.deliveryState, "delivered");
    assert.equal(dRound.deliveredArtifactId, sub2.artifactId);
    assert.equal(dRound.deliveredArtifactVersion, sub2.artifactVersion);
    assert(dRound.deliveredAtMs > 0, "须记录交付时间");
    assert(String(dRound.verificationBasis).includes("task:" + checkTaskId));
    assert(
      String(dRound.verificationBasis).includes("artifact:" + sub2.artifactId),
    );
    assert.equal(dRound.outcome, undefined, "交付检查不等于业务通过");
    assert.equal(delivered.phase, "check");
    // 重复 tick 幂等：全表零新增。
    const beforeIdempotentTick = await snapshot(rid1);
    await tick();
    assertSnapshotEqual(
      beforeIdempotentTick,
      await snapshot(rid1),
      "重复 tick",
    );

    // 错误版本/非法结论：拒绝且不消耗事件、不改阶段、不扣次数。
    const beforeWrong = await snapshot(rid1);
    await expectProblem(
      dOps,
      resultBody(
        rid1,
        R1a,
        delivered.version,
        1,
        "passed",
        sub2.artifactId,
        sub2.artifactVersion + 5,
      ),
      409,
      "version_mismatch",
    );
    await expectProblem(
      dOps,
      resultBody(
        rid1,
        R1a,
        delivered.version,
        1,
        "passed",
        randomUUID(),
        sub2.artifactVersion,
      ),
      409,
      "version_mismatch",
    );
    await expectProblem(
      dOps,
      resultBody(
        rid1,
        R1a,
        delivered.version,
        1,
        "failed",
        sub2.artifactId,
        sub2.artifactVersion,
      ),
      400,
      "invalid",
    );
    await expectProblem(
      dOps,
      resultBody(
        rid1,
        R1a,
        delivered.version,
        2,
        "passed",
        sub2.artifactId,
        sub2.artifactVersion,
      ),
      409,
      "invalid_transition",
    );
    assertSnapshotEqual(beforeWrong, await snapshot(rid1), "错误结论拒绝");

    // 首次通过：终态 passed，attempt 仍 0，不建修复任务。
    const passReq = resultBody(
      rid1,
      R1a,
      delivered.version,
      1,
      "passed",
      sub2.artifactId,
      sub2.artifactVersion,
      { note: "虚构验证依据：隔离环境重跑虚构核对通过。" },
    );
    const passRes = await rpc(dOps, passReq);
    assert.equal(passRes.code, "ok", JSON.stringify(passRes));
    const passView = passRes.relay;
    assert.equal(passView.phase, "passed");
    assert.equal(passView.attempt, 0);
    assert.equal(passView.version, delivered.version + 1);
    assert.equal(passView.rounds.length, 1);
    const pRound = passView.rounds[0];
    assert.equal(pRound.outcome, "passed");
    assert.equal(pRound.responsibleUid, "qa");
    assert(pRound.closedAtMs > 0);
    assert.equal(
      pRound.verificationBasis,
      "虚构验证依据：隔离环境重跑虚构核对通过。",
    );
    assert.equal(passView.blockReason, undefined);
    assert.equal(passView.pausedFrom, undefined);
    assert.equal(passView.responsibleRole, "acceptor");
    assert.equal(passView.responsibleUid, "ops");
    assert.equal(passView.summary.phase, "terminal");
    assert.equal(passView.summary.terminalBasis, "result");
    assert.equal(
      passView.summary.summary.heading,
      "接力结果：已通过（修复 0 次）",
    );
    assert.equal((await snapshot(rid1)).counts.room_relay_round, 1);
    // 重放与冲突：同 requestId 同载荷 → replayed；同 requestId 异载荷 → conflict。
    const passReplay = await rpc(dOps, passReq);
    assert.equal(passReplay.code, "replayed");
    assert.equal(passReplay.replayed, true);
    assert.equal(passReplay.relay.version, passView.version);
    await expectProblem(
      dOps,
      { ...passReq, note: "另一份虚构验证依据" },
      409,
      "conflict",
    );
    // 终态不可复活：任何继续请求被拒，零新任务。
    const beforeTerminal = await snapshot(rid1);
    await expectProblem(
      dOps,
      resultBody(
        rid1,
        R1a,
        passView.version,
        1,
        "passed",
        sub2.artifactId,
        sub2.artifactVersion,
      ),
      409,
      "invalid_transition",
    );
    await expectProblem(
      dDev,
      confirmBody(rid1, R1a, passView.version),
      409,
      "invalid_transition",
    );
    await expectProblem(
      dDev,
      controlBody(rid1, R1a, passView.version, "stop"),
      409,
      "invalid_transition",
    );
    await expectProblem(
      dDev,
      controlBody(rid1, R1a, passView.version, "pause"),
      409,
      "invalid_transition",
    );
    await tick();
    assertSnapshotEqual(
      beforeTerminal,
      await snapshot(rid1),
      "终态后拒绝与 tick",
    );

    // C02 终态摘要（passed → terminal/result）走同一提交路径与同一 schema。
    const terminalRes = await submitReport(
      passView.summary,
      "relay-pass-terminal",
      Date.now(),
    );
    assert.equal(terminalRes.code, "ok", JSON.stringify(terminalRes));
    const outbox2 = await sql(
      "SELECT kind,phase,terminal_basis,state,audience,text,summary FROM room_report_outbox WHERE tenant=$1 AND report=$2 ORDER BY created_at,id",
      tenant,
      reportId,
    );
    assert.equal(outbox2.length, 2);
    assert.equal(outbox2[1].kind, "terminal");
    assert.equal(outbox2[1].phase, "terminal");
    assert.equal(outbox2[1].terminal_basis, "result");
    assert.equal(outbox2[1].audience, "group");
    assert.equal(outbox2[1].state, "pending");
    assert(String(outbox2[1].text).includes("【结果】"));
    assert(String(outbox2[1].text).includes("接力结果：已通过（修复 0 次）"));
    assert(String(outbox2[1].text).includes("阶段：已通过"));
    assert(!JSON.stringify(outbox2[1]).includes(dDev.token));
    console.log("path.initial_pass（三权分离、变宽/收窄、get、C02、重放）通过");

    // ----- R1b：暂停只停新派发与新提交、不写租约不虚报终止；阻塞恢复回原阶段 -----
    const b = await propose(rid1, R1.src, R1.input, { limit: 2 });
    const R1b = b.relayId as string;
    const bConsented = await consentAll(rid1, R1b);
    assert.equal(bConsented.phase, "check");
    assert.equal(bConsented.rounds.length, 1);
    const bTaskId = bConsented.rounds[0].taskId as string;
    const bClaim = await claimRound(rid1, bTaskId, dQa);
    assert.equal(bClaim.attemptNo, 1);
    const bLeaseBefore = await leaseOf(rid1, bClaim.attemptId);
    assert.equal(bLeaseBefore.state, "active");
    assert.equal(bLeaseBefore.ended_at, null);

    // 进行中变宽（期限后移影响全部四方）：回到 pending_consent，记 consentFrom=check。
    const bView = await getRelay(dDev, rid1, R1b);
    const widenActive = scopeFor(Date.now() + 5 * 3600_000);
    await expectProblem(
      dDev,
      confirmBody(rid1, R1b, bView.version, { scope: widenActive }),
      409,
      "confirm_required",
    );
    const bWidened = await getRelay(dDev, rid1, R1b);
    assert.equal(bWidened.phase, "pending_consent");
    assert.equal((await relayRow(rid1, R1b)).consent_from, "check");
    assert(bWidened.parties.every((party: any) => party.state === "required"));
    // pending_consent 等待重确认期间 relayTick 不派发、不新建任务。
    const beforeWidenTick = await snapshot(rid1);
    await tick();
    assertSnapshotEqual(beforeWidenTick, await snapshot(rid1), "重确认中 tick");
    const bReconfirmed = await consentAll(rid1, R1b);
    assert.equal(bReconfirmed.phase, "check");
    assert.equal((await relayRow(rid1, R1b)).consent_from, null);
    assert.equal(bReconfirmed.rounds.length, 1);
    assert.equal(
      (await snapshot(rid1)).counts.room_task,
      beforeWidenTick.counts.room_task,
    );
    // 进行中任务的租约未被 relay 触碰。
    const bLeaseMid = await leaseOf(rid1, bClaim.attemptId);
    assert.equal(bLeaseMid.state, "active");
    assert.equal(bLeaseMid.ended_at, null);
    assert.equal(bLeaseMid.stop_requested_at, null);

    // pause：仅发起人；暂停后 result/confirm 返回 paused，tick 零新任务、不动租约。
    await expectProblem(
      dOps,
      controlBody(rid1, R1b, bReconfirmed.version, "pause"),
      403,
      "denied",
    );
    const pausedRes = await rpc(
      dDev,
      controlBody(rid1, R1b, bReconfirmed.version, "pause"),
    );
    assert.equal(pausedRes.code, "ok");
    const pausedView = pausedRes.relay;
    assert.equal(pausedView.phase, "paused");
    assert.equal(pausedView.pausedFrom, "check");
    assert.equal(pausedView.attempt, 0);
    const beforePausedTick = await snapshot(rid1);
    await tick();
    assertSnapshotEqual(beforePausedTick, await snapshot(rid1), "暂停中 tick");
    await expectProblem(
      dOps,
      resultBody(
        rid1,
        R1b,
        pausedView.version,
        1,
        "passed",
        R1.input.artifactId,
        R1.input.artifactVersion,
      ),
      409,
      "paused",
    );
    await expectProblem(
      dQa,
      confirmBody(rid1, R1b, pausedView.version),
      409,
      "paused",
    );
    await expectProblem(
      dDev,
      controlBody(rid1, R1b, pausedView.version, "pause"),
      409,
      "paused",
    );
    assertSnapshotEqual(beforePausedTick, await snapshot(rid1), "暂停中拒绝");
    const pausedLease = await leaseOf(rid1, bClaim.attemptId);
    assert.equal(pausedLease.state, "active");
    assert.equal(pausedLease.ended_at, null);
    assert.equal(
      pausedLease.stop_requested_at,
      null,
      "relay 不得写 stop_requested_at",
    );

    // 暂停期间设备按 T04 既有语义自行释放（stopped → 任务 blocked(stopped)）。
    const bTaskNow = await taskRow(rid1, bTaskId);
    const released = await rpc(dQa, {
      op: "task_release",
      roomId: rid1,
      agentsV2: true,
      collabV1: true,
      taskId: bTaskId,
      attemptId: bClaim.attemptId,
      requestId: nextId("rel"),
      expectedVersion: Number(bTaskNow.version),
      reason: "stopped",
    });
    assert.equal(released.code, "ok", JSON.stringify(released));
    assert.equal((await taskRow(rid1, bTaskId)).state, "blocked");
    await tick();
    const stillPaused = await getRelay(dDev, rid1, R1b);
    assert.equal(stillPaused.phase, "paused", "暂停中 tick 不推进阻塞");
    await expectProblem(
      dOps,
      controlBody(rid1, R1b, stillPaused.version, "resume"),
      403,
      "denied",
    );
    const resumedRes = await rpc(
      dDev,
      controlBody(rid1, R1b, stillPaused.version, "resume"),
    );
    assert.equal(resumedRes.code, "ok", JSON.stringify(resumedRes));
    assert.equal(resumedRes.relay.phase, "check");
    assert.equal(resumedRes.relay.pausedFrom, undefined);
    assert.equal(resumedRes.relay.attempt, 0);
    // 任务仍 blocked(stopped) → 阻塞为 environment_failed，不扣次数。
    await tick();
    const blockedB = await getRelay(dDev, rid1, R1b);
    assert.equal(blockedB.phase, "blocked");
    assert.equal(blockedB.blockReason, "environment_failed");
    assert.equal(blockedB.blockedFrom, "check");
    assert.equal(blockedB.attempt, 0);
    await expectProblem(
      dOps,
      resultBody(
        rid1,
        R1b,
        blockedB.version,
        1,
        "passed",
        R1.input.artifactId,
        R1.input.artifactVersion,
      ),
      409,
      "blocked_reason",
    );
    await expectProblem(
      dQa,
      confirmBody(rid1, R1b, blockedB.version),
      409,
      "blocked_reason",
    );
    // 显式恢复 T04 任务 → 下一次 tick 回到原阶段 check（同版，attempt 不变）。
    const bTaskBlocked = await taskRow(rid1, bTaskId);
    const bResumed = await taskAct(rid1, bTaskId, devH, {
      action: "resume",
      expectedVersion: Number(bTaskBlocked.version),
    });
    assert.equal(bResumed.task.state, "accepted");
    await tick();
    const backCheck = await getRelay(dDev, rid1, R1b);
    assert.equal(backCheck.phase, "check");
    assert.equal(backCheck.blockReason, undefined);
    assert.equal(backCheck.blockedFrom, undefined);
    assert.equal(backCheck.attempt, 0);
    assert.equal(backCheck.rounds.length, 1);
    assert.equal(backCheck.rounds[0].inputArtifactId, R1.input.artifactId);
    assert.equal(
      backCheck.rounds[0].inputArtifactVersion,
      R1.input.artifactVersion,
    );
    // stop：终态 stopped；在跑租约仍 active、ended_at 为空、不写 stop_requested_at。
    const bClaim2 = await claimRound(rid1, bTaskId, dQa);
    assert.equal(bClaim2.attemptNo, 2);
    await expectProblem(
      dOps,
      controlBody(rid1, R1b, backCheck.version, "stop"),
      403,
      "denied",
    );
    const stoppedRes = await rpc(
      dDev,
      controlBody(rid1, R1b, backCheck.version, "stop"),
    );
    assert.equal(stoppedRes.code, "ok");
    assert.equal(stoppedRes.relay.phase, "stopped");
    assert.equal(stoppedRes.relay.attempt, 0);
    assert.equal(stoppedRes.relay.summary.phase, "terminal");
    assert.equal(stoppedRes.relay.summary.terminalBasis, "failed");
    const beforeStopTick = await snapshot(rid1);
    await tick();
    assertSnapshotEqual(
      beforeStopTick,
      await snapshot(rid1),
      "stopped 后 tick",
    );
    const stopLease = await leaseOf(rid1, bClaim2.attemptId);
    assert.equal(stopLease.state, "active");
    assert.equal(stopLease.ended_at, null);
    assert.equal(stopLease.stop_requested_at, null);
    assert.equal((await taskRow(rid1, bTaskId)).state, "running");
    // 收尾：设备自行释放，避免遗留活跃租约干扰后续 tick。
    const bTaskFinal = await taskRow(rid1, bTaskId);
    await rpc(dQa, {
      op: "task_release",
      roomId: rid1,
      agentsV2: true,
      collabV1: true,
      taskId: bTaskId,
      attemptId: bClaim2.attemptId,
      requestId: nextId("rel"),
      expectedVersion: Number(bTaskFinal.version),
      reason: "stopped",
    });
    console.log("暂停/恢复/阻塞/停止（不虚报终止）通过");

    // ----- R1c：授权到期（scope.deadlineMs 最早者）由 relayTick 转 stopped -----
    const c = await propose(rid1, R1.src, R1.input, {
      scope: scopeFor(Date.now() + 60000),
      limit: 2,
    });
    const R1c = c.relayId as string;
    const cCheck = await consentAll(rid1, R1c);
    assert.equal(cCheck.phase, "check");
    const beforeExpiryTick = await snapshot(rid1);
    await tick();
    assertSnapshotEqual(beforeExpiryTick, await snapshot(rid1), "未到期 tick");
    const cExpired = await tick(Date.now() + 120000);
    assert(cExpired >= 1, "到期 tick 应处理 relay");
    const expiredView = await getRelay(dDev, rid1, R1c);
    assert.equal(expiredView.phase, "stopped");
    assert.equal(expiredView.summary.phase, "terminal");
    assert.equal(expiredView.summary.terminalBasis, "failed");
    assert.equal(expiredView.responsibleRole, "acceptor");
    assert.equal((await relayRow(rid1, R1c)).phase, "stopped");
    assert.equal((await roundRows(rid1, R1c)).length, 1, "到期不删任何行");
    const beforeExpiredSecond = await snapshot(rid1);
    await tick(Date.now() + 180000);
    assertSnapshotEqual(
      beforeExpiredSecond,
      await snapshot(rid1),
      "到期后 tick",
    );
    await expectProblem(
      dOps,
      resultBody(
        rid1,
        R1c,
        expiredView.version,
        1,
        "passed",
        R1.input.artifactId,
        R1.input.artifactVersion,
      ),
      409,
      "invalid_transition",
    );
    console.log("授权到期自动 stopped 通过");
  }

  const resultOk = async (
    d: Device,
    roomId: string,
    relayId: string,
    roundNo: number,
    outcome: string,
    artifactId: string,
    artifactVersion: number,
    over: Record<string, unknown> = {},
  ) => {
    const view = await getRelay(d, roomId, relayId);
    const res = await rpc(
      d,
      resultBody(
        roomId,
        relayId,
        view.version,
        roundNo,
        outcome,
        artifactId,
        artifactVersion,
        over,
      ),
    );
    assert.equal(res.code, "ok", JSON.stringify(res));
    assertViewKeys(res.relay, "result");
    return res.relay as any;
  };
  const submitReportFor = async (
    roomId: string,
    reportId: string,
    summary: any,
    sourceEventId: string,
    occurredAt: number,
  ) => {
    const payload = {
      reportId,
      sourceEventId,
      policyVersion: 1,
      phase: summary.phase,
      ...(summary.terminalBasis
        ? { terminalBasis: summary.terminalBasis }
        : {}),
      artifactVersion: 1,
      occurredAt,
      summary: summary.summary,
    };
    assert(reportSubmitPayload.safeParse(payload).success, "C02 载荷须合法");
    return txRun(async (tx) => {
      const reportRoom = await loadReportRoom(tx, tenant, roomId);
      assert(reportRoom, "报告房间不存在");
      return reportSubmitTx(
        tx,
        tenant,
        reportRoom!,
        { id: dDev.id, uid: "dev" },
        payload,
      );
    });
  };

  // ---------- G2. path.not_reproduced ----------
  {
    const R2 = await newRoom("relay-r2");
    const id2 = (await propose(R2.roomId, R2.src, R2.input)).relayId as string;
    const consented = await consentAll(R2.roomId, id2);
    assert.equal(consented.phase, "check");
    const task = consented.rounds[0].taskId as string;
    const c = await claimRound(R2.roomId, task, dQa);
    const s = await submitRound(R2.roomId, task, c, dQa);
    await approveTask(R2.roomId, task, s.artifactId, s.artifactVersion);
    const nr = await resultOk(
      dOps,
      R2.roomId,
      id2,
      1,
      "not_reproduced",
      s.artifactId,
      s.artifactVersion,
    );
    assert.equal(nr.phase, "not_reproduced");
    assert.equal(nr.attempt, 0, "未复现不计修复次数");
    assert.equal(nr.rounds.length, 1);
    assert.equal(nr.rounds[0].outcome, "not_reproduced");
    assert(nr.rounds[0].closedAtMs > 0);
    assert.equal(nr.responsibleRole, "acceptor");
    assert.equal(nr.responsibleUid, "ops");
    assert.equal(nr.summary.phase, "terminal");
    assert.equal(nr.summary.terminalBasis, "not_reproduced");
    assert.equal(nr.summary.summary.heading, "接力结论：未复现（修复 0 次）");
    // 不建任何修复任务：只有输入任务 + 首测任务。
    assert.equal((await snapshot(R2.roomId)).counts.room_task, 2);
    await tick();
    assert.equal((await snapshot(R2.roomId)).counts.room_task, 2);
    assert.equal((await snapshot(R2.roomId)).counts.room_relay_round, 1);
    console.log("path.not_reproduced 通过");
  }

  // ---------- G3. path.fix1_pass ----------
  {
    const R3 = await newRoom("relay-r3");
    const id3 = (await propose(R3.roomId, R3.src, R3.input)).relayId as string;
    const consented = await consentAll(R3.roomId, id3);
    const checkTaskId = consented.rounds[0].taskId as string;
    const c1 = await claimRound(R3.roomId, checkTaskId, dQa);
    const s1 = await submitRound(R3.roomId, checkTaskId, c1, dQa);
    await approveTask(
      R3.roomId,
      checkTaskId,
      s1.artifactId,
      s1.artifactVersion,
    );
    const defect = await resultOk(
      dOps,
      R3.roomId,
      id3,
      1,
      "defect_confirmed",
      s1.artifactId,
      s1.artifactVersion,
    );
    assert.equal(defect.phase, "fix");
    assert.equal(defect.attempt, 1);
    assert.equal(defect.rounds.length, 2);
    assert.equal(defect.rounds[1].kind, "fix");
    assert.equal(defect.rounds[1].attemptNo, 1);
    assert.equal(defect.rounds[1].deliveryState, "pending");
    assert.equal(defect.rounds[1].responsibleUid, "qa");
    const fixTaskId = defect.rounds[1].taskId as string;
    const fixTask = await taskRow(R3.roomId, fixTaskId);
    assert.equal(fixTask.title, "修订 第 1 轮");
    assert.equal(fixTask.state, "accepted");
    assert.equal(Number(fixTask.version), 2);
    assert.equal(fixTask.owner_uid, "qa");
    assert.equal(fixTask.reviewer_uid, "ops");
    assert.deepEqual(fixTask.depends_on, []);
    const c2 = await claimRound(R3.roomId, fixTaskId, dQa);
    const s2 = await submitRound(R3.roomId, fixTaskId, c2, dQa, {
      ref: "虚构交付说明：修订后的交付",
    });
    await approveTask(R3.roomId, fixTaskId, s2.artifactId, s2.artifactVersion);
    await tick();
    const retestView = await getRelay(dDev, R3.roomId, id3);
    assert.equal(retestView.phase, "retest");
    assert.equal(retestView.attempt, 1);
    assert.equal(retestView.rounds.length, 3);
    const delFix = retestView.rounds[1];
    assert.equal(delFix.deliveryState, "delivered");
    assert.equal(delFix.deliveredArtifactId, s2.artifactId);
    assert.equal(delFix.deliveredArtifactVersion, s2.artifactVersion);
    assert(delFix.deliveredAtMs > 0);
    assert(String(delFix.verificationBasis).includes("task:" + fixTaskId));
    const retestRound = retestView.rounds[2];
    assert.equal(retestRound.kind, "retest");
    assert.equal(retestRound.attemptNo, 1);
    assert.equal(retestRound.inputArtifactId, s2.artifactId);
    assert.equal(retestRound.inputArtifactVersion, s2.artifactVersion);
    assert.equal(retestRound.deliveryState, "pending");
    const retestTaskId = retestRound.taskId as string;
    const retestTask = await taskRow(R3.roomId, retestTaskId);
    assert.equal(retestTask.title, "复核 第 1 轮");
    assert.equal(retestTask.state, "accepted");
    assert.equal(retestTask.owner_uid, "qa");
    assert.equal(retestTask.reviewer_uid, "ops");
    assert.deepEqual(retestTask.depends_on, [fixTaskId]);
    const deps = await sql(
      "SELECT artifact_id::text AS artifact_id,artifact_version,state FROM room_task_dependency WHERE tenant=$1 AND room=$2 AND task=$3",
      tenant,
      R3.roomId,
      retestTaskId,
    );
    assert.equal(deps.length, 1);
    assert.equal(deps[0].artifact_id, s2.artifactId);
    assert.equal(Number(deps[0].artifact_version), s2.artifactVersion);
    // 重复 tick 幂等：不再建第二个复核任务。
    const afterRetest = await snapshot(R3.roomId);
    await tick();
    await tick();
    assertSnapshotEqual(
      afterRetest,
      await snapshot(R3.roomId),
      "复核轮后重复 tick",
    );
    // 同版复测：claim 返回的 inputs 固定修订成果的准确 artifactId。
    const c3 = await claimRound(R3.roomId, retestTaskId, dQa);
    assert.deepEqual(c3.inputs, [s2.artifactId]);
    const s3 = await submitRound(R3.roomId, retestTaskId, c3, dQa);
    await approveTask(
      R3.roomId,
      retestTaskId,
      s3.artifactId,
      s3.artifactVersion,
    );
    // 回归（复审 MAJOR-1）：复核任务批准后先 tick 再 task_relay_result，不得把
    // 复核任务自身的新成果误当作输入版本比较；须保持 retest、该轮 delivered、
    // relay.version 不因误阻塞增加。
    const beforeRetestTick = await getRelay(dDev, R3.roomId, id3);
    assert.equal(beforeRetestTick.phase, "retest");
    assert.equal(beforeRetestTick.rounds.length, 3);
    await tick();
    const afterRetestTick = await getRelay(dDev, R3.roomId, id3);
    assert.equal(
      afterRetestTick.phase,
      "retest",
      "复核批准后 tick 不得误判 version_mismatch",
    );
    assert.equal(afterRetestTick.blockReason ?? null, null);
    assert.equal(afterRetestTick.blockedFrom ?? null, null);
    assert.equal(
      afterRetestTick.version,
      beforeRetestTick.version,
      "relay.version 不因误阻塞增加",
    );
    assert.equal(afterRetestTick.attempt, 1);
    assert.equal(
      afterRetestTick.rounds[2].deliveryState,
      "delivered",
      "复核轮交付状态须为 delivered",
    );
    assert.equal(afterRetestTick.rounds[2].deliveredArtifactId, s3.artifactId);
    assert.equal(
      afterRetestTick.rounds[2].deliveredArtifactVersion,
      s3.artifactVersion,
    );
    const passed3 = await resultOk(
      dOps,
      R3.roomId,
      id3,
      3,
      "passed",
      s3.artifactId,
      s3.artifactVersion,
    );
    assert.equal(passed3.phase, "passed");
    assert.equal(passed3.attempt, 1);
    assert.equal(passed3.rounds.length, 3);
    assert.equal(passed3.rounds[2].outcome, "passed");
    assert.equal(passed3.rounds[2].responsibleUid, "qa");
    assert.equal(passed3.rounds[2].deliveryState, "delivered");
    assert.equal(passed3.summary.phase, "terminal");
    assert.equal(passed3.summary.terminalBasis, "result");
    assert.equal(
      passed3.summary.summary.heading,
      "接力结果：已通过（修复 1 次）",
    );
    assert.equal((await snapshot(R3.roomId)).counts.room_task, 4);
    console.log("path.fix1_pass（同版复核、重复 tick 幂等）通过");
  }

  // ---------- G4. path.fix2_pass（两次修复通过；并发 tick 只建一个复核任务） ----------
  {
    const R4 = await newRoom("relay-r4");
    const id4 = (await propose(R4.roomId, R4.src, R4.input)).relayId as string;
    const consented = await consentAll(R4.roomId, id4);
    const checkTaskId = consented.rounds[0].taskId as string;
    const c1 = await claimRound(R4.roomId, checkTaskId, dQa);
    const s1 = await submitRound(R4.roomId, checkTaskId, c1, dQa);
    await approveTask(
      R4.roomId,
      checkTaskId,
      s1.artifactId,
      s1.artifactVersion,
    );
    const defect = await resultOk(
      dOps,
      R4.roomId,
      id4,
      1,
      "defect_confirmed",
      s1.artifactId,
      s1.artifactVersion,
    );
    const fix1TaskId = defect.rounds[1].taskId as string;
    const c2 = await claimRound(R4.roomId, fix1TaskId, dQa);
    const s2 = await submitRound(R4.roomId, fix1TaskId, c2, dQa, {
      ref: "虚构交付说明：第 1 轮修订交付",
    });
    await approveTask(R4.roomId, fix1TaskId, s2.artifactId, s2.artifactVersion);
    // 同一事件两事务并发：房间锁 + 事件键保证只建一个复核任务。
    await Promise.all([tick(), tick()]);
    const afterConcurrent = await getRelay(dDev, R4.roomId, id4);
    assert.equal(afterConcurrent.phase, "retest");
    assert.equal(afterConcurrent.rounds.length, 3);
    assert.equal((await snapshot(R4.roomId)).counts.room_task, 4);
    const retest1TaskId = afterConcurrent.rounds[2].taskId as string;
    const c3 = await claimRound(R4.roomId, retest1TaskId, dQa);
    assert.deepEqual(c3.inputs, [s2.artifactId]);
    const s3 = await submitRound(R4.roomId, retest1TaskId, c3, dQa);
    await approveTask(
      R4.roomId,
      retest1TaskId,
      s3.artifactId,
      s3.artifactVersion,
    );
    const failed = await resultOk(
      dOps,
      R4.roomId,
      id4,
      3,
      "failed",
      s3.artifactId,
      s3.artifactVersion,
    );
    assert.equal(failed.phase, "fix");
    assert.equal(failed.attempt, 2);
    assert.equal(failed.rounds.length, 4);
    assert.equal(failed.rounds[3].kind, "fix");
    assert.equal(failed.rounds[3].attemptNo, 2);
    const fix2TaskId = failed.rounds[3].taskId as string;
    assert.equal((await taskRow(R4.roomId, fix2TaskId)).title, "修订 第 2 轮");
    const c4 = await claimRound(R4.roomId, fix2TaskId, dQa);
    const s4 = await submitRound(R4.roomId, fix2TaskId, c4, dQa, {
      ref: "虚构交付说明：第 2 轮修订交付",
    });
    await approveTask(R4.roomId, fix2TaskId, s4.artifactId, s4.artifactVersion);
    await tick();
    const retest2View = await getRelay(dDev, R4.roomId, id4);
    assert.equal(retest2View.phase, "retest");
    assert.equal(retest2View.attempt, 2);
    assert.equal(retest2View.rounds.length, 5);
    assert.equal(retest2View.rounds[4].kind, "retest");
    assert.equal(retest2View.rounds[4].attemptNo, 2);
    assert.equal(retest2View.rounds[4].inputArtifactId, s4.artifactId);
    assert.equal(
      retest2View.rounds[4].inputArtifactVersion,
      s4.artifactVersion,
    );
    const retest2TaskId = retest2View.rounds[4].taskId as string;
    assert.deepEqual((await taskRow(R4.roomId, retest2TaskId)).depends_on, [
      fix2TaskId,
    ]);
    const c5 = await claimRound(R4.roomId, retest2TaskId, dQa);
    assert.deepEqual(c5.inputs, [s4.artifactId]);
    const s5 = await submitRound(R4.roomId, retest2TaskId, c5, dQa);
    await approveTask(
      R4.roomId,
      retest2TaskId,
      s5.artifactId,
      s5.artifactVersion,
    );
    const passed4 = await resultOk(
      dOps,
      R4.roomId,
      id4,
      5,
      "passed",
      s5.artifactId,
      s5.artifactVersion,
    );
    assert.equal(passed4.phase, "passed");
    assert.equal(passed4.attempt, 2);
    assert.equal(passed4.rounds.length, 5);
    assert.equal(
      passed4.summary.summary.heading,
      "接力结果：已通过（修复 2 次）",
    );
    assert(passed4.attempt <= RELAY_MAX_LIMIT);
    assert.equal((await snapshot(R4.roomId)).counts.room_task, 6);
    console.log("path.fix2_pass（并发 tick 幂等、两次修复）通过");
  }

  // ---------- G5. path.limit_failed（第二次失败停止指向发起人；第三次修复须新 relay） ----------
  {
    const R5 = await newRoom("relay-r5");
    const id5 = (await propose(R5.roomId, R5.src, R5.input, { limit: 2 }))
      .relayId as string;
    const consented = await consentAll(R5.roomId, id5);
    const checkTaskId = consented.rounds[0].taskId as string;
    const c1 = await claimRound(R5.roomId, checkTaskId, dQa);
    const s1 = await submitRound(R5.roomId, checkTaskId, c1, dQa);
    await approveTask(
      R5.roomId,
      checkTaskId,
      s1.artifactId,
      s1.artifactVersion,
    );
    const d1 = await resultOk(
      dOps,
      R5.roomId,
      id5,
      1,
      "defect_confirmed",
      s1.artifactId,
      s1.artifactVersion,
    );
    const fix1 = d1.rounds[1].taskId as string;
    const c2 = await claimRound(R5.roomId, fix1, dQa);
    const s2 = await submitRound(R5.roomId, fix1, c2, dQa);
    await approveTask(R5.roomId, fix1, s2.artifactId, s2.artifactVersion);
    await tick();
    const r1 = await getRelay(dDev, R5.roomId, id5);
    const retest1 = r1.rounds[2].taskId as string;
    const c3 = await claimRound(R5.roomId, retest1, dQa);
    const s3 = await submitRound(R5.roomId, retest1, c3, dQa);
    await approveTask(R5.roomId, retest1, s3.artifactId, s3.artifactVersion);
    const f1 = await resultOk(
      dOps,
      R5.roomId,
      id5,
      3,
      "failed",
      s3.artifactId,
      s3.artifactVersion,
    );
    assert.equal(f1.phase, "fix");
    assert.equal(f1.attempt, 2);
    const fix2 = f1.rounds[3].taskId as string;
    const c4 = await claimRound(R5.roomId, fix2, dQa);
    const s4 = await submitRound(R5.roomId, fix2, c4, dQa);
    await approveTask(R5.roomId, fix2, s4.artifactId, s4.artifactVersion);
    await tick();
    const r2 = await getRelay(dDev, R5.roomId, id5);
    assert.equal(r2.rounds.length, 5);
    const retest2 = r2.rounds[4].taskId as string;
    const c5 = await claimRound(R5.roomId, retest2, dQa);
    const s5 = await submitRound(R5.roomId, retest2, c5, dQa);
    await approveTask(R5.roomId, retest2, s5.artifactId, s5.artifactVersion);
    const limited = await resultOk(
      dOps,
      R5.roomId,
      id5,
      5,
      "failed",
      s5.artifactId,
      s5.artifactVersion,
    );
    assert.equal(limited.phase, "limit_reached");
    assert.equal(limited.attempt, 2);
    assert.equal(limited.rounds.length, 5);
    assert.equal(limited.blockReason, undefined);
    assert.equal(limited.responsibleRole, "proposer");
    assert.equal(limited.responsibleUid, "dev");
    assert.equal(limited.summary.phase, "terminal");
    assert.equal(limited.summary.terminalBasis, "failed");
    assert.equal(
      limited.summary.summary.heading,
      "接力结论：已达修复上限（2/2 次）",
    );
    assert(
      limited.summary.summary.bullets.some((line: string) =>
        line.includes("需发起人决定是否重新确认新任务"),
      ),
    );
    const limitSnapshot = await snapshot(R5.roomId);
    assert.equal(
      limitSnapshot.counts.room_relay_round,
      5,
      "不得建第 3 个修复轮",
    );
    assert.equal(
      limitSnapshot.counts.room_task,
      6,
      "输入 + 首测 + 两轮修订 + 两轮复核",
    );
    // 上限后：任何继续请求都返回 limit_reached，零新任务。
    await tick();
    assertSnapshotEqual(
      limitSnapshot,
      await snapshot(R5.roomId),
      "上限后 tick",
    );
    await expectProblem(
      dOps,
      resultBody(
        R5.roomId,
        id5,
        limited.version,
        5,
        "passed",
        s5.artifactId,
        s5.artifactVersion,
      ),
      409,
      "limit_reached",
    );
    await expectProblem(
      dOps,
      confirmBody(R5.roomId, id5, limited.version),
      409,
      "limit_reached",
    );
    await expectProblem(
      dDev,
      controlBody(R5.roomId, id5, limited.version, "resume"),
      409,
      "limit_reached",
    );
    await expectProblem(
      dDev,
      controlBody(R5.roomId, id5, limited.version, "stop"),
      409,
      "limit_reached",
    );
    assertSnapshotEqual(limitSnapshot, await snapshot(R5.roomId), "上限后拒绝");
    // C02：failed 终态与 passed 终态同一 schema、同一提交路径，只差 terminalBasis。
    const failedReportId = (
      await one(
        "INSERT INTO room_report(tenant,room,topic_id,owner_uid,audience,mode,trigger,consent,expires) VALUES($1,$2,$3,'dev','group','live','on_result',true,now()+interval '5 hours') RETURNING id::text AS id",
        tenant,
        R5.roomId,
        R5.src.topicId,
      )
    ).id as string;
    const failedSubmit = await submitReportFor(
      R5.roomId,
      failedReportId,
      limited.summary,
      "relay-failed-1",
      Date.now(),
    );
    assert.equal(failedSubmit.code, "ok", JSON.stringify(failedSubmit));
    const failedOutbox = await sql(
      "SELECT kind,phase,terminal_basis,state,audience,text,summary FROM room_report_outbox WHERE tenant=$1 AND report=$2 ORDER BY created_at,id",
      tenant,
      failedReportId,
    );
    assert.equal(failedOutbox.length, 1);
    assert.equal(failedOutbox[0].kind, "terminal");
    assert.equal(failedOutbox[0].phase, "terminal");
    assert.equal(failedOutbox[0].terminal_basis, "failed");
    assert.equal(failedOutbox[0].state, "pending");
    assert.equal(failedOutbox[0].audience, "group");
    assert(String(failedOutbox[0].text).includes("【失败】"));
    assert(
      String(failedOutbox[0].text).includes("接力结论：已达修复上限（2/2 次）"),
    );
    assert(String(failedOutbox[0].text).includes("阶段：已达上限"));
    assert.equal(
      reportSubmitPayload.safeParse({
        reportId: failedReportId,
        sourceEventId: "relay-failed-nobasis",
        policyVersion: 1,
        phase: "terminal",
        artifactVersion: 1,
        occurredAt: Date.now(),
        summary: limited.summary.summary,
      }).success,
      false,
      "终态缺少 terminalBasis 必须被拒",
    );
    // 第三次修复只能是重新确认的新 relay（新 relayId）；旧 relay 保持终态只读。
    const renewed = await propose(R5.roomId, R5.src, R5.input, { limit: 2 });
    const newId = renewed.relayId as string;
    assert.notEqual(newId, id5);
    const renewedCheck = await consentAll(R5.roomId, newId);
    assert.equal(renewedCheck.phase, "check");
    assert.equal(
      (await snapshot(R5.roomId)).counts.room_task,
      limitSnapshot.counts.room_task + 1,
    );
    const oldAgain = await getRelay(dDev, R5.roomId, id5);
    assert.equal(oldAgain.phase, "limit_reached");
    assert.equal(oldAgain.version, limited.version, "旧 relay 不可复活");
    await expectProblem(
      dOps,
      resultBody(
        R5.roomId,
        id5,
        limited.version,
        5,
        "passed",
        s5.artifactId,
        s5.artifactVersion,
      ),
      409,
      "limit_reached",
    );
    // 新 relay 验证后可自行停止，保持房间终态。
    const stopNew = await rpc(
      dDev,
      controlBody(R5.roomId, newId, renewedCheck.version, "stop"),
    );
    assert.equal(stopNew.code, "ok");
    assert.equal(stopNew.relay.phase, "stopped");
    console.log(
      "path.limit_failed（上限 2 次、第三次须新 relay、C02 failed）通过",
    );
  }

  // ---------- G6. path.wrong_version（错误版本只阻塞不扣次数；同版复测） ----------
  {
    const R6 = await newRoom("relay-r6");
    const id6 = (await propose(R6.roomId, R6.src, R6.input)).relayId as string;
    const consented = await consentAll(R6.roomId, id6);
    const checkTaskId = consented.rounds[0].taskId as string;
    const c1 = await claimRound(R6.roomId, checkTaskId, dQa);
    const s1 = await submitRound(R6.roomId, checkTaskId, c1, dQa);
    // 未验收：一律 acceptance_pending，不消耗事件。
    const beforeApprove = await getRelay(dDev, R6.roomId, id6);
    await expectProblem(
      dOps,
      resultBody(
        R6.roomId,
        id6,
        beforeApprove.version,
        1,
        "passed",
        s1.artifactId,
        s1.artifactVersion,
      ),
      409,
      "acceptance_pending",
    );
    await expectProblem(
      dOps,
      resultBody(
        R6.roomId,
        id6,
        beforeApprove.version,
        1,
        "defect_confirmed",
        s1.artifactId,
        s1.artifactVersion,
      ),
      409,
      "acceptance_pending",
    );
    assert.equal(
      (
        await one(
          "SELECT count(*)::int AS c FROM room_relay_event WHERE tenant=$1 AND room=$2",
          tenant,
          R6.roomId,
        )
      ).c,
      0,
    );
    await approveTask(
      R6.roomId,
      checkTaskId,
      s1.artifactId,
      s1.artifactVersion,
    );
    const approvedView = await getRelay(dDev, R6.roomId, id6);
    const beforeWrong = await snapshot(R6.roomId);
    await expectProblem(
      dOps,
      resultBody(
        R6.roomId,
        id6,
        approvedView.version,
        1,
        "passed",
        s1.artifactId,
        s1.artifactVersion + 1,
      ),
      409,
      "version_mismatch",
    );
    await expectProblem(
      dOps,
      resultBody(
        R6.roomId,
        id6,
        approvedView.version,
        1,
        "passed",
        randomUUID(),
        s1.artifactVersion,
      ),
      409,
      "version_mismatch",
    );
    await expectProblem(
      dOps,
      resultBody(
        R6.roomId,
        id6,
        approvedView.version,
        2,
        "passed",
        s1.artifactId,
        s1.artifactVersion,
      ),
      409,
      "invalid_transition",
    );
    await expectProblem(
      dOps,
      resultBody(
        R6.roomId,
        id6,
        approvedView.version,
        1,
        "failed",
        s1.artifactId,
        s1.artifactVersion,
      ),
      400,
      "invalid",
    );
    assertSnapshotEqual(
      beforeWrong,
      await snapshot(R6.roomId),
      "错误版本/结论拒绝",
    );
    const defect = await resultOk(
      dOps,
      R6.roomId,
      id6,
      1,
      "defect_confirmed",
      s1.artifactId,
      s1.artifactVersion,
    );
    const fixTaskId = defect.rounds[1].taskId as string;
    const c2 = await claimRound(R6.roomId, fixTaskId, dQa);
    const s2 = await submitRound(R6.roomId, fixTaskId, c2, dQa, {
      ref: "虚构交付说明：第 1 版修订交付",
    });
    await approveTask(R6.roomId, fixTaskId, s2.artifactId, s2.artifactVersion);
    await tick();
    const retestView = await getRelay(dDev, R6.roomId, id6);
    assert.equal(retestView.phase, "retest");
    assert.equal(retestView.rounds.length, 3);
    const retestTaskId = retestView.rounds[2].taskId as string;
    assert.equal(retestView.rounds[2].inputArtifactId, s2.artifactId);
    assert.equal(retestView.rounds[2].inputArtifactVersion, 1);
    // 修订方 revise 出新版本：T03 自动阻塞下游复核任务 → relay 读作 version_mismatch。
    const fixNow = await taskRow(R6.roomId, fixTaskId);
    const revised = await taskAct(R6.roomId, fixTaskId, devH, {
      action: "revise",
      expectedVersion: Number(fixNow.version),
    });
    assert.equal(revised.task.state, "accepted");
    // revise 本身不阻塞下游；上游重新交付并验收出第 2 版成果时，T03 以新成果
    // 替换上游已批准成果，自动阻塞下游复核任务（artifact_changed）。
    const c2b = await claimRound(R6.roomId, fixTaskId, dQa);
    assert.equal(c2b.attemptNo, 2);
    const s2b = await submitRound(R6.roomId, fixTaskId, c2b, dQa, {
      ref: "虚构交付说明：第 2 版修订交付",
    });
    assert.notEqual(s2b.artifactId, s2.artifactId);
    assert.equal(s2b.artifactVersion, 2);
    await approveTask(
      R6.roomId,
      fixTaskId,
      s2b.artifactId,
      s2b.artifactVersion,
    );
    const retestBlocked = await taskRow(R6.roomId, retestTaskId);
    assert.equal(
      retestBlocked.state,
      "blocked",
      "上游第 2 版成果须阻塞下游复核任务",
    );
    await tick();
    const blockedView = await getRelay(dDev, R6.roomId, id6);
    assert.equal(blockedView.phase, "blocked");
    assert.equal(blockedView.blockReason, "version_mismatch");
    assert.equal(blockedView.blockedFrom, "retest");
    assert.equal(blockedView.attempt, 1, "版本不符不扣修复次数");
    assert.equal(blockedView.rounds.length, 3);
    assert.equal(blockedView.rounds[2].deliveryState, "version_mismatch");
    await expectProblem(
      dOps,
      resultBody(
        R6.roomId,
        id6,
        blockedView.version,
        3,
        "passed",
        s2.artifactId,
        1,
      ),
      409,
      "blocked_reason",
    );
    await expectProblem(
      dQa,
      confirmBody(R6.roomId, id6, blockedView.version),
      409,
      "blocked_reason",
    );
    // 下游显式重确认到第 2 版，但 relay 本轮固定的是第 1 版。
    const retestBlockedNow = await taskRow(R6.roomId, retestTaskId);
    const resumedRetest = await taskAct(R6.roomId, retestTaskId, devH, {
      action: "resume",
      expectedVersion: Number(retestBlockedNow.version),
      dependencies: [{ taskId: fixTaskId, artifactVersion: 2 }],
    });
    assert.equal(resumedRetest.task.state, "accepted");
    // 第一次 tick 解除阻塞回到 retest；第二次 tick 发现固定版本不一致再次阻塞。
    await tick();
    const unblocked = await getRelay(dDev, R6.roomId, id6);
    assert.equal(unblocked.phase, "retest");
    await tick();
    const reprotected = await getRelay(dDev, R6.roomId, id6);
    assert.equal(reprotected.phase, "blocked");
    assert.equal(reprotected.blockReason, "version_mismatch");
    assert.equal(reprotected.blockedFrom, "retest");
    assert.equal(reprotected.attempt, 1, "仍不扣修复次数");
    assert.equal(reprotected.rounds.length, 3, "不得因此新建轮次");
    assert.equal(reprotected.rounds[2].inputArtifactVersion, 1);
    // 停止（阻塞态可由发起人停止）→ stopped 终态，attempt 保持 1。
    const stopped = await rpc(
      dDev,
      controlBody(R6.roomId, id6, reprotected.version, "stop"),
    );
    assert.equal(stopped.code, "ok");
    assert.equal(stopped.relay.phase, "stopped");
    assert.equal(stopped.relay.attempt, 1);
    const beforeStopTick = await snapshot(R6.roomId);
    await tick();
    assertSnapshotEqual(
      beforeStopTick,
      await snapshot(R6.roomId),
      "stopped 后 tick",
    );
    console.log("path.wrong_version（阻塞不扣次、固定版本不被绕过）通过");
  }

  // ---------- G7. 四类阻塞之 environment_failed / disconnected / unauthorized ----------
  {
    // R7a：设备释放 stopped → 环境失败阻塞；恢复后回到原阶段并最终首次通过。
    const R7a = await newRoom("relay-r7a");
    const id7a = (await propose(R7a.roomId, R7a.src, R7a.input))
      .relayId as string;
    const consented = await consentAll(R7a.roomId, id7a);
    const taskA = consented.rounds[0].taskId as string;
    const cA = await claimRound(R7a.roomId, taskA, dQa);
    const relA = await rpc(dQa, {
      op: "task_release",
      roomId: R7a.roomId,
      agentsV2: true,
      collabV1: true,
      taskId: taskA,
      attemptId: cA.attemptId,
      requestId: nextId("rel"),
      expectedVersion: cA.task.version,
      reason: "stopped",
    });
    assert.equal(relA.code, "ok", JSON.stringify(relA));
    assert.equal((await taskRow(R7a.roomId, taskA)).state, "blocked");
    await tick();
    const envBlocked = await getRelay(dDev, R7a.roomId, id7a);
    assert.equal(envBlocked.phase, "blocked");
    assert.equal(envBlocked.blockReason, "environment_failed");
    assert.equal(envBlocked.blockedFrom, "check");
    assert.equal(envBlocked.attempt, 0, "环境失败不扣修复次数");
    assert.equal(envBlocked.rounds[0].deliveryState, "pending");
    const leaseA = await leaseOf(R7a.roomId, cA.attemptId);
    assert.equal(leaseA.state, "stopped");
    assert.notEqual(leaseA.ended_at, null);
    await expectProblem(
      dOps,
      resultBody(
        R7a.roomId,
        id7a,
        envBlocked.version,
        1,
        "passed",
        R7a.input.artifactId,
        R7a.input.artifactVersion,
      ),
      409,
      "blocked_reason",
    );
    await expectProblem(
      dQa,
      confirmBody(R7a.roomId, id7a, envBlocked.version),
      409,
      "blocked_reason",
    );
    const taskABlocked = await taskRow(R7a.roomId, taskA);
    const resumedA = await taskAct(R7a.roomId, taskA, devH, {
      action: "resume",
      expectedVersion: Number(taskABlocked.version),
    });
    assert.equal(resumedA.task.state, "accepted");
    await tick();
    const backA = await getRelay(dDev, R7a.roomId, id7a);
    assert.equal(backA.phase, "check");
    assert.equal(backA.blockReason, undefined);
    assert.equal(backA.blockedFrom, undefined);
    assert.equal(backA.attempt, 0);
    assert.equal(backA.rounds.length, 1);
    const cA2 = await claimRound(R7a.roomId, taskA, dQa);
    assert.equal(cA2.attemptNo, 2);
    const sA2 = await submitRound(R7a.roomId, taskA, cA2, dQa);
    await approveTask(R7a.roomId, taskA, sA2.artifactId, sA2.artifactVersion);
    const passedA = await resultOk(
      dOps,
      R7a.roomId,
      id7a,
      1,
      "passed",
      sA2.artifactId,
      sA2.artifactVersion,
    );
    assert.equal(passedA.phase, "passed");
    assert.equal(passedA.attempt, 0, "阻塞与恢复不扣修复次数");
    assert.equal(passedA.rounds.length, 1);
    console.log("阻塞 environment_failed（不扣次数、恢复回原阶段）通过");

    // R7b：租约过期 → 失联阻塞；人工恢复后回原阶段。
    const R7b = await newRoom("relay-r7b");
    const id7b = (await propose(R7b.roomId, R7b.src, R7b.input))
      .relayId as string;
    const consentedB = await consentAll(R7b.roomId, id7b);
    const taskB = consentedB.rounds[0].taskId as string;
    const cB = await claimRound(R7b.roomId, taskB, dQa);
    assert.equal(cB.attemptNo, 1);
    const later = Date.now() + 130000;
    await txRun((tx) => sweepDispatchTx(tx, tenant, R7b.roomId, later));
    const taskBExpired = await taskRow(R7b.roomId, taskB);
    assert.equal(taskBExpired.state, "blocked");
    await tick();
    const discBlocked = await getRelay(dDev, R7b.roomId, id7b);
    assert.equal(discBlocked.phase, "blocked");
    assert.equal(discBlocked.blockReason, "disconnected");
    assert.equal(discBlocked.blockedFrom, "check");
    assert.equal(discBlocked.attempt, 0);
    const resumedB = await taskAct(R7b.roomId, taskB, devH, {
      action: "resume",
      expectedVersion: Number(taskBExpired.version),
    });
    assert.equal(resumedB.task.state, "accepted");
    await tick();
    const backB = await getRelay(dDev, R7b.roomId, id7b);
    assert.equal(backB.phase, "check");
    assert.equal(backB.attempt, 0);
    assert.equal(backB.rounds.length, 1);
    const stopB = await rpc(
      dDev,
      controlBody(R7b.roomId, id7b, backB.version, "stop"),
    );
    assert.equal(stopB.code, "ok");
    assert.equal(stopB.relay.phase, "stopped");
    console.log("阻塞 disconnected（租约过期不扣次数、恢复回原阶段）通过");

    // R7c：成员撤销 → 无授权阻塞。
    const R7c = await newRoom("relay-r7c");
    const id7c = (await propose(R7c.roomId, R7c.src, R7c.input))
      .relayId as string;
    const consentedC = await consentAll(R7c.roomId, id7c);
    const taskC = consentedC.rounds[0].taskId as string;
    await claimRound(R7c.roomId, taskC, dQa);
    await manage(R7c.roomId, { action: "remove", uid: "qa" }, devH);
    await txRun((tx) => sweepRevoked(tx, tenant, R7c.roomId));
    const taskCBlocked = await taskRow(R7c.roomId, taskC);
    assert.equal(taskCBlocked.state, "blocked");
    await tick();
    const unauthBlocked = await getRelay(dDev, R7c.roomId, id7c);
    assert.equal(unauthBlocked.phase, "blocked");
    assert.equal(unauthBlocked.blockReason, "unauthorized");
    assert.equal(unauthBlocked.blockedFrom, "check");
    assert.equal(unauthBlocked.attempt, 0);
    assert.equal((await snapshot(R7c.roomId)).counts.room_relay_round, 1);
    await expectProblem(
      dOps,
      resultBody(
        R7c.roomId,
        id7c,
        unauthBlocked.version,
        1,
        "passed",
        R7c.input.artifactId,
        R7c.input.artifactVersion,
      ),
      409,
      "blocked_reason",
    );
    const stopC = await rpc(
      dDev,
      controlBody(R7c.roomId, id7c, unauthBlocked.version, "stop"),
    );
    assert.equal(stopC.code, "ok");
    assert.equal(stopC.relay.phase, "stopped");
    console.log("阻塞 unauthorized（成员撤销不扣次数）通过");
  }

  // ---------- G8. 删除房间级联清理 relay 五表 ----------
  {
    await sql("DELETE FROM room WHERE tenant=$1 AND id=$2", tenant, rid1);
    for (const table of [
      "room_relay",
      "room_relay_party",
      "room_relay_round",
      "room_relay_event",
      "room_relay_request",
    ])
      assert.equal(
        (
          await one(
            `SELECT count(*)::int AS c FROM ${table} WHERE tenant=$1 AND room=$2`,
            tenant,
            rid1,
          )
        ).c,
        0,
        "删除房间须级联清理 " + table,
      );
    console.log("级联删除通过");
  }

  // 收尾：没有 fetch 外呼；文档一致性。
  assert.equal(fetchCalls, 0, "全流程不得调用 fetch（含飞书/模型）");
  const doc = readFileSync(
    new URL("../docs/room-relay.md", import.meta.url),
    "utf8",
  );
  for (const token of [
    ...relayPhases,
    ...relayBlockReasons,
    ...relayRoundKinds,
    ...relayRoundOutcomes,
    ...relayDeliveryStates,
    ...relayPartyRoles,
    ...relayEvents,
    "task_relay_propose",
    "task_relay_confirm",
    "task_relay_result",
    "task_relay_control",
    "task_relay_get",
    "room_relay",
    "room_relay_party",
    "room_relay_round",
    "room_relay_event",
    "room_relay_request",
    "migrations/room_relay.sql",
    "packages/domain/room-relay.ts",
    "packages/db/room-relay.ts",
    "apps/worker/room-tasks.ts",
    "apps/server/room-rpc.ts",
    "tests/room-relay.ts",
    "tests/fixtures/room-relay.json",
    "relayEnabled",
    "relayTick",
    "sweepRelayTx",
    "relayAdvance",
    "scopeWidens",
    "relaySummary",
    "room_report_submit",
    "WB_ROOM_ENABLED",
    "WB_ROOM_COLLAB_V1",
    "WB_ROOM_AGENTS_V2",
    "node node_modules/tsx/dist/cli.mjs tests/room-relay.ts",
    "`ok` / `replayed`",
  ])
    assert(doc.includes(token), "docs/room-relay.md 缺少登记 " + token);
  assert(
    /\|\s*`ok`\s*\/\s*`replayed`\s*\|\s*200\s*\|/.test(doc),
    "docs/room-relay.md 缺少 ok/replayed -> 200 状态行",
  );
  for (const code of [
    "conflict",
    "stale_revision",
    "denied",
    "not_found",
    "invalid_transition",
    "confirm_required",
    "reconfirm_required",
    "acceptance_pending",
    "version_mismatch",
    "blocked_reason",
    "paused",
    "limit_reached",
    "expired",
    "closed",
  ])
    assert(doc.includes(code), "文档缺少结果码 " + code);
  console.log("fetch 零调用与文档一致性通过");

  await app.close();
  app = undefined;
  console.log("room-relay OK");
} finally {
  globalThis.fetch = realFetch;
  if (app) await app.close().catch(() => {});
  await db.close().catch(() => {});
  pg.stop();
}
