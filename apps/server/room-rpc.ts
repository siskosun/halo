import type { BridgeQueue } from "../../packages/db/room-bridge.ts";
import {
  alias,
  agentsEnabled,
  profileIdSchema,
  roleText,
  TEMPORARY_AGENT_NAME,
} from "../../packages/domain/room-agents.ts";
import {
  activeTopicExists,
  deviceHeartbeat,
  deviceWasOffline,
  loadBindingStates,
  profileBindingsEnabled,
  profileInUse,
  recomputeDeviceRecheck,
  resolveBindProfile,
} from "../../packages/db/room-profiles.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import {
  negotiate,
  todoActionNames,
} from "../../packages/contracts/room-collab.ts";
import { humanAnswerText } from "../../packages/domain/room-request.ts";
import {
  actInvitationTx,
  inboxTx,
  invitationAction,
  invitationsEnabled,
  receiptTx,
} from "../../packages/db/room-invitations.ts";
import {
  advance,
  advanceCollabTx,
  collabSchedulingEnabled,
  failJob,
  pauseRoom,
  refreshRoom,
} from "../../packages/db/room.ts";
import { commitPublicEvent } from "../../packages/db/room-topics.ts";
import {
  parseSummaryJob,
  saveSummaryDraft,
} from "../../packages/db/room-sync.ts";
import {
  SUMMARY_BODY_MAX,
  summaryDraftText,
} from "../../packages/domain/room-sync.ts";
import { need } from "../../packages/domain/model.ts";
import {
  deviceReportDecide,
  deviceReportGet,
  loadReportRoom,
  reportAct,
  reportCodeStatus,
  reportsEnabled,
} from "../../packages/db/room-report.ts";
import {
  reportAudience,
  reportInstructionText,
  reportMode,
  reportTrigger,
} from "../../packages/domain/room-report.ts";
import {
  reportManualApprovalSchema,
  reportPhases,
  reportReceiptQuery,
  reportSourceEventId,
  reportSubmitPayload,
  reportSubmitTx,
  reportSummarySchema,
  reportTerminalBases,
} from "../../packages/db/room-report-outbox.ts";
import {
  claimTx,
  heartbeatTx,
  releaseTx,
  submitTx,
  taskOffersTx,
  tasksEnabled,
  todoTx,
  type TaskCaller,
} from "../../packages/db/room-task.ts";
import {
  taskClaim,
  taskDispatchStatus,
  taskHeartbeat,
  taskOffersQuery,
  taskRelease,
  taskSubmit,
  taskTodoQuery,
  type RoomTaskDispatchResult,
  type RoomTaskTodo,
} from "../../packages/domain/room-task.ts";
import {
  relayCodeStatus,
  relayConfirm,
  relayControl,
  relayGet,
  relayPropose,
  relayResult,
  type RoomRelayResult,
} from "../../packages/domain/room-relay.ts";
import { relayOpTx, type RelayCaller } from "../../packages/db/room-relay.ts";
import type { Slot } from "../../packages/contracts/room.ts";
import type { Device } from "./duet.ts";

const roomId = z.uuid();
const v2 = { roomId, agentsV2: z.literal(true) };
const result = {
  agentId: z.uuid().optional(),
  agentsV2: z.literal(true).optional(),
  // Optional collabV1 negotiation flag on the v2 submit envelope only; absent
  // on every legacy request.
  collabV1: z.literal(true).optional(),
  op: z.literal("room_result"),
  roomId,
  jobId: z.uuid(),
  revision: z.int().positive(),
};
export const roomCommand = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("room_list"),
    agentsV2: z.literal(true).optional(),
  }),
  z.strictObject({
    ...v2,
    op: z.literal("room_agents"),
    collabV1: z.literal(true).optional(),
  }),
  z.strictObject({
    ...v2,
    op: z.literal("room_agent_bind"),
    alias,
    roleText: roleText.default(""),
    consent: z.literal(true),
    mode: z.enum(["review", "auto"]),
    agentId: z.uuid().optional(),
    collabV1: z.literal(true).optional(),
    profileId: z.union([profileIdSchema, z.null()]).optional(),
    topicId: z.uuid().optional(),
  }),
  // B06 (#155): private invitations / todos. All three operations require the
  // literal agentsV2 + collabV1 negotiation bits; the decision payload is
  // re-checked against the shared invitationAction schema before any write.
  z.strictObject({
    ...v2,
    op: z.literal("room_inbox"),
    collabV1: z.literal(true),
  }),
  z.strictObject({
    ...v2,
    op: z.literal("room_decide"),
    collabV1: z.literal(true),
    inviteId: z.uuid(),
    requestId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    expectedRevision: z.int().min(1),
    action: z.enum(todoActionNames),
    text: humanAnswerText.optional(),
    agentId: z.uuid().optional(),
  }),
  z.strictObject({
    ...v2,
    op: z.literal("room_receipt"),
    collabV1: z.literal(true),
    jobId: z.uuid(),
  }),
  // C01 (#160): report conventions. Both operations require the literal
  // agentsV2 + collabV1 negotiation bits; payload strictness for the decision
  // is re-checked against the shared reportAct schema before any write.
  z.strictObject({
    ...v2,
    op: z.literal("room_report_get"),
    collabV1: z.literal(true),
    reportId: z.uuid().optional(),
  }),
  z.strictObject({
    ...v2,
    op: z.literal("room_report_decide"),
    collabV1: z.literal(true),
    reportId: z.uuid(),
    requestId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    expectedVersion: z.int().min(1).optional(),
    decision: z.enum([
      "stop",
      "update",
      "confirm",
      "withdraw",
      "instruction",
      "author_consent",
      "author_revoke",
    ]),
    mode: reportMode.optional(),
    audience: reportAudience.optional(),
    trigger: reportTrigger.optional(),
    expiresAtMs: z.int().min(1).optional(),
    taskExpiresAtMs: z.int().min(1).optional(),
    text: reportInstructionText.optional(),
    planId: z.uuid().optional(),
    maxAudience: reportAudience.optional(),
    consent: z.literal(true).optional(),
  }),
  // C02 (#161): authorised report delivery. Both operations require the
  // literal agentsV2 + collabV1 negotiation bits and the shared report switch
  // intersection; payload strictness is re-checked against the shared
  // reportSubmitPayload schema before any write. Drafts / free text / private
  // ids are unknown keys and rejected with 400.
  z.strictObject({
    ...v2,
    op: z.literal("room_report_submit"),
    collabV1: z.literal(true),
    reportId: z.uuid(),
    sourceEventId: reportSourceEventId,
    policyVersion: z.int().min(1),
    phase: z.enum(reportPhases),
    terminalBasis: z.enum(reportTerminalBases).optional(),
    artifactVersion: z.int().min(1),
    occurredAt: z.int().min(0),
    summary: reportSummarySchema,
    manualApproval: reportManualApprovalSchema.optional(),
  }),
  z.strictObject({
    ...v2,
    op: z.literal("room_report_receipt"),
    collabV1: z.literal(true),
    reportId: z.uuid(),
    sourceEventId: reportSourceEventId,
  }),
  z.strictObject({
    ...v2,
    op: z.literal("room_agent_poll"),
    agentId: z.uuid(),
    collabV1: z.literal(true).optional(),
  }),
  // T01 (#134): read-only own task offers for a device. Strict envelope: the
  // literal agentsV2 + collabV1 negotiation bits are required and any extra
  // key is rejected with 400 before any query. Never writes, never claims.
  taskOffersQuery,
  // T04 (#136): device task dispatch. Same strict envelope and switch
  // intersection as task_offers; payloads are re-validated in roomRpc.
  taskTodoQuery,
  taskClaim,
  taskHeartbeat,
  taskSubmit,
  taskRelease,
  // D01 (#163): bounded relay ops. Same strict envelope as the T04 dispatch
  // ops; relay payload rules are re-validated inside the relay transaction.
  relayPropose,
  relayConfirm,
  relayResult,
  relayControl,
  relayGet,
  z.strictObject({
    ...v2,
    op: z.literal("room_agent_unbind"),
    agentId: z.uuid(),
  }),
  z.strictObject({
    op: z.literal("room_bind"),
    roomId,
    slot: z.enum(["A", "B"]),
    consent: z.literal(true),
    mode: z.enum(["review", "auto"]),
  }),
  z.strictObject({ op: z.literal("room_unbind"), roomId }),
  z.strictObject({ op: z.literal("room_poll"), roomId }),
  z.discriminatedUnion("status", [
    z.strictObject({
      ...result,
      status: z.literal("ok"),
      text: z
        .string()
        .refine(
          (s) =>
            !!s.trim() &&
            !/[\u0000\ud800-\udfff]/u.test(s) &&
            [...s].length <= 4096,
        ),
    }),
    z.strictObject({
      ...result,
      status: z.enum(["blocked", "declined", "failed"]),
    }),
  ]),
]);
type Command = z.infer<typeof roomCommand>;
const ok = { ok: true };

// Business rejections of the report decision keep the existing Problem
// conventions: invalid input 400, unauthorised 403, stale/conflict/expired 409.
// A delivery rejection carries its business code (rendered as the response
// `error` field) so a device can tell stopped / frozen / stale / uncertain
// apart without parsing messages.
function deliveryReject(info: {
  status: number;
  message: string;
  code?: string;
}): never {
  if (info.code) need(false, info.message, info.status, info.code);
  else need(false, info.message, info.status);
  throw new Error("unreachable");
}

const reportRpcRejects: Record<string, { status: number; message: string }> = {
  invalid: { status: 400, message: "协议不匹配" },
  denied: { status: 403, message: "未授权" },
  unauthorized: { status: 403, message: "未授权" },
  group_changed: { status: 409, message: "群或名单已变更" },
  author_denied: { status: 409, message: "作者未同意" },
  policy_denied: { status: 409, message: "房间策略不允许" },
  task_denied: { status: 409, message: "任务不可用" },
  stale_revision: { status: 409, message: "版本已变更" },
  conflict: { status: 409, message: "请求冲突" },
  expired: { status: 409, message: "已过期" },
  no_pending: { status: 409, message: "没有待确认方案" },
};

// C02 report submission rejections: the business code is part of the contract.
const reportSubmitRejects: Record<
  string,
  { status: number; message: string; code: string }
> = {
  conflict: { status: 409, message: "请求冲突", code: "conflict" },
  expired: { status: 409, message: "已过期", code: "expired" },
  stopped: { status: 409, message: "已停发", code: "stopped" },
  frozen: { status: 409, message: "已冻结", code: "frozen" },
  stale_policy: { status: 409, message: "策略已变更", code: "stale_policy" },
  stale_event: { status: 409, message: "事件已过期", code: "stale_event" },
  uncertain: { status: 409, message: "回执待核对", code: "uncertain" },
};

// Serialize the discovery of a device's rooms with any new binding, including
// a binding in a room that wasn't visible when revocation began.
async function bindingLock(tx: PoolClient, t: string, id: string) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    JSON.stringify([t, id]),
  ]);
}

// T04 (#136) device dispatch rejections keep the C02 report_submit Problem
// convention: the business code is carried as `error`, `ok/replayed` answer
// 200, invalid 400, denied 403, task_not_found 404 and every other business
// rejection 409. artifact_invalid keeps field/reason readable in the message.
const taskDispatchMessages: Record<string, string> = {
  invalid: "协议不匹配",
  conflict: "请求冲突",
  stale_revision: "版本已变更",
  invalid_transition: "任务状态不允许",
  denied: "未授权",
  dependency_unmet: "依赖未满足",
  dependency_blocked: "依赖已阻塞",
  reconfirm_required: "依赖需重新确认",
  task_not_found: "未找到",
  expired: "已过期",
  closed: "房间已暂停",
  artifact_invalid: "成果引用不合法",
  artifact_not_found: "成果未找到",
  attempt_mismatch: "执行尝试已失效",
  artifact_version_mismatch: "成果版本不符",
  lease_expired: "租约已过期",
  lease_held: "任务已有执行中租约",
  agent_busy: "执行者正忙",
  limit_reached: "同房并发已满",
  device_mismatch: "设备与任务执行绑定不符",
};

function dispatchReject(result: RoomTaskDispatchResult): never {
  const code = result.code;
  const message =
    code === "artifact_invalid" && result.field && result.reason
      ? `成果引用不合法（${result.field}/${result.reason}）`
      : (taskDispatchMessages[code] ?? "请求被拒绝");
  need(false, message, taskDispatchStatus(code), code);
  throw new Error("unreachable");
}

// D01 (#163) relay rejections keep the same Problem convention as the T04
// dispatch ops: the business code is carried as `error`, ok/replayed answer
// 200, invalid 400, denied 403, not_found 404 and every other business
// rejection 409. No relay payload, round or task text is echoed back.
const relayMessages: Record<string, string> = {
  invalid: "协议不匹配",
  conflict: "请求冲突",
  stale_revision: "版本已变更",
  invalid_transition: "接力状态不允许",
  denied: "未授权",
  not_found: "未找到",
  confirm_required: "授权范围已扩大，需重新确认",
  reconfirm_required: "需重新确认授权范围",
  acceptance_pending: "交付尚未验收",
  version_mismatch: "成果版本不符",
  blocked_reason: "接力已阻塞",
  paused: "接力已暂停",
  limit_reached: "已达修复上限",
  expired: "已过期",
  closed: "房间已暂停",
};

function relayReject(result: RoomRelayResult): never {
  const code = result.code;
  need(false, relayMessages[code] ?? "请求被拒绝", relayCodeStatus(code), code);
  throw new Error("unreachable");
}

type RelayCommand = Extract<Command, { op: `task_relay_${string}` }>;

export async function revokeBindings(
  tx: PoolClient,
  t: string,
  uid: string,
  id: string,
) {
  await bindingLock(tx, t, id);
  const { rows } = await tx.query(
    `SELECT r.id FROM room r JOIN room_binding m ON r.tenant=m.tenant AND r.id=m.room
 WHERE r.tenant=$1 AND m.uid=$2 AND m.device=$3 AND r.state<>'ended' ORDER BY r.id FOR UPDATE OF r`,
    [t, uid, id],
  );
  for (const row of rows) {
    const removed = await tx.query(
      "UPDATE room_member SET device=NULL,mode=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND uid=$3 AND device=$4",
      [t, row.id, uid, id],
    );
    const v2Removed = await tx.query(
      "UPDATE room_agent SET device=NULL,mode=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND uid=$3 AND device=$4 AND NOT legacy",
      [t, row.id, uid, id],
    );
    if (removed.rowCount || v2Removed.rowCount)
      await pauseRoom(tx, t, row.id, "授权失效，已暂停");
  }
}

export async function roomRpc(
  tx: PoolClient,
  t: string,
  digest: string,
  b: Command,
  authenticate: () => Promise<Device>,
  bridge?: BridgeQueue,
  roster?: string[],
) {
  if (b.op === "room_list") {
    const me = await authenticate();
    if (b.agentsV2) {
      need(bridge && agentsEnabled());
      const { rows } = await tx.query(
        `SELECT r.id AS "roomId",left(r.id,8) AS label,r.state,r.revision,
        floor(extract(epoch FROM r.expires)*1000)::float8 AS "expiresAtMs"
        FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
        WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND NOT m.invited AND NOT m.withdrawn
        AND m.role<>'observer' AND NOT r.reopen_required AND r.state<>'ended' AND r.expires>clock_timestamp()
        ORDER BY r.expires,r.id`,
        [t, me.uid, me.epoch],
      );
      return { agentsV2: true, rooms: rows };
    }
    const { rows } = await tx.query(
      `SELECT r.id AS "roomId",m.slot,left(r.id,8) AS label,r.state,r.revision,
 floor(extract(epoch FROM r.expires)*1000)::float8 AS "expiresAtMs",coalesce(m.device=$4 AND m.consent,false) AS "boundHere"
 FROM room r JOIN room_binding m ON m.tenant=r.tenant AND m.room=r.id
 WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND m.legacy AND m.state='active' AND NOT r.reopen_required AND (NOT r.managed OR $5) AND NOT m.withdrawn AND r.state<>'ended' AND r.expires>clock_timestamp()
 ORDER BY r.expires,r.id`,
      [t, me.uid, me.epoch, me.id, agentsEnabled()],
    );
    return { rooms: rows };
  }
  const key = [t, b.roomId];
  const {
    rows: [device],
  } = await tx.query(
    "SELECT id,uid FROM duet_device WHERE tenant=$1 AND token_hash=$2 AND uid IS NOT NULL",
    [t, digest],
  );
  need(device, "设备未授权", 401);
  // T01 (#134): task_offers is a pure read of the caller's own non-terminal
  // tasks. It runs before the generic room/member/refresh preamble so it never
  // pauses, sweeps or writes anything and so observer/missing cases keep their
  // distinct 403/404 answers. Switch intersection and negotiation must hold.
  if (b.op === "task_offers") {
    need(
      tasksEnabled() &&
        negotiate(process.env, { agentsV2: true, collabV1: true }).pushCollab &&
        collabSchedulingEnabled(),
      "协议不匹配",
      400,
    );
    const caller = await authenticate();
    const member = await tx.query<{ role: string }>(
      `SELECT role FROM room_member
       WHERE tenant=$1 AND room=$2 AND uid=$3 AND NOT withdrawn AND NOT invited`,
      [t, b.roomId, caller.uid],
    );
    need(member.rowCount, "未找到", 404);
    need(member.rows[0].role !== "observer", "未授权", 403);
    return taskOffersTx(tx, t, b.roomId, caller.uid);
  }
  // T04 (#136): device task dispatch. Same early-branch contract as
  // task_offers: only device auth (401), the shared switch intersection +
  // negotiation (400 协议不匹配), membership (404) and observer (403) run
  // before the dispatch transaction; every transaction takes the room lock
  // itself (advisory + room FOR UPDATE), reuses the live roster computed by
  // duet.ts and runs the same directory/roster/epoch authorization chain as
  // the web task access (drift/stale directory pauses and rejects 404) before
  // the idempotency ledger or any write.
  if (
    b.op === "task_todo" ||
    b.op === "task_claim" ||
    b.op === "task_heartbeat" ||
    b.op === "task_submit" ||
    b.op === "task_release"
  ) {
    need(
      tasksEnabled() &&
        negotiate(process.env, { agentsV2: true, collabV1: true }).pushCollab &&
        collabSchedulingEnabled(),
      "协议不匹配",
      400,
    );
    const caller = await authenticate();
    const member = await tx.query<{ role: string }>(
      `SELECT role FROM room_member
       WHERE tenant=$1 AND room=$2 AND uid=$3 AND NOT withdrawn AND NOT invited`,
      [t, b.roomId, caller.uid],
    );
    need(member.rowCount, "未找到", 404);
    need(member.rows[0].role !== "observer", "未授权", 403);
    const who: TaskCaller = {
      uid: caller.uid,
      epoch: caller.epoch,
      deviceId: caller.id,
    };
    if (b.op === "task_todo") {
      const todo: RoomTaskTodo | undefined = await todoTx(
        tx,
        t,
        b.roomId,
        who,
        roster,
      );
      need(todo, "未找到", 404);
      return todo;
    }
    const outcome: RoomTaskDispatchResult | undefined =
      b.op === "task_claim"
        ? await claimTx(tx, t, b.roomId, who, b, roster)
        : b.op === "task_heartbeat"
          ? await heartbeatTx(tx, t, b.roomId, who, b, roster)
          : b.op === "task_submit"
            ? await submitTx(tx, t, b.roomId, who, b, roster)
            : await releaseTx(tx, t, b.roomId, who, b, roster);
    need(outcome, "未找到", 404);
    if (outcome.code === "ok" || outcome.code === "replayed") return outcome;
    return dispatchReject(outcome);
  }
  // D01 (#163): bounded relay state machine. A parallel branch with the same
  // early-branch contract as the T04 dispatch ops above: device auth (401),
  // the shared switch intersection + negotiation (400 协议不匹配), membership
  // (404) and observer (403) run before the relay transaction; every write
  // op then takes the room lock itself (advisory + room FOR UPDATE), re-checks
  // the directory/roster chain and the idempotency ledger inside
  // packages/db/room-relay.ts. task_relay_get is a pure read (no writes).
  if (
    b.op === "task_relay_propose" ||
    b.op === "task_relay_confirm" ||
    b.op === "task_relay_result" ||
    b.op === "task_relay_control" ||
    b.op === "task_relay_get"
  ) {
    need(
      tasksEnabled() &&
        negotiate(process.env, { agentsV2: true, collabV1: true }).pushCollab &&
        collabSchedulingEnabled(),
      "协议不匹配",
      400,
    );
    const caller = await authenticate();
    const member = await tx.query<{ role: string }>(
      `SELECT role FROM room_member
       WHERE tenant=$1 AND room=$2 AND uid=$3 AND NOT withdrawn AND NOT invited`,
      [t, b.roomId, caller.uid],
    );
    need(member.rowCount, "未找到", 404);
    need(member.rows[0].role !== "observer", "未授权", 403);
    const who: RelayCaller = {
      uid: caller.uid,
      epoch: caller.epoch,
      deviceId: caller.id,
    };
    const outcome = await relayOpTx(
      tx,
      t,
      b.roomId,
      who,
      b as RelayCommand,
      roster,
    );
    need(outcome, "未找到", 404);
    if (outcome.code === "ok" || outcome.code === "replayed") return outcome;
    return relayReject(outcome);
  }
  // B06 (#155): invitation ops are gated by the shared switch intersection
  // before any member, roster or room work and before any write; off is an
  // empty 404. Legacy envelopes never reach this branch.
  if (
    b.op === "room_inbox" ||
    b.op === "room_decide" ||
    b.op === "room_receipt"
  )
    need(invitationsEnabled());
  if (b.op === "room_bind" || b.op === "room_agent_bind")
    await bindingLock(tx, t, device.id);
  const member = await tx.query(
    "SELECT 1 FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3 AND NOT withdrawn AND NOT invited",
    [...key, device.uid],
  );
  if (member.rowCount) {
    const {
      rows: [locked],
    } = await tx.query(
      "SELECT managed,origin FROM room WHERE tenant=$1 AND id=$2 AND state<>'ended' AND expires>now() FOR UPDATE",
      key,
    );
    if (locked?.managed || (locked && "agentsV2" in b))
      need(
        bridge &&
          agentsEnabled() &&
          // B11 (#159): a web-origin room has no group roster to fetch; the
          // bridge verifies it from the directory and its own member rows.
          (locked?.origin === "web" ? roster === undefined : !!roster) &&
          (await bridge.reauthorize(tx, b.roomId, roster)),
      );
  }
  const room = member.rowCount ? await refreshRoom(tx, t, b.roomId) : undefined;
  const me = await authenticate();
  const v2Call = "agentsV2" in b && b.agentsV2 === true;
  if (b.op === "room_result") need(v2Call === !!b.agentId, "协议不匹配", 400);
  // Collab jobs are visible only to a v2 device that negotiated collabV1 while
  // WB_ROOM_COLLAB_V1 and the room switches are on. Every legacy envelope
  // (room_poll, room_agent_poll/room_result without collabV1) is fenced out.
  let pushCollab = false;
  if (b.op === "room_agent_poll" || b.op === "room_result") {
    if (b.collabV1 === true) {
      if (!v2Call) need(false, "协议不匹配", 400);
      pushCollab =
        negotiate(process.env, { agentsV2: true, collabV1: true }).pushCollab &&
        collabSchedulingEnabled();
    }
  }
  // B03 (#154): profile bindings / topic narrowing on room_agents and
  // room_agent_bind. Same switch intersection; when the capability is off the
  // old shape is returned unchanged and new fields are rejected before any
  // write.
  const profileOn = profileBindingsEnabled();
  let profilesNegotiated = false;
  if (b.op === "room_agents" || b.op === "room_agent_bind") {
    const hasProfileFields =
      b.op === "room_agent_bind" &&
      (b.profileId !== undefined || b.topicId !== undefined);
    if (hasProfileFields && b.collabV1 !== true) need(false, "协议不匹配", 400);
    if (hasProfileFields && !profileOn) need(false, "协议不匹配", 400);
    profilesNegotiated = profileOn && b.collabV1 === true;
  }
  need(
    room &&
      !room.reopen_required &&
      (agentsEnabled() || (!room.managed && !v2Call)),
  );
  const person = await tx.query(
    "SELECT 1 FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3 AND epoch=$4 AND NOT withdrawn AND NOT invited AND role<>'observer'",
    [...key, me.uid, me.epoch],
  );
  need(person.rowCount);
  const { rows: agents } = await tx.query(
    `SELECT agent_id AS "agentId",alias AS slot,uid,role_text AS "roleText",device,consent,state,legacy,mode,position,profile_id AS "profileId" FROM room_binding WHERE tenant=$1 AND room=$2 ORDER BY position,alias`,
    key,
  );
  const mine = agents.filter((a) => a.uid === me.uid);
  // B06 (#155): own inbox / decision / receipt. The generic gate above already
  // locked the live room row (refreshRoom), verified the member and the role.
  if (
    b.op === "room_inbox" ||
    b.op === "room_decide" ||
    b.op === "room_receipt"
  ) {
    if (b.op === "room_inbox") return inboxTx(tx, t, b.roomId, me.uid);
    if (b.op === "room_receipt") {
      const receipt = await receiptTx(tx, t, b.roomId, me.id, b.jobId);
      need(receipt, "未找到", 404);
      return receipt;
    }
    const payload: Record<string, unknown> = {
      requestId: b.requestId,
      expectedRevision: b.expectedRevision,
      action: b.action,
    };
    if (b.text !== undefined) payload.text = b.text;
    if (b.agentId !== undefined) payload.agentId = b.agentId;
    const parsed = invitationAction.safeParse(payload);
    need(parsed.success, "协议不匹配", 400);
    const outcome = await actInvitationTx(
      tx,
      t,
      b.roomId,
      me.uid,
      b.inviteId,
      parsed.data,
    );
    need(outcome, "未找到", 404);
    return outcome;
  }
  if (b.op === "room_agents") {
    if (profilesNegotiated) {
      const states = await loadBindingStates(tx, t, b.roomId, {
        scope: "view",
        uid: me.uid,
      });
      return {
        agentsV2: true as const,
        collabV1: true as const,
        agents: states.flatMap((state) => {
          const boundHere = state.device === me.id && !state.legacy;
          const topicIds: (string | null)[] = state.topics.length
            ? state.topics.map((item) => item.topicId)
            : [null];
          return topicIds.map((topicId) => ({
            agentId: state.agentId,
            alias: state.alias,
            roleText: state.roleText,
            state: state.state,
            position: state.position,
            boundHere,
            legacy: state.legacy,
            ...(state.profile === "valid" && state.profileIdRaw
              ? { profileId: state.profileIdRaw }
              : {}),
            displayName: state.displayName,
            topicId,
            availability: state.availability,
            lastSeenAt: state.lastSeenAt,
          }));
        }),
      };
    }
    return {
      agentsV2: true,
      agents: mine.map(
        ({ agentId, slot, roleText, state, position, device, legacy }) => ({
          agentId,
          alias: slot,
          roleText,
          state,
          position,
          boundHere: device === me.id && !legacy,
          legacy,
        }),
      ),
    };
  }
  if (b.op === "room_agent_bind") {
    const a = agents.find((a) => a.slot === b.alias);
    need(!a || a.uid === me.uid, "只能绑定本人", 403);
    need(!b.agentId || b.agentId === a?.agentId, "身份不匹配", 409);
    need(
      !a ||
        !a.device ||
        (!a.legacy && a.device === me.id && b.agentId === a.agentId),
      "别名已使用",
      409,
    );
    need(a || (mine.length < 2 && agents.length < 6), "超过上限", 409);
    const id = a?.agentId ?? randomUUID();
    // B03 validation happens before any write: a rejected profile or topic
    // leaves room, room_agent and room_agent_topic untouched.
    if (
      profilesNegotiated &&
      b.profileId !== undefined &&
      b.profileId !== null
    ) {
      const resolved = await resolveBindProfile(tx, t, me.uid, b.profileId);
      need(resolved.status !== "forbidden", "仅可绑定本人启用名片", 403);
      need(resolved.status !== "inactive", "名片已停用", 409);
      need(
        !(await profileInUse(tx, t, b.roomId, b.profileId, id)),
        "名片已绑定其他 Agent",
        409,
      );
    }
    if (profilesNegotiated && b.topicId !== undefined)
      need(
        await activeTopicExists(tx, t, b.roomId, b.topicId),
        "话题不可用",
        409,
      );
    const nextProfile =
      b.profileId === undefined ? (a?.profileId ?? null) : b.profileId;
    const wasOffline = profilesNegotiated
      ? await deviceWasOffline(tx, t, b.roomId, me.uid, me.id)
      : false;
    if (a && a.device && a.mode !== b.mode)
      await pauseRoom(tx, t, b.roomId, "已暂停");
    need(a || !room.remaining, "讨论中不能新增", 409);
    await tx.query(
      "UPDATE room SET managed=true WHERE tenant=$1 AND id=$2",
      key,
    );
    await tx.query(
      `INSERT INTO room_agent(tenant,room,uid,agent_id,alias,device,mode,role_text,position,consent,seen,profile_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,ascii($5)-64,true,clock_timestamp(),$9)
      ON CONFLICT(tenant,room,agent_id) DO UPDATE SET legacy=false,device=excluded.device,mode=excluded.mode,
        role_text=excluded.role_text,consent=true,seen=excluded.seen,profile_id=excluded.profile_id`,
      [...key, me.uid, id, b.alias, me.id, b.mode, b.roleText, nextProfile],
    );
    if (profilesNegotiated && b.topicId !== undefined)
      await tx.query(
        `INSERT INTO room_agent_topic(tenant,room,agent_id,topic_id)
         VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [...key, id, b.topicId],
      );
    await tx.query("INSERT INTO room_audit VALUES($1,$2,$3,'bind',$4)", [
      ...key,
      me.uid,
      id,
    ]);
    if (profilesNegotiated) {
      await deviceHeartbeat(tx, t, b.roomId, me.uid, me.id, wasOffline);
      const [state] = await loadBindingStates(tx, t, b.roomId, {
        scope: "view",
        uid: me.uid,
        agentId: id,
      });
      return {
        ok: true,
        agentId: id,
        agentsV2: true,
        collabV1: true,
        ...(state?.profile === "valid" && nextProfile
          ? { profileId: nextProfile }
          : {}),
        displayName: state?.displayName ?? TEMPORARY_AGENT_NAME,
        topicId: b.topicId ?? null,
        boundHere: true,
        availability: state?.availability ?? "online",
        lastSeenAt: state?.lastSeenAt ?? null,
      };
    }
    return { ok: true, agentId: id, agentsV2: true };
  }
  if (
    b.op === "room_report_get" ||
    b.op === "room_report_decide" ||
    b.op === "room_report_submit" ||
    b.op === "room_report_receipt"
  ) {
    need(
      reportsEnabled() &&
        negotiate(process.env, { agentsV2: true, collabV1: true }).pushCollab &&
        collabSchedulingEnabled(),
      "协议不匹配",
      400,
    );
    // The room row is already locked FOR UPDATE by refreshRoom above; this
    // read only adds the columns the report decision needs (chat_id, roster
    // snapshot, sync_policy, expiry).
    const reportRoom = await loadReportRoom(tx, t, b.roomId);
    need(reportRoom, "未找到", 404);
    if (b.op === "room_report_get") {
      const view = await deviceReportGet(tx, t, me.uid, reportRoom, b.reportId);
      need(view, "未找到", 404);
      return view;
    }
    if (b.op === "room_report_receipt") {
      // Read-only reconciliation entry: never resends, inserts or advances a
      // snapshot. Only the owner device or an author device of the same report
      // may read it; anyone else answers 404.
      const receipt = await reportReceiptQuery(
        tx,
        t,
        reportRoom,
        me.uid,
        b.reportId,
        b.sourceEventId,
      );
      need(receipt, "未找到", 404);
      return receipt;
    }
    if (b.op === "room_report_submit") {
      // Re-check strict payload semantics (terminal basis pairing and manual
      // approval version) before any write; unknown keys never reach here.
      const payload = reportSubmitPayload.safeParse({
        reportId: b.reportId,
        sourceEventId: b.sourceEventId,
        policyVersion: b.policyVersion,
        phase: b.phase,
        ...(b.terminalBasis !== undefined
          ? { terminalBasis: b.terminalBasis }
          : {}),
        artifactVersion: b.artifactVersion,
        occurredAt: b.occurredAt,
        summary: b.summary,
        ...(b.manualApproval !== undefined
          ? { manualApproval: b.manualApproval }
          : {}),
      });
      need(payload.success, "协议不匹配", 400);
      const submitted = await reportSubmitTx(
        tx,
        t,
        reportRoom,
        { id: me.id, uid: me.uid },
        payload.data,
      );
      if (
        submitted.code === "ok" ||
        submitted.code === "replayed" ||
        submitted.code === "review"
      )
        return submitted;
      if (submitted.code === "not_found")
        return deliveryReject({ status: 404, message: "未找到" });
      if (submitted.code === "invalid")
        return deliveryReject({
          status: 400,
          message: "协议不匹配",
          code: "invalid",
        });
      if (submitted.code === "denied")
        return deliveryReject({
          status: 403,
          message: "未授权",
          code: "forbidden",
        });
      return deliveryReject(
        reportSubmitRejects[submitted.code] ?? {
          status: 409,
          message: "请求被拒绝",
          code: "unavailable",
        },
      );
    }
    // Strict schemas reject unrecognised keys even when their value is
    // undefined, so only defined payload fields are forwarded.
    const actPayload: Record<string, unknown> = {
      action: b.decision,
      requestId: b.requestId,
    };
    const optionalActFields = [
      "expectedVersion",
      "mode",
      "audience",
      "trigger",
      "expiresAtMs",
      "taskExpiresAtMs",
      "text",
      "planId",
      "maxAudience",
      "consent",
    ] as const;
    for (const key of optionalActFields) {
      if (b[key] !== undefined) actPayload[key] = b[key];
    }
    const parsed = reportAct.safeParse(actPayload);
    need(parsed.success, "协议不匹配", 400);
    const result = await deviceReportDecide(
      tx,
      t,
      me.uid,
      reportRoom,
      b.reportId,
      parsed.data,
    );
    need(result, "未找到", 404);
    if (reportCodeStatus(result.code) !== 200) {
      const info = reportRpcRejects[result.code] ?? {
        status: 409,
        message: "请求被拒绝",
      };
      need(false, info.message, info.status);
    }
    return result;
  }
  const m = mine.find((a) =>
    v2Call ? !a.legacy && "agentId" in b && a.agentId === b.agentId : a.legacy,
  );
  need(
    m &&
      (m.state === "active" ||
        b.op === "room_agent_unbind" ||
        b.op === "room_unbind"),
    "未授权",
    403,
  );
  if (b.op === "room_bind") {
    need(m.slot === b.slot, "只能绑定本人槽位", 403);
    need(!m.device || m.device === me.id, "槽位已绑定", 409);
    await tx.query(
      "UPDATE room_member SET device=$4,mode=$5,consent=true,seen=clock_timestamp() WHERE tenant=$1 AND room=$2 AND uid=$3",
      [...key, me.uid, me.id, b.mode],
    );
    return ok;
  }
  need(m.device === me.id && m.consent, "设备未绑定", 403);
  if (b.op === "room_agent_unbind") {
    await tx.query(
      "UPDATE room_agent SET device=NULL,mode=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND agent_id=$3",
      [...key, b.agentId],
    );
    await tx.query("INSERT INTO room_audit VALUES($1,$2,$3,'unbind',$4)", [
      ...key,
      me.uid,
      b.agentId,
    ]);
    await pauseRoom(tx, t, b.roomId, "已暂停");
    return ok;
  }
  if (b.op === "room_unbind") {
    await tx.query(
      "UPDATE room_member SET device=NULL,mode=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND uid=$3",
      [...key, me.uid],
    );
    await pauseRoom(tx, t, b.roomId, "已暂停");
    return ok;
  }
  const { state, revision } = room;
  if (b.op === "room_poll" || b.op === "room_agent_poll") {
    if (pushCollab && b.op === "room_agent_poll") {
      // B03: one heartbeat for every non-legacy binding of this device in the
      // room, plus reconnect recheck bookkeeping. The claim SQL below stays
      // exactly as before: only this agent's own existing job can match.
      await deviceHeartbeat(tx, t, b.roomId, me.uid, me.id);
    } else if (v2Call)
      await tx.query(
        "UPDATE room_agent SET seen=clock_timestamp() WHERE tenant=$1 AND room=$2 AND agent_id=$3",
        [...key, m.agentId],
      );
    else
      await tx.query(
        "UPDATE room_member SET seen=clock_timestamp() WHERE tenant=$1 AND room=$2 AND uid=$3",
        [...key, me.uid],
      );
    const {
      rows: [job],
    } = await tx.query(
      `UPDATE room_job SET state='claimed',deadline=CASE WHEN state='pending' THEN clock_timestamp()+interval '5 minutes' ELSE deadline END
 WHERE tenant=$1 AND room=$2 AND revision=$3 AND slot=$4 AND device=$5 AND agent_id=$6 AND legacy=$7
 AND (state='pending' OR (state='claimed' AND deadline>clock_timestamp()))
 AND NOT EXISTS(SELECT 1 FROM room_outbox o JOIN room_event e USING(tenant,room,seq)
 WHERE o.tenant=$1 AND o.room=$2 AND e.source='web' AND o.state<>'delivered')
 AND NOT EXISTS(SELECT 1 FROM room_task_lease l WHERE l.tenant=$1 AND l.room=$2 AND l.agent_id=$6 AND l.state='active')
 AND EXISTS(SELECT 1 FROM room WHERE tenant=$1 AND id=$2 AND state='active' AND expires>clock_timestamp())
 AND ($8::boolean OR request IS NULL)
 RETURNING room AS "roomId",id AS "jobId",revision,slot,events${v2Call ? ' ,agent_id AS "agentId",role_text AS "roleText"' : ""}`,
      [...key, revision, m.slot, me.id, m.agentId, m.legacy, pushCollab],
    );
    return {
      state,
      revision,
      job: job ?? null,
      ...(pushCollab ? { collabV1: true as const } : {}),
    };
  }
  const conflict = "任务已失效或结果不一致";
  // A failure pauses in the submission transaction. Allow only an
  // identical retry while paused, fenced by the original revision.
  need(revision === b.revision, conflict, 409);
  const text =
    b.status === "ok"
      ? "【" + m.slot + " · Codex】\n" + b.text
      : { blocked: "答复已拦截", declined: "已拒绝答复", failed: "答复失败" }[
          b.status
        ];
  const args = [
    ...key,
    b.jobId,
    revision,
    m.slot,
    me.id,
    m.agentId,
    m.legacy,
    pushCollab,
  ];
  const {
    rows: [claimedJob],
  } = await tx.query(
    `SELECT j.deadline,o.text,j.purpose,j.summary,j.request::text AS request FROM room_job j LEFT JOIN room_outbox o
 ON j.tenant=o.tenant AND j.room=o.room AND j.id=o.id AND j.revision=o.revision
 WHERE j.tenant=$1 AND j.room=$2 AND j.id=$3 AND j.revision=$4 AND j.slot=$5 AND j.device=$6 AND j.agent_id=$7 AND j.legacy=$8 AND j.state IN ('claimed','delivered','failed')
 AND ($9::boolean OR j.request IS NULL)`,
    args,
  );
  need(
    claimedJob &&
      (state === "active" || (b.status !== "ok" && !claimedJob.deadline)),
    conflict,
    409,
  );
  const {
    rows: [policyRow],
  } = await tx.query<{ sync_policy: string; origin: string }>(
    "SELECT sync_policy,origin FROM room WHERE tenant=$1 AND id=$2",
    key,
  );
  const syncPolicy = policyRow?.sync_policy ?? "full";
  // B11 (#159): a web-origin room never waits for a group confirmation. Its
  // answers and its fixed failure receipts are confirmed for web delivery in
  // this same transaction (channel 'web', state 'delivered', remote_id NULL).
  const webOrigin = policyRow?.origin === "web";
  // W05 (#133): a summary job only produces a private draft. It allocates no
  // public seq, writes no outbox row, does not advance any cursor and cannot
  // fail or decline into a partial draft.
  if (claimedJob.purpose === "summary" && b.status === "ok") {
    const summary = parseSummaryJob(claimedJob.summary);
    need(summary, conflict, 409);
    if (!claimedJob.deadline) {
      const {
        rows: [prior],
      } = await tx.query<{ text: string }>(
        "SELECT text FROM room_summary WHERE tenant=$1 AND room=$2 AND job_id=$3",
        [...key, b.jobId],
      );
      need(prior !== undefined && prior.text === b.text, conflict, 409);
      return ok;
    }
    need(
      summaryDraftText.safeParse(b.text).success,
      "总结正文须为 1–" +
        SUMMARY_BODY_MAX +
        " 个 Unicode 码点，trim 后非空，禁止 NUL 与孤立代理码",
      400,
    );
    const {
      rows: [settled],
    } = await tx.query<{ id: string }>(
      "UPDATE room_job SET deadline=NULL,state='delivered' WHERE tenant=$1 AND room=$2 AND id=$3 AND state='claimed' AND deadline>statement_timestamp() RETURNING id",
      [...key, b.jobId],
    );
    need(settled, conflict, 409);
    await saveSummaryDraft(tx, t, {
      room: b.roomId,
      jobId: b.jobId,
      ownerUid: summary.ownerUid,
      agentId: m.agentId ?? null,
      floorSeq: summary.floorSeq,
      fromSeq: summary.fromSeq,
      toSeq: summary.toSeq,
      text: b.text,
    });
    await tx.query(
      "INSERT INTO room_audit VALUES($1,$2,$3,'summary_draft',$4)",
      [...key, me.uid, b.jobId],
    );
    // Summary job settled: clear the reconnect latch when no pending job
    // remains on this device.
    if (pushCollab)
      await recomputeDeviceRecheck(tx, t, b.roomId, me.uid, me.id);
    return ok;
  }
  if (!claimedJob.deadline) {
    need(claimedJob.text === text, conflict, 409);
    return ok;
  }
  if (b.status === "ok") need([...b.text].length <= 1200, "正文过长", 400);
  const {
    rows: [allocated],
  } = await tx.query(
    `WITH allocated AS (
       UPDATE room SET next_seq=next_seq+1 WHERE tenant=$1 AND id=$2 AND expires>statement_timestamp()
       AND EXISTS(SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND id=$3 AND state='claimed' AND deadline>statement_timestamp())
       RETURNING next_seq-1 AS seq
     ) UPDATE room_job SET deadline=NULL FROM allocated
       WHERE tenant=$1 AND room=$2 AND id=$3 RETURNING allocated.seq`,
    args.slice(0, 3),
  );
  need(allocated, conflict, 409);
  if (b.status !== "ok") await failJob(tx, t, b.roomId, b.jobId);
  // W05 (#133): under digest/notice an ok answer is confirmed for web delivery
  // in this same transaction (public answer event + delivered outbox with no
  // Feishu remote_id + cursor advance). No bridge or Feishu call happens and
  // no Feishu receipt is fabricated. Full policy keeps the一期 pending path.
  const restricted =
    b.status === "ok" &&
    claimedJob.purpose !== "summary" &&
    (syncPolicy !== "full" || webOrigin);
  if (restricted)
    await tx.query(
      `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid,category,channel,state,remote_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,'answer','web','delivered',NULL)`,
      [...key, b.jobId, revision, allocated.seq, text, randomUUID()],
    );
  else if (webOrigin)
    // Failure receipt of a web-origin room: same shape as a web-delivered
    // notice. failJob already paused the room; nothing is queued for Feishu.
    await tx.query(
      `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid,category,channel,state,remote_id)
       VALUES($1,$2,$3,$4,$5,$6,$7,'status','web','delivered',NULL)`,
      [...key, b.jobId, revision, allocated.seq, text, randomUUID()],
    );
  else
    await tx.query(
      `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid,category,channel)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,'feishu')`,
      [
        ...key,
        b.jobId,
        revision,
        allocated.seq,
        text,
        randomUUID(),
        b.status === "ok" ? "answer" : "status",
      ],
    );
  if (restricted) {
    await tx.query(
      "UPDATE room_job SET state='delivered' WHERE tenant=$1 AND id=$2",
      [t, b.jobId],
    );
    // B03: this job is settled before the next turn can be scheduled, so a
    // reconnect latch never blocks the freshly answered device.
    if (pushCollab)
      await recomputeDeviceRecheck(tx, t, b.roomId, me.uid, me.id);
    if (claimedJob.request) {
      // B02 collab turn: the shared advance publishes the public event at the
      // reserved seq, marks the turn delivered and schedules the next turn.
      await advanceCollabTx(tx, t, b.roomId, b.jobId, "web");
    } else {
      await commitPublicEvent(tx, {
        tenant: t,
        room: b.roomId,
        seq: allocated.seq,
        actor: m.slot,
        kind: "answer",
        text: b.text,
        revision,
      });
      await advance(tx, t, b.roomId, m.slot as Slot);
    }
    await tx.query(
      "INSERT INTO room_audit VALUES($1,$2,$3,'web_delivery',$4)",
      [...key, me.uid, b.jobId],
    );
  } else if (pushCollab) {
    // Submitted (awaiting delivery) or failed/cancelled jobs no longer count
    // as pending work: recompute the reconnect latch in the same transaction.
    await recomputeDeviceRecheck(tx, t, b.roomId, me.uid, me.id);
  }
  return ok;
}
