import type { PoolClient } from "pg";
import { z } from "zod";
import {
  collabResult,
  negotiate,
  payloadDigest,
  privateTodo,
  todoActionsByState,
  type CollabResult,
  type PrivateTodo,
  type ResultCode,
  type TodoAction,
  type TodoState,
} from "../contracts/room-collab.ts";
import { agentsEnabled } from "../domain/room-agents.ts";
import { hash } from "../domain/model.ts";
import { humanAnswerText } from "../domain/room-request.ts";
import { topicsEnabled } from "./room-topics.ts";
import { loadBindingStates, type BindingState } from "./room-profiles.ts";
import {
  collabResultOf,
  collabRevision,
  declineHumanTurnTx,
  deliverHumanAnswerTx,
  scheduleCollabTurnTx,
} from "./room.ts";
import type { Store } from "./store.ts";
import {
  activeEmployeeEpoch,
  pauseWebRoom,
  sessionValid,
  verifyOriginRoom,
  webLockKey,
} from "./room-origin.ts";

// B06 (#155): private invitations / todos for human targets of a collab
// request. One row per (request, human target) is created inside the shared
// B02 submit transaction; every action is decided inside the room row lock
// shared by the web route and the device RPC. Everything is gated by the same
// switch intersection as B01/B02/B03/CTRL; no new environment variable and no
// new result code are introduced. The frozen contracts in
// packages/contracts/room-collab.ts are not modified: the optional
// privateTodo.profileId is deliberately not emitted (decision D-1) because a
// real profile record id is "AG-<uuid>" rather than a UUID.
// #185: the invitation's own `expires` now participates in both the read-time
// derivation (GET /invitations, room_inbox) and the action boundary
// (actInvitationTx): an expired invitation derives `expired` and every action
// is rejected with code "expired" and zero side effects.

export type InvitationUser = {
  uid: string;
  epoch: number;
  sessionHash: string;
};

// Same switch intersection as B03 profileBindingsEnabled: collabV1 negotiation
// plus topicsEnabled (WB_ROOM_COLLAB_V1==="true", WB_ROOM_ENABLED==="true",
// WB_ROOM_AGENTS_V2!=="false").
export function invitationsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    negotiate(env, { agentsV2: true, collabV1: true }).pushCollab &&
    topicsEnabled(env)
  );
}

// ---------- Action request (strict; shared by web and device) ----------

const requestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const uuidSchema = z.uuid();

// strictObject on every branch: any extra key (draft, tid, threadId, reason,
// toolLog, ...) is rejected with 400. The discriminated union makes text legal
// only on reply and agentId only on useAgent; the server never accepts or
// stores drafts, rejected bodies or decline reasons.
export const invitationAction = z.discriminatedUnion("action", [
  z.strictObject({
    requestId: requestIdSchema,
    expectedRevision: z.int().min(1),
    action: z.literal("reply"),
    text: humanAnswerText,
  }),
  z.strictObject({
    requestId: requestIdSchema,
    expectedRevision: z.int().min(1),
    action: z.literal("useAgent"),
    agentId: uuidSchema.optional(),
  }),
  z.strictObject({
    requestId: requestIdSchema,
    expectedRevision: z.int().min(1),
    action: z.literal("later"),
  }),
  z.strictObject({
    requestId: requestIdSchema,
    expectedRevision: z.int().min(1),
    action: z.literal("decline"),
  }),
  z.strictObject({
    requestId: requestIdSchema,
    expectedRevision: z.int().min(1),
    action: z.literal("withdraw"),
  }),
]);
export type InvitationAction = z.infer<typeof invitationAction>;

// HTTP mapping of a stored/returned CollabResult (web route).
export function invitationCodeStatus(code: ResultCode): number {
  if (code === "ok" || code === "replayed") return 200;
  if (code === "invalid") return 400;
  return 409;
}

// ---------- Pure derivation (no database access) ----------

export type TodoRoomFacts = {
  live: boolean;
  state: string;
  reopen_required: boolean;
};

// Fixed read-time order. A paused room (including a CTRL collaboration pause
// with reopen_required=false) never derives expired: actions decide "closed".
// #185: the invitation's own `expires` takes part in the same read-time
// derivation: once it has passed (invitationExpired=true) the todo derives
// `expired` even while the room and the request are still live/active.
// Stored terminal states (declined/withdrawn/done) and a completed request
// stay as they are; nothing is written back to room_invitation.state.
export function deriveTodoState(
  stored: TodoState,
  requestState: string,
  room: TodoRoomFacts,
  invitationExpired: boolean,
): TodoState {
  if (stored === "declined" || stored === "withdrawn") return stored;
  if (stored === "done") return "done";
  if (requestState === "completed") return "done";
  if (
    invitationExpired ||
    requestState === "cancelled" ||
    requestState === "failed" ||
    !room.live ||
    room.state === "ended" ||
    room.reopen_required
  )
    return "expired";
  return stored;
}

export type InvitationRow = {
  id: string;
  room: string;
  request: string;
  topic_id: string;
  owner_uid: string;
  request_id: string;
  state: TodoState;
  revision: number;
  public_seq: number | null;
  material_seq: number | null;
  expires_ms: number;
  expired: boolean;
};

export type InvitationDtoInput = Pick<
  InvitationRow,
  | "id"
  | "room"
  | "topic_id"
  | "request_id"
  | "owner_uid"
  | "public_seq"
  | "expires_ms"
>;

// Explicit column projection only. The frozen privateTodo schema re-checks
// every field; a failure is an internal bug, never a silent partial DTO.
// profileId is never emitted (D-1); material_seq is internal only.
export function todoDtoOf(
  invitation: InvitationDtoInput,
  state: TodoState,
  roomRevision: number,
): PrivateTodo {
  const candidate: Record<string, unknown> = {
    todoId: invitation.id,
    roomId: invitation.room,
    topicId: invitation.topic_id,
    requestId: invitation.request_id,
    ownerUid: invitation.owner_uid,
    state,
    revision: roomRevision,
    expiresAtMs: Math.max(0, Math.floor(invitation.expires_ms)),
    actions: [...todoActionsByState[state]],
  };
  if (invitation.public_seq !== null)
    candidate.publicSeq = invitation.public_seq;
  const parsed = privateTodo.safeParse(candidate);
  if (!parsed.success)
    throw new Error(
      "invalid private todo: " + JSON.stringify(parsed.error.issues),
    );
  return parsed.data;
}

// ---------- room_receipt four-state mapping (pure) ----------

export type ReceiptState = "unsubmitted" | "checking" | "delivered" | "invalid";

export type ReceiptFacts = {
  job: { state: string; deadlineSet: boolean; revision: number };
  outbox: { state: string; needs_check: boolean; seq: number } | null;
  room: {
    live: boolean;
    state: string;
    reopen_required: boolean;
    revision: number;
  };
};

// Only the original jobId is ever reconciled; never reissue a new jobId and
// never fabricate a receipt. "checking" merges "submitted, awaiting delivery"
// (pending outbox) with "receipt unclear" (uncertain / needs_check).
export function receiptStateOf(facts: ReceiptFacts): {
  state: ReceiptState;
  seq?: number;
} {
  const { job, outbox, room } = facts;
  if (
    !room.live ||
    room.state === "ended" ||
    room.reopen_required ||
    job.revision !== room.revision
  )
    return { state: "invalid" };
  if (job.state === "delivered" && outbox?.state === "delivered")
    return { state: "delivered", seq: outbox.seq };
  if (outbox && (outbox.needs_check || outbox.state === "uncertain"))
    return { state: "checking" };
  if (outbox && outbox.state === "pending") return { state: "checking" };
  if (
    job.state === "cancelled" ||
    job.state === "failed" ||
    outbox?.state === "cancelled" ||
    (job.state === "delivered" && outbox?.state !== "delivered")
  )
    return { state: "invalid" };
  if (job.state === "pending" || (job.state === "claimed" && job.deadlineSet))
    return { state: "unsubmitted" };
  return { state: "invalid" };
}

// ---------- Database helpers ----------

export type InvitationRoomRow = {
  id: string;
  chat_id: string | null;
  origin: string;
  owner: string;
  managed: boolean;
  state: string;
  revision: number;
  reopen_required: boolean;
  members_snapshot: string[];
  expires_ms: number;
  live: boolean;
};

export type InvitationRequestRow = {
  id: string;
  topic_id: string;
  state: string;
  next_turn: number;
};

export type InvitationMember = {
  uid: string;
  epoch: number;
  role: string;
  withdrawn: boolean;
  invited: boolean;
};

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const OPEN_INVITE_STATES = ["pending", "later", "accepted"];

const roomColumns = `managed,id,chat_id,origin,owner,state,revision,reopen_required,members_snapshot,
  floor(extract(epoch FROM expires)*1000)::float8 AS expires_ms,
  expires>clock_timestamp() AS live`;

// #185: `expired` is computed by the database at read time from the
// invitation's own `expires`, so derivation and the action boundary share the
// same clock as the room's `live` flag instead of trusting client time.
const invitationColumns = `i.id::text AS id,i.room,i.request::text AS request,i.topic_id::text AS topic_id,
  i.owner_uid,i.request_id,i.state,i.revision,i.public_seq,i.material_seq,
  floor(extract(epoch FROM i.expires)*1000)::float8 AS expires_ms,
  i.expires<=clock_timestamp() AS expired`;

async function readRoom(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<InvitationRoomRow | undefined> {
  const {
    rows: [room],
  } = await tx.query<InvitationRoomRow>(
    `SELECT ${roomColumns} FROM room WHERE tenant=$1 AND id=$2`,
    [tenant, roomId],
  );
  return room;
}

async function lockRoom(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<InvitationRoomRow | undefined> {
  const {
    rows: [room],
  } = await tx.query<InvitationRoomRow>(
    `SELECT ${roomColumns} FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
    [tenant, roomId],
  );
  return room;
}

async function loadInvitation(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  id: string,
): Promise<InvitationRow | undefined> {
  const {
    rows: [row],
  } = await tx.query<InvitationRow>(
    `SELECT ${invitationColumns} FROM room_invitation i WHERE i.tenant=$1 AND i.room=$2 AND i.id=$3`,
    [tenant, roomId, id],
  );
  return row;
}

async function lockInvitation(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  id: string,
): Promise<InvitationRow | undefined> {
  const {
    rows: [row],
  } = await tx.query<InvitationRow>(
    `SELECT ${invitationColumns} FROM room_invitation i WHERE i.tenant=$1 AND i.room=$2 AND i.id=$3 FOR UPDATE OF i`,
    [tenant, roomId, id],
  );
  return row;
}

async function loadRequest(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  id: string,
  lock = false,
): Promise<InvitationRequestRow | undefined> {
  const {
    rows: [row],
  } = await tx.query<InvitationRequestRow>(
    `SELECT id::text AS id,topic_id::text AS topic_id,state,next_turn FROM room_request
     WHERE tenant=$1 AND room=$2 AND id=$3${lock ? " FOR UPDATE" : ""}`,
    [tenant, roomId, id],
  );
  return row;
}

async function ownerHasOpenTurn(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  request: string,
  uid: string,
): Promise<boolean> {
  const result = await tx.query(
    `SELECT 1 FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND uid=$4
       AND state NOT IN ('delivered','declined','failed','cancelled') LIMIT 1`,
    [tenant, roomId, request, uid],
  );
  return (result.rowCount ?? 0) > 0;
}

async function settleInvitation(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  id: string,
  next: TodoState,
  revision: number,
): Promise<void> {
  await tx.query(
    `UPDATE room_invitation SET state=$4, revision=$5, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND state = ANY($6::text[])`,
    [tenant, roomId, id, next, revision, OPEN_INVITE_STATES],
  );
}

// ---------- Transactional views (shared by web and device) ----------

export type InvitationWaiting = { uid: string; expiresAtMs: number } | null;
export type InboxView = {
  invitations: PrivateTodo[];
  waiting: InvitationWaiting;
};

export type InvitationOutcome = {
  result: CollabResult;
  invitation: PrivateTodo;
};

// Caller holds the room row lock (web access chain or device refreshRoom).
export async function inboxTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uid: string,
): Promise<InboxView> {
  const room = await readRoom(tx, tenant, roomId);
  if (!room) return { invitations: [], waiting: null };
  const { rows } = await tx.query<InvitationRow & { request_state: string }>(
    `SELECT ${invitationColumns},r.state AS request_state
     FROM room_invitation i
     JOIN room_request r ON r.tenant=i.tenant AND r.room=i.room AND r.id=i.request
     WHERE i.tenant=$1 AND i.room=$2 AND i.owner_uid=$3
     ORDER BY i.created_at,i.id`,
    [tenant, roomId, uid],
  );
  const invitations = rows.map((row) =>
    todoDtoOf(
      row,
      deriveTodoState(row.state, row.request_state, room, row.expired),
      room.revision,
    ),
  );
  let waiting: InvitationWaiting = null;
  if (room.state === "active") {
    const {
      rows: [request],
    } = await tx.query<{ id: string; next_turn: number }>(
      `SELECT id::text AS id,next_turn FROM room_request
       WHERE tenant=$1 AND room=$2 AND state='active' ORDER BY created_at,id LIMIT 1`,
      [tenant, roomId],
    );
    if (request) {
      const {
        rows: [turn],
      } = await tx.query<{
        uid: string;
        agent_id: string | null;
        state: string;
      }>(
        `SELECT uid,agent_id::text AS agent_id,state FROM room_request_turn
         WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4`,
        [tenant, roomId, request.id, request.next_turn],
      );
      if (turn && turn.agent_id === null && turn.state === "awaiting_human")
        waiting = { uid: turn.uid, expiresAtMs: Math.floor(room.expires_ms) };
    }
  }
  return { invitations, waiting };
}

// Shared by the web action route and the device room_decide op. Caller holds
// the room row lock. Returns undefined when the invitation does not exist or
// belongs to someone else (both map to an empty 404, never revealing which).
export async function actInvitationTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  actorUid: string,
  inviteId: string,
  action: InvitationAction,
): Promise<InvitationOutcome | undefined> {
  const invite = inviteId.toLowerCase();
  if (!UUID_RE.test(invite)) return undefined;
  const room = await lockRoom(tx, tenant, roomId);
  if (!room) return undefined;
  // Only the SHA-256 of the canonical payload is stored: the answer body is
  // never duplicated into the ledger.
  const digest = hash(
    payloadDigest({
      inviteId: invite,
      requestId: action.requestId,
      expectedRevision: action.expectedRevision,
      action: action.action,
      ...("text" in action ? { text: action.text } : {}),
      ...("agentId" in action && action.agentId !== undefined
        ? { agentId: action.agentId }
        : {}),
    }),
  );
  // (1) Action idempotency first: the same (tenant, room, actor, requestId)
  // with the same payload returns the stored Result verbatim, without
  // requiring expectedRevision to still be current and without any side
  // effect. A different payload conflicts and writes nothing.
  const prior = await tx.query<{
    digest: string;
    result: CollabResult;
    invitation: string;
  }>(
    `SELECT digest,result,invitation::text AS invitation FROM room_invitation_action
     WHERE tenant=$1 AND room=$2 AND actor_uid=$3 AND request_id=$4`,
    [tenant, roomId, actorUid, action.requestId],
  );
  if (prior.rows[0]) {
    const stored = prior.rows[0];
    const invitation = await loadInvitation(
      tx,
      tenant,
      roomId,
      stored.invitation,
    );
    if (!invitation) return undefined;
    const request = await loadRequest(tx, tenant, roomId, invitation.request);
    if (!request) return undefined;
    const state = deriveTodoState(
      invitation.state,
      request.state,
      room,
      invitation.expired,
    );
    if (stored.digest !== digest)
      return {
        result: collabResultOf(
          action.requestId,
          room.id,
          invitation.topic_id,
          room.revision,
          "conflict",
        ),
        invitation: todoDtoOf(invitation, state, room.revision),
      };
    const parsed = collabResult.safeParse(stored.result);
    if (!parsed.success)
      throw new Error(
        "stored collab result invalid: " + JSON.stringify(parsed.error.issues),
      );
    return {
      result: parsed.data,
      invitation: todoDtoOf(invitation, state, room.revision),
    };
  }
  // (2) The invitation must exist and belong to the caller.
  const invitation = await lockInvitation(tx, tenant, roomId, invite);
  if (!invitation || invitation.owner_uid !== actorUid) return undefined;
  // (3) Lock the source request and derive the current todo state.
  const request = await loadRequest(
    tx,
    tenant,
    roomId,
    invitation.request,
    true,
  );
  if (!request) return undefined;
  const state = deriveTodoState(
    invitation.state,
    request.state,
    room,
    invitation.expired,
  );
  const reject = (code: ResultCode): InvitationOutcome => ({
    result: collabResultOf(
      action.requestId,
      room.id,
      invitation.topic_id,
      room.revision,
      code,
    ),
    invitation: todoDtoOf(invitation, state, room.revision),
  });
  // (4) Boundaries: expired, closed, stale revision, then the state matrix.
  // Every rejection has zero side effects and is never written to the ledger.
  // #185: the invitation's own expires is part of the expired boundary: once
  // it has passed the action is rejected as "expired" before closed, stale
  // revision or denied, even while the room and the request are still usable.
  if (
    invitation.expired ||
    !room.live ||
    request.state === "cancelled" ||
    request.state === "failed"
  )
    return reject("expired");
  if (
    room.state !== "active" ||
    room.reopen_required ||
    request.state === "paused" ||
    request.state === "completed" ||
    request.state === "draft"
  )
    return reject("closed");
  if (action.expectedRevision !== room.revision)
    return reject("stale_revision");
  if (!todoActionsByState[state].includes(action.action as TodoAction))
    return reject("denied");

  // (5) Execute the action.
  let code: ResultCode = "ok";
  let seq: number | undefined;
  let outcome: string = action.action;
  if (action.action === "later") {
    // pending → later: no public event, no room/request/turn change.
    await settleInvitation(
      tx,
      tenant,
      roomId,
      invitation.id,
      "later",
      room.revision,
    );
    outcome = "later";
  } else if (action.action === "reply") {
    // Human answer: works without any device binding; writes exactly one
    // public answer event authored by the member itself and advances the
    // cursor through the shared B02 service.
    const answer = await deliverHumanAnswerTx(tx, tenant, roomId, {
      uid: actorUid,
      text: action.text,
      requestUid: invitation.request,
      source: "web",
    });
    if (answer.code !== "ok" && answer.code !== "replayed")
      return reject(answer.code);
    code = answer.code;
    seq = answer.seq;
    const revision = await collabRevision(tx, tenant, roomId, room.revision);
    const open = await ownerHasOpenTurn(
      tx,
      tenant,
      roomId,
      invitation.request,
      actorUid,
    );
    await settleInvitation(
      tx,
      tenant,
      roomId,
      invitation.id,
      open ? "accepted" : "done",
      revision,
    );
    if (answer.code === "ok") outcome = "replied";
  } else if (action.action === "useAgent") {
    const states = await loadBindingStates(tx, tenant, roomId, {
      scope: "mine",
      uid: actorUid,
    });
    const topic = invitation.topic_id.toLowerCase();
    const eligible = states.filter(
      (item: BindingState) =>
        item.state === "active" &&
        !item.legacy &&
        item.availability === "online" &&
        item.profile !== "mismatch" &&
        (item.topics.length === 0 ||
          item.topics.some((link) => link.topicId.toLowerCase() === topic)),
    );
    let chosen: BindingState | undefined;
    if (action.agentId !== undefined)
      chosen = eligible.find((item) => item.agentId === action.agentId);
    else if (eligible.length === 1) chosen = eligible[0];
    if (!chosen) return reject("denied");
    const {
      rows: [turn],
    } = await tx.query<{ turn_index: number; state: string }>(
      `SELECT turn_index,state FROM room_request_turn
       WHERE tenant=$1 AND room=$2 AND request=$3 AND uid=$4 AND agent_id IS NULL
         AND state IN ('pending','awaiting_human')
       ORDER BY turn_index LIMIT 1 FOR UPDATE`,
      [tenant, roomId, invitation.request, actorUid],
    );
    if (!turn) return reject("denied");
    if (turn.turn_index === request.next_turn) {
      await tx.query(
        `UPDATE room_request_turn
         SET agent_id=$5::uuid,state=CASE WHEN state='awaiting_human' THEN 'pending' ELSE state END,
             updated_at=clock_timestamp()
         WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 AND uid=$6
           AND agent_id IS NULL AND state IN ('pending','awaiting_human')`,
        [
          tenant,
          roomId,
          invitation.request,
          turn.turn_index,
          chosen.agentId,
          actorUid,
        ],
      );
      // The single scheduler re-validates the roster and creates the job.
      await scheduleCollabTurnTx(tx, tenant, roomId);
    } else {
      await tx.query(
        `UPDATE room_request_turn SET agent_id=$5::uuid,updated_at=clock_timestamp()
         WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 AND uid=$6
           AND agent_id IS NULL AND state='pending'`,
        [
          tenant,
          roomId,
          invitation.request,
          turn.turn_index,
          chosen.agentId,
          actorUid,
        ],
      );
    }
    const revision = await collabRevision(tx, tenant, roomId, room.revision);
    const open = await ownerHasOpenTurn(
      tx,
      tenant,
      roomId,
      invitation.request,
      actorUid,
    );
    await settleInvitation(
      tx,
      tenant,
      roomId,
      invitation.id,
      open ? "accepted" : "done",
      revision,
    );
    outcome = "use_agent";
  } else {
    // decline / withdraw share the same scheduling effect; only the states
    // written to the owner's undispatched turns and the final todo state differ.
    const finalState: TodoState =
      action.action === "decline" ? "declined" : "withdrawn";
    const pendingTarget =
      action.action === "decline" ? "declined" : "cancelled";
    const {
      rows: [cursor],
    } = await tx.query<{ uid: string; agent_id: string | null; state: string }>(
      `SELECT uid,agent_id::text AS agent_id,state FROM room_request_turn
       WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 FOR UPDATE`,
      [tenant, roomId, invitation.request, request.next_turn],
    );
    const awaited =
      cursor !== undefined &&
      cursor.uid === actorUid &&
      cursor.agent_id === null &&
      cursor.state === "awaiting_human";
    if (awaited) {
      const declined = await declineHumanTurnTx(tx, tenant, roomId, {
        uid: actorUid,
        requestUid: invitation.request,
      });
      if (declined.code !== "ok" && declined.code !== "replayed")
        return reject(declined.code);
    }
    // Own human turns that were never dispatched are closed to the owner so
    // the scheduler can never hand them out later; when such a turn becomes
    // the cursor, scheduleCollabTurnTx pauses with the fixed notice.
    await tx.query(
      `UPDATE room_request_turn SET state=$5,updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND request=$3 AND uid=$4 AND agent_id IS NULL
         AND state='pending'`,
      [tenant, roomId, invitation.request, actorUid, pendingTarget],
    );
    const revision = await collabRevision(tx, tenant, roomId, room.revision);
    await settleInvitation(
      tx,
      tenant,
      roomId,
      invitation.id,
      finalState,
      revision,
    );
    outcome = finalState;
  }
  // (6) Reload the post-action facts, validate the Result and record the
  // ledger row (digest + stored Result only; no body, draft or reason).
  const finalRoom = (await readRoom(tx, tenant, roomId)) ?? room;
  const finalInvitation =
    (await loadInvitation(tx, tenant, roomId, invitation.id)) ?? invitation;
  const finalRequest =
    (await loadRequest(tx, tenant, roomId, invitation.request)) ?? request;
  const result = collabResultOf(
    action.requestId,
    room.id,
    invitation.topic_id,
    finalRoom.revision,
    code,
    {
      ...(seq === undefined ? {} : { seq }),
      ...(code === "ok" ? { outcome } : {}),
    },
  );
  await tx.query(
    `INSERT INTO room_invitation_action(tenant,room,actor_uid,request_id,invitation,action,digest,result)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      tenant,
      roomId,
      actorUid,
      action.requestId,
      invitation.id,
      action.action,
      digest,
      JSON.stringify(result),
    ],
  );
  return {
    result,
    invitation: todoDtoOf(
      finalInvitation,
      deriveTodoState(
        finalInvitation.state,
        finalRequest.state,
        finalRoom,
        finalInvitation.expired,
      ),
      finalRoom.revision,
    ),
  };
}

export type ReceiptView = {
  jobId: string;
  state: ReceiptState;
  seq?: number;
};

// Device room_receipt: only this device's own job in this room is visible.
export async function receiptTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  deviceId: string,
  jobId: string,
): Promise<ReceiptView | undefined> {
  const id = jobId.toLowerCase();
  if (!UUID_RE.test(id)) return undefined;
  const {
    rows: [job],
  } = await tx.query<{
    id: string;
    state: string;
    revision: number;
    deadline_set: boolean;
  }>(
    `SELECT id::text AS id,state,revision,(deadline IS NOT NULL) AS deadline_set
     FROM room_job WHERE tenant=$1 AND room=$2 AND id=$3 AND device=$4`,
    [tenant, roomId, id, deviceId],
  );
  if (!job) return undefined;
  const {
    rows: [outbox],
  } = await tx.query<{ state: string; needs_check: boolean; seq: number }>(
    `SELECT state,coalesce(needs_check,false) AS needs_check,seq FROM room_outbox
     WHERE tenant=$1 AND room=$2 AND id=$3 AND revision=$4`,
    [tenant, roomId, id, job.revision],
  );
  const room = await readRoom(tx, tenant, roomId);
  if (!room) return undefined;
  const outcome = receiptStateOf({
    job: {
      state: job.state,
      deadlineSet: job.deadline_set === true,
      revision: job.revision,
    },
    outbox: outbox
      ? {
          state: outbox.state,
          needs_check: outbox.needs_check === true,
          seq: outbox.seq,
        }
      : null,
    room: {
      live: room.live,
      state: room.state,
      reopen_required: room.reopen_required,
      revision: room.revision,
    },
  });
  return {
    jobId: id,
    state: outcome.state,
    ...(outcome.state === "delivered" && outcome.seq !== undefined
      ? { seq: outcome.seq }
      : {}),
  };
}

// ---------- Shared access chain (single implementation) ----------

// B12 (#165): the B06 chain is the only place where membership, directory,
// epoch, roster snapshot, session row and invited state are checked. The
// web entry (list / act), the B12 return resolver and the B12 ref issuer all
// call this one function. `invited: "deny"` keeps the original behaviour byte
// for byte; `"report"` only tells the owner's own resolver whether the next
// step is accepting the invitation (it never returns any id or other data).
export type InvitationAccessOptions = {
  allowExpired: boolean;
  invited?: "deny" | "report";
};

export type InvitationAccessFailure = "denied" | "stale" | "locked" | "invited";

export type InvitationAccessResult<T> =
  { ok: true; value: T } | { ok: false; reason: InvitationAccessFailure };

async function invitationTransaction<T>(
  db: Store,
  action: (tx: PoolClient) => Promise<T>,
): Promise<T> {
  const tx = await db.pool.connect();
  try {
    await tx.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const value = await action(tx);
    await tx.query("COMMIT");
    return value;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}

async function pauseGroupRoom(
  tx: PoolClient,
  tenant: string,
  room: InvitationRoomRow,
) {
  const key = [tenant, room.id];
  await tx.query(
    "UPDATE room SET state='paused',revision=revision+1,reopen_required=true WHERE tenant=$1 AND id=$2 AND state<>'ended' AND NOT reopen_required",
    key,
  );
  await tx.query(
    "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
    key,
  );
  await tx.query(
    "UPDATE room_outbox SET state='cancelled',needs_check=attempts>0 WHERE tenant=$1 AND room=$2 AND state='pending'",
    key,
  );
}

// Same verification chain as RoomTopics/RoomProfiles: directory freshness,
// member epochs, roster snapshot, invited members and the session row; source
// aware for B11 web-origin rooms (no group list, lock on web:<roomId>).
// Any failure is mapped by the caller: list/act map every failure to an empty
// 404, the B12 return resolver maps "stale" / "locked" / "invited" to the
// owner's own next step. Unauthorized callers always end up as "denied".
export async function invitationAccess<T>(
  db: Store,
  user: InvitationUser,
  listMembers: (chat: string) => Promise<string[]>,
  roomId: string,
  options: InvitationAccessOptions,
  action: (
    tx: PoolClient,
    room: InvitationRoomRow,
    me: InvitationMember,
  ) => Promise<T>,
): Promise<InvitationAccessResult<T>> {
  const denied: InvitationAccessResult<T> = { ok: false, reason: "denied" };
  if (!invitationsEnabled()) return denied;
  const tenant = db.tenant;
  const candidates = await db.pool.query<{
    id: string;
    chat_id: string | null;
    origin: string;
  }>(
    `SELECT r.id,r.chat_id,r.origin FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
       WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND NOT m.withdrawn
       AND ($4::boolean OR r.expires>now()) AND r.id=$5 ORDER BY r.expires DESC`,
    [tenant, user.uid, user.epoch, options.allowExpired, roomId],
  );
  const candidate = candidates.rows[0];
  if (!candidate) return denied;
  const chat = candidate.chat_id;
  // B11 (#159): a web-origin room has no chat id: it locks on web:<roomId>
  // and never calls the group member list.
  const lock = chat ?? webLockKey(candidate.id);
  const ids =
    candidate.origin === "web" || chat === null
      ? undefined
      : await listMembers(chat).catch(() => []);
  return invitationTransaction(db, async (tx) => {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
      tenant,
      lock,
    ]);
    const {
      rows: [room],
    } = await tx.query<InvitationRoomRow>(
      `SELECT ${roomColumns}
         FROM room WHERE tenant=$1 AND id=$2
           AND (($3::text IS NOT NULL AND chat_id=$3)
             OR ($3::text IS NULL AND origin='web' AND chat_id IS NULL))
           AND ($4::boolean OR expires>clock_timestamp()) FOR UPDATE`,
      [tenant, candidate.id, chat, options.allowExpired],
    );
    if (!room) return denied;
    const { members, synced } = await verifyOriginRoom(
      tx,
      tenant,
      room as unknown as Parameters<typeof verifyOriginRoom>[2],
      ids,
    );
    if (
      !synced &&
      room.managed &&
      room.state !== "ended" &&
      !room.reopen_required &&
      room.live
    )
      await (room.origin === "web"
        ? pauseWebRoom(tx, tenant, room.id)
        : pauseGroupRoom(tx, tenant, room));
    // The caller must first be a live member with the current epoch, then hold
    // a valid session row and an active directory person with the same epoch.
    // Only after that do "stale" (not synchronised), "locked" (managed room
    // needs a reopen) and "invited" (not yet accepted) become visible; every
    // unauthorized caller still gets the same "denied".
    const me = members.find(
      (m) => m.uid === user.uid && !m.withdrawn && m.epoch === user.epoch,
    );
    if (!me) return denied;
    if (!(await sessionValid(tx, tenant, user))) return denied;
    const directoryEpoch = await activeEmployeeEpoch(tx, tenant, user.uid);
    if (directoryEpoch === undefined || directoryEpoch !== user.epoch)
      return denied;
    if (!synced) return { ok: false, reason: "stale" };
    if (room.managed && (!agentsEnabled() || room.reopen_required))
      return { ok: false, reason: "locked" };
    if (me.invited)
      return options.invited === "report"
        ? { ok: false, reason: "invited" }
        : denied;
    return { ok: true, value: await action(tx, room, me) };
  });
}

// Reads one invitation that must belong to the caller, together with its
// source request. Missing, other-owner and malformed ids are all undefined.
export async function ownInvitationTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  inviteId: string,
  ownerUid: string,
  lock = false,
): Promise<
  { invitation: InvitationRow; request: InvitationRequestRow } | undefined
> {
  const invite = inviteId.toLowerCase();
  if (!UUID_RE.test(invite)) return undefined;
  const invitation = lock
    ? await lockInvitation(tx, tenant, roomId, invite)
    : await loadInvitation(tx, tenant, roomId, invite);
  if (!invitation || invitation.owner_uid !== ownerUid) return undefined;
  const request = await loadRequest(tx, tenant, roomId, invitation.request);
  if (!request) return undefined;
  return { invitation, request };
}

// ---------- Web entry (self-contained access chain) ----------

export class RoomInvitations {
  constructor(private db: Store) {}

  // Any failure returns undefined so the route answers 404 with an empty body
  // and never reveals whether the room, member or invitation exists. list and
  // act keep the original `invited: "deny"` behaviour byte for byte.
  private async access<T>(
    user: InvitationUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    options: { allowExpired: boolean },
    action: (
      tx: PoolClient,
      room: InvitationRoomRow,
      me: InvitationMember,
    ) => Promise<T>,
  ): Promise<T | undefined> {
    const result = await invitationAccess(
      this.db,
      user,
      listMembers,
      roomId,
      { ...options, invited: "deny" },
      action,
    );
    return result.ok ? result.value : undefined;
  }

  async list(
    user: InvitationUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
  ): Promise<InboxView | undefined> {
    return this.access(
      user,
      listMembers,
      roomId,
      { allowExpired: true },
      (tx, room) => inboxTx(tx, this.db.tenant, room.id, user.uid),
    );
  }

  async act(
    user: InvitationUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    inviteId: string,
    action: InvitationAction,
  ): Promise<InvitationOutcome | undefined> {
    return this.access(
      user,
      listMembers,
      roomId,
      { allowExpired: true },
      (tx) =>
        actInvitationTx(tx, this.db.tenant, roomId, user.uid, inviteId, action),
    );
  }
}
