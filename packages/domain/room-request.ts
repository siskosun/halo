import { z } from "zod";
import {
  collabPublicEvent,
  collabRequest,
  expectedTurns,
  failureNotices,
  limits,
  payloadDigest,
  type CollabAlias,
  type CollabMode,
  type CollabRequest,
  type CollabTarget,
  type ExpectedTurns,
  type TerminalReason,
  type TurnSees,
} from "../contracts/room-collab.ts";
import type { PublicEvent } from "../contracts/room.ts";
import { roomContext } from "./room.ts";

// B02 (#153): pure request planning and validation helpers shared by the
// scheduling service and the entry tests. No database, no env, no side
// effects; only packages/contracts/room-collab.ts and domain/room.ts.

// Deterministic texts returned to entries; they never include private data.
export const collabNotices = {
  previous_not_delivered: "上一位尚未公开答复，已暂停，请确认",
  submitted_pending: "已提交待核对回执，已暂停",
  resumed: "已继续",
} as const;

// The only explicit choices persisted in room_request.snapshot.
export type CollabSnapshot = {
  question: string;
  material?: { text: string };
  sourceSeq?: number;
  targets: CollabTarget[];
};

export function snapshotOf(request: CollabRequest): CollabSnapshot {
  const snapshot: CollabSnapshot = {
    question: request.question,
    targets: request.targets.map((target) =>
      target.agentId === undefined
        ? { uid: target.uid }
        : { uid: target.uid, agentId: target.agentId },
    ),
  };
  if (request.material !== undefined)
    snapshot.material = { text: request.material.text };
  if (request.sourceSeq !== undefined) snapshot.sourceSeq = request.sourceSeq;
  return snapshot;
}

// Canonical payload digest used for idempotent replay (same rules as
// replayVerdict/payloadDigest in the frozen contract).
export function requestDigest(request: CollabRequest): string {
  return payloadDigest(request);
}

export type PlannedTurn = {
  index: number;
  round: number;
  uid: string;
  agentId?: string;
  sees: TurnSees;
};
export type TurnPlan = {
  mode: CollabMode;
  totalTurns: number;
  turns: PlannedTurn[];
  terminal: TerminalReason;
};

export function planTurns(request: CollabRequest): TurnPlan {
  const plan: ExpectedTurns = expectedTurns(request);
  return {
    mode: plan.mode,
    totalTurns: plan.totalTurns,
    turns: plan.turns,
    terminal: plan.terminal.reason,
  };
}

export function terminalReason(request: CollabRequest): TerminalReason {
  return expectedTurns(request).terminal.reason;
}

export function terminalReasonForMode(mode: CollabMode): TerminalReason {
  switch (mode) {
    case "solo":
      return "solo_answered";
    case "independent":
      return "independent_done";
    case "chain":
      return "chain_done";
    case "discuss":
      return "rounds_completed";
  }
}

// Only a publicly delivered turn moves the request cursor forward.
export function canAdvanceToNext(turnState: string): boolean {
  return turnState === "delivered";
}

// ---------- Target validation ----------

export type TargetGapReason =
  | "not_member"
  | "invited"
  | "withdrawn"
  | "observer"
  | "inactive"
  | "unauthorized"
  | "agent_not_bound"
  | "agent_not_owned"
  | "agent_legacy"
  | "agent_inactive"
  | "agent_no_consent"
  | "device_invalid"
  | "device_revoked"
  | "device_epoch";

export type RosterPerson = {
  uid: string;
  role: string;
  withdrawn: boolean;
  invited: boolean;
  active: boolean;
  epochMatched: boolean;
  authorized: boolean;
};

export type RosterDevice = {
  present: boolean;
  revoked: boolean;
  expired: boolean;
  epochMatched: boolean;
};

export type RosterAgent = {
  agentId: string;
  uid: string;
  state: string;
  legacy: boolean;
  consent: boolean;
  device: RosterDevice | null;
};

export type CollabRoster = {
  members: RosterPerson[];
  agents: RosterAgent[];
};

export type TargetGap = {
  index: number;
  uid: string;
  agentId?: string;
  reason: TargetGapReason;
};

// Validates one explicit target. Never substitutes another person, never
// grants authorization on the target's behalf.
export function validateTurnTarget(
  roster: CollabRoster,
  target: { uid: string; agentId?: string },
  index: number,
): TargetGap | undefined {
  const gap = (reason: TargetGapReason): TargetGap =>
    target.agentId === undefined
      ? { index, uid: target.uid, reason }
      : { index, uid: target.uid, agentId: target.agentId, reason };
  const member = roster.members.find((item) => item.uid === target.uid);
  if (!member) return gap("not_member");
  if (member.invited) return gap("invited");
  if (member.withdrawn) return gap("withdrawn");
  if (member.role === "observer") return gap("observer");
  if (member.role !== "host" && member.role !== "member")
    return gap("not_member");
  if (!member.active) return gap("inactive");
  if (!member.epochMatched) return gap("inactive");
  if (!member.authorized) return gap("unauthorized");
  if (target.agentId === undefined) return undefined;
  const agent = roster.agents.find((item) => item.agentId === target.agentId);
  if (!agent) return gap("agent_not_bound");
  if (agent.uid !== target.uid) return gap("agent_not_owned");
  if (agent.legacy) return gap("agent_legacy");
  if (agent.state !== "active") return gap("agent_inactive");
  if (!agent.consent) return gap("agent_no_consent");
  if (!agent.device || !agent.device.present) return gap("device_invalid");
  if (agent.device.revoked) return gap("device_revoked");
  if (!agent.device.epochMatched) return gap("device_epoch");
  if (agent.device.expired) return gap("device_invalid");
  return undefined;
}

export function validateTargets(
  request: CollabRequest,
  roster: CollabRoster,
): TargetGap[] {
  const gaps: TargetGap[] = [];
  request.targets.forEach((target, index) => {
    const issue = validateTurnTarget(roster, target, index);
    if (issue) gaps.push(issue);
  });
  return gaps;
}

export type SourceGapReason = "source_not_delivered" | "source_topic_mismatch";
export type SourceGap = { seq: number; reason: SourceGapReason };

// sourceSeq must point at a delivered event of the same room and topic.
export function validateSource(
  topicId: string,
  sourceSeq: number | undefined,
  events: { seq: number; topicId: string; delivery: string }[],
): SourceGap | undefined {
  if (sourceSeq === undefined) return undefined;
  const event = events.find((item) => item.seq === sourceSeq);
  if (!event) return { seq: sourceSeq, reason: "source_not_delivered" };
  if (event.topicId !== topicId)
    return { seq: sourceSeq, reason: "source_topic_mismatch" };
  if (event.delivery !== "delivered")
    return { seq: sourceSeq, reason: "source_not_delivered" };
  return undefined;
}

// ---------- Turn input ----------

export type TurnEvent = PublicEvent;
export type TurnInputSpec = {
  mode: CollabMode;
  sees: TurnSees;
  question: TurnEvent;
  material?: { text: string; actor: string };
  // chain previous_delivered: the previous turn's publicly delivered answer.
  previous?: TurnEvent;
  // discuss: delivered events of this topic (newest first).
  context?: TurnEvent[];
  // CTRL (#149): delivered append/replace requirements of this topic, oldest
  // first. Placed right after the question and material, inside the same
  // roomContext budget (8 items / 4000 code points, priority order).
  requirements?: TurnEvent[];
};

// Builds the frozen public input of one turn, bounded by roomContext
// (8 items / 4000 code points, snapshot first). Returns undefined when a
// chain turn has no publicly delivered upstream answer.
export function buildTurnInput(spec: TurnInputSpec): TurnEvent[] | undefined {
  const { question, material } = spec;
  const requirements = spec.requirements ?? [];
  const synthetic: TurnEvent[] = material
    ? [{ seq: 0, actor: material.actor, text: material.text }]
    : [];
  if (spec.mode === "chain" && spec.sees === "previous_delivered") {
    const previous = spec.previous;
    if (!previous || previous.seq < 1 || !previous.text.trim())
      return undefined;
    return roomContext([previous, ...requirements]);
  }
  if (spec.mode === "discuss")
    return roomContext([
      question,
      ...synthetic,
      ...requirements,
      ...(spec.context ?? []),
    ]);
  return roomContext([question, ...synthetic, ...requirements]);
}

// ---------- Public text validation ----------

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

function bounded(min: number, max: number) {
  return z.string().refine(
    (value) => {
      if (value.includes("\0")) return false;
      const length = codePointCount(value);
      if (length < 0) return false;
      const trimmed = codePointCount(value.trim());
      return trimmed >= min && length <= max;
    },
    {
      message: `须为 ${min}–${max} 个 Unicode 码点，trim 后非空，禁止 NUL 与孤立代理码`,
    },
  );
}

// Final human answer text: 1..4096 code points, same rule as the event text.
export const humanAnswerText = bounded(1, limits.eventText);

export function parseHumanAnswerText(text: unknown): string | undefined {
  const parsed = humanAnswerText.safeParse(text);
  return parsed.success ? parsed.data : undefined;
}

const PROBE_TOPIC = "00000000-0000-4000-8000-000000000000";
const PROBE_AGENT = "00000000-0000-4000-8000-000000000001";
const PROBE_UID = "probe";

// Agent answers keep the existing "【别名 · Codex】\n正文" prefix and must
// pass the frozen collabPublicEvent rules (body 1..1200 code points).
export function agentAnswerEventText(
  alias: CollabAlias,
  eventText: string,
): string | undefined {
  if (!/^[A-F]$/.test(alias)) return undefined;
  if ((Object.values(failureNotices) as string[]).includes(eventText))
    return undefined;
  const parsed = collabPublicEvent.safeParse({
    seq: 1,
    topicId: PROBE_TOPIC,
    author: { kind: "agent", uid: PROBE_UID, alias },
    agentId: PROBE_AGENT,
    kind: "answer",
    text: eventText,
    createdAtMs: 0,
    delivery: "delivered",
  });
  return parsed.success ? eventText : undefined;
}

export type PublicEventCandidate = {
  seq: number;
  topicId: string;
  author:
    | { kind: "member"; uid: string }
    | { kind: "agent"; uid: string; alias: CollabAlias }
    | { kind: "system" };
  agentId?: string;
  kind: string;
  text: string;
  createdAtMs: number;
  delivery: string;
};

export function publicEventAccepted(event: PublicEventCandidate): boolean {
  return collabPublicEvent.safeParse(event).success;
}
