import type { PoolClient } from "pg";
import { payloadDigest } from "../contracts/room-collab.ts";
import { agentsEnabled } from "../domain/room-agents.ts";
import { hash } from "../domain/model.ts";
import {
  decideReport,
  effectiveAudienceOf,
  effectiveExpiresAtMs,
  isRejectedOutcome,
  publicationOf,
  reportAct,
  reportCodeStatus,
  reportCreate,
  reportListQuery,
  triggerLegal,
  type ReportAct,
  type ReportAudience,
  type ReportAuthorRow,
  type ReportCreate,
  type ReportDecision,
  type ReportDirective,
  type ReportMode,
  type ReportNormalization,
  type ReportOutcome,
  type ReportPending,
  type ReportPendingKind,
  type ReportPendingCloseState,
  type ReportPublication,
  type ReportSource,
  type ReportStart,
  type ReportState,
  type ReportTrigger,
  type WidenPlan,
} from "../domain/room-report.ts";
import type { Store } from "./store.ts";
import { topicsEnabled } from "./room-topics.ts";

export { reportAct, reportCodeStatus, reportCreate, reportListQuery };

// C01 (#160): report conventions storage and entry layer.
// One transaction chain (chat advisory lock -> room FOR UPDATE -> report FOR
// UPDATE) is shared by the web routes and the two device RPC operations. The
// policy itself is never re-implemented here: every entry builds a ReportStart
// and calls decideReport from packages/domain/room-report.ts.
//
// This module only touches room_report, room_report_author,
// room_report_pending, room_report_change, room_report_request (plus reads of
// room, room_topic, room_member, room_agent, duet_device). It never updates
// room, room_job, room_outbox, room_request, room_control or proposals.

export type ReportUser = { uid: string; epoch: number; sessionHash: string };
export type ReportEntry = "web" | "device" | "control";

export type ReportRoom = {
  id: string;
  chat_id: string;
  owner: string;
  state: string;
  revision: number;
  reopen_required: boolean;
  members_snapshot: string[];
  sync_policy: string;
  expiresAtMs: number;
  live: boolean;
};

type ReportRow = {
  id: string;
  topic_id: string;
  owner_uid: string;
  agent_id: string | null;
  task_id: string | null;
  work_ref: string | null;
  audience: ReportAudience;
  mode: ReportMode;
  trigger: ReportTrigger;
  expires: Date;
  task_deadline: Date | null;
  policy_version: number;
  state: ReportState;
  consent: boolean;
  group_chat_id: string | null;
  members_snapshot: string[] | null;
  created_at: Date;
  updated_at: Date;
  expires_ms: number;
  task_deadline_ms: number | null;
  created_ms: number;
  updated_ms: number;
};

type AuthorRow = {
  uid: string;
  max_audience: ReportAudience;
  state: "active" | "revoked";
  consent: boolean;
};

type PendingRow = {
  id: string;
  kind: ReportPendingKind;
  base_version: number;
  plan: WidenPlan | Record<string, never>;
  original_text: string | null;
  expires_ms: number;
};

type MemberRow = {
  uid: string;
  epoch: number;
  withdrawn: boolean;
  invited: boolean;
  role: string;
  visible_from: number;
};

export type ReportOwnerAuthor = {
  uid: string;
  maxAudience: ReportAudience;
  state: "active" | "revoked";
  consent: boolean;
  self: boolean;
};

export type ReportPendingView = {
  planId: string;
  kind: ReportPendingKind;
  expiresAtMs: number;
  plan?: WidenPlan;
  originalText?: string;
};

export type ReportOwnerView = {
  reportId: string;
  topicId: string;
  agentId?: string;
  taskId?: string;
  workRef?: string;
  audience: ReportAudience;
  mode: ReportMode;
  trigger: ReportTrigger;
  expiresAtMs: number;
  effectiveExpiresAtMs: number;
  policyVersion: number;
  state: ReportState;
  consent: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  publication: ReportPublication;
  authors: ReportOwnerAuthor[];
  pending?: ReportPendingView;
};

export type ReportAuthoredView = {
  reportId: string;
  topicId: string;
  ownerUid: string;
  audience: ReportAudience;
  mode: ReportMode;
  trigger: ReportTrigger;
  state: ReportState;
  policyVersion: number;
  publication: ReportPublication;
  author: {
    maxAudience: ReportAudience;
    state: "active" | "revoked";
    consent: boolean;
  };
};

export type ReportsView = {
  reports: ReportOwnerView[];
  authored: ReportAuthoredView[];
};

export type ReportSnapshotPhase =
  "started" | "progress" | "blocked" | "terminal";
export type ReportSnapshotBasis = "result" | "not_reproduced" | "failed";

// C04 (#162): read-only public snapshot for every room member (including
// observers). Only the last confirmed snapshot row (written on delivery
// confirmation) plus the matching delivered fixed-template text; never
// pending/uncertain/cancelled rows, drafts, uids, devices or summary fields.
export type PublicSnapshotView = {
  reportId: string;
  topicId: string;
  audience: "room" | "group";
  phase: ReportSnapshotPhase;
  terminalBasis?: ReportSnapshotBasis;
  round: number;
  artifactVersion: number;
  policyVersion: number;
  occurredAtMs: number;
  deliveredAtMs?: number;
  text?: string;
};

export type PublicSnapshotsView = { snapshots: PublicSnapshotView[] };

export type ReportDeliveryRowView = {
  audience: "room" | "group";
  kind: "progress" | "terminal";
  phase: ReportSnapshotPhase;
  terminalBasis?: ReportSnapshotBasis;
  state: "pending" | "delivered" | "cancelled" | "uncertain" | "merged";
  attempts: number;
  needsCheck: boolean;
  deliveredAtMs?: number;
  updatedAtMs: number;
};

export type ReportDeliveryView = {
  reportId: string;
  publication: ReportPublication;
  deliveries: ReportDeliveryRowView[];
  snapshot?: {
    audience: "room" | "group";
    phase: ReportSnapshotPhase;
    terminalBasis?: ReportSnapshotBasis;
    round: number;
    occurredAtMs: number;
    artifactVersion: number;
    policyVersion: number;
  };
};

export type ReportActionResult = {
  code: string;
  outcome?: ReportOutcome;
  reportId?: string;
  policyVersion?: number;
  publication?: ReportPublication;
  pending?: ReportPendingView;
  topicId?: string;
  state?: ReportState;
  mode?: ReportMode;
  audience?: ReportAudience;
  trigger?: ReportTrigger;
  expiresAtMs?: number;
  effectiveExpiresAtMs?: number;
};

export function reportsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return topicsEnabled(env);
}

function reportColumnsFor(prefix = ""): string {
  const p = prefix ? prefix + "." : "";
  return `${p}id,${p}topic_id,${p}owner_uid,${p}agent_id,${p}task_id,${p}work_ref,${p}audience,${p}mode,${p}trigger,
  ${p}expires,${p}task_deadline,${p}policy_version,${p}state,${p}consent,${p}group_chat_id,${p}members_snapshot,
  ${p}created_at,${p}updated_at,
  floor(extract(epoch FROM ${p}expires)*1000)::float8 AS expires_ms,
  CASE WHEN ${p}task_deadline IS NULL THEN NULL
    ELSE floor(extract(epoch FROM ${p}task_deadline)*1000)::float8 END AS task_deadline_ms,
  floor(extract(epoch FROM ${p}created_at)*1000)::float8 AS created_ms,
  floor(extract(epoch FROM ${p}updated_at)*1000)::float8 AS updated_ms`;
}

async function dbNow(tx: PoolClient): Promise<number> {
  const {
    rows: [row],
  } = await tx.query<{ now: number }>(
    "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS now",
  );
  return Number(row.now);
}

// pg may hand back jsonb as a JS array or as text depending on the driver
// configuration; both are normalized to a sorted uid list.
function sortedSnapshot(value: unknown): string[] {
  if (Array.isArray(value)) return [...value].map(String).sort();
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.map(String).sort();
    } catch {
      return [];
    }
  }
  return [];
}

function sameGroup(report: ReportRow, room: ReportRoom): boolean {
  if (report.group_chat_id === null) return true;
  if (report.group_chat_id !== room.chat_id) return false;
  const a = sortedSnapshot(report.members_snapshot);
  const b = sortedSnapshot(room.members_snapshot);
  return a.length === b.length && a.every((uid, i) => uid === b[i]);
}

async function loadReport(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  reportId: string,
  lock: boolean,
): Promise<ReportRow | undefined> {
  const {
    rows: [row],
  } = await tx.query<ReportRow>(
    `SELECT ${reportColumnsFor()} FROM room_report WHERE tenant=$1 AND room=$2 AND id=$3${lock ? " FOR UPDATE" : ""}`,
    [tenant, roomId, reportId],
  );
  return row;
}

async function loadAuthors(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  reportId: string,
): Promise<AuthorRow[]> {
  const { rows } = await tx.query<AuthorRow>(
    "SELECT uid,max_audience,state,consent FROM room_report_author WHERE tenant=$1 AND room=$2 AND report=$3 ORDER BY uid",
    [tenant, roomId, reportId],
  );
  return rows;
}

async function loadPending(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  reportId: string,
): Promise<PendingRow | undefined> {
  const {
    rows: [row],
  } = await tx.query<PendingRow>(
    `SELECT id,kind,base_version,plan,original_text,
       floor(extract(epoch FROM expires)*1000)::float8 AS expires_ms
     FROM room_report_pending
     WHERE tenant=$1 AND room=$2 AND report=$3 AND state='pending'`,
    [tenant, roomId, reportId],
  );
  return row;
}

function toAuthor(row: AuthorRow): ReportAuthorRow {
  return {
    uid: row.uid,
    maxAudience: row.max_audience,
    state: row.state,
    consent: row.consent,
  };
}

function toPending(row: PendingRow): ReportPending {
  return {
    planId: row.id,
    kind: row.kind,
    baseVersion: row.base_version,
    expiresAtMs: Number(row.expires_ms),
    plan: row.kind === "widen_auto" ? (row.plan as WidenPlan) : null,
    originalText: row.original_text,
  };
}

async function agentFacts(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  ownerUid: string,
  agentId: string,
): Promise<ReportStart["agents"]> {
  const {
    rows: [row],
  } = await tx.query<{
    uid: string;
    state: string;
    consent: boolean;
    device: string | null;
    legacy: boolean;
    device_expires_ms: number | null;
    device_live: boolean | null;
  }>(
    `SELECT a.uid,a.state,a.consent,a.device,a.legacy,
       floor(extract(epoch FROM d.expires)*1000)::float8 AS device_expires_ms,
       (d.id IS NOT NULL AND NOT d.revoked AND d.expires>clock_timestamp() AND d.uid=a.uid) AS device_live
     FROM room_agent a
     LEFT JOIN duet_device d ON d.tenant=a.tenant AND d.id=a.device AND d.uid=a.uid
     WHERE a.tenant=$1 AND a.room=$2 AND a.agent_id=$3`,
    [tenant, roomId, agentId],
  );
  if (!row) return [{ agentId, authorized: false, deviceExpiresAtMs: 0 }];
  const authorized =
    row.uid === ownerUid &&
    row.state === "active" &&
    row.consent === true &&
    !row.legacy &&
    row.device !== null &&
    row.device_live === true;
  return [
    {
      agentId,
      authorized,
      deviceExpiresAtMs:
        row.device_live === true && row.device_expires_ms !== null
          ? Number(row.device_expires_ms)
          : 0,
    },
  ];
}

async function buildStart(
  tx: PoolClient,
  tenant: string,
  room: ReportRoom,
  report: ReportRow,
  authors: AuthorRow[],
  pending: PendingRow | undefined,
  nowMs: number,
): Promise<ReportStart> {
  const agents = report.agent_id
    ? await agentFacts(tx, tenant, room.id, report.owner_uid, report.agent_id)
    : [];
  return {
    reportId: report.id,
    ownerUid: report.owner_uid,
    agentId: report.agent_id,
    taskId: report.task_id,
    state: report.state,
    mode: report.mode,
    audience: report.audience,
    trigger: report.trigger,
    expiresAtMs: Number(report.expires_ms),
    taskDeadlineAtMs:
      report.task_deadline_ms === null ? null : Number(report.task_deadline_ms),
    policyVersion: report.policy_version,
    consent: report.consent,
    authors: authors.map(toAuthor),
    agents,
    // Task ids are opaque before T01: no task model exists yet, so the
    // association cannot be falsified and stays authorised.
    taskAuthorized: true,
    roomPolicy: room.sync_policy,
    groupUnchanged: sameGroup(report, room),
    roomState: room.state,
    roomLive: room.live,
    roomExpiresAtMs: Number(room.expiresAtMs),
    reopenRequired: room.reopen_required,
    ownerAuthorized: true,
    pending: pending ? toPending(pending) : null,
    nowMs,
  };
}

function directiveOf(
  request: ReportAct,
  source: ReportSource,
  actorUid: string,
): ReportDirective {
  switch (request.action) {
    case "stop":
      return { action: "stop", source, actorUid };
    case "update":
      return {
        action: "update",
        source,
        actorUid,
        observedVersion: request.expectedVersion,
        patch: {
          ...(request.mode !== undefined ? { mode: request.mode } : {}),
          ...(request.audience !== undefined
            ? { audience: request.audience }
            : {}),
          ...(request.trigger !== undefined
            ? { trigger: request.trigger }
            : {}),
          ...(request.expiresAtMs !== undefined
            ? { expiresAtMs: request.expiresAtMs }
            : {}),
          ...(request.taskExpiresAtMs !== undefined
            ? { taskDeadlineAtMs: request.taskExpiresAtMs }
            : {}),
          ...(request.consent !== undefined
            ? { consent: request.consent }
            : {}),
        },
      };
    case "instruction":
      return {
        action: "instruction",
        source,
        actorUid,
        observedVersion: request.expectedVersion,
        text: request.text,
      };
    case "confirm":
      return {
        action: "confirm",
        source,
        actorUid,
        observedVersion: request.expectedVersion,
        planId: request.planId,
        consent: true,
      };
    case "withdraw":
      return {
        action: "withdraw",
        source,
        actorUid,
        ...(request.planId !== undefined ? { planId: request.planId } : {}),
      };
    case "author_consent":
      return {
        action: "author_consent",
        source,
        actorUid,
        observedVersion: request.expectedVersion,
        maxAudience: request.maxAudience,
      };
    case "author_revoke":
      return { action: "author_revoke", source, actorUid };
  }
}

type ChangeSource =
  "web" | "device" | "instruction" | "author" | "policy" | "expiry" | "system";

function directiveChangeSource(
  action: string,
  entry: ReportEntry,
): ChangeSource {
  if (action === "instruction") return "instruction";
  if (action === "author_consent" || action === "author_revoke")
    return "author";
  // C04 (#162): the natural-language entry has no column of its own; its
  // changes are recorded under the existing 'instruction' source so the
  // room_report_change CHECK constraint stays untouched.
  return entry === "control" ? "instruction" : entry;
}

function normalizationChangeSource(kind: ReportNormalization): ChangeSource {
  return kind === "expiry"
    ? "expiry"
    : kind === "group_drift"
      ? "policy"
      : "system";
}

type PersistContext = {
  tenant: string;
  room: ReportRoom;
  report: ReportRow;
  entry: ReportEntry;
  actorUid: string;
  action: string;
  sourceOverride?: ChangeSource;
};

async function persistDecision(
  tx: PoolClient,
  ctx: PersistContext,
  decision: ReportDecision,
): Promise<{ planId: string; expiresAtMs: number } | undefined> {
  const { tenant, room, report, actorUid } = ctx;
  if (decision.pendingClose) {
    await tx.query(
      "UPDATE room_report_pending SET state=$4,decided_at=clock_timestamp() WHERE tenant=$1 AND room=$2 AND id=$3 AND state='pending'",
      [
        tenant,
        room.id,
        decision.pendingClose.planId,
        decision.pendingClose.state,
      ],
    );
  }
  let opened: { planId: string; expiresAtMs: number } | undefined;
  if (decision.pendingOpen) {
    const draft = decision.pendingOpen;
    const {
      rows: [row],
    } = await tx.query<{ id: string; expires_ms: number }>(
      `INSERT INTO room_report_pending(tenant,room,id,report,kind,base_version,plan,original_text,created_by,expires)
       VALUES($1,$2,gen_random_uuid(),$3,$4,$5,$6::jsonb,$7,$8,to_timestamp($9::float8/1000))
       RETURNING id,floor(extract(epoch FROM expires)*1000)::float8 AS expires_ms`,
      [
        tenant,
        room.id,
        report.id,
        draft.kind,
        draft.baseVersion,
        JSON.stringify(draft.plan ?? {}),
        draft.originalText,
        actorUid,
        draft.expiresAtMs,
      ],
    );
    opened = { planId: row.id, expiresAtMs: Number(row.expires_ms) };
  }
  if (decision.nextAuthors) {
    for (const author of decision.nextAuthors) {
      await tx.query(
        "UPDATE room_report_author SET max_audience=$5,state=$6,consent=$7,updated_at=clock_timestamp() WHERE tenant=$1 AND room=$2 AND report=$3 AND uid=$4",
        [
          tenant,
          room.id,
          report.id,
          author.uid,
          author.maxAudience,
          author.state,
          author.consent,
        ],
      );
    }
  }
  const next = decision.next;
  const delta = next.policyVersion - report.policy_version;
  if (delta > 0) {
    const authors: ReportAuthorRow[] = decision.nextAuthors
      ? decision.nextAuthors.map((author) => ({ ...author }))
      : (await loadAuthors(tx, tenant, room.id, report.id)).map(toAuthor);
    const effectiveAudience = effectiveAudienceOf({
      audience: next.audience,
      authors,
      roomPolicy: room.sync_policy,
    });
    const snapshot = JSON.stringify(sortedSnapshot(room.members_snapshot));
    const updated = await tx.query(
      `UPDATE room_report SET mode=$4,audience=$5,trigger=$6,
         expires=to_timestamp($7::float8/1000),
         task_deadline=CASE WHEN $8::float8 IS NULL THEN NULL ELSE to_timestamp($8::float8/1000) END,
         state=$9,policy_version=$10,consent=$11,updated_at=clock_timestamp(),
         group_chat_id=CASE WHEN $12::boolean THEN $13 ELSE group_chat_id END,
         members_snapshot=CASE WHEN $12::boolean THEN $14::jsonb ELSE members_snapshot END
       WHERE tenant=$1 AND room=$2 AND id=$3 AND policy_version=$15`,
      [
        tenant,
        room.id,
        report.id,
        next.mode,
        next.audience,
        next.trigger,
        next.expiresAtMs,
        next.taskDeadlineAtMs,
        next.state,
        next.policyVersion,
        next.consent,
        decision.regroup === true,
        room.chat_id,
        snapshot,
        report.policy_version,
      ],
    );
    if (updated.rowCount !== 1) throw new Error("report version conflict");
    const normalization = decision.normalization ?? [];
    const normBump = normalization.length > 0 ? 1 : 0;
    const directiveBump = delta - normBump;
    let version = report.policy_version;
    const insertChange = async (
      changeSource: ChangeSource,
      decisionText: string,
      detail: unknown,
    ) => {
      version += 1;
      await tx.query(
        `INSERT INTO room_report_change(tenant,room,report,version,actor_uid,source,decision,mode,audience,trigger,effective_audience,state,detail)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
        [
          tenant,
          room.id,
          report.id,
          version,
          actorUid,
          changeSource,
          decisionText,
          next.mode,
          next.audience,
          next.trigger,
          effectiveAudience,
          next.state,
          detail === undefined ? null : JSON.stringify(detail),
        ],
      );
    };
    if (normBump) {
      await insertChange(
        normalizationChangeSource(normalization[0]),
        normalization[0] === "expiry" ? "expired" : "frozen",
        {
          normalization,
          action: ctx.action,
          outcome: decision.outcome,
          code: decision.code,
        },
      );
    }
    if (directiveBump) {
      await insertChange(
        ctx.sourceOverride ?? directiveChangeSource(ctx.action, ctx.entry),
        decision.code,
        decision.detail ?? null,
      );
    }
    if (version !== next.policyVersion)
      throw new Error("report change version mismatch");
  }
  return opened;
}

// Authors who left the room (withdrawn) or vanished from the member table are
// revoked in the same lock, system source. Only their own row changes; the
// report freezes and narrows through decideReport.
async function syncLeftAuthors(
  tx: PoolClient,
  tenant: string,
  room: ReportRoom,
  entry: ReportEntry,
  reportId: string,
): Promise<void> {
  for (let round = 0; round < 19; round++) {
    const report = await loadReport(tx, tenant, room.id, reportId, true);
    if (!report) return;
    const authors = await loadAuthors(tx, tenant, room.id, reportId);
    const candidates = authors
      .filter((a) => a.state === "active" && a.uid !== report.owner_uid)
      .map((a) => a.uid);
    if (!candidates.length) return;
    const { rows } = await tx.query<{ uid: string; withdrawn: boolean }>(
      "SELECT uid,withdrawn FROM room_member WHERE tenant=$1 AND room=$2 AND uid = ANY($3::text[])",
      [tenant, room.id, candidates],
    );
    const present = new Set(rows.filter((r) => !r.withdrawn).map((r) => r.uid));
    const goneUid = candidates.find((uid) => !present.has(uid));
    if (goneUid === undefined) return;
    const pending = await loadPending(tx, tenant, room.id, reportId);
    const nowMs = await dbNow(tx);
    const start = await buildStart(
      tx,
      tenant,
      room,
      report,
      authors,
      pending,
      nowMs,
    );
    const decision = decideReport(start, {
      action: "author_revoke",
      source: "control",
      actorUid: goneUid,
    });
    await persistDecision(
      tx,
      {
        tenant,
        room,
        report,
        entry,
        actorUid: goneUid,
        action: "author_revoke",
        sourceOverride: "system",
      },
      decision,
    );
  }
  throw new Error("report author revoke did not converge");
}

function pendingResult(
  opened: { planId: string; expiresAtMs: number },
  draft: {
    kind: ReportPendingKind;
    plan: WidenPlan | null;
    originalText: string | null;
  },
  ownerVisible: boolean,
): ReportPendingView {
  return {
    planId: opened.planId,
    kind: draft.kind,
    expiresAtMs: opened.expiresAtMs,
    ...(ownerVisible && draft.plan ? { plan: draft.plan } : {}),
    ...(ownerVisible && draft.originalText !== null
      ? { originalText: draft.originalText }
      : {}),
  };
}

type ActContext = {
  tenant: string;
  room: ReportRoom;
  entry: ReportEntry;
  actorUid: string;
  reportId: string;
  request: ReportAct;
};

async function actInTx(
  tx: PoolClient,
  ctx: ActContext,
): Promise<ReportActionResult | undefined> {
  const { tenant, room, entry, actorUid, reportId, request } = ctx;
  const initial = await loadReport(tx, tenant, room.id, reportId, true);
  if (!initial) return undefined;
  const initialAuthors = await loadAuthors(tx, tenant, room.id, reportId);
  const isOwner = initial.owner_uid === actorUid;
  const isAuthor = initialAuthors.some((author) => author.uid === actorUid);
  if (!isOwner && !isAuthor) return undefined;
  const { requestId: _requestId, ...payload } = request;
  const command =
    "report:" + hash(payloadDigest({ entry, reportId, request: payload }));
  const {
    rows: [prior],
  } = await tx.query<{ command: string; result: ReportActionResult }>(
    "SELECT command,result FROM room_report_request WHERE tenant=$1 AND room=$2 AND uid=$3 AND client_id=$4",
    [tenant, room.id, actorUid, request.requestId],
  );
  if (prior)
    return prior.command === command ? prior.result : { code: "conflict" };

  const ownerAction =
    request.action === "stop" ||
    request.action === "update" ||
    request.action === "instruction" ||
    request.action === "confirm" ||
    request.action === "withdraw";
  if (ownerAction && !isOwner) return { code: "denied", reportId };
  if (!ownerAction && (isOwner || !isAuthor))
    return { code: "denied", reportId };

  // A paused room only allows stop, author_revoke and reads; an expired,
  // ended or reopen-required room only allows stop and reads.
  if (room.state === "paused") {
    if (request.action !== "stop" && request.action !== "author_revoke")
      return { code: "denied", reportId };
  } else if (!room.live || room.state === "ended" || room.reopen_required) {
    if (request.action !== "stop") return { code: "denied", reportId };
  }

  await syncLeftAuthors(tx, tenant, room, entry, reportId);
  const report = await loadReport(tx, tenant, room.id, reportId, true);
  if (!report) return undefined;
  const authors = await loadAuthors(tx, tenant, room.id, reportId);
  const pending = await loadPending(tx, tenant, room.id, reportId);
  const nowMs = await dbNow(tx);
  const start = await buildStart(
    tx,
    tenant,
    room,
    report,
    authors,
    pending,
    nowMs,
  );
  const decision = decideReport(start, directiveOf(request, entry, actorUid));
  const opened = await persistDecision(
    tx,
    { tenant, room, report, entry, actorUid, action: request.action },
    decision,
  );
  const result: ReportActionResult = {
    code: decision.code,
    outcome: decision.outcome,
    reportId,
    policyVersion: decision.next.policyVersion,
    publication: decision.publication,
  };
  if (opened && decision.pendingOpen) {
    result.pending = pendingResult(opened, decision.pendingOpen, isOwner);
  }
  const sideEffects =
    decision.next.policyVersion !== report.policy_version ||
    decision.pendingClose !== undefined ||
    decision.pendingOpen !== undefined ||
    decision.nextAuthors !== undefined;
  if (sideEffects && !isRejectedOutcome(decision.outcome)) {
    await tx.query(
      "INSERT INTO room_report_request(tenant,room,uid,client_id,command,result) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
      [tenant, room.id, actorUid, request.requestId, command, result],
    );
  }
  return result;
}

async function createInTx(
  tx: PoolClient,
  tenant: string,
  room: ReportRoom,
  me: MemberRow,
  user: ReportUser,
  request: ReportCreate,
): Promise<ReportActionResult> {
  const nowMs = await dbNow(tx);
  const { requestId: _requestId, ...payload } = request;
  const command = "report:create:" + hash(payloadDigest(payload));
  const {
    rows: [prior],
  } = await tx.query<{ command: string; result: ReportActionResult }>(
    "SELECT command,result FROM room_report_request WHERE tenant=$1 AND room=$2 AND uid=$3 AND client_id=$4",
    [tenant, room.id, user.uid, request.requestId],
  );
  if (prior)
    return prior.command === command ? prior.result : { code: "conflict" };
  if (me.role !== "host" && me.role !== "member") return { code: "denied" };
  if (!room.live) return { code: "expired" };
  if (room.state === "ended" || room.reopen_required) return { code: "closed" };
  if (room.state === "paused") return { code: "denied" };
  if (request.expectedVersion !== room.revision)
    return { code: "stale_revision" };
  if (request.expiresAtMs <= nowMs) return { code: "invalid" };
  if (request.taskExpiresAtMs !== undefined && request.taskExpiresAtMs <= nowMs)
    return { code: "invalid" };
  if (!triggerLegal(request.mode, request.trigger)) return { code: "invalid" };
  await tx.query(
    `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
     SELECT r.tenant,r.id,room_default_topic_id(r.tenant,r.id),'默认话题',r.owner,1,'active',NULL,r.expires
     FROM room r WHERE r.tenant=$1 AND r.id=$2
     ON CONFLICT (tenant,room,id) DO NOTHING`,
    [tenant, room.id],
  );
  const topicId = request.topicId.toLowerCase();
  const topic = await tx.query(
    "SELECT 1 FROM room_topic WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, room.id, topicId],
  );
  if (!topic.rowCount) return { code: "invalid" };
  if (request.agentId !== undefined) {
    const agent = await tx.query(
      "SELECT 1 FROM room_agent WHERE tenant=$1 AND room=$2 AND agent_id=$3 AND uid=$4 AND NOT legacy AND state='active'",
      [tenant, room.id, request.agentId, user.uid],
    );
    if (!agent.rowCount) return { code: "invalid" };
  }
  const requestedAuthors = request.authors ?? [];
  if (requestedAuthors.includes(user.uid)) return { code: "invalid" };
  const authorUids = [...new Set(requestedAuthors)];
  if (authorUids.length) {
    const members = await tx.query<{ uid: string }>(
      "SELECT uid FROM room_member WHERE tenant=$1 AND room=$2 AND uid = ANY($3::text[]) AND NOT withdrawn AND NOT invited AND role IN ('host','member')",
      [tenant, room.id, authorUids],
    );
    if (members.rowCount !== authorUids.length) return { code: "invalid" };
  }
  const {
    rows: [inserted],
  } = await tx.query<{ id: string }>(
    `INSERT INTO room_report(tenant,room,id,topic_id,owner_uid,agent_id,task_id,work_ref,audience,mode,trigger,expires,task_deadline,policy_version,state,consent,group_chat_id,members_snapshot)
     VALUES($1,$2,gen_random_uuid(),$3,$4,$5,$6,$7,$8,$9,$10,to_timestamp($11::float8/1000),
       CASE WHEN $12::float8 IS NULL THEN NULL ELSE to_timestamp($12::float8/1000) END,
       1,'active',true,$13,$14::jsonb)
     RETURNING id`,
    [
      tenant,
      room.id,
      topicId,
      user.uid,
      request.agentId ?? null,
      request.taskId ?? null,
      request.workRef ?? null,
      request.audience,
      request.mode,
      request.trigger,
      request.expiresAtMs,
      request.taskExpiresAtMs === undefined ? null : request.taskExpiresAtMs,
      room.chat_id,
      JSON.stringify(sortedSnapshot(room.members_snapshot)),
    ],
  );
  await tx.query(
    "INSERT INTO room_report_author(tenant,room,report,uid,max_audience,state,consent) VALUES($1,$2,$3,$4,$5,'active',true)",
    [tenant, room.id, inserted.id, user.uid, request.audience],
  );
  for (const uid of authorUids)
    await tx.query(
      "INSERT INTO room_report_author(tenant,room,report,uid,max_audience,state,consent) VALUES($1,$2,$3,$4,'self','active',false)",
      [tenant, room.id, inserted.id, uid],
    );
  const report = await loadReport(tx, tenant, room.id, inserted.id, true);
  if (!report) throw new Error("report insert vanished");
  const authors = await loadAuthors(tx, tenant, room.id, inserted.id);
  const start = await buildStart(
    tx,
    tenant,
    room,
    report,
    authors,
    undefined,
    nowMs,
  );
  const publication = publicationOf(start);
  const effective = effectiveExpiresAtMs(start);
  const effectiveAudience = effectiveAudienceOf(start);
  await tx.query(
    `INSERT INTO room_report_change(tenant,room,report,version,actor_uid,source,decision,mode,audience,trigger,effective_audience,state,detail)
     VALUES($1,$2,$3,1,$4,'web','created',$5,$6,$7,$8,'active',$9::jsonb)`,
    [
      tenant,
      room.id,
      report.id,
      user.uid,
      report.mode,
      report.audience,
      report.trigger,
      effectiveAudience,
      JSON.stringify({
        action: "create",
        agentId: request.agentId ?? null,
        taskId: request.taskId ?? null,
        authors: authorUids,
      }),
    ],
  );
  const result: ReportActionResult = {
    code: "ok",
    reportId: report.id,
    topicId: report.topic_id,
    policyVersion: 1,
    publication,
    state: report.state,
    mode: report.mode,
    audience: report.audience,
    trigger: report.trigger,
    expiresAtMs: Number(report.expires_ms),
    effectiveExpiresAtMs: effective,
  };
  await tx.query(
    "INSERT INTO room_report_request(tenant,room,uid,client_id,command,result) VALUES($1,$2,$3,$4,$5,$6)",
    [tenant, room.id, user.uid, request.requestId, command, result],
  );
  return result;
}

// C04 (#162): natural-language switch entry. Runs inside the caller's locked
// transaction (the chat advisory lock and room row are already held) and
// applies the owner's own single valid convention through the existing
// actInTx(entry:"control") -> decideReport path. Never accepts confirm: a
// group text can only tighten or open a pending widening plan.
export type ReportControlCommand =
  | { action: "stop" }
  | { action: "update"; mode: ReportMode; trigger?: ReportTrigger }
  | { action: "instruction"; text: string };

export async function controlReportActTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  actorUid: string,
  requestId: string,
  command: ReportControlCommand,
): Promise<ReportActionResult> {
  const room = await loadReportRoom(tx, tenant, roomId);
  if (!room) return { code: "denied" };
  const { rows } = await tx.query<{ id: string; policy_version: number }>(
    `SELECT id,policy_version FROM room_report
     WHERE tenant=$1 AND room=$2 AND owner_uid=$3
       AND state IN ('active','frozen') AND expires>clock_timestamp()
     ORDER BY created_at,id FOR UPDATE`,
    [tenant, roomId, actorUid],
  );
  if (rows.length === 0) return { code: "no_report" };
  if (rows.length > 1) return { code: "ambiguous_report" };
  const current = rows[0];
  // Replaying the same inbound message (same requestId) answers the stored
  // C01 result from the shared idempotency table instead of re-deriving
  // expectedVersion from the now-newer row (which would look like a
  // conflicting payload under the same id). Zero side effects either way.
  const {
    rows: [prior],
  } = await tx.query<{ result: ReportActionResult }>(
    "SELECT result FROM room_report_request WHERE tenant=$1 AND room=$2 AND uid=$3 AND client_id=$4",
    [tenant, roomId, actorUid, requestId],
  );
  if (prior && prior.result?.reportId === current.id) return prior.result;
  const expectedVersion = current.policy_version;
  const raw =
    command.action === "stop"
      ? { action: "stop", requestId, expectedVersion }
      : command.action === "update"
        ? {
            action: "update",
            requestId,
            expectedVersion,
            mode: command.mode,
            ...(command.trigger !== undefined
              ? { trigger: command.trigger }
              : {}),
          }
        : {
            action: "instruction",
            requestId,
            expectedVersion,
            text: command.text,
          };
  const parsed = reportAct.safeParse(raw);
  if (!parsed.success) return { code: "invalid" };
  const result = await actInTx(tx, {
    tenant,
    room,
    entry: "control",
    actorUid,
    reportId: current.id,
    request: parsed.data,
  });
  return result ?? { code: "denied" };
}

function pendingView(
  pending: PendingRow,
  ownerVisible: boolean,
): ReportPendingView {
  return {
    planId: pending.id,
    kind: pending.kind,
    expiresAtMs: Number(pending.expires_ms),
    ...(ownerVisible && pending.kind === "widen_auto"
      ? { plan: pending.plan as WidenPlan }
      : {}),
    ...(ownerVisible &&
    pending.kind === "ambiguous_text" &&
    pending.original_text !== null
      ? { originalText: pending.original_text }
      : {}),
  };
}

function ownerView(
  room: ReportRoom,
  report: ReportRow,
  authors: AuthorRow[],
  pending: PendingRow | undefined,
  start: ReportStart,
): ReportOwnerView {
  const view: ReportOwnerView = {
    reportId: report.id,
    topicId: report.topic_id,
    ...(report.agent_id ? { agentId: report.agent_id } : {}),
    ...(report.task_id !== null ? { taskId: report.task_id } : {}),
    ...(report.work_ref !== null ? { workRef: report.work_ref } : {}),
    audience: report.audience,
    mode: report.mode,
    trigger: report.trigger,
    expiresAtMs: Number(report.expires_ms),
    effectiveExpiresAtMs: effectiveExpiresAtMs(start),
    policyVersion: report.policy_version,
    state: report.state,
    consent: report.consent,
    createdAtMs: Number(report.created_ms),
    updatedAtMs: Number(report.updated_ms),
    publication: publicationOf(start),
    authors: authors.map((author) => ({
      uid: author.uid,
      maxAudience: author.max_audience,
      state: author.state,
      consent: author.consent,
      self: author.uid === report.owner_uid,
    })),
    ...(pending ? { pending: pendingView(pending, true) } : {}),
  };
  return view;
}

function authoredView(
  report: ReportRow,
  authors: AuthorRow[],
  readerUid: string,
  start: ReportStart,
): ReportAuthoredView {
  const author = authors.find((item) => item.uid === readerUid);
  return {
    reportId: report.id,
    topicId: report.topic_id,
    ownerUid: report.owner_uid,
    audience: report.audience,
    mode: report.mode,
    trigger: report.trigger,
    state: report.state,
    policyVersion: report.policy_version,
    publication: publicationOf(start),
    author: {
      maxAudience: author?.max_audience ?? "self",
      state: author?.state ?? "revoked",
      consent: author?.consent ?? false,
    },
  };
}

// Re-derive the deterministic state inside the lock and persist normalization
// (expiry / group drift / revoked author) exactly once.
async function evaluateInTx(
  tx: PoolClient,
  tenant: string,
  room: ReportRoom,
  report: ReportRow,
  readerUid: string,
  entry: ReportEntry,
  nowMs: number,
): Promise<{ report: ReportRow; authors: AuthorRow[]; pending?: PendingRow }> {
  await syncLeftAuthors(tx, tenant, room, entry, report.id);
  let current = await loadReport(tx, tenant, room.id, report.id, true);
  if (!current) throw new Error("report vanished");
  const authors = await loadAuthors(tx, tenant, room.id, report.id);
  const pending = await loadPending(tx, tenant, room.id, report.id);
  const start = await buildStart(
    tx,
    tenant,
    room,
    current,
    authors,
    pending,
    nowMs,
  );
  const decision = decideReport(start, {
    action: "evaluate",
    source: entry,
    actorUid: readerUid,
  });
  const changed =
    decision.next.policyVersion !== current.policy_version ||
    decision.pendingClose !== undefined ||
    decision.pendingOpen !== undefined;
  if (changed) {
    await persistDecision(
      tx,
      {
        tenant,
        room,
        report: current,
        entry,
        actorUid: readerUid,
        action: "evaluate",
      },
      decision,
    );
    current = await loadReport(tx, tenant, room.id, report.id, true);
    if (!current) throw new Error("report vanished");
  }
  return {
    report: current,
    authors: await loadAuthors(tx, tenant, room.id, report.id),
    pending: changed
      ? await loadPending(tx, tenant, room.id, report.id)
      : pending,
  };
}

async function listInTx(
  tx: PoolClient,
  tenant: string,
  room: ReportRoom,
  readerUid: string,
  entry: ReportEntry,
  options: { topicId?: string; onlyReportId?: string },
): Promise<ReportsView> {
  const nowMs = await dbNow(tx);
  const topicId = options.topicId?.toLowerCase();
  const owned = await tx.query<ReportRow>(
    `SELECT ${reportColumnsFor()} FROM room_report
     WHERE tenant=$1 AND room=$2 AND owner_uid=$3
       AND ($4::uuid IS NULL OR topic_id=$4::uuid)
       AND ($5::uuid IS NULL OR id=$5::uuid)
     ORDER BY created_at,id FOR UPDATE`,
    [tenant, room.id, readerUid, topicId ?? null, options.onlyReportId ?? null],
  );
  const reports: ReportOwnerView[] = [];
  for (const row of owned.rows) {
    const final = await evaluateInTx(
      tx,
      tenant,
      room,
      row,
      readerUid,
      entry,
      nowMs,
    );
    const start = await buildStart(
      tx,
      tenant,
      room,
      final.report,
      final.authors,
      final.pending,
      nowMs,
    );
    reports.push(
      ownerView(room, final.report, final.authors, final.pending, start),
    );
  }
  const authoredRows = await tx.query<ReportRow>(
    `SELECT ${reportColumnsFor("r")}
     FROM room_report r
     JOIN room_report_author a ON a.tenant=r.tenant AND a.room=r.room AND a.report=r.id
     WHERE r.tenant=$1 AND r.room=$2 AND a.uid=$3 AND r.owner_uid<>$3
       AND ($4::uuid IS NULL OR r.topic_id=$4::uuid)
       AND ($5::uuid IS NULL OR r.id=$5::uuid)
     ORDER BY r.created_at,r.id FOR UPDATE OF r`,
    [tenant, room.id, readerUid, topicId ?? null, options.onlyReportId ?? null],
  );
  const authored: ReportAuthoredView[] = [];
  for (const row of authoredRows.rows) {
    const final = await evaluateInTx(
      tx,
      tenant,
      room,
      row,
      readerUid,
      entry,
      nowMs,
    );
    const start = await buildStart(
      tx,
      tenant,
      room,
      final.report,
      final.authors,
      final.pending,
      nowMs,
    );
    authored.push(authoredView(final.report, final.authors, readerUid, start));
  }
  return { reports, authored };
}

// Shared with the device RPC entry: load the locked room facts with the shape
// the report service needs.
export async function loadReportRoom(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<ReportRoom | undefined> {
  const {
    rows: [row],
  } = await tx.query<ReportRoom>(
    `SELECT id,chat_id,owner,state,revision,reopen_required,members_snapshot,sync_policy,
       floor(extract(epoch FROM expires)*1000)::float8 AS "expiresAtMs",
       expires>clock_timestamp() AS live
     FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
    [tenant, roomId],
  );
  if (!row) return undefined;
  return {
    ...row,
    expiresAtMs: Number(row.expiresAtMs),
    members_snapshot: sortedSnapshot(row.members_snapshot),
  };
}

// Device RPC read path. Only reports where the device uid is owner or author
// are returned; an unrelated or missing reportId answers undefined (404).
export async function deviceReportGet(
  tx: PoolClient,
  tenant: string,
  deviceUid: string,
  room: ReportRoom,
  reportId?: string,
): Promise<ReportsView | undefined> {
  if (reportId !== undefined) {
    const report = await loadReport(tx, tenant, room.id, reportId, true);
    if (!report) return undefined;
    const authors = await loadAuthors(tx, tenant, room.id, reportId);
    const related =
      report.owner_uid === deviceUid ||
      authors.some((author) => author.uid === deviceUid);
    if (!related) return undefined;
    return listInTx(tx, tenant, room, deviceUid, "device", {
      onlyReportId: reportId,
    });
  }
  return listInTx(tx, tenant, room, deviceUid, "device", {});
}

export async function deviceReportDecide(
  tx: PoolClient,
  tenant: string,
  deviceUid: string,
  room: ReportRoom,
  reportId: string,
  request: ReportAct,
): Promise<ReportActionResult | undefined> {
  return actInTx(tx, {
    tenant,
    room,
    entry: "device",
    actorUid: deviceUid,
    reportId,
    request,
  });
}

export class RoomReports {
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

  private async lock(tx: PoolClient, chat: string) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
      this.db.tenant,
      chat,
    ]);
  }

  // Mirrors RoomTopics.verify: directory freshness, member epochs and roster
  // snapshot must all agree before a caller may see or change anything.
  private async verify(
    tx: PoolClient,
    room: ReportRoom | undefined,
    ids: string[],
  ) {
    const tenant = this.db.tenant;
    const directory = await tx.query(
      `SELECT 1 FROM record WHERE tenant=$1 AND kind='policies' AND id='system'
 AND (body->>'lastSync')::bigint > extract(epoch from clock_timestamp()-interval '60 seconds')*1000
 AND (body#>>'{directorySync,state}') IS DISTINCT FROM 'failed' FOR SHARE`,
      [tenant],
    );
    if (!directory.rowCount) ids = [];
    const { rows } = await tx.query<{ id: string; epoch: number }>(
      `SELECT p.id,(p.body->>'epoch')::int epoch FROM record p JOIN workspace w ON w.tenant=p.tenant AND w.ready
 WHERE p.tenant=$1 AND p.kind='people' AND p.id=ANY($2::text[]) AND p.body->>'active'='true' ORDER BY p.id FOR SHARE OF p,w`,
      [tenant, ids],
    );
    const epochs = new Map(rows.map((p) => [p.id, p.epoch]));
    const members = room
      ? (
          await tx.query<MemberRow>(
            "SELECT * FROM room_member WHERE tenant=$1 AND room=$2 ORDER BY uid FOR UPDATE",
            [tenant, room.id],
          )
        ).rows
      : [];
    const synced =
      ids.length > 0 &&
      epochs.size === ids.length &&
      rows.every((p) => Number.isInteger(p.epoch)) &&
      (!room ||
        (JSON.stringify([...ids].sort()) ===
          JSON.stringify(sortedSnapshot(room.members_snapshot)) &&
          members.every((m) => m.withdrawn || epochs.get(m.uid) === m.epoch)));
    return { members, synced };
  }

  private async pause(tx: PoolClient, tenant: string, room: ReportRoom) {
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

  // Shared access chain for every report read/write: tenant membership row,
  // chat advisory lock, room row lock, directory/roster/session verification.
  // Any failure returns undefined so the route answers 404 with an empty body
  // and never reveals whether the room exists. Expired rooms stay readable and
  // stoppable; reopen_required rooms are not rejected here because reports may
  // still be read or stopped (the per-action gate in actInTx decides).
  private async access<T>(
    user: ReportUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    action: (tx: PoolClient, room: ReportRoom, me: MemberRow) => Promise<T>,
  ): Promise<T | undefined> {
    if (!reportsEnabled()) return undefined;
    const tenant = this.db.tenant;
    const candidates = await this.db.pool.query<{
      id: string;
      chat_id: string;
    }>(
      `SELECT r.id,r.chat_id FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
       WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND NOT m.withdrawn
       AND r.id=$4 ORDER BY r.expires DESC`,
      [tenant, user.uid, user.epoch, roomId],
    );
    const candidate = candidates.rows[0];
    if (!candidate) return undefined;
    const chat = candidate.chat_id;
    const ids = await listMembers(chat).catch(() => []);
    return this.transaction(async (tx) => {
      await this.lock(tx, chat);
      const {
        rows: [room],
      } = await tx.query<ReportRoom & { managed: boolean }>(
        `SELECT managed,id,chat_id,owner,state,revision,reopen_required,members_snapshot,sync_policy,
                floor(extract(epoch FROM expires)*1000)::float8 AS "expiresAtMs",
                expires>clock_timestamp() AS live
         FROM room WHERE tenant=$1 AND id=$2 AND chat_id=$3 FOR UPDATE`,
        [tenant, candidate.id, chat],
      );
      if (!room) return undefined;
      const normalized: ReportRoom = {
        id: room.id,
        chat_id: room.chat_id,
        owner: room.owner,
        state: room.state,
        revision: room.revision,
        reopen_required: room.reopen_required,
        members_snapshot: sortedSnapshot(room.members_snapshot),
        sync_policy: room.sync_policy,
        expiresAtMs: Number(room.expiresAtMs),
        live: room.live,
      };
      const { members, synced } = await this.verify(tx, normalized, ids);
      // Same unsynced-roster handling as the shared chain: a managed room
      // pauses on real drift (never on report writes themselves); an
      // unmanaged room is rejected below. reopen_required is not rejected
      // here because reports may still be read or stopped.
      if (
        !synced &&
        room.managed &&
        room.state !== "ended" &&
        !room.reopen_required &&
        normalized.live
      )
        await this.pause(tx, tenant, normalized);
      if (room.managed && !agentsEnabled()) return undefined;
      const me = members.find(
        (m) => m.uid === user.uid && !m.withdrawn && m.epoch === user.epoch,
      );
      if (!synced || !me) return undefined;
      if (
        !(
          await tx.query(
            `SELECT 1 FROM sessions WHERE tenant=$1 AND token_hash=$2
        AND until_at>clock_timestamp() AND absolute_until>clock_timestamp()
        AND profile->>'uid'=$3 AND (profile->>'epoch')::int=$4 FOR SHARE`,
            [tenant, user.sessionHash, user.uid, user.epoch],
          )
        ).rowCount
      )
        return undefined;
      if (me.invited) return undefined;
      return action(tx, normalized, me);
    });
  }

  async list(
    user: ReportUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    query: { topicId?: string },
  ): Promise<ReportsView | undefined> {
    return this.access(user, listMembers, roomId, (tx, room) =>
      listInTx(tx, this.db.tenant, room, user.uid, "web", {
        topicId: query.topicId,
      }),
    );
  }

  async create(
    user: ReportUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    request: ReportCreate,
  ): Promise<ReportActionResult | undefined> {
    return this.access(user, listMembers, roomId, (tx, room, me) =>
      createInTx(tx, this.db.tenant, room, me, user, request),
    );
  }

  async act(
    user: ReportUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    reportId: string,
    request: ReportAct,
  ): Promise<ReportActionResult | undefined> {
    return this.access(user, listMembers, roomId, (tx, room) =>
      actInTx(tx, {
        tenant: this.db.tenant,
        room,
        entry: "web",
        actorUid: user.uid,
        reportId,
        request,
      }),
    );
  }

  // C04 (#162): read-only public snapshot list. Reuses the exact same access
  // chain (switch intersection, chat lock, room lock, directory/roster/session
  // verification) as list/act; never writes room_report*, never evaluates or
  // persists a decision. Every member (observers included) sees only the last
  // confirmed snapshot rows and their delivered fixed-template text.
  async publicSnapshots(
    user: ReportUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    topicId?: string,
  ): Promise<PublicSnapshotsView | undefined> {
    const scope = topicId?.toLowerCase() ?? null;
    return this.access(user, listMembers, roomId, async (tx, room) => {
      const { rows } = await tx.query<{
        report_id: string;
        topic_id: string;
        audience: "room" | "group";
        phase: ReportSnapshotPhase;
        terminal_basis: ReportSnapshotBasis | null;
        round: number;
        artifact_version: number;
        policy_version: number;
        occurred_ms: number;
        delivered_ms: number;
        text: string | null;
      }>(
        `SELECT p.report AS report_id,r.topic_id,p.audience,p.phase,p.terminal_basis,
           p.round,p.artifact_version,p.policy_version,
           floor(extract(epoch FROM p.occurred_at)*1000)::float8 AS occurred_ms,
           floor(extract(epoch FROM p.delivered_at)*1000)::float8 AS delivered_ms,
           o.text AS text
         FROM room_report_public p
         JOIN room_report r ON r.tenant=p.tenant AND r.room=p.room AND r.id=p.report
         LEFT JOIN room_report_outbox o
           ON o.tenant=p.tenant AND o.room=p.room AND o.report=p.report
          AND o.audience=p.audience AND o.source_event_id=p.source_event_id
          AND o.state='delivered'
         WHERE p.tenant=$1 AND p.room=$2
           AND ($3::uuid IS NULL OR r.topic_id=$3::uuid)
         ORDER BY p.occurred_at DESC,p.delivered_at DESC,p.report ASC`,
        [this.db.tenant, room.id, scope],
      );
      const seen = new Set<string>();
      const snapshots: PublicSnapshotView[] = [];
      for (const row of rows) {
        if (seen.has(row.report_id)) continue;
        seen.add(row.report_id);
        snapshots.push({
          reportId: row.report_id,
          topicId: row.topic_id,
          audience: row.audience,
          phase: row.phase,
          ...(row.terminal_basis ? { terminalBasis: row.terminal_basis } : {}),
          round: Number(row.round),
          artifactVersion: Number(row.artifact_version),
          policyVersion: Number(row.policy_version),
          occurredAtMs: Number(row.occurred_ms),
          deliveredAtMs: Number(row.delivered_ms),
          ...(typeof row.text === "string" ? { text: row.text } : {}),
        });
      }
      return { snapshots };
    });
  }

  // C04 (#162): read-only delivery status for the owner or an author of the
  // report (everyone else, including other members and observers, gets 404).
  // Reuses the same access chain and the list projection (buildStart /
  // publicationOf) without persisting anything; outbox rows are projected to
  // a strict whitelist (no text, summary, uuid, remoteId or device_id).
  async delivery(
    user: ReportUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    reportId: string,
  ): Promise<ReportDeliveryView | undefined> {
    return this.access(user, listMembers, roomId, async (tx, room) => {
      const tenant = this.db.tenant;
      const report = await loadReport(tx, tenant, room.id, reportId, false);
      if (!report) return undefined;
      const authors = await loadAuthors(tx, tenant, room.id, reportId);
      const related =
        report.owner_uid === user.uid ||
        authors.some((author) => author.uid === user.uid);
      if (!related) return undefined;
      const pending = await loadPending(tx, tenant, room.id, reportId);
      const nowMs = await dbNow(tx);
      const start = await buildStart(
        tx,
        tenant,
        room,
        report,
        authors,
        pending,
        nowMs,
      );
      const { rows } = await tx.query<{
        audience: "room" | "group";
        kind: "progress" | "terminal";
        phase: ReportSnapshotPhase;
        terminal_basis: ReportSnapshotBasis | null;
        state: ReportDeliveryRowView["state"];
        attempts: number;
        needs_check: boolean;
        delivered_ms: number | null;
        updated_ms: number;
      }>(
        `SELECT audience,kind,phase,terminal_basis,state,attempts,needs_check,
           floor(extract(epoch FROM delivered_at)*1000)::float8 AS delivered_ms,
           floor(extract(epoch FROM updated_at)*1000)::float8 AS updated_ms
         FROM room_report_outbox
         WHERE tenant=$1 AND room=$2 AND report=$3
         ORDER BY created_at DESC,id DESC`,
        [tenant, room.id, reportId],
      );
      const {
        rows: [snapshotRow],
      } = await tx.query<{
        audience: "room" | "group";
        phase: ReportSnapshotPhase;
        terminal_basis: ReportSnapshotBasis | null;
        round: number;
        artifact_version: number;
        policy_version: number;
        occurred_ms: number;
      }>(
        `SELECT audience,phase,terminal_basis,round,artifact_version,policy_version,
           floor(extract(epoch FROM occurred_at)*1000)::float8 AS occurred_ms
         FROM room_report_public
         WHERE tenant=$1 AND room=$2 AND report=$3
         ORDER BY delivered_at DESC,round DESC LIMIT 1`,
        [tenant, room.id, reportId],
      );
      return {
        reportId,
        publication: publicationOf(start),
        deliveries: rows.map((row) => ({
          audience: row.audience,
          kind: row.kind,
          phase: row.phase,
          ...(row.terminal_basis ? { terminalBasis: row.terminal_basis } : {}),
          state: row.state,
          attempts: Number(row.attempts),
          needsCheck: row.needs_check,
          ...(row.delivered_ms !== null
            ? { deliveredAtMs: Number(row.delivered_ms) }
            : {}),
          updatedAtMs: Number(row.updated_ms),
        })),
        ...(snapshotRow
          ? {
              snapshot: {
                audience: snapshotRow.audience,
                phase: snapshotRow.phase,
                ...(snapshotRow.terminal_basis
                  ? { terminalBasis: snapshotRow.terminal_basis }
                  : {}),
                round: Number(snapshotRow.round),
                occurredAtMs: Number(snapshotRow.occurred_ms),
                artifactVersion: Number(snapshotRow.artifact_version),
                policyVersion: Number(snapshotRow.policy_version),
              },
            }
          : {}),
      };
    });
  }
}
