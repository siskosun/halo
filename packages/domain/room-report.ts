import { z } from "zod";
import { outboundAllowed } from "./room-sync.ts";

// C01 (#160): report conventions and the single policy decision.
// Pure functions and schemas only; no database, no network, time is injected
// by the caller. Every entry (web route, device RPC, future C02 submission
// re-check, C04/B07 natural language entries, CTRL append/replace) calls
// decideReport so the transfer rules never drift into a second copy.
//
// Local contract choices not frozen by the Issue:
// - audience order self < room < group (visibility / outbound width);
// - mode order off < review < final < milestone < live (auto outbound
//   strength); default is review, any missing/invalid value falls back to it;
// - trigger order manual < on_result < on_milestone < on_progress; only
//   storage + widening checks, actual firing belongs to C02;
// - a report only stores its own state (active / frozen / expired); room,
//   job, outbox, request and turn work states are never read or written;
// - the room policy cap reuses W05's outboundAllowed(policy, "summary"): true
//   (full / digest) allows 'group', anything else (notice, unknown, future)
//   caps at 'room'. Only narrows, never widens, never copies the matrix.

export const reportAudiences = ["self", "room", "group"] as const;
export type ReportAudience = (typeof reportAudiences)[number];
export const reportAudience = z.enum(reportAudiences);

export const reportModes = [
  "off",
  "review",
  "final",
  "milestone",
  "live",
] as const;
export type ReportMode = (typeof reportModes)[number];
export const reportMode = z.enum(reportModes);

export const reportTriggers = [
  "manual",
  "on_result",
  "on_milestone",
  "on_progress",
] as const;
export type ReportTrigger = (typeof reportTriggers)[number];
export const reportTrigger = z.enum(reportTriggers);

export const reportStates = ["active", "frozen", "expired"] as const;
export type ReportState = (typeof reportStates)[number];

export const reportOutbounds = [
  "allowed",
  "review",
  "stopped",
  "frozen",
  "expired",
] as const;
export type ReportOutbound = (typeof reportOutbounds)[number];

export const reportSources = [
  "web",
  "device",
  "control",
  "material",
  "quote",
  "other_person",
  "model_output",
] as const;
export type ReportSource = (typeof reportSources)[number];

export const reportOutcomes = [
  "allow",
  "require_review",
  "stop",
  "freeze",
  "require_confirm",
  "reject_stale",
  "reject_expired",
  "reject_unauthorized",
  "reject_conflict",
] as const;
export type ReportOutcome = (typeof reportOutcomes)[number];

export const reportInstructionKinds = [
  "negate",
  "replace_require_review",
  "require_review",
  "widen",
  "ambiguous",
  "none",
  "unauthorized",
] as const;
export type ReportInstructionKind = (typeof reportInstructionKinds)[number];

export const reportPendingKinds = ["widen_auto", "ambiguous_text"] as const;
export type ReportPendingKind = (typeof reportPendingKinds)[number];

export const reportPendingCloseStates = [
  "confirmed",
  "withdrawn",
  "expired",
  "stale",
  "superseded",
] as const;
export type ReportPendingCloseState = (typeof reportPendingCloseStates)[number];

// Seconds a pending confirmation stays valid unless the report's own
// effective expiry comes sooner. Deterministic for the pure function because
// nowMs is injected.
export const REPORT_CONFIRM_TTL_MS = 15 * 60000;

export function isTrustedReportSource(source: ReportSource): boolean {
  return source === "web" || source === "device" || source === "control";
}

export function audienceRank(audience: ReportAudience): number {
  return audience === "self" ? 1 : audience === "room" ? 2 : 3;
}

export function modeRank(mode: ReportMode): number {
  return mode === "off"
    ? 0
    : mode === "review"
      ? 1
      : mode === "final"
        ? 2
        : mode === "milestone"
          ? 3
          : 4;
}

export function triggerRank(trigger: ReportTrigger): number {
  return trigger === "manual"
    ? 0
    : trigger === "on_result"
      ? 1
      : trigger === "on_milestone"
        ? 2
        : 3;
}

// Which triggers may be combined with which mode. Off / review accept any
// trigger (they never auto-send); final only on result or manual; milestone
// adds the milestone trigger; live accepts every trigger. Illegal
// combinations are rejected on input and make a widening plan unconfirmable.
const legalTriggers: Record<ReportMode, readonly ReportTrigger[]> = {
  off: ["manual", "on_result", "on_milestone", "on_progress"],
  review: ["manual", "on_result", "on_milestone", "on_progress"],
  final: ["manual", "on_result"],
  milestone: ["manual", "on_result", "on_milestone"],
  live: ["manual", "on_result", "on_milestone", "on_progress"],
};

export function triggerLegal(
  mode: ReportMode,
  trigger: ReportTrigger,
): boolean {
  return legalTriggers[mode].includes(trigger);
}

export function narrowerAudience(
  a: ReportAudience,
  b: ReportAudience,
): ReportAudience {
  return audienceRank(a) <= audienceRank(b) ? a : b;
}

// ---------- Schemas ----------

export const reportRequestId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const reportConsent = z.literal(true);
export const reportExpiry = z.int().min(1).max(Number.MAX_SAFE_INTEGER);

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

// Local opaque work reference: 1–128 of [A-Za-z0-9_.:-], never parsed, never
// public, never returned to anyone but the owner.
export const reportWorkRef = z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/);

// Optional task association before T01: opaque text 1–128 code points.
export const reportTaskId = z.string().refine(
  (value) => {
    if (value.includes("\0")) return false;
    const length = codePointCount(value);
    return length >= 1 && length <= 128 && codePointCount(value.trim()) >= 1;
  },
  {
    message:
      "任务标识须为 1–128 个 Unicode 码点，trim 后非空，禁止 NUL 与孤立代理码",
  },
);

// Owner instruction text: 1–800 code points, trimmed non-empty, no NUL and
// no lone surrogates.
export const reportInstructionText = z.string().refine(
  (value) => {
    if (value.includes("\0")) return false;
    const length = codePointCount(value);
    return length >= 1 && length <= 800 && codePointCount(value.trim()) >= 1;
  },
  {
    message:
      "指令须为 1–800 个 Unicode 码点，trim 后非空，禁止 NUL 与孤立代理码",
  },
);

const expectedVersion = z.int().min(1);

export const reportCreate = z.strictObject({
  requestId: reportRequestId,
  expectedVersion,
  topicId: z.uuid(),
  agentId: z.uuid().optional(),
  taskId: reportTaskId.optional(),
  workRef: reportWorkRef.optional(),
  audience: reportAudience,
  mode: reportMode.default("review"),
  trigger: reportTrigger.default("on_result"),
  expiresAtMs: reportExpiry,
  taskExpiresAtMs: reportExpiry.optional(),
  authors: z.array(z.string().min(1).max(256)).max(18).optional(),
  consent: reportConsent,
});
export type ReportCreate = z.infer<typeof reportCreate>;

export const reportStopAction = z.strictObject({
  action: z.literal("stop"),
  requestId: reportRequestId,
  expectedVersion: expectedVersion.optional(),
});
export const reportUpdateAction = z.strictObject({
  action: z.literal("update"),
  requestId: reportRequestId,
  expectedVersion,
  mode: reportMode.optional(),
  audience: reportAudience.optional(),
  trigger: reportTrigger.optional(),
  expiresAtMs: reportExpiry.optional(),
  taskExpiresAtMs: reportExpiry.optional(),
  consent: reportConsent.optional(),
});
export const reportInstructionAction = z.strictObject({
  action: z.literal("instruction"),
  requestId: reportRequestId,
  expectedVersion,
  text: reportInstructionText,
});
export const reportConfirmAction = z.strictObject({
  action: z.literal("confirm"),
  requestId: reportRequestId,
  expectedVersion,
  planId: z.uuid(),
  consent: reportConsent,
});
export const reportWithdrawAction = z.strictObject({
  action: z.literal("withdraw"),
  requestId: reportRequestId,
  expectedVersion: expectedVersion.optional(),
  planId: z.uuid().optional(),
});
export const reportAuthorConsentAction = z.strictObject({
  action: z.literal("author_consent"),
  requestId: reportRequestId,
  expectedVersion,
  maxAudience: reportAudience,
});
export const reportAuthorRevokeAction = z.strictObject({
  action: z.literal("author_revoke"),
  requestId: reportRequestId,
  expectedVersion: expectedVersion.optional(),
});

export const reportAct = z.discriminatedUnion("action", [
  reportStopAction,
  reportUpdateAction,
  reportInstructionAction,
  reportConfirmAction,
  reportWithdrawAction,
  reportAuthorConsentAction,
  reportAuthorRevokeAction,
]);
export type ReportAct = z.infer<typeof reportAct>;

export const reportListQuery = z.strictObject({
  topicId: z.uuid().optional(),
});

// HTTP status for a business result code: accepted states answer 200, invalid
// input 400, every business rejection 409.
const acceptedCodes = new Set([
  "ok",
  "stopped",
  "review_required",
  "replace_review",
  "frozen",
  "confirm_required",
  "confirmed",
  "withdrawn",
  "revoked",
]);
export function reportCodeStatus(code: string): 200 | 400 | 409 {
  if (acceptedCodes.has(code)) return 200;
  if (code === "invalid") return 400;
  return 409;
}

// ---------- Instruction classifier ----------

const deferMarkers = [
  "先不发",
  "暂不发",
  "暂时不发",
  "先别发",
  "先不要发",
  "暂时不要发",
  "先不用发",
  "暂不要发",
];

const negateMarkers = [
  "严禁发群",
  "禁止发群",
  "不得发群",
  "不要发群",
  "别发群",
  "不许发群",
  "不准发群",
  "停止发群",
  "取消发群",
  "不发群",
  "不要发到群",
  "别发到群",
  "严禁发到群",
  "不得发到群",
  "停止自动发群",
  "停止发到群",
  "不要自动发",
  "停止外发",
  "禁止外发",
  "不得外发",
  "不要发出去",
  "不要发到飞书",
  "停止发到飞书",
  "取消发到群",
  "不发到群",
  "别再发群",
];

const reviewMarkers = [
  "先给我确认",
  "先让我确认",
  "先给我审核",
  "先让我审核",
  "先给我看",
  "让我先审",
  "先审后发",
  "先审核",
  "先确认",
  "先审",
  "发群前让我审核",
  "发群前先让我审核",
  "发群前给我审核",
  "发群前先审核",
  "发群前让我确认",
  "发群前先确认",
  "发群前给我看",
  "发之前让我确认",
  "发之前先让我确认",
  "给我审核",
  "让我审核",
  "给我确认",
  "让我确认",
];

const groupNoSendMarkers = [
  "群里先不发",
  "群里先别发",
  "群先不发",
  "群先别发",
  "群里暂不发",
  "群暂不发",
  "群里先不要发",
  "群里不发",
  "群不发",
  "先不发群",
  "暂不发群",
  "不要发群",
  "别发群",
  "不许发群",
  "不准发群",
  "严禁发群",
  "不发群",
];

const widenMarkers = [
  "可以直接发群",
  "直接发群",
  "不用审核直接发",
  "不需要审核直接发",
  "免审核",
  "自动发到群",
  "自动发群",
  "自动发到飞书",
  "可以自动发",
  "直接发到群",
  "直接自动发",
  "直接发飞书",
  "直接发到飞书",
  "放开到群",
  "扩大到群",
  "放宽到群",
  "以后直接发",
  "自动发出去",
  "自动外发",
  "可以发群",
  "允许发群",
  "直接发",
];

const intentKeywords = [
  "群",
  "汇报",
  "报告",
  "审核",
  "确认",
  "自动",
  "外发",
  "同步到",
  "飞书",
];

function containsAny(text: string, markers: readonly string[]): boolean {
  return markers.some((marker) => text.includes(marker));
}

function normalizeInstruction(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(补充|替换为|替换|修改为|更正为)\s*[:：]\s*/u, "")
    .trim();
}

export type ReportInstruction = {
  kind: ReportInstructionKind;
  source: ReportSource;
  normalized: string;
  intent: boolean;
};

// Exact phrases only. Untrusted sources (material / quote / other_person /
// model_output) are always 'unauthorized': they never authorize and never
// widen. An unrecognised trusted text that still mentions a report intent
// keyword is 'ambiguous' (fail-safe freeze), never 'widen'.
export function classifyReportInstruction(
  text: string,
  source: ReportSource,
): ReportInstruction {
  const normalized = normalizeInstruction(text);
  const intent = containsAny(normalized, intentKeywords);
  if (!isTrustedReportSource(source)) {
    return { kind: "unauthorized", source, normalized, intent };
  }
  const review = containsAny(normalized, reviewMarkers);
  const groupNoSend = containsAny(normalized, groupNoSendMarkers);
  if (review && groupNoSend) {
    return { kind: "replace_require_review", source, normalized, intent };
  }
  const deferred = containsAny(normalized, deferMarkers);
  if (containsAny(normalized, negateMarkers) && !deferred) {
    return { kind: "negate", source, normalized, intent };
  }
  if (review) {
    return { kind: "require_review", source, normalized, intent };
  }
  if (containsAny(normalized, widenMarkers) && !deferred) {
    return { kind: "widen", source, normalized, intent };
  }
  if (!intent) {
    return { kind: "none", source, normalized, intent };
  }
  return { kind: "ambiguous", source, normalized, intent };
}

// ---------- Facts, audience, expiry, publication ----------

export type ReportAuthorRow = {
  uid: string;
  maxAudience: ReportAudience;
  state: "active" | "revoked";
  consent: boolean;
};

export type ReportAgentFact = {
  agentId?: string | null;
  authorized: boolean;
  deviceExpiresAtMs: number;
};

export type WidenTarget = {
  mode: ReportMode;
  audience: ReportAudience;
  trigger: ReportTrigger;
  expiresAtMs: number;
  taskDeadlineAtMs: number | null;
};

export type WidenChecklist = {
  task: boolean;
  group: boolean;
  trigger: boolean;
  expiry: boolean;
  authors: boolean;
  policy: boolean;
};

export type WidenPlan = {
  target: WidenTarget;
  author: { uid: string; maxAudience: ReportAudience } | null;
  checklist: WidenChecklist;
};

export type ReportPending = {
  planId: string;
  kind: ReportPendingKind;
  baseVersion: number;
  expiresAtMs: number;
  plan: WidenPlan | null;
  originalText?: string | null;
};

export type ReportStart = {
  reportId?: string | null;
  ownerUid: string;
  agentId?: string | null;
  taskId?: string | null;
  state: ReportState;
  mode: ReportMode;
  audience: ReportAudience;
  trigger: ReportTrigger;
  expiresAtMs: number;
  taskDeadlineAtMs?: number | null;
  policyVersion: number;
  consent?: boolean;
  authors: ReportAuthorRow[];
  agents?: ReportAgentFact[];
  taskAuthorized?: boolean;
  roomPolicy: string;
  groupUnchanged: boolean;
  roomState: string;
  roomLive: boolean;
  roomExpiresAtMs: number;
  reopenRequired?: boolean;
  ownerAuthorized?: boolean;
  pending?: ReportPending | null;
  nowMs: number;
};

export type ReportPublication = {
  effectiveAudience: ReportAudience;
  outbound: ReportOutbound;
};

export type ReportPatch = {
  mode?: ReportMode;
  audience?: ReportAudience;
  trigger?: ReportTrigger;
  expiresAtMs?: number;
  taskDeadlineAtMs?: number | null;
  consent?: true;
};

export type ReportDirective =
  | { action: "evaluate"; source: ReportSource; actorUid: string }
  | {
      action: "stop";
      source: ReportSource;
      actorUid: string;
      observedVersion?: number;
    }
  | {
      action: "update";
      source: ReportSource;
      actorUid: string;
      observedVersion: number;
      patch: ReportPatch;
    }
  | {
      action: "instruction";
      source: ReportSource;
      actorUid: string;
      observedVersion: number;
      text: string;
    }
  | {
      action: "confirm";
      source: ReportSource;
      actorUid: string;
      observedVersion: number;
      planId: string;
      consent: true;
    }
  | {
      action: "withdraw";
      source: ReportSource;
      actorUid: string;
      planId?: string;
    }
  | {
      action: "author_consent";
      source: ReportSource;
      actorUid: string;
      observedVersion: number;
      maxAudience: ReportAudience;
    }
  | { action: "author_revoke"; source: ReportSource; actorUid: string };

export type ReportNext = {
  state: ReportState;
  mode: ReportMode;
  audience: ReportAudience;
  trigger: ReportTrigger;
  expiresAtMs: number;
  taskDeadlineAtMs: number | null;
  policyVersion: number;
  consent: boolean;
};

export type ReportNormalization = "expiry" | "group_drift" | "author_revoked";

export type PendingDraft = {
  kind: ReportPendingKind;
  baseVersion: number;
  plan: WidenPlan | null;
  originalText: string | null;
  expiresAtMs: number;
};

export type ReportDecision = {
  outcome: ReportOutcome;
  code: string;
  next: ReportNext;
  nextAuthors?: ReportAuthorRow[];
  pendingClose?: { planId: string; state: ReportPendingCloseState };
  pendingOpen?: PendingDraft;
  normalization?: ReportNormalization[];
  regroup?: boolean;
  publication: ReportPublication;
  detail?: Record<string, unknown>;
};

// Effective expiry is the earliest of: the owner convention, the task
// deadline, the room expiry and, when an agent is named, that owner's agent
// device authorisation. A named agent that is not authorised (binding gone,
// legacy, paused, no consent, revoked or expired device) counts as already
// expired. Task existence/ownership is a widening checklist item, not expiry.
export function effectiveExpiresAtMs(
  report: Pick<
    ReportStart,
    | "expiresAtMs"
    | "taskDeadlineAtMs"
    | "roomExpiresAtMs"
    | "agentId"
    | "agents"
  >,
): number {
  const values = [report.expiresAtMs, report.roomExpiresAtMs];
  if (report.taskDeadlineAtMs !== undefined && report.taskDeadlineAtMs !== null)
    values.push(report.taskDeadlineAtMs);
  if (report.agentId) {
    const agents = report.agents ?? [];
    const agent =
      agents.find(
        (item) =>
          item.agentId === undefined ||
          item.agentId === null ||
          item.agentId === report.agentId,
      ) ?? agents[0];
    if (!agent || !agent.authorized) return 0;
    values.push(agent.deviceExpiresAtMs);
  }
  return Math.min(...values);
}

// The room policy cap comes from the already merged W05 helper: only
// full / digest allow 'group', everything else (notice, unknown, future)
// caps at 'room'. Never widens.
export function roomAudienceCap(roomPolicy: string): ReportAudience {
  return outboundAllowed(roomPolicy, "summary") ? "group" : "room";
}

// Effective audience = the narrowest of the owner report audience, the room
// policy cap and every active author row; any revoked author row drops it to
// 'self'.
export function effectiveAudienceOf(facts: {
  audience: ReportAudience;
  authors: readonly ReportAuthorRow[];
  roomPolicy: string;
}): ReportAudience {
  let effective = facts.audience;
  const cap = roomAudienceCap(facts.roomPolicy);
  if (audienceRank(cap) < audienceRank(effective)) effective = cap;
  for (const author of facts.authors) {
    if (
      author.state === "active" &&
      audienceRank(author.maxAudience) < audienceRank(effective)
    )
      effective = author.maxAudience;
  }
  if (facts.authors.some((author) => author.state === "revoked"))
    effective = "self";
  return effective;
}

export function publicationOf(
  report: Pick<
    ReportStart,
    | "state"
    | "mode"
    | "audience"
    | "authors"
    | "roomPolicy"
    | "nowMs"
    | "expiresAtMs"
    | "taskDeadlineAtMs"
    | "roomExpiresAtMs"
    | "agentId"
    | "agents"
  >,
): ReportPublication {
  const effectiveAudience = effectiveAudienceOf(report);
  const expiresAtMs = effectiveExpiresAtMs(report);
  const expired = report.state === "expired" || report.nowMs >= expiresAtMs;
  let outbound: ReportOutbound;
  if (expired) outbound = "expired";
  else if (report.state === "frozen") outbound = "frozen";
  else if (report.mode === "off") outbound = "stopped";
  else if (report.mode === "review") outbound = "review";
  else if (effectiveAudience === "self") outbound = "stopped";
  else outbound = "allowed";
  return { effectiveAudience, outbound };
}

// Strict widening of the report fields: wider mode, wider audience, wider
// trigger, later owner expiry, later task deadline, or a wider effective
// audience / later effective expiry.
export function widensFields(
  current: ReportStart,
  target: WidenTarget,
): boolean {
  if (modeRank(target.mode) > modeRank(current.mode)) return true;
  if (audienceRank(target.audience) > audienceRank(current.audience))
    return true;
  if (triggerRank(target.trigger) > triggerRank(current.trigger)) return true;
  if (target.expiresAtMs > current.expiresAtMs) return true;
  const currentTask = current.taskDeadlineAtMs ?? null;
  if (
    target.taskDeadlineAtMs !== null &&
    (currentTask === null || target.taskDeadlineAtMs > currentTask)
  )
    return true;
  const next: ReportStart = {
    ...current,
    mode: target.mode,
    audience: target.audience,
    trigger: target.trigger,
    expiresAtMs: target.expiresAtMs,
    taskDeadlineAtMs: target.taskDeadlineAtMs,
  };
  if (
    audienceRank(effectiveAudienceOf(next)) >
    audienceRank(effectiveAudienceOf(current))
  )
    return true;
  if (effectiveExpiresAtMs(next) > effectiveExpiresAtMs(current)) return true;
  return false;
}

// Full widening test: field widening plus reviving a frozen or expired
// report back to active.
export function widensReport(
  current: ReportStart,
  target: WidenTarget & { state: ReportState },
): boolean {
  if (
    (current.state === "frozen" || current.state === "expired") &&
    target.state === "active"
  )
    return true;
  return widensFields(current, target);
}

export function widenChecklist(
  target: WidenTarget,
  current: ReportStart,
  nowMs: number,
  authorsOverride?: readonly ReportAuthorRow[],
): WidenChecklist {
  const authors = authorsOverride ?? current.authors;
  const targetStart: ReportStart = {
    ...current,
    ...target,
    state: "active",
    authors: [...authors],
  };
  const group =
    current.groupUnchanged &&
    current.roomState !== "ended" &&
    current.reopenRequired !== true;
  const task = current.taskAuthorized !== false;
  const trigger = triggerLegal(target.mode, target.trigger);
  const expiry =
    target.expiresAtMs > nowMs &&
    effectiveExpiresAtMs(targetStart) > nowMs &&
    (target.taskDeadlineAtMs === null || target.taskDeadlineAtMs > nowMs);
  const authorsOk = authors.every(
    (author) => author.state === "active" && author.consent === true,
  );
  const policy =
    target.audience !== "group" ||
    outboundAllowed(current.roomPolicy, "summary");
  return { task, group, trigger, expiry, authors: authorsOk, policy };
}

export function isRejectedOutcome(outcome: ReportOutcome): boolean {
  return outcome.startsWith("reject_");
}

// ---------- The single policy decision ----------

export function decideReport(
  start: ReportStart,
  directive: ReportDirective,
): ReportDecision {
  const now = start.nowMs;
  const agents = start.agents ?? [];
  const authors = start.authors.map((author) => ({ ...author }));
  let state: ReportState = start.state;
  let mode = start.mode;
  let audience = start.audience;
  let trigger = start.trigger;
  let expiresAtMs = start.expiresAtMs;
  let taskDeadlineAtMs = start.taskDeadlineAtMs ?? null;
  let version = start.policyVersion;
  const consent = start.consent ?? true;
  let pending: ReportPending | null = start.pending ?? null;
  const normalization: ReportNormalization[] = [];
  let pendingClose:
    { planId: string; state: ReportPendingCloseState } | undefined;
  let pendingOpen: PendingDraft | undefined;
  let nextAuthors: ReportAuthorRow[] | undefined;
  let regroup = false;

  const snapshot = (overrides?: Partial<ReportStart>): ReportStart => ({
    ...start,
    state,
    mode,
    audience,
    trigger,
    expiresAtMs,
    taskDeadlineAtMs,
    policyVersion: version,
    consent,
    authors,
    agents,
    pending,
    ...overrides,
  });
  const nextState = (): ReportNext => ({
    state,
    mode,
    audience,
    trigger,
    expiresAtMs,
    taskDeadlineAtMs,
    policyVersion: version,
    consent,
  });
  const decide = (
    outcome: ReportOutcome,
    code: string,
    detail?: Record<string, unknown>,
  ): ReportDecision => ({
    outcome,
    code,
    next: nextState(),
    ...(nextAuthors ? { nextAuthors } : {}),
    ...(pendingClose ? { pendingClose } : {}),
    ...(pendingOpen ? { pendingOpen } : {}),
    ...(normalization.length ? { normalization } : {}),
    ...(regroup ? { regroup } : {}),
    publication: publicationOf(snapshot()),
    ...(detail ? { detail } : {}),
  });

  // 1. Untrusted sources (material, quote, other_person, model_output) never
  // authorize and never widen; only deterministic state normalization may
  // still be recorded.
  if (!isTrustedReportSource(directive.source)) {
    return decide("reject_unauthorized", "unauthorized", {
      reason: "untrusted_source",
    });
  }

  // 2. Deterministic normalization inside the lock: expiry, group drift and
  // revoked authors freeze/narrow without any caller patch.
  const expiresNow = effectiveExpiresAtMs(snapshot());
  if (state !== "expired" && now >= expiresNow) {
    state = "expired";
    version += 1;
    normalization.push("expiry");
    if (pending && pending.kind === "widen_auto") {
      pendingClose = { planId: pending.planId, state: "expired" };
      pending = null;
    }
  }
  const drift =
    !start.groupUnchanged ||
    start.roomState === "ended" ||
    start.reopenRequired === true;
  const revokedAuthor = authors.some((author) => author.state === "revoked");
  if (state === "active" && (drift || revokedAuthor)) {
    state = "frozen";
    version += 1;
    normalization.push(drift ? "group_drift" : "author_revoked");
    if (pending && pending.kind === "widen_auto") {
      pendingClose = { planId: pending.planId, state: "withdrawn" };
      pending = null;
    }
  } else if (
    state === "frozen" &&
    drift &&
    pending &&
    pending.kind === "widen_auto"
  ) {
    pendingClose = { planId: pending.planId, state: "withdrawn" };
    pending = null;
  }

  const actorUid = directive.actorUid;
  const isOwner = actorUid === start.ownerUid;
  const authorRow = authors.find((author) => author.uid === actorUid);

  // 3. Owner-only actions and author-only actions.
  const ownerAction =
    directive.action === "stop" ||
    directive.action === "update" ||
    directive.action === "instruction" ||
    directive.action === "confirm" ||
    directive.action === "withdraw";
  if (ownerAction) {
    if (!isOwner || start.ownerAuthorized === false)
      return decide("reject_unauthorized", "denied");
  }
  if (
    directive.action === "author_consent" ||
    directive.action === "author_revoke"
  ) {
    if (isOwner || !authorRow) return decide("reject_unauthorized", "denied");
  }

  const closePending = (to: ReportPendingCloseState) => {
    if (!pending) return;
    pendingClose = { planId: pending.planId, state: to };
    pending = null;
  };

  if (directive.action === "evaluate") {
    if (!isOwner && !authorRow) return decide("reject_unauthorized", "denied");
    return decide("allow", "ok");
  }

  if (directive.action === "stop") {
    mode = "off";
    state =
      state === "expired"
        ? "expired"
        : drift || revokedAuthor
          ? "frozen"
          : "active";
    version += 1;
    if (pending)
      closePending(pending.kind === "widen_auto" ? "withdrawn" : "superseded");
    return decide("stop", "stopped", { action: "stop" });
  }

  // Widen requests: the first time they are a pending confirmation with a
  // checklist, never an immediate effect.
  const widenFor = (
    target: WidenTarget,
    observedVersion: number | undefined,
    detail: Record<string, unknown>,
    authorChange: { uid: string; maxAudience: ReportAudience } | null = null,
    authorsAfter?: ReportAuthorRow[],
  ): ReportDecision => {
    const current = snapshot();
    const targetActive = {
      ...current,
      ...target,
      state: "active" as ReportState,
    };
    const authorPlanOk =
      authorChange === null ||
      (authorsAfter ?? authors).every((a) => a.state === "active" && a.consent);
    const widens =
      authorChange !== null
        ? audienceRank(
            effectiveAudienceOf({
              audience: target.audience,
              authors: authorsAfter ?? authors,
              roomPolicy: start.roomPolicy,
            }),
          ) > audienceRank(effectiveAudienceOf(current))
        : widensReport(current, targetActive);
    if (!widens) return decide("allow", "ok", detail);
    if (state === "expired") return decide("reject_expired", "expired", detail);
    if (observedVersion !== version)
      return decide("reject_stale", "stale_revision", detail);
    const checklist = widenChecklist(target, current, now, authorsAfter);
    if (authorChange !== null && !authorPlanOk) checklist.authors = false;
    if (pending) closePending("superseded");
    const planExpiry = Math.min(
      now + REPORT_CONFIRM_TTL_MS,
      effectiveExpiresAtMs(targetActive),
    );
    pendingOpen = {
      kind: "widen_auto",
      baseVersion: version,
      plan: { target, author: authorChange, checklist },
      originalText: null,
      expiresAtMs: Math.max(now + 1, planExpiry),
    };
    return decide("require_confirm", "confirm_required", detail);
  };

  if (directive.action === "instruction") {
    const classified = classifyReportInstruction(
      directive.text,
      directive.source,
    );
    const detail = {
      action: "instruction",
      kind: classified.kind,
      text: directive.text,
    };
    if (classified.kind === "unauthorized")
      return decide("reject_unauthorized", "unauthorized", detail);
    if (classified.kind === "none") return decide("allow", "ok", detail);
    if (classified.kind === "negate") {
      mode = "off";
      state =
        state === "expired"
          ? "expired"
          : drift || revokedAuthor
            ? "frozen"
            : "active";
      version += 1;
      if (pending)
        closePending(
          pending.kind === "widen_auto" ? "withdrawn" : "superseded",
        );
      return decide("stop", "stopped", detail);
    }
    if (
      classified.kind === "require_review" ||
      classified.kind === "replace_require_review"
    ) {
      mode = "review";
      if (classified.kind === "replace_require_review")
        audience = narrowerAudience(audience, "room");
      state =
        state === "expired"
          ? "expired"
          : drift || revokedAuthor
            ? "frozen"
            : "active";
      version += 1;
      if (pending)
        closePending(
          pending.kind === "widen_auto" ? "withdrawn" : "superseded",
        );
      return decide(
        "require_review",
        classified.kind === "replace_require_review"
          ? "replace_review"
          : "review_required",
        detail,
      );
    }
    if (classified.kind === "ambiguous") {
      if (pending)
        closePending(
          pending.kind === "widen_auto" ? "withdrawn" : "superseded",
        );
      if (state !== "expired") {
        state = "frozen";
        version += 1;
        const planExpiry = Math.min(now + REPORT_CONFIRM_TTL_MS, expiresNow);
        if (planExpiry > now) {
          pendingOpen = {
            kind: "ambiguous_text",
            baseVersion: version,
            plan: null,
            originalText: directive.text,
            expiresAtMs: planExpiry,
          };
        }
      }
      return decide("freeze", "frozen", detail);
    }
    // Explicit widen instruction: the widest target (live + group). Frozen
    // reports can only come back through the confirmation below.
    return widenFor(
      {
        mode: modeRank(mode) < modeRank("live") ? "live" : mode,
        audience:
          audienceRank(audience) < audienceRank("group") ? "group" : audience,
        trigger,
        expiresAtMs,
        taskDeadlineAtMs,
      },
      directive.observedVersion,
      detail,
    );
  }

  if (directive.action === "update") {
    const patch = directive.patch;
    const detail = { action: "update", patch };
    const target: WidenTarget = {
      mode: patch.mode ?? mode,
      audience: patch.audience ?? audience,
      trigger: patch.trigger ?? trigger,
      expiresAtMs: patch.expiresAtMs ?? expiresAtMs,
      taskDeadlineAtMs:
        patch.taskDeadlineAtMs !== undefined
          ? patch.taskDeadlineAtMs
          : taskDeadlineAtMs,
    };
    if (!triggerLegal(target.mode, target.trigger))
      return decide("reject_conflict", "invalid", detail);
    if (state === "expired" || target.expiresAtMs <= now)
      return decide("reject_expired", "expired", detail);
    const current = snapshot();
    const fieldWiden = widensFields(current, target);
    if (fieldWiden) return widenFor(target, directive.observedVersion, detail);
    // Tightening (narrower / earlier / off / review) applies at once and is
    // recomputed against the locked current state; a stale expectedVersion
    // never blocks it.
    mode = target.mode;
    audience = target.audience;
    trigger = target.trigger;
    expiresAtMs = target.expiresAtMs;
    taskDeadlineAtMs = target.taskDeadlineAtMs;
    version += 1;
    if (pending && pending.kind === "widen_auto") closePending("superseded");
    return decide(
      mode === "off" ? "stop" : "allow",
      mode === "off" ? "stopped" : "ok",
      detail,
    );
  }

  if (directive.action === "confirm") {
    const detail = { action: "confirm", planId: directive.planId };
    if (directive.consent !== true)
      return decide("reject_unauthorized", "denied", detail);
    if (!pending) {
      if (pendingClose) {
        if (pendingClose.state === "expired")
          return decide("reject_expired", "expired", detail);
        if (pendingClose.state === "withdrawn")
          return decide(
            "reject_unauthorized",
            drift ? "group_changed" : "author_denied",
            detail,
          );
        return decide("reject_stale", "stale_revision", detail);
      }
      return decide("reject_conflict", "no_pending", detail);
    }
    if (pending.kind !== "widen_auto" || !pending.plan)
      return decide("reject_conflict", "conflict", detail);
    if (directive.planId !== pending.planId)
      return decide("reject_conflict", "conflict", detail);
    if (pending.expiresAtMs <= now) {
      closePending("expired");
      return decide("reject_expired", "expired", detail);
    }
    if (pending.baseVersion !== version) {
      closePending("stale");
      return decide("reject_stale", "stale_revision", detail);
    }
    if (directive.observedVersion !== pending.baseVersion)
      return decide("reject_stale", "stale_revision", detail);
    if (state === "expired") {
      closePending("expired");
      return decide("reject_expired", "expired", detail);
    }
    const plan = pending.plan;
    let authorsAfter = authors.map((author) => ({ ...author }));
    if (plan.author) {
      const index = authorsAfter.findIndex(
        (author) => author.uid === plan.author!.uid,
      );
      if (index < 0) {
        closePending("stale");
        return decide("reject_unauthorized", "author_denied", detail);
      }
      authorsAfter[index] = {
        uid: plan.author.uid,
        maxAudience: plan.author.maxAudience,
        state: "active",
        consent: true,
      };
    }
    const checklist = widenChecklist(
      plan.target,
      snapshot(),
      now,
      authorsAfter,
    );
    if (!checklist.group) {
      closePending("stale");
      return decide("reject_unauthorized", "group_changed", detail);
    }
    if (!checklist.authors) {
      closePending("stale");
      return decide("reject_unauthorized", "author_denied", detail);
    }
    if (!checklist.task) {
      closePending("stale");
      return decide("reject_unauthorized", "task_denied", detail);
    }
    if (!checklist.policy) {
      closePending("stale");
      return decide("reject_unauthorized", "policy_denied", detail);
    }
    if (!checklist.trigger) {
      closePending("stale");
      return decide("reject_conflict", "invalid", detail);
    }
    if (!checklist.expiry) {
      closePending("expired");
      return decide("reject_expired", "expired", detail);
    }
    mode = plan.target.mode;
    audience = plan.target.audience;
    trigger = plan.target.trigger;
    expiresAtMs = plan.target.expiresAtMs;
    taskDeadlineAtMs = plan.target.taskDeadlineAtMs;
    state = "active";
    version += 1;
    if (plan.author) {
      authors.splice(0, authors.length, ...authorsAfter);
      nextAuthors = authors;
    }
    closePending("confirmed");
    regroup = true;
    return decide("allow", "confirmed", detail);
  }

  if (directive.action === "withdraw") {
    if (!pending) return decide("allow", "ok", { action: "withdraw" });
    if (pending.kind === "ambiguous_text")
      return decide("reject_conflict", "conflict", { action: "withdraw" });
    if (directive.planId !== undefined && directive.planId !== pending.planId)
      return decide("reject_conflict", "conflict", { action: "withdraw" });
    closePending("withdrawn");
    return decide("allow", "withdrawn", { action: "withdraw" });
  }

  if (directive.action === "author_consent") {
    const detail = {
      action: "author_consent",
      maxAudience: directive.maxAudience,
    };
    const index = authors.findIndex((author) => author.uid === actorUid);
    if (index < 0 || !authorRow)
      return decide("reject_unauthorized", "denied", detail);
    const current = snapshot();
    const currentEffective = effectiveAudienceOf(current);
    if (
      authorRow.state === "active" &&
      authorRow.consent === true &&
      authorRow.maxAudience === directive.maxAudience
    )
      return decide("allow", "ok", detail);
    const desired: ReportAuthorRow = {
      uid: actorUid,
      maxAudience: directive.maxAudience,
      state: "active",
      consent: true,
    };
    const authorsAfter = authors.map((author, i) =>
      i === index ? desired : author,
    );
    const target: WidenTarget = {
      mode,
      audience,
      trigger,
      expiresAtMs,
      taskDeadlineAtMs,
    };
    // Restoring a co-author only needs the owner's confirmation when it
    // actually widens the effective audience; otherwise it applies at once
    // and a frozen report stays frozen until the owner confirms a widening.
    const widened =
      audienceRank(
        effectiveAudienceOf({
          audience,
          authors: authorsAfter,
          roomPolicy: start.roomPolicy,
        }),
      ) > audienceRank(currentEffective);
    if (widened)
      return widenFor(
        target,
        directive.observedVersion,
        detail,
        { uid: actorUid, maxAudience: directive.maxAudience },
        authorsAfter,
      );
    authors.splice(0, authors.length, ...authorsAfter);
    nextAuthors = authors;
    version += 1;
    if (pending && pending.kind === "widen_auto") closePending("superseded");
    return decide("allow", "ok", detail);
  }

  // author_revoke: the author's own row only. Freezes the report, drops the
  // effective audience to 'self' and invalidates any pending widening.
  const revokeDetail = { action: "author_revoke" };
  if (authorRow && authorRow.state === "revoked")
    return decide("freeze", "revoked", revokeDetail);
  const index = authors.findIndex((author) => author.uid === actorUid);
  if (index < 0) return decide("reject_unauthorized", "denied", revokeDetail);
  authors[index] = {
    uid: actorUid,
    maxAudience: authors[index].maxAudience,
    state: "revoked",
    consent: false,
  };
  nextAuthors = authors;
  if (state !== "expired") state = "frozen";
  version += 1;
  if (pending && pending.kind === "widen_auto") closePending("withdrawn");
  return decide("freeze", "revoked", revokeDetail);
}
