import { z } from "zod";

// D01 (#163): bounded relay state machine across versions. Pure contract:
// schemas, the single transition table and deterministic projections only —
// no database, no network, no clock, no process environment. Storage and
// transactions live in packages/db/room-relay.ts. The generic round names
// (首测/修订/复核) and the three sample themes are data: no condition branches
// on any theme name.

// ---------- Enumerations ----------

export const relayPhases = [
  "pending_consent",
  "check",
  "fix",
  "retest",
  "paused",
  "blocked",
  "passed",
  "not_reproduced",
  "limit_reached",
  "stopped",
] as const;
export type RelayPhase = (typeof relayPhases)[number];

export const relayTerminalPhases = [
  "passed",
  "not_reproduced",
  "limit_reached",
  "stopped",
] as const;
export type RelayTerminalPhase = (typeof relayTerminalPhases)[number];

// Phases that own an open round task (and the only ones a block can resume to).
export const relayActivePhases = ["check", "fix", "retest"] as const;
export type RelayActivePhase = (typeof relayActivePhases)[number];

export const relayBlockReasons = [
  "version_mismatch",
  "environment_failed",
  "disconnected",
  "unauthorized",
] as const;
export type RelayBlockReason = (typeof relayBlockReasons)[number];

export const relayRoundKinds = ["check", "fix", "retest"] as const;
export type RelayRoundKind = (typeof relayRoundKinds)[number];

export const relayRoundOutcomes = [
  "passed",
  "not_reproduced",
  "defect_confirmed",
  "failed",
] as const;
export type RelayRoundOutcome = (typeof relayRoundOutcomes)[number];

export const relayDeliveryStates = [
  "pending",
  "delivered",
  "version_mismatch",
] as const;
export type RelayDeliveryState = (typeof relayDeliveryStates)[number];

export const relayPartyRoles = [
  "proposer",
  "tester",
  "fixer",
  "acceptor",
] as const;
export type RelayPartyRole = (typeof relayPartyRoles)[number];

export const relayPartyStates = ["required", "confirmed"] as const;
export type RelayPartyState = (typeof relayPartyStates)[number];

export const relayEvents = [
  "consent_complete",
  "round_task_claimed",
  "round_submitted",
  "round_delivery_returned",
  "round_delivery_approved",
  "result_passed",
  "result_not_reproduced",
  "result_defect_confirmed",
  "result_failed",
  "limit_reached",
  "blocked",
  "resume_from_block",
  "pause",
  "resume",
  "stop",
  "expired",
] as const;
export type RelayEventType = (typeof relayEvents)[number];

export const roomRelayCodes = [
  "ok",
  "replayed",
  "invalid",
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
] as const;
export type RoomRelayCode = (typeof roomRelayCodes)[number];

// Report delivery phase / terminal basis names, kept as literals here so this
// module stays browser-safe. Tests assert they equal the C02 reportPhases /
// reportTerminalBases sets and validate every summary through the C02
// reportSummarySchema and reportSubmitPayload.
export const relayReportPhases = [
  "started",
  "progress",
  "blocked",
  "terminal",
] as const;
export type RelayReportPhase = (typeof relayReportPhases)[number];
export const relayReportTerminalBases = [
  "result",
  "not_reproduced",
  "failed",
] as const;
export type RelayReportTerminalBasis =
  (typeof relayReportTerminalBases)[number];

export const RELAY_MAX_LIMIT = 2;
export const RELAY_DEFAULT_LIMIT = 2;
export const RELAY_MIN_LIMIT = 1;

export function relayCodeStatus(code: string): 200 | 400 | 403 | 404 | 409 {
  if (code === "ok" || code === "replayed") return 200;
  if (code === "invalid") return 400;
  if (code === "denied") return 403;
  if (code === "not_found") return 404;
  return 409;
}

// ---------- Generic names and sample themes (data only) ----------

// Generic role names: proposer / executor / acceptor. Both round executors
// (tester and fixer) share the "执行人" name; the round kind says which one.
export const relayRoleLabels: Record<RelayPartyRole, string> = {
  proposer: "发起人",
  tester: "执行人",
  fixer: "执行人",
  acceptor: "验收人",
};

export const relayRoundLabels: Record<RelayRoundKind, string> = {
  check: "首测",
  fix: "修订",
  retest: "复核",
};

export const relayPhaseLabels: Record<RelayPhase, string> = {
  pending_consent: "待确认",
  check: "首测",
  fix: "修订",
  retest: "复核",
  paused: "已暂停",
  blocked: "已阻塞",
  passed: "已通过",
  not_reproduced: "未复现",
  limit_reached: "已达上限",
  stopped: "已停止",
};

export const relayBlockReasonLabels: Record<RelayBlockReason, string> = {
  version_mismatch: "版本不符",
  environment_failed: "环境失败",
  disconnected: "失联",
  unauthorized: "无授权",
};

// Round display name. The initial check never counts as a repair round.
export function relayRoundName(
  kind: RelayRoundKind,
  attemptNo: number,
): string {
  if (kind === "check") return "首测（不计次数）";
  const round = Math.max(1, Math.trunc(attemptNo));
  return relayRoundLabels[kind] + " 第 " + round + " 轮";
}

export type RelaySampleStep = {
  id: string;
  label: string;
  ownerRole: RelayPartyRole;
};

export type RelaySampleTheme = {
  key: string;
  label: string;
  goal: string;
  acceptance: string;
  steps: readonly RelaySampleStep[];
};

// Three fictional sample themes. Only the step labels differ: the state
// machine, the repair limit and every code path are identical for all three.
export const relaySamples: Readonly<Record<string, RelaySampleTheme>> = {
  software_fix: {
    key: "software_fix",
    label: "研发样例",
    goal: "虚构样例：修复虚构缺陷并复核同一虚构版本。",
    acceptance: "虚构样例：同一虚构版本复核通过，附虚构验证记录。",
    steps: [
      { id: "check", label: "首测复现", ownerRole: "tester" },
      { id: "fix", label: "修订提交", ownerRole: "fixer" },
      { id: "retest", label: "复核验证", ownerRole: "tester" },
    ],
  },
  material_tidy: {
    key: "material_tidy",
    label: "资料整理样例",
    goal: "虚构样例：清点虚构资料并按虚构清单整理归档。",
    acceptance: "虚构样例：清点结果与整理清单逐项一致。",
    steps: [
      { id: "inventory", label: "清点资料", ownerRole: "tester" },
      { id: "tidy", label: "整理归档", ownerRole: "fixer" },
      { id: "audit", label: "核对清单", ownerRole: "tester" },
    ],
  },
  evidence_review: {
    key: "evidence_review",
    label: "证据复核样例",
    goal: "虚构样例：初核虚构证据并按虚构要求补证。",
    acceptance: "虚构样例：补证后证据链完整并可复核。",
    steps: [
      { id: "initial", label: "初核证据", ownerRole: "tester" },
      { id: "supplement", label: "补充证据", ownerRole: "fixer" },
      { id: "recheck", label: "复核证据", ownerRole: "tester" },
    ],
  },
};

// ---------- Text helpers ----------

function codePointCount(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return -1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return -1;
    }
    count++;
  }
  return count;
}

function boundedText(value: unknown, max: number): boolean {
  if (typeof value !== "string" || value.includes("\0")) return false;
  const length = codePointCount(value);
  if (length < 1 || length > max) return false;
  return codePointCount(value.trim()) >= 1;
}

function text(label: string, max: number) {
  return z.string().refine((value) => boundedText(value, max), {
    message:
      label +
      "须为 1–" +
      max +
      " 个 Unicode 码点，trim 后非空，禁止 NUL 与孤立代理码",
  });
}

const maxInt = 2147483647;

// ---------- Wire schemas ----------

const relayRequestId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const relayUuid = z.uuid().transform((value) => value.toLowerCase());
const relayUid = text("成员标识", 128);
const relayGoal = text("接力目标", 2000);
const relayAcceptance = text("接力验收", 2000);
const relayNote = text("验证依据", 2000);
// reportId is an opaque reference: relay never creates, reads or writes
// room_report rows for it.
const relayReportId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);
const relayStepId = z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/);
const relayStepRef = z.string().regex(/^[A-Za-z0-9_.:/-]{1,128}$/);
const relayDeviceId = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);

export const relayRoleSchema = z.enum(relayPartyRoles);

export const relayStepSchema = z.strictObject({
  id: relayStepId,
  label: text("步骤名称", 120),
  ownerRole: relayRoleSchema.optional(),
  artifactRef: relayStepRef.optional(),
});
export type RelayStep = z.infer<typeof relayStepSchema>;

export const relayScopeSchema = z.strictObject({
  people: z
    .array(z.strictObject({ role: relayRoleSchema, uid: relayUid }))
    .length(4)
    .refine(
      (items) =>
        new Set(items.map((item) => item.role)).size ===
          relayPartyRoles.length &&
        relayPartyRoles.every((role) =>
          items.some((item) => item.role === role),
        ),
      { message: "授权范围人员须恰好覆盖四种角色各一人" },
    ),
  devices: z
    .array(
      z.strictObject({
        role: relayRoleSchema,
        deviceId: relayDeviceId,
      }),
    )
    .max(4)
    .refine(
      (items) => new Set(items.map((item) => item.role)).size === items.length,
      { message: "同一角色最多登记一台设备" },
    )
    .optional(),
  deadlineMs: z.int().min(1).max(Number.MAX_SAFE_INTEGER),
  steps: z
    .array(relayStepSchema)
    .min(1)
    .max(12)
    .refine(
      (items) => new Set(items.map((item) => item.id)).size === items.length,
      {
        message: "步骤标识不得重复",
      },
    ),
});
export type RelayScope = z.infer<typeof relayScopeSchema>;

export const relayParticipantsSchema = z
  .strictObject({
    testerUid: relayUid,
    fixerUid: relayUid,
    acceptorUid: relayUid,
  })
  .refine(
    (data) =>
      data.testerUid !== data.acceptorUid && data.fixerUid !== data.acceptorUid,
    { message: "执行人与验收人须为不同成员" },
  );
export type RelayParticipantsInput = z.infer<typeof relayParticipantsSchema>;

export type RelayParticipants = {
  proposerUid: string;
  testerUid: string;
  fixerUid: string;
  acceptorUid: string;
};

const relayBits = {
  roomId: relayUuid,
  agentsV2: z.literal(true),
  collabV1: z.literal(true),
};
const relayWriteBase = {
  ...relayBits,
  requestId: relayRequestId,
  expectedVersion: z.int().min(1).max(maxInt),
};

export const relayPropose = z
  .strictObject({
    op: z.literal("task_relay_propose"),
    ...relayBits,
    requestId: relayRequestId,
    expectedVersion: z.int().min(0).max(maxInt),
    topicId: relayUuid,
    sourceSeq: z.int().min(1).max(maxInt),
    goal: relayGoal,
    acceptance: relayAcceptance,
    scope: relayScopeSchema,
    participants: relayParticipantsSchema,
    inputArtifactId: relayUuid,
    inputArtifactVersion: z.int().min(1).max(maxInt),
    limit: z.int().min(RELAY_MIN_LIMIT).max(RELAY_MAX_LIMIT).optional(),
    reportId: relayReportId.optional(),
  })
  .refine(
    (data) =>
      data.scope.people.every((item) => {
        if (item.role === "tester")
          return item.uid === data.participants.testerUid;
        if (item.role === "fixer")
          return item.uid === data.participants.fixerUid;
        if (item.role === "acceptor")
          return item.uid === data.participants.acceptorUid;
        return true;
      }),
    { message: "授权范围人员须与参与人一致" },
  );
export type RelayPropose = z.infer<typeof relayPropose>;

export const relayConfirm = z.strictObject({
  op: z.literal("task_relay_confirm"),
  ...relayWriteBase,
  relayId: relayUuid,
  consent: z.literal(true),
  scope: relayScopeSchema.optional(),
});
export type RelayConfirm = z.infer<typeof relayConfirm>;

export const relayResult = z.strictObject({
  op: z.literal("task_relay_result"),
  ...relayWriteBase,
  relayId: relayUuid,
  roundNo: z.int().min(1).max(1000),
  outcome: z.enum(relayRoundOutcomes),
  artifactId: relayUuid,
  artifactVersion: z.int().min(1).max(maxInt),
  note: relayNote.optional(),
});
export type RelayResult = z.infer<typeof relayResult>;

export const relayControlActions = ["pause", "resume", "stop"] as const;
export const relayControl = z.strictObject({
  op: z.literal("task_relay_control"),
  ...relayWriteBase,
  relayId: relayUuid,
  action: z.enum(relayControlActions),
});
export type RelayControl = z.infer<typeof relayControl>;

export const relayGet = z.strictObject({
  op: z.literal("task_relay_get"),
  ...relayBits,
  relayId: relayUuid.optional(),
});
export type RelayGet = z.infer<typeof relayGet>;

// D03 (#164): web entry contract. Same fields as the device envelopes without
// the device-only bits (op/agentsV2/collabV1/roomId from the path). Strict:
// any unknown key is a 400 and never reaches storage.
export const relayWebPropose = z
  .strictObject({
    requestId: relayRequestId,
    topicId: relayUuid,
    sourceSeq: z.int().min(1).max(maxInt),
    goal: relayGoal,
    acceptance: relayAcceptance,
    scope: relayScopeSchema,
    participants: relayParticipantsSchema,
    inputArtifactId: relayUuid,
    inputArtifactVersion: z.int().min(1).max(maxInt),
    limit: z.int().min(RELAY_MIN_LIMIT).max(RELAY_MAX_LIMIT).optional(),
    reportId: relayReportId.optional(),
  })
  .refine(
    (data) =>
      data.scope.people.every((item) => {
        if (item.role === "tester")
          return item.uid === data.participants.testerUid;
        if (item.role === "fixer")
          return item.uid === data.participants.fixerUid;
        if (item.role === "acceptor")
          return item.uid === data.participants.acceptorUid;
        return true;
      }),
    { message: "授权范围人员须与参与人一致" },
  );
export type RelayWebPropose = z.infer<typeof relayWebPropose>;

// Web actions: own consent (optionally a proposer scope change), own reject,
// proposer revoke / resume / escalate-to-human. No pause/result/stop here:
// those stay device ops or are derived by the deterministic consumer.
export const relayWebAction = z.discriminatedUnion("action", [
  z.strictObject({
    requestId: relayRequestId,
    expectedVersion: z.int().min(1).max(maxInt),
    action: z.literal("consent"),
    scope: relayScopeSchema.optional(),
  }),
  z.strictObject({
    requestId: relayRequestId,
    expectedVersion: z.int().min(1).max(maxInt),
    action: z.literal("reject"),
  }),
  z.strictObject({
    requestId: relayRequestId,
    expectedVersion: z.int().min(1).max(maxInt),
    action: z.literal("revoke"),
  }),
  z.strictObject({
    requestId: relayRequestId,
    expectedVersion: z.int().min(1).max(maxInt),
    action: z.literal("resume"),
  }),
  z.strictObject({
    requestId: relayRequestId,
    expectedVersion: z.int().min(1).max(maxInt),
    action: z.literal("escalate"),
  }),
]);
export type RelayWebAction = z.infer<typeof relayWebAction>;

export type RelayCommand =
  RelayPropose | RelayConfirm | RelayResult | RelayControl | RelayGet;

// ---------- Canonical scope, widening and readiness ----------

export type RelayDigestContext = {
  scope: RelayScope;
  participants: RelayParticipants;
  goal: string;
  acceptance: string;
  inputArtifactId: string;
  inputArtifactVersion: number;
};

// Deterministic canonical text of a scope: fixed key order, people and devices
// sorted by role, steps kept in their declared order (they are a sequence).
export function relayScopeCanonical(scope: RelayScope): string {
  const people = [...scope.people]
    .map((item) => ({ role: item.role, uid: item.uid }))
    .sort((a, b) => (a.role < b.role ? -1 : a.role > b.role ? 1 : 0));
  const devices = [...(scope.devices ?? [])]
    .map((item) => ({ deviceId: item.deviceId, role: item.role }))
    .sort((a, b) => (a.role < b.role ? -1 : a.role > b.role ? 1 : 0));
  const steps = scope.steps.map((step) => ({
    artifactRef: step.artifactRef ?? null,
    id: step.id,
    label: step.label,
    ownerRole: step.ownerRole ?? null,
  }));
  return JSON.stringify({
    deadlineMs: scope.deadlineMs,
    devices,
    people,
    steps,
  });
}

// One party's scope view: the whole scope except that device commitments of
// other roles stay private to those roles.
export function relayScopeDigestInput(
  context: RelayDigestContext,
  role: RelayPartyRole,
): string {
  const scoped: RelayScope = {
    ...context.scope,
    devices: (context.scope.devices ?? []).filter((item) => item.role === role),
  };
  return JSON.stringify({
    acceptance: context.acceptance,
    goal: context.goal,
    inputArtifactId: context.inputArtifactId,
    inputArtifactVersion: context.inputArtifactVersion,
    participants: {
      acceptorUid: context.participants.acceptorUid,
      fixerUid: context.participants.fixerUid,
      proposerUid: context.participants.proposerUid,
      testerUid: context.participants.testerUid,
    },
    role,
    scope: relayScopeCanonical(scoped),
  });
}

export const relayWidenReasons = [
  "people",
  "devices",
  "deadline",
  "steps",
  "goal",
  "acceptance",
  "input",
] as const;
export type RelayWidenReason = (typeof relayWidenReasons)[number];

export type RelayWidenInput = {
  scope: RelayScope;
  goal?: string;
  acceptance?: string;
  inputArtifactId?: string;
  inputArtifactVersion?: number;
};

export type RelayWidenResult = {
  widened: boolean;
  reasons: RelayWidenReason[];
  affected: RelayPartyRole[];
};

function sameStep(a: RelayStep, b: RelayStep): boolean {
  return (
    a.id === b.id &&
    a.label === b.label &&
    (a.ownerRole ?? null) === (b.ownerRole ?? null) &&
    (a.artifactRef ?? null) === (b.artifactRef ?? null)
  );
}

// Scope change verdict. Adding or replacing people, adding or replacing a
// device, moving the deadline later, adding a step or changing a step's
// id/label/ownerRole/artifactRef, or changing goal/acceptance/input widens the
// authorised scope and needs the affected parties to confirm again. Narrowing
// (earlier deadline, removed step/device, narrower step label) or an unchanged
// scope needs no new consent.
export function scopeWidens(
  prev: RelayWidenInput,
  next: RelayWidenInput,
): RelayWidenResult {
  const reasons: RelayWidenReason[] = [];
  const affected = new Set<RelayPartyRole>();
  const all = (): void => {
    for (const role of relayPartyRoles) affected.add(role);
  };
  const prevPeople = new Map(
    prev.scope.people.map((item) => [item.role, item.uid]),
  );
  const nextPeople = new Map(
    next.scope.people.map((item) => [item.role, item.uid]),
  );
  let peopleChanged = false;
  for (const role of relayPartyRoles) {
    const before = prevPeople.get(role);
    const after = nextPeople.get(role);
    if (after === undefined) continue;
    if (before === undefined || before !== after) peopleChanged = true;
  }
  if (peopleChanged) {
    reasons.push("people");
    all();
  }
  const prevDevices = new Map(
    (prev.scope.devices ?? []).map((item) => [item.role, item.deviceId]),
  );
  const nextDevices = new Map(
    (next.scope.devices ?? []).map((item) => [item.role, item.deviceId]),
  );
  for (const role of relayPartyRoles) {
    const before = prevDevices.get(role);
    const after = nextDevices.get(role);
    if (after === undefined) continue;
    if (before === undefined || before !== after) {
      if (!reasons.includes("devices")) reasons.push("devices");
      affected.add(role);
    }
  }
  if (next.scope.deadlineMs > prev.scope.deadlineMs) {
    reasons.push("deadline");
    all();
  }
  let stepsWidened = false;
  const prevById = new Map(prev.scope.steps.map((step) => [step.id, step]));
  let cursor = -1;
  for (const step of next.scope.steps) {
    const before = prevById.get(step.id);
    if (!before) {
      stepsWidened = true;
      break;
    }
    if (!sameStep(before, step)) {
      stepsWidened = true;
      break;
    }
    const index = prev.scope.steps.findIndex((item) => item.id === step.id);
    if (index < cursor) {
      stepsWidened = true;
      break;
    }
    cursor = index;
  }
  if (stepsWidened) {
    reasons.push("steps");
    all();
  }
  if (
    prev.goal !== undefined &&
    next.goal !== undefined &&
    prev.goal !== next.goal
  ) {
    reasons.push("goal");
    all();
  }
  if (
    prev.acceptance !== undefined &&
    next.acceptance !== undefined &&
    prev.acceptance !== next.acceptance
  ) {
    reasons.push("acceptance");
    all();
  }
  if (
    (prev.inputArtifactId !== undefined &&
      next.inputArtifactId !== undefined &&
      prev.inputArtifactId !== next.inputArtifactId) ||
    (prev.inputArtifactVersion !== undefined &&
      next.inputArtifactVersion !== undefined &&
      prev.inputArtifactVersion !== next.inputArtifactVersion)
  ) {
    reasons.push("input");
    all();
  }
  return {
    widened: reasons.length > 0,
    reasons,
    affected: relayPartyRoles.filter((role) => affected.has(role)),
  };
}

export type RelayParty = {
  role: RelayPartyRole;
  uid: string;
  state: RelayPartyState;
  consent: boolean;
  scopeDigest?: string;
};

// Ready to leave pending_consent when every role's own party row is confirmed
// with the digest of its current scope view.
export function relayReady(
  context: RelayDigestContext,
  parties: readonly RelayParty[],
  digest: (input: string) => string,
): boolean {
  for (const role of relayPartyRoles) {
    const party = parties.find((item) => item.role === role);
    if (!party || party.state !== "confirmed" || !party.consent) return false;
    if (party.scopeDigest !== digest(relayScopeDigestInput(context, role)))
      return false;
  }
  return true;
}

// ---------- Block reason mapping (no attempt is consumed) ----------

export type RelayBlockSource = {
  result?: string | null;
  taskBlockedReason?: string | null;
  leaseEndReason?: string | null;
};

// Maps T04 lease / T01 task outcomes onto the four relay block reasons. Any
// unknown value falls into `disconnected` (documented fallback).
export function relayBlockReasonFrom(
  source: RelayBlockSource,
): RelayBlockReason {
  if (source.result === "environment_failed") return "environment_failed";
  const candidate = source.taskBlockedReason ?? source.leaseEndReason ?? null;
  switch (candidate) {
    case "stopped":
      return "environment_failed";
    case "lease_expired":
    case "device_disconnected":
    case "disconnected":
      return "disconnected";
    case "revoked":
    case "permission_changed":
      return "unauthorized";
    case "artifact_changed":
    case "dependency":
      return "version_mismatch";
    default:
      return "disconnected";
  }
}

// ---------- State machine (single source of truth relayTransitions) --------

export type RelayTransition = {
  event: RelayEventType;
  from: readonly RelayPhase[];
  to: RelayPhase | "same" | "from";
};

export const relayTransitions: readonly RelayTransition[] = [
  { event: "consent_complete", from: ["pending_consent"], to: "check" },
  {
    event: "round_task_claimed",
    from: ["check", "fix", "retest"],
    to: "same",
  },
  { event: "round_submitted", from: ["check", "fix", "retest"], to: "same" },
  {
    event: "round_delivery_returned",
    from: ["check", "fix", "retest"],
    to: "same",
  },
  {
    event: "round_delivery_approved",
    from: ["check", "fix", "retest"],
    to: "same",
  },
  { event: "result_passed", from: ["check", "retest"], to: "passed" },
  {
    event: "result_not_reproduced",
    from: ["check", "retest"],
    to: "not_reproduced",
  },
  { event: "result_defect_confirmed", from: ["check"], to: "fix" },
  { event: "result_failed", from: ["retest"], to: "fix" },
  {
    event: "limit_reached",
    from: ["check", "fix", "retest"],
    to: "limit_reached",
  },
  { event: "blocked", from: ["check", "fix", "retest"], to: "blocked" },
  { event: "resume_from_block", from: ["blocked"], to: "from" },
  {
    event: "pause",
    from: ["pending_consent", "check", "fix", "retest", "blocked"],
    to: "paused",
  },
  { event: "resume", from: ["paused"], to: "from" },
  {
    event: "stop",
    from: ["pending_consent", "check", "fix", "retest", "paused", "blocked"],
    to: "stopped",
  },
  {
    event: "expired",
    from: ["pending_consent", "check", "fix", "retest", "paused", "blocked"],
    to: "stopped",
  },
];

export type RelayEvent =
  | { type: "consent_complete" }
  | { type: "round_task_claimed" }
  | { type: "round_submitted" }
  | { type: "round_delivery_returned" }
  | { type: "round_delivery_approved" }
  | { type: "result_passed" }
  | { type: "result_not_reproduced" }
  | { type: "result_defect_confirmed" }
  | { type: "result_failed" }
  | { type: "limit_reached" }
  | { type: "blocked"; reason: RelayBlockReason }
  | { type: "resume_from_block" }
  | { type: "pause" }
  | { type: "resume" }
  | { type: "stop" }
  | { type: "expired" };

export type RelayState = {
  phase: RelayPhase;
  attempt: number;
  limit: number;
  blockReason?: RelayBlockReason;
  blockedFrom?: RelayActivePhase;
  pausedFrom?: RelayPhase;
  consentFrom?: RelayActivePhase;
  roundCount: number;
};

export type RelayNext = {
  phase: RelayPhase;
  attempt: number;
  blockReason?: RelayBlockReason;
  blockedFrom?: RelayActivePhase;
  pausedFrom?: RelayPhase;
  consentFrom?: RelayActivePhase;
  createRound?: { kind: RelayRoundKind; attemptNo: number };
  closeRound?: boolean;
  roundOutcome?: RelayRoundOutcome;
  delivery?: "delivered" | "returned";
};

export type RelayAdvanceResult = {
  ok: boolean;
  code: RoomRelayCode;
  next?: RelayNext;
};

function activePhase(phase: RelayPhase): RelayActivePhase | undefined {
  return phase === "check" || phase === "fix" || phase === "retest"
    ? phase
    : undefined;
}

// Deterministic, clock-free advance. Legality comes from relayTransitions;
// a repair round is created (and attempt incremented) only when moving into
// `fix` from a confirmed defect or a failed retest, never from the initial
// check and never past `limit` (<= 2 enforced by schema, DB CHECK and here).
export function relayAdvance(
  state: RelayState,
  event: RelayEvent,
): RelayAdvanceResult {
  const row = relayTransitions.find((item) => item.event === event.type);
  if (!row) return { ok: false, code: "invalid_transition" };
  if (!row.from.includes(state.phase))
    return { ok: false, code: "invalid_transition" };
  const base = { attempt: state.attempt };
  switch (event.type) {
    case "consent_complete": {
      const phase = state.consentFrom ?? "check";
      return {
        ok: true,
        code: "ok",
        next: {
          ...base,
          phase,
          ...(state.roundCount === 0
            ? { createRound: { kind: "check" as const, attemptNo: 0 } }
            : {}),
        },
      };
    }
    case "round_task_claimed":
    case "round_submitted":
      return { ok: true, code: "ok", next: { ...base, phase: state.phase } };
    case "round_delivery_returned":
      return {
        ok: true,
        code: "ok",
        next: { ...base, phase: state.phase, delivery: "returned" },
      };
    case "round_delivery_approved": {
      if (state.phase === "fix")
        return {
          ok: true,
          code: "ok",
          next: {
            ...base,
            phase: "retest",
            createRound: { kind: "retest" as const, attemptNo: state.attempt },
            delivery: "delivered",
          },
        };
      return {
        ok: true,
        code: "ok",
        next: { ...base, phase: state.phase, delivery: "delivered" },
      };
    }
    case "result_passed":
      return {
        ok: true,
        code: "ok",
        next: {
          ...base,
          phase: "passed",
          closeRound: true,
          roundOutcome: "passed",
        },
      };
    case "result_not_reproduced":
      return {
        ok: true,
        code: "ok",
        next: {
          ...base,
          phase: "not_reproduced",
          closeRound: true,
          roundOutcome: "not_reproduced",
        },
      };
    case "result_defect_confirmed": {
      if (state.attempt >= state.limit)
        return {
          ok: true,
          code: "ok",
          next: {
            ...base,
            phase: "limit_reached",
            closeRound: true,
            roundOutcome: "defect_confirmed",
          },
        };
      const attempt = state.attempt + 1;
      return {
        ok: true,
        code: "ok",
        next: {
          attempt,
          phase: "fix",
          closeRound: true,
          roundOutcome: "defect_confirmed",
          createRound: { kind: "fix" as const, attemptNo: attempt },
        },
      };
    }
    case "result_failed": {
      if (state.attempt >= state.limit)
        return {
          ok: true,
          code: "ok",
          next: {
            ...base,
            phase: "limit_reached",
            closeRound: true,
            roundOutcome: "failed",
          },
        };
      const attempt = state.attempt + 1;
      return {
        ok: true,
        code: "ok",
        next: {
          attempt,
          phase: "fix",
          closeRound: true,
          roundOutcome: "failed",
          createRound: { kind: "fix" as const, attemptNo: attempt },
        },
      };
    }
    case "limit_reached":
      return {
        ok: true,
        code: "ok",
        next: { ...base, phase: "limit_reached", closeRound: true },
      };
    case "blocked": {
      const from = activePhase(state.phase);
      if (!from) return { ok: false, code: "invalid_transition" };
      return {
        ok: true,
        code: "ok",
        next: {
          ...base,
          phase: "blocked",
          blockedFrom: from,
          blockReason: event.reason,
        },
      };
    }
    case "resume_from_block": {
      if (!state.blockedFrom) return { ok: false, code: "invalid_transition" };
      return {
        ok: true,
        code: "ok",
        next: { ...base, phase: state.blockedFrom },
      };
    }
    case "pause": {
      if (state.phase === "paused")
        return { ok: false, code: "invalid_transition" };
      return {
        ok: true,
        code: "ok",
        next: { ...base, phase: "paused", pausedFrom: state.phase },
      };
    }
    case "resume": {
      if (!state.pausedFrom) return { ok: false, code: "invalid_transition" };
      return {
        ok: true,
        code: "ok",
        next: { ...base, phase: state.pausedFrom },
      };
    }
    case "stop":
    case "expired":
      return {
        ok: true,
        code: "ok",
        next: { ...base, phase: "stopped" },
      };
  }
  return { ok: false, code: "invalid_transition" };
}

// ---------- Report summary (C02 consumes only this) -------------------------

export type RelaySummaryInput = {
  phase: RelayPhase;
  attempt: number;
  limit: number;
  blockReason?: RelayBlockReason;
};

export type RelaySummaryRoundInput = {
  roundNo: number;
  kind: RelayRoundKind;
  attemptNo: number;
  outcome?: RelayRoundOutcome;
};

export type RelayReportSummaryPayload = {
  heading: string;
  bullets?: string[];
  evidenceEventIds?: string[];
};

export type RelayReportSummary = {
  phase: RelayReportPhase;
  terminalBasis?: RelayReportTerminalBasis;
  summary: RelayReportSummaryPayload;
};

// Same shape and bounds as the C02 report summary (heading 1–120 code points,
// up to 6 bullets of 1–280, up to 6 uuid evidence ids). No handoff text, ref,
// uid, device or draft ever enters it.
export const relaySummarySchema = z.strictObject({
  heading: text("摘要标题", 120),
  bullets: z.array(text("摘要条目", 280)).max(6).optional(),
  evidenceEventIds: z.array(z.uuid()).max(6).optional(),
});

const relayUuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function relaySummaryPhase(input: RelaySummaryInput): {
  phase: RelayReportPhase;
  terminalBasis?: RelayReportTerminalBasis;
} {
  switch (input.phase) {
    case "passed":
      return { phase: "terminal", terminalBasis: "result" };
    case "not_reproduced":
      return { phase: "terminal", terminalBasis: "not_reproduced" };
    case "limit_reached":
    case "stopped":
      return { phase: "terminal", terminalBasis: "failed" };
    case "blocked":
      return { phase: "blocked" };
    default:
      return { phase: "progress" };
  }
}

// One function for passed and failed alike: the only difference is the
// terminalBasis returned by relaySummaryPhase; C02 applies the same publish
// rule to both.
export function relaySummary(
  relay: RelaySummaryInput,
  rounds: readonly RelaySummaryRoundInput[],
  evidenceEventIds: readonly string[] = [],
): RelayReportSummary {
  const { phase, terminalBasis } = relaySummaryPhase(relay);
  const attempt = Math.max(0, Math.trunc(relay.attempt));
  const limit = Math.min(
    RELAY_MAX_LIMIT,
    Math.max(RELAY_MIN_LIMIT, relay.limit),
  );
  const passed = rounds.filter((round) => round.outcome === "passed").length;
  const failed = rounds.filter(
    (round) =>
      round.outcome === "defect_confirmed" || round.outcome === "failed",
  ).length;
  let heading: string;
  switch (relay.phase) {
    case "passed":
      heading = "接力结果：已通过（修复 " + attempt + " 次）";
      break;
    case "not_reproduced":
      heading = "接力结论：未复现（修复 " + attempt + " 次）";
      break;
    case "limit_reached":
      heading = "接力结论：已达修复上限（" + attempt + "/" + limit + " 次）";
      break;
    case "stopped":
      heading = "接力结论：已停止（修复 " + attempt + " 次）";
      break;
    case "blocked":
      heading =
        "接力进展：已阻塞（" +
        relayBlockReasonLabels[relay.blockReason ?? "disconnected"] +
        "）";
      break;
    case "paused":
      heading = "接力进展：已暂停（已修复 " + attempt + "/" + limit + " 次）";
      break;
    default:
      heading =
        "接力进展：" +
        relayPhaseLabels[relay.phase] +
        "（已修复 " +
        attempt +
        "/" +
        limit +
        " 次）";
      break;
  }
  const bullets: string[] = [];
  bullets.push("阶段：" + relayPhaseLabels[relay.phase]);
  if (rounds.length) {
    const ordered = [...rounds]
      .sort((a, b) => a.roundNo - b.roundNo)
      .slice(0, 6);
    bullets.push(
      "轮次：" +
        ordered
          .map((round) => relayRoundName(round.kind, round.attemptNo))
          .join("、"),
    );
  }
  bullets.push("已修复：" + attempt + "/" + limit + " 次");
  bullets.push("通过 " + passed + " ／ 未通过 " + failed);
  if (relay.phase === "pending_consent")
    bullets.push("需各方本人确认：" + relayRoleLabels.proposer + "提议");
  if (relay.phase === "blocked")
    bullets.push(
      "阻塞原因：" +
        relayBlockReasonLabels[relay.blockReason ?? "disconnected"] +
        "，不扣修复次数",
    );
  if (relay.phase === "limit_reached")
    bullets.push("需" + relayRoleLabels.proposer + "决定是否重新确认新任务");
  const evidence = [
    ...new Set(
      evidenceEventIds.filter((id) => relayUuidPattern.test(String(id))),
    ),
  ].slice(0, 6);
  const payload = relaySummarySchema.parse({
    heading,
    bullets: bullets.slice(0, 6),
    ...(evidence.length ? { evidenceEventIds: evidence } : {}),
  });
  return {
    phase,
    ...(terminalBasis !== undefined ? { terminalBasis } : {}),
    summary: payload,
  };
}

// ---------- Read-only projection ----------

export type RelayRound = {
  roundNo: number;
  kind: RelayRoundKind;
  attemptNo: number;
  taskId: string;
  inputArtifactId: string;
  inputArtifactVersion: number;
  deliveryState: RelayDeliveryState;
  deliveredArtifactId?: string;
  deliveredArtifactVersion?: number;
  deliveredAtMs?: number;
  verificationBasis?: string;
  outcome?: RelayRoundOutcome;
  responsibleUid?: string;
  closedAtMs?: number;
  createdAtMs: number;
};

export type Relay = {
  relayId: string;
  roomId: string;
  topicId: string;
  sourceSeq: number;
  goal: string;
  acceptance: string;
  scope: RelayScope;
  participants: RelayParticipants;
  inputArtifactId: string;
  inputArtifactVersion: number;
  limit: number;
  attempt: number;
  phase: RelayPhase;
  blockReason?: RelayBlockReason;
  blockedFrom?: RelayActivePhase;
  pausedFrom?: RelayPhase;
  reportId?: string;
  version: number;
};

export type RelayView = Relay & {
  parties: RelayParty[];
  rounds: RelayRound[];
  responsibleRole: RelayPartyRole;
  responsibleUid: string;
  summary: RelayReportSummary;
  createdAtMs: number;
  updatedAtMs: number;
};

// Projection whitelist. Nothing outside this set may appear in a relay read.
export const relayViewKeys = [
  "relayId",
  "roomId",
  "topicId",
  "sourceSeq",
  "goal",
  "acceptance",
  "scope",
  "participants",
  "inputArtifactId",
  "inputArtifactVersion",
  "limit",
  "attempt",
  "phase",
  "blockReason",
  "blockedFrom",
  "pausedFrom",
  "reportId",
  "version",
  "parties",
  "rounds",
  "responsibleRole",
  "responsibleUid",
  "summary",
  "createdAtMs",
  "updatedAtMs",
] as const;

// Who the relay currently points at: the proposer at the repair limit and for
// an unconfirmed proposal, the round executor while a stage is running or
// blocked, and the acceptor once a conclusion is recorded.
export function relayResponsible(relay: Relay): {
  role: RelayPartyRole;
  uid: string;
} {
  if (relay.phase === "limit_reached")
    return { role: "proposer", uid: relay.participants.proposerUid };
  if (
    relay.phase === "passed" ||
    relay.phase === "not_reproduced" ||
    relay.phase === "stopped"
  )
    return { role: "acceptor", uid: relay.participants.acceptorUid };
  const stage =
    relay.phase === "blocked" ? (relay.blockedFrom ?? "check") : relay.phase;
  if (stage === "fix")
    return { role: "fixer", uid: relay.participants.fixerUid };
  if (stage === "check" || stage === "retest")
    return { role: "tester", uid: relay.participants.testerUid };
  return { role: "proposer", uid: relay.participants.proposerUid };
}

export type RoomRelayResult = {
  code: RoomRelayCode;
  replayed?: boolean;
  relayId?: string;
  relay?: RelayView;
  relays?: RelayView[];
  affected?: RelayPartyRole[];
  field?: string;
  reason?: string;
  // D03: manual task created by escalate-to-human (never a third relay round).
  taskId?: string;
};

// Strict view schema used by tests and fixtures: optional keys are omitted
// when absent, unknown keys are rejected.
export const relayRoundSchema = z.strictObject({
  roundNo: z.int().min(1),
  kind: z.enum(relayRoundKinds),
  attemptNo: z.int().min(0),
  taskId: z.uuid(),
  inputArtifactId: z.uuid(),
  inputArtifactVersion: z.int().min(1),
  deliveryState: z.enum(relayDeliveryStates),
  deliveredArtifactId: z.uuid().optional(),
  deliveredArtifactVersion: z.int().min(1).optional(),
  deliveredAtMs: z.int().min(0).optional(),
  verificationBasis: z.string().optional(),
  outcome: z.enum(relayRoundOutcomes).optional(),
  responsibleUid: z.string().optional(),
  closedAtMs: z.int().min(0).optional(),
  createdAtMs: z.int().min(0),
});

export const relayPartySchema = z.strictObject({
  role: z.enum(relayPartyRoles),
  uid: z.string().min(1),
  state: z.enum(relayPartyStates),
  consent: z.boolean(),
  scopeDigest: z.string().optional(),
});

export const relayViewSchema = z.strictObject({
  relayId: z.uuid(),
  roomId: z.uuid(),
  topicId: z.uuid(),
  sourceSeq: z.int().min(1),
  goal: z.string().min(1),
  acceptance: z.string().min(1),
  scope: relayScopeSchema,
  participants: z.strictObject({
    proposerUid: z.string().min(1),
    testerUid: z.string().min(1),
    fixerUid: z.string().min(1),
    acceptorUid: z.string().min(1),
  }),
  inputArtifactId: z.uuid(),
  inputArtifactVersion: z.int().min(1),
  limit: z.int().min(RELAY_MIN_LIMIT).max(RELAY_MAX_LIMIT),
  attempt: z.int().min(0).max(RELAY_MAX_LIMIT),
  phase: z.enum(relayPhases),
  blockReason: z.enum(relayBlockReasons).optional(),
  blockedFrom: z.enum(relayActivePhases).optional(),
  pausedFrom: z.enum(relayPhases).optional(),
  reportId: z.string().optional(),
  version: z.int().min(1),
  parties: z.array(relayPartySchema),
  rounds: z.array(relayRoundSchema),
  responsibleRole: z.enum(relayPartyRoles),
  responsibleUid: z.string().min(1),
  summary: z.strictObject({
    phase: z.enum(relayReportPhases),
    terminalBasis: z.enum(relayReportTerminalBases).optional(),
    summary: relaySummarySchema,
  }),
  createdAtMs: z.int().min(0),
  updatedAtMs: z.int().min(0),
});
