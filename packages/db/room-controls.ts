import type { PoolClient } from "pg";
import {
  controlMatrix,
  controlRequest,
  controlVerdict,
  payloadDigest,
  type CollabResult,
  type ControlPhase,
  type ControlRequest,
  type Delivery,
  type MemberRole,
  type ResultCode,
  type ScopeContext,
  type ScopeMember,
} from "../contracts/room-collab.ts";
import {
  canReplaceRequirement,
  controlGapLabel,
  controlNotice,
  controlPhaseOf,
  controlReceipt,
  controlTargetLabel,
  effectiveRequirements,
  interceptOf,
  remainingTurnsOf,
  stagedUntilOf,
  type ControlActorRef,
  type ControlCancelReason,
  type ControlNoticeVariant,
  type ControlReceipt,
  type ControlReceiptState,
  type RequirementEvent,
} from "../domain/room-controls.ts";
import {
  validateAgentTurnTarget,
  type RoomRoster,
} from "../domain/room-agents.ts";
import {
  collabActor,
  collabDirectoryFresh,
  collabResultOf,
  collabRevision,
  collabRosterSynced,
  collabSchedulingEnabled,
  loadCollabRoster,
  scheduleCollabTurnTx,
  type CollabRoom,
} from "./room.ts";
import { commitPublicEvent } from "./room-topics.ts";

// CTRL (#149): production entry for the frozen ControlRequest contract
// (append / replace / interrupt / pause / resume / end).
//
// submitControlTx runs in the caller's transaction which already holds the
// chat advisory lock and the room row lock (same lock order as B02); it never
// takes a second lock. Rules implemented here:
// - idempotent per (tenant, room, topic, actor, requestId) in room_control:
//   same payload replays the stored Result + Receipt verbatim (revision may
//   have moved on), a different payload returns conflict with no side effect;
// - directory freshness, roster sync, actor validity and topic ownership are
//   checked before the frozen controlVerdict decides ok / denied / expired /
//   closed / stale_revision;
// - append/replace never touch jobs, outbox or turns and never bump revision;
//   the delivered requirement is picked up by the next generation only;
// - pause is a collab pause (room paused, revision+1, submitted deliveries
//   stay queued and keep their revision aligned) and never sets
//   reopen_required;
// - interrupt invalidates only unsubmitted work, re-answers the same turn at
//   most once, and only reconciles the original receipt for submitted work;
// - end cancels unfinished work, keeps delivered history and marks attempted
//   but unconfirmed deliveries for manual check;
// - every receipt/notice is deterministic and never carries drafts, rejected
//   bodies, thread ids, devices or profiles.

export type CollabControlInput = {
  control: unknown;
  actorUid: string;
  actorEpoch: number;
  source: "web" | "feishu";
  roster?: string[];
  // Web callers pass their session hash so the staging window also respects
  // the personal authorization (session) expiry.
  sessionHash?: string;
};

export type CollabControlOutcome = {
  code: ResultCode;
  result: CollabResult | null;
  receipt?: ControlReceipt;
};

type ControlRequestRow = {
  id: string;
  tenant: string;
  room: string;
  topic_id: string;
  request_id: string;
  requester_uid: string;
  digest: string;
  mode: string;
  rounds: number;
  snapshot: unknown;
  state: string;
  next_turn: number;
  total_turns: number;
  terminal: string | null;
  pause_reason: string | null;
  result: CollabResult | null;
};

type ControlTurnRow = {
  tenant: string;
  room: string;
  request: string;
  turn_index: number;
  round: number;
  uid: string;
  agent_id: string | null;
  sees: string;
  state: string;
  job_id: string | null;
  seq: number | null;
  previous_seq: number | null;
  reissue_count: number;
  cancel_reason: string | null;
};

type ControlJobRow = {
  id: string;
  revision: number;
  slot: string;
  state: string;
  deadline: Date | null;
  request: string | null;
  turn: number | null;
  agent_id: string | null;
};

type ControlOutboxRow = {
  id: string;
  state: string;
  attempts: number;
  needs_check: boolean;
  revision: number;
  text: string;
};

type Progress = {
  invalidated: ControlActorRef | null;
  invalidatedLabel: string | null;
  next: ControlActorRef | null;
  nextLabel: string | null;
  remainingTurns: number;
};

type FinalizeStep = {
  resultCode: ResultCode;
  outcome?: string;
  seq?: number;
  // Effective requirement/reference seq a replace supersedes (explicit or
  // resolved default target); stored so later generations skip the old one.
  replacedSeq?: number | null;
  invalidated?: ControlActorRef | null;
  reissued?: boolean;
  next?: ControlActorRef | null;
  nextLabel?: string | null;
  stagedUntilMs?: number;
  receiptState?: ControlReceiptState | null;
  intercept?: string | null;
  cancelReason?: ControlCancelReason | null;
  variant?: ControlNoticeVariant;
  noticeOverride?: string | null;
};

type ControlContext = {
  tx: PoolClient;
  tenant: string;
  room: CollabRoom;
  control: ControlRequest;
  input: CollabControlInput;
  actorSlot: string | null;
  phase: ControlPhase;
  progress: Progress;
  intercept: string | null;
};

function sourceOf(input: CollabControlInput): string {
  return input.source === "web" ? "web" : "feishu";
}

function receiptStateOf(
  outbox: ControlOutboxRow | undefined,
): ControlReceiptState | null {
  if (!outbox) return null;
  if (outbox.needs_check || outbox.state === "uncertain") return "uncertain";
  if (outbox.state === "delivered") return "delivered";
  return "pending";
}

function targetRef(turn: ControlTurnRow): ControlActorRef {
  return turn.agent_id === null
    ? { uid: turn.uid }
    : { uid: turn.uid, agentId: turn.agent_id };
}

async function targetLabelOf(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  target: { uid: string; agentId?: string | null },
): Promise<string> {
  if (target.agentId) {
    const {
      rows: [row],
    } = await tx.query<{ alias: string }>(
      "SELECT alias FROM room_agent WHERE tenant=$1 AND room=$2 AND agent_id=$3",
      [tenant, roomId, target.agentId],
    );
    return controlTargetLabel(row?.alias);
  }
  const {
    rows: [row],
  } = await tx.query<{ slot: string | null }>(
    "SELECT slot FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3",
    [tenant, roomId, target.uid],
  );
  return controlTargetLabel(row?.slot);
}

async function currentRequest(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  topicId: string,
): Promise<ControlRequestRow | undefined> {
  const {
    rows: [row],
  } = await tx.query<ControlRequestRow>(
    `SELECT * FROM room_request WHERE tenant=$1 AND room=$2 AND topic_id=$3
       AND state IN ('active','paused')
     ORDER BY created_at,id LIMIT 1 FOR UPDATE`,
    [tenant, roomId, topicId],
  );
  return row;
}

async function currentTurn(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  req: ControlRequestRow | undefined,
): Promise<ControlTurnRow | undefined> {
  if (!req) return undefined;
  const {
    rows: [row],
  } = await tx.query<ControlTurnRow>(
    `SELECT * FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 FOR UPDATE`,
    [tenant, roomId, req.id, req.next_turn],
  );
  return row;
}

async function currentJob(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  req: ControlRequestRow | undefined,
  turn: ControlTurnRow | undefined,
): Promise<ControlJobRow | undefined> {
  if (!req || !turn) return undefined;
  const {
    rows: [row],
  } = await tx.query<ControlJobRow>(
    `SELECT id,revision,slot,state,deadline,request::text AS request,turn,agent_id::text AS agent_id
     FROM room_job WHERE tenant=$1 AND room=$2 AND request=$3 AND turn=$4
       AND state IN ('pending','claimed')
     ORDER BY scheduled_at DESC,id DESC LIMIT 1 FOR UPDATE`,
    [tenant, roomId, req.id, turn.turn_index],
  );
  return row;
}

async function jobOutbox(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  job: ControlJobRow | undefined,
): Promise<ControlOutboxRow | undefined> {
  if (!job) return undefined;
  const {
    rows: [row],
  } = await tx.query<ControlOutboxRow>(
    "SELECT id,state,attempts,needs_check,revision,text FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, roomId, job.id],
  );
  return row;
}

async function interceptOfTurn(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  req: ControlRequestRow | undefined,
  turn: ControlTurnRow | undefined,
): Promise<string | null> {
  if (!req || !turn || turn.state !== "failed") return null;
  const {
    rows: [row],
  } = await tx.query<{ text: string }>(
    `SELECT o.text FROM room_job j
     JOIN room_outbox o ON o.tenant=j.tenant AND o.room=j.room AND o.id=j.id AND o.revision=j.revision
     WHERE j.tenant=$1 AND j.room=$2 AND j.request=$3 AND j.turn=$4 AND j.state='failed'
     ORDER BY j.scheduled_at DESC,j.id DESC LIMIT 1`,
    [tenant, roomId, req.id, turn.turn_index],
  );
  return interceptOf(row?.text);
}

async function progressOf(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  req: ControlRequestRow | undefined,
  turn: ControlTurnRow | undefined,
): Promise<Progress> {
  if (!req)
    return {
      invalidated: null,
      invalidatedLabel: null,
      next: null,
      nextLabel: null,
      remainingTurns: 0,
    };
  const invalidated = turn ? targetRef(turn) : null;
  const invalidatedLabel = turn
    ? await targetLabelOf(tx, tenant, roomId, {
        uid: turn.uid,
        agentId: turn.agent_id,
      })
    : null;
  // A delivered turn no longer counts as a remaining (unanswered) turn.
  const currentNumber = turn
    ? turn.state === "delivered"
      ? turn.turn_index + 1
      : turn.turn_index
    : req.next_turn;
  const remainingTurns = remainingTurnsOf(req.total_turns, currentNumber);
  const nextIndex = turn ? turn.turn_index + 1 : req.next_turn;
  let next: ControlActorRef | null = null;
  let nextLabel: string | null = null;
  if (nextIndex <= req.total_turns) {
    const {
      rows: [row],
    } = await tx.query<{ uid: string; agent_id: string | null }>(
      "SELECT uid,agent_id FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4",
      [tenant, roomId, req.id, nextIndex],
    );
    if (row) {
      next =
        row.agent_id === null
          ? { uid: row.uid }
          : { uid: row.uid, agentId: row.agent_id };
      nextLabel = await targetLabelOf(tx, tenant, roomId, {
        uid: row.uid,
        agentId: row.agent_id,
      });
    }
  }
  return { invalidated, invalidatedLabel, next, nextLabel, remainingTurns };
}

// earliest of room expiry, the turn's current job deadline, the target's
// device authorization expiry and the caller's own session expiry.
async function stagedUntilFor(
  tx: PoolClient,
  tenant: string,
  room: CollabRoom,
  turn: ControlTurnRow | undefined,
  sessionHash: string | undefined,
): Promise<number | undefined> {
  const roomExpiresMs = room.expires ? new Date(room.expires).getTime() : null;
  let jobDeadlineMs: number | null = null;
  let deviceExpiresMs: number | null = null;
  if (turn) {
    const {
      rows: [job],
    } = await tx.query<{ deadline: Date | null }>(
      `SELECT deadline FROM room_job WHERE tenant=$1 AND room=$2 AND request=$3 AND turn=$4
       ORDER BY scheduled_at DESC,id DESC LIMIT 1`,
      [tenant, room.id, turn.request, turn.turn_index],
    );
    if (job?.deadline) jobDeadlineMs = new Date(job.deadline).getTime();
    const {
      rows: [device],
    } = await tx.query<{ expires: Date | null }>(
      `SELECT min(d.expires) AS expires FROM room_binding m
       JOIN duet_device d ON d.tenant=m.tenant AND d.id=m.device AND d.uid=m.uid AND d.epoch=m.epoch
       WHERE m.tenant=$1 AND m.room=$2 AND m.uid=$3 AND m.state='active' AND NOT d.revoked
         AND ($4::uuid IS NULL OR m.agent_id=$4)`,
      [tenant, room.id, turn.uid, turn.agent_id],
    );
    if (device?.expires) deviceExpiresMs = new Date(device.expires).getTime();
  }
  let sessionExpiresMs: number | null = null;
  if (sessionHash) {
    const {
      rows: [session],
    } = await tx.query<{ expires: Date | null }>(
      "SELECT least(until_at,absolute_until) AS expires FROM sessions WHERE tenant=$1 AND token_hash=$2",
      [tenant, sessionHash],
    );
    if (session?.expires)
      sessionExpiresMs = new Date(session.expires).getTime();
  }
  return stagedUntilOf({
    roomExpiresMs,
    jobDeadlineMs,
    deviceExpiresMs,
    sessionExpiresMs,
  });
}

// Keeps an already submitted collab answer's job and queued outbox aligned
// with the room revision after a collab pause/resume revision bump, so the
// bridge still reconciles the original receipt exactly once (and the room
// stays paused for new dispatch).
async function syncSubmittedRevision(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  revision: number,
): Promise<void> {
  const matched = `j.tenant=$1 AND j.room=$2 AND j.state='claimed' AND j.deadline IS NULL
    AND j.request IS NOT NULL AND o.tenant=j.tenant AND o.room=j.room AND o.id=j.id
    AND o.state='pending' AND o.channel='feishu'`;
  await tx.query(
    `UPDATE room_job j SET revision=$3 FROM room_outbox o WHERE ${matched}`,
    [tenant, roomId, revision],
  );
  await tx.query(
    `UPDATE room_outbox o SET revision=$3 FROM room_job j WHERE ${matched}`,
    [tenant, roomId, revision],
  );
}

// Human messages already public on the web keep their queued group delivery
// across a control state change (same rule as legacy cancelWork).
async function alignWebOutbox(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<void> {
  await tx.query(
    `UPDATE room_outbox o SET revision=r.revision FROM room r,room_event e
     WHERE o.tenant=$1 AND o.room=$2 AND o.state='pending'
       AND r.tenant=o.tenant AND r.id=o.room AND e.tenant=o.tenant AND e.room=o.room
       AND e.seq=o.seq AND e.source='web'`,
    [tenant, roomId],
  );
}

function buildScope(
  room: CollabRoom,
  topic: { owner: string },
  roster: RoomRoster,
  turn: ControlTurnRow | undefined,
  events: { seq: number; topic_id: string; delivery: string }[],
  callerUid: string,
): ScopeContext {
  const members: ScopeMember[] = roster.members.map((member) => {
    const role: MemberRole =
      member.role === "host" ||
      member.role === "member" ||
      member.role === "observer"
        ? member.role
        : "left";
    return {
      uid: member.uid,
      role,
      authorized: member.authorized === true,
      agents: roster.agents
        .filter((agent) => agent.uid === member.uid && agent.state === "active")
        .map((agent) => agent.agentId),
    };
  });
  const self = members.find((member) => member.uid === callerUid);
  return {
    roomId: room.id,
    // The topic was loaded by (tenant, room, id): it always belongs to this
    // room, anything else is denied before the verdict.
    topicRoomId: room.id,
    topicOwnerUid: topic.owner,
    // Only the target of the current turn may interrupt their own work.
    draftOwners: turn ? [turn.uid] : [],
    revision: room.revision,
    expired: !room.live,
    ended: room.state === "ended",
    locked: room.reopen_required,
    rosterKnown: true,
    authorizationKnown: true,
    caller: { uid: callerUid, role: self?.role ?? "left" },
    members,
    events: events.map((event) => ({
      seq: event.seq,
      topicId: event.topic_id,
      delivery: event.delivery as Delivery,
    })),
  };
}

async function replacementTargetAuthor(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  topicId: string,
  control: ControlRequest,
  req: ControlRequestRow | undefined,
  topicOwner: string,
): Promise<{ author: string | undefined; seq?: number }> {
  const { rows: events } = await tx.query<
    RequirementEvent & { author_uid: string | null }
  >(
    `SELECT e.seq,e.kind,e.author_uid,
            CASE WHEN o.needs_check THEN 'uncertain' ELSE coalesce(o.state,'delivered') END AS delivery,
            c.source_seq AS "sourceSeq"
     FROM room_event e
     LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
     LEFT JOIN room_control c ON c.tenant=e.tenant AND c.room=e.room AND c.action='replace'
       AND (c.result->>'seq') IS NOT NULL AND (c.result->>'seq')::int=e.seq
     WHERE e.tenant=$1 AND e.room=$2 AND e.topic_id=$3 AND e.kind IN ('question','append','replace')
     ORDER BY e.seq`,
    [tenant, roomId, topicId],
  );
  if (control.sourceSeq !== undefined) {
    const target = events.find((event) => event.seq === control.sourceSeq);
    return target
      ? { author: target.author_uid ?? undefined, seq: target.seq }
      : { author: undefined };
  }
  const latest = effectiveRequirements(events, 1).at(-1);
  if (latest)
    return { author: latest.author_uid ?? undefined, seq: latest.seq };
  const questionSeq = (req?.result as { seq?: number } | null)?.seq;
  const question =
    questionSeq !== undefined
      ? events.find(
          (event) => event.seq === questionSeq && event.kind === "question",
        )
      : events.filter((event) => event.kind === "question").at(-1);
  if (question)
    return { author: question.author_uid ?? undefined, seq: question.seq };
  return { author: topicOwner };
}

async function finalizeControl(
  ctx: ControlContext,
  step: FinalizeStep,
): Promise<CollabControlOutcome> {
  const { tx, tenant, room, control, input, phase, progress } = ctx;
  const outcome = step.outcome ?? controlMatrix[control.action][phase].code;
  const revision = await collabRevision(tx, tenant, room.id, room.revision);
  const result = collabResultOf(
    control.requestId,
    control.roomId,
    control.topicId,
    revision,
    step.resultCode,
    {
      ...(step.seq !== undefined ? { seq: step.seq } : {}),
      outcome,
    },
  );
  const receipt = controlReceipt({
    action: control.action,
    phase,
    resultCode: step.resultCode,
    outcome,
    invalidated: step.invalidated ?? null,
    invalidatedLabel: progress.invalidatedLabel,
    reissued: step.reissued === true,
    next: step.next !== undefined ? step.next : progress.next,
    nextLabel:
      step.nextLabel !== undefined ? step.nextLabel : progress.nextLabel,
    remainingTurns: progress.remainingTurns,
    ...(step.stagedUntilMs !== undefined
      ? { stagedUntilMs: step.stagedUntilMs }
      : {}),
    receiptState: step.receiptState ?? null,
    intercept: step.intercept ?? null,
    cancelReason: step.cancelReason ?? null,
    ...(step.variant !== undefined ? { variant: step.variant } : {}),
    noticeOverride: step.noticeOverride ?? null,
  });
  await tx.query(
    `INSERT INTO room_control(tenant,room,topic_id,actor_uid,request_id,digest,action,source_seq,result,receipt)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      tenant,
      room.id,
      control.topicId,
      input.actorUid,
      control.requestId,
      payloadDigest(control),
      control.action,
      step.replacedSeq ?? control.sourceSeq ?? null,
      JSON.stringify(result),
      JSON.stringify(receipt),
    ],
  );
  return { code: step.resultCode, result, receipt };
}

export async function submitControlTx(
  tx: PoolClient,
  tenant: string,
  input: CollabControlInput,
): Promise<CollabControlOutcome> {
  if (!collabSchedulingEnabled()) return { code: "denied", result: null };
  const parsed = controlRequest.safeParse(input.control);
  if (!parsed.success) return { code: "invalid", result: null };
  const control: ControlRequest = parsed.data;
  const {
    rows: [room],
  } = await tx.query<CollabRoom>(
    `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
    [tenant, control.roomId],
  );
  if (!room) return { code: "denied", result: null };
  const resultOf = async (
    code: ResultCode,
    extra: { seq?: number; outcome?: string } = {},
  ) =>
    collabResultOf(
      control.requestId,
      control.roomId,
      control.topicId,
      await collabRevision(tx, tenant, room.id, room.revision),
      code,
      extra,
    );
  const deny = async (): Promise<CollabControlOutcome> => ({
    code: "denied",
    result: await resultOf("denied"),
  });

  // Idempotency scope: tenant + room + topic + actor + requestId. A replay
  // returns the stored Result + Receipt verbatim and does not require
  // expectedRevision to still be current.
  const digest = payloadDigest(control);
  const {
    rows: [stored],
  } = await tx.query<{
    digest: string;
    result: CollabResult;
    receipt: ControlReceipt | null;
  }>(
    `SELECT digest,result,receipt FROM room_control
     WHERE tenant=$1 AND room=$2 AND topic_id=$3 AND actor_uid=$4 AND request_id=$5`,
    [tenant, room.id, control.topicId, input.actorUid, control.requestId],
  );
  if (stored) {
    if (stored.digest !== digest)
      return { code: "conflict", result: await resultOf("conflict") };
    return {
      code: "replayed",
      result: stored.result,
      ...(stored.receipt ? { receipt: stored.receipt } : {}),
    };
  }

  if (!(await collabDirectoryFresh(tx, tenant))) return deny();
  if (!(await collabRosterSynced(tx, tenant, room, input.roster)))
    return deny();
  const actor = await collabActor(
    tx,
    tenant,
    room,
    input.actorUid,
    input.actorEpoch,
  );
  if (!actor.ok) return deny();
  const {
    rows: [topic],
  } = await tx.query<{ id: string; owner: string; state: string }>(
    "SELECT id,owner,state FROM room_topic WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, room.id, control.topicId],
  );
  if (!topic) return deny();

  const roster = await loadCollabRoster(tx, tenant, room.id);
  const req = await currentRequest(tx, tenant, room.id, control.topicId);
  const turn = await currentTurn(tx, tenant, room.id, req);
  const job = await currentJob(tx, tenant, room.id, req, turn);
  const outbox = await jobOutbox(tx, tenant, room.id, job);
  const phase = controlPhaseOf(turn, job, outbox);
  const { rows: scopeEvents } = await tx.query<{
    seq: number;
    topic_id: string;
    delivery: string;
  }>(
    `SELECT e.seq,e.topic_id::text AS topic_id,
            CASE WHEN o.needs_check THEN 'uncertain' ELSE coalesce(o.state,'delivered') END AS delivery
     FROM room_event e LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
     WHERE e.tenant=$1 AND e.room=$2 AND e.topic_id=$3 ORDER BY e.seq`,
    [tenant, room.id, control.topicId],
  );
  const scope = buildScope(
    room,
    topic,
    roster,
    turn,
    scopeEvents,
    input.actorUid,
  );
  const verdict = controlVerdict(control, scope);
  if (verdict !== "ok")
    return { code: verdict, result: await resultOf(verdict) };
  if (topic.state === "ended")
    return { code: "closed", result: await resultOf("closed") };

  const progress = await progressOf(tx, tenant, room.id, req, turn);
  const intercept = await interceptOfTurn(tx, tenant, room.id, req, turn);
  const ctx: ControlContext = {
    tx,
    tenant,
    room,
    control,
    input,
    actorSlot: actor.slot,
    phase,
    progress,
    intercept,
  };
  const actorName = actor.slot ?? "member";
  const commitEvent = (
    kind: string,
    text: string,
    revision: number,
  ): Promise<{ seq: number }> =>
    commitPublicEvent(tx, {
      tenant,
      room: room.id,
      topicId: control.topicId,
      authorUid: input.actorUid,
      actor: actorName,
      kind,
      text,
      revision,
      source: sourceOf(input),
    });

  switch (control.action) {
    case "append":
    case "replace": {
      const text = control.text ?? "";
      let replacedSeq: number | undefined;
      if (control.action === "replace") {
        const target = await replacementTargetAuthor(
          tx,
          tenant,
          room.id,
          control.topicId,
          control,
          req,
          topic.owner,
        );
        // Only the original author may replace their own requirement; the
        // host or topic owner cannot rewrite somebody else's requirement.
        if (!canReplaceRequirement(target.author, input.actorUid))
          return deny();
        replacedSeq = target.seq;
      }
      const event = await commitEvent(control.action, text, room.revision);
      const outcome =
        req === undefined
          ? "recorded"
          : controlMatrix[control.action][phase].code;
      const notice = controlNotice({
        action: control.action,
        phase,
        variant: req === undefined ? "no_request" : "normal",
        nextLabel: progress.nextLabel,
        remainingTurns: progress.remainingTurns,
      });
      return finalizeControl(ctx, {
        resultCode: "ok",
        outcome,
        seq: event.seq,
        ...(replacedSeq !== undefined ? { replacedSeq } : {}),
        invalidated: null,
        reissued: false,
        noticeOverride: notice,
      });
    }

    case "interrupt": {
      if (!req || !turn) {
        const notice = controlNotice({
          action: "interrupt",
          phase,
          variant: "no_request",
          nextLabel: null,
          remainingTurns: 0,
        });
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: "preserved",
          invalidated: null,
          reissued: false,
          variant: "no_request",
          noticeOverride: notice,
        });
      }
      if (phase === "submitted") {
        // Already submitted: never withdraw or re-send under a new jobId; only
        // reconcile the original receipt.
        const receiptState = receiptStateOf(outbox) ?? "pending";
        return finalizeControl(ctx, {
          resultCode: "uncertain",
          outcome: "uncertain",
          invalidated: null,
          reissued: false,
          receiptState,
          noticeOverride: controlNotice({
            action: "interrupt",
            phase,
            receiptState,
            nextLabel: progress.nextLabel,
            remainingTurns: progress.remainingTurns,
          }),
        });
      }
      if (phase === "delivered") {
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: "preserved",
          invalidated: null,
          reissued: false,
          noticeOverride: controlNotice({
            action: "interrupt",
            phase,
            nextLabel: progress.nextLabel,
            remainingTurns: progress.remainingTurns,
          }),
        });
      }
      if (phase === "previewing") {
        // Drafts stay on the member's own device: the server can only record
        // the fixed discard notice and keep the same awaiting_human turn.
        const {
          rows: [bumped],
        } = await tx.query<{ revision: number }>(
          "UPDATE room SET revision=revision+1 WHERE tenant=$1 AND id=$2 RETURNING revision",
          [tenant, room.id],
        );
        const notice = controlNotice({
          action: "interrupt",
          phase,
          invalidatedLabel: progress.invalidatedLabel,
          nextLabel: progress.nextLabel,
          remainingTurns: progress.remainingTurns,
          cancelReason: "interrupted",
          intercept,
        });
        const event = await commitEvent("interrupt", notice, bumped.revision);
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: "discarded",
          seq: event.seq,
          invalidated: progress.invalidated,
          reissued: false,
          noticeOverride: notice,
        });
      }
      // phase === "generating"
      if (turn.reissue_count >= 1) {
        const notice = controlNotice({
          action: "interrupt",
          phase,
          variant: "already_reissued",
          nextLabel: progress.nextLabel,
          remainingTurns: progress.remainingTurns,
        });
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: "reissued",
          invalidated: null,
          reissued: false,
          variant: "already_reissued",
          noticeOverride: notice,
        });
      }
      if (room.state !== "active") {
        // Paused: nothing can be redispatched now and the single re-answer is
        // not consumed.
        const notice = controlNotice({
          action: "interrupt",
          phase,
          variant: "paused_hold",
          nextLabel: progress.nextLabel,
          remainingTurns: progress.remainingTurns,
        });
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: "preserved",
          invalidated: null,
          reissued: false,
          variant: "paused_hold",
          noticeOverride: notice,
        });
      }
      if (job)
        await tx.query(
          "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND room=$2 AND id=$3 AND state IN ('pending','claimed')",
          [tenant, room.id, job.id],
        );
      await tx.query(
        `UPDATE room_request_turn SET state='pending', job_id=NULL,
           reissue_count=reissue_count+1, cancel_reason='interrupted', updated_at=clock_timestamp()
         WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4`,
        [tenant, room.id, req.id, turn.turn_index],
      );
      const {
        rows: [bumped],
      } = await tx.query<{ revision: number }>(
        "UPDATE room SET revision=revision+1 WHERE tenant=$1 AND id=$2 AND state='active' RETURNING revision",
        [tenant, room.id],
      );
      const notice = controlNotice({
        action: "interrupt",
        phase,
        invalidatedLabel: progress.invalidatedLabel,
        nextLabel: progress.nextLabel,
        remainingTurns: progress.remainingTurns,
        cancelReason: "interrupted",
        intercept,
      });
      const event = await commitEvent("interrupt", notice, bumped.revision);
      const dispatched = await scheduleCollabTurnTx(tx, tenant, room.id);
      return finalizeControl(ctx, {
        resultCode: "ok",
        outcome: dispatched ? "reissued" : "preserved",
        seq: event.seq,
        invalidated: progress.invalidated,
        reissued: dispatched,
        noticeOverride: notice,
      });
    }

    case "pause": {
      if (room.state !== "active") {
        const staged =
          phase === "generating" || phase === "previewing"
            ? await stagedUntilFor(tx, tenant, room, turn, input.sessionHash)
            : undefined;
        const receiptState = receiptStateOf(outbox);
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: "paused",
          invalidated: null,
          reissued: false,
          receiptState,
          ...(staged !== undefined ? { stagedUntilMs: staged } : {}),
          variant: "already_paused",
          noticeOverride: controlNotice({
            action: "pause",
            phase,
            variant: "already_paused",
            nextLabel: progress.nextLabel,
            remainingTurns: progress.remainingTurns,
            receiptState,
          }),
        });
      }
      // Only unsubmitted work is cancelled: a submitted answer keeps its queued
      // delivery (never cancelled, never marked needs_check) and delivered
      // history is untouched.
      const cancelled = await tx.query<{
        id: string;
        request: string | null;
        turn: number | null;
      }>(
        `UPDATE room_job SET state='cancelled'
         WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')
           AND (state='pending' OR deadline IS NOT NULL)
         RETURNING id,request::text AS request,turn`,
        [tenant, room.id],
      );
      for (const row of cancelled.rows)
        if (row.request && row.turn !== null)
          await tx.query(
            `UPDATE room_request_turn SET state='pending', job_id=NULL,
               cancel_reason='paused', updated_at=clock_timestamp()
             WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 AND state='scheduled'`,
            [tenant, room.id, row.request, row.turn],
          );
      const {
        rows: [paused],
      } = await tx.query<{ revision: number }>(
        "UPDATE room SET state='paused',revision=revision+1 WHERE tenant=$1 AND id=$2 AND state='active' RETURNING revision",
        [tenant, room.id],
      );
      if (req)
        await tx.query(
          `UPDATE room_request SET state='paused', pause_reason='member_paused', updated_at=clock_timestamp()
           WHERE tenant=$1 AND room=$2 AND id=$3 AND state='active'`,
          [tenant, room.id, req.id],
        );
      await syncSubmittedRevision(tx, tenant, room.id, paused.revision);
      await alignWebOutbox(tx, tenant, room.id);
      const staged =
        phase === "generating" || phase === "previewing"
          ? await stagedUntilFor(tx, tenant, room, turn, input.sessionHash)
          : undefined;
      const receiptState = receiptStateOf(outbox);
      const notice = controlNotice({
        action: "pause",
        phase,
        invalidatedLabel:
          phase === "generating" ? progress.invalidatedLabel : null,
        nextLabel: progress.nextLabel,
        remainingTurns: progress.remainingTurns,
        receiptState,
        ...(staged !== undefined ? { stagedUntilMs: staged } : {}),
        cancelReason: phase === "generating" ? "paused" : null,
        intercept: phase === "generating" ? intercept : null,
      });
      const event = await commitEvent("pause", notice, paused.revision);
      return finalizeControl(ctx, {
        resultCode: "ok",
        outcome: "paused",
        seq: event.seq,
        invalidated: phase === "generating" ? progress.invalidated : null,
        reissued: false,
        receiptState,
        ...(staged !== undefined ? { stagedUntilMs: staged } : {}),
        cancelReason: phase === "generating" ? "paused" : null,
        intercept: phase === "generating" ? intercept : null,
        noticeOverride: notice,
      });
    }

    case "resume": {
      const holding = room.state === "paused" || req?.state === "paused";
      if (!holding) {
        const notice = controlNotice({
          action: "resume",
          phase,
          variant: "already_active",
          nextLabel: progress.nextLabel,
          remainingTurns: progress.remainingTurns,
        });
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: "preserved",
          invalidated: null,
          reissued: false,
          variant: "already_active",
          noticeOverride: notice,
        });
      }
      const reopen = async (): Promise<number> => {
        const {
          rows: [row],
        } = await tx.query<{ revision: number }>(
          "UPDATE room SET state='active',revision=revision+1 WHERE tenant=$1 AND id=$2 AND state<>'ended' RETURNING revision",
          [tenant, room.id],
        );
        await syncSubmittedRevision(tx, tenant, room.id, row.revision);
        return row.revision;
      };
      if (!req) {
        // No paused request: only the room itself reopens; no turn is built.
        const revision = await reopen();
        const notice = controlNotice({
          action: "resume",
          phase,
          variant: "no_request",
          nextLabel: null,
          remainingTurns: 0,
        });
        const event = await commitEvent("resume", notice, revision);
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: "continued",
          seq: event.seq,
          invalidated: null,
          reissued: false,
          variant: "no_request",
          nextLabel: null,
          noticeOverride: notice,
        });
      }
      if (phase === "submitted") {
        // Submitted: never re-sent; reopen so the original receipt is
        // reconciled once, keep the turn as is.
        const revision = await reopen();
        await tx.query(
          "UPDATE room_request SET state='active', pause_reason=NULL, updated_at=clock_timestamp() WHERE tenant=$1 AND room=$2 AND id=$3",
          [tenant, room.id, req.id],
        );
        const receiptState = receiptStateOf(outbox) ?? "pending";
        const notice = controlNotice({
          action: "resume",
          phase,
          receiptState,
          nextLabel: progress.nextLabel,
          remainingTurns: progress.remainingTurns,
        });
        const event = await commitEvent("resume", notice, revision);
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: "preserved",
          seq: event.seq,
          invalidated: null,
          reissued: false,
          receiptState,
          noticeOverride: notice,
        });
      }
      // Re-verify target readiness, online presence and the staging window
      // before anything is reactivated. Invalidation keeps the room paused.
      const invalid = async (label: string): Promise<CollabControlOutcome> => {
        const notice = `继续前复核未通过（${label}）：暂存已失效，请重新生成；不自动补发。`;
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: "preserved",
          invalidated: null,
          reissued: false,
          variant: "resume_invalid",
          noticeOverride: notice,
        });
      };
      if (turn) {
        if (
          phase === "generating" &&
          (turn.state === "failed" || turn.state === "declined")
        )
          return invalid(
            controlGapLabel(
              turn.state === "declined" ? "declined" : "agent_failed",
            ),
          );
        if (turn.state === "cancelled")
          return invalid(controlGapLabel("cancelled"));
        const gap = validateAgentTurnTarget(
          roster,
          turn.agent_id === null
            ? { uid: turn.uid }
            : { uid: turn.uid, agentId: turn.agent_id },
          turn.turn_index,
          control.topicId,
        );
        if (gap) return invalid(controlGapLabel(gap.reason));
        if (turn.agent_id !== null) {
          const {
            rows: [online],
          } = await tx.query<{ online: boolean | null }>(
            `SELECT a.seen BETWEEN clock_timestamp()-interval '45 seconds' AND clock_timestamp() AS online
             FROM room_agent a WHERE a.tenant=$1 AND a.room=$2 AND a.agent_id=$3`,
            [tenant, room.id, turn.agent_id],
          );
          if (online?.online !== true)
            return invalid(controlGapLabel("offline"));
        }
        const staged = await stagedUntilFor(
          tx,
          tenant,
          room,
          turn,
          input.sessionHash,
        );
        if (staged !== undefined && staged <= Date.now()) {
          const notice = `暂存已过期（原暂存至 ${new Date(staged).toISOString()}），请重新生成；不自动补发。`;
          return finalizeControl(ctx, {
            resultCode: "ok",
            outcome: "preserved",
            invalidated: null,
            reissued: false,
            variant: "resume_expired",
            ...(staged !== undefined ? { stagedUntilMs: staged } : {}),
            noticeOverride: notice,
          });
        }
      }
      const revision = await reopen();
      await tx.query(
        "UPDATE room_request SET state='active', pause_reason=NULL, updated_at=clock_timestamp() WHERE tenant=$1 AND room=$2 AND id=$3",
        [tenant, room.id, req.id],
      );
      const staged =
        phase === "previewing"
          ? await stagedUntilFor(tx, tenant, room, turn, input.sessionHash)
          : undefined;
      const notice = controlNotice({
        action: "resume",
        phase,
        nextLabel: progress.nextLabel,
        remainingTurns: progress.remainingTurns,
        ...(staged !== undefined ? { stagedUntilMs: staged } : {}),
      });
      const event = await commitEvent("resume", notice, revision);
      if (phase === "generating" && turn && turn.state === "pending") {
        const dispatched = await scheduleCollabTurnTx(tx, tenant, room.id);
        return finalizeControl(ctx, {
          resultCode: "ok",
          outcome: dispatched ? "reissued" : "preserved",
          seq: event.seq,
          invalidated: null,
          reissued: dispatched,
          noticeOverride: notice,
        });
      }
      const outcome = phase === "previewing" ? "kept" : "continued";
      return finalizeControl(ctx, {
        resultCode: "ok",
        outcome,
        seq: event.seq,
        invalidated: null,
        reissued: false,
        ...(staged !== undefined ? { stagedUntilMs: staged } : {}),
        noticeOverride: notice,
      });
    }

    case "end": {
      const {
        rows: [ended],
      } = await tx.query<{ revision: number }>(
        "UPDATE room SET state='ended',revision=revision+1 WHERE tenant=$1 AND id=$2 AND state<>'ended' RETURNING revision",
        [tenant, room.id],
      );
      if (!ended) return deny();
      await tx.query(
        `UPDATE room_request SET state='cancelled', pause_reason='room_ended', updated_at=clock_timestamp()
         WHERE tenant=$1 AND room=$2 AND state IN ('draft','active','paused')`,
        [tenant, room.id],
      );
      await tx.query(
        `UPDATE room_request_turn SET state='cancelled', cancel_reason='ended', updated_at=clock_timestamp()
         WHERE tenant=$1 AND room=$2 AND state IN ('pending','scheduled','awaiting_human')`,
        [tenant, room.id],
      );
      await tx.query(
        "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
        [tenant, room.id],
      );
      // Queued deliveries: never attempted -> certainly unsent (cancelled);
      // attempted but unconfirmed -> uncertain, marked for manual check, never
      // auto re-sent. Human web messages already public stay deliverable.
      await tx.query(
        `UPDATE room_outbox o SET state='cancelled', needs_check=(o.attempts>0)
         WHERE o.tenant=$1 AND o.room=$2 AND o.state='pending'
           AND NOT EXISTS (SELECT 1 FROM room_event e WHERE e.tenant=o.tenant AND e.room=o.room AND e.seq=o.seq AND e.source='web')`,
        [tenant, room.id],
      );
      await alignWebOutbox(tx, tenant, room.id);
      const receiptState = receiptStateOf(outbox);
      const notice = controlNotice({
        action: "end",
        phase,
        invalidatedLabel: progress.invalidatedLabel,
        nextLabel: progress.nextLabel,
        remainingTurns: progress.remainingTurns,
        receiptState,
        cancelReason: phase === "generating" ? "ended" : null,
        intercept: phase === "generating" ? intercept : null,
      });
      const event = await commitEvent("end", notice, ended.revision);
      // The frozen matrix gives end/submitted the destination code
      // "uncertain": an already submitted answer cannot be withdrawn, so the
      // result carries code uncertain (retry reconcile_receipt) as well.
      const endOutcome = controlMatrix.end[phase].code;
      return finalizeControl(ctx, {
        resultCode: endOutcome === "uncertain" ? "uncertain" : "ok",
        outcome: endOutcome,
        seq: event.seq,
        invalidated: phase === "delivered" ? null : progress.invalidated,
        reissued: false,
        receiptState,
        ...(phase === "generating" ? { cancelReason: "ended" as const } : {}),
        ...(phase === "generating" && intercept ? { intercept } : {}),
        noticeOverride: notice,
      });
    }
  }
}
