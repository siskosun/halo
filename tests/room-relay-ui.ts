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
import { relayTick } from "../apps/worker/room-tasks.ts";
import {
  RELAY_DEFAULT_LIMIT,
  RELAY_MAX_LIMIT,
  RELAY_MIN_LIMIT,
  relayDeliveryStates,
  relayPartyRoles,
  relayPhases,
  relayRoundKinds,
  relayRoundOutcomes,
  relaySamples,
  relayWebAction,
  relayWebPropose,
  type RelayRound,
  type RelayView,
} from "../packages/domain/room-relay.ts";
import { parseRelayInstruction } from "../packages/domain/room-intent.ts";
import {
  lastRetestOf,
  relayActionLabels,
  relayActionNotices,
  relayActionsFor,
  relayAttemptGroups,
  relayAwaiting,
  relayDeliveryLabels,
  relayDraftDefaults,
  relayDraftPayload,
  relayLimitText,
  relayOutcomeLabels,
  relayStatusBuckets,
  relayStatusOf,
  relayUiText,
  type RelayDraftForm,
  type RelayInputOption,
  type WebRelayView,
} from "../apps/web/RoomRelayPanel.tsx";

// D03 (#164) 网页接力面板：从原话题发起接力，同一页看授权、每轮证据和失败去向。
// A 离线纯函数：自然语言多 Agent 分工、状态呈现分桶、操作矩阵、两轮依据分组、
//   最后复测版本默认值、草稿载荷（严格过 relayWebPropose 正反校验）、文案负控；
// B 隔离 PostgreSQL + 真实 Fastify 服务端：开关默认关闭与只读证据保留、权限/
//   旁听/未接受邀请/非成员、严格请求校验、重放/冲突、四方本人同意与变宽失效、
//   拒绝/撤销/恢复/转人工（无第三轮）、投影白名单不泄露成果细节；
// C 真实浏览器（playwright-core，真实构建产物 + 真实服务端）1440/375：
//   转接力草稿、自然语言分工、等待时切题与回到原话题、四方本人同意、
//   首测→两轮修订/复核直至上限、两轮依据、转人工、草稿取消回原失败记录、
//   确认后新 ID 不复用旧授权、未复现呈现、复测通过窄屏与双截图。
// 全部为虚构 uid、文本与数据；不连接真实飞书、真实租户或真实设备。

const distIndex = fileURLToPath(new URL("../dist/index.html", import.meta.url));
if (!existsSync(distIndex))
  throw new Error(
    "Web bundle missing: run `npm run build` before room-relay-ui",
  );
process.env.WB_SHARE_MODE ??= "strict";

type Headers = Record<string, string>;

function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
) {
  return (async () => {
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
  })();
}

function mkRound(over: Partial<RelayRound> = {}): RelayRound {
  return {
    roundNo: 1,
    kind: "check",
    attemptNo: 0,
    taskId: randomUUID(),
    inputArtifactId: randomUUID(),
    inputArtifactVersion: 1,
    deliveryState: "delivered",
    deliveredArtifactId: randomUUID(),
    deliveredArtifactVersion: 1,
    deliveredAtMs: 1700000000000,
    verificationBasis: "test:basis",
    createdAtMs: 1700000000000,
    ...over,
  };
}

// ========== A. 离线纯函数 ==========
{
  // A1 自然语言指定多位 Agent（纯函数；不猜未知名、歧义不采用）。
  const candidates = [
    { uid: "qa", name: "青禾" },
    { uid: "ops", name: "星火", aliases: ["星火Agent"] },
    { uid: "new", name: "白鸦" },
    { uid: "dev", name: "dev" },
  ];
  {
    const parsed = parseRelayInstruction(
      "青禾首测，星火修订，白鸦验收",
      candidates,
    );
    assert.equal(parsed.kind, "parsed");
    if (parsed.kind === "parsed") {
      assert.deepEqual(parsed.assignments, {
        tester: "qa",
        fixer: "ops",
        acceptor: "new",
      });
      assert.equal(parsed.goal, "");
    }
  }
  {
    const parsed = parseRelayInstruction(
      "请 青禾 复核、星火 修复、白鸦 核对\n目标：修复虚构导出缺陷（虚构）",
      candidates,
    );
    assert.equal(parsed.kind, "parsed");
    if (parsed.kind === "parsed") {
      assert.deepEqual(parsed.assignments, {
        tester: "qa",
        fixer: "ops",
        acceptor: "new",
      });
      assert.equal(parsed.goal, "修复虚构导出缺陷（虚构）");
    }
  }
  {
    const parsed = parseRelayInstruction(
      "星火Agent 首测，白鸦验收",
      candidates,
    );
    assert.equal(parsed.kind, "parsed");
    if (parsed.kind === "parsed") {
      assert.equal(parsed.assignments.tester, "ops");
      assert.equal(parsed.assignments.acceptor, "new");
    }
  }
  {
    const parsed = parseRelayInstruction(
      "青禾和星火首测，白鸦验收",
      candidates,
    );
    assert.equal(parsed.kind, "parsed");
    if (parsed.kind === "parsed") {
      assert.equal(parsed.roles.tester.ambiguous, true);
      assert.equal(parsed.assignments.tester, undefined);
      assert.equal(parsed.assignments.acceptor, "new");
    }
  }
  {
    const parsed = parseRelayInstruction("星火修订，星火验收", candidates);
    assert.equal(parsed.kind, "parsed");
    if (parsed.kind === "parsed") {
      assert.equal(parsed.assignments.fixer, "ops");
      assert.equal(parsed.assignments.acceptor, "ops");
    }
  }
  {
    const parsed = parseRelayInstruction("路人甲首测", candidates);
    assert.equal(parsed.kind, "parsed");
    if (parsed.kind === "parsed") {
      assert.equal(parsed.assignments.tester, undefined);
      assert.equal(parsed.roles.tester.unknown.length, 1);
    }
  }
  assert.deepEqual(parseRelayInstruction("今天天气不错", candidates), {
    kind: "none",
  });
  assert.deepEqual(parseRelayInstruction("", candidates), { kind: "none" });
  {
    const parsed = parseRelayInstruction("青禾首测", []);
    assert.equal(parsed.kind, "parsed");
    if (parsed.kind === "parsed") {
      assert.equal(parsed.assignments.tester, undefined);
      assert.equal(parsed.roles.tester.unknown.length, 1);
    }
  }
  {
    const parsed = parseRelayInstruction(
      "青禾首测\n" + "材料：" + "很长".repeat(2000),
      candidates,
    );
    assert.equal(parsed.kind, "parsed");
  }

  // A2 状态呈现分桶：未复现、修复待复测、复测通过、未通过/上限分别呈现。
  const base = {
    relayId: randomUUID(),
    roomId: randomUUID(),
    topicId: randomUUID(),
    sourceSeq: 1,
    goal: "虚构目标",
    acceptance: "虚构验收",
    scope: {
      people: [
        { role: "proposer" as const, uid: "dev" },
        { role: "tester" as const, uid: "qa" },
        { role: "fixer" as const, uid: "ops" },
        { role: "acceptor" as const, uid: "new" },
      ],
      deadlineMs: Date.now() + 3600_000,
      steps: relaySamples.software_fix.steps.map((item) => ({ ...item })),
    },
    participants: {
      proposerUid: "dev",
      testerUid: "qa",
      fixerUid: "ops",
      acceptorUid: "new",
    },
    inputArtifactId: randomUUID(),
    inputArtifactVersion: 1,
    limit: 2,
    attempt: 0,
    phase: "pending_consent" as const,
    version: 1,
    parties: [
      {
        role: "proposer" as const,
        uid: "dev",
        state: "required" as const,
        consent: false,
      },
      {
        role: "tester" as const,
        uid: "qa",
        state: "required" as const,
        consent: false,
      },
      {
        role: "fixer" as const,
        uid: "ops",
        state: "confirmed" as const,
        consent: true,
        scopeDigest: "x",
      },
      {
        role: "acceptor" as const,
        uid: "new",
        state: "required" as const,
        consent: false,
      },
    ],
    rounds: [] as RelayRound[],
    responsibleRole: "proposer" as const,
    responsibleUid: "dev",
    summary: { phase: "progress" as const, summary: { heading: "虚构摘要" } },
    createdAtMs: 1700000000000,
    updatedAtMs: 1700000000000,
    events: [] as { eventKey: string; atMs: number }[],
  };
  const view = (over: Partial<WebRelayView> = {}): WebRelayView => ({
    ...base,
    ...over,
  });
  assert.deepEqual(
    [...relayStatusBuckets].sort(),
    [
      "awaiting_retest",
      "blocked",
      "failed",
      "not_reproduced",
      "passed",
      "paused",
      "pending",
      "running",
      "stopped",
    ].sort(),
  );
  const statusCases: [string, string, string][] = [
    ["pending_consent", "pending", "等待"],
    ["check", "running", "首测"],
    ["fix", "running", "修订"],
    ["retest", "awaiting_retest", "修复待复测"],
    ["paused", "paused", "已暂停"],
    ["blocked", "blocked", "已阻塞"],
    ["passed", "passed", "复测通过"],
    ["not_reproduced", "not_reproduced", "未复现"],
    ["limit_reached", "failed", "复测未通过"],
    ["stopped", "stopped", "已停止"],
  ];
  assert.equal(relayPhases.length, statusCases.length);
  for (const [phase, bucket, label] of statusCases) {
    const status = relayStatusOf({
      phase: phase as any,
      attempt: 2,
      limit: 2,
      blockReason: phase === "blocked" ? "version_mismatch" : undefined,
    });
    assert.equal(status.bucket, bucket, "分桶 " + phase);
    assert(
      status.label.includes(label),
      "文案 " + phase + " -> " + status.label,
    );
  }
  assert.equal(
    relayStatusOf({ phase: "limit_reached", attempt: 2, limit: 2 }).label,
    "复测未通过，已用完 2 次修复机会，待负责人决定",
  );
  assert.equal(
    relayStatusOf({ phase: "limit_reached", attempt: 1, limit: 1 }).label,
    "复测未通过，已用完 1 次修复机会，待负责人决定",
  );
  assert.equal(
    relayStatusOf({
      phase: "blocked",
      attempt: 1,
      limit: 2,
      blockReason: "environment_failed",
    }).label,
    "已阻塞：环境失败",
  );
  // 未通过（轮次结论）与上限（接力结论）分别有独立文案。
  assert.equal(relayOutcomeLabels.failed, "未通过");
  assert.equal(relayOutcomeLabels.not_reproduced, "未复现");
  assert.equal(relayOutcomeLabels.passed, "通过");
  assert.equal(relayOutcomeLabels.defect_confirmed, "确认缺陷");
  assert.deepEqual(
    [...relayRoundOutcomes],
    ["passed", "not_reproduced", "defect_confirmed", "failed"],
  );
  assert.deepEqual([...relayRoundKinds], ["check", "fix", "retest"]);
  assert.deepEqual(
    [...relayDeliveryStates],
    ["pending", "delivered", "version_mismatch"],
  );
  assert.deepEqual(Object.keys(relayDeliveryLabels).sort(), [
    "delivered",
    "pending",
    "version_mismatch",
  ]);

  // A3 文案负控：不得把送达/通知写成工作成功，不得出现假通过字样。
  assert.equal(
    relayLimitText(2),
    "复测未通过，已用完 2 次修复机会，待负责人决定",
  );
  assert(relayLimitText(2).includes("2 次修复机会"));
  assert(relayUiText.terminalNote.includes("通知送达成功不代表工作成功"));
  assert(relayUiText.terminalNote.includes("不等于通知结果"));
  assert(relayUiText.deliverySeparate.includes("送达状态单独显示"));
  assert(relayUiText.pendingNote.includes("切题"));
  assert(relayUiText.pendingNote.includes("取消"));
  assert(relayUiText.draftNote.includes("确认前只保存草稿"));
  assert(relayUiText.personalNote.includes("个人材料不进群"));
  assert(relayUiText.staticNote.includes("不会自动发群"));
  assert(relayUiText.staticNote.includes("不启动"));
  const allCopy = JSON.stringify({
    ui: relayUiText,
    notices: relayActionNotices,
    actions: relayActionLabels,
    outcomes: relayOutcomeLabels,
    delivery: relayDeliveryLabels,
  });
  assert(!/已通过|已核验|verified/.test(allCopy), "不得出现假通过字样");
  assert(
    !/工作成功/.test(allCopy.replace(relayUiText.terminalNote, "")),
    "仅终态提示可提及工作成功",
  );

  // A4 操作矩阵：按本人角色与阶段；host/无关成员/旁听/已结束不给按钮。
  const pending = view({ phase: "pending_consent" });
  assert.deepEqual(relayActionsFor(pending, "qa"), ["consent", "reject"]);
  assert.deepEqual(relayActionsFor(pending, "new"), ["consent", "reject"]);
  assert.deepEqual(relayActionsFor(pending, "ops"), []);
  assert.deepEqual(relayActionsFor(pending, "dev"), ["consent", "revoke"]);
  assert.deepEqual(relayActionsFor(pending, "lead"), []);
  assert.deepEqual(relayActionsFor(pending, "dev", { observer: true }), []);
  assert.deepEqual(relayActionsFor(pending, "dev", { ended: true }), []);
  const proposerDone = view({
    phase: "pending_consent",
    parties: base.parties.map((p) =>
      p.role === "proposer"
        ? { ...p, state: "confirmed" as const, consent: true, scopeDigest: "x" }
        : p,
    ),
  });
  assert.deepEqual(relayActionsFor(proposerDone, "dev"), ["revoke"]);
  assert.deepEqual(relayActionsFor(view({ phase: "check" }), "dev"), [
    "revoke",
  ]);
  assert.deepEqual(relayActionsFor(view({ phase: "check" }), "qa"), []);
  assert.deepEqual(relayActionsFor(view({ phase: "fix" }), "ops"), []);
  assert.deepEqual(relayActionsFor(view({ phase: "retest" }), "new"), []);
  assert.deepEqual(relayActionsFor(view({ phase: "paused" }), "dev"), [
    "resume",
    "revoke",
  ]);
  assert.deepEqual(relayActionsFor(view({ phase: "paused" }), "qa"), []);
  assert.deepEqual(relayActionsFor(view({ phase: "blocked" }), "dev"), [
    "revoke",
  ]);
  assert.deepEqual(relayActionsFor(view({ phase: "limit_reached" }), "dev"), [
    "escalate",
    "adjust",
  ]);
  for (const uid of ["qa", "ops", "new", "lead"])
    assert.deepEqual(
      relayActionsFor(view({ phase: "limit_reached" }), uid),
      [],
    );
  for (const phase of ["passed", "not_reproduced", "stopped"] as const)
    for (const uid of ["dev", "qa", "ops", "new"])
      assert.deepEqual(
        relayActionsFor(view({ phase }), uid),
        [],
        phase + " " + uid,
      );

  // A5 等待谁与有效期：按 proposer/tester/fixer/acceptor 顺序列出未确认者。
  assert.deepEqual(relayAwaiting(pending), [
    { role: "proposer", uid: "dev" },
    { role: "tester", uid: "qa" },
    { role: "acceptor", uid: "new" },
  ]);
  const allDone = view({
    parties: base.parties.map((p) => ({
      ...p,
      state: "confirmed" as const,
      consent: true,
      scopeDigest: "x",
    })),
  });
  assert.deepEqual(relayAwaiting(allDone), []);
  assert.deepEqual(relayPartyRoles, [
    "proposer",
    "tester",
    "fixer",
    "acceptor",
  ]);

  // A6 两轮依据分组与最后复测版本默认值。
  const a1 = randomUUID();
  const a2 = randomUUID();
  const a3 = randomUUID();
  const a4 = randomUUID();
  const a5 = randomUUID();
  const rounds: RelayRound[] = [
    mkRound({
      roundNo: 1,
      kind: "check",
      attemptNo: 0,
      deliveredArtifactId: a1,
      deliveredArtifactVersion: 1,
      outcome: "defect_confirmed",
      responsibleUid: "qa",
      closedAtMs: 1700000001000,
    }),
    mkRound({
      roundNo: 2,
      kind: "fix",
      attemptNo: 1,
      inputArtifactId: a1,
      inputArtifactVersion: 1,
      deliveredArtifactId: a2,
      deliveredArtifactVersion: 1,
      deliveredAtMs: 1700000002000,
      outcome: "passed",
      responsibleUid: "ops",
      closedAtMs: 1700000002000,
    }),
    mkRound({
      roundNo: 3,
      kind: "retest",
      attemptNo: 1,
      inputArtifactId: a2,
      inputArtifactVersion: 1,
      deliveredArtifactId: a3,
      deliveredArtifactVersion: 2,
      deliveredAtMs: 1700000003000,
      outcome: "failed",
      responsibleUid: "qa",
      closedAtMs: 1700000003000,
    }),
    mkRound({
      roundNo: 4,
      kind: "fix",
      attemptNo: 2,
      inputArtifactId: a3,
      inputArtifactVersion: 2,
      deliveredArtifactId: a4,
      deliveredArtifactVersion: 1,
      deliveredAtMs: 1700000004000,
      outcome: "passed",
      responsibleUid: "ops",
      closedAtMs: 1700000004000,
    }),
    mkRound({
      roundNo: 5,
      kind: "retest",
      attemptNo: 2,
      inputArtifactId: a4,
      inputArtifactVersion: 1,
      deliveredArtifactId: a5,
      deliveredArtifactVersion: 3,
      deliveredAtMs: 1700000005000,
      outcome: "failed",
      responsibleUid: "qa",
      closedAtMs: 1700000005000,
    }),
  ];
  const limited = view({
    phase: "limit_reached",
    attempt: 2,
    limit: 2,
    rounds,
  });
  const groups = relayAttemptGroups(limited);
  assert.equal(groups.check?.roundNo, 1);
  assert.equal(groups.attempts.length, 2);
  assert.equal(groups.attempts[0].fix?.roundNo, 2);
  assert.equal(groups.attempts[0].retest?.roundNo, 3);
  assert.equal(groups.attempts[1].fix?.roundNo, 4);
  assert.equal(groups.attempts[1].retest?.roundNo, 5);
  // 上限 1 时绝不显示第 2/3 轮。
  const oneLimit = relayAttemptGroups({ rounds, limit: 1 });
  assert.equal(oneLimit.attempts.length, 1);
  assert.equal(relayAttemptGroups({ rounds: [], limit: 2 }).attempts.length, 2);
  assert.equal(relayAttemptGroups({ rounds: [], limit: 2 }).check, undefined);
  const last = lastRetestOf({ rounds });
  assert.equal(last?.artifactId, a5);
  assert.equal(last?.version, 3);
  assert.equal(last?.roundNo, 5);
  assert.equal(lastRetestOf({ rounds: [] }), undefined);
  const inputs: RelayInputOption[] = [
    {
      artifactId: a5,
      version: 3,
      taskId: randomUUID(),
      title: "虚构复核",
      atMs: 1700000005000,
    },
    {
      artifactId: a1,
      version: 1,
      taskId: randomUUID(),
      title: "虚构基础",
      atMs: 1700000000500,
    },
  ];
  const renewDefaults = relayDraftDefaults(
    rounds,
    inputs,
    1700000006000,
    "renew",
  );
  assert.equal(renewDefaults.inputSource, "last_retest");
  assert.equal(renewDefaults.inputArtifactId, a5);
  assert.equal(renewDefaults.inputArtifactVersion, 3);
  assert(renewDefaults.inputLabel.includes("最后复测版本 v3"));
  const freshDefaults = relayDraftDefaults([], inputs, 1700000006000, "fresh");
  assert.equal(freshDefaults.inputSource, "latest");
  assert.equal(freshDefaults.inputArtifactId, a5);
  const missingLast = relayDraftDefaults(
    rounds,
    [inputs[1]],
    1700000006000,
    "renew",
  );
  assert.equal(missingLast.inputSource, "latest");
  assert.equal(missingLast.inputArtifactId, a1);
  const noInputs = relayDraftDefaults(rounds, [], 1700000006000, "renew");
  assert.equal(noInputs.inputSource, "none");
  assert.equal(noInputs.inputArtifactId, "");

  // A7 草稿载荷：严格通过 relayWebPropose 正例；负例逐项拒绝。
  const now = 1700000006000;
  const draft: RelayDraftForm = {
    mode: "renew",
    requestId: "draft-" + randomUUID(),
    fromRelayId: randomUUID(),
    instruction: "A 首测，B 修订，C 验收",
    goal: "虚构目标：修复虚构导出缺陷",
    acceptance: "虚构验收：同一版本复核通过",
    testerUid: "qa",
    fixerUid: "ops",
    acceptorUid: "new",
    hours: "24",
    inputArtifactId: a5,
    inputArtifactVersion: 3,
    limit: 2,
    note: "",
  };
  const ctx = {
    proposerUid: "dev",
    topicId: randomUUID(),
    sourceSeq: 3,
    nowMs: now,
    inputs,
  };
  const payload = relayDraftPayload(draft, ctx);
  assert.equal(payload.ok, true);
  if (payload.ok) {
    assert.equal(payload.payload.scope.people.length, 4);
    assert.equal(payload.payload.scope.deadlineMs, now + 24 * 3600_000);
    assert.equal(payload.payload.scope.steps.length, 3);
    assert.deepEqual(payload.payload.participants, {
      testerUid: "qa",
      fixerUid: "ops",
      acceptorUid: "new",
    });
    assert.equal(payload.payload.inputArtifactId, a5);
    assert.equal(payload.payload.inputArtifactVersion, 3);
    assert.equal(payload.payload.limit, 2);
    const parsed = relayWebPropose.safeParse({
      requestId: draft.requestId,
      ...payload.payload,
    });
    assert.equal(parsed.success, true, JSON.stringify(parsed.error));
  }
  const bad = (over: Partial<RelayDraftForm>, label: string): void => {
    const result = relayDraftPayload({ ...draft, ...over }, ctx);
    assert.equal(result.ok, false, label);
  };
  bad({ goal: "   " }, "空目标");
  bad({ goal: "长".repeat(2001) }, "超长目标");
  bad({ acceptance: "" }, "空验收");
  bad({ testerUid: "" }, "缺执行人");
  bad({ fixerUid: "" }, "缺修订人");
  bad({ acceptorUid: "" }, "缺验收人");
  bad({ testerUid: "new" }, "首测=验收");
  bad({ fixerUid: "new" }, "修订=验收");
  bad({ hours: "0" }, "有效期 0");
  bad({ hours: "169" }, "有效期 169");
  bad({ hours: "abc" }, "有效期非数字");
  bad(
    { inputArtifactId: randomUUID(), inputArtifactVersion: 1 },
    "输入不在已验收列表",
  );
  {
    const clampHigh = relayDraftPayload({ ...draft, limit: 9 }, ctx);
    assert.equal(clampHigh.ok && clampHigh.payload.limit, RELAY_MAX_LIMIT);
    const clampLow = relayDraftPayload({ ...draft, limit: -3 }, ctx);
    assert.equal(clampLow.ok && clampLow.payload.limit, RELAY_MIN_LIMIT);
    assert.equal(RELAY_DEFAULT_LIMIT, 2);
  }
  // 服务端信封严格性：未知键、limit 越界、验收人=执行人、scope.people 与 participants 不一致均拒绝。
  if (payload.ok) {
    const good = { requestId: draft.requestId, ...payload.payload };
    assert.equal(
      relayWebPropose.safeParse({ ...good, extra: 1 }).success,
      false,
    );
    assert.equal(
      relayWebPropose.safeParse({ ...good, limit: 3 }).success,
      false,
    );
    assert.equal(
      relayWebPropose.safeParse({
        ...good,
        participants: { ...good.participants, acceptorUid: "qa" },
      }).success,
      false,
    );
    assert.equal(
      relayWebPropose.safeParse({
        ...good,
        scope: {
          ...good.scope,
          people: good.scope.people.map((p) =>
            p.role === "tester" ? { ...p, uid: "new" } : p,
          ),
        },
      }).success,
      false,
    );
  }
  // Web action 信封正反样例。
  const actionBase = {
    requestId: "act-1",
    expectedVersion: 1,
  };
  for (const action of ["consent", "reject", "revoke", "resume", "escalate"])
    assert.equal(
      relayWebAction.safeParse({ ...actionBase, action }).success,
      true,
      action,
    );
  assert.equal(
    relayWebAction.safeParse({
      ...actionBase,
      action: "consent",
      scope: payload.ok ? payload.payload.scope : undefined,
    }).success,
    true,
  );
  assert.equal(
    relayWebAction.safeParse({ ...actionBase, action: "pause" }).success,
    false,
  );
  assert.equal(
    relayWebAction.safeParse({ ...actionBase, action: "result" }).success,
    false,
  );
  assert.equal(
    relayWebAction.safeParse({ ...actionBase, action: "consent", extra: true })
      .success,
    false,
  );
  assert.equal(
    relayWebAction.safeParse({
      ...actionBase,
      action: "reject",
      expectedVersion: 0,
    }).success,
    false,
  );
  console.log(
    "A 离线纯函数（自然语言分工、呈现分桶、操作矩阵、两轮依据、草稿载荷、文案负控）通过",
  );
}

// ========== 隔离 PostgreSQL 集群与真实服务端 ==========
const tenant = "fixture";
const tenantKey = "sample";
const pg = await cluster("test-relay-ui-" + randomUUID());
let app: Awaited<ReturnType<typeof application>> | undefined;
let browser: Browser | undefined;
const db = new Store(await pg.database("wb_room_relay_ui"), tenant);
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
  delete process.env.WB_ROOM_RELAY_CREATE;

  const sql = async (query: string, ...args: unknown[]) =>
    (await db.pool.query(query, args)).rows as Record<string, any>[];
  const one = async (query: string, ...args: unknown[]) =>
    (await sql(query, ...args))[0];
  const queue = new RoomQueue(db, tenantKey);
  const rosters: Record<string, string[]> = {
    oc_relay_a: ["dev", "qa", "ops", "new", "lead", "analyst", "other"],
    oc_relay_ui4: ["dev", "qa", "ops", "new", "lead"],
    oc_relay_ui3: ["dev", "qa", "ops", "new"],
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
  async function send(text: string, senderId = "dev", chat = "oc_relay_a") {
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
  const newH = await login("new");
  const leadH = await login("lead");
  const analystH = await login("analyst");
  const otherH = await login("other");
  const headersOf: Record<string, Record<string, string>> = {
    dev: devH,
    qa: qaH,
    ops: opsH,
    new: newH,
    lead: leadH,
    analyst: analystH,
    other: otherH,
  };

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
  async function rpcFor(d: Device, payload: object, status = 200) {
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
  const reqId = (prefix: string) => prefix + "-" + randomUUID();
  const tasksPath = (rid: string) => "/rooms/" + rid + "/tasks";
  const taskArtPath = (rid: string, taskId: string) =>
    tasksPath(rid) + "/" + taskId + "/artifacts";
  const taskActPath = (rid: string, taskId: string) =>
    tasksPath(rid) + "/" + taskId + "/actions";
  const relaysPath = (rid: string) => "/rooms/" + rid + "/relays";
  const relayActPath = (rid: string, relayId: string) =>
    relaysPath(rid) + "/" + relayId + "/actions";

  async function httpJson(
    method: "GET" | "POST",
    url: string,
    headers: Record<string, string>,
    payload?: object,
    status = 200,
  ) {
    const res = await call(method, url, headers, payload);
    assert.equal(
      res.statusCode,
      status,
      method + " " + url + " -> " + res.body,
    );
    return parsed(res) as Record<string, any>;
  }

  // 用网页任务接口走完一轮：开工 -> 建成果 -> 提交 -> 验收；返回获批成果版本。
  async function workRound(
    roomId: string,
    taskId: string,
    ownerUid: string,
    reviewerUid: string,
    ref: string,
    detail = "",
  ) {
    const ownerH = headersOf[ownerUid];
    const reviewerH = headersOf[reviewerUid];
    const list = await httpJson("GET", tasksPath(roomId), ownerH);
    const task = (list.tasks as any[]).find((item) => item.taskId === taskId);
    assert(task, "任务应存在: " + taskId);
    assert.equal(
      task.state,
      "accepted",
      "轮次任务应为已接单待开工: " + task.state,
    );
    const started = await httpJson(
      "POST",
      taskActPath(roomId, taskId),
      ownerH,
      {
        requestId: reqId("start"),
        action: "start",
        expectedVersion: task.version,
      },
    );
    assert.equal(started.task.state, "running", JSON.stringify(started));
    const attemptId = started.task.attemptId as string;
    assert(attemptId);
    const art = await httpJson("POST", taskArtPath(roomId, taskId), ownerH, {
      requestId: reqId("art"),
      expectedVersion: started.task.version,
      attemptId,
      kind: "text",
      ref,
      summary: "虚构摘要 SECRET-SUM " + detail,
      verify: "虚构验证 SECRET-VERIFY " + detail,
      limits: "虚构限制 SECRET-LIMITS " + detail,
    });
    const submitted = await httpJson(
      "POST",
      taskActPath(roomId, taskId),
      ownerH,
      {
        requestId: reqId("submit"),
        action: "submit",
        expectedVersion: started.task.version,
        artifactId: art.artifactId,
      },
    );
    assert.equal(submitted.task.state, "submitted", JSON.stringify(submitted));
    const approved = await httpJson(
      "POST",
      taskActPath(roomId, taskId),
      reviewerH,
      {
        requestId: reqId("approve"),
        action: "approve",
        expectedVersion: submitted.task.version,
        artifactVersion: art.artifact.version,
      },
    );
    assert.equal(
      approved.task.state,
      "accepted_done",
      JSON.stringify(approved),
    );
    return {
      artifactId: art.artifactId as string,
      artifactVersion: Number(art.artifact.version),
    };
  }
  async function makeDoneTask(
    roomId: string,
    topicId: string,
    sourceSeq: number,
    ownerUid: string,
    reviewerUid: string,
    label: string,
  ) {
    const created = await httpJson("POST", tasksPath(roomId), devH, {
      requestId: reqId("create"),
      expectedVersion: 0,
      topicId,
      sourceSeq,
      title: "虚构基础任务：" + label,
      objective: "虚构基础目标：" + label,
      acceptance: "虚构基础验收：" + label,
      ownerUid,
      reviewerUid,
    });
    const accepted = await httpJson(
      "POST",
      taskActPath(roomId, created.taskId as string),
      headersOf[ownerUid],
      {
        requestId: reqId("accept"),
        action: "accept",
        expectedVersion: created.task.version,
      },
    );
    assert.equal(accepted.task.state, "accepted");
    return workRound(
      roomId,
      created.taskId as string,
      ownerUid,
      reviewerUid,
      "虚构基础成果：" + label,
      label,
    );
  }
  async function relayList(roomId: string, headers: Record<string, string>) {
    return httpJson("GET", relaysPath(roomId), headers);
  }
  async function relayDetail(roomId: string, relayId: string, headers = devH) {
    const list = await relayList(roomId, headers);
    const relay = (list.relays as WebRelayView[]).find(
      (item) => item.relayId === relayId,
    );
    assert(relay, "接力应存在: " + relayId);
    return relay;
  }
  async function consentAll(
    roomId: string,
    relayId: string,
    uids: string[],
    expectedVersion: number,
  ) {
    let version = expectedVersion;
    let last: any;
    for (const uid of uids) {
      const result = await httpJson(
        "POST",
        relayActPath(roomId, relayId),
        headersOf[uid],
        {
          requestId: reqId("consent"),
          expectedVersion: version,
          action: "consent",
        },
      );
      assert.equal(result.code, "ok", JSON.stringify(result));
      version = result.relay.version;
      last = result.relay;
    }
    return last as WebRelayView;
  }
  async function deviceResult(
    d: Device,
    roomId: string,
    relayId: string,
    roundNo: number,
    outcome: string,
    artifactId: string,
    artifactVersion: number,
  ) {
    const relay = await relayDetail(roomId, relayId);
    const res = await rpcFor(d, {
      op: "task_relay_result",
      roomId,
      agentsV2: true,
      collabV1: true,
      requestId: reqId("result"),
      expectedVersion: relay.version,
      relayId,
      roundNo,
      outcome,
      artifactId,
      artifactVersion,
      note: "虚构验证依据：隔离环境核对",
    });
    assert.equal(res.code, "ok", JSON.stringify(res));
    return res.relay as any;
  }
  const tick = () => relayTick(db, Date.now());

  // ========== B. 隔离 PostgreSQL + 真实 Fastify 服务端 ==========
  let fetchCalls = 0;
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((..._args: Parameters<typeof fetch>) => {
    fetchCalls += 1;
    throw new Error("fetch forbidden in relay ui flow");
  }) as typeof fetch;
  try {
    // 房间 B：dev 房主/发起人，qa/ops/new 成员，lead 旁听，analyst 未接受邀请，other 非成员。
    const roomB = await newRoom("oc_relay_a", ["qa"]);
    for (const uid of ["ops", "new"])
      await manage(roomB, { action: "invite", uid, role: "member" }, devH);
    for (const uid of ["ops", "new"])
      await manage(roomB, { action: "accept" }, headersOf[uid]);
    await manage(
      roomB,
      { action: "invite", uid: "lead", role: "observer" },
      devH,
    );
    await manage(roomB, { action: "accept" }, leadH);
    await manage(
      roomB,
      { action: "invite", uid: "analyst", role: "member" },
      devH,
    );
    await deliverRoom(roomB);
    const topicB = defaultTopicId(tenant, roomB);
    const seqsB = await deliveredSeqs(roomB, topicB);
    assert(seqsB.length >= 2, "房间 B 需要多个已投递公开事件");
    await send("尚未投递的虚构消息", "dev", "oc_relay_a");
    const pendingRow = await one(
      `SELECT e.seq FROM room_event e JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
        WHERE e.tenant=$1 AND e.room=$2 AND o.state='pending' ORDER BY e.seq DESC LIMIT 1`,
      tenant,
      roomB,
    );
    assert(pendingRow, "需要一条待投递事件");
    const pendingSeqB = Number(pendingRow.seq);
    const topicB2 = randomUUID();
    await sql(
      "INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires) SELECT tenant,id,$3,'虚构话题二',owner,1,'active',NULL,expires FROM room WHERE tenant=$1 AND id=$2",
      tenant,
      roomB,
      topicB2,
    );
    const base = await makeDoneTask(
      roomB,
      topicB,
      seqsB[0],
      "qa",
      "ops",
      "基准资料核对",
    );
    const proposeBody = (over: Record<string, unknown> = {}) => ({
      requestId: reqId("propose"),
      topicId: topicB,
      sourceSeq: seqsB[1],
      goal: relaySamples.software_fix.goal,
      acceptance: relaySamples.software_fix.acceptance,
      scope: {
        people: [
          { role: "proposer", uid: "dev" },
          { role: "tester", uid: "qa" },
          { role: "fixer", uid: "ops" },
          { role: "acceptor", uid: "new" },
        ],
        deadlineMs: Date.now() + 3600_000,
        steps: relaySamples.software_fix.steps.map((item) => ({ ...item })),
      },
      participants: { testerUid: "qa", fixerUid: "ops", acceptorUid: "new" },
      inputArtifactId: base.artifactId,
      inputArtifactVersion: base.artifactVersion,
      limit: 2,
      ...over,
    });
    async function propose(
      roomId: string,
      headers: Record<string, string>,
      body: object,
      status = 200,
    ) {
      return httpJson("POST", relaysPath(roomId), headers, body, status);
    }
    async function actRelay(
      roomId: string,
      relayId: string,
      headers: Record<string, string>,
      body: object,
      status = 200,
    ) {
      return httpJson(
        "POST",
        relayActPath(roomId, relayId),
        headers,
        body,
        status,
      );
    }
    const counts = async (roomId: string) => ({
      tasks: Number(
        (
          await one(
            "SELECT count(*)::int AS c FROM room_task WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        ).c,
      ),
      events: Number(
        (
          await one(
            "SELECT count(*)::int AS c FROM room_event WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        ).c,
      ),
      outbox: Number(
        (
          await one(
            "SELECT count(*)::int AS c FROM room_outbox WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        ).c,
      ),
      circles: Number(
        (
          await one(
            "SELECT count(*)::int AS c FROM room_relay_round WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        ).c,
      ),
    });

    // ---------- B1. 开关：创建/动作默认关闭；只读证据保留；关闭后全部 404 ----------
    {
      const before = await counts(roomB);
      const listing = await relayList(roomB, devH);
      assert.equal(
        listing.create,
        false,
        "未设 WB_ROOM_RELAY_CREATE 时创建默认关闭",
      );
      assert.deepEqual(listing.relays, []);
      assert(Array.isArray(listing.inputs));
      assert.equal(typeof listing.serverNowMs, "number");
      const body = proposeBody();
      expectEmpty(
        await raw("POST", relaysPath(roomB), devH, body),
        404,
        "关闭创建 POST /relays",
      );
      expectEmpty(
        await raw("POST", relayActPath(roomB, randomUUID()), qaH, {
          requestId: reqId("x"),
          expectedVersion: 1,
          action: "consent",
        }),
        404,
        "关闭动作 POST actions",
      );
      await withEnv({ WB_ROOM_RELAY_CREATE: "TRUE" }, async () => {
        const listing2 = await relayList(roomB, devH);
        assert.equal(listing2.create, false, "开关必须严格为 true");
      });
      await withEnv({ WB_ROOM_COLLAB_V1: "false" }, async () => {
        expectEmpty(
          await raw("GET", relaysPath(roomB), devH),
          404,
          "协作关闭 GET 404",
        );
        expectEmpty(
          await raw("POST", relaysPath(roomB), devH, body),
          404,
          "协作关闭 POST 404",
        );
      });
      await withEnv({ WB_ROOM_ENABLED: "false" }, async () => {
        expectEmpty(
          await raw("GET", relaysPath(roomB), devH),
          404,
          "房间关闭 GET 404",
        );
      });
      await withEnv({ WB_ROOM_AGENTS_V2: "false" }, async () => {
        expectEmpty(
          await raw("GET", relaysPath(roomB), devH),
          404,
          "agentsV2=false GET 404",
        );
      });
      assert.deepEqual(await counts(roomB), before, "关闭期间零写入");
      process.env.WB_ROOM_RELAY_CREATE = "true";
    }
    console.log("B1 开关默认关闭、只读保留与关闭 404 通过");

    // ---------- B2. 权限、旁听、未接受邀请、非成员、严格校验与跨源负控 ----------
    {
      const body = proposeBody();
      expectEmpty(
        await raw("GET", relaysPath(roomB), { host: hostHeader }),
        404,
        "未登录 GET 404",
      );
      expectEmpty(
        await raw("GET", relaysPath(roomB), otherH),
        404,
        "非成员 GET 404",
      );
      expectEmpty(
        await raw("GET", relaysPath(roomB), analystH),
        404,
        "未接受邀请 GET 404",
      );
      expectEmpty(
        await raw("POST", relaysPath(roomB), analystH, body),
        404,
        "未接受邀请 POST 404",
      );
      expectEmpty(
        await raw("POST", relaysPath(roomB), otherH, body),
        404,
        "非成员 POST 404",
      );
      expectEmpty(
        await raw("POST", relaysPath(roomB), devH, {}),
        400,
        "空体 400",
      );
      const observerList = await relayList(roomB, leadH);
      assert.equal(observerList.create, true);
      assert.deepEqual(observerList.relays, []);
      const observerPost = await propose(roomB, leadH, body, 403);
      assert.equal(observerPost.code, "denied");
      expectEmpty(
        await raw("GET", relaysPath(roomB) + "?x=1", devH),
        400,
        "未知 query 400",
      );
      expectEmpty(
        await raw("POST", relaysPath(roomB) + "/not-a-uuid/actions", qaH, {
          requestId: reqId("x"),
          expectedVersion: 1,
          action: "consent",
        }),
        404,
        "非 UUID relayId 404",
      );
      expectEmpty(
        await raw("POST", relaysPath(roomB), devH, { ...body, extraKey: 1 }),
        400,
        "未知键 400",
      );
      expectEmpty(
        await raw("POST", relaysPath(roomB), devH, { ...body, limit: 3 }),
        400,
        "limit 3 400",
      );
      expectEmpty(
        await raw("POST", relaysPath(roomB), devH, {
          ...body,
          participants: { ...body.participants, acceptorUid: "qa" },
        }),
        400,
        "验收人=执行人 400",
      );
      expectEmpty(
        await raw("POST", relaysPath(roomB), devH, {
          ...body,
          scope: {
            ...body.scope,
            people: body.scope.people.map((p: any) =>
              p.role === "tester" ? { ...p, uid: "new" } : p,
            ),
          },
        }),
        400,
        "范围人员与参与人不一致 400",
      );
      const before = await counts(roomB);
      const notDelivered = await propose(
        roomB,
        devH,
        proposeBody({ sourceSeq: pendingSeqB }),
        400,
      );
      assert.equal(notDelivered.code, "invalid");
      assert.equal(notDelivered.reason, "source_not_delivered");
      const wrongTopic = await propose(
        roomB,
        devH,
        proposeBody({ topicId: topicB2, sourceSeq: seqsB[1] }),
        400,
      );
      assert.equal(wrongTopic.code, "invalid");
      const badArtifact = await propose(
        roomB,
        devH,
        proposeBody({ inputArtifactId: randomUUID(), inputArtifactVersion: 1 }),
        400,
      );
      assert.equal(badArtifact.code, "invalid");
      const badVersion = await propose(
        roomB,
        devH,
        proposeBody({ inputArtifactVersion: base.artifactVersion + 5 }),
        400,
      );
      assert.equal(badVersion.code, "invalid");
      // 二手房源：另一房间的已验收成果不能作为本房输入。
      assert.deepEqual(await counts(roomB), before, "被拒提议零写入");
      const inputs = (await relayList(roomB, devH))
        .inputs as RelayInputOption[];
      assert(
        inputs.some(
          (item) =>
            item.artifactId === base.artifactId &&
            item.version === base.artifactVersion,
        ),
        "只读输入列表应含已验收成果版本",
      );
      assert(
        !JSON.stringify(inputs).includes("SECRET-"),
        "输入列表不得含成果详细材料",
      );
    }
    console.log("B2 权限、旁听、严格校验与跨源负控通过");

    // ---------- B3. 提议→重放/冲突→四方本人同意→变宽失效→复测上限→转人工（无第三轮） ----------
    const devDevice = await device("dev");
    const newDevice = await device("new");
    const bodyR1 = proposeBody();
    let R1 = "";
    let r1View: WebRelayView;
    {
      const before = await counts(roomB);
      const revBefore = await one(
        "SELECT revision, next_seq FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        roomB,
      );
      const created = await propose(roomB, devH, bodyR1);
      assert.equal(created.code, "ok", JSON.stringify(created));
      R1 = created.relayId as string;
      r1View = created.relay as WebRelayView;
      assert.equal(r1View.phase, "pending_consent");
      assert.equal(r1View.version, 1);
      assert.equal(r1View.attempt, 0);
      assert.equal(r1View.limit, 2);
      assert.equal(r1View.rounds.length, 0);
      assert.equal(r1View.parties.length, 4);
      assert(r1View.parties.every((p) => p.state === "required" && !p.consent));
      assert.deepEqual(
        await counts(roomB),
        { ...before, circles: before.circles },
        "提议只写 relay 表，不建任务/事件/outbox",
      );
      const revAfter = await one(
        "SELECT revision, next_seq FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        roomB,
      );
      assert.deepEqual(revAfter, revBefore, "提议不改 room.revision/next_seq");
      const replay = await propose(roomB, devH, bodyR1);
      assert.equal(replay.code, "replayed");
      assert.equal(replay.relayId, R1);
      const conflict = await propose(
        roomB,
        devH,
        { ...bodyR1, goal: "虚构目标：不同的载荷" },
        409,
      );
      assert.equal(conflict.code, "conflict");
      const list = await relayList(roomB, leadH);
      assert.equal((list.relays as WebRelayView[]).length, 1, "旁听可只读证据");
      const rawList = JSON.stringify(list);
      assert(!rawList.includes("SECRET-"), "只读列表不得含成果详细材料");
      assert(!rawList.includes("handoff"), "只读列表不含成果交接字段");
      assert(!rawList.includes("SECRET"), "只读列表不含成果正文");
    }
    {
      // 本人逐方同意；越权/非参与成员拒绝。
      assert.equal(
        (
          await actRelay(
            roomB,
            R1,
            leadH,
            { requestId: reqId("c"), expectedVersion: 1, action: "consent" },
            403,
          )
        ).code,
        "denied",
        "旁听不能同意",
      );
      const qa1 = await actRelay(roomB, R1, qaH, {
        requestId: reqId("c"),
        expectedVersion: 1,
        action: "consent",
      });
      assert.equal(qa1.code, "ok");
      assert.equal(qa1.relay.phase, "pending_consent");
      assert.equal(
        qa1.relay.parties.find((p: any) => p.role === "tester").state,
        "confirmed",
      );
      assert.equal(qa1.relay.rounds.length, 0, "未全部同意前不建任务");
      const stale = await actRelay(
        roomB,
        R1,
        qaH,
        { requestId: reqId("c"), expectedVersion: 1, action: "consent" },
        409,
      );
      assert.equal(stale.code, "stale_revision");
      const v = qa1.relay.version as number;
      const dev1 = await actRelay(roomB, R1, devH, {
        requestId: reqId("c"),
        expectedVersion: v,
        action: "consent",
      });
      const ops1 = await actRelay(roomB, R1, opsH, {
        requestId: reqId("c"),
        expectedVersion: dev1.relay.version,
        action: "consent",
      });
      const new1 = await actRelay(roomB, R1, newH, {
        requestId: reqId("c"),
        expectedVersion: ops1.relay.version,
        action: "consent",
      });
      assert.equal(new1.relay.phase, "check");
      assert.equal(new1.relay.rounds.length, 1);
      assert.equal(new1.relay.rounds[0].kind, "check");
      assert.equal(new1.relay.rounds[0].attemptNo, 0);
      const roundTask = await one(
        "SELECT state, version, owner_uid, reviewer_uid FROM room_task WHERE tenant=$1 AND id=$2",
        tenant,
        new1.relay.rounds[0].taskId,
      );
      assert.equal(roundTask.state, "accepted");
      assert.equal(Number(roundTask.version), 2);
      assert.equal(roundTask.owner_uid, "qa");
      assert.equal(roundTask.reviewer_uid, "new");
      r1View = new1.relay;
    }
    {
      // 变更授权范围（延后有效期）使旧同意失效：受影响方（此处四方）全部回到待确认。
      const later = Date.now() + 7200_000;
      const widened = await actRelay(
        roomB,
        R1,
        devH,
        {
          requestId: reqId("scope"),
          expectedVersion: r1View.version,
          action: "consent",
          scope: { ...r1View.scope, deadlineMs: later },
        },
        409,
      );
      assert.equal(widened.code, "confirm_required");
      assert.deepEqual([...widened.affected].sort(), [
        "acceptor",
        "fixer",
        "proposer",
        "tester",
      ]);
      assert.equal(widened.relay.phase, "pending_consent");
      assert(
        widened.relay.parties.every(
          (p: any) => p.state === "required" && !p.consent,
        ),
      );
      assert.equal(widened.relay.rounds.length, 1, "已建首测轮保留");
      r1View = await relayDetail(roomB, R1);
      assert(widened.relay.version === r1View.version);
      r1View = await consentAll(
        roomB,
        R1,
        ["dev", "qa", "ops", "new"],
        r1View.version,
      );
      assert.equal(r1View.phase, "check");
      assert.equal(r1View.rounds.length, 1, "重新同意不重复建首测轮");
    }
    {
      // 暂停（设备）→ 网页恢复；无权与非法状态负控。
      const pause = await rpcFor(devDevice, {
        op: "task_relay_control",
        roomId: roomB,
        agentsV2: true,
        collabV1: true,
        requestId: reqId("ctl"),
        expectedVersion: r1View.version,
        relayId: R1,
        action: "pause",
      });
      assert.equal(pause.code, "ok");
      assert.equal(pause.relay.phase, "paused");
      r1View = await relayDetail(roomB, R1);
      const nonProposer = await actRelay(
        roomB,
        R1,
        qaH,
        {
          requestId: reqId("resume"),
          expectedVersion: r1View.version,
          action: "resume",
        },
        403,
      );
      assert.equal(nonProposer.code, "denied");
      const resumeReq = {
        requestId: reqId("resume"),
        expectedVersion: r1View.version,
        action: "resume",
      };
      const resumed = await actRelay(roomB, R1, devH, resumeReq);
      assert.equal(resumed.code, "ok");
      assert.equal(resumed.relay.phase, "check");
      const resumedReplay = await actRelay(roomB, R1, devH, resumeReq);
      assert.equal(resumedReplay.code, "replayed");
      const notPaused = await actRelay(
        roomB,
        R1,
        devH,
        {
          requestId: reqId("resume"),
          expectedVersion: resumed.relay.version,
          action: "resume",
        },
        409,
      );
      assert.equal(notPaused.code, "invalid_transition");
      r1View = resumed.relay;
    }
    let roundResults: { artifactId: string; artifactVersion: number }[] = [];
    {
      // 首测确认缺陷 → 修订1 → 复核未通过 → 修订2 → 复核未通过 = 上限；送达状态与业务结果分开。
      const task1 = r1View.rounds[0].taskId;
      const s1 = await workRound(
        roomB,
        task1,
        "qa",
        "new",
        "虚构首测交付 SECRET-REF-1",
        "r1",
      );
      roundResults.push(s1);
      let relay = await deviceResult(
        newDevice,
        roomB,
        R1,
        1,
        "defect_confirmed",
        s1.artifactId,
        s1.artifactVersion,
      );
      assert.equal(relay.phase, "fix");
      assert.equal(relay.attempt, 1);
      assert.equal(relay.rounds.length, 2);
      assert.equal(relay.rounds[0].outcome, "defect_confirmed");
      assert.equal(relay.rounds[0].responsibleUid, "qa");
      assert.equal(relay.rounds[0].deliveryState, "delivered");
      const fix1 = relay.rounds[1].taskId;
      const s2 = await workRound(
        roomB,
        fix1,
        "ops",
        "new",
        "虚构第1轮修订交付 SECRET-REF-2",
        "r2",
      );
      roundResults.push(s2);
      await tick();
      relay = await relayDetail(roomB, R1);
      assert.equal(relay.phase, "retest");
      assert.equal(relay.rounds.length, 3);
      assert.equal(relay.rounds[2].kind, "retest");
      assert.equal(relay.rounds[2].inputArtifactVersion, s2.artifactVersion);
      const retest1 = relay.rounds[2].taskId;
      const s3 = await workRound(
        roomB,
        retest1,
        "qa",
        "new",
        "虚构第1轮复核交付 SECRET-REF-3",
        "r3",
      );
      roundResults.push(s3);
      relay = await deviceResult(
        newDevice,
        roomB,
        R1,
        3,
        "failed",
        s3.artifactId,
        s3.artifactVersion,
      );
      assert.equal(relay.phase, "fix");
      assert.equal(relay.attempt, 2);
      assert.equal(relay.rounds.length, 4);
      const fix2 = relay.rounds[3].taskId;
      const s4 = await workRound(
        roomB,
        fix2,
        "ops",
        "new",
        "虚构第2轮修订交付 SECRET-REF-4",
        "r4",
      );
      roundResults.push(s4);
      await tick();
      relay = await relayDetail(roomB, R1);
      assert.equal(relay.phase, "retest");
      assert.equal(relay.rounds.length, 5);
      const retest2 = relay.rounds[4].taskId;
      const s5 = await workRound(
        roomB,
        retest2,
        "qa",
        "new",
        "虚构第2轮复核交付 SECRET-REF-5",
        "r5",
      );
      roundResults.push(s5);
      relay = await deviceResult(
        newDevice,
        roomB,
        R1,
        5,
        "failed",
        s5.artifactId,
        s5.artifactVersion,
      );
      assert.equal(relay.phase, "limit_reached");
      assert.equal(relay.attempt, 2);
      assert.equal(relay.limit, 2);
      assert.equal(relay.rounds.length, 5);
      assert.equal(relay.responsibleRole, "proposer");
      assert.equal(relay.responsibleUid, "dev");
      assert.equal(relay.summary.phase, "terminal");
      assert.equal(relay.summary.terminalBasis, "failed");
      assert(relay.summary.summary.heading.includes("已达修复上限"));
      // 详情只读投影仍不含任何成果详细材料。
      const detailJson = JSON.stringify(await relayList(roomB, devH));
      for (const sentinel of [
        "SECRET-REF",
        "SECRET-SUM",
        "SECRET-VERIFY",
        "SECRET-LIMITS",
      ])
        assert(!detailJson.includes(sentinel), "只读列表不得泄露 " + sentinel);
      r1View = await relayDetail(roomB, R1);
    }
    {
      // 转人工：仅发起人；只在达上限；只建一个手动任务，不新增第三轮、不改旧接力授权。
      const before = await counts(roomB);
      const countBefore = await one(
        "SELECT count(*)::int AS c FROM room_task WHERE tenant=$1 AND room=$2",
        tenant,
        roomB,
      );
      assert.equal(
        (
          await actRelay(
            roomB,
            R1,
            opsH,
            {
              requestId: reqId("esc"),
              expectedVersion: r1View.version,
              action: "escalate",
            },
            403,
          )
        ).code,
        "denied",
      );
      assert.equal(
        (
          await actRelay(
            roomB,
            R1,
            leadH,
            {
              requestId: reqId("esc"),
              expectedVersion: r1View.version,
              action: "escalate",
            },
            403,
          )
        ).code,
        "denied",
      );
      const escReq = {
        requestId: reqId("esc"),
        expectedVersion: r1View.version,
        action: "escalate",
      };
      const escalated = await actRelay(roomB, R1, devH, escReq);
      assert.equal(escalated.code, "ok", JSON.stringify(escalated));
      assert(escalated.taskId, "转人工应返回手动任务 ID");
      assert.equal(escalated.relay.phase, "limit_reached");
      assert.equal(escalated.relay.rounds.length, 5, "转人工不新增第三轮");
      const after = await counts(roomB);
      assert.equal(after.tasks, before.tasks + 1, "只新增一个手动任务");
      assert.equal(after.circles, before.circles, "不新增接力轮次行");
      assert.equal(after.events, before.events, "转人工不写公开时间线");
      assert.equal(after.outbox, before.outbox, "转人工不写 outbox");
      const manual = await one(
        "SELECT state, owner_uid, reviewer_uid, title, topic_id::text AS topic_id, source_seq FROM room_task WHERE tenant=$1 AND id=$2",
        tenant,
        escalated.taskId,
      );
      assert.equal(manual.state, "proposed");
      assert.equal(manual.owner_uid, "dev");
      assert.equal(manual.reviewer_uid, "new");
      assert(manual.title.startsWith("转人工："));
      assert.equal(manual.topic_id, topicB);
      assert.equal(Number(manual.source_seq), seqsB[1]);
      const replay = await actRelay(roomB, R1, devH, escReq);
      assert.equal(replay.code, "replayed");
      assert.equal(replay.taskId, escalated.taskId);
      const again = await actRelay(roomB, R1, devH, {
        requestId: reqId("esc"),
        expectedVersion: r1View.version,
        action: "escalate",
      });
      assert.equal(again.code, "replayed");
      assert.equal(again.taskId, escalated.taskId);
      const countAfter = await one(
        "SELECT count(*)::int AS c FROM room_task WHERE tenant=$1 AND room=$2",
        tenant,
        roomB,
      );
      assert.equal(
        Number(countAfter.c),
        Number(countBefore.c) + 1,
        "重复转人工不多建任务",
      );
      const detail = await relayDetail(roomB, R1);
      assert.equal(detail.escalation?.taskId, escalated.taskId);
      assert.equal(detail.escalation !== undefined, true);
    }
    console.log(
      "B3 提议/重放/同意/变宽失效/暂停恢复/上限/转人工（无第三轮）通过",
    );

    // ---------- B4. 拒绝、撤销、越权与重复请求 ----------
    {
      const before = await counts(roomB);
      const e1 = await propose(
        roomB,
        devH,
        proposeBody({ goal: "虚构目标：拒绝负控" }),
      );
      const id = e1.relayId as string;
      assert.equal(
        (
          await actRelay(
            roomB,
            id,
            devH,
            { requestId: reqId("rej"), expectedVersion: 1, action: "reject" },
            403,
          )
        ).code,
        "denied",
        "发起人不能以拒绝代替撤销",
      );
      assert.equal(
        (
          await actRelay(
            roomB,
            id,
            leadH,
            { requestId: reqId("rej"), expectedVersion: 1, action: "reject" },
            403,
          )
        ).code,
        "denied",
        "旁听不能拒绝",
      );
      const rejectReq = {
        requestId: reqId("rej"),
        expectedVersion: 1,
        action: "reject",
      };
      const rejected = await actRelay(roomB, id, qaH, rejectReq);
      assert.equal(rejected.code, "ok");
      assert.equal(rejected.relay.phase, "stopped");
      assert.equal(rejected.relay.rounds.length, 0);
      assert.equal((await counts(roomB)).tasks, before.tasks, "拒绝不创建任务");
      const replay = await actRelay(roomB, id, qaH, rejectReq);
      assert.equal(replay.code, "replayed");
      const again = await actRelay(
        roomB,
        id,
        opsH,
        {
          requestId: reqId("rej"),
          expectedVersion: rejected.relay.version,
          action: "reject",
        },
        409,
      );
      assert.equal(again.code, "invalid_transition");
      // 已同意的一方再拒绝被拒。
      const e2 = await propose(
        roomB,
        devH,
        proposeBody({ goal: "虚构目标：已同意后拒绝" }),
      );
      const id2 = e2.relayId as string;
      const qaOk = await actRelay(roomB, id2, qaH, {
        requestId: reqId("c"),
        expectedVersion: 1,
        action: "consent",
      });
      const lateReject = await actRelay(
        roomB,
        id2,
        qaH,
        {
          requestId: reqId("rej"),
          expectedVersion: qaOk.relay.version,
          action: "reject",
        },
        409,
      );
      assert.equal(lateReject.code, "invalid_transition");
      // 撤销：仅发起人。
      assert.equal(
        (
          await actRelay(
            roomB,
            id2,
            opsH,
            {
              requestId: reqId("rev"),
              expectedVersion: qaOk.relay.version,
              action: "revoke",
            },
            403,
          )
        ).code,
        "denied",
      );
      assert.equal(
        (
          await actRelay(
            roomB,
            id2,
            leadH,
            {
              requestId: reqId("rev"),
              expectedVersion: qaOk.relay.version,
              action: "revoke",
            },
            403,
          )
        ).code,
        "denied",
      );
      const revokeReq = {
        requestId: reqId("rev"),
        expectedVersion: qaOk.relay.version,
        action: "revoke",
      };
      const revoked = await actRelay(roomB, id2, devH, revokeReq);
      assert.equal(revoked.code, "ok");
      assert.equal(revoked.relay.phase, "stopped");
      const revReplay = await actRelay(roomB, id2, devH, revokeReq);
      assert.equal(revReplay.code, "replayed");
      const revAgain = await actRelay(
        roomB,
        id2,
        devH,
        {
          requestId: reqId("rev"),
          expectedVersion: revoked.relay.version,
          action: "revoke",
        },
        409,
      );
      assert.equal(revAgain.code, "invalid_transition");
      // 非达上限的接力不能转人工。
      const e3 = await propose(
        roomB,
        devH,
        proposeBody({ goal: "虚构目标：未达上限转人工" }),
      );
      const id3 = e3.relayId as string;
      const earlyEscalate = await actRelay(
        roomB,
        id3,
        devH,
        {
          requestId: reqId("esc"),
          expectedVersion: 1,
          action: "escalate",
        },
        409,
      );
      assert.equal(earlyEscalate.code, "invalid_transition");
    }
    console.log("B4 拒绝、撤销、越权与未达上限转人工负控通过");

    // ---------- B5. 旧库升级与空库登记校验（只读信息：迁移幂等、表存在） ----------
    {
      const tables = await sql(
        "SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'room_relay%' ORDER BY tablename",
      );
      assert.deepEqual(
        tables.map((row) => row.tablename),
        [
          "room_relay",
          "room_relay_event",
          "room_relay_party",
          "room_relay_request",
          "room_relay_round",
        ],
      );
      assert.equal(fetchCalls, 0, "B 段全流程不得 fetch");
    }
    console.log("B5 迁移表齐全与 fetch 零调用通过");

    // ========== C. 真实浏览器（playwright-core，真实构建产物 + 真实服务端） ==========
    {
      // 房间 1440：dev 房主/发起人、qa/ops/new 成员、lead 旁听。
      const room1440 = await newRoom("oc_relay_ui4", ["qa"]);
      for (const uid of ["ops", "new"])
        await manage(room1440, { action: "invite", uid, role: "member" }, devH);
      for (const uid of ["ops", "new"])
        await manage(room1440, { action: "accept" }, headersOf[uid]);
      await manage(
        room1440,
        { action: "invite", uid: "lead", role: "observer" },
        devH,
      );
      await manage(room1440, { action: "accept" }, leadH);
      await deliverRoom(room1440);
      const topic1440 = defaultTopicId(tenant, room1440);
      const topic1440b = randomUUID();
      await sql(
        "INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires) SELECT tenant,id,$3,'虚构话题二',owner,1,'active',NULL,expires FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        room1440,
        topic1440b,
      );
      // 绑定三个虚构 Agent（别名 D/E/F）用于自然语言分工。
      for (const [uid, alias, roleText] of [
        ["qa", "D", "虚构执行角色甲"],
        ["ops", "E", "虚构执行角色乙"],
        ["new", "F", "虚构验收角色丙"],
      ] as const) {
        const d = await device(uid);
        const bound = await rpcFor(d, {
          op: "room_agent_bind",
          roomId: room1440,
          agentsV2: true,
          alias,
          roleText,
          consent: true,
          mode: "review",
          collabV1: true,
        });
        assert(bound.agentId, "绑定虚构 Agent 应成功: " + uid);
      }
      // 基线：一条已验收任务作为输入成果来源；再发一条提案消息作为接力原话题。
      const base1440 = await makeDoneTask(
        room1440,
        topic1440,
        (await deliveredSeqs(room1440, topic1440))[0],
        "qa",
        "ops",
        "基线资料核对",
      );
      const proposalText =
        "提案（虚构）：导出功能在虚构样例下会漏掉最后一行，请先复现，确认后修订并复核。";
      await send("补充 " + proposalText, "dev", "oc_relay_ui4");
      await deliverRoom(room1440);
      const sourceRow = await one(
        `SELECT e.seq FROM room_event e LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
          WHERE e.tenant=$1 AND e.room=$2 AND e.topic_id=$3 AND e.text LIKE '%' || $4 || '%' AND coalesce(o.state,'delivered')='delivered'
          ORDER BY e.seq DESC LIMIT 1`,
        tenant,
        room1440,
        topic1440,
        proposalText,
      );
      assert(sourceRow, "应找到已投递的提案消息");
      const sourceSeq = Number(sourceRow.seq);

      // 房间 375：准备一条已复测通过的接力供窄屏呈现。
      const room375 = await newRoom("oc_relay_ui3", ["qa"]);
      for (const uid of ["ops", "new"])
        await manage(room375, { action: "invite", uid, role: "member" }, devH);
      for (const uid of ["ops", "new"])
        await manage(room375, { action: "accept" }, headersOf[uid]);
      await deliverRoom(room375);
      const topic375 = defaultTopicId(tenant, room375);
      const seqs375 = await deliveredSeqs(room375, topic375);
      const narrowTextMsg = "虚构窄屏提案：资料清点遗漏一项。";
      await send("补充 " + narrowTextMsg, "dev", "oc_relay_ui3");
      await deliverRoom(room375);
      const narrowRow = await one(
        `SELECT e.seq FROM room_event e LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
          WHERE e.tenant=$1 AND e.room=$2 AND e.topic_id=$3 AND e.text LIKE '%' || $4 || '%' AND coalesce(o.state,'delivered')='delivered'
          ORDER BY e.seq DESC LIMIT 1`,
        tenant,
        room375,
        topic375,
        narrowTextMsg,
      );
      assert(narrowRow, "应找到窄屏提案消息");
      const base375 = await makeDoneTask(
        room375,
        topic375,
        seqs375[0],
        "qa",
        "ops",
        "窄屏基线",
      );
      const p375 = await propose(
        room375,
        devH,
        proposeBody({
          topicId: topic375,
          sourceSeq: Number(narrowRow.seq),
          inputArtifactId: base375.artifactId,
          inputArtifactVersion: base375.artifactVersion,
          goal: "虚构目标：窄屏样例的修订与复核",
        }),
      );
      const id375 = p375.relayId as string;
      let v375 = await consentAll(
        room375,
        id375,
        ["dev", "qa", "ops", "new"],
        1,
      );
      assert.equal(v375.phase, "check");
      const newDev375 = await device("new");
      {
        const c1 = await workRound(
          room375,
          v375.rounds[0].taskId,
          "qa",
          "new",
          "虚构窄屏首测交付",
          "n1",
        );
        v375 = await deviceResult(
          newDev375,
          room375,
          id375,
          1,
          "defect_confirmed",
          c1.artifactId,
          c1.artifactVersion,
        );
        assert.equal(v375.phase, "fix");
        const f1 = await workRound(
          room375,
          v375.rounds[1].taskId,
          "ops",
          "new",
          "虚构窄屏修订交付",
          "n2",
        );
        await tick();
        v375 = await relayDetail(room375, id375);
        assert.equal(v375.phase, "retest");
        const r1 = await workRound(
          room375,
          v375.rounds[2].taskId,
          "qa",
          "new",
          "虚构窄屏复核交付",
          "n3",
        );
        v375 = await deviceResult(
          newDev375,
          room375,
          id375,
          3,
          "passed",
          r1.artifactId,
          r1.artifactVersion,
        );
        assert.equal(v375.phase, "passed");
      }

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
        requests: { method: string; path: string; status?: number }[];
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
          requests.push({
            method: request.method(),
            path: url.pathname + url.search,
          });
        });
        context.on("response", (response) => {
          const rawUrl = response.url();
          if (!rawUrl.startsWith("http")) return;
          const url = new URL(rawUrl);
          if (url.origin !== origin) return;
          const hit = [...requests]
            .reverse()
            .find(
              (item) =>
                item.path === url.pathname + url.search &&
                item.status === undefined,
            );
          if (hit) hit.status = response.status();
        });
        await context.route("**/*", (route) =>
          route
            .request()
            .url()
            .startsWith(origin + "/")
            ? route.continue()
            : route.abort(),
        );
        page.setDefaultTimeout(20000);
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
        const picker = page.locator('select[aria-label="选择房间"]');
        await picker.waitFor();
        await picker
          .locator('option[value="' + roomId + '"]')
          .waitFor({ state: "attached" });
        if ((await picker.inputValue()) !== roomId)
          await picker.selectOption(roomId);
        await page.locator('nav[aria-label="话题"]').waitFor();
      }
      async function chooseTopic(kit: Kit, topicId: string) {
        const picker = kit.page.locator('select[aria-label="选择话题"]');
        await picker
          .locator('option[value="' + topicId + '"]')
          .waitFor({ state: "attached" });
        if ((await picker.inputValue()) !== topicId)
          await picker.selectOption(topicId);
      }
      async function waitFor(
        check: () => Promise<boolean>,
        label: string,
        attempts = 120,
      ) {
        for (let index = 0; index < attempts; index++) {
          if (await check()) return;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        throw new Error("等待超时: " + label);
      }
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
        kit.page.locator('section.rooms-relay[aria-label="接力"]');
      const card = (kit: Kit, relayId: string) =>
        panel(kit).locator(
          '.rooms-relay-item[data-relay-id="' + relayId + '"]',
        );
      async function waitPhase(
        kit: Kit,
        relayId: string,
        attr: "data-phase" | "data-status",
        value: string,
        label: string,
      ) {
        await waitFor(
          async () =>
            (await card(kit, relayId).count()) > 0 &&
            (await card(kit, relayId).getAttribute(attr)) === value,
          label + " -> " + value,
        );
      }
      const postCount = (kit: Kit, suffix: string) =>
        kit.requests.filter(
          (item) =>
            item.method === "POST" && item.path.split("?")[0].endsWith(suffix),
        ).length;

      const dev1440 = await newKit(1440, 900);
      const qa1440 = await newKit(1440, 900);
      const ops1440 = await newKit(1440, 900);
      const new1440 = await newKit(1440, 900);
      const lead1440 = await newKit(1440, 900);
      const dev375 = await newKit(375, 812);
      for (const [kit, uid] of [
        [dev1440, "dev"],
        [qa1440, "qa"],
        [ops1440, "ops"],
        [new1440, "new"],
        [lead1440, "lead"],
      ] as const) {
        await signIn(kit, uid);
        await enterRooms(kit, room1440);
        await chooseTopic(kit, topic1440);
      }

      // C1 从原话题的已投递消息「转接力」发起草稿（自然语言指定多位 Agent）。
      await dev1440.page
        .locator('button[aria-label="转接力 #' + sourceSeq + '"]')
        .click();
      const draftBox = panel(dev1440).locator(".rooms-relay-draft");
      await draftBox.waitFor();
      assert.equal(
        await draftBox.locator("h3").innerText(),
        "新接力申请（草稿）",
      );
      assert(
        (
          await draftBox.locator('textarea[aria-label="接力目标"]').inputValue()
        ).includes("导出功能"),
        "目标默认带入原提案文本",
      );
      await draftBox
        .locator('input[aria-label="自然语言指定分工"]')
        .fill("D 首测，E 修订，F 验收");
      assert.equal(
        await draftBox.locator('select[aria-label="首测执行人"]').inputValue(),
        "qa",
      );
      assert.equal(
        await draftBox.locator('select[aria-label="修订执行人"]').inputValue(),
        "ops",
      );
      assert.equal(
        await draftBox.locator('select[aria-label="验收人"]').inputValue(),
        "new",
      );
      assert(
        (await draftBox.locator(".rooms-relay-parse").innerText()).includes(
          "已识别分工",
        ),
      );
      await draftBox
        .locator('textarea[aria-label="验收条件"]')
        .fill("虚构验收：同一虚构版本复核通过，附虚构验证记录。");
      await draftBox.locator('input[aria-label="有效期（小时）"]').fill("24");
      const inputSelect = draftBox.locator('select[aria-label="输入成果版本"]');
      await waitFor(
        async () => (await inputSelect.locator("option").count()) >= 2,
        "已验收输入成果可选",
      );
      assert.equal(
        await inputSelect.inputValue(),
        base1440.artifactId + "@" + base1440.artifactVersion,
      );
      // 草稿阶段不提交、不创建接力：只保存草稿。
      await draftBox.getByRole("button", { name: "保存草稿" }).click();
      assert(
        (
          await draftBox.locator(".rooms-relay-draft-note").innerText()
        ).includes("草稿已保存"),
      );
      assert.equal(
        postCount(dev1440, "/relays"),
        0,
        "草稿保存不发 POST /relays",
      );
      const beforeR1 = await counts(room1440);
      const [createResp] = await Promise.all([
        dev1440.page.waitForResponse(
          (r) =>
            r.request().method() === "POST" &&
            new URL(r.url()).pathname === relaysPath(room1440),
        ),
        draftBox.getByRole("button", { name: "确认发起" }).click(),
      ]);
      assert.equal(createResp.status(), 200);
      const createdBody = (await createResp.json()) as any;
      const R1 = createdBody.relayId as string;
      assert(createdBody.code === "ok");
      await waitPhase(
        dev1440,
        R1,
        "data-phase",
        "pending_consent",
        "新接力待同意",
      );
      assert.equal(
        (await counts(room1440)).tasks,
        beforeR1.tasks,
        "同意前不建任务",
      );
      const noticeText = await panel(dev1440)
        .locator(".rooms-relay-notice")
        .innerText();
      assert(noticeText.includes("新接力"));
      assert(noticeText.includes("需四方本人重新同意"));
      assert(noticeText.includes("不复用旧授权"));
      const cardText0 = await card(dev1440, R1).innerText();
      assert(cardText0.includes("等待各方本人同意"));
      assert(cardText0.includes("等待同意"));
      assert(cardText0.includes("发起人（proposer）"));
      assert(cardText0.includes("可见范围：仅本房间成员；个人材料不进群"));
      assert(cardText0.includes("修复上限：已用 0/2 次"));
      assert(cardText0.includes("交付验证"));
      assert(cardText0.includes("有效期至"));
      assert(cardText0.includes("原文："));
      assert.equal(
        await card(dev1440, R1).locator('[data-action="consent"]').count(),
        1,
      );
      assert.equal(
        await card(dev1440, R1).locator('[data-action="reject"]').count(),
        0,
      );
      assert.equal(
        await card(dev1440, R1).locator('[data-action="revoke"]').count(),
        1,
      );

      // C2 等待时切题，再点「回到原话题」返回；等待对象与有效期持续可见。
      const topicPicker = dev1440.page.locator('select[aria-label="选择话题"]');
      await topicPicker
        .locator('option[value="' + topic1440b + '"]')
        .waitFor({ state: "attached" });
      await topicPicker.selectOption(topic1440b);
      await waitFor(
        async () => (await card(dev1440, R1).count()) === 1,
        "切题后仍显示接力（等待中）",
      );
      assert((await card(dev1440, R1).innerText()).includes("等待同意"));
      await card(dev1440, R1)
        .locator('button[aria-label="回到原话题 #' + sourceSeq + '"]')
        .click();
      await waitFor(
        async () => (await topicPicker.inputValue()) === topic1440,
        "回到原话题",
      );
      await waitFor(
        async () =>
          (await dev1440.page
            .locator(
              'ol[aria-label="公开时间线"] li[data-seq="' + sourceSeq + '"]',
            )
            .count()) === 1,
        "原话题时间线含原消息",
      );

      // C3 四方各自本人同意（旁听与无关者无按钮）；末位同意后创建首测轮。
      for (const kit of [qa1440, ops1440, new1440, lead1440])
        await waitFor(
          async () => (await card(kit, R1).count()) === 1,
          "其他视角看到接力卡片",
        );
      for (const kit of [qa1440, ops1440, new1440])
        assert.equal(
          await card(kit, R1).locator('[data-action="consent"]').count(),
          1,
        );
      assert.equal(
        await card(lead1440, R1).locator("[data-action]").count(),
        0,
        "旁听只读无按钮",
      );
      assert.equal(
        await lead1440.page
          .locator('button[aria-label="转接力 #' + sourceSeq + '"]')
          .count(),
        0,
        "旁听无转接力入口",
      );
      assert.equal(
        await panel(lead1440).locator(".rooms-relay-draft").count(),
        0,
        "旁听无草稿表单",
      );
      const waitParty = (kit: Kit, role: string, state: string) =>
        waitFor(
          async () =>
            (await card(kit, R1)
              .locator('.rooms-relay-consent[data-role="' + role + '"]')
              .getAttribute("data-state")) === state,
          kit === dev1440 ? "dev" : "其他视角" + " " + role + " " + state,
        );
      for (const [kit, uid, role] of [
        [dev1440, "dev", "proposer"],
        [qa1440, "qa", "tester"],
        [ops1440, "ops", "fixer"],
      ] as const) {
        await card(kit, R1).locator('[data-action="consent"]').click();
        await waitFor(
          async () =>
            (await card(kit, R1).locator('[data-action="consent"]').count()) ===
            0,
          uid + " 同意后按钮消失",
        );
        await waitParty(kit, role, "confirmed");
        // 其他视角下一次点击前先等到它们看到最新版本，避免旧版本 409。
        for (const other of [dev1440, qa1440, ops1440, new1440])
          await waitParty(other, role, "confirmed");
      }
      assert.equal(
        await card(new1440, R1).locator('[data-action="consent"]').count(),
        1,
        "未同意的验收人仍可同意",
      );
      await card(new1440, R1).locator('[data-action="consent"]').click();
      await waitPhase(new1440, R1, "data-phase", "check", "末位同意后进入首测");
      await waitPhase(dev1440, R1, "data-phase", "check", "发起人看到首测");
      let live = await relayDetail(room1440, R1);
      assert.equal(live.rounds.length, 1);
      assert.equal(live.rounds[0].kind, "check");
      assert.equal(
        await card(dev1440, R1).locator(".rooms-relay-round").count(),
        1,
      );
      assert(
        (await card(dev1440, R1).innerText()).includes("首测（不计次数）"),
      );

      // 驱动两轮失败：首测确认缺陷 → 修订1 → 复核未通过 → 修订2 → 复核未通过 = 上限。
      const sentinels = [
        "虚构首测交付 SECRET-REF-1",
        "虚构第1轮修订交付 SECRET-REF-2",
        "虚构第1轮复核交付 SECRET-REF-3",
        "虚构第2轮修订交付 SECRET-REF-4",
        "虚构第2轮复核交付 SECRET-REF-5",
      ];
      const newDeviceUi = await device("new");
      const s1 = await workRound(
        room1440,
        live.rounds[0].taskId,
        "qa",
        "new",
        sentinels[0],
        "ui1",
      );
      await deviceResult(
        newDeviceUi,
        room1440,
        R1,
        1,
        "defect_confirmed",
        s1.artifactId,
        s1.artifactVersion,
      );
      await waitPhase(dev1440, R1, "data-phase", "fix", "首测确认缺陷进入修订");
      await waitPhase(qa1440, R1, "data-phase", "fix", "qa 视角同步修订");
      live = await relayDetail(room1440, R1);
      assert.equal(live.attempt, 1);
      assert.equal(live.rounds.length, 2);
      await waitFor(
        async () =>
          (await card(dev1440, R1).locator(".rooms-relay-round").count()) === 2,
        "第二轮证据出现",
      );
      const s2 = await workRound(
        room1440,
        live.rounds[1].taskId,
        "ops",
        "new",
        sentinels[1],
        "ui2",
      );
      await tick();
      await waitPhase(
        dev1440,
        R1,
        "data-phase",
        "retest",
        "修订批准后修复待复测",
      );
      assert.equal(
        await card(dev1440, R1).getAttribute("data-status"),
        "awaiting_retest",
      );
      assert(
        (await card(dev1440, R1).innerText()).includes("修复待复测（第 1 轮）"),
      );
      live = await relayDetail(room1440, R1);
      const s3 = await workRound(
        room1440,
        live.rounds[2].taskId,
        "qa",
        "new",
        sentinels[2],
        "ui3",
      );
      await deviceResult(
        newDeviceUi,
        room1440,
        R1,
        3,
        "failed",
        s3.artifactId,
        s3.artifactVersion,
      );
      await waitFor(
        async () =>
          (await card(dev1440, R1).locator(".rooms-relay-round").count()) === 4,
        "第 4 轮证据出现",
      );
      live = await relayDetail(room1440, R1);
      assert.equal(live.attempt, 2);
      const s4 = await workRound(
        room1440,
        live.rounds[3].taskId,
        "ops",
        "new",
        sentinels[3],
        "ui4",
      );
      await tick();
      await waitPhase(dev1440, R1, "data-phase", "retest", "第 2 轮修复待复测");
      live = await relayDetail(room1440, R1);
      assert.equal(live.rounds.length, 5);
      const s5 = await workRound(
        room1440,
        live.rounds[4].taskId,
        "qa",
        "new",
        sentinels[4],
        "ui5",
      );
      await deviceResult(
        newDeviceUi,
        room1440,
        R1,
        5,
        "failed",
        s5.artifactId,
        s5.artifactVersion,
      );
      await waitPhase(
        dev1440,
        R1,
        "data-phase",
        "limit_reached",
        "两次复核未通过达上限",
      );
      await waitPhase(
        qa1440,
        R1,
        "data-phase",
        "limit_reached",
        "qa 视角同步上限",
      );
      await waitPhase(
        lead1440,
        R1,
        "data-phase",
        "limit_reached",
        "旁听只读同步上限",
      );
      const limitText = await card(dev1440, R1).innerText();
      assert(
        limitText.includes("复测未通过，已用完 2 次修复机会，待负责人决定"),
        "上限固定文案",
      );
      assert(limitText.includes("两轮依据"), "显示两轮依据");
      assert(
        limitText.includes("第 1 轮修复") && limitText.includes("第 2 轮修复"),
      );
      assert(limitText.includes("验证依据："), "每轮证据含验证依据");
      assert(limitText.includes("责任人："), "每轮证据含责任人");
      assert(limitText.includes("送达状态：交付已核对"), "送达状态单独显示");
      assert(
        limitText.includes("通知送达成功不代表工作成功"),
        "终态提示不把通知当工作成功",
      );
      assert.equal(
        await card(dev1440, R1).locator(".rooms-relay-round").count(),
        5,
        "恰好 5 轮（首测 + 2 次修订/复核），绝无第三轮",
      );
      assert.equal(
        await card(dev1440, R1).locator('[data-attempt="1"]').count(),
        1,
      );
      assert.equal(
        await card(dev1440, R1).locator('[data-attempt="2"]').count(),
        1,
      );
      assert.equal(
        await card(dev1440, R1).locator('[data-attempt="3"]').count(),
        0,
      );
      // 各视角（含旁听）与卡片不泄露成果详细材料。
      for (const kit of [dev1440, qa1440, ops1440, new1440, lead1440]) {
        const text = await card(kit, R1).innerText();
        for (const sentinel of [
          "SECRET-REF",
          "SECRET-SUM",
          "SECRET-VERIFY",
          "SECRET-LIMITS",
        ])
          assert(!text.includes(sentinel), "卡片泄露成果详细材料: " + sentinel);
      }
      const observerList = await relayList(room1440, leadH);
      for (const sentinel of [
        "SECRET-REF",
        "SECRET-SUM",
        "SECRET-VERIFY",
        "SECRET-LIMITS",
      ])
        assert(
          !JSON.stringify(observerList).includes(sentinel),
          "旁听列表泄露 " + sentinel,
        );
      // 操作矩阵：仅发起人看到转人工/调整范围；旁听与执行人无任何按钮。
      assert.equal(
        await card(dev1440, R1).locator('[data-action="escalate"]').count(),
        1,
      );
      assert.equal(
        await card(dev1440, R1).locator('[data-action="adjust"]').count(),
        1,
      );
      for (const kit of [qa1440, ops1440, new1440, lead1440])
        assert.equal(
          await card(kit, R1).locator("[data-action]").count(),
          0,
          "非发起人/旁听无上限操作按钮",
        );
      await shot(dev1440.page, "docs/rooms-relay-1440.png");

      // C4 转人工：只建手动任务，不新增第三轮；非发起人接口也被拒。
      const beforeEsc = await counts(room1440);
      const [escResp] = await Promise.all([
        dev1440.page.waitForResponse(
          (r) =>
            r.request().method() === "POST" &&
            new URL(r.url()).pathname === relayActPath(room1440, R1),
        ),
        card(dev1440, R1).locator('[data-action="escalate"]').click(),
      ]);
      assert.equal(escResp.status(), 200);
      const escBody = (await escResp.json()) as any;
      assert.equal(escBody.code, "ok");
      assert(escBody.taskId);
      await waitFor(
        async () =>
          (await card(dev1440, R1).innerText()).includes("已转人工：手动任务"),
        "界面显示已转人工",
      );
      assert((await card(dev1440, R1).innerText()).includes("不新增第三轮"));
      const afterEsc = await counts(room1440);
      assert.equal(
        afterEsc.tasks,
        beforeEsc.tasks + 1,
        "转人工只新增一个手动任务",
      );
      assert.equal(afterEsc.circles, beforeEsc.circles, "转人工不新增轮次");
      assert.equal(
        await card(dev1440, R1).locator(".rooms-relay-round").count(),
        5,
      );
      const manualTask = await one(
        "SELECT title, state FROM room_task WHERE tenant=$1 AND id=$2",
        tenant,
        escBody.taskId,
      );
      assert(manualTask.title.startsWith("转人工："));
      assert.equal(manualTask.state, "proposed");
      // 任务面板同一页面可见该手动任务（不强制跳端）。
      await waitFor(
        async () =>
          (await dev1440.page
            .locator(
              'section.rooms-tasks article.rooms-tasks-task[data-task-id="' +
                escBody.taskId +
                '"]',
            )
            .count()) === 1,
        "人工任务面板出现转人工任务",
      );
      // 非发起人/旁听调用转人工接口被拒。
      const detailNow = await relayDetail(room1440, R1);
      for (const [headers, status] of [
        [opsH, 403],
        [qaH, 403],
        [leadH, 403],
      ] as const) {
        const denied = await httpJson(
          "POST",
          relayActPath(room1440, R1),
          headers,
          {
            requestId: reqId("esc"),
            expectedVersion: detailNow.version,
            action: "escalate",
          },
          status,
        );
        assert.equal(denied.code, "denied");
      }
      assert.equal(
        (await counts(room1440)).tasks,
        afterEsc.tasks,
        "越权转人工零写入",
      );

      // C5 调整范围后再申请：默认最后复测版本；确认前只保存草稿；取消回原失败记录。
      await card(dev1440, R1).locator('[data-action="adjust"]').click();
      const renewBox = panel(dev1440).locator(".rooms-relay-draft");
      await renewBox.waitFor();
      assert.equal(
        await renewBox.locator("h3").innerText(),
        "调整范围后再申请（新 ID，新草稿）",
      );
      assert.equal(
        await renewBox
          .locator('select[aria-label="输入成果版本"]')
          .inputValue(),
        s5.artifactId + "@" + s5.artifactVersion,
        "新申请默认用最后复测版本",
      );
      assert(
        (
          await panel(dev1440).locator(".rooms-relay-draft-note").innerText()
        ).includes("默认使用最后复测版本"),
      );
      assert(
        (await renewBox.innerText()).includes(
          "原失败记录：接力 " + R1.slice(0, 8),
        ),
      );
      assert.equal(
        await card(dev1440, R1).count(),
        1,
        "草稿期间原失败记录仍保留",
      );
      const postBeforeCancel = postCount(dev1440, "/relays");
      await renewBox
        .locator('textarea[aria-label="接力目标"]')
        .fill("虚构目标：调整范围后重新申请（草稿修改）");
      await renewBox.getByRole("button", { name: "保存草稿" }).click();
      assert.equal(
        postCount(dev1440, "/relays"),
        postBeforeCancel,
        "确认前不提交",
      );
      assert.equal((await relayList(room1440, devH)).relays.length, 1);
      await renewBox.getByRole("button", { name: "取消" }).click();
      await waitFor(
        async () =>
          (await panel(dev1440).locator(".rooms-relay-draft").count()) === 0,
        "取消草稿关闭",
      );
      assert(
        (
          await panel(dev1440).locator(".rooms-relay-notice").innerText()
        ).includes("已取消新申请，返回原失败记录"),
      );
      assert.equal(
        postCount(dev1440, "/relays"),
        postBeforeCancel,
        "取消不发 POST",
      );
      assert.equal((await relayList(room1440, devH)).relays.length, 1);
      assert.equal(
        (await relayDetail(room1440, R1)).phase,
        "limit_reached",
        "取消不改旧失败记录",
      );

      // C6 确认后新 ID、显示版本和时间、不复用旧授权。
      await card(dev1440, R1).locator('[data-action="adjust"]').click();
      const renew2 = panel(dev1440).locator(".rooms-relay-draft");
      await renew2.waitFor();
      await renew2
        .locator('textarea[aria-label="接力目标"]')
        .fill("虚构目标：调整范围后重新申请（新 ID，仅复核虚构样本）");
      await renew2.locator('input[aria-label="有效期（小时）"]').fill("48");
      const [newResp] = await Promise.all([
        dev1440.page.waitForResponse(
          (r) =>
            r.request().method() === "POST" &&
            new URL(r.url()).pathname === relaysPath(room1440),
        ),
        renew2.getByRole("button", { name: "确认发起" }).click(),
      ]);
      assert.equal(newResp.status(), 200);
      const newBody = (await newResp.json()) as any;
      const R2 = newBody.relayId as string;
      assert.equal(newBody.code, "ok");
      assert.notEqual(R2, R1, "确认后必须新 ID");
      assert.equal(newBody.relay.phase, "pending_consent");
      assert.equal(newBody.relay.version, 1);
      assert(newBody.relay.parties.every((p: any) => p.state === "required"));
      await waitPhase(
        dev1440,
        R2,
        "data-phase",
        "pending_consent",
        "新接力待重新同意",
      );
      const noticeNew = await panel(dev1440)
        .locator(".rooms-relay-notice")
        .innerText();
      assert(noticeNew.includes("已发起新接力"));
      assert(noticeNew.includes("版本 v1"));
      assert(noticeNew.includes("创建时间"));
      assert(noticeNew.includes("需四方本人重新同意"));
      assert(noticeNew.includes("不复用旧授权"));
      assert.equal(
        await card(dev1440, R1).getAttribute("data-phase"),
        "limit_reached",
        "旧失败记录保持不变",
      );
      assert.equal(
        await panel(dev1440).locator(".rooms-relay-item").count(),
        2,
      );
      assert.equal(
        await card(dev1440, R2).locator('[data-state="required"]').count(),
        4,
        "新接力四方均为待确认（旧同意不复用）",
      );
      const newDetail = await relayDetail(room1440, R2);
      assert.equal(newDetail.rounds.length, 0);
      assert.equal(newDetail.createdAtMs >= detailNow.createdAtMs, true);
      // 新接力：四方重新同意 → 首测 → 未复现（不再进入修复）。
      let v2 = await consentAll(room1440, R2, ["dev", "qa", "ops", "new"], 1);
      assert.equal(v2.phase, "check");
      await waitPhase(dev1440, R2, "data-phase", "check", "新接力进入首测");
      const nr = await workRound(
        room1440,
        v2.rounds[0].taskId,
        "qa",
        "new",
        "虚构首测交付（新接力） SECRET-REF-6",
        "ui6",
      );
      v2 = await deviceResult(
        newDeviceUi,
        room1440,
        R2,
        1,
        "not_reproduced",
        nr.artifactId,
        nr.artifactVersion,
      );
      assert.equal(v2.phase, "not_reproduced");
      await waitPhase(
        dev1440,
        R2,
        "data-status",
        "not_reproduced",
        "未复现呈现",
      );
      const nrText = await card(dev1440, R2).innerText();
      assert(nrText.includes("未复现"));
      assert(nrText.includes("通知送达成功不代表工作成功"));
      assert.equal(
        await card(dev1440, R2).locator(".rooms-relay-round").count(),
        1,
        "未复现直接结束，不建修订轮",
      );
      assert.equal(await card(dev1440, R2).locator("[data-action]").count(), 0);
      assert(!nrText.includes("SECRET-REF"), "未复现卡片不泄露成果材料");

      // C7 窄屏 375：已复测通过接力只读呈现，无横向溢出与详细材料泄露。
      await signIn(dev375, "dev");
      await enterRooms(dev375, room375);
      await chooseTopic(dev375, topic375);
      await waitPhase(
        dev375,
        id375,
        "data-status",
        "passed",
        "窄屏显示复测通过",
      );
      const narrowText = await card(dev375, id375).innerText();
      assert(narrowText.includes("复测通过"));
      assert(narrowText.includes("通知送达成功不代表工作成功"));
      assert(narrowText.includes("送达状态：交付已核对"));
      assert(narrowText.includes("两轮") === false, "通过时不显示两轮依据区");
      assert.equal(
        await card(dev375, id375).locator("[data-action]").count(),
        0,
      );
      assert(
        (await panel(dev375).locator(".rooms-relay-draft").count()) === 0,
        "窄屏初始不展开表单",
      );
      for (const sentinel of [
        "SECRET-REF",
        "SECRET-SUM",
        "SECRET-VERIFY",
        "SECRET-LIMITS",
      ])
        assert(!narrowText.includes(sentinel), "窄屏不泄露 " + sentinel);
      await shot(dev375.page, "docs/rooms-relay-375.png");

      // C8 零脚本错误、零外域请求、网页流程零 /duet/rpc。
      for (const kit of kits) {
        if (kit.page.isClosed()) continue;
        assert.deepEqual(
          kit.errors,
          [],
          "页面脚本错误: " + kit.errors.join("; "),
        );
        assert.deepEqual(kit.external, [], "网页流程零外域请求");
      }
      assert.equal(
        kits
          .flatMap((kit) => kit.requests)
          .filter((item) => item.path.startsWith("/duet/rpc")).length,
        0,
        "全部网页流程零 /duet/rpc",
      );
      console.log(
        "C 1440 发起/切题返回/四方同意/两轮上限/转人工/草稿取消与新 ID/未复现与 375 通过态及双截图通过",
      );
    }
    assert.equal(fetchCalls, 0, "全流程（服务端测试）不得 fetch");
    console.log("room-relay-ui OK");
  } finally {
    globalThis.fetch = realFetch;
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  if (app) await app.close().catch(() => {});
  await db.close().catch(() => {});
  pg.stop();
}
