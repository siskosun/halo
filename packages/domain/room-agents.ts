import { z } from "zod";
import type { CollabRequest } from "../contracts/room-collab.ts";
import {
  validateTurnTarget,
  type CollabRoster,
  type RosterAgent,
  type TargetGapReason,
} from "./room-request.ts";

export const agentsEnabled = () => process.env.WB_ROOM_AGENTS_V2 !== "false";
export const alias = z.enum(["A", "B", "C", "D", "E", "F"]);
export const roleText = z
  .string()
  .trim()
  .max(240)
  .refine((s) => !s.includes("\0") && Buffer.from(s).toString() === s);
const uid = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => !s.includes("\0"));
export const management = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("invite"),
    uid,
    role: z.enum(["member", "observer"]),
  }),
  z.strictObject({ action: z.enum(["accept", "leave", "shareHistory"]) }),
  z.strictObject({ action: z.literal("remove"), uid }),
  z.strictObject({ action: z.literal("removeAgent"), agentId: z.uuid() }),
  z.strictObject({
    action: z.literal("configure"),
    agentId: z.uuid(),
    position: z.int().min(1).max(6),
    state: z.enum(["active", "paused"]),
  }),
]);
export type Management = z.infer<typeof management>;

// ----- B03 (#154): profile bindings, availability and topic narrowing -----
// Pure rules shared by the RPC layer, the scheduling service and the web read
// models. No database or environment access in this section.

// Same 45 second heartbeat window used by the existing dispatch checks.
export const HEARTBEAT_WINDOW_MS = 45000;
export const TEMPORARY_AGENT_NAME = "我的 Codex";
export const AVAILABILITY = [
  "online",
  "offline",
  "rechecking",
  "revoked",
] as const;
export type Availability = (typeof AVAILABILITY)[number];
export const PUBLIC_STATUS = ["online", "offline", "unavailable"] as const;
export type PublicStatus = (typeof PUBLIC_STATUS)[number];

// Real agentProfiles record ids are generated as "AG-<uuid>".
export const PROFILE_ID_RE =
  /^AG-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
export const profileIdSchema = z.string().regex(PROFILE_ID_RE);

export type DeviceState =
  "ok" | "missing" | "revoked" | "expired" | "epoch" | "owner";

// Single deterministic priority:
// 1. authorization loss (no consent, missing/revoked/expired device, device
//    uid/epoch mismatch, inactive or mismatched member record) -> revoked;
// 2. heartbeat outside [now-45s, now] (null, too old or in the future) ->
//    offline, even while a recheck latch is still set;
// 3. pending reconnect recheck -> rechecking;
// 4. online.
export function bindingAvailability(input: {
  consent: boolean;
  device: DeviceState;
  recheck: boolean;
  lastSeenMs: number | null;
  nowMs: number;
}): Availability {
  if (!input.consent || input.device !== "ok") return "revoked";
  const { lastSeenMs, nowMs } = input;
  if (
    lastSeenMs === null ||
    lastSeenMs < nowMs - HEARTBEAT_WINDOW_MS ||
    lastSeenMs > nowMs
  )
    return "offline";
  if (input.recheck) return "rechecking";
  return "online";
}

// Coarse public status for room members who did not ask for their own view.
// Only an active binding that applies to the requested topic can be online or
// offline; everything else (paused, rechecking, revoked, topic not linked)
// collapses to unavailable.
export function publicStatus(input: {
  availability: Availability;
  state: string;
  topics: readonly string[];
  topicId?: string;
}): PublicStatus {
  const topic = input.topicId?.toLowerCase();
  const applies =
    input.state === "active" &&
    (topic === undefined ||
      input.topics.length === 0 ||
      input.topics.some((item) => item.toLowerCase() === topic));
  if (!applies) return "unavailable";
  if (input.availability === "online") return "online";
  if (input.availability === "offline") return "offline";
  return "unavailable";
}

export type ProfileOwnership = "valid" | "none" | "mismatch";

// An existing binding's profile reference only grants a display name and a
// private profileId; it never grants authorization. Missing or disabled
// profiles behave as no profile ("我的 Codex"); a profile owned by someone
// else is an identity mismatch that blocks the binding.
export function profileOwnership(
  profile:
    { owner?: string | null; active?: boolean | null } | null | undefined,
  ownerUid: string,
): ProfileOwnership {
  if (!profile) return "none";
  if (profile.owner !== ownerUid) return "mismatch";
  if (profile.active !== true) return "none";
  return "valid";
}

export function displayNameFor(
  ownership: ProfileOwnership,
  nickname?: string | null,
): string {
  return ownership === "valid" && nickname ? nickname : TEMPORARY_AGENT_NAME;
}

export const PROFILE_GAP_REASONS = [
  "agent_rechecking",
  "agent_not_in_topic",
  "profile_mismatch",
] as const;
export type ProfileGapReason = (typeof PROFILE_GAP_REASONS)[number];
export type RoomTargetGapReason = TargetGapReason | ProfileGapReason;
export type RoomTargetGap = {
  index: number;
  uid: string;
  agentId?: string;
  reason: RoomTargetGapReason;
};

// Roster agent extended with the B03 facts. Every new field is optional so a
// B02-shaped roster (no availability/topics/profile) validates exactly as
// before.
export type BindingRosterAgent = RosterAgent & {
  availability?: Availability;
  topics?: string[];
  profile?: ProfileOwnership;
};
export type RoomRoster = {
  members: CollabRoster["members"];
  agents: BindingRosterAgent[];
};

// Incremental target validation: all B02 gaps keep their order and meaning.
// Only after the old checks pass are the B03 conditions considered:
// reconnect recheck, topic narrowing (zero associations keeps the legacy
// "any topic" behaviour) and profile ownership mismatch.
export function validateAgentTurnTarget(
  roster: RoomRoster,
  target: { uid: string; agentId?: string },
  index: number,
  topicId?: string,
): RoomTargetGap | undefined {
  const base = validateTurnTarget(roster, target, index);
  if (base) return base;
  if (target.agentId === undefined) return undefined;
  const agent = roster.agents.find((item) => item.agentId === target.agentId);
  if (!agent) return undefined;
  const gap = (reason: ProfileGapReason): RoomTargetGap => ({
    index,
    uid: target.uid,
    agentId: target.agentId,
    reason,
  });
  if (agent.availability === "rechecking") return gap("agent_rechecking");
  if (
    topicId !== undefined &&
    agent.topics &&
    agent.topics.length > 0 &&
    !agent.topics.some((item) => item.toLowerCase() === topicId.toLowerCase())
  )
    return gap("agent_not_in_topic");
  if (agent.profile === "mismatch") return gap("profile_mismatch");
  return undefined;
}

export function validateAgentTargets(
  request: CollabRequest,
  roster: RoomRoster,
): RoomTargetGap[] {
  const gaps: RoomTargetGap[] = [];
  request.targets.forEach((target, index) => {
    const issue = validateAgentTurnTarget(
      roster,
      target,
      index,
      request.topicId,
    );
    if (issue) gaps.push(issue);
  });
  return gaps;
}
