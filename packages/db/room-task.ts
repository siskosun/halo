import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { payloadDigest } from "../contracts/room-collab.ts";
import { agentsEnabled } from "../domain/room-agents.ts";
import { hash } from "../domain/model.ts";
import {
  ROOM_TASK_CONCURRENCY,
  dependencyCycle,
  taskAction,
  taskCodeStatus,
  taskCreate,
  taskDispatchKey,
  taskEventsOf,
  taskLeaseDeadline,
  taskLeaseExpired,
  taskListQuery,
  taskOffersQuery,
  taskTransition,
  taskViewOf,
  type RoomTask,
  type RoomTaskAction as RoomTaskActionName,
  type RoomTaskActionRecord,
  type RoomTaskBlockedReason,
  type RoomTaskCode,
  type RoomTaskDependencyState,
  type RoomTaskDependencyReason,
  type RoomTaskDispatchResult,
  type RoomTaskEventView,
  type RoomTaskLeaseState,
  type RoomTaskLeaseStopReason,
  type RoomTaskList,
  type RoomTaskOffers,
  type RoomTaskResult,
  type RoomTaskState,
  type RoomTaskTodo,
  type RoomTaskTodoItem,
  type RoomTaskView,
  type TaskAction,
  type TaskClaim,
  type TaskCreate,
  type TaskHeartbeat,
  type TaskListQuery,
  type TaskRelease,
  type TaskSubmit,
} from "../domain/room-task.ts";
import { taskNoticeText } from "../domain/room-artifact.ts";
import type { RoomTaskDependency } from "../domain/room-task.ts";
import {
  blockDependentsOnArtifactChange,
  confirmResumeDependencies,
  createArtifactInTx,
  emitStatusNotice,
  insertArtifactInTx,
  listArtifactsInTx,
  pinDependencies,
  resolveSubmitArtifact,
  shareArtifactInTx,
  sweepArtifactPermissions,
  verifyActionArtifactVersion,
} from "./room-artifact.ts";
import type {
  ArtifactCreate,
  ArtifactListQuery,
  ArtifactShare,
  RoomArtifactList,
  RoomArtifactResult,
} from "../domain/room-artifact.ts";
import type { Store } from "./store.ts";
import { topicsEnabled } from "./room-topics.ts";
import {
  activeEmployeeEpoch,
  sessionValid,
  verifyOriginRoom,
  webLockKey,
  type OriginMember,
  type OriginRoom,
} from "./room-origin.ts";

export {
  taskAction,
  taskCodeStatus,
  taskCreate,
  taskListQuery,
  taskOffersQuery,
};
export type { TaskAction, TaskCreate, TaskListQuery };

// T01 (#134): task storage, access chain and state-machine execution.
// One transaction chain (chat advisory lock -> room FOR UPDATE -> task FOR
// UPDATE) is shared by the web routes and the read-only device task_offers
// query. Zero automatic execution: this module never imports a worker, a
// bridge adapter or a model client, never writes room_event/room_outbox/
// room_job/room_request/room_report*, and never changes room.revision or
// room.next_seq.

// Same switch intersection as topics/reports: no new environment variable.
export function tasksEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return topicsEnabled(env);
}

export type TaskUser = { uid: string; epoch: number; sessionHash: string };

export type TaskRoom = Omit<OriginRoom, "members_snapshot"> & {
  members_snapshot: string[];
  live: boolean;
};

export type TaskRow = {
  id: string;
  room_id: string;
  topic_id: string;
  source_seq: number;
  title: string;
  objective: string;
  acceptance: string;
  proposer_uid: string;
  owner_uid: string;
  reviewer_uid: string;
  agent_id: string | null;
  publication_ref: string | null;
  depends_on: string[] | null;
  state: RoomTaskState;
  version: number;
  attempt_id: string | null;
  attempt_no: number;
  blocked_reason: RoomTaskBlockedReason | null;
  submitted_artifact_id: string | null;
  approved_artifact_id: string | null;
  created_ms: number;
  updated_ms: number;
};

type ActionRow = {
  task_id: string;
  version: number;
  action: RoomTaskActionName;
  actor_uid: string;
  from_state: RoomTaskState | null;
  to_state: RoomTaskState;
  attempt_id: string | null;
  attempt_no: number | null;
  note: string | null;
  reason: RoomTaskBlockedReason | null;
  artifact_id: string | null;
  artifact_version: number | null;
  at_ms: number;
};

type DependencyRow = {
  task_id: string;
  depends_on: string;
  artifact_id: string;
  artifact_version: number;
  state: RoomTaskDependencyState;
  reason: RoomTaskDependencyReason | null;
};

type MemberRow = {
  uid: string;
  epoch: number;
  withdrawn: boolean;
  invited: boolean;
  role: string;
};

export const taskColumns = `id::text AS id, room AS room_id, topic_id::text AS topic_id, source_seq,
  title, objective, acceptance, proposer_uid, owner_uid, reviewer_uid,
  agent_id::text AS agent_id, publication_ref, depends_on::text[] AS depends_on,
  state, version, attempt_id::text AS attempt_id, attempt_no, blocked_reason,
  submitted_artifact_id::text AS submitted_artifact_id,
  approved_artifact_id::text AS approved_artifact_id,
  floor(extract(epoch FROM created_at)*1000)::float8 AS created_ms,
  floor(extract(epoch FROM updated_at)*1000)::float8 AS updated_ms`;

const actionColumns = `task::text AS task_id, version, action, actor_uid, from_state, to_state,
  attempt_id::text AS attempt_id, attempt_no, note, reason,
  artifact_id::text AS artifact_id, artifact_version,
  floor(extract(epoch FROM created_at)*1000)::float8 AS at_ms`;

function toTask(row: TaskRow): RoomTask {
  return {
    id: row.id,
    roomId: row.room_id,
    topicId: row.topic_id,
    sourceSeq: Number(row.source_seq),
    title: row.title,
    objective: row.objective,
    acceptance: row.acceptance,
    proposerUid: row.proposer_uid,
    ownerUid: row.owner_uid,
    reviewerUid: row.reviewer_uid,
    ...(row.agent_id !== null ? { agentId: row.agent_id } : {}),
    ...(row.publication_ref !== null
      ? { publicationRef: row.publication_ref }
      : {}),
    dependsOn: row.depends_on ?? [],
    version: Number(row.version),
    state: row.state,
    ...(row.attempt_id !== null ? { attemptId: row.attempt_id } : {}),
    attemptNo: Number(row.attempt_no),
    ...(row.blocked_reason !== null
      ? { blockedReason: row.blocked_reason }
      : {}),
    ...(row.submitted_artifact_id !== null
      ? { submittedArtifactId: row.submitted_artifact_id }
      : {}),
    ...(row.approved_artifact_id !== null
      ? { approvedArtifactId: row.approved_artifact_id }
      : {}),
    createdAtMs: Number(row.created_ms),
    updatedAtMs: Number(row.updated_ms),
  };
}

function toActionRecord(row: ActionRow): RoomTaskActionRecord {
  return {
    version: Number(row.version),
    action: row.action,
    actorUid: row.actor_uid,
    fromState: row.from_state,
    toState: row.to_state,
    ...(row.attempt_id !== null ? { attemptId: row.attempt_id } : {}),
    ...(row.attempt_no !== null ? { attemptNo: Number(row.attempt_no) } : {}),
    ...(row.note !== null ? { note: row.note } : {}),
    ...(row.reason !== null ? { reason: row.reason } : {}),
    ...(row.artifact_id !== null ? { artifactId: row.artifact_id } : {}),
    ...(row.artifact_version !== null
      ? { artifactVersion: Number(row.artifact_version) }
      : {}),
    atMs: Number(row.at_ms),
  };
}

async function loadActionRecords(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  taskIds: string[],
): Promise<Map<string, RoomTaskActionRecord[]>> {
  const map = new Map<string, RoomTaskActionRecord[]>();
  if (!taskIds.length) return map;
  const { rows } = await tx.query<ActionRow>(
    `SELECT ${actionColumns} FROM room_task_action
     WHERE tenant=$1 AND room=$2 AND task = ANY($3::uuid[])
     ORDER BY task, version`,
    [tenant, roomId, taskIds],
  );
  for (const row of rows) {
    const list = map.get(row.task_id) ?? [];
    list.push(toActionRecord(row));
    map.set(row.task_id, list);
  }
  return map;
}

async function loadDependencies(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  taskIds: string[],
): Promise<Map<string, RoomTaskDependency[]>> {
  const map = new Map<string, RoomTaskDependency[]>();
  if (!taskIds.length) return map;
  const { rows } = await tx.query<DependencyRow>(
    `SELECT task::text AS task_id, depends_on::text AS depends_on,
       artifact_id::text AS artifact_id, artifact_version, state, reason
     FROM room_task_dependency
     WHERE tenant=$1 AND room=$2 AND task = ANY($3::uuid[])
     ORDER BY task, depends_on`,
    [tenant, roomId, taskIds],
  );
  for (const row of rows) {
    const list = map.get(row.task_id) ?? [];
    list.push({
      taskId: row.depends_on,
      artifactId: row.artifact_id,
      version: Number(row.artifact_version),
      state: row.state,
      ...(row.reason !== null ? { reason: row.reason } : {}),
    });
    map.set(row.task_id, list);
  }
  return map;
}

async function viewsOf(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  rows: TaskRow[],
): Promise<RoomTaskView[]> {
  const taskIds = rows.map((row) => row.id);
  const actions = await loadActionRecords(tx, tenant, roomId, taskIds);
  const dependencies = await loadDependencies(tx, tenant, roomId, taskIds);
  return rows.map((row) =>
    taskViewOf(
      toTask(row),
      actions.get(row.id) ?? [],
      dependencies.get(row.id) ?? [],
    ),
  );
}

async function viewOfTask(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  row: TaskRow,
): Promise<RoomTaskView> {
  const [view] = await viewsOf(tx, tenant, roomId, [row]);
  return view;
}

// Members who are still eligible to own or review a task: present, not
// withdrawn, not a pending invite, not an observer, active in the directory
// with the same epoch (and a ready workspace).
export async function validTaskMembers(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uids: string[],
): Promise<Set<string>> {
  const wanted = [...new Set(uids)];
  const valid = new Set<string>();
  if (!wanted.length) return valid;
  const { rows: members } = await tx.query<MemberRow>(
    `SELECT uid,epoch,withdrawn,invited,role FROM room_member
     WHERE tenant=$1 AND room=$2 AND uid = ANY($3::text[])`,
    [tenant, roomId, wanted],
  );
  const candidates = members.filter(
    (m) => !m.withdrawn && !m.invited && m.role !== "observer",
  );
  if (!candidates.length) return valid;
  const { rows: people } = await tx.query<{
    id: string;
    epoch: number | null;
  }>(
    `SELECT p.id,(p.body->>'epoch')::int AS epoch FROM record p
     JOIN workspace w ON w.tenant=p.tenant AND w.ready
     WHERE p.tenant=$1 AND p.kind='people' AND p.id=ANY($2::text[])
       AND p.body->>'active'='true' ORDER BY p.id FOR SHARE OF p,w`,
    [tenant, candidates.map((m) => m.uid)],
  );
  const epochs = new Map(people.map((p) => [p.id, p.epoch]));
  for (const member of candidates) {
    const epoch = epochs.get(member.uid);
    if (
      epoch !== undefined &&
      epoch !== null &&
      Number.isInteger(epoch) &&
      epoch === member.epoch
    )
      valid.add(member.uid);
  }
  return valid;
}

async function agentValidFor(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  ownerUid: string,
  topicId: string,
  agentId: string,
): Promise<boolean> {
  const {
    rows: [agent],
  } = await tx.query<{ uid: string; state: string; legacy: boolean }>(
    "SELECT uid,state,legacy FROM room_agent WHERE tenant=$1 AND room=$2 AND agent_id=$3",
    [tenant, roomId, agentId],
  );
  if (
    !agent ||
    agent.uid !== ownerUid ||
    agent.state !== "active" ||
    agent.legacy
  )
    return false;
  const { rows: narrow } = await tx.query<{ topic_id: string }>(
    "SELECT topic_id::text AS topic_id FROM room_agent_topic WHERE tenant=$1 AND room=$2 AND agent_id=$3",
    [tenant, roomId, agentId],
  );
  if (narrow.length && !narrow.some((row) => row.topic_id === topicId))
    return false;
  return true;
}

async function dependenciesDone(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  dependsOn: string[],
): Promise<boolean> {
  if (!dependsOn.length) return true;
  const { rows } = await tx.query<{ id: string; state: string }>(
    "SELECT id::text AS id,state FROM room_task WHERE tenant=$1 AND room=$2 AND id = ANY($3::uuid[])",
    [tenant, roomId, dependsOn],
  );
  if (rows.length !== dependsOn.length) return false;
  return rows.every((row) => row.state === "accepted_done");
}

export function roomGate(room: TaskRoom): RoomTaskCode | undefined {
  if (!room.live || room.state === "ended") return "expired";
  if (room.state !== "active" || room.reopen_required) return "closed";
  return undefined;
}

// System block: writes the task and its immutable action row in the caller's
// transaction. Never consumes a client requestId. T04: any active dispatch
// lease of this task is ended in the same transaction (`blocked`), so a
// revoked member, replaced artifact, declined dependency or expired lease can
// never leave an executor believing it still holds the work.
export async function blockTask(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  row: TaskRow,
  reason: RoomTaskBlockedReason,
  nowMs: number = Date.now(),
): Promise<TaskRow> {
  const { rows } = await tx.query<TaskRow>(
    `UPDATE room_task SET state='blocked',blocked_reason=$4,
       version=version+1,updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND version=$5
     RETURNING ${taskColumns}`,
    [tenant, roomId, row.id, reason, row.version],
  );
  const updated = rows[0];
  if (!updated) throw new Error("room_task block version conflict");
  const hasAttempt = Number(row.attempt_no) >= 1;
  await tx.query(
    `INSERT INTO room_task_action(tenant,room,task,version,action,actor_uid,from_state,to_state,attempt_id,attempt_no,note,reason)
     VALUES($1,$2,$3,$4,'block','system',$5,'blocked',$6,$7,NULL,$8)`,
    [
      tenant,
      roomId,
      row.id,
      updated.version,
      row.state,
      hasAttempt ? row.attempt_id : null,
      hasAttempt ? row.attempt_no : null,
      reason,
    ],
  );
  await tx.query(
    `UPDATE room_task_lease SET state='blocked',
       stop_requested_at=coalesce(stop_requested_at,to_timestamp($4::float8/1000.0)),
       stop_reason=coalesce(stop_reason,'blocked'),
       ended_at=to_timestamp($4::float8/1000.0),end_reason=$5
     WHERE tenant=$1 AND room=$2 AND task=$3 AND state='active'`,
    [tenant, roomId, row.id, nowMs, reason],
  );
  return updated;
}

// Lazy revocation sweep: every in-flight task whose owner or reviewer is no
// longer an eligible member becomes blocked(revoked). Runs inside the room
// lock on web reads and writes; the device task_offers query never calls it.
export async function sweepRevoked(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<void> {
  const { rows } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2
       AND state IN ('proposed','accepted','running','submitted')
     ORDER BY updated_at,id FOR UPDATE`,
    [tenant, roomId],
  );
  if (!rows.length) return;
  const valid = await validTaskMembers(
    tx,
    tenant,
    roomId,
    rows.flatMap((row) => [row.owner_uid, row.reviewer_uid]),
  );
  for (const row of rows) {
    if (valid.has(row.owner_uid) && valid.has(row.reviewer_uid)) continue;
    await blockTask(tx, tenant, roomId, row, "revoked");
  }
}

// A dependency that enters declined/cancelled pauses every in-flight
// dependent in the same transaction. Proposed dependents are left unchanged
// (their start is rejected with dependency_unmet).
async function blockDependents(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  dependencyId: string,
): Promise<void> {
  const { rows } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND $3::uuid = ANY(depends_on)
       AND state IN ('accepted','running','submitted')
     ORDER BY updated_at,id FOR UPDATE`,
    [tenant, roomId, dependencyId],
  );
  for (const row of rows)
    await blockTask(tx, tenant, roomId, row, "dependency");
}

export async function readLedger<T = RoomTaskResult>(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  actorUid: string,
  requestId: string,
): Promise<{ digest: string; result: T } | undefined> {
  const {
    rows: [row],
  } = await tx.query<{ digest: string; result: T }>(
    "SELECT digest,result FROM room_task_request WHERE tenant=$1 AND room=$2 AND actor_uid=$3 AND request_id=$4",
    [tenant, roomId, actorUid, requestId],
  );
  return row;
}

export function replayResult(stored: RoomTaskResult): RoomTaskResult {
  return { ...stored, code: "replayed", replayed: true };
}

export async function writeLedger<T>(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  actorUid: string,
  requestId: string,
  taskId: string,
  digest: string,
  result: T,
): Promise<void> {
  await tx.query(
    `INSERT INTO room_task_request(tenant,room,actor_uid,request_id,task,digest,result)
     VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [
      tenant,
      roomId,
      actorUid,
      requestId,
      taskId,
      digest,
      JSON.stringify(result),
    ],
  );
}

async function createInTx(
  tx: PoolClient,
  tenant: string,
  room: TaskRoom,
  me: MemberRow,
  actorUid: string,
  request: TaskCreate,
): Promise<RoomTaskResult> {
  const dependsOn = request.dependsOn ?? [];
  const digest = hash(
    payloadDigest({
      kind: "task:create",
      expectedVersion: request.expectedVersion,
      topicId: request.topicId,
      sourceSeq: request.sourceSeq,
      title: request.title,
      objective: request.objective,
      acceptance: request.acceptance,
      ownerUid: request.ownerUid,
      reviewerUid: request.reviewerUid,
      ...(request.agentId !== undefined ? { agentId: request.agentId } : {}),
      ...(request.publicationRef !== undefined
        ? { publicationRef: request.publicationRef }
        : {}),
      dependsOn,
    }),
  );
  // (1) Idempotency first: same requestId + same payload replays the stored
  // result verbatim; a different payload conflicts. Both are zero-side-effect.
  const prior = await readLedger(
    tx,
    tenant,
    room.id,
    actorUid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayResult(prior.result)
      : { code: "conflict" };

  // (2) Room gate: live and active.
  const gate = roomGate(room);
  if (gate) return { code: gate };
  const creator = taskTransition("create", null, {
    member: me.role !== "observer",
    observer: me.role === "observer",
  });
  if (!creator.ok) return { code: creator.code };

  await sweepRevoked(tx, tenant, room.id);

  // `0` is the only valid pre-creation version; anything else is a stale view.
  if (request.expectedVersion !== 0) return { code: "stale_revision" };

  // (3) Source: the topic must belong to this room and the event must be a
  // delivered public event of that topic (same delivery expression as the
  // timeline: no outbox row counts as delivered unless needs_check).
  const topic = await tx.query(
    "SELECT 1 FROM room_topic WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, room.id, request.topicId],
  );
  if (!topic.rowCount) return { code: "reference_invalid", field: "topicId" };
  const {
    rows: [event],
  } = await tx.query<{ topic_id: string; delivery: string }>(
    `SELECT e.topic_id::text AS topic_id,
       CASE WHEN o.needs_check THEN 'uncertain' ELSE coalesce(o.state,'delivered') END AS delivery
     FROM room_event e LEFT JOIN room_outbox o USING(tenant,room,seq)
     WHERE e.tenant=$1 AND e.room=$2 AND e.seq=$3 LIMIT 1`,
    [tenant, room.id, request.sourceSeq],
  );
  if (!event) return { code: "source_invalid", reason: "source_not_delivered" };
  if (event.topic_id !== request.topicId)
    return { code: "source_invalid", reason: "source_topic_mismatch" };
  if (event.delivery !== "delivered")
    return { code: "source_invalid", reason: "source_not_delivered" };

  // (4) Owner and reviewer must both be eligible members of this room.
  const valid = await validTaskMembers(tx, tenant, room.id, [
    request.ownerUid,
    request.reviewerUid,
  ]);
  if (!valid.has(request.ownerUid))
    return { code: "reference_invalid", field: "ownerUid" };
  if (!valid.has(request.reviewerUid))
    return { code: "reference_invalid", field: "reviewerUid" };

  // (5) Optional agent must be the owner's own active non-legacy binding of
  // this room, and must be narrowed to (or not narrowed away from) the topic.
  if (request.agentId !== undefined) {
    const ok = await agentValidFor(
      tx,
      tenant,
      room.id,
      request.ownerUid,
      request.topicId,
      request.agentId,
    );
    if (!ok) return { code: "reference_invalid", field: "agentId" };
  }

  // (6) Dependencies: every id must exist in this room; the combined graph
  // reachable from the new task must stay acyclic.
  const { rows: existing } = await tx.query<{
    id: string;
    depends_on: string[] | null;
  }>(
    "SELECT id::text AS id, depends_on::text[] AS depends_on FROM room_task WHERE tenant=$1 AND room=$2",
    [tenant, room.id],
  );
  const known = new Set(existing.map((row) => row.id));
  for (const dep of dependsOn)
    if (!known.has(dep))
      return { code: "reference_invalid", field: "dependsOn" };
  const taskId = randomUUID();
  const cycle = dependencyCycle(
    existing.map((row) => ({ id: row.id, dependsOn: row.depends_on ?? [] })),
    { id: taskId, dependsOn },
  );
  if (cycle) return { code: "dependency_cycle" };

  // (7) Persist the task (version 1, proposed), its create action row and the
  // idempotency ledger. No other table is touched.
  const {
    rows: [inserted],
  } = await tx.query<TaskRow>(
    `INSERT INTO room_task(tenant,room,id,topic_id,source_seq,title,objective,acceptance,
       proposer_uid,owner_uid,reviewer_uid,agent_id,publication_ref,depends_on,state,version,attempt_no)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::uuid[],'proposed',1,0)
     RETURNING ${taskColumns}`,
    [
      tenant,
      room.id,
      taskId,
      request.topicId,
      request.sourceSeq,
      request.title,
      request.objective,
      request.acceptance,
      actorUid,
      request.ownerUid,
      request.reviewerUid,
      request.agentId ?? null,
      request.publicationRef ?? null,
      dependsOn,
    ],
  );
  await tx.query(
    `INSERT INTO room_task_action(tenant,room,task,version,action,actor_uid,from_state,to_state,attempt_id,attempt_no,note,reason)
     VALUES($1,$2,$3,1,'create',$4,NULL,'proposed',NULL,NULL,NULL,NULL)`,
    [tenant, room.id, taskId, actorUid],
  );
  const view = await viewOfTask(tx, tenant, room.id, inserted);
  const result: RoomTaskResult = { code: "ok", taskId, task: view };
  await writeLedger(
    tx,
    tenant,
    room.id,
    actorUid,
    request.requestId,
    taskId,
    digest,
    result,
  );
  return result;
}

type ActContext = {
  tenant: string;
  room: TaskRoom;
  actorUid: string;
  me: MemberRow;
  taskId: string;
  request: TaskAction;
};

async function actInTx(
  tx: PoolClient,
  ctx: ActContext,
): Promise<RoomTaskResult> {
  const { tenant, room, actorUid, me, taskId, request } = ctx;
  const digest = hash(
    payloadDigest({
      kind: "task:action",
      taskId,
      action: request.action,
      expectedVersion: request.expectedVersion,
      ...(request.action === "return" ? { note: request.note } : {}),
      ...(request.action === "submit"
        ? { artifactId: request.artifactId }
        : {}),
      ...(request.action === "approve" || request.action === "return"
        ? { artifactVersion: request.artifactVersion }
        : {}),
      ...(request.action === "resume" && request.dependencies !== undefined
        ? { dependencies: request.dependencies }
        : {}),
    }),
  );
  // (2) Idempotency before any sweep, version or state check: a replay after
  // the task has moved on still returns the original stored result.
  const prior = await readLedger(
    tx,
    tenant,
    room.id,
    actorUid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayResult(prior.result)
      : { code: "conflict", taskId };

  // (3) Lazy revocation and artifact-permission sweeps inside the room lock.
  await sweepRevoked(tx, tenant, room.id);
  await sweepArtifactPermissions(tx, tenant, room.id);

  // (4) Room gate.
  const gate = roomGate(room);
  if (gate) return { code: gate, taskId };

  // (5) Lock the task row (the room lock already serialised this room).
  const {
    rows: [row],
  } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
    [tenant, room.id, taskId],
  );
  if (!row) return { code: "task_not_found", taskId };
  const reject = async (code: RoomTaskCode): Promise<RoomTaskResult> => ({
    code,
    taskId,
    task: await viewOfTask(tx, tenant, room.id, row),
  });

  // (6) Order: version -> transition legality -> role -> action precondition.
  if (Number(request.expectedVersion) !== Number(row.version))
    return reject("stale_revision");
  const relation = {
    proposer: actorUid === row.proposer_uid,
    owner: actorUid === row.owner_uid,
    reviewer: actorUid === row.reviewer_uid,
    member: me.role !== "observer",
    observer: me.role === "observer",
    system: false,
  };
  const transition = taskTransition(request.action, row.state, relation);
  if (!transition.ok) return reject(transition.code);
  const action = request.action;
  let actionArtifactId: string | null = null;
  let actionArtifactVersion: number | null = null;
  if (action === "start") {
    const pinned = await pinDependencies(tx, tenant, room.id, row);
    if (pinned) return reject(pinned);
  }
  if (action === "resume") {
    const depsOk = await dependenciesDone(
      tx,
      tenant,
      room.id,
      row.depends_on ?? [],
    );
    const valid = await validTaskMembers(tx, tenant, room.id, [
      row.owner_uid,
      row.reviewer_uid,
    ]);
    const membersOk = valid.has(row.owner_uid) && valid.has(row.reviewer_uid);
    const agentOk =
      row.agent_id === null
        ? true
        : await agentValidFor(
            tx,
            tenant,
            room.id,
            row.owner_uid,
            row.topic_id,
            row.agent_id,
          );
    if (!depsOk || !membersOk || !agentOk) return reject("blocked_reason");
    const reconfirmed = await confirmResumeDependencies(
      tx,
      tenant,
      room.id,
      row,
      request.action === "resume" ? request.dependencies : undefined,
    );
    if (reconfirmed) return reject(reconfirmed);
  }
  if (action === "submit") {
    if (row.attempt_id === null) return reject("invalid_transition");
    const resolved = await resolveSubmitArtifact(
      tx,
      tenant,
      room.id,
      taskId,
      row.attempt_id,
      request.artifactId,
    );
    if (!resolved.ok) return reject(resolved.code);
    actionArtifactId = resolved.artifactId;
    actionArtifactVersion = resolved.version;
  }
  if (action === "approve" || action === "return") {
    const checked = await verifyActionArtifactVersion(
      tx,
      tenant,
      room.id,
      row,
      request.artifactVersion,
    );
    if (!checked.ok) return reject(checked.code);
    actionArtifactId = checked.artifactId;
    actionArtifactVersion = checked.version;
  }

  // (7) Apply the transition and append the immutable action row.
  const toState = transition.to;
  let attemptId = row.attempt_id;
  let attemptNo = Number(row.attempt_no);
  if (action === "start") {
    attemptId = randomUUID();
    attemptNo += 1;
  }
  const keptAttemptId = attemptNo >= 1 ? attemptId : null;
  let submittedArtifactId = row.submitted_artifact_id;
  let approvedArtifactId = row.approved_artifact_id;
  if (action === "submit") submittedArtifactId = actionArtifactId;
  if (action === "return") submittedArtifactId = null;
  if (action === "approve") approvedArtifactId = row.submitted_artifact_id;
  if (action === "start") submittedArtifactId = null;
  const {
    rows: [updated],
  } = await tx.query<TaskRow>(
    `UPDATE room_task SET state=$4,blocked_reason=NULL,attempt_id=$5,attempt_no=$6,
       submitted_artifact_id=$7,approved_artifact_id=$8,
       version=version+1,updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND version=$9
     RETURNING ${taskColumns}`,
    [
      tenant,
      room.id,
      taskId,
      toState,
      keptAttemptId,
      attemptNo,
      submittedArtifactId,
      approvedArtifactId,
      row.version,
    ],
  );
  if (!updated) throw new Error("room_task act version conflict");
  const hasAttempt = attemptNo >= 1;
  const note = request.action === "return" ? request.note : null;
  await tx.query(
    `INSERT INTO room_task_action(tenant,room,task,version,action,actor_uid,from_state,to_state,attempt_id,attempt_no,note,reason,artifact_id,artifact_version)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NULL,$12,$13)`,
    [
      tenant,
      room.id,
      taskId,
      updated.version,
      action,
      actorUid,
      row.state,
      toState,
      hasAttempt ? attemptId : null,
      hasAttempt ? attemptNo : null,
      note,
      actionArtifactId,
      actionArtifactVersion,
    ],
  );
  // (8) T03 side effects in the same transaction. Replacing an upstream
  // approved artifact (only reachable after revise) blocks downstream pinned
  // bindings; submit/approve write the fixed status notice only.
  if (
    action === "approve" &&
    row.approved_artifact_id !== null &&
    row.submitted_artifact_id !== null &&
    row.approved_artifact_id !== row.submitted_artifact_id
  )
    await blockDependentsOnArtifactChange(
      tx,
      tenant,
      room.id,
      taskId,
      row.submitted_artifact_id,
    );
  if (action === "submit" || action === "approve") {
    await emitStatusNotice(
      tx,
      tenant,
      room.id,
      row.topic_id,
      taskNoticeText(
        action === "submit" ? "submit" : "approve",
        Number(actionArtifactVersion),
      ),
    );
  }
  // (9) Dependency decline/cancel pauses in-flight dependents in the same
  // transaction. Each system block writes its own action row and no ledger.
  // T04: a proposer cancel also records the stop request on any active lease
  // of this task and ends it (T01 terminal cancelled semantics unchanged).
  if (action === "cancel" && toState === "cancelled") {
    await tx.query(
      `UPDATE room_task_lease SET state='cancelled',
         stop_requested_at=coalesce(stop_requested_at,clock_timestamp()),
         stop_reason=coalesce(stop_reason,'task_cancelled'),
         ended_at=clock_timestamp(),end_reason='cancelled'
       WHERE tenant=$1 AND room=$2 AND task=$3 AND state='active'`,
      [tenant, room.id, taskId],
    );
  }
  if (
    (action === "decline" && toState === "declined") ||
    (action === "cancel" && toState === "cancelled")
  )
    await blockDependents(tx, tenant, room.id, taskId);

  const view = await viewOfTask(tx, tenant, room.id, updated);
  const result: RoomTaskResult = { code: "ok", taskId, task: view };
  await writeLedger(
    tx,
    tenant,
    room.id,
    actorUid,
    request.requestId,
    taskId,
    digest,
    result,
  );
  return result;
}

async function listInTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  topicId: string | undefined,
): Promise<RoomTaskList> {
  const scope = topicId?.toLowerCase() ?? null;
  const { rows } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND ($3::uuid IS NULL OR topic_id=$3::uuid)
     ORDER BY updated_at DESC, id LIMIT 200`,
    [tenant, roomId, scope],
  );
  return { tasks: await viewsOf(tx, tenant, roomId, rows) };
}

// Pure read used by the device task_offers query: never sweeps, never locks a
// task, never writes. Only tasks owned by the caller in a non-terminal state.
async function offersInTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uid: string,
): Promise<RoomTaskView[]> {
  const { rows } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND owner_uid=$3
       AND state IN ('proposed','accepted','running','submitted','blocked')
     ORDER BY updated_at DESC, id`,
    [tenant, roomId, uid],
  );
  const views = await viewsOf(tx, tenant, roomId, rows);
  // T03: task_offers stays on the T01 whitelist. Artifact metadata and
  // pinned dependency records (and any handoff note) never enter this payload.
  return views.map((view) => {
    const {
      submittedArtifactId: _submitted,
      approvedArtifactId: _approved,
      dependencies: _dependencies,
      ...rest
    } = view;
    return {
      ...rest,
      events: rest.events.map((event) => {
        const {
          artifactId: _artifactId,
          artifactVersion: _version,
          ...e
        } = event;
        return e;
      }),
    };
  });
}

export async function taskOffersTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uid: string,
): Promise<RoomTaskOffers> {
  return {
    roomId,
    offers: await offersInTx(tx, tenant, roomId, uid),
  };
}

// ---------- T04 (#136): device dispatch, leases and sweeper ---------------

export type TaskCaller = { uid: string; epoch: number; deviceId: string };

type LeaseRow = {
  attempt_id: string;
  attempt_no: number;
  agent_id: string | null;
  uid: string;
  device_id: string;
  state: RoomTaskLeaseState;
  lease_until_ms: number;
  heartbeat_at_ms: number | null;
  stop_requested_at_ms: number | null;
  stop_reason: RoomTaskLeaseStopReason | null;
  ended_at_ms: number | null;
  end_reason: string | null;
};

const leaseColumns = (p = "") =>
  `${p}attempt_id::text AS attempt_id, ${p}attempt_no, ${p}agent_id::text AS agent_id,
  ${p}uid, ${p}device_id, ${p}state,
  floor(extract(epoch FROM ${p}lease_until)*1000)::float8 AS lease_until_ms,
  floor(extract(epoch FROM ${p}heartbeat_at)*1000)::float8 AS heartbeat_at_ms,
  floor(extract(epoch FROM ${p}stop_requested_at)*1000)::float8 AS stop_requested_at_ms,
  ${p}stop_reason,
  floor(extract(epoch FROM ${p}ended_at)*1000)::float8 AS ended_at_ms,
  ${p}end_reason`;

const blockableStates = ["proposed", "accepted", "running", "submitted"];

function replayDispatch(
  stored: RoomTaskDispatchResult,
): RoomTaskDispatchResult {
  return { ...stored, code: "replayed", replayed: true };
}

// Same room lock order as RoomTasks.access: chat_id (or web:<roomId>) advisory
// lock -> room FOR UPDATE. The member row was already checked by roomRpc.
async function lockDispatchRoom(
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
  const lock = pre.chat_id ?? webLockKey(roomId);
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

// Same roster-drift pause as the web access chain: pauses and cancels pending
// work, never writes an outbox notice.
async function pauseTaskRoom(tx: PoolClient, tenant: string, roomId: string) {
  const key = [tenant, roomId];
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

// T04 (#136): the device dispatch ops reuse the same room authorization chain
// as RoomTasks.access. Inside the room lock the directory must be fresh (60s,
// fail-closed on a failed sync) and verifyOriginRoom must report a synced
// snapshot: directory epochs for every current member, and for group rooms the
// live roster against members_snapshot. A drifted/stale managed live room is
// paused exactly like the web chain and the request is rejected (undefined ->
// 404) before the ledger, sweeps or any task/lease/artifact/notice write.
async function dispatchRoomAuthorized(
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
  )
    await pauseTaskRoom(tx, tenant, room.id);
  return false;
}

// Device caller must still be an eligible non-observer member: present, not
// withdrawn/invited, same epoch as the directory and active in the directory.
async function callerValid(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  caller: TaskCaller,
): Promise<boolean> {
  const {
    rows: [m],
  } = await tx.query<{ epoch: number; role: string }>(
    `SELECT epoch,role FROM room_member
     WHERE tenant=$1 AND room=$2 AND uid=$3 AND NOT withdrawn AND NOT invited`,
    [tenant, roomId, caller.uid],
  );
  if (!m || m.role === "observer" || Number(m.epoch) !== Number(caller.epoch))
    return false;
  const valid = await validTaskMembers(tx, tenant, roomId, [caller.uid]);
  return valid.has(caller.uid);
}

// A task bound to an agent may only be claimed/heartbeated/submitted by the
// owner's active non-legacy binding on the calling device (with topic
// narrowing satisfied). Tasks without an agent only require the owner device.
async function agentBoundToDevice(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  task: TaskRow,
  caller: TaskCaller,
): Promise<boolean> {
  if (task.agent_id === null) return true;
  const {
    rows: [agent],
  } = await tx.query<{
    uid: string;
    state: string;
    legacy: boolean;
    device: string | null;
    consent: boolean;
  }>(
    `SELECT uid,state,legacy,device,consent FROM room_agent
     WHERE tenant=$1 AND room=$2 AND agent_id=$3`,
    [tenant, roomId, task.agent_id],
  );
  if (
    !agent ||
    agent.uid !== task.owner_uid ||
    agent.state !== "active" ||
    agent.legacy ||
    !agent.consent ||
    agent.device !== caller.deviceId
  )
    return false;
  const { rows: narrow } = await tx.query<{ topic_id: string }>(
    `SELECT topic_id::text AS topic_id FROM room_agent_topic
     WHERE tenant=$1 AND room=$2 AND agent_id=$3`,
    [tenant, roomId, task.agent_id],
  );
  if (narrow.length && !narrow.some((row) => row.topic_id === task.topic_id))
    return false;
  return true;
}

async function activeLeaseOfTask(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  taskId: string,
): Promise<LeaseRow | undefined> {
  const {
    rows: [lease],
  } = await tx.query<LeaseRow>(
    `SELECT ${leaseColumns()} FROM room_task_lease
     WHERE tenant=$1 AND room=$2 AND task=$3 AND state='active'`,
    [tenant, roomId, taskId],
  );
  return lease;
}

async function leaseOfAttempt(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  taskId: string,
  attemptId: string,
): Promise<LeaseRow | undefined> {
  const {
    rows: [lease],
  } = await tx.query<LeaseRow>(
    `SELECT ${leaseColumns()} FROM room_task_lease
     WHERE tenant=$1 AND room=$2 AND task=$3 AND attempt_id=$4 FOR UPDATE`,
    [tenant, roomId, taskId, attemptId],
  );
  return lease;
}

async function agentHasActiveLease(
  tx: PoolClient,
  tenant: string,
  agentId: string,
): Promise<boolean> {
  const {
    rows: [row],
  } = await tx.query(
    "SELECT 1 FROM room_task_lease WHERE tenant=$1 AND agent_id=$2 AND state='active' LIMIT 1",
    [tenant, agentId],
  );
  return !!row;
}

async function userHasActiveLease(
  tx: PoolClient,
  tenant: string,
  uid: string,
): Promise<boolean> {
  const {
    rows: [row],
  } = await tx.query(
    "SELECT 1 FROM room_task_lease WHERE tenant=$1 AND uid=$2 AND agent_id IS NULL AND state='active' LIMIT 1",
    [tenant, uid],
  );
  return !!row;
}

// Discussion/work mutual exclusion: a discussion job or an unfinished request
// turn owned by the same agent blocks claiming work in this room (and the
// room_agent_poll claim SQL blocks discussion while a work lease is active).
async function agentInDiscussion(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  agentId: string,
): Promise<boolean> {
  const {
    rows: [job],
  } = await tx.query(
    `SELECT 1 FROM room_job
     WHERE tenant=$1 AND room=$2 AND agent_id=$3 AND state IN ('pending','claimed') LIMIT 1`,
    [tenant, roomId, agentId],
  );
  if (job) return true;
  const {
    rows: [turn],
  } = await tx.query(
    `SELECT 1 FROM room_request_turn
     WHERE tenant=$1 AND room=$2 AND agent_id=$3
       AND state IN ('pending','scheduled','awaiting_human','submitted') LIMIT 1`,
    [tenant, roomId, agentId],
  );
  return !!turn;
}

async function activeLeaseCountInRoom(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  nowMs: number,
): Promise<number> {
  const {
    rows: [{ count }],
  } = await tx.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM room_task_lease
     WHERE tenant=$1 AND room=$2 AND state='active'
       AND lease_until > to_timestamp($3::float8/1000.0)`,
    [tenant, roomId, nowMs],
  );
  return Number(count);
}

// Pinned dependency artifacts in depends_on order, deduplicated.
async function dependencyInputs(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  taskId: string,
): Promise<string[]> {
  const { rows } = await tx.query<{ artifact_id: string }>(
    `SELECT artifact_id::text AS artifact_id FROM room_task_dependency
     WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY depends_on`,
    [tenant, roomId, taskId],
  );
  const out: string[] = [];
  for (const row of rows)
    if (!out.includes(row.artifact_id)) out.push(row.artifact_id);
  return out;
}

type TodoDependencyState =
  { kind: "ok" } | { kind: "exclude" } | { kind: "reason"; code: RoomTaskCode };

// Pure read mirror of the pinDependencies preconditions for task_todo:
// tasks whose dependencies are not yet accepted_done with an approved artifact
// are left out of the todo list entirely (they are not actionable yet); tasks
// whose pinned binding is blocked / moved or whose upstream author is no
// longer valid stay visible with a non-claimable reason.
async function todoDependencyState(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  row: TaskRow,
): Promise<TodoDependencyState> {
  const dependsOn = row.depends_on ?? [];
  if (!dependsOn.length) return { kind: "ok" };
  const { rows: upstreams } = await tx.query<{
    id: string;
    state: string;
    approved_artifact_id: string | null;
  }>(
    `SELECT id::text AS id, state, approved_artifact_id::text AS approved_artifact_id
     FROM room_task WHERE tenant=$1 AND room=$2 AND id = ANY($3::uuid[])`,
    [tenant, roomId, dependsOn],
  );
  if (upstreams.length !== dependsOn.length) return { kind: "exclude" };
  const upstreamMap = new Map(upstreams.map((item) => [item.id, item]));
  for (const dep of dependsOn) {
    const upstream = upstreamMap.get(dep);
    if (
      !upstream ||
      upstream.state !== "accepted_done" ||
      upstream.approved_artifact_id === null
    )
      return { kind: "exclude" };
  }
  const { rows: existing } = await tx.query<{
    depends_on: string;
    artifact_id: string;
    state: string;
  }>(
    `SELECT depends_on::text AS depends_on, artifact_id::text AS artifact_id, state
     FROM room_task_dependency WHERE tenant=$1 AND room=$2 AND task=$3`,
    [tenant, roomId, row.id],
  );
  const existingMap = new Map(existing.map((item) => [item.depends_on, item]));
  let reason: RoomTaskCode | undefined;
  for (const dep of dependsOn) {
    const prior = existingMap.get(dep);
    const approved = upstreamMap.get(dep)!.approved_artifact_id!;
    if (prior?.state === "blocked") reason = "reconfirm_required";
    else if (prior && prior.artifact_id !== approved)
      reason = "dependency_blocked";
  }
  if (reason) return { kind: "reason", code: reason };
  const approvedIds = dependsOn.map(
    (dep) => upstreamMap.get(dep)!.approved_artifact_id!,
  );
  const { rows: artifacts } = await tx.query<{
    id: string;
    task_id: string;
    author_uid: string;
  }>(
    `SELECT id::text AS id, task::text AS task_id, author_uid FROM room_artifact
     WHERE tenant=$1 AND room=$2 AND id = ANY($3::uuid[])`,
    [tenant, roomId, approvedIds],
  );
  const artifactMap = new Map(artifacts.map((item) => [item.id, item]));
  const authors = await validTaskMembers(
    tx,
    tenant,
    roomId,
    artifacts.map((item) => item.author_uid),
  );
  for (const dep of dependsOn) {
    const approved = upstreamMap.get(dep)!.approved_artifact_id!;
    const artifact = artifactMap.get(approved);
    if (!artifact || artifact.task_id !== dep) {
      reason = "dependency_blocked";
      break;
    }
    if (!authors.has(artifact.author_uid)) {
      reason = "dependency_blocked";
      break;
    }
  }
  return reason ? { kind: "reason", code: reason } : { kind: "ok" };
}

// Pure read device todo list: never sweeps, never locks a task, never writes
// task/lease rows (a drifted roster or stale directory only pauses the room
// through the shared authorization chain and rejects with 404).
async function todoInTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  caller: TaskCaller,
  roster: string[] | undefined,
  nowMs: number,
): Promise<RoomTaskTodo | undefined> {
  const room = await lockDispatchRoom(tx, tenant, roomId);
  if (!room) return undefined;
  if (!(await dispatchRoomAuthorized(tx, tenant, room, roster)))
    return undefined;
  const { rows } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND owner_uid=$3 AND state='accepted'
     ORDER BY updated_at DESC, id LIMIT 200`,
    [tenant, roomId, caller.uid],
  );
  const views = await viewsOf(tx, tenant, roomId, rows);
  const gate = roomGate(room);
  const callerOk = await callerValid(tx, tenant, roomId, caller);
  const roomActive =
    room.live && room.state === "active" && !room.reopen_required;
  const activeCount = await activeLeaseCountInRoom(tx, tenant, roomId, nowMs);
  const todos: RoomTaskTodoItem[] = [];
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    const view = views[index];
    const dependency = await todoDependencyState(tx, tenant, roomId, row);
    if (dependency.kind === "exclude") continue;
    let reason: RoomTaskCode | undefined = gate;
    if (!reason && !callerOk) reason = "denied";
    if (!reason && !(await agentBoundToDevice(tx, tenant, roomId, row, caller)))
      reason = "denied";
    if (!reason && (await activeLeaseOfTask(tx, tenant, roomId, row.id)))
      reason = "lease_held";
    if (!reason) {
      const busy =
        row.agent_id !== null
          ? (await agentHasActiveLease(tx, tenant, row.agent_id)) ||
            (await agentInDiscussion(tx, tenant, roomId, row.agent_id))
          : await userHasActiveLease(tx, tenant, row.owner_uid);
      if (busy) reason = "agent_busy";
    }
    if (!reason && activeCount >= ROOM_TASK_CONCURRENCY)
      reason = "limit_reached";
    if (!reason && dependency.kind === "reason") reason = dependency.code;
    if (!reason && !roomActive) reason = "closed";
    todos.push({
      task: view,
      claimable: reason === undefined,
      ...(reason !== undefined ? { reason } : {}),
    });
  }
  return { roomId, todos };
}

export async function todoTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  caller: TaskCaller,
  roster: string[] | undefined,
  nowMs: number = Date.now(),
): Promise<RoomTaskTodo | undefined> {
  return todoInTx(tx, tenant, roomId, caller, roster, nowMs);
}

export async function claimTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  caller: TaskCaller,
  request: TaskClaim,
  roster: string[] | undefined,
  nowMs: number = Date.now(),
): Promise<RoomTaskDispatchResult | undefined> {
  const room = await lockDispatchRoom(tx, tenant, roomId);
  if (!room) return undefined;
  if (!(await dispatchRoomAuthorized(tx, tenant, room, roster)))
    return undefined;
  if (!(await callerValid(tx, tenant, roomId, caller)))
    return { code: "denied", taskId: request.taskId };
  const digest = hash(
    payloadDigest({
      kind: "task:claim",
      taskId: request.taskId,
      expectedVersion: request.expectedVersion,
    }),
  );
  const prior = await readLedger<RoomTaskDispatchResult>(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayDispatch(prior.result)
      : { code: "conflict", taskId: request.taskId };

  await sweepRevoked(tx, tenant, roomId);
  await sweepArtifactPermissions(tx, tenant, roomId);
  await sweepDispatchTx(tx, tenant, roomId, nowMs);

  const gate = roomGate(room);
  if (gate) return { code: gate, taskId: request.taskId };

  const {
    rows: [row],
  } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
    [tenant, roomId, request.taskId],
  );
  if (!row) return { code: "task_not_found", taskId: request.taskId };
  if (Number(request.expectedVersion) !== Number(row.version))
    return { code: "stale_revision", taskId: request.taskId };
  if (row.owner_uid !== caller.uid)
    return { code: "denied", taskId: request.taskId };
  const transition = taskTransition("start", row.state, {
    owner: true,
    member: true,
  });
  if (!transition.ok) return { code: transition.code, taskId: request.taskId };
  if (!(await agentBoundToDevice(tx, tenant, roomId, row, caller)))
    return { code: "device_mismatch", taskId: request.taskId };

  // Occupancy preconditions before any write: task lease, serial key
  // (tenant+agentId, or tenant+uid when the task has no agent), discussion
  // exclusion and the 3-way per-room cap. The serial advisory lock keeps two
  // rooms from granting the same key concurrently; the partial unique indexes
  // are the DB backstop.
  if (await activeLeaseOfTask(tx, tenant, roomId, row.id))
    return { code: "lease_held", taskId: request.taskId };
  const dispatchKey = taskDispatchKey({
    agentId: row.agent_id,
    ownerUid: row.owner_uid,
  });
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
    tenant,
    "task-agent:" + dispatchKey,
  ]);
  const busy =
    row.agent_id !== null
      ? (await agentHasActiveLease(tx, tenant, row.agent_id)) ||
        (await agentInDiscussion(tx, tenant, roomId, row.agent_id))
      : await userHasActiveLease(tx, tenant, row.owner_uid);
  if (busy) return { code: "agent_busy", taskId: request.taskId };
  if (
    (await activeLeaseCountInRoom(tx, tenant, roomId, nowMs)) >=
    ROOM_TASK_CONCURRENCY
  )
    return { code: "limit_reached", taskId: request.taskId };
  const pinned = await pinDependencies(tx, tenant, roomId, row);
  if (pinned) return { code: pinned, taskId: request.taskId };

  const inputs = await dependencyInputs(tx, tenant, roomId, row.id);
  const attemptId = randomUUID();
  const attemptNo = Number(row.attempt_no) + 1;
  const {
    rows: [updated],
  } = await tx.query<TaskRow>(
    `UPDATE room_task SET state='running',blocked_reason=NULL,attempt_id=$4,attempt_no=$5,
       submitted_artifact_id=NULL,version=version+1,updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND version=$6
     RETURNING ${taskColumns}`,
    [tenant, roomId, row.id, attemptId, attemptNo, row.version],
  );
  if (!updated) throw new Error("room_task claim version conflict");
  await tx.query(
    `INSERT INTO room_task_action(tenant,room,task,version,action,actor_uid,from_state,to_state,attempt_id,attempt_no,note,reason,artifact_id,artifact_version)
     VALUES($1,$2,$3,$4,'start',$5,'accepted','running',$6,$7,NULL,NULL,NULL,NULL)`,
    [tenant, roomId, row.id, updated.version, caller.uid, attemptId, attemptNo],
  );
  const leaseUntil = taskLeaseDeadline(nowMs);
  await tx.query(
    `INSERT INTO room_task_lease(tenant,room,task,attempt_id,attempt_no,agent_id,uid,device_id,state,lease_until,heartbeat_at,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,'active',
       to_timestamp($9::float8/1000.0),to_timestamp($10::float8/1000.0),to_timestamp($10::float8/1000.0))`,
    [
      tenant,
      roomId,
      row.id,
      attemptId,
      attemptNo,
      row.agent_id,
      caller.uid,
      caller.deviceId,
      leaseUntil,
      nowMs,
    ],
  );
  const view = await viewOfTask(tx, tenant, roomId, updated);
  const result: RoomTaskDispatchResult = {
    code: "ok",
    taskId: row.id,
    attemptId,
    attemptNo,
    leaseUntil,
    task: view,
    inputs,
  };
  await writeLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    row.id,
    digest,
    result,
  );
  return result;
}

export async function heartbeatTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  caller: TaskCaller,
  request: TaskHeartbeat,
  roster: string[] | undefined,
  nowMs: number = Date.now(),
): Promise<RoomTaskDispatchResult | undefined> {
  const room = await lockDispatchRoom(tx, tenant, roomId);
  if (!room) return undefined;
  if (!(await dispatchRoomAuthorized(tx, tenant, room, roster)))
    return undefined;
  if (!(await callerValid(tx, tenant, roomId, caller)))
    return { code: "denied", taskId: request.taskId };
  const digest = hash(
    payloadDigest({
      kind: "task:heartbeat",
      taskId: request.taskId,
      attemptId: request.attemptId,
      expectedVersion: request.expectedVersion,
    }),
  );
  const prior = await readLedger<RoomTaskDispatchResult>(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayDispatch(prior.result)
      : { code: "conflict", taskId: request.taskId };

  await sweepRevoked(tx, tenant, roomId);
  await sweepArtifactPermissions(tx, tenant, roomId);
  await sweepDispatchTx(tx, tenant, roomId, nowMs);

  const gate = roomGate(room);
  if (gate === "expired") return { code: "expired", taskId: request.taskId };

  const {
    rows: [row],
  } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
    [tenant, roomId, request.taskId],
  );
  if (!row) return { code: "task_not_found", taskId: request.taskId };
  if (Number(request.expectedVersion) !== Number(row.version))
    return { code: "stale_revision", taskId: request.taskId };
  if (row.owner_uid !== caller.uid)
    return { code: "denied", taskId: request.taskId };
  if (row.attempt_id !== request.attemptId)
    return { code: "attempt_mismatch", taskId: request.taskId };
  const lease = await leaseOfAttempt(
    tx,
    tenant,
    roomId,
    row.id,
    request.attemptId,
  );
  if (!lease) return { code: "attempt_mismatch", taskId: request.taskId };
  if (lease.device_id !== caller.deviceId)
    return { code: "device_mismatch", taskId: request.taskId };
  if (lease.state === "expired")
    return { code: "lease_expired", taskId: request.taskId };
  if (lease.state !== "active" || row.state !== "running")
    return { code: "invalid_transition", taskId: request.taskId };
  if (!(await agentBoundToDevice(tx, tenant, roomId, row, caller)))
    return { code: "device_mismatch", taskId: request.taskId };

  const stopRequested =
    gate === "closed" ||
    lease.stop_requested_at_ms !== null ||
    !room.live ||
    room.state !== "active" ||
    room.reopen_required;
  if (stopRequested) {
    // Paused / stop already requested: heartbeat answers 200 with
    // stopRequested=true and never extends lease_until.
    await tx.query(
      `UPDATE room_task_lease SET
         heartbeat_at=to_timestamp($5::float8/1000.0),
         stop_requested_at=coalesce(stop_requested_at,to_timestamp($5::float8/1000.0)),
         stop_reason=coalesce(stop_reason,'room_paused')
       WHERE tenant=$1 AND room=$2 AND task=$3 AND attempt_id=$4 AND state='active'`,
      [tenant, roomId, row.id, request.attemptId, nowMs],
    );
    const view = await viewOfTask(tx, tenant, roomId, row);
    const result: RoomTaskDispatchResult = {
      code: "ok",
      taskId: row.id,
      attemptId: request.attemptId,
      leaseUntil: lease.lease_until_ms,
      stopRequested: true,
      task: view,
    };
    await writeLedger(
      tx,
      tenant,
      roomId,
      caller.uid,
      request.requestId,
      row.id,
      digest,
      result,
    );
    return result;
  }

  const leaseUntil = taskLeaseDeadline(nowMs);
  await tx.query(
    `UPDATE room_task_lease SET lease_until=to_timestamp($5::float8/1000.0),
       heartbeat_at=to_timestamp($6::float8/1000.0)
     WHERE tenant=$1 AND room=$2 AND task=$3 AND attempt_id=$4 AND state='active'`,
    [tenant, roomId, row.id, request.attemptId, leaseUntil, nowMs],
  );
  const view = await viewOfTask(tx, tenant, roomId, row);
  const result: RoomTaskDispatchResult = {
    code: "ok",
    taskId: row.id,
    attemptId: request.attemptId,
    leaseUntil,
    stopRequested: false,
    task: view,
  };
  await writeLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    row.id,
    digest,
    result,
  );
  return result;
}

export async function submitTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  caller: TaskCaller,
  request: TaskSubmit,
  roster: string[] | undefined,
  nowMs: number = Date.now(),
): Promise<RoomTaskDispatchResult | undefined> {
  const room = await lockDispatchRoom(tx, tenant, roomId);
  if (!room) return undefined;
  if (!(await dispatchRoomAuthorized(tx, tenant, room, roster)))
    return undefined;
  if (!(await callerValid(tx, tenant, roomId, caller)))
    return { code: "denied", taskId: request.taskId };
  const digest = hash(
    payloadDigest({
      kind: "task:submit",
      taskId: request.taskId,
      attemptId: request.attemptId,
      expectedVersion: request.expectedVersion,
      artifactKind: request.kind,
      ref: request.ref,
      ...(request.commitSha !== undefined
        ? { commitSha: request.commitSha }
        : {}),
      summary: request.summary,
      verify: request.verify,
      limits: request.limits,
    }),
  );
  const prior = await readLedger<RoomTaskDispatchResult>(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayDispatch(prior.result)
      : { code: "conflict", taskId: request.taskId };

  await sweepRevoked(tx, tenant, roomId);
  await sweepArtifactPermissions(tx, tenant, roomId);
  await sweepDispatchTx(tx, tenant, roomId, nowMs);

  const gate = roomGate(room);
  if (gate) return { code: gate, taskId: request.taskId };

  const {
    rows: [row],
  } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
    [tenant, roomId, request.taskId],
  );
  if (!row) return { code: "task_not_found", taskId: request.taskId };
  if (Number(request.expectedVersion) !== Number(row.version))
    return { code: "stale_revision", taskId: request.taskId };
  if (row.owner_uid !== caller.uid)
    return { code: "denied", taskId: request.taskId };
  if (row.attempt_id !== request.attemptId)
    return { code: "attempt_mismatch", taskId: request.taskId };
  const lease = await leaseOfAttempt(
    tx,
    tenant,
    roomId,
    row.id,
    request.attemptId,
  );
  if (!lease) return { code: "attempt_mismatch", taskId: request.taskId };
  if (lease.device_id !== caller.deviceId)
    return { code: "device_mismatch", taskId: request.taskId };
  if (lease.state === "expired")
    return { code: "lease_expired", taskId: request.taskId };
  if (
    row.state !== "running" &&
    lease.state === "submitted" &&
    row.state === "accepted"
  )
    // A returned task keeps its previous attempt id: resubmitting through that
    // finished attempt is an old-attempt submission, never a new deliverable.
    return { code: "attempt_mismatch", taskId: request.taskId };
  if (lease.state !== "active" || row.state !== "running")
    return { code: "invalid_transition", taskId: request.taskId };
  if (lease.stop_requested_at_ms !== null)
    return { code: "closed", taskId: request.taskId };
  if (!(await agentBoundToDevice(tx, tenant, roomId, row, caller)))
    return { code: "device_mismatch", taskId: request.taskId };

  // T03 artifact validation and insertion (max+1) under the same transaction;
  // a rejected ref writes nothing.
  const inserted = await insertArtifactInTx(
    tx,
    tenant,
    roomId,
    row.id,
    request.attemptId,
    caller.uid,
    {
      kind: request.kind,
      ref: request.ref,
      ...(request.commitSha !== undefined
        ? { commitSha: request.commitSha }
        : {}),
      summary: request.summary,
      verify: request.verify,
      limits: request.limits,
    },
    nowMs,
  );
  if (!inserted.ok)
    return {
      code: "artifact_invalid",
      taskId: row.id,
      field: inserted.field,
      reason: inserted.reason,
    };
  const artifactId = inserted.row.id;
  const artifactVersion = Number(inserted.row.version);
  const {
    rows: [updated],
  } = await tx.query<TaskRow>(
    `UPDATE room_task SET state='submitted',blocked_reason=NULL,
       submitted_artifact_id=$4,version=version+1,updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND version=$5
     RETURNING ${taskColumns}`,
    [tenant, roomId, row.id, artifactId, row.version],
  );
  if (!updated) throw new Error("room_task submit version conflict");
  await tx.query(
    `INSERT INTO room_task_action(tenant,room,task,version,action,actor_uid,from_state,to_state,attempt_id,attempt_no,note,reason,artifact_id,artifact_version)
     VALUES($1,$2,$3,$4,'submit',$5,'running','submitted',$6,$7,NULL,NULL,$8,$9)`,
    [
      tenant,
      roomId,
      row.id,
      updated.version,
      caller.uid,
      row.attempt_id,
      row.attempt_no,
      artifactId,
      artifactVersion,
    ],
  );
  await tx.query(
    `UPDATE room_task_lease SET state='submitted',ended_at=to_timestamp($5::float8/1000.0),
       end_reason='submitted'
     WHERE tenant=$1 AND room=$2 AND task=$3 AND attempt_id=$4 AND state='active'`,
    [tenant, roomId, row.id, request.attemptId, nowMs],
  );
  await emitStatusNotice(
    tx,
    tenant,
    roomId,
    row.topic_id,
    taskNoticeText("submit", artifactVersion),
  );
  const view = await viewOfTask(tx, tenant, roomId, updated);
  const result: RoomTaskDispatchResult = {
    code: "ok",
    taskId: row.id,
    artifactId,
    artifactVersion,
    attemptId: request.attemptId,
    task: view,
  };
  await writeLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    row.id,
    digest,
    result,
  );
  return result;
}

export async function releaseTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  caller: TaskCaller,
  request: TaskRelease,
  roster: string[] | undefined,
  nowMs: number = Date.now(),
): Promise<RoomTaskDispatchResult | undefined> {
  const room = await lockDispatchRoom(tx, tenant, roomId);
  if (!room) return undefined;
  if (!(await dispatchRoomAuthorized(tx, tenant, room, roster)))
    return undefined;
  if (!(await callerValid(tx, tenant, roomId, caller)))
    return { code: "denied", taskId: request.taskId };
  const digest = hash(
    payloadDigest({
      kind: "task:release",
      taskId: request.taskId,
      attemptId: request.attemptId,
      expectedVersion: request.expectedVersion,
      reason: request.reason,
    }),
  );
  const prior = await readLedger<RoomTaskDispatchResult>(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayDispatch(prior.result)
      : { code: "conflict", taskId: request.taskId };

  await sweepRevoked(tx, tenant, roomId);
  await sweepArtifactPermissions(tx, tenant, roomId);
  await sweepDispatchTx(tx, tenant, roomId, nowMs);

  // task_release is allowed in a paused room (reporting a stop); an expired
  // or ended room still rejects with expired.
  const gate = roomGate(room);
  if (gate === "expired") return { code: "expired", taskId: request.taskId };

  const {
    rows: [row],
  } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
    [tenant, roomId, request.taskId],
  );
  if (!row) return { code: "task_not_found", taskId: request.taskId };
  if (Number(request.expectedVersion) !== Number(row.version))
    return { code: "stale_revision", taskId: request.taskId };
  if (row.owner_uid !== caller.uid)
    return { code: "denied", taskId: request.taskId };
  if (row.attempt_id !== request.attemptId)
    return { code: "attempt_mismatch", taskId: request.taskId };
  const lease = await leaseOfAttempt(
    tx,
    tenant,
    roomId,
    row.id,
    request.attemptId,
  );
  if (!lease) return { code: "attempt_mismatch", taskId: request.taskId };
  if (lease.device_id !== caller.deviceId)
    return { code: "device_mismatch", taskId: request.taskId };
  if (lease.state === "expired")
    return { code: "lease_expired", taskId: request.taskId };
  if (lease.state !== "active" || row.state !== "running")
    return { code: "invalid_transition", taskId: request.taskId };

  const leaseState: RoomTaskLeaseState =
    request.reason === "cancelled" ? "cancelled" : "stopped";
  const markStop = request.reason === "cancelled";
  await tx.query(
    `UPDATE room_task_lease SET state=$5,ended_at=to_timestamp($6::float8/1000.0),end_reason=$5,
       stop_requested_at=CASE WHEN $7::boolean THEN coalesce(stop_requested_at,to_timestamp($6::float8/1000.0)) ELSE stop_requested_at END,
       stop_reason=CASE WHEN $7::boolean THEN coalesce(stop_reason,'task_cancelled') ELSE stop_reason END
     WHERE tenant=$1 AND room=$2 AND task=$3 AND attempt_id=$4 AND state='active'`,
    [tenant, roomId, row.id, request.attemptId, leaseState, nowMs, markStop],
  );
  const updated = await blockTask(tx, tenant, roomId, row, "stopped", nowMs);
  const view = await viewOfTask(tx, tenant, roomId, updated);
  const result: RoomTaskDispatchResult = {
    code: "ok",
    taskId: row.id,
    attemptId: request.attemptId,
    task: view,
  };
  await writeLedger(
    tx,
    tenant,
    roomId,
    caller.uid,
    request.requestId,
    row.id,
    digest,
    result,
  );
  return result;
}

type LeaseCheck =
  { ok: true } | { ok: false; reason: "revoked" | "device_disconnected" };

// Device / binding / member validity for an active lease. Member invalidity is
// reported separately so a revoked member keeps the T01 `revoked` reason.
async function leaseActorValid(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  task: TaskRow,
  lease: { uid: string; device_id: string },
  nowMs: number,
): Promise<LeaseCheck> {
  const members = await validTaskMembers(tx, tenant, roomId, [
    task.owner_uid,
    task.reviewer_uid,
    lease.uid,
  ]);
  if (
    !members.has(task.owner_uid) ||
    !members.has(task.reviewer_uid) ||
    !members.has(lease.uid)
  )
    return { ok: false, reason: "revoked" };
  const {
    rows: [device],
  } = await tx.query<{
    uid: string;
    revoked: boolean;
    live: boolean;
    active: boolean | null;
    current: boolean | null;
    ready: boolean;
  }>(
    `SELECT d.uid, d.revoked,
       d.expires > to_timestamp($3::float8/1000.0) AS live,
       (p.body->>'active') = 'true' AS active,
       (p.body->>'epoch')::int = d.epoch AS current,
       EXISTS(SELECT 1 FROM workspace w WHERE w.tenant=d.tenant AND w.ready) AS ready
     FROM duet_device d
     LEFT JOIN record p ON p.tenant=d.tenant AND p.kind='people' AND p.id=d.uid
     WHERE d.tenant=$1 AND d.id=$2`,
    [tenant, lease.device_id, nowMs],
  );
  if (
    !device ||
    device.uid !== lease.uid ||
    device.revoked ||
    !device.live ||
    !device.active ||
    !device.current ||
    !device.ready
  )
    return { ok: false, reason: "device_disconnected" };
  if (task.agent_id !== null) {
    const {
      rows: [agent],
    } = await tx.query<{
      uid: string;
      state: string;
      legacy: boolean;
      device: string | null;
      consent: boolean;
    }>(
      `SELECT uid,state,legacy,device,consent FROM room_agent
       WHERE tenant=$1 AND room=$2 AND agent_id=$3`,
      [tenant, roomId, task.agent_id],
    );
    if (
      !agent ||
      agent.uid !== task.owner_uid ||
      agent.state !== "active" ||
      agent.legacy ||
      !agent.consent ||
      agent.device !== lease.device_id
    )
      return { ok: false, reason: "device_disconnected" };
    const { rows: narrow } = await tx.query<{ topic_id: string }>(
      `SELECT topic_id::text AS topic_id FROM room_agent_topic
       WHERE tenant=$1 AND room=$2 AND agent_id=$3`,
      [tenant, roomId, task.agent_id],
    );
    if (narrow.length && !narrow.some((row) => row.topic_id === task.topic_id))
      return { ok: false, reason: "device_disconnected" };
  }
  return { ok: true };
}

// Lazy / periodic dispatch sweep inside the room lock:
// - lease_until <= now: lease `expired`, task blocked(lease_expired);
// - device revoked/expired/mismatch, agent binding invalid or member gone:
//   lease `disconnected`, task blocked(revoked | device_disconnected);
// - room paused / reopen_required: only records stop_requested_at
//   ('room_paused'); the task stays running and is never auto-reassigned.
// Idempotent: only active leases are touched and each transition is guarded by
// state='active', so repeated ticks or a second instance change nothing.
export async function sweepDispatchTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  nowMs: number = Date.now(),
): Promise<number> {
  const {
    rows: [room],
  } = await tx.query<{ state: string; reopen_required: boolean }>(
    "SELECT state,reopen_required FROM room WHERE tenant=$1 AND id=$2",
    [tenant, roomId],
  );
  if (!room) return 0;
  const { rows: leases } = await tx.query<LeaseRow & { task_id: string }>(
    `SELECT ${leaseColumns("l.")}, l.task::text AS task_id
     FROM room_task_lease l
     WHERE l.tenant=$1 AND l.room=$2 AND l.state='active'
     ORDER BY l.lease_until, l.attempt_id FOR UPDATE OF l`,
    [tenant, roomId],
  );
  let handled = 0;
  for (const lease of leases) {
    const {
      rows: [row],
    } = await tx.query<TaskRow>(
      `SELECT ${taskColumns} FROM room_task
       WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
      [tenant, roomId, lease.task_id],
    );
    if (!row) continue;
    handled++;
    if (taskLeaseExpired(lease.lease_until_ms, nowMs)) {
      await tx.query(
        `UPDATE room_task_lease SET state='expired',ended_at=to_timestamp($5::float8/1000.0),
           end_reason='lease_expired'
         WHERE tenant=$1 AND room=$2 AND task=$3 AND attempt_id=$4 AND state='active'`,
        [tenant, roomId, row.id, lease.attempt_id, nowMs],
      );
      if (blockableStates.includes(row.state))
        await blockTask(tx, tenant, roomId, row, "lease_expired", nowMs);
      continue;
    }
    const validity = await leaseActorValid(
      tx,
      tenant,
      roomId,
      row,
      { uid: lease.uid, device_id: lease.device_id },
      nowMs,
    );
    if (!validity.ok) {
      await tx.query(
        `UPDATE room_task_lease SET state='disconnected',ended_at=to_timestamp($5::float8/1000.0),
           end_reason=$6
         WHERE tenant=$1 AND room=$2 AND task=$3 AND attempt_id=$4 AND state='active'`,
        [tenant, roomId, row.id, lease.attempt_id, nowMs, validity.reason],
      );
      if (blockableStates.includes(row.state))
        await blockTask(tx, tenant, roomId, row, validity.reason, nowMs);
      continue;
    }
    if (room.state !== "active" || room.reopen_required) {
      await tx.query(
        `UPDATE room_task_lease SET
           stop_requested_at=coalesce(stop_requested_at,to_timestamp($5::float8/1000.0)),
           stop_reason=coalesce(stop_reason,'room_paused')
         WHERE tenant=$1 AND room=$2 AND task=$3 AND attempt_id=$4 AND state='active'`,
        [tenant, roomId, row.id, lease.attempt_id, nowMs],
      );
    }
  }
  return handled;
}

export class RoomTasks {
  constructor(private db: Store) {}

  private async transaction<T>(action: (tx: PoolClient) => Promise<T>) {
    const tx = await this.db.pool.connect();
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

  // Same roster-drift pause as the report access chain: pauses and cancels
  // pending work, never writes an outbox notice.
  private async pause(tx: PoolClient, tenant: string, roomId: string) {
    await pauseTaskRoom(tx, tenant, roomId);
  }

  // Shared access chain for every task route: membership row -> source-aware
  // lock (chat id, or web:<roomId> for web-origin rooms) -> room FOR UPDATE ->
  // directory/roster/epoch/session verification. Any failure returns undefined
  // so the route answers an empty 404 and never reveals the room or task.
  private async access<T>(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    action: (tx: PoolClient, room: TaskRoom, me: OriginMember) => Promise<T>,
  ): Promise<T | undefined> {
    if (!tasksEnabled()) return undefined;
    const tenant = this.db.tenant;
    const candidates = await this.db.pool.query<{
      id: string;
      chat_id: string | null;
      origin: string;
    }>(
      `SELECT r.id,r.chat_id,r.origin FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
       WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND NOT m.withdrawn
       AND r.id=$4 ORDER BY r.expires DESC`,
      [tenant, user.uid, user.epoch, roomId],
    );
    const candidate = candidates.rows[0];
    if (!candidate) return undefined;
    const chat = candidate.chat_id;
    const lock = chat ?? webLockKey(candidate.id);
    const ids =
      candidate.origin === "web" || chat === null
        ? undefined
        : await listMembers(chat).catch(() => []);
    return this.transaction(async (tx) => {
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
        [tenant, lock],
      );
      const {
        rows: [room],
      } = await tx.query<OriginRoom & { live: boolean }>(
        `SELECT id,chat_id,origin,owner,managed,state,revision,next_seq,reopen_required,
           members_snapshot,link_start_seq,expires>clock_timestamp() AS live
         FROM room WHERE tenant=$1 AND id=$2
           AND (($3::text IS NOT NULL AND chat_id=$3)
             OR ($3::text IS NULL AND origin='web' AND chat_id IS NULL))
         FOR UPDATE`,
        [tenant, candidate.id, chat],
      );
      if (!room) return undefined;
      const snapshot = Array.isArray(room.members_snapshot)
        ? room.members_snapshot.map(String)
        : [];
      const normalized: TaskRoom = {
        ...room,
        members_snapshot: snapshot,
      };
      const { members, synced } = await verifyOriginRoom(
        tx,
        tenant,
        normalized as unknown as OriginRoom,
        ids,
      );
      if (
        !synced &&
        room.managed &&
        room.state !== "ended" &&
        !room.reopen_required &&
        room.live
      )
        await this.pause(tx, tenant, room.id);
      const me = members.find(
        (m) => m.uid === user.uid && !m.withdrawn && m.epoch === user.epoch,
      );
      if (!me) return undefined;
      if (!(await sessionValid(tx, tenant, user))) return undefined;
      const directoryEpoch = await activeEmployeeEpoch(tx, tenant, user.uid);
      if (directoryEpoch === undefined || directoryEpoch !== user.epoch)
        return undefined;
      if (!synced) return undefined;
      if (room.managed && !agentsEnabled()) return undefined;
      if (me.invited) return undefined;
      return action(tx, normalized, me);
    });
  }

  async list(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    query: TaskListQuery,
  ): Promise<RoomTaskList | undefined> {
    return this.access(user, listMembers, roomId, async (tx, room) => {
      await sweepRevoked(tx, this.db.tenant, room.id);
      return listInTx(tx, this.db.tenant, room.id, query.topicId);
    });
  }

  async create(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    request: TaskCreate,
  ): Promise<RoomTaskResult | undefined> {
    return this.access(user, listMembers, roomId, (tx, room, me) =>
      createInTx(tx, this.db.tenant, room, me, user.uid, request),
    );
  }

  async act(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    taskId: string,
    request: TaskAction,
  ): Promise<RoomTaskResult | undefined> {
    const id = taskId.toLowerCase();
    return this.access(user, listMembers, roomId, (tx, room, me) =>
      actInTx(tx, {
        tenant: this.db.tenant,
        room,
        actorUid: user.uid,
        me,
        taskId: id,
        request,
      }),
    );
  }

  async listArtifacts(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    taskId: string,
    query: ArtifactListQuery,
  ): Promise<RoomArtifactList | undefined> {
    return this.access(user, listMembers, roomId, (tx, room, me) =>
      listArtifactsInTx(
        tx,
        this.db.tenant,
        room,
        me,
        user.uid,
        taskId.toLowerCase(),
        query,
      ),
    );
  }

  async createArtifact(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    taskId: string,
    request: ArtifactCreate,
  ): Promise<RoomArtifactResult | undefined> {
    return this.access(user, listMembers, roomId, (tx, room, me) =>
      createArtifactInTx(
        tx,
        this.db.tenant,
        room,
        me,
        user.uid,
        taskId.toLowerCase(),
        request,
      ),
    );
  }

  async shareArtifact(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    taskId: string,
    artifactId: string,
    request: ArtifactShare,
  ): Promise<RoomArtifactResult | undefined> {
    return this.access(user, listMembers, roomId, (tx, room, me) =>
      shareArtifactInTx(
        tx,
        this.db.tenant,
        room,
        me,
        user.uid,
        taskId.toLowerCase(),
        artifactId.toLowerCase(),
        request,
      ),
    );
  }
}

// D03 (#164): the relay web escalate-to-human entry reuses the T01 create
// transaction unchanged (same validation, ledger and idempotency).
export { createInTx as taskCreateInTx };
