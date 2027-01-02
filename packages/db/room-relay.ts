import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { payloadDigest } from "../contracts/room-collab.ts";
import { hash } from "../domain/model.ts";
import {
  RELAY_DEFAULT_LIMIT,
  relayActivePhases,
  relayAdvance,
  relayBlockReasonFrom,
  relayPartyRoles,
  relayReady,
  relayRoundName,
  relayScopeCanonical,
  relayScopeDigestInput,
  relaySummary,
  relayTerminalPhases,
  scopeWidens,
  type Relay,
  type RelayActivePhase,
  type RelayBlockReason,
  type RelayConfirm,
  type RelayControl,
  type RelayDeliveryState,
  type RelayDigestContext,
  type RelayEvent,
  type RelayGet,
  type RelayNext,
  type RelayParty,
  type RelayPartyRole,
  type RelayPhase,
  type RelayPropose,
  type RelayResult,
  type RelayRound,
  type RelayRoundKind,
  type RelayRoundOutcome,
  type RelayScope,
  type RelayState,
  type RelayView,
  type RelayWidenInput,
  type RelayWebAction,
  type RoomRelayCode,
  type RoomRelayResult,
} from "../domain/room-relay.ts";
import { dependencyCycle, taskCreate } from "../domain/room-task.ts";
import { verifyOriginRoom, type OriginRoom } from "./room-origin.ts";
import {
  taskCreateInTx,
  roomGate,
  sweepRevoked,
  tasksEnabled,
  validTaskMembers,
  type TaskRoom,
} from "./room-task.ts";
import { sweepArtifactPermissions } from "./room-artifact.ts";

// D01 (#163): bounded relay state machine storage and transactions on top of
// T01/T03 tasks and T04 dispatch. One chain: chat advisory lock -> room FOR
// UPDATE -> directory/roster authorization -> relay advisory lock -> relay row
// FOR UPDATE -> CAS version. Rounds are ordinary room_task rows (state
// 'accepted', version 2) executed by T04 task_claim/heartbeat/submit/release
// and accepted by T03 approve/return; this module never claims, submits,
// approves, returns, reassigns or closes a task on its own and never writes
// room_event, room_outbox, room_job, room_request, room_report* or changes
// room.revision / room.next_seq. No network, no model, no clock of its own:
// every consumer takes an explicit nowMs.

// Same switch intersection as tasks/artifacts/reports: no new environment
// variable. Off means the five device ops answer 400 and the sweeper stops.
export function relayEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return tasksEnabled(env);
}

export type RelayCaller = { uid: string; epoch: number; deviceId: string };

type RelayRow = {
  id: string;
  room: string;
  topic_id: string;
  source_seq: number;
  goal: string;
  acceptance: string;
  scope: RelayScope;
  proposer_uid: string;
  tester_uid: string;
  fixer_uid: string;
  acceptor_uid: string;
  input_artifact_id: string;
  input_artifact_version: number;
  limit_max: number;
  attempt: number;
  phase: RelayPhase;
  block_reason: RelayBlockReason | null;
  blocked_from: RelayActivePhase | null;
  paused_from: RelayPhase | null;
  consent_from: RelayActivePhase | null;
  report_id: string | null;
  version: number;
  created_ms: number;
  updated_ms: number;
};

const relayColumns = `id::text AS id, room, topic_id::text AS topic_id, source_seq, goal, acceptance, scope,
  proposer_uid, tester_uid, fixer_uid, acceptor_uid,
  input_artifact_id::text AS input_artifact_id, input_artifact_version, limit_max, attempt, phase,
  block_reason, blocked_from, paused_from, consent_from, report_id, version,
  floor(extract(epoch FROM created_at)*1000)::float8 AS created_ms,
  floor(extract(epoch FROM updated_at)*1000)::float8 AS updated_ms`;

type PartyRow = {
  role: RelayPartyRole;
  uid: string;
  state: "required" | "confirmed";
  consent: boolean;
  scope_digest: string | null;
};

type RoundRow = {
  round_no: number;
  kind: RelayRoundKind;
  attempt_no: number;
  task: string;
  input_artifact_id: string;
  input_artifact_version: number;
  delivery_state: RelayDeliveryState;
  delivered_artifact_id: string | null;
  delivered_artifact_version: number | null;
  delivered_at_ms: number | null;
  verification_basis: string | null;
  outcome: RelayRoundOutcome | null;
  responsible_uid: string | null;
  closed_at_ms: number | null;
  created_ms: number;
};

const roundColumns = `round_no, kind, attempt_no, task::text AS task,
  input_artifact_id::text AS input_artifact_id, input_artifact_version, delivery_state,
  delivered_artifact_id::text AS delivered_artifact_id, delivered_artifact_version,
  floor(extract(epoch FROM delivered_at)*1000)::float8 AS delivered_at_ms,
  verification_basis, outcome, responsible_uid,
  floor(extract(epoch FROM closed_at)*1000)::float8 AS closed_at_ms,
  floor(extract(epoch FROM created_at)*1000)::float8 AS created_ms`;

function toRelay(row: RelayRow): Relay {
  return {
    relayId: row.id,
    roomId: row.room,
    topicId: row.topic_id,
    sourceSeq: Number(row.source_seq),
    goal: row.goal,
    acceptance: row.acceptance,
    scope: row.scope,
    participants: {
      proposerUid: row.proposer_uid,
      testerUid: row.tester_uid,
      fixerUid: row.fixer_uid,
      acceptorUid: row.acceptor_uid,
    },
    inputArtifactId: row.input_artifact_id,
    inputArtifactVersion: Number(row.input_artifact_version),
    limit: Number(row.limit_max),
    attempt: Number(row.attempt),
    phase: row.phase,
    ...(row.block_reason !== null ? { blockReason: row.block_reason } : {}),
    ...(row.blocked_from !== null ? { blockedFrom: row.blocked_from } : {}),
    ...(row.paused_from !== null ? { pausedFrom: row.paused_from } : {}),
    ...(row.report_id !== null ? { reportId: row.report_id } : {}),
    version: Number(row.version),
  };
}

function toParty(row: PartyRow): RelayParty {
  return {
    role: row.role,
    uid: row.uid,
    state: row.state,
    consent: row.consent,
    ...(row.scope_digest !== null ? { scopeDigest: row.scope_digest } : {}),
  };
}

function toRound(row: RoundRow): RelayRound {
  return {
    roundNo: Number(row.round_no),
    kind: row.kind,
    attemptNo: Number(row.attempt_no),
    taskId: row.task,
    inputArtifactId: row.input_artifact_id,
    inputArtifactVersion: Number(row.input_artifact_version),
    deliveryState: row.delivery_state,
    ...(row.delivered_artifact_id !== null
      ? { deliveredArtifactId: row.delivered_artifact_id }
      : {}),
    ...(row.delivered_artifact_version !== null
      ? { deliveredArtifactVersion: Number(row.delivered_artifact_version) }
      : {}),
    ...(row.delivered_at_ms !== null
      ? { deliveredAtMs: Number(row.delivered_at_ms) }
      : {}),
    ...(row.verification_basis !== null
      ? { verificationBasis: row.verification_basis }
      : {}),
    ...(row.outcome !== null ? { outcome: row.outcome } : {}),
    ...(row.responsible_uid !== null
      ? { responsibleUid: row.responsible_uid }
      : {}),
    ...(row.closed_at_ms !== null
      ? { closedAtMs: Number(row.closed_at_ms) }
      : {}),
    createdAtMs: Number(row.created_ms),
  };
}

function digestContext(relay: Relay): RelayDigestContext {
  return {
    scope: relay.scope,
    participants: relay.participants,
    goal: relay.goal,
    acceptance: relay.acceptance,
    inputArtifactId: relay.inputArtifactId,
    inputArtifactVersion: relay.inputArtifactVersion,
  };
}

function partyDigest(
  context: RelayDigestContext,
  role: RelayPartyRole,
): string {
  return hash(relayScopeDigestInput(context, role));
}

function roleUid(participants: Relay["participants"], role: RelayPartyRole) {
  if (role === "proposer") return participants.proposerUid;
  if (role === "tester") return participants.testerUid;
  if (role === "fixer") return participants.fixerUid;
  return participants.acceptorUid;
}

function isTerminal(phase: RelayPhase): boolean {
  return (relayTerminalPhases as readonly string[]).includes(phase);
}

// ---------- Locks and authorization ----------

// Same lock order as the T04 dispatch chain: chat advisory lock (web:<roomId>
// for web-origin rooms) -> room FOR UPDATE.
async function lockRelayRoom(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<TaskRoom | undefined> {
  const {
    rows: [pre],
  } = await tx.query<{ chat_id: string | null }>(
    "SELECT chat_id FROM room WHERE tenant=$1 AND id=$2",
    [tenant, roomId],
  );
  if (!pre) return undefined;
  const lock = pre.chat_id ?? "web:" + roomId;
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
    tenant,
    lock,
  ]);
  const {
    rows: [room],
  } = await tx.query<OriginRoom & { live: boolean }>(
    `SELECT id,chat_id,origin,owner,managed,state,revision,next_seq,reopen_required,
       members_snapshot,link_start_seq,expires>clock_timestamp() AS live
     FROM room WHERE tenant=$1 AND id=$2
       AND (($3::text IS NOT NULL AND chat_id=$3)
         OR ($3::text IS NULL AND origin='web' AND chat_id IS NULL))
     FOR UPDATE`,
    [tenant, roomId, pre.chat_id],
  );
  if (!room) return undefined;
  const snapshot = Array.isArray(room.members_snapshot)
    ? room.members_snapshot.map(String)
    : [];
  return { ...room, members_snapshot: snapshot };
}

// Directory/roster/epoch chain identical to dispatchRoomAuthorized: a drifted
// or stale managed live room is paused exactly like the web chain and the
// request is rejected (undefined -> 404) before any relay read or write.
async function relayRoomAuthorized(
  tx: PoolClient,
  tenant: string,
  room: TaskRoom,
  roster: string[] | undefined,
): Promise<boolean> {
  const { synced } = await verifyOriginRoom(
    tx,
    tenant,
    room as unknown as OriginRoom,
    roster,
  );
  if (synced) return true;
  if (
    room.managed &&
    room.state !== "ended" &&
    !room.reopen_required &&
    room.live
  ) {
    await tx.query(
      "UPDATE room SET state='paused',revision=revision+1,reopen_required=true WHERE tenant=$1 AND id=$2 AND state<>'ended' AND NOT reopen_required",
      [tenant, room.id],
    );
    await tx.query(
      "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
      [tenant, room.id],
    );
    await tx.query(
      "UPDATE room_outbox SET state='cancelled',needs_check=attempts>0 WHERE tenant=$1 AND room=$2 AND state='pending'",
      [tenant, room.id],
    );
  }
  return false;
}

async function lockRelay(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  relayId: string,
): Promise<RelayRow | undefined> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
    tenant,
    "relay:" + relayId,
  ]);
  const {
    rows: [row],
  } = await tx.query<RelayRow>(
    `SELECT ${relayColumns} FROM room_relay
     WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
    [tenant, roomId, relayId],
  );
  return row;
}

async function readRelay(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  relayId: string,
): Promise<RelayRow | undefined> {
  const {
    rows: [row],
  } = await tx.query<RelayRow>(
    `SELECT ${relayColumns} FROM room_relay
     WHERE tenant=$1 AND room=$2 AND id=$3`,
    [tenant, roomId, relayId],
  );
  return row;
}

async function loadParties(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  relayId: string,
): Promise<RelayParty[]> {
  const { rows } = await tx.query<PartyRow>(
    `SELECT role, uid, state, consent, scope_digest FROM room_relay_party
     WHERE tenant=$1 AND room=$2 AND relay=$3`,
    [tenant, roomId, relayId],
  );
  const ordered = relayPartyRoles.map((role) =>
    rows.find((row) => row.role === role),
  );
  return ordered
    .filter((row): row is PartyRow => row !== undefined)
    .map(toParty);
}

async function loadRounds(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  relayId: string,
): Promise<RelayRound[]> {
  const { rows } = await tx.query<RoundRow>(
    `SELECT ${roundColumns} FROM room_relay_round
     WHERE tenant=$1 AND room=$2 AND relay=$3 ORDER BY round_no`,
    [tenant, roomId, relayId],
  );
  return rows.map(toRound);
}

async function buildView(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  row: RelayRow,
): Promise<RelayView> {
  const relay = toRelay(row);
  const parties = await loadParties(tx, tenant, roomId, row.id);
  const rounds = await loadRounds(tx, tenant, roomId, row.id);
  const responsible =
    relay.phase === "limit_reached"
      ? { role: "proposer" as const, uid: relay.participants.proposerUid }
      : relay.phase === "passed" ||
          relay.phase === "not_reproduced" ||
          relay.phase === "stopped"
        ? { role: "acceptor" as const, uid: relay.participants.acceptorUid }
        : (() => {
            const stage =
              relay.phase === "blocked"
                ? (relay.blockedFrom ?? "check")
                : relay.phase;
            if (stage === "fix")
              return {
                role: "fixer" as const,
                uid: relay.participants.fixerUid,
              };
            if (stage === "check" || stage === "retest")
              return {
                role: "tester" as const,
                uid: relay.participants.testerUid,
              };
            return {
              role: "proposer" as const,
              uid: relay.participants.proposerUid,
            };
          })();
  return {
    ...relay,
    parties,
    rounds,
    responsibleRole: responsible.role,
    responsibleUid: responsible.uid,
    summary: relaySummary(
      {
        phase: relay.phase,
        attempt: relay.attempt,
        limit: relay.limit,
        ...(relay.blockReason !== undefined
          ? { blockReason: relay.blockReason }
          : {}),
      },
      rounds.map((round) => ({
        roundNo: round.roundNo,
        kind: round.kind,
        attemptNo: round.attemptNo,
        ...(round.outcome !== undefined ? { outcome: round.outcome } : {}),
      })),
    ),
    createdAtMs: Number(row.created_ms),
    updatedAtMs: Number(row.updated_ms),
  };
}

// ---------- Idempotency ledger and event log ----------

async function readRelayLedger(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uid: string,
  requestId: string,
): Promise<{ digest: string; result: RoomRelayResult } | undefined> {
  const {
    rows: [row],
  } = await tx.query<{ digest: string; result: RoomRelayResult }>(
    "SELECT digest,result FROM room_relay_request WHERE tenant=$1 AND room=$2 AND uid=$3 AND request_id=$4",
    [tenant, roomId, uid, requestId],
  );
  return row;
}

function replayRelay(stored: RoomRelayResult): RoomRelayResult {
  return { ...stored, code: "replayed", replayed: true };
}

async function writeRelayLedger(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uid: string,
  requestId: string,
  command: string,
  digest: string,
  result: RoomRelayResult,
): Promise<void> {
  await tx.query(
    `INSERT INTO room_relay_request(tenant,room,uid,request_id,command,digest,result)
     VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [tenant, roomId, uid, requestId, command, digest, JSON.stringify(result)],
  );
}

// Claims a deterministic relay event key. The first claim wins and applies the
// event; a repeated key with the same digest is a replay (never applied twice)
// and a different digest is a conflict. Digest is bound to the key only, so a
// repeated tick or a repeated request always sees the same digest.
async function claimRelayEvent(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  relayId: string,
  eventKey: string,
): Promise<{ fresh: boolean; conflict?: boolean }> {
  const digest = hash(
    payloadDigest({ kind: "relay:event", eventKey: eventKey }),
  );
  const inserted = await tx.query(
    `INSERT INTO room_relay_event(tenant,room,relay,event_key,digest,result)
     VALUES($1,$2,$3,$4,$5,'{}'::jsonb)
     ON CONFLICT (tenant,room,relay,event_key) DO NOTHING
     RETURNING event_key`,
    [tenant, roomId, relayId, eventKey, digest],
  );
  if (inserted.rowCount) return { fresh: true };
  const {
    rows: [existing],
  } = await tx.query<{ digest: string }>(
    "SELECT digest FROM room_relay_event WHERE tenant=$1 AND room=$2 AND relay=$3 AND event_key=$4",
    [tenant, roomId, relayId, eventKey],
  );
  return { fresh: false, conflict: existing?.digest !== digest };
}

// ---------- Relay row writes (CAS on version) ----------

type RelayPatch = {
  phase?: RelayPhase;
  attempt?: number;
  blockReason?: RelayBlockReason | null;
  blockedFrom?: RelayActivePhase | null;
  pausedFrom?: RelayPhase | null;
  consentFrom?: RelayActivePhase | null;
  scope?: RelayScope;
  participants?: Relay["participants"];
  bump?: boolean;
};

async function writeRelay(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  row: RelayRow,
  patch: RelayPatch,
): Promise<RelayRow> {
  const phase = patch.phase ?? row.phase;
  const attempt = patch.attempt ?? Number(row.attempt);
  const blockReason =
    patch.blockReason === undefined ? row.block_reason : patch.blockReason;
  const blockedFrom =
    patch.blockedFrom === undefined ? row.blocked_from : patch.blockedFrom;
  const pausedFrom =
    patch.pausedFrom === undefined ? row.paused_from : patch.pausedFrom;
  const consentFrom =
    patch.consentFrom === undefined ? row.consent_from : patch.consentFrom;
  const scope = patch.scope ?? row.scope;
  const proposer = patch.participants?.proposerUid ?? row.proposer_uid;
  const tester = patch.participants?.testerUid ?? row.tester_uid;
  const fixer = patch.participants?.fixerUid ?? row.fixer_uid;
  const acceptor = patch.participants?.acceptorUid ?? row.acceptor_uid;
  const bump = patch.bump === false ? 0 : 1;
  const {
    rows: [updated],
  } = await tx.query<RelayRow>(
    `UPDATE room_relay SET phase=$4,attempt=$5,block_reason=$6,blocked_from=$7,
       paused_from=$8,consent_from=$9,scope=$10::jsonb,
       proposer_uid=$11,tester_uid=$12,fixer_uid=$13,acceptor_uid=$14,
       version=version+$15,updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND version=$16
     RETURNING ${relayColumns}`,
    [
      tenant,
      roomId,
      row.id,
      phase,
      attempt,
      blockReason,
      blockedFrom,
      pausedFrom,
      consentFrom,
      JSON.stringify(scope),
      proposer,
      tester,
      fixer,
      acceptor,
      bump,
      row.version,
    ],
  );
  if (!updated) throw new Error("room_relay version conflict");
  return updated;
}

function relayStateOf(row: RelayRow, roundCount: number): RelayState {
  return {
    phase: row.phase,
    attempt: Number(row.attempt),
    limit: Number(row.limit_max),
    ...(row.block_reason !== null ? { blockReason: row.block_reason } : {}),
    ...(row.blocked_from !== null ? { blockedFrom: row.blocked_from } : {}),
    ...(row.paused_from !== null ? { pausedFrom: row.paused_from } : {}),
    ...(row.consent_from !== null ? { consentFrom: row.consent_from } : {}),
    roundCount,
  };
}

// ---------- Expiry (authorization deadline) ----------

async function roomExpiryMs(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<number> {
  const {
    rows: [row],
  } = await tx.query<{ ms: number }>(
    "SELECT floor(extract(epoch FROM expires)*1000)::float8 AS ms FROM room WHERE tenant=$1 AND id=$2",
    [tenant, roomId],
  );
  return row ? Number(row.ms) : 0;
}

// Earliest of the agreed scope deadline, the room expiry and every device
// named in the scope. A named device that no longer exists counts as expired.
async function relayExpiryMs(
  tx: PoolClient,
  tenant: string,
  relay: Relay,
  roomMs: number,
): Promise<number> {
  let min = Math.min(relay.scope.deadlineMs, roomMs);
  const devices = [
    ...new Set((relay.scope.devices ?? []).map((d) => d.deviceId)),
  ];
  if (devices.length) {
    const { rows } = await tx.query<{ ms: number }>(
      "SELECT floor(extract(epoch FROM expires)*1000)::float8 AS ms FROM duet_device WHERE tenant=$1 AND id = ANY($2::text[])",
      [tenant, devices],
    );
    for (const row of rows) min = Math.min(min, Number(row.ms));
    if (rows.length < devices.length) min = Math.min(min, 0);
  }
  return min;
}

// ---------- Round task creation (reuses T01/T03/T04, never bypasses) --------

type RoundTaskOutcome =
  | { ok: true; round: RelayRound }
  | { ok: false; code: RoomRelayCode; field?: string };

// Creates one round as an ordinary task already in state 'accepted' (version
// 2, immutable create + accept action rows written in this transaction, no
// client requestId consumed) plus its room_relay_round row. Validation mirrors
// the T01 create chain: eligible owner/reviewer, known same-room dependencies
// without a cycle, owner <> reviewer. No notice/outbox/event is written.
async function createRoundTaskTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  relay: Relay,
  roundNo: number,
  kind: RelayRoundKind,
  attemptNo: number,
  inputArtifactId: string,
  inputArtifactVersion: number,
  dependsOn: string[],
  nowMs: number,
): Promise<RoundTaskOutcome> {
  const ownerUid =
    kind === "fix" ? relay.participants.fixerUid : relay.participants.testerUid;
  const reviewerUid = relay.participants.acceptorUid;
  if (ownerUid === reviewerUid)
    return { ok: false, code: "invalid", field: "acceptorUid" };
  const valid = await validTaskMembers(tx, tenant, roomId, [
    ownerUid,
    reviewerUid,
  ]);
  if (!valid.has(ownerUid))
    return { ok: false, code: "reconfirm_required", field: "executorUid" };
  if (!valid.has(reviewerUid))
    return { ok: false, code: "reconfirm_required", field: "acceptorUid" };
  if (dependsOn.length) {
    const { rows: existing } = await tx.query<{
      id: string;
      depends_on: string[] | null;
    }>(
      "SELECT id::text AS id, depends_on::text[] AS depends_on FROM room_task WHERE tenant=$1 AND room=$2",
      [tenant, roomId],
    );
    const known = new Set(existing.map((row) => row.id));
    for (const dep of dependsOn)
      if (!known.has(dep))
        return { ok: false, code: "reconfirm_required", field: "dependsOn" };
    const taskId = randomUUID();
    if (
      dependencyCycle(
        existing.map((row) => ({
          id: row.id,
          dependsOn: row.depends_on ?? [],
        })),
        { id: taskId, dependsOn },
      )
    )
      return { ok: false, code: "reconfirm_required", field: "dependsOn" };
    return insertRoundTask(
      tx,
      tenant,
      roomId,
      relay,
      roundNo,
      kind,
      attemptNo,
      inputArtifactId,
      inputArtifactVersion,
      dependsOn,
      ownerUid,
      reviewerUid,
      taskId,
      nowMs,
    );
  }
  return insertRoundTask(
    tx,
    tenant,
    roomId,
    relay,
    roundNo,
    kind,
    attemptNo,
    inputArtifactId,
    inputArtifactVersion,
    dependsOn,
    ownerUid,
    reviewerUid,
    randomUUID(),
    nowMs,
  );
}

async function insertRoundTask(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  relay: Relay,
  roundNo: number,
  kind: RelayRoundKind,
  attemptNo: number,
  inputArtifactId: string,
  inputArtifactVersion: number,
  dependsOn: string[],
  ownerUid: string,
  reviewerUid: string,
  taskId: string,
  nowMs: number,
): Promise<RoundTaskOutcome> {
  const title = relayRoundName(kind, attemptNo);
  await tx.query(
    `INSERT INTO room_task(tenant,room,id,topic_id,source_seq,title,objective,acceptance,
       proposer_uid,owner_uid,reviewer_uid,agent_id,publication_ref,depends_on,state,version,attempt_no)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,NULL,$12::uuid[],'accepted',2,0)`,
    [
      tenant,
      roomId,
      taskId,
      relay.topicId,
      relay.sourceSeq,
      title,
      relay.goal,
      relay.acceptance,
      relay.participants.proposerUid,
      ownerUid,
      reviewerUid,
      dependsOn,
    ],
  );
  await tx.query(
    `INSERT INTO room_task_action(tenant,room,task,version,action,actor_uid,from_state,to_state,attempt_id,attempt_no,note,reason,artifact_id,artifact_version)
     VALUES($1,$2,$3,1,'create',$4,NULL,'proposed',NULL,NULL,NULL,NULL,NULL,NULL),
           ($1,$2,$3,2,'accept',$5,'proposed','accepted',NULL,NULL,NULL,NULL,NULL,NULL)`,
    [tenant, roomId, taskId, relay.participants.proposerUid, ownerUid],
  );
  // A round task that depends on an upstream task is bound (pinned) to the
  // exact artifact version it is being handed, exactly like a T03 resume pin.
  for (const dep of dependsOn)
    await tx.query(
      `INSERT INTO room_task_dependency(tenant,room,task,depends_on,artifact_id,artifact_version,state,reason,updated_at)
       VALUES($1,$2,$3,$4,$5,$6,'pinned',NULL,clock_timestamp())`,
      [tenant, roomId, taskId, dep, inputArtifactId, inputArtifactVersion],
    );
  const {
    rows: [inserted],
  } = await tx.query<RoundRow>(
    `INSERT INTO room_relay_round(tenant,room,relay,round_no,kind,attempt_no,task,
       input_artifact_id,input_artifact_version,delivery_state,responsible_uid,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,to_timestamp($11::float8/1000.0))
     RETURNING ${roundColumns}`,
    [
      tenant,
      roomId,
      relay.relayId,
      roundNo,
      kind,
      attemptNo,
      taskId,
      inputArtifactId,
      inputArtifactVersion,
      ownerUid,
      nowMs,
    ],
  );
  return { ok: true, round: toRound(inserted) };
}

// ---------- Propose ----------

async function proposeTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  room: TaskRoom,
  caller: RelayCaller,
  request: RelayPropose,
  nowMs: number,
): Promise<RoomRelayResult> {
  const digest = hash(
    payloadDigest({
      kind: "relay:propose",
      expectedVersion: request.expectedVersion,
      topicId: request.topicId,
      sourceSeq: request.sourceSeq,
      goal: request.goal,
      acceptance: request.acceptance,
      scope: request.scope,
      participants: request.participants,
      inputArtifactId: request.inputArtifactId,
      inputArtifactVersion: request.inputArtifactVersion,
      limit: request.limit ?? RELAY_DEFAULT_LIMIT,
      ...(request.reportId !== undefined ? { reportId: request.reportId } : {}),
    }),
  );
  const prior = await readRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayRelay(prior.result)
      : { code: "conflict" };
  const gate = roomGate(room);
  if (gate) return { code: gate as RoomRelayCode };
  const validCaller = await validTaskMembers(tx, tenant, roomId, [caller.uid]);
  if (!validCaller.has(caller.uid)) return { code: "denied" };
  if (request.expectedVersion !== 0) return { code: "stale_revision" };

  const participants: Relay["participants"] = {
    proposerUid: caller.uid,
    testerUid: request.participants.testerUid,
    fixerUid: request.participants.fixerUid,
    acceptorUid: request.participants.acceptorUid,
  };
  if (
    participants.testerUid === participants.acceptorUid ||
    participants.fixerUid === participants.acceptorUid
  )
    return { code: "invalid", field: "participants" };
  const people = new Map(
    request.scope.people.map((item) => [item.role, item.uid]),
  );
  for (const role of relayPartyRoles)
    if (people.get(role) !== roleUid(participants, role))
      return { code: "invalid", field: "scope" };
  const valid = await validTaskMembers(tx, tenant, roomId, [
    participants.testerUid,
    participants.fixerUid,
    participants.acceptorUid,
  ]);
  if (!valid.has(participants.testerUid))
    return { code: "invalid", field: "testerUid" };
  if (!valid.has(participants.fixerUid))
    return { code: "invalid", field: "fixerUid" };
  if (!valid.has(participants.acceptorUid))
    return { code: "invalid", field: "acceptorUid" };

  const topic = await tx.query(
    "SELECT 1 FROM room_topic WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, roomId, request.topicId],
  );
  if (!topic.rowCount) return { code: "invalid", field: "topicId" };
  const {
    rows: [event],
  } = await tx.query<{ topic_id: string; delivery: string }>(
    `SELECT e.topic_id::text AS topic_id,
       CASE WHEN o.needs_check THEN 'uncertain' ELSE coalesce(o.state,'delivered') END AS delivery
     FROM room_event e LEFT JOIN room_outbox o USING(tenant,room,seq)
     WHERE e.tenant=$1 AND e.room=$2 AND e.seq=$3 LIMIT 1`,
    [tenant, roomId, request.sourceSeq],
  );
  if (!event || event.delivery !== "delivered")
    return {
      code: "invalid",
      field: "sourceSeq",
      reason: "source_not_delivered",
    };
  if (event.topic_id !== request.topicId)
    return {
      code: "invalid",
      field: "sourceSeq",
      reason: "source_topic_mismatch",
    };

  // The input must be an approved artifact version of a task in this room.
  const {
    rows: [artifact],
  } = await tx.query<{
    id: string;
    version: number;
    task: string;
    task_state: string;
    approved_artifact_id: string | null;
  }>(
    `SELECT a.id::text AS id, a.version, a.task::text AS task, t.state AS task_state,
       t.approved_artifact_id::text AS approved_artifact_id
     FROM room_artifact a
     JOIN room_task t ON t.tenant=a.tenant AND t.room=a.room AND t.id=a.task
     WHERE a.tenant=$1 AND a.room=$2 AND a.id=$3`,
    [tenant, roomId, request.inputArtifactId],
  );
  if (
    !artifact ||
    Number(artifact.version) !== request.inputArtifactVersion ||
    artifact.task_state !== "accepted_done" ||
    artifact.approved_artifact_id !== artifact.id
  )
    return { code: "invalid", field: "inputArtifactId" };
  if (request.scope.deadlineMs <= nowMs)
    return { code: "invalid", field: "scope" };

  const limit = request.limit ?? RELAY_DEFAULT_LIMIT;
  const relayId = randomUUID();
  await tx.query(
    `INSERT INTO room_relay(tenant,room,id,topic_id,source_seq,goal,acceptance,scope,
       proposer_uid,tester_uid,fixer_uid,acceptor_uid,input_artifact_id,input_artifact_version,
       limit_max,attempt,phase,report_id,version)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,0,'pending_consent',$16,1)`,
    [
      tenant,
      roomId,
      relayId,
      request.topicId,
      request.sourceSeq,
      request.goal,
      request.acceptance,
      JSON.stringify(request.scope),
      participants.proposerUid,
      participants.testerUid,
      participants.fixerUid,
      participants.acceptorUid,
      request.inputArtifactId,
      request.inputArtifactVersion,
      limit,
      request.reportId ?? null,
    ],
  );
  for (const role of relayPartyRoles)
    await tx.query(
      `INSERT INTO room_relay_party(tenant,room,relay,role,uid,scope_digest,state,consent)
       VALUES($1,$2,$3,$4,$5,NULL,'required',false)`,
      [tenant, roomId, relayId, role, roleUid(participants, role)],
    );
  const row = (await readRelay(tx, tenant, roomId, relayId))!;
  const result: RoomRelayResult = {
    code: "ok",
    relayId,
    relay: await buildView(tx, tenant, roomId, row),
  };
  await writeRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    "relay:propose",
    digest,
    result,
  );
  return result;
}

// ---------- Confirm (consent, scope change, widening reconfirmation) -------

type ScopeOutcome =
  | { ok: true; scope: RelayScope; participants: Relay["participants"] }
  | { ok: false; code: RoomRelayCode; field?: string };

async function resolveScope(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  relay: Relay,
  scope: RelayScope,
  nowMs: number,
): Promise<ScopeOutcome> {
  const people = new Map(scope.people.map((item) => [item.role, item.uid]));
  const participants: Relay["participants"] = {
    proposerUid: people.get("proposer") ?? relay.participants.proposerUid,
    testerUid: people.get("tester") ?? relay.participants.testerUid,
    fixerUid: people.get("fixer") ?? relay.participants.fixerUid,
    acceptorUid: people.get("acceptor") ?? relay.participants.acceptorUid,
  };
  if (
    participants.testerUid === participants.acceptorUid ||
    participants.fixerUid === participants.acceptorUid
  )
    return { ok: false, code: "invalid", field: "scope" };
  const valid = await validTaskMembers(tx, tenant, roomId, [
    participants.proposerUid,
    participants.testerUid,
    participants.fixerUid,
    participants.acceptorUid,
  ]);
  if (
    !valid.has(participants.proposerUid) ||
    !valid.has(participants.testerUid) ||
    !valid.has(participants.fixerUid) ||
    !valid.has(participants.acceptorUid)
  )
    return { ok: false, code: "invalid", field: "scope" };
  if (scope.deadlineMs <= nowMs)
    return { ok: false, code: "invalid", field: "scope" };
  return { ok: true, scope, participants };
}

async function confirmTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  room: TaskRoom,
  caller: RelayCaller,
  request: RelayConfirm,
  nowMs: number,
): Promise<RoomRelayResult> {
  const digest = hash(
    payloadDigest({
      kind: "relay:confirm",
      relayId: request.relayId,
      expectedVersion: request.expectedVersion,
      consent: request.consent,
      ...(request.scope !== undefined ? { scope: request.scope } : {}),
    }),
  );
  const prior = await readRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayRelay(prior.result)
      : { code: "conflict", relayId: request.relayId };
  const gate = roomGate(room);
  if (gate) return { code: gate as RoomRelayCode, relayId: request.relayId };
  const validCaller = await validTaskMembers(tx, tenant, roomId, [caller.uid]);
  if (!validCaller.has(caller.uid))
    return { code: "denied", relayId: request.relayId };

  await sweepRevoked(tx, tenant, roomId);
  await sweepArtifactPermissions(tx, tenant, roomId);

  let row = await lockRelay(tx, tenant, roomId, request.relayId);
  if (!row) return { code: "not_found" };
  if (Number(request.expectedVersion) !== Number(row.version))
    return { code: "stale_revision", relayId: row.id };
  const relay = toRelay(row);
  if (isTerminal(relay.phase))
    return {
      code:
        relay.phase === "limit_reached"
          ? "limit_reached"
          : "invalid_transition",
      relayId: row.id,
    };
  if (relay.phase === "paused")
    return {
      code: "paused",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  if (relay.phase === "blocked")
    return {
      code: "blocked_reason",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  const participantsOf = Object.values(relay.participants);
  if (!participantsOf.includes(caller.uid))
    return { code: "denied", relayId: row.id };

  // Authorization deadline: an expired relay stops (terminal), history kept.
  const expiry = await relayExpiryMs(
    tx,
    tenant,
    relay,
    await roomExpiryMs(tx, tenant, roomId),
  );
  if (nowMs >= expiry) {
    row = await writeRelay(tx, tenant, roomId, row, {
      phase: "stopped",
      blockReason: null,
      blockedFrom: null,
      pausedFrom: null,
      consentFrom: null,
    });
    return {
      code: "expired",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  }

  let scopeApplied = false;
  if (request.scope !== undefined) {
    if (caller.uid !== relay.participants.proposerUid)
      return { code: "denied", relayId: row.id };
    const resolved = await resolveScope(
      tx,
      tenant,
      roomId,
      relay,
      request.scope,
      nowMs,
    );
    if (!resolved.ok)
      return {
        code: resolved.code,
        ...(resolved.field ? { field: resolved.field } : {}),
        relayId: row.id,
      };
    const prevInput: RelayWidenInput = {
      scope: relay.scope,
      goal: relay.goal,
      acceptance: relay.acceptance,
      inputArtifactId: relay.inputArtifactId,
      inputArtifactVersion: relay.inputArtifactVersion,
    };
    const nextInput: RelayWidenInput = {
      scope: resolved.scope,
      goal: relay.goal,
      acceptance: relay.acceptance,
      inputArtifactId: relay.inputArtifactId,
      inputArtifactVersion: relay.inputArtifactVersion,
    };
    const changed =
      relayScopeCanonical(relay.scope) !== relayScopeCanonical(resolved.scope);
    const widen = scopeWidens(prevInput, nextInput);
    if (widen.widened) {
      // A widened scope never takes effect silently: it is recorded, the
      // affected parties drop back to `required` and the relay returns to
      // pending_consent (remembering the stage it interrupted) so no round
      // task is created until every affected role confirms again.
      const consentFrom: RelayActivePhase | null = (
        relayActivePhases as readonly string[]
      ).includes(relay.phase)
        ? (relay.phase as RelayActivePhase)
        : relay.phase === "pending_consent"
          ? row.consent_from
          : null;
      row = await writeRelay(tx, tenant, roomId, row, {
        phase: "pending_consent",
        consentFrom,
        scope: resolved.scope,
        participants: resolved.participants,
      });
      const updatedRelay = toRelay(row);
      const context = digestContext(updatedRelay);
      for (const role of relayPartyRoles) {
        const uid = roleUid(updatedRelay.participants, role);
        if (widen.affected.includes(role)) {
          await tx.query(
            `UPDATE room_relay_party SET uid=$5,state='required',consent=false,
               scope_digest=NULL,updated_at=clock_timestamp()
             WHERE tenant=$1 AND room=$2 AND relay=$3 AND role=$4`,
            [tenant, roomId, row.id, role, uid],
          );
        } else {
          await tx.query(
            `UPDATE room_relay_party SET uid=$5,
               scope_digest=CASE WHEN state='confirmed' THEN $6 ELSE NULL END,
               updated_at=clock_timestamp()
             WHERE tenant=$1 AND room=$2 AND relay=$3 AND role=$4`,
            [tenant, roomId, row.id, role, uid, partyDigest(context, role)],
          );
        }
      }
      return {
        code: "confirm_required",
        relayId: row.id,
        relay: await buildView(tx, tenant, roomId, row),
        affected: widen.affected,
      };
    }
    if (changed) {
      // Intermediate step of the same request: the single version bump is
      // written once at the end of confirmTx (or not at all if the scope is
      // widened above).
      row = await writeRelay(tx, tenant, roomId, row, {
        scope: resolved.scope,
        participants: resolved.participants,
        bump: false,
      });
      const updatedRelay = toRelay(row);
      const context = digestContext(updatedRelay);
      for (const role of relayPartyRoles) {
        await tx.query(
          `UPDATE room_relay_party SET uid=$5,
             scope_digest=CASE WHEN state='confirmed' THEN $6 ELSE NULL END,
             updated_at=clock_timestamp()
           WHERE tenant=$1 AND room=$2 AND relay=$3 AND role=$4`,
          [
            tenant,
            roomId,
            row.id,
            role,
            roleUid(updatedRelay.participants, role),
            partyDigest(context, role),
          ],
        );
      }
      scopeApplied = true;
    }
  }

  // The caller confirms only its own party rows.
  const confirmedRelay = toRelay(row);
  const context = digestContext(confirmedRelay);
  const parties = await loadParties(tx, tenant, roomId, row.id);
  let touched = false;
  for (const party of parties) {
    if (party.uid !== caller.uid) continue;
    const expected = partyDigest(context, party.role);
    if (party.state === "confirmed" && party.scopeDigest === expected) continue;
    await tx.query(
      `UPDATE room_relay_party SET state='confirmed',consent=true,scope_digest=$5,
         updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND relay=$3 AND role=$4`,
      [tenant, roomId, row.id, party.role, expected],
    );
    touched = true;
  }

  const rounds = await loadRounds(tx, tenant, roomId, row.id);
  const partiesNow = await loadParties(tx, tenant, roomId, row.id);
  let relayNow = toRelay(row);
  if (
    relayNow.phase === "pending_consent" &&
    relayReady(digestContext(relayNow), partiesNow, hash)
  ) {
    const advance = relayAdvance(relayStateOf(row, rounds.length), {
      type: "consent_complete",
    });
    if (advance.ok && advance.next) {
      if (advance.next.createRound) {
        const created = await createRoundTaskTx(
          tx,
          tenant,
          roomId,
          relayNow,
          rounds.length + 1,
          advance.next.createRound.kind,
          advance.next.createRound.attemptNo,
          relayNow.inputArtifactId,
          relayNow.inputArtifactVersion,
          [],
          nowMs,
        );
        if (!created.ok)
          return {
            code: created.code,
            ...(created.field ? { field: created.field } : {}),
            relayId: row.id,
            relay: await buildView(tx, tenant, roomId, row),
          };
      }
      row = await writeRelay(tx, tenant, roomId, row, {
        phase: advance.next.phase,
        consentFrom: advance.next.consentFrom ?? null,
      });
      relayNow = toRelay(row);
    }
  } else if (touched || scopeApplied) {
    row = await writeRelay(tx, tenant, roomId, row, {});
  }

  const result: RoomRelayResult = {
    code: "ok",
    relayId: row.id,
    relay: await buildView(tx, tenant, roomId, row),
  };
  await writeRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    "relay:confirm",
    digest,
    result,
  );
  return result;
}

// ---------- Business result (separate from delivery check) -----------------

function outcomeEvent(outcome: RelayRoundOutcome): RelayEvent {
  if (outcome === "passed") return { type: "result_passed" };
  if (outcome === "not_reproduced") return { type: "result_not_reproduced" };
  if (outcome === "defect_confirmed")
    return { type: "result_defect_confirmed" };
  return { type: "result_failed" };
}

async function resultTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  room: TaskRoom,
  caller: RelayCaller,
  request: RelayResult,
  nowMs: number,
): Promise<RoomRelayResult> {
  const digest = hash(
    payloadDigest({
      kind: "relay:result",
      relayId: request.relayId,
      expectedVersion: request.expectedVersion,
      roundNo: request.roundNo,
      outcome: request.outcome,
      artifactId: request.artifactId,
      artifactVersion: request.artifactVersion,
      ...(request.note !== undefined ? { note: request.note } : {}),
    }),
  );
  const prior = await readRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayRelay(prior.result)
      : { code: "conflict", relayId: request.relayId };
  const gate = roomGate(room);
  if (gate) return { code: gate as RoomRelayCode, relayId: request.relayId };
  const validCaller = await validTaskMembers(tx, tenant, roomId, [caller.uid]);
  if (!validCaller.has(caller.uid))
    return { code: "denied", relayId: request.relayId };

  await sweepRevoked(tx, tenant, roomId);
  await sweepArtifactPermissions(tx, tenant, roomId);

  let row = await lockRelay(tx, tenant, roomId, request.relayId);
  if (!row) return { code: "not_found" };
  if (Number(request.expectedVersion) !== Number(row.version))
    return { code: "stale_revision", relayId: row.id };
  const relay = toRelay(row);
  if (isTerminal(relay.phase))
    return {
      code:
        relay.phase === "limit_reached"
          ? "limit_reached"
          : "invalid_transition",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  if (relay.phase === "paused")
    return {
      code: "paused",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  if (relay.phase === "blocked")
    return {
      code: "blocked_reason",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  if (relay.phase === "pending_consent")
    return {
      code: "reconfirm_required",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  if (
    caller.uid !== relay.participants.acceptorUid &&
    caller.uid !== relay.participants.proposerUid
  )
    return { code: "denied", relayId: row.id };

  const expiry = await relayExpiryMs(
    tx,
    tenant,
    relay,
    await roomExpiryMs(tx, tenant, roomId),
  );
  if (nowMs >= expiry) {
    row = await writeRelay(tx, tenant, roomId, row, {
      phase: "stopped",
      blockReason: null,
      blockedFrom: null,
      pausedFrom: null,
      consentFrom: null,
    });
    return {
      code: "expired",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  }

  const rounds = await loadRounds(tx, tenant, roomId, row.id);
  const latest = rounds[rounds.length - 1];
  if (!latest || latest.roundNo !== request.roundNo)
    return {
      code: "invalid_transition",
      field: "roundNo",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  const kindActive =
    latest.kind === "check"
      ? relay.phase === "check"
      : latest.kind === "retest" && relay.phase === "retest";
  if (!kindActive)
    return {
      code: "invalid_transition",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  if (latest.closedAtMs !== undefined)
    return {
      code: "invalid_transition",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  const allowed: readonly RelayRoundOutcome[] =
    latest.kind === "check"
      ? ["passed", "not_reproduced", "defect_confirmed"]
      : ["passed", "failed"];
  if (!allowed.includes(request.outcome))
    return {
      code: "invalid",
      field: "outcome",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };

  // T03 acceptance is never bypassed: the round task must be accepted_done
  // and the referenced artifact must be exactly its approved artifact version.
  const {
    rows: [task],
  } = await tx.query<{
    state: string;
    version: number;
    approved_artifact_id: string | null;
  }>(
    "SELECT state,version,approved_artifact_id::text AS approved_artifact_id FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE",
    [tenant, roomId, latest.taskId],
  );
  if (
    !task ||
    task.state !== "accepted_done" ||
    task.approved_artifact_id === null
  )
    return {
      code: "acceptance_pending",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  if (task.approved_artifact_id !== request.artifactId)
    return {
      code: "version_mismatch",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  const {
    rows: [artifact],
  } = await tx.query<{ version: number; task: string }>(
    "SELECT version,task::text AS task FROM room_artifact WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, roomId, request.artifactId],
  );
  if (
    !artifact ||
    artifact.task !== latest.taskId ||
    Number(artifact.version) !== request.artifactVersion
  )
    return {
      code: "version_mismatch",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };

  const advance = relayAdvance(
    relayStateOf(row, rounds.length),
    outcomeEvent(request.outcome),
  );
  if (!advance.ok || !advance.next)
    return {
      code: "invalid_transition",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  const next: RelayNext = advance.next;
  const eventKey =
    "result:" +
    latest.roundNo +
    ":" +
    request.outcome +
    ":" +
    request.artifactId +
    ":v" +
    request.artifactVersion;
  const event = await claimRelayEvent(tx, tenant, roomId, row.id, eventKey);
  if (!event.fresh)
    return event.conflict
      ? { code: "conflict", relayId: row.id }
      : {
          code: "replayed",
          replayed: true,
          relayId: row.id,
          relay: await buildView(tx, tenant, roomId, row),
        };
  if (next.createRound) {
    const created = await createRoundTaskTx(
      tx,
      tenant,
      roomId,
      relay,
      rounds.length + 1,
      next.createRound.kind,
      next.createRound.attemptNo,
      request.artifactId,
      request.artifactVersion,
      [],
      nowMs,
    );
    if (!created.ok) {
      // The event was claimed in this transaction only; release it so a
      // rejected result never consumes the event key.
      await tx.query(
        "DELETE FROM room_relay_event WHERE tenant=$1 AND room=$2 AND relay=$3 AND event_key=$4",
        [tenant, roomId, row.id, eventKey],
      );
      return {
        code: created.code,
        ...(created.field ? { field: created.field } : {}),
        relayId: row.id,
        relay: await buildView(tx, tenant, roomId, row),
      };
    }
  }
  const executorUid =
    latest.kind === "fix"
      ? relay.participants.fixerUid
      : relay.participants.testerUid;
  const verificationBasis =
    request.note ??
    "task:" +
      latest.taskId +
      "@v" +
      Number(task.version) +
      ";artifact:" +
      request.artifactId +
      "@v" +
      request.artifactVersion;
  await tx.query(
    `UPDATE room_relay_round SET delivery_state='delivered',
       delivered_artifact_id=coalesce(delivered_artifact_id,$4),
       delivered_artifact_version=coalesce(delivered_artifact_version,$5),
       delivered_at=coalesce(delivered_at,to_timestamp($6::float8/1000.0)),
       verification_basis=$7,outcome=$8,responsible_uid=$9,
       closed_at=to_timestamp($6::float8/1000.0)
     WHERE tenant=$1 AND room=$2 AND relay=$3 AND round_no=$10`,
    [
      tenant,
      roomId,
      row.id,
      request.artifactId,
      request.artifactVersion,
      nowMs,
      verificationBasis,
      request.outcome,
      executorUid,
      latest.roundNo,
    ],
  );
  row = await writeRelay(tx, tenant, roomId, row, {
    phase: next.phase,
    attempt: next.attempt,
    blockReason: null,
    blockedFrom: null,
    pausedFrom: null,
    consentFrom: null,
  });
  const result: RoomRelayResult = {
    code: "ok",
    relayId: row.id,
    relay: await buildView(tx, tenant, roomId, row),
  };
  await writeRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    "relay:result",
    digest,
    result,
  );
  return result;
}

// ---------- Control (pause / resume / stop: proposer only) -----------------

async function controlTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  room: TaskRoom,
  caller: RelayCaller,
  request: RelayControl,
  nowMs: number,
): Promise<RoomRelayResult> {
  const digest = hash(
    payloadDigest({
      kind: "relay:control",
      relayId: request.relayId,
      expectedVersion: request.expectedVersion,
      action: request.action,
    }),
  );
  const prior = await readRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayRelay(prior.result)
      : { code: "conflict", relayId: request.relayId };
  const gate = roomGate(room);
  if (gate === "expired") return { code: "expired", relayId: request.relayId };
  if (gate === "closed" && request.action !== "stop")
    return { code: "closed", relayId: request.relayId };
  const validCaller = await validTaskMembers(tx, tenant, roomId, [caller.uid]);
  if (!validCaller.has(caller.uid))
    return { code: "denied", relayId: request.relayId };

  let row = await lockRelay(tx, tenant, roomId, request.relayId);
  if (!row) return { code: "not_found" };
  if (Number(request.expectedVersion) !== Number(row.version))
    return { code: "stale_revision", relayId: row.id };
  const relay = toRelay(row);
  if (caller.uid !== relay.participants.proposerUid)
    return { code: "denied", relayId: row.id };
  if (isTerminal(relay.phase))
    return {
      code:
        relay.phase === "limit_reached"
          ? "limit_reached"
          : "invalid_transition",
      relayId: row.id,
    };
  const rounds = await loadRounds(tx, tenant, roomId, row.id);
  if (request.action === "stop") {
    const advance = relayAdvance(relayStateOf(row, rounds.length), {
      type: "stop",
    });
    if (!advance.ok || !advance.next)
      return { code: "invalid_transition", relayId: row.id };
    row = await writeRelay(tx, tenant, roomId, row, {
      phase: next_phase(advance.next),
      blockReason: null,
      blockedFrom: null,
      pausedFrom: null,
      consentFrom: null,
    });
  } else if (request.action === "pause") {
    if (relay.phase === "paused")
      return {
        code: "paused",
        relayId: row.id,
        relay: await buildView(tx, tenant, roomId, row),
      };
    const advance = relayAdvance(relayStateOf(row, rounds.length), {
      type: "pause",
    });
    if (!advance.ok || !advance.next)
      return { code: "invalid_transition", relayId: row.id };
    // Pausing only stops new dispatches and new submissions: no task, lease,
    // artifact or room row is written and an in-flight process is never
    // reported as stopped.
    row = await writeRelay(tx, tenant, roomId, row, {
      phase: "paused",
      pausedFrom: advance.next.pausedFrom ?? null,
    });
  } else {
    if (relay.phase !== "paused")
      return { code: "invalid_transition", relayId: row.id };
    const expiry = await relayExpiryMs(
      tx,
      tenant,
      relay,
      await roomExpiryMs(tx, tenant, roomId),
    );
    if (nowMs >= expiry) {
      row = await writeRelay(tx, tenant, roomId, row, {
        phase: "stopped",
        blockReason: null,
        blockedFrom: null,
        pausedFrom: null,
        consentFrom: null,
      });
      return {
        code: "expired",
        relayId: row.id,
        relay: await buildView(tx, tenant, roomId, row),
      };
    }
    if (gate === "closed")
      return {
        code: "closed",
        relayId: row.id,
        relay: await buildView(tx, tenant, roomId, row),
      };
    const parties = await loadParties(tx, tenant, roomId, row.id);
    if (!relayReady(digestContext(relay), parties, hash))
      return {
        code: "reconfirm_required",
        relayId: row.id,
        relay: await buildView(tx, tenant, roomId, row),
      };
    const advance = relayAdvance(relayStateOf(row, rounds.length), {
      type: "resume",
    });
    if (!advance.ok || !advance.next)
      return { code: "invalid_transition", relayId: row.id };
    row = await writeRelay(tx, tenant, roomId, row, {
      phase: next_phase(advance.next),
      pausedFrom: null,
    });
  }
  const result: RoomRelayResult = {
    code: "ok",
    relayId: row.id,
    relay: await buildView(tx, tenant, roomId, row),
  };
  await writeRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    "relay:control",
    digest,
    result,
  );
  return result;
}

function next_phase(next: RelayNext): RelayPhase {
  return next.phase;
}

// ---------- D03 (#164): web actions and read-only evidence model ----------

// New server capability defaults off: the web creation / action routes require
// the shared relay switch AND an explicit WB_ROOM_RELAY_CREATE=true. Read-only
// evidence (relayWebListTx) keeps working whenever relayEnabled() is on, so a
// rollback only turns creation and automatic continuation off.
export function relayCreateEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return relayEnabled(env) && env.WB_ROOM_RELAY_CREATE === "true";
}

export type RelayWebEvent = { eventKey: string; atMs: number };
export type RelayWebRelayView = RelayView & {
  events: RelayWebEvent[];
  escalation?: { taskId: string; atMs: number };
};
export type RelayWebInput = {
  artifactId: string;
  version: number;
  taskId: string;
  title: string;
  atMs: number;
};
export type RelayWebList = {
  relays: RelayWebRelayView[];
  inputs: RelayWebInput[];
};

const cpSlice = (value: string, max: number) => {
  const list = Array.from(value);
  return list.length > max ? list.slice(0, max).join("") : value;
};

// Read-only evidence projection for the web panel. A whitelist: relay fields
// plus event keys/timestamps and the manual escalation task id. No artifact
// ref/summary/handoff text, no personal draft and no material ever enters it.
export async function relayWebListTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<RelayWebList> {
  const { rows } = await tx.query<RelayRow>(
    `SELECT ${relayColumns} FROM room_relay
     WHERE tenant=$1 AND room=$2 ORDER BY created_at, id LIMIT 50`,
    [tenant, roomId],
  );
  const relays: RelayWebRelayView[] = [];
  for (const row of rows) {
    const view = await buildView(tx, tenant, roomId, row);
    const { rows: events } = await tx.query<{
      event_key: string;
      at_ms: number;
      result: Record<string, unknown> | null;
    }>(
      `SELECT event_key, floor(extract(epoch FROM created_at)*1000)::float8 AS at_ms, result
       FROM room_relay_event
       WHERE tenant=$1 AND room=$2 AND relay=$3
       ORDER BY created_at, event_key`,
      [tenant, roomId, row.id],
    );
    let escalation: { taskId: string; atMs: number } | undefined;
    const list = events.map((item) => {
      if (
        item.event_key === "escalated" &&
        item.result &&
        typeof item.result.taskId === "string"
      )
        escalation = { taskId: item.result.taskId, atMs: Number(item.at_ms) };
      return { eventKey: item.event_key, atMs: Number(item.at_ms) };
    });
    relays.push({
      ...view,
      events: list,
      ...(escalation !== undefined ? { escalation } : {}),
    });
  }
  const { rows: inputs } = await tx.query<{
    artifact_id: string;
    version: number;
    task_id: string;
    title: string;
    at_ms: number;
  }>(
    `SELECT a.id::text AS artifact_id, a.version, t.id::text AS task_id, t.title,
       floor(extract(epoch FROM a.created_at)*1000)::float8 AS at_ms
     FROM room_task t
     JOIN room_artifact a ON a.tenant=t.tenant AND a.room=t.room AND a.id=t.approved_artifact_id
     WHERE t.tenant=$1 AND t.room=$2 AND t.state='accepted_done'
     ORDER BY t.updated_at DESC, a.version DESC LIMIT 50`,
    [tenant, roomId],
  );
  return {
    relays,
    inputs: inputs.map((item) => ({
      artifactId: item.artifact_id,
      version: Number(item.version),
      taskId: item.task_id,
      title: item.title,
      atMs: Number(item.at_ms),
    })),
  };
}

type WebActCommon = {
  requestId: string;
  expectedVersion: number;
};

async function rejectTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  room: TaskRoom,
  caller: RelayCaller,
  relayId: string,
  request: WebActCommon,
  nowMs: number,
): Promise<RoomRelayResult> {
  const digest = hash(
    payloadDigest({
      kind: "relay:reject",
      relayId,
      expectedVersion: request.expectedVersion,
    }),
  );
  const prior = await readRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayRelay(prior.result)
      : { code: "conflict", relayId };
  const gate = roomGate(room);
  if (gate) return { code: gate as RoomRelayCode, relayId };
  const validCaller = await validTaskMembers(tx, tenant, roomId, [caller.uid]);
  if (!validCaller.has(caller.uid)) return { code: "denied", relayId };
  await sweepRevoked(tx, tenant, roomId);
  await sweepArtifactPermissions(tx, tenant, roomId);

  let row = await lockRelay(tx, tenant, roomId, relayId);
  if (!row) return { code: "not_found" };
  if (Number(request.expectedVersion) !== Number(row.version))
    return { code: "stale_revision", relayId: row.id };
  const relay = toRelay(row);
  if (isTerminal(relay.phase))
    return {
      code:
        relay.phase === "limit_reached"
          ? "limit_reached"
          : "invalid_transition",
      relayId: row.id,
    };
  if (relay.phase !== "pending_consent")
    return {
      code: "invalid_transition",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  const expiry = await relayExpiryMs(
    tx,
    tenant,
    relay,
    await roomExpiryMs(tx, tenant, roomId),
  );
  if (nowMs >= expiry) {
    row = await writeRelay(tx, tenant, roomId, row, {
      phase: "stopped",
      blockReason: null,
      blockedFrom: null,
      pausedFrom: null,
      consentFrom: null,
    });
    return {
      code: "expired",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  }
  // Only a party's own row may be rejected, never on another member's behalf,
  // and never the proposer's own proposal (the proposer revokes instead).
  const parties = await loadParties(tx, tenant, roomId, row.id);
  const own = parties.filter(
    (party) => party.uid === caller.uid && party.role !== "proposer",
  );
  if (!own.length) return { code: "denied", relayId: row.id };
  if (own.some((party) => party.state === "confirmed"))
    return {
      code: "invalid_transition",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  const advance = relayAdvance(relayStateOf(row, 0), { type: "stop" });
  if (!advance.ok || !advance.next)
    return { code: "invalid_transition", relayId: row.id };
  const roles = own.map((party) => party.role).sort();
  const eventKey = "rejected:" + roles.join(",");
  const event = await claimRelayEvent(tx, tenant, roomId, row.id, eventKey);
  if (!event.fresh)
    return {
      code: "replayed",
      replayed: true,
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  await tx.query(
    `UPDATE room_relay_event SET result=$5::jsonb
     WHERE tenant=$1 AND room=$2 AND relay=$3 AND event_key=$4`,
    [
      tenant,
      roomId,
      row.id,
      eventKey,
      JSON.stringify({ rejectedBy: caller.uid, roles }),
    ],
  );
  row = await writeRelay(tx, tenant, roomId, row, {
    phase: next_phase(advance.next),
    blockReason: null,
    blockedFrom: null,
    pausedFrom: null,
    consentFrom: null,
  });
  const result: RoomRelayResult = {
    code: "ok",
    relayId: row.id,
    relay: await buildView(tx, tenant, roomId, row),
  };
  await writeRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    "relay:reject",
    digest,
    result,
  );
  return result;
}

async function revokeTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  room: TaskRoom,
  caller: RelayCaller,
  relayId: string,
  request: WebActCommon,
): Promise<RoomRelayResult> {
  const digest = hash(
    payloadDigest({
      kind: "relay:revoke",
      relayId,
      expectedVersion: request.expectedVersion,
    }),
  );
  const prior = await readRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayRelay(prior.result)
      : { code: "conflict", relayId };
  const gate = roomGate(room);
  if (gate === "expired") return { code: "expired", relayId };
  if (gate === "closed") return { code: "closed", relayId };
  const validCaller = await validTaskMembers(tx, tenant, roomId, [caller.uid]);
  if (!validCaller.has(caller.uid)) return { code: "denied", relayId };
  let row = await lockRelay(tx, tenant, roomId, relayId);
  if (!row) return { code: "not_found" };
  if (Number(request.expectedVersion) !== Number(row.version))
    return { code: "stale_revision", relayId: row.id };
  const relay = toRelay(row);
  if (caller.uid !== relay.participants.proposerUid)
    return { code: "denied", relayId: row.id };
  if (isTerminal(relay.phase))
    return {
      code:
        relay.phase === "limit_reached"
          ? "limit_reached"
          : "invalid_transition",
      relayId: row.id,
    };
  const rounds = await loadRounds(tx, tenant, roomId, row.id);
  const advance = relayAdvance(relayStateOf(row, rounds.length), {
    type: "stop",
  });
  if (!advance.ok || !advance.next)
    return { code: "invalid_transition", relayId: row.id };
  const event = await claimRelayEvent(tx, tenant, roomId, row.id, "revoked");
  if (!event.fresh)
    return {
      code: "replayed",
      replayed: true,
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  await tx.query(
    `UPDATE room_relay_event SET result=$5::jsonb
     WHERE tenant=$1 AND room=$2 AND relay=$3 AND event_key=$4`,
    [
      tenant,
      roomId,
      row.id,
      "revoked",
      JSON.stringify({ revokedBy: caller.uid }),
    ],
  );
  row = await writeRelay(tx, tenant, roomId, row, {
    phase: next_phase(advance.next),
    blockReason: null,
    blockedFrom: null,
    pausedFrom: null,
    consentFrom: null,
  });
  const result: RoomRelayResult = {
    code: "ok",
    relayId: row.id,
    relay: await buildView(tx, tenant, roomId, row),
  };
  await writeRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    "relay:revoke",
    digest,
    result,
  );
  return result;
}

// Escalate a relay that reached the repair limit to a manual task. The relay
// stays terminal exactly as it is (no third round, no new relay row, old
// authorisation untouched); the manual task is an ordinary T01 task created
// through the same create transaction, owned by the proposer and reviewed by
// the acceptor (or tester when the proposer is the acceptor).
async function escalateTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  room: TaskRoom,
  caller: RelayCaller,
  relayId: string,
  request: WebActCommon,
  memberRole: string,
): Promise<RoomRelayResult> {
  const digest = hash(
    payloadDigest({
      kind: "relay:escalate",
      relayId,
      expectedVersion: request.expectedVersion,
    }),
  );
  const prior = await readRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayRelay(prior.result)
      : { code: "conflict", relayId };
  const gate = roomGate(room);
  if (gate) return { code: gate as RoomRelayCode, relayId };
  const validCaller = await validTaskMembers(tx, tenant, roomId, [caller.uid]);
  if (!validCaller.has(caller.uid)) return { code: "denied", relayId };
  await sweepRevoked(tx, tenant, roomId);
  await sweepArtifactPermissions(tx, tenant, roomId);

  const row = await lockRelay(tx, tenant, roomId, relayId);
  if (!row) return { code: "not_found" };
  if (Number(request.expectedVersion) !== Number(row.version))
    return { code: "stale_revision", relayId: row.id };
  const relay = toRelay(row);
  if (relay.phase !== "limit_reached")
    return {
      code: "invalid_transition",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  if (caller.uid !== relay.participants.proposerUid)
    return { code: "denied", relayId: row.id };
  const existing = await tx.query<{ result: { taskId?: string } | null }>(
    `SELECT result FROM room_relay_event
     WHERE tenant=$1 AND room=$2 AND relay=$3 AND event_key='escalated'`,
    [tenant, roomId, row.id],
  );
  if (existing.rowCount) {
    const taskId = existing.rows[0].result?.taskId;
    return {
      code: "replayed",
      replayed: true,
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
      ...(typeof taskId === "string" ? { taskId } : {}),
    };
  }
  const ownerUid = relay.participants.proposerUid;
  const reviewerUid =
    relay.participants.acceptorUid !== ownerUid
      ? relay.participants.acceptorUid
      : relay.participants.testerUid;
  const taskRequest = taskCreate.parse({
    requestId: ("esc-" + request.requestId).slice(0, 128),
    expectedVersion: 0,
    topicId: relay.topicId,
    sourceSeq: relay.sourceSeq,
    title: cpSlice("转人工：" + relay.goal, 120),
    objective: cpSlice(
      "接力 " +
        row.id +
        " 达到修复上限（" +
        relay.attempt +
        "/" +
        relay.limit +
        "）后转人工，不新增第三轮。原目标：" +
        relay.goal,
      2000,
    ),
    acceptance: cpSlice(relay.acceptance, 2000),
    ownerUid,
    reviewerUid,
  });
  const event = await claimRelayEvent(tx, tenant, roomId, row.id, "escalated");
  if (!event.fresh) {
    const again = await tx.query<{ result: { taskId?: string } | null }>(
      `SELECT result FROM room_relay_event
       WHERE tenant=$1 AND room=$2 AND relay=$3 AND event_key='escalated'`,
      [tenant, roomId, row.id],
    );
    const taskId = again.rows[0]?.result?.taskId;
    return {
      code: "replayed",
      replayed: true,
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
      ...(typeof taskId === "string" ? { taskId } : {}),
    };
  }
  const created = await taskCreateInTx(
    tx,
    tenant,
    room,
    {
      uid: caller.uid,
      epoch: caller.epoch,
      withdrawn: false,
      invited: false,
      role: memberRole,
    },
    caller.uid,
    taskRequest,
  );
  if (
    (created.code !== "ok" && created.code !== "replayed") ||
    !created.taskId
  ) {
    await tx.query(
      "DELETE FROM room_relay_event WHERE tenant=$1 AND room=$2 AND relay=$3 AND event_key='escalated'",
      [tenant, roomId, row.id],
    );
    return {
      code:
        created.code === "reference_invalid" ? "invalid" : "invalid_transition",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
      ...(created.field ? { field: created.field } : {}),
    };
  }
  await tx.query(
    `UPDATE room_relay_event SET result=$4::jsonb
     WHERE tenant=$1 AND room=$2 AND relay=$3 AND event_key='escalated'`,
    [tenant, roomId, row.id, JSON.stringify({ taskId: created.taskId })],
  );
  const result: RoomRelayResult = {
    code: "ok",
    relayId: row.id,
    relay: await buildView(tx, tenant, roomId, row),
    taskId: created.taskId,
  };
  await writeRelayLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    "relay:escalate",
    digest,
    result,
  );
  return result;
}

// Single entry for the web action route: consent / reject / revoke / resume /
// escalate. The room lock and directory/roster authorization were already
// taken by the web access chain; the delegated device ops repeat them inside
// the same transaction, which is safe (re-entrant advisory lock, same row).
export async function relayWebActTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  room: TaskRoom,
  caller: RelayCaller,
  relayId: string,
  action: RelayWebAction,
  roster: string[] | undefined,
  memberRole: string,
  nowMs: number = Date.now(),
): Promise<RoomRelayResult> {
  if (action.action === "consent") {
    const envelope: RelayConfirm = {
      op: "task_relay_confirm",
      roomId,
      agentsV2: true,
      collabV1: true,
      requestId: action.requestId,
      expectedVersion: action.expectedVersion,
      relayId,
      consent: true,
      ...(action.scope !== undefined ? { scope: action.scope } : {}),
    };
    return (
      (await relayOpTx(
        tx,
        tenant,
        roomId,
        caller,
        envelope,
        roster,
        nowMs,
      )) ?? { code: "not_found" }
    );
  }
  if (action.action === "resume") {
    const envelope: RelayControl = {
      op: "task_relay_control",
      roomId,
      agentsV2: true,
      collabV1: true,
      requestId: action.requestId,
      expectedVersion: action.expectedVersion,
      relayId,
      action: "resume",
    };
    return (
      (await relayOpTx(
        tx,
        tenant,
        roomId,
        caller,
        envelope,
        roster,
        nowMs,
      )) ?? { code: "not_found" }
    );
  }
  const common: WebActCommon = {
    requestId: action.requestId,
    expectedVersion: action.expectedVersion,
  };
  if (action.action === "reject")
    return rejectTx(tx, tenant, roomId, room, caller, relayId, common, nowMs);
  if (action.action === "revoke")
    return revokeTx(tx, tenant, roomId, room, caller, relayId, common);
  return escalateTx(
    tx,
    tenant,
    roomId,
    room,
    caller,
    relayId,
    common,
    memberRole,
  );
}

// ---------- Public entry points ----------

export async function relayGetTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  caller: RelayCaller,
  request: RelayGet,
): Promise<RoomRelayResult> {
  const valid = await validTaskMembers(tx, tenant, roomId, [caller.uid]);
  if (!valid.has(caller.uid)) return { code: "denied" };
  if (request.relayId !== undefined) {
    const row = await readRelay(tx, tenant, roomId, request.relayId);
    if (!row) return { code: "not_found" };
    return {
      code: "ok",
      relayId: row.id,
      relay: await buildView(tx, tenant, roomId, row),
    };
  }
  const { rows } = await tx.query<RelayRow>(
    `SELECT ${relayColumns} FROM room_relay
     WHERE tenant=$1 AND room=$2 ORDER BY created_at, id LIMIT 50`,
    [tenant, roomId],
  );
  const relays: RelayView[] = [];
  for (const row of rows) relays.push(await buildView(tx, tenant, roomId, row));
  return { code: "ok", relays };
}

export async function relayOpTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  caller: RelayCaller,
  request: RelayPropose | RelayConfirm | RelayResult | RelayControl | RelayGet,
  roster: string[] | undefined,
  nowMs: number = Date.now(),
): Promise<RoomRelayResult | undefined> {
  const room = await lockRelayRoom(tx, tenant, roomId);
  if (!room) return undefined;
  if (!(await relayRoomAuthorized(tx, tenant, room, roster))) return undefined;
  // task_relay_get never writes anything of its own; it still passes the same
  // room lock + directory/roster authorization chain as every T04 op.
  if (request.op === "task_relay_get")
    return relayGetTx(tx, tenant, roomId, caller, request);
  if (request.op === "task_relay_propose")
    return proposeTx(tx, tenant, roomId, room, caller, request, nowMs);
  if (request.op === "task_relay_confirm")
    return confirmTx(tx, tenant, roomId, room, caller, request, nowMs);
  if (request.op === "task_relay_result")
    return resultTx(tx, tenant, roomId, room, caller, request, nowMs);
  return controlTx(tx, tenant, roomId, room, caller, request, nowMs);
}

// ---------- Consumer: periodic sweep inside the room lock -------------------

type RoundTaskBrief = {
  id: string;
  state: string;
  version: number;
  blockedReason: string | null;
  approvedArtifactId: string | null;
  approvedArtifactVersion: number | null;
};

async function roundTaskBrief(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  taskId: string,
): Promise<RoundTaskBrief | undefined> {
  const {
    rows: [row],
  } = await tx.query<{
    id: string;
    state: string;
    version: number;
    blocked_reason: string | null;
    approved_artifact_id: string | null;
    approved_version: number | null;
  }>(
    `SELECT t.id::text AS id, t.state, t.version, t.blocked_reason,
       t.approved_artifact_id::text AS approved_artifact_id,
       (SELECT a.version FROM room_artifact a
         WHERE a.tenant=t.tenant AND a.room=t.room AND a.id=t.approved_artifact_id) AS approved_version
     FROM room_task t WHERE t.tenant=$1 AND t.room=$2 AND t.id=$3`,
    [tenant, roomId, taskId],
  );
  if (!row) return undefined;
  return {
    id: row.id,
    state: row.state,
    version: Number(row.version),
    blockedReason: row.blocked_reason,
    approvedArtifactId: row.approved_artifact_id,
    approvedArtifactVersion:
      row.approved_version === null ? null : Number(row.approved_version),
  };
}

// Applies the deterministic consumer transitions for every non-terminal relay
// of this room. Runs inside the room lock (the worker takes the same chat
// advisory lock + room FOR UPDATE as the dispatch sweeper). Idempotent: every
// transition is keyed in room_relay_event, every round/task is unique by
// round_no/task, and the relay row CAS guards the rest. Never creates a third
// repair round, never reassigns, never writes a task lease.
export async function sweepRelayTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  nowMs: number = Date.now(),
): Promise<number> {
  const { rows } = await tx.query<RelayRow>(
    `SELECT ${relayColumns} FROM room_relay
     WHERE tenant=$1 AND room=$2
       AND phase NOT IN ('passed','not_reproduced','limit_reached','stopped')
     ORDER BY created_at, id FOR UPDATE`,
    [tenant, roomId],
  );
  if (!rows.length) return 0;
  const roomMs = await roomExpiryMs(tx, tenant, roomId);
  let handled = 0;
  for (const row of rows) {
    handled++;
    const relay = toRelay(row);
    // Paused relays stop new dispatches and submissions; the consumer leaves
    // them untouched until the proposer resumes (resume re-checks expiry).
    if (relay.phase === "paused") continue;
    const expiry = await relayExpiryMs(tx, tenant, relay, roomMs);
    if (nowMs >= expiry) {
      const event = await claimRelayEvent(
        tx,
        tenant,
        roomId,
        row.id,
        "expired",
      );
      if (!event.fresh) continue;
      await writeRelay(tx, tenant, roomId, row, {
        phase: "stopped",
        blockReason: null,
        blockedFrom: null,
        pausedFrom: null,
        consentFrom: null,
      });
      continue;
    }
    if (relay.phase === "pending_consent") continue;
    const rounds = await loadRounds(tx, tenant, roomId, row.id);
    const latest = rounds[rounds.length - 1];
    if (!latest) continue;
    const task = await roundTaskBrief(tx, tenant, roomId, latest.taskId);
    if (!task) continue;

    const blockRelay = async (
      reason: RelayBlockReason,
      key: string,
    ): Promise<void> => {
      const event = await claimRelayEvent(tx, tenant, roomId, row.id, key);
      if (!event.fresh) return;
      if (reason === "version_mismatch")
        await tx.query(
          `UPDATE room_relay_round SET delivery_state='version_mismatch'
           WHERE tenant=$1 AND room=$2 AND relay=$3 AND round_no=$4 AND delivery_state='pending'`,
          [tenant, roomId, row.id, latest.roundNo],
        );
      await writeRelay(tx, tenant, roomId, row, {
        phase: "blocked",
        blockReason: reason,
        blockedFrom: (relay.blockedFrom ??
          (relay.phase as RelayActivePhase)) as RelayActivePhase,
        pausedFrom: null,
        consentFrom: null,
      });
    };

    if (relay.phase === "blocked") {
      if (task.state !== "blocked") {
        const event = await claimRelayEvent(
          tx,
          tenant,
          roomId,
          row.id,
          "resume:" + latest.roundNo + ":" + task.version,
        );
        if (!event.fresh) continue;
        await writeRelay(tx, tenant, roomId, row, {
          phase: relay.blockedFrom ?? "check",
          blockReason: null,
          blockedFrom: null,
        });
      }
      continue;
    }
    if (!(relayActivePhases as readonly string[]).includes(relay.phase))
      continue;

    if (task.state === "blocked") {
      const reason = relayBlockReasonFrom({
        taskBlockedReason: task.blockedReason,
      });
      await blockRelay(
        reason,
        "blocked:" + latest.roundNo + ":" + reason + ":" + task.version,
      );
      continue;
    }
    if (task.state === "cancelled" || task.state === "declined") {
      // Not defined by the plan: an executor-cancelled round task blocks the
      // relay like an environment failure and never consumes an attempt.
      await blockRelay(
        "environment_failed",
        "blocked:" +
          latest.roundNo +
          ":cancelled:" +
          task.state +
          ":" +
          task.version,
      );
      continue;
    }
    if (relay.phase === "retest") {
      // The retest round's own approved artifact is the retest result (a new
      // room_artifact), never the round's fixed input version, so it must not
      // be compared with input_artifact_id/version. The room_task_dependency
      // pin is the single source of truth for the fixed version check; T03
      // blocks the downstream task when the upstream artifact changes.
      const {
        rows: [dependency],
      } = await tx.query<{
        artifact_id: string;
        artifact_version: number;
        state: string;
        reason: string | null;
      }>(
        `SELECT artifact_id::text AS artifact_id, artifact_version, state, reason
         FROM room_task_dependency
         WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY depends_on LIMIT 1`,
        [tenant, roomId, latest.taskId],
      );
      if (dependency) {
        if (
          dependency.artifact_id !== latest.inputArtifactId ||
          Number(dependency.artifact_version) !== latest.inputArtifactVersion
        ) {
          await blockRelay(
            "version_mismatch",
            "blocked:" + latest.roundNo + ":dep:" + dependency.artifact_id,
          );
          continue;
        }
        if (dependency.state === "blocked") {
          const reason: RelayBlockReason =
            dependency.reason === "permission_changed"
              ? "unauthorized"
              : "version_mismatch";
          await blockRelay(
            reason,
            "blocked:" + latest.roundNo + ":depbase:" + task.version,
          );
          continue;
        }
      }
    }
    if (
      task.approvedArtifactId === null ||
      task.approvedArtifactVersion === null
    )
      continue;
    if (task.state !== "accepted_done") continue;

    const artifactKey =
      latest.roundNo +
      ":" +
      task.approvedArtifactId +
      ":v" +
      task.approvedArtifactVersion;
    if (
      latest.deliveryState !== "delivered" ||
      latest.deliveredArtifactId !== task.approvedArtifactId ||
      latest.deliveredArtifactVersion !== task.approvedArtifactVersion
    ) {
      const event = await claimRelayEvent(
        tx,
        tenant,
        roomId,
        row.id,
        "delivered:" + artifactKey,
      );
      if (!event.fresh) continue;
      const basis =
        "task:" +
        latest.taskId +
        "@v" +
        task.version +
        ";artifact:" +
        task.approvedArtifactId +
        "@v" +
        task.approvedArtifactVersion;
      await tx.query(
        `UPDATE room_relay_round SET delivery_state='delivered',
           delivered_artifact_id=$4,delivered_artifact_version=$5,
           delivered_at=to_timestamp($6::float8/1000.0),verification_basis=$7
         WHERE tenant=$1 AND room=$2 AND relay=$3 AND round_no=$8`,
        [
          tenant,
          roomId,
          row.id,
          task.approvedArtifactId,
          task.approvedArtifactVersion,
          nowMs,
          basis,
          latest.roundNo,
        ],
      );
    }
    if (relay.phase !== "fix") continue;
    const event = await claimRelayEvent(
      tx,
      tenant,
      roomId,
      row.id,
      "approved:" + artifactKey,
    );
    if (!event.fresh) continue;
    const advance = relayAdvance(relayStateOf(row, rounds.length), {
      type: "round_delivery_approved",
    });
    if (!advance.ok || !advance.next?.createRound) continue;
    const created = await createRoundTaskTx(
      tx,
      tenant,
      roomId,
      relay,
      rounds.length + 1,
      advance.next.createRound.kind,
      advance.next.createRound.attemptNo,
      task.approvedArtifactId,
      task.approvedArtifactVersion,
      [latest.taskId],
      nowMs,
    );
    if (!created.ok) {
      // Release the freshly claimed event so the next tick may retry once the
      // missing condition (e.g. membership) is fixed; never a silent no-op.
      await tx.query(
        "DELETE FROM room_relay_event WHERE tenant=$1 AND room=$2 AND relay=$3 AND event_key=$4",
        [tenant, roomId, row.id, "approved:" + artifactKey],
      );
      continue;
    }
    await writeRelay(tx, tenant, roomId, row, {
      phase: next_phase(advance.next),
    });
  }
  return handled;
}
