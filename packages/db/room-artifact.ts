import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { payloadDigest } from "../contracts/room-collab.ts";
import { allows, isSyncPolicy, type SyncPolicy } from "../domain/room-sync.ts";
import {
  ARTIFACT_SHARE_PREFIX,
  artifactCodeStatus,
  artifactCreate,
  artifactDomains,
  artifactListQuery,
  artifactShare,
  artifactShareText,
  validateArtifactRef,
  type ArtifactCreate,
  type ArtifactKind,
  type ArtifactListQuery,
  type ArtifactRefReason,
  type ArtifactShare,
  type RoomArtifactList,
  type RoomArtifactResult,
  type RoomArtifactView,
  type RoomArtifact as ArtifactContract,
  type ArtifactHandoff,
} from "../domain/room-artifact.ts";
import type {
  RoomTaskBlockedReason,
  RoomTaskCode,
  RoomTaskDependency,
} from "../domain/room-task.ts";
import { hash } from "../domain/model.ts";
import { commitPublicEvent } from "./room-topics.ts";
import type { OriginRoom } from "./room-origin.ts";
import {
  blockTask,
  readLedger,
  roomGate,
  sweepRevoked,
  taskColumns,
  tasksEnabled,
  validTaskMembers,
  writeLedger,
  type TaskRoom,
  type TaskRow,
} from "./room-task.ts";

// T03 (#135): immutable artifact storage, dependency pinning/blocking,
// permission sweep, fixed status notices and explicit link sharing. Every
// function here runs inside the caller's RoomTasks.access transaction and room
// lock; nothing imports a worker, a model or a bridge adapter, and nothing
// calls fetch or uploads a file.

export function artifactsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return tasksEnabled(env);
}

type ArtifactRow = {
  id: string;
  task_id: string;
  attempt_id: string;
  version: number;
  kind: ArtifactKind;
  ref: string;
  commit_sha: string | null;
  summary: string;
  verify: string;
  limits: string;
  author_uid: string;
  created_ms: number;
};

const artifactColumns = `id::text AS id, task::text AS task_id, attempt_id::text AS attempt_id,
  version, kind, ref, commit_sha, summary, verify, limits, author_uid,
  floor(extract(epoch FROM created_at)*1000)::float8 AS created_ms`;

function toArtifact(row: ArtifactRow): ArtifactContract {
  return {
    id: row.id,
    taskId: row.task_id,
    attemptId: row.attempt_id,
    version: Number(row.version),
    kind: row.kind,
    ref: row.ref,
    ...(row.commit_sha !== null ? { commitSha: row.commit_sha } : {}),
    summary: row.summary,
    verify: row.verify,
    limits: row.limits,
    authorUid: row.author_uid,
    createdAtMs: Number(row.created_ms),
  };
}

function artifactView(
  row: ArtifactRow,
  flags: { current: boolean; approved: boolean; handoff: boolean },
): RoomArtifactView {
  return {
    artifactId: row.id,
    version: Number(row.version),
    kind: row.kind,
    attemptId: row.attempt_id,
    authorUid: row.author_uid,
    createdAtMs: Number(row.created_ms),
    current: flags.current,
    approved: flags.approved,
    verification: "author_attested",
    ...(flags.handoff
      ? {
          handoff: {
            ref: row.ref,
            ...(row.commit_sha !== null ? { commitSha: row.commit_sha } : {}),
            summary: row.summary,
            verify: row.verify,
            limits: row.limits,
          } satisfies ArtifactHandoff,
        }
      : {}),
  };
}

function isCurrentArtifact(
  row: ArtifactRow,
  task: { submitted_artifact_id: string | null },
  maxVersion: number,
): boolean {
  if (task.submitted_artifact_id !== null)
    return row.id === task.submitted_artifact_id;
  return Number(row.version) === maxVersion;
}

type TaskArtifactContext = Pick<
  TaskRow,
  "id" | "submitted_artifact_id" | "approved_artifact_id"
>;

// ---------- Fixed status notice (submit / approve) --------------------------

// Writes one room_event(actor='system', kind='status', source='system') bound
// to the task's topic with the fixed template text and one status outbox row:
// group rooms keep the pending feishu row byte for byte and web-origin rooms
// record web delivery (channel='web', state='delivered', remote_id NULL). The
// text only carries the action and version number; never a link, commit,
// handoff text or member name.
export async function emitStatusNotice(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  topicId: string,
  text: string,
): Promise<number | undefined> {
  const {
    rows: [allocated],
  } = await tx.query<{ revision: number; seq: number }>(
    `UPDATE room SET revision=revision+1,next_seq=next_seq+1
     WHERE tenant=$1 AND id=$2 AND state<>'ended'
     RETURNING revision,next_seq-1 AS seq`,
    [tenant, roomId],
  );
  if (!allocated) return undefined;
  await tx.query(
    `INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision,source,topic_id)
     VALUES($1,$2,$3,'system','status',$4,$5,'system',$6)`,
    [tenant, roomId, allocated.seq, text, allocated.revision, topicId],
  );
  await tx.query(
    `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid,category,channel,state,remote_id)
     SELECT tenant,id,$3,$4,$5,$6,$7,'status',
       CASE WHEN origin='web' THEN 'web' ELSE 'feishu' END,
       CASE WHEN origin='web' THEN 'delivered' ELSE 'pending' END,
       NULL
     FROM room WHERE tenant=$1 AND id=$2 AND expires>clock_timestamp()`,
    [
      tenant,
      roomId,
      randomUUID(),
      allocated.revision,
      allocated.seq,
      text,
      randomUUID(),
    ],
  );
  return Number(allocated.seq);
}

// ---------- Lazy permission sweep -------------------------------------------

// A pinned dependency whose artifact author is no longer a valid non-observer
// member is blocked (permission_changed) and its in-flight downstream task is
// system-blocked with the same reason. Runs inside the room lock after
// sweepRevoked on web reads and writes; task_offers never calls it.
export async function sweepArtifactPermissions(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<void> {
  const { rows } = await tx.query<{
    task_id: string;
    artifact_id: string;
    author_uid: string;
  }>(
    `SELECT d.task::text AS task_id, d.artifact_id::text AS artifact_id, a.author_uid
     FROM room_task_dependency d
     JOIN room_artifact a ON a.tenant=d.tenant AND a.room=d.room AND a.id=d.artifact_id
     WHERE d.tenant=$1 AND d.room=$2
     ORDER BY d.task, d.depends_on FOR UPDATE OF d`,
    [tenant, roomId],
  );
  if (!rows.length) return;
  const valid = await validTaskMembers(
    tx,
    tenant,
    roomId,
    rows.map((row) => row.author_uid),
  );
  const invalid = rows.filter((row) => !valid.has(row.author_uid));
  if (!invalid.length) return;
  for (const binding of invalid) {
    await tx.query(
      `UPDATE room_task_dependency
       SET state='blocked',reason='permission_changed',updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND task=$3 AND artifact_id=$4
         AND NOT (state='blocked' AND reason='permission_changed')`,
      [tenant, roomId, binding.task_id, binding.artifact_id],
    );
  }
  for (const taskId of [...new Set(invalid.map((row) => row.task_id))]) {
    const {
      rows: [downstream],
    } = await tx.query<TaskRow>(
      `SELECT ${taskColumns} FROM room_task
       WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
      [tenant, roomId, taskId],
    );
    if (!downstream) continue;
    if (["accepted", "running", "submitted"].includes(downstream.state))
      await blockTask(tx, tenant, roomId, downstream, "permission_changed");
  }
}

// ---------- Upstream replacement --------------------------------------------

// Called after an approve that yields a different approved artifact than the
// task's previous approved one (only reachable after revise). Every binding of
// this upstream that still points at another artifact becomes blocked
// (upstream_replaced); in-flight downstream tasks are system-blocked with
// artifact_changed. Terminal downstream tasks keep their historical binding.
export async function blockDependentsOnArtifactChange(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  upstreamTaskId: string,
  newArtifactId: string,
): Promise<void> {
  const { rows } = await tx.query<{ task_id: string }>(
    `UPDATE room_task_dependency d
     SET state='blocked',reason='upstream_replaced',updated_at=clock_timestamp()
     FROM room_task t
     WHERE d.tenant=$1 AND d.room=$2 AND d.depends_on=$3
       AND d.artifact_id <> $4
       AND t.tenant=d.tenant AND t.room=d.room AND t.id=d.task
       AND t.state IN ('accepted','running','submitted','blocked')
     RETURNING d.task::text AS task_id`,
    [tenant, roomId, upstreamTaskId, newArtifactId],
  );
  for (const taskId of [...new Set(rows.map((row) => row.task_id))]) {
    const {
      rows: [downstream],
    } = await tx.query<TaskRow>(
      `SELECT ${taskColumns} FROM room_task
       WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
      [tenant, roomId, taskId],
    );
    if (!downstream) continue;
    if (["accepted", "running", "submitted"].includes(downstream.state)) {
      const reason: RoomTaskBlockedReason = "artifact_changed";
      await blockTask(tx, tenant, roomId, downstream, reason);
    }
  }
}

// ---------- Dependency pinning and reconfirmation ---------------------------

type UpstreamRow = {
  id: string;
  state: string;
  approved_artifact_id: string | null;
  version: number;
};

type ArtifactRefRow = {
  id: string;
  task_id: string;
  version: number;
  author_uid: string;
};

async function loadArtifactRefs(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  ids: string[],
): Promise<Map<string, ArtifactRefRow>> {
  if (!ids.length) return new Map();
  const { rows } = await tx.query<ArtifactRefRow>(
    `SELECT id::text AS id, task::text AS task_id, version, author_uid
     FROM room_artifact WHERE tenant=$1 AND room=$2 AND id = ANY($3::uuid[])`,
    [tenant, roomId, [...new Set(ids)]],
  );
  return new Map(rows.map((row) => [row.id, row]));
}

// start precondition: every dependency is accepted_done with an approved
// artifact; the first start pins the exact approved artifact id/version into
// room_task_dependency. An existing binding is never silently moved to a newer
// upstream artifact: a differing approved artifact is dependency_blocked and a
// binding already blocked needs the explicit resume reconfirmation.
export async function pinDependencies(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  task: TaskRow,
): Promise<RoomTaskCode | undefined> {
  const dependsOn = task.depends_on ?? [];
  if (!dependsOn.length) return undefined;
  const { rows: upstreams } = await tx.query<UpstreamRow>(
    `SELECT id::text AS id, state, approved_artifact_id::text AS approved_artifact_id, version
     FROM room_task WHERE tenant=$1 AND room=$2 AND id = ANY($3::uuid[])
     ORDER BY id FOR UPDATE`,
    [tenant, roomId, dependsOn],
  );
  if (upstreams.length !== dependsOn.length) return "dependency_unmet";
  const upstreamMap = new Map(upstreams.map((row) => [row.id, row]));
  const { rows: existing } = await tx.query<{
    depends_on: string;
    artifact_id: string;
    artifact_version: number;
    state: string;
  }>(
    `SELECT depends_on::text AS depends_on, artifact_id::text AS artifact_id, artifact_version, state
     FROM room_task_dependency WHERE tenant=$1 AND room=$2 AND task=$3`,
    [tenant, roomId, task.id],
  );
  const existingMap = new Map(existing.map((row) => [row.depends_on, row]));
  const needed: string[] = [];
  for (const dep of dependsOn) {
    const upstream = upstreamMap.get(dep)!;
    if (
      upstream.state !== "accepted_done" ||
      upstream.approved_artifact_id === null
    )
      return "dependency_unmet";
    needed.push(upstream.approved_artifact_id);
    const prior = existingMap.get(dep);
    if (prior) {
      if (prior.state === "blocked") return "reconfirm_required";
      if (
        prior.artifact_id !== upstream.approved_artifact_id ||
        Number(prior.artifact_version) < 1
      )
        return "dependency_blocked";
    }
  }
  const artifactMap = await loadArtifactRefs(tx, tenant, roomId, needed);
  const authors = await validTaskMembers(
    tx,
    tenant,
    roomId,
    [...artifactMap.values()].map((row) => row.author_uid),
  );
  for (const dep of dependsOn) {
    const upstream = upstreamMap.get(dep)!;
    const approved = upstream.approved_artifact_id!;
    const artifact = artifactMap.get(approved);
    if (!artifact || artifact.task_id !== dep) return "dependency_blocked";
    if (!authors.has(artifact.author_uid)) return "dependency_blocked";
    if (!existingMap.has(dep)) {
      await tx.query(
        `INSERT INTO room_task_dependency(tenant,room,task,depends_on,artifact_id,artifact_version,state,reason,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,'pinned',NULL,clock_timestamp())
         ON CONFLICT (tenant,room,task,depends_on) DO NOTHING`,
        [tenant, roomId, task.id, dep, artifact.id, artifact.version],
      );
    }
  }
  return undefined;
}

// resume precondition for artifacts: every blocked dependency binding must be
// explicitly reconfirmed with the upstream's current approved artifact version,
// by the downstream proposer (role already checked by the state machine). A
// blocked binding without dependencies, a missing/extra/duplicate item or a
// stale version is rejected without side effects.
export async function confirmResumeDependencies(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  task: TaskRow,
  supplied: { taskId: string; artifactVersion: number }[] | undefined,
): Promise<RoomTaskCode | undefined> {
  const { rows: blocked } = await tx.query<{
    depends_on: string;
    artifact_version: number;
  }>(
    `SELECT depends_on::text AS depends_on, artifact_version
     FROM room_task_dependency
     WHERE tenant=$1 AND room=$2 AND task=$3 AND state='blocked'
     ORDER BY depends_on FOR UPDATE`,
    [tenant, roomId, task.id],
  );
  const items = supplied ?? [];
  if (!blocked.length) {
    return items.length ? "reconfirm_required" : undefined;
  }
  if (!items.length) return "reconfirm_required";
  const blockedDepends = new Set(blocked.map((row) => row.depends_on));
  const seen = new Set<string>();
  for (const item of items) {
    if (!blockedDepends.has(item.taskId) || seen.has(item.taskId))
      return "reconfirm_required";
    seen.add(item.taskId);
  }
  if (seen.size !== blockedDepends.size) return "reconfirm_required";
  const { rows: upstreams } = await tx.query<UpstreamRow>(
    `SELECT id::text AS id, state, approved_artifact_id::text AS approved_artifact_id, version
     FROM room_task WHERE tenant=$1 AND room=$2 AND id = ANY($3::uuid[])
     ORDER BY id FOR UPDATE`,
    [tenant, roomId, [...blockedDepends]],
  );
  const upstreamMap = new Map(upstreams.map((row) => [row.id, row]));
  for (const item of items) {
    const upstream = upstreamMap.get(item.taskId);
    if (
      !upstream ||
      upstream.state !== "accepted_done" ||
      upstream.approved_artifact_id === null
    )
      return "dependency_blocked";
  }
  const artifactMap = await loadArtifactRefs(
    tx,
    tenant,
    roomId,
    items.map((item) => upstreamMap.get(item.taskId)!.approved_artifact_id!),
  );
  const authors = await validTaskMembers(
    tx,
    tenant,
    roomId,
    [...artifactMap.values()].map((row) => row.author_uid),
  );
  for (const item of items) {
    const upstream = upstreamMap.get(item.taskId)!;
    const artifact = artifactMap.get(upstream.approved_artifact_id!);
    if (!artifact || artifact.task_id !== item.taskId)
      return "dependency_blocked";
    if (!authors.has(artifact.author_uid)) return "dependency_blocked";
    if (Number(artifact.version) !== item.artifactVersion)
      return "artifact_version_mismatch";
  }
  for (const item of items) {
    const upstream = upstreamMap.get(item.taskId)!;
    const artifact = artifactMap.get(upstream.approved_artifact_id!)!;
    await tx.query(
      `UPDATE room_task_dependency
       SET state='confirmed',artifact_id=$4,artifact_version=$5,reason=NULL,updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND task=$3 AND depends_on=$6`,
      [tenant, roomId, task.id, artifact.id, artifact.version, item.taskId],
    );
  }
  return undefined;
}

// ---------- submit / approve / return preconditions -------------------------

export type SubmitArtifactResolution =
  | { ok: true; artifactId: string; version: number }
  | { ok: false; code: RoomTaskCode };

export async function resolveSubmitArtifact(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  taskId: string,
  currentAttemptId: string | null,
  artifactId: string,
): Promise<SubmitArtifactResolution> {
  const {
    rows: [artifact],
  } = await tx.query<{
    id: string;
    task_id: string;
    attempt_id: string;
    version: number;
  }>(
    `SELECT id::text AS id, task::text AS task_id, attempt_id::text AS attempt_id, version
     FROM room_artifact WHERE tenant=$1 AND room=$2 AND id=$3`,
    [tenant, roomId, artifactId],
  );
  if (!artifact || artifact.task_id !== taskId)
    return { ok: false, code: "artifact_not_found" };
  if (currentAttemptId === null || artifact.attempt_id !== currentAttemptId)
    return { ok: false, code: "attempt_mismatch" };
  const {
    rows: [{ max }],
  } = await tx.query<{ max: number }>(
    `SELECT coalesce(max(version),0)::int AS max FROM room_artifact
     WHERE tenant=$1 AND room=$2 AND task=$3`,
    [tenant, roomId, taskId],
  );
  if (Number(artifact.version) !== Number(max))
    return { ok: false, code: "artifact_version_mismatch" };
  return {
    ok: true,
    artifactId: artifact.id,
    version: Number(artifact.version),
  };
}

export type SubmittedArtifactCheck =
  | { ok: true; artifactId: string; version: number }
  | { ok: false; code: "artifact_version_mismatch" };

// approve/return precondition: the supplied version must be exactly the version
// of the task's currently submitted artifact.
export async function verifyActionArtifactVersion(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  task: Pick<TaskRow, "id" | "submitted_artifact_id">,
  artifactVersion: number,
): Promise<SubmittedArtifactCheck> {
  if (task.submitted_artifact_id === null)
    return { ok: false, code: "artifact_version_mismatch" };
  const {
    rows: [artifact],
  } = await tx.query<{ version: number; task_id: string }>(
    `SELECT version, task::text AS task_id FROM room_artifact
     WHERE tenant=$1 AND room=$2 AND id=$3`,
    [tenant, roomId, task.submitted_artifact_id],
  );
  if (!artifact || artifact.task_id !== task.id)
    return { ok: false, code: "artifact_version_mismatch" };
  if (Number(artifact.version) !== artifactVersion)
    return { ok: false, code: "artifact_version_mismatch" };
  return {
    ok: true,
    artifactId: task.submitted_artifact_id,
    version: Number(artifact.version),
  };
}

// ---------- Artifact create (POST .../artifacts) ----------------------------

export type InsertArtifactInput = {
  kind: ArtifactKind;
  ref: string;
  commitSha?: string;
  summary: string;
  verify: string;
  limits: string;
};

export type InsertArtifactOutcome =
  | { ok: true; row: ArtifactRow }
  | {
      ok: false;
      code: "artifact_invalid";
      field: "ref" | "commitSha";
      reason: ArtifactRefReason;
    };

// Shared by the T03 web artifact route (createArtifactInTx) and the T04 device
// task_submit path: validates the ref with the same rules and inserts the next
// immutable version (max+1) for the task/attempt. Writes only room_artifact and
// never emits a notice, action or ledger row by itself.
export async function insertArtifactInTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  taskId: string,
  attemptId: string,
  authorUid: string,
  input: InsertArtifactInput,
  nowMs?: number,
): Promise<InsertArtifactOutcome> {
  const checked = validateArtifactRef({
    kind: input.kind,
    ref: input.ref,
    ...(input.commitSha !== undefined ? { commitSha: input.commitSha } : {}),
    allowedDomains: artifactDomains(process.env.WB_ROOM_ARTIFACT_DOMAINS),
  });
  if (!checked.ok)
    return {
      ok: false,
      code: "artifact_invalid",
      field: checked.field,
      reason: checked.reason,
    };
  const {
    rows: [{ next }],
  } = await tx.query<{ next: number }>(
    `SELECT (coalesce(max(version),0)+1)::int AS next FROM room_artifact
     WHERE tenant=$1 AND room=$2 AND task=$3`,
    [tenant, roomId, taskId],
  );
  const {
    rows: [inserted],
  } = await tx.query<ArtifactRow>(
    `INSERT INTO room_artifact(tenant,room,task,attempt_id,version,kind,ref,commit_sha,summary,verify,limits,author_uid,created_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,coalesce(to_timestamp($13::float8/1000.0),clock_timestamp()))
     RETURNING ${artifactColumns}`,
    [
      tenant,
      roomId,
      taskId,
      attemptId,
      next,
      input.kind,
      checked.ref,
      checked.commitSha ?? null,
      input.summary,
      input.verify,
      input.limits,
      authorUid,
      nowMs ?? null,
    ],
  );
  return { ok: true, row: inserted };
}

function replayArtifact(stored: unknown): RoomArtifactResult {
  return {
    ...(stored as RoomArtifactResult),
    code: "replayed",
    replayed: true,
  };
}

export async function createArtifactInTx(
  tx: PoolClient,
  tenant: string,
  room: TaskRoom,
  me: { role: string },
  actorUid: string,
  taskId: string,
  request: ArtifactCreate,
): Promise<RoomArtifactResult> {
  const digest = hash(
    payloadDigest({
      kind: "artifact:create",
      taskId,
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
  // Idempotency ledger first: same requestId + same payload replays, a
  // different payload conflicts, both zero-side-effect.
  const prior = await readLedger<RoomArtifactResult>(
    tx,
    tenant,
    room.id,
    actorUid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayArtifact(prior.result)
      : { code: "conflict", taskId };

  const gate = roomGate(room);
  if (gate) return { code: gate, taskId };
  await sweepRevoked(tx, tenant, room.id);
  await sweepArtifactPermissions(tx, tenant, room.id);

  const {
    rows: [task],
  } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
    [tenant, room.id, taskId],
  );
  if (!task) return { code: "task_not_found", taskId };
  if (Number(request.expectedVersion) !== Number(task.version))
    return { code: "stale_revision", taskId };
  if (task.state !== "running") return { code: "invalid_transition", taskId };
  if (me.role === "observer" || actorUid !== task.owner_uid)
    return { code: "denied", taskId };
  if (task.attempt_id === null || request.attemptId !== task.attempt_id)
    return { code: "attempt_mismatch", taskId };

  const insertedResult = await insertArtifactInTx(
    tx,
    tenant,
    room.id,
    taskId,
    request.attemptId,
    actorUid,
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
  );
  if (!insertedResult.ok)
    return {
      code: "artifact_invalid",
      taskId,
      field: insertedResult.field,
      reason: insertedResult.reason,
    };
  const inserted = insertedResult.row;
  const next = Number(inserted.version);
  const context: TaskArtifactContext = {
    id: taskId,
    submitted_artifact_id: task.submitted_artifact_id,
    approved_artifact_id: task.approved_artifact_id,
  };
  const view = artifactView(inserted, {
    current: isCurrentArtifact(inserted, context, next),
    approved: context.approved_artifact_id === inserted.id,
    handoff: true,
  });
  const result: RoomArtifactResult = {
    code: "ok",
    taskId,
    artifactId: inserted.id,
    artifact: view,
  };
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

// ---------- Artifact list (GET .../artifacts) -------------------------------

export async function listArtifactsInTx(
  tx: PoolClient,
  tenant: string,
  room: TaskRoom,
  me: { role: string },
  actorUid: string,
  taskId: string,
  query: ArtifactListQuery,
): Promise<RoomArtifactList | undefined> {
  await sweepRevoked(tx, tenant, room.id);
  await sweepArtifactPermissions(tx, tenant, room.id);
  const {
    rows: [task],
  } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3`,
    [tenant, room.id, taskId],
  );
  if (!task) return undefined;
  const version = query.version ?? null;
  const { rows: artifacts } = await tx.query<ArtifactRow>(
    `SELECT ${artifactColumns} FROM room_artifact
     WHERE tenant=$1 AND room=$2 AND task=$3
       AND ($4::int IS NULL OR version=$4::int)
     ORDER BY version`,
    [tenant, room.id, taskId, version],
  );
  const {
    rows: [{ max }],
  } = await tx.query<{ max: number }>(
    `SELECT coalesce(max(version),0)::int AS max FROM room_artifact
     WHERE tenant=$1 AND room=$2 AND task=$3`,
    [tenant, room.id, taskId],
  );

  // Handoff visibility: only a valid non-observer member who is a party of
  // this task (proposer/owner/reviewer) or of a direct downstream task
  // (depends_on contains this task) receives ref/summary/verify/limits. And
  // only while the artifact author is still a valid non-observer member.
  const related = new Set([
    task.proposer_uid,
    task.owner_uid,
    task.reviewer_uid,
  ]);
  const { rows: downstream } = await tx.query<{
    proposer_uid: string;
    owner_uid: string;
    reviewer_uid: string;
  }>(
    `SELECT proposer_uid, owner_uid, reviewer_uid FROM room_task
     WHERE tenant=$1 AND room=$2 AND $3::uuid = ANY(depends_on)`,
    [tenant, room.id, taskId],
  );
  for (const row of downstream) {
    related.add(row.proposer_uid);
    related.add(row.owner_uid);
    related.add(row.reviewer_uid);
  }
  const viewerCandidates = [actorUid];
  const viewerValid =
    me.role !== "observer" &&
    related.has(actorUid) &&
    (await validTaskMembers(tx, tenant, room.id, viewerCandidates)).has(
      actorUid,
    );
  const authorsValid = await validTaskMembers(tx, tenant, room.id, [
    ...new Set(artifacts.map((row) => row.author_uid)),
  ]);
  return {
    taskId,
    artifacts: artifacts.map((row) =>
      artifactView(row, {
        current: isCurrentArtifact(row, task, Number(max)),
        approved: task.approved_artifact_id === row.id,
        handoff: viewerValid && authorsValid.has(row.author_uid),
      }),
    ),
  };
}

// ---------- Explicit share (POST .../artifacts/:artifactId/share) -----------

export async function shareArtifactInTx(
  tx: PoolClient,
  tenant: string,
  room: TaskRoom,
  me: { role: string; slot: string | null },
  actorUid: string,
  taskId: string,
  artifactId: string,
  request: ArtifactShare,
): Promise<RoomArtifactResult> {
  const digest = hash(
    payloadDigest({
      kind: "artifact:share",
      taskId,
      artifactId,
      expectedVersion: request.expectedVersion,
      confirm: true,
    }),
  );
  const prior = await readLedger<RoomArtifactResult>(
    tx,
    tenant,
    room.id,
    actorUid,
    request.requestId,
  );
  if (prior)
    return prior.digest === digest
      ? replayArtifact(prior.result)
      : { code: "conflict", taskId, artifactId };

  const gate = roomGate(room);
  if (gate) return { code: gate, taskId, artifactId };
  await sweepRevoked(tx, tenant, room.id);
  await sweepArtifactPermissions(tx, tenant, room.id);

  const {
    rows: [task],
  } = await tx.query<TaskRow>(
    `SELECT ${taskColumns} FROM room_task
     WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE`,
    [tenant, room.id, taskId],
  );
  if (!task) return { code: "task_not_found", taskId, artifactId };
  if (Number(request.expectedVersion) !== Number(task.version))
    return { code: "stale_revision", taskId, artifactId };
  if (
    me.role === "observer" ||
    (actorUid !== task.owner_uid && actorUid !== task.reviewer_uid)
  )
    return { code: "denied", taskId, artifactId };
  const {
    rows: [artifact],
  } = await tx.query<ArtifactRow>(
    `SELECT ${artifactColumns} FROM room_artifact
     WHERE tenant=$1 AND room=$2 AND id=$3`,
    [tenant, room.id, artifactId],
  );
  if (!artifact || artifact.task_id !== taskId)
    return { code: "artifact_not_found", taskId, artifactId };
  if (
    task.state !== "accepted_done" ||
    task.approved_artifact_id !== artifactId
  )
    return { code: "artifact_version_mismatch", taskId, artifactId };
  if (artifact.kind === "text") return { code: "denied", taskId, artifactId };
  const {
    rows: [already],
  } = await tx.query<{ request_id: string }>(
    `SELECT request_id FROM room_task_request
     WHERE tenant=$1 AND room=$2 AND task=$3
       AND result->>'kind'='artifact:share' AND result->>'artifactId'=$4
     LIMIT 1`,
    [tenant, room.id, taskId, artifactId],
  );
  if (already) return { code: "conflict", taskId, artifactId };

  const {
    rows: [roomInfo],
  } = await tx.query<{
    revision: number;
    sync_policy: string;
    origin: string;
  }>(
    `SELECT revision, sync_policy, origin FROM room WHERE tenant=$1 AND id=$2`,
    [tenant, room.id],
  );
  const policy: SyncPolicy = isSyncPolicy(roomInfo.sync_policy)
    ? roomInfo.sync_policy
    : "notice";
  const toFeishu = roomInfo.origin !== "web" && allows(policy, "human");
  const text = artifactShareText({
    kind: artifact.kind === "repo" ? "repo" : "link",
    ref: artifact.ref,
    ...(artifact.commit_sha !== null ? { commitSha: artifact.commit_sha } : {}),
    version: Number(artifact.version),
  });
  const event = await commitPublicEvent(tx, {
    tenant,
    room: room.id,
    topicId: task.topic_id,
    authorUid: actorUid,
    actor: me.slot ?? "member",
    kind: "material",
    text,
    revision: Number(roomInfo.revision),
    source: "web",
  });
  await tx.query(
    `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid,category,channel,state,remote_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,'human',$8,$9,NULL)`,
    [
      tenant,
      room.id,
      randomUUID(),
      Number(roomInfo.revision),
      event.seq,
      text,
      randomUUID(),
      toFeishu ? "feishu" : "web",
      toFeishu ? "pending" : "delivered",
    ],
  );
  const result: RoomArtifactResult = {
    code: "ok",
    taskId,
    artifactId,
    artifactVersion: Number(artifact.version),
    kind: "artifact:share",
    share: true,
    channel: toFeishu ? "feishu" : "web",
    seq: event.seq,
  };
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

export {
  ARTIFACT_SHARE_PREFIX,
  artifactCodeStatus,
  artifactCreate,
  artifactDomains,
  artifactListQuery,
  artifactShare,
  artifactShareText,
  toArtifact,
};
export type { ArtifactCreate, ArtifactListQuery, ArtifactShare };
export type { OriginRoom };
