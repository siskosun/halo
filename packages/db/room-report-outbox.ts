import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { RoomFeishuError } from "../adapters/room-feishu.ts";
import { payloadDigest } from "../contracts/room-collab.ts";
import { hash } from "../domain/model.ts";
import {
  audienceRank,
  type ReportMode,
  type ReportTrigger,
} from "../domain/room-report.ts";
import {
  deviceReportGet,
  loadReportRoom,
  reportsEnabled,
  type ReportOwnerView,
  type ReportRoom,
} from "./room-report.ts";

// C02 (#161): report delivery outbox and last-confirmed snapshot.
// One policy source: every submission and every pre-send re-check goes through
// deviceReportGet -> evaluateInTx -> decideReport (C01). This module never
// copies the audience / expiry / author / room-policy cap rules.
//
// Locking: submissions run inside the room row lock (refreshRoom /
// loadReportRoom FOR UPDATE) and never take the chat advisory lock. The worker
// takes the chat advisory lock first and then the room row lock, so the wait
// order stays one-way. The merge window and event ordering use the payload
// `occurredAt` fake clock; retry back-off and timeouts use the database clock.

export const reportPhases = [
  "started",
  "progress",
  "blocked",
  "terminal",
] as const;
export type ReportPhase = (typeof reportPhases)[number];

export const reportTerminalBases = [
  "result",
  "not_reproduced",
  "failed",
] as const;
export type ReportTerminalBasis = (typeof reportTerminalBases)[number];

export const REPORT_MERGE_WINDOW_MS = 60_000;
export const REPORT_MAX_ATTEMPTS = 5;
export const REPORT_RETRY_WINDOW_MS = 59 * 60_000;
// Room delivery max retry hint that already means "stop retrying" for the
// bridge queues (same threshold as room_outbox / room_entry_outbox).
const RETRY_CEILING_MS = 3_540_000;
const MAX_FUTURE_SKEW_MS = 5 * 60_000;

// Delivery is off unless the shared report switch intersection is on; no new
// environment variable is introduced.
export function reportDeliveryEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return reportsEnabled(env);
}

// ---------- Wire schemas ----------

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

// Same text rule as humanAnswerText: trimmed non-empty, no NUL, no lone
// surrogate, counted in Unicode code points.
function boundedReportText(min: number, max: number) {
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

export const reportSourceEventId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

export const reportSummarySchema = z.strictObject({
  heading: boundedReportText(1, 120),
  bullets: z.array(boundedReportText(1, 280)).max(6).optional(),
  evidenceEventIds: z.array(z.uuid()).max(6).optional(),
});

export const reportManualApprovalSchema = z.strictObject({
  artifactVersion: z.int().min(1),
  consent: z.literal(true),
});

// Only the authorised structured summary and delivery facts are accepted.
// Drafts, free body text and private identifiers are unknown keys: strict
// schemas reject them before any row is written.
export const reportSubmitFields = z.strictObject({
  reportId: z.uuid(),
  sourceEventId: reportSourceEventId,
  policyVersion: z.int().min(1),
  phase: z.enum(reportPhases),
  terminalBasis: z.enum(reportTerminalBases).optional(),
  artifactVersion: z.int().min(1),
  occurredAt: z.int().min(0).max(Number.MAX_SAFE_INTEGER),
  summary: reportSummarySchema,
  manualApproval: reportManualApprovalSchema.optional(),
});
export type ReportDeliverySubmit = z.infer<typeof reportSubmitFields>;

export const reportSubmitPayload = reportSubmitFields.superRefine(
  (value, ctx) => {
    if (value.phase === "terminal" && value.terminalBasis === undefined)
      ctx.addIssue({
        code: "custom",
        message: "终态必须给出终态依据",
      });
    if (value.phase !== "terminal" && value.terminalBasis !== undefined)
      ctx.addIssue({
        code: "custom",
        message: "非终态不得携带终态依据",
      });
    if (
      value.manualApproval !== undefined &&
      value.manualApproval.artifactVersion !== value.artifactVersion
    )
      ctx.addIssue({
        code: "custom",
        message: "手动批准版本必须等于本次摘要版本",
      });
  },
);

export const reportReceiptFields = z.strictObject({
  reportId: z.uuid(),
  sourceEventId: reportSourceEventId,
});

// ---------- Fixed public template ----------

export function reportPhaseLabel(
  phase: ReportPhase,
  terminalBasis?: ReportTerminalBasis | null,
): string {
  if (phase === "terminal") {
    if (terminalBasis === "not_reproduced") return "未复现";
    if (terminalBasis === "failed") return "失败";
    return "结果";
  }
  if (phase === "blocked") return "阶段变化：已阻塞";
  if (phase === "started") return "进度：已开始";
  return "进度";
}

type PublicSummary = {
  heading: string;
  bullets?: string[];
  evidenceEventIds?: string[];
};

// Deterministic fixed template: phase label + heading + one bullet per line.
// Never carries drafts, private metadata, uids, devices, tokens or links.
export function renderReportText(
  summary: PublicSummary,
  phase: ReportPhase,
  terminalBasis?: ReportTerminalBasis | null,
): string {
  const lines = [
    "【" + reportPhaseLabel(phase, terminalBasis) + "】",
    summary.heading.trim(),
  ];
  for (const bullet of summary.bullets ?? []) lines.push("· " + bullet.trim());
  return lines.join("\n");
}

function normalizeSummary(summary: PublicSummary): PublicSummary {
  return {
    heading: summary.heading.trim(),
    ...(summary.bullets && summary.bullets.length
      ? { bullets: summary.bullets.map((bullet) => bullet.trim()) }
      : {}),
    ...(summary.evidenceEventIds && summary.evidenceEventIds.length
      ? { evidenceEventIds: [...summary.evidenceEventIds] }
      : {}),
  };
}

function submissionDigest(
  input: ReportDeliverySubmit,
  summary: PublicSummary,
): string {
  return (
    "report_delivery:" +
    hash(
      payloadDigest({
        reportId: input.reportId,
        sourceEventId: input.sourceEventId,
        policyVersion: input.policyVersion,
        phase: input.phase,
        terminalBasis: input.terminalBasis ?? null,
        artifactVersion: input.artifactVersion,
        occurredAt: input.occurredAt,
        summary,
        manualApproval: input.manualApproval ?? null,
      }),
    )
  );
}

// ---------- Row shapes ----------

export type ReportOutboxRow = {
  tenant: string;
  id: string;
  room: string;
  report: string;
  audience: "room" | "group";
  kind: "progress" | "terminal";
  phase: ReportPhase;
  terminal_basis: ReportTerminalBasis | null;
  artifact_version: number;
  policy_version: number;
  source_event_id: string;
  occurred_at: Date;
  summary: unknown;
  text: string;
  channel: "web" | "feishu";
  uuid: string;
  digest: string;
  manual_approval: boolean;
  device_id: string | null;
  state: "pending" | "delivered" | "cancelled" | "uncertain" | "merged";
  merged_into: string | null;
  attempts: number;
  first_attempt: Date | null;
  retry_at: Date | null;
  remote_id: string | null;
  needs_check: boolean;
  created_at: Date;
  updated_at: Date;
  delivered_at: Date | null;
  occurred_ms: number;
  expired: boolean;
};

type PublicRow = {
  tenant: string;
  room: string;
  report: string;
  audience: "room" | "group";
  phase: ReportPhase;
  terminal_basis: ReportTerminalBasis | null;
  round: number;
  artifact_version: number;
  policy_version: number;
  source_event_id: string;
  occurred_at: Date;
  delivered_at: Date;
  occurred_ms: number;
};

export type ConfirmedSnapshot = {
  audience: "room" | "group";
  phase: ReportPhase;
  terminalBasis?: ReportTerminalBasis;
  round: number;
  occurredAtMs: number;
  artifactVersion: number;
  policyVersion: number;
};

export type ReportReceipt = {
  reportId: string;
  sourceEventId: string;
  audience: "room" | "group";
  kind: "progress" | "terminal";
  state: ReportOutboxRow["state"];
  phase: ReportPhase;
  terminalBasis?: ReportTerminalBasis;
  artifactVersion: number;
  policyVersion: number;
  attempts: number;
  remoteId: string | null;
  needsCheck: boolean;
  uuid: string;
  merged?: boolean;
  snapshot?: ConfirmedSnapshot;
};

export type ReportReceiptView = {
  roomId: string;
  reportId: string;
  sourceEventId: string;
  state: ReportOutboxRow["state"] | "none";
  kind?: "progress" | "terminal";
  audience?: "room" | "group";
  phase?: ReportPhase;
  terminalBasis?: ReportTerminalBasis;
  artifactVersion?: number;
  policyVersion?: number;
  attempts?: number;
  remoteId?: string | null;
  needsCheck?: boolean;
  uuid?: string;
  mergedInto?: string;
  merged?: boolean;
  snapshot?: ConfirmedSnapshot;
};

export type ReportSubmitResult =
  | {
      code: "ok" | "replayed";
      outcome:
        | "accepted"
        | "delivered"
        | "replayed"
        | "terminal_exists"
        | "not_selected";
      receipt: ReportReceipt | null;
    }
  | { code: "review"; outcome: "review"; receipt: null }
  | {
      code:
        | "not_found"
        | "invalid"
        | "denied"
        | "stale_policy"
        | "stale_event"
        | "conflict"
        | "stopped"
        | "frozen"
        | "expired"
        | "uncertain";
    };

function reportColumns(prefix = ""): string {
  const p = prefix;
  return `${p}id,${p}room,${p}report,${p}audience,${p}kind,${p}phase,${p}terminal_basis,${p}artifact_version,${p}policy_version,${p}source_event_id,${p}occurred_at,${p}summary,${p}text,${p}channel,${p}uuid,${p}digest,${p}manual_approval,${p}device_id,${p}state,${p}merged_into,${p}attempts,${p}first_attempt,${p}retry_at,${p}remote_id,${p}needs_check,${p}created_at,${p}updated_at,${p}delivered_at,
  floor(extract(epoch FROM ${p}occurred_at)*1000)::float8 AS occurred_ms,
  coalesce(${p}first_attempt<=clock_timestamp()-interval '59 minutes',false) AS expired`;
}

const publicColumns = `tenant,room,report,audience,phase,terminal_basis,round,artifact_version,policy_version,source_event_id,occurred_at,delivered_at,
  floor(extract(epoch FROM occurred_at)*1000)::float8 AS occurred_ms`;

function snapshotFromPublic(row: PublicRow): ConfirmedSnapshot {
  return {
    audience: row.audience,
    phase: row.phase,
    ...(row.terminal_basis ? { terminalBasis: row.terminal_basis } : {}),
    round: Number(row.round),
    occurredAtMs: Number(row.occurred_ms),
    artifactVersion: row.artifact_version,
    policyVersion: row.policy_version,
  };
}

// Read-only confirmed snapshot: the last delivered state of one report for one
// audience (or the most recent delivered audience). Never reads pending,
// cancelled or uncertain rows, so bystanders only ever see confirmed output.
export async function confirmedSnapshot(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  reportId: string,
  audience?: "room" | "group",
): Promise<ConfirmedSnapshot | undefined> {
  const row = audience
    ? (
        await tx.query<PublicRow>(
          `SELECT ${publicColumns} FROM room_report_public
           WHERE tenant=$1 AND room=$2 AND report=$3 AND audience=$4`,
          [tenant, roomId, reportId, audience],
        )
      ).rows[0]
    : (
        await tx.query<PublicRow>(
          `SELECT ${publicColumns} FROM room_report_public
           WHERE tenant=$1 AND room=$2 AND report=$3
           ORDER BY delivered_at DESC, round DESC LIMIT 1`,
          [tenant, roomId, reportId],
        )
      ).rows[0];
  return row ? snapshotFromPublic(row) : undefined;
}

async function publicRow(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  reportId: string,
  audience: "room" | "group",
): Promise<PublicRow | undefined> {
  return (
    await tx.query<PublicRow>(
      `SELECT ${publicColumns} FROM room_report_public
       WHERE tenant=$1 AND room=$2 AND report=$3 AND audience=$4`,
      [tenant, roomId, reportId, audience],
    )
  ).rows[0];
}

async function dbNow(tx: PoolClient): Promise<number> {
  const {
    rows: [row],
  } = await tx.query<{ now: number }>(
    "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS now",
  );
  return Number(row.now);
}

// A terminal row only holds the per-(report, audience) terminal key while it
// can still be the final conclusion: pending, delivered, uncertain/needs-check
// or attempted. A row cancelled before any attempt (state='cancelled' AND
// attempts=0) was never sent and never confirmed, so it releases the key and
// a later policy version or device can still deliver the terminal. This
// predicate mirrors the room_report_outbox_terminal partial unique index.
const TERMINAL_KEY_HELD = "NOT (state = 'cancelled' AND attempts = 0)";

async function terminalRow(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  reportId: string,
  audience: "room" | "group",
): Promise<ReportOutboxRow | undefined> {
  return (
    await tx.query<ReportOutboxRow>(
      `SELECT ${reportColumns("")} FROM room_report_outbox
       WHERE tenant=$1 AND room=$2 AND report=$3 AND audience=$4 AND kind='terminal'
         AND ${TERMINAL_KEY_HELD}`,
      [tenant, roomId, reportId, audience],
    )
  ).rows[0];
}

async function resolveFinal(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  row: ReportOutboxRow,
): Promise<ReportOutboxRow> {
  let current = row;
  for (let hop = 0; hop < 16 && current.merged_into; hop++) {
    const next = (
      await tx.query<ReportOutboxRow>(
        `SELECT ${reportColumns("")} FROM room_report_outbox
         WHERE tenant=$1 AND room=$2 AND id=$3`,
        [tenant, roomId, current.merged_into],
      )
    ).rows[0];
    if (!next) break;
    current = next;
  }
  return current;
}

// Receipt contract (#184): the fields that answer "which submission is this
// receipt for" (kind, phase, terminalBasis, artifactVersion, policyVersion)
// always come from the row that carries this sourceEventId; the fields that
// answer "how did the server finally handle it" (state, attempts, remoteId,
// needsCheck, uuid, snapshot) come from the final target row after following
// merged_into. On a merged receipt `submitted` is that submission row, so a
// strict device check against its own payload holds; when `submitted` is
// omitted (never merged, or row === submission) the receipt is unchanged.
async function receiptFor(
  tx: PoolClient,
  tenant: string,
  row: ReportOutboxRow,
  sourceEventId: string | undefined,
  merged: boolean,
  submitted?: ReportOutboxRow,
): Promise<ReportReceipt> {
  const snapshot = await confirmedSnapshot(
    tx,
    tenant,
    row.room,
    row.report,
    row.audience,
  );
  const who = merged && submitted ? submitted : row;
  return {
    reportId: row.report,
    sourceEventId: sourceEventId ?? row.source_event_id,
    audience: row.audience,
    kind: who.kind,
    state: row.state,
    phase: who.phase,
    ...(who.terminal_basis ? { terminalBasis: who.terminal_basis } : {}),
    artifactVersion: who.artifact_version,
    policyVersion: who.policy_version,
    attempts: row.attempts,
    remoteId: row.remote_id,
    needsCheck: row.needs_check,
    uuid: row.uuid,
    ...(merged ? { merged: true } : {}),
    ...(snapshot ? { snapshot } : {}),
  };
}

// ---------- Snapshot writer (only on confirmed delivery) ----------

async function writeSnapshotRow(
  tx: PoolClient,
  tenant: string,
  row: ReportOutboxRow,
): Promise<void> {
  if (row.audience !== "room" && row.audience !== "group") return;
  const existing = await publicRow(
    tx,
    tenant,
    row.room,
    row.report,
    row.audience,
  );
  if (existing) {
    // Never regress a sealed terminal snapshot or a newer confirmed state.
    if (row.kind === "progress" && existing.phase === "terminal") return;
    if (Number(row.occurred_ms) < Number(existing.occurred_ms)) return;
    await tx.query(
      `UPDATE room_report_public
       SET phase=$5, terminal_basis=$6, round=round+1, artifact_version=$7,
           policy_version=$8, source_event_id=$9, occurred_at=$10,
           delivered_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND report=$3 AND audience=$4`,
      [
        tenant,
        row.room,
        row.report,
        row.audience,
        row.phase,
        row.terminal_basis,
        row.artifact_version,
        row.policy_version,
        row.source_event_id,
        row.occurred_at,
      ],
    );
    return;
  }
  await tx.query(
    `INSERT INTO room_report_public
       (tenant,room,report,audience,phase,terminal_basis,round,artifact_version,policy_version,source_event_id,occurred_at,delivered_at)
     VALUES($1,$2,$3,$4,$5,$6,1,$7,$8,$9,$10,clock_timestamp())`,
    [
      tenant,
      row.room,
      row.report,
      row.audience,
      row.phase,
      row.terminal_basis,
      row.artifact_version,
      row.policy_version,
      row.source_event_id,
      row.occurred_at,
    ],
  );
}

// Mark the unsent pending progress rows of one audience as merged into the row
// that replaced them. Demoting the merged row's channel to 'web' keeps the
// single-entry unique index meaningful: the newest row remains the one allowed
// Feishu entry while every superseded row can never be sent.
async function mergeIntoRow(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  intoId: string,
  where: {
    id?: string;
    pendingProgress?: { report: string; audience: string };
  },
): Promise<void> {
  if (where.id) {
    await tx.query(
      `UPDATE room_report_outbox o
       SET state='merged', merged_into=$4, channel='web', updated_at=clock_timestamp()
       WHERE o.tenant=$1 AND o.room=$2
         AND (o.id=$3 OR (o.state='merged' AND o.merged_into=$3))`,
      [tenant, roomId, where.id, intoId],
    );
    return;
  }
  const target = where.pendingProgress!;
  await tx.query(
    `WITH olds AS (
       SELECT id FROM room_report_outbox
       WHERE tenant=$1 AND room=$2 AND report=$3 AND audience=$4
         AND state='pending' AND kind='progress' AND attempts=0
     )
     UPDATE room_report_outbox o
     SET state='merged', merged_into=$5, channel='web', updated_at=clock_timestamp()
     WHERE o.tenant=$1 AND o.room=$2
       AND (o.id IN (SELECT id FROM olds)
            OR (o.state='merged' AND o.merged_into IN (SELECT id FROM olds)))`,
    [tenant, roomId, target.report, target.audience, intoId],
  );
}

// Invalidate pending rows of an older policy version. Never reports a spent
// attempt as unsent: attempts>0 becomes uncertain and quarantines the
// report+audience for manual reconciliation by original uuid / remote_id.
async function cancelStalePolicyPending(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  reportId: string,
  currentPolicyVersion: number,
): Promise<void> {
  await tx.query(
    `UPDATE room_report_outbox
     SET state='cancelled', needs_check=false, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND report=$3 AND state='pending'
       AND policy_version < $4 AND attempts=0`,
    [tenant, roomId, reportId, currentPolicyVersion],
  );
  await tx.query(
    `UPDATE room_report_outbox
     SET state='uncertain', needs_check=true, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND report=$3 AND state='pending'
       AND policy_version < $4 AND attempts>0`,
    [tenant, roomId, reportId, currentPolicyVersion],
  );
}

// ---------- Device submission ----------

type InsertRow = {
  id: string;
  tenant: string;
  room: string;
  report: string;
  audience: "room" | "group";
  kind: "progress" | "terminal";
  phase: ReportPhase;
  terminal_basis: ReportTerminalBasis | null;
  artifact_version: number;
  policy_version: number;
  source_event_id: string;
  occurred_at_ms: number;
  summary: PublicSummary;
  text: string;
  channel: "web" | "feishu";
  digest: string;
  manual_approval: boolean;
  device_id: string;
  state: "pending" | "delivered" | "merged";
  merged_into: string | null;
};

async function insertOutboxRow(
  tx: PoolClient,
  values: InsertRow,
): Promise<ReportOutboxRow> {
  const deliveredNow = values.state === "delivered";
  const {
    rows: [row],
  } = await tx.query<ReportOutboxRow>(
    `INSERT INTO room_report_outbox
       (tenant,room,report,id,audience,kind,phase,terminal_basis,artifact_version,policy_version,
        source_event_id,occurred_at,summary,text,channel,uuid,digest,manual_approval,device_id,
        state,merged_into,remote_id,delivered_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,to_timestamp($12::float8/1000),$13::jsonb,$14,$15,$16,$17,$18,$19,$20,$21,NULL,
       CASE WHEN $22::boolean THEN clock_timestamp() ELSE NULL END)
     RETURNING ${reportColumns("")}`,
    [
      values.tenant,
      values.room,
      values.report,
      values.id,
      values.audience,
      values.kind,
      values.phase,
      values.terminal_basis,
      values.artifact_version,
      values.policy_version,
      values.source_event_id,
      values.occurred_at_ms,
      JSON.stringify(values.summary),
      values.text,
      values.channel,
      randomUUID(),
      values.digest,
      values.manual_approval,
      values.device_id,
      values.state,
      values.merged_into,
      deliveredNow,
    ],
  );
  return row;
}

function uniqueViolation(error: unknown): { constraint: string } | undefined {
  const candidate = error as { code?: string; constraint?: string } | null;
  if (candidate?.code === "23505" && typeof candidate.constraint === "string")
    return { constraint: candidate.constraint };
  return undefined;
}

export async function reportSubmitTx(
  tx: PoolClient,
  tenant: string,
  room: ReportRoom,
  device: { id: string; uid: string },
  input: ReportDeliverySubmit,
): Promise<ReportSubmitResult> {
  // 1. Authorisation and existence: only the owner device may submit. Anyone
  // else, a missing report or another room answers not_found (404) without
  // revealing existence. Authors may read receipts but never submit.
  const meta = (
    await tx.query<{ owner_uid: string }>(
      "SELECT owner_uid FROM room_report WHERE tenant=$1 AND room=$2 AND id=$3",
      [tenant, room.id, input.reportId],
    )
  ).rows[0];
  if (!meta || meta.owner_uid !== device.uid) return { code: "not_found" };
  const deviceRow = await tx.query(
    `SELECT 1 FROM duet_device
     WHERE tenant=$1 AND id=$2 AND uid=$3 AND NOT revoked AND expires>clock_timestamp()`,
    [tenant, device.id, device.uid],
  );
  if (!deviceRow.rowCount) return { code: "denied" };

  // 2. Single policy re-check inside the lock.
  const view = await deviceReportGet(
    tx,
    tenant,
    device.uid,
    room,
    input.reportId,
  );
  const owner: ReportOwnerView | undefined = view?.reports.find(
    (item) => item.reportId === input.reportId,
  );
  if (!owner) return { code: "not_found" };
  const publication = owner.publication;
  const audience = publication.effectiveAudience;
  const nowMs = await dbNow(tx);

  // Schema-level text validation is done; rendered length is checked before
  // any write and never truncated or fabricated.
  const summary = normalizeSummary(input.summary);
  const text = renderReportText(summary, input.phase, input.terminalBasis);
  if ([...text].length > 4096 || text.includes("\0"))
    return { code: "invalid" };

  // 4. Late / out-of-order invalidation.
  if (input.policyVersion !== owner.policyVersion)
    return { code: "stale_policy" };
  if (input.occurredAt <= 0 || input.occurredAt > nowMs + MAX_FUTURE_SKEW_MS)
    return { code: "invalid" };
  const isTerminal = input.phase === "terminal";
  const kind = isTerminal ? "terminal" : "progress";
  const targetAudience: "room" | "group" | undefined =
    audience === "self" ? undefined : audience;
  const snapshot = targetAudience
    ? await publicRow(tx, tenant, room.id, input.reportId, targetAudience)
    : undefined;
  const priorTerminal = targetAudience
    ? await terminalRow(tx, tenant, room.id, input.reportId, targetAudience)
    : undefined;
  if (snapshot && input.occurredAt < Number(snapshot.occurred_ms))
    return { code: "stale_event" };
  if (priorTerminal) {
    if (!isTerminal) return { code: "stale_event" };
    if (input.occurredAt < Number(priorTerminal.occurred_ms))
      return { code: "stale_event" };
  }

  // 5. Policy and trigger selection. Stale-policy pending rows are retired
  // before deciding this submission; a rejection itself writes nothing.
  await cancelStalePolicyPending(
    tx,
    tenant,
    room.id,
    input.reportId,
    owner.policyVersion,
  );
  // Re-read the terminal key after retirement: a pending terminal of an older
  // policy version that was just cancelled before any attempt (attempts=0)
  // releases the key, so this submission is not answered terminal_exists.
  const sealed = targetAudience
    ? await terminalRow(tx, tenant, room.id, input.reportId, targetAudience)
    : undefined;
  const outbound = publication.outbound;
  if (outbound === "stopped" || outbound === "frozen" || outbound === "expired")
    return { code: outbound };
  if (audience === "self" || targetAudience === undefined)
    return { code: "stopped" };

  // 6. Isolation first: any uncertain / needs-check row blocks new delivery
  // for this report and audience only (other reports and audiences continue).
  const quarantine = await tx.query(
    `SELECT 1 FROM room_report_outbox
     WHERE tenant=$1 AND room=$2 AND report=$3 AND audience=$4
       AND (state='uncertain' OR needs_check) LIMIT 1`,
    [tenant, room.id, input.reportId, targetAudience],
  );
  if (quarantine.rowCount) return { code: "uncertain" };

  const manual = input.manualApproval !== undefined;
  if (outbound === "review") {
    if (!manual) return { code: "review", outcome: "review", receipt: null };
  } else {
    // Manual approval is only legal while the report is in review mode.
    if (manual) return { code: "invalid" };
    const trigger: ReportTrigger = owner.trigger;
    const mode: ReportMode = owner.mode;
    const confirmedPhase = snapshot ? snapshot.phase : null;
    const phaseChange = !isTerminal && input.phase !== confirmedPhase;
    let selected: boolean;
    switch (trigger) {
      case "manual":
        selected = false;
        break;
      case "on_result":
        selected = isTerminal;
        break;
      case "on_milestone":
        selected = isTerminal || phaseChange;
        break;
      case "on_progress":
        selected = true;
        break;
    }
    if (selected && mode === "final" && !isTerminal) selected = false;
    if (selected && mode === "milestone" && !isTerminal && !phaseChange)
      selected = false;
    if (!selected)
      return { code: "ok", outcome: "not_selected", receipt: null };
  }

  const digest = submissionDigest(input, summary);

  // 7. Unique key (report + event + audience): same digest replays the
  // original receipt (following merged_into), a different digest conflicts.
  const keyRow = (
    await tx.query<ReportOutboxRow>(
      `SELECT ${reportColumns("")} FROM room_report_outbox
       WHERE tenant=$1 AND room=$2 AND report=$3 AND source_event_id=$4 AND audience=$5`,
      [tenant, room.id, input.reportId, input.sourceEventId, targetAudience],
    )
  ).rows[0];
  if (keyRow) {
    if (keyRow.digest !== digest) return { code: "conflict" };
    const finalRow = await resolveFinal(tx, tenant, room.id, keyRow);
    return {
      code: "replayed",
      outcome: "replayed",
      receipt: await receiptFor(
        tx,
        tenant,
        finalRow,
        keyRow.source_event_id,
        finalRow.id !== keyRow.id,
        keyRow,
      ),
    };
  }

  // Manual approval: one designated artifact version is sent once.
  if (manual) {
    const approved = (
      await tx.query<ReportOutboxRow>(
        `SELECT ${reportColumns("")} FROM room_report_outbox
         WHERE tenant=$1 AND room=$2 AND report=$3 AND audience=$4
           AND manual_approval AND artifact_version=$5 LIMIT 1`,
        [
          tenant,
          room.id,
          input.reportId,
          targetAudience,
          input.artifactVersion,
        ],
      )
    ).rows[0];
    if (approved) {
      const finalRow = await resolveFinal(tx, tenant, room.id, approved);
      return {
        code: "replayed",
        outcome: "replayed",
        receipt: await receiptFor(
          tx,
          tenant,
          finalRow,
          approved.source_event_id,
          finalRow.id !== approved.id,
          approved,
        ),
      };
    }
  }

  // 8. Terminal key: one final conclusion per report and audience.
  if (isTerminal && sealed) {
    return {
      code: "replayed",
      outcome: "terminal_exists",
      receipt: await receiptFor(
        tx,
        tenant,
        sealed,
        sealed.source_event_id,
        false,
      ),
    };
  }

  // 9. Ordinary progress merge on the payload occurredAt fake clock. Manual
  // approved rows and terminal rows never merge.
  const newId = randomUUID();
  let mergedReceiptTarget: ReportOutboxRow | undefined;
  let mergeOld: ReportOutboxRow | undefined;
  if (!isTerminal && !manual) {
    const pendingOld = (
      await tx.query<ReportOutboxRow>(
        `SELECT ${reportColumns("")} FROM room_report_outbox
         WHERE tenant=$1 AND room=$2 AND report=$3 AND audience=$4
           AND state='pending' AND attempts=0 AND kind='progress'
         ORDER BY occurred_at DESC, id DESC LIMIT 1`,
        [tenant, room.id, input.reportId, targetAudience],
      )
    ).rows[0];
    if (pendingOld) {
      if (input.occurredAt < Number(pendingOld.occurred_ms)) {
        // Older than the unsent row it would replace: fold into it.
        mergedReceiptTarget = await resolveFinal(
          tx,
          tenant,
          room.id,
          pendingOld,
        );
      } else {
        const samePhase = input.phase === pendingOld.phase;
        const within =
          input.occurredAt - Number(pendingOld.occurred_ms) <
          REPORT_MERGE_WINDOW_MS;
        const confirmedPhase = snapshot ? snapshot.phase : null;
        const phaseChange = input.phase !== confirmedPhase;
        if ((samePhase && within) || phaseChange) mergeOld = pendingOld;
      }
    } else if (snapshot) {
      const samePhase = input.phase === snapshot.phase;
      const within =
        input.occurredAt - Number(snapshot.occurred_ms) >= 0 &&
        input.occurredAt - Number(snapshot.occurred_ms) <
          REPORT_MERGE_WINDOW_MS;
      if (samePhase && within) {
        const delivered = (
          await tx.query<ReportOutboxRow>(
            `SELECT ${reportColumns("")} FROM room_report_outbox
             WHERE tenant=$1 AND room=$2 AND report=$3 AND audience=$4
               AND state='delivered'
             ORDER BY delivered_at DESC NULLS LAST, id DESC LIMIT 1`,
            [tenant, room.id, input.reportId, targetAudience],
          )
        ).rows[0];
        if (delivered) mergedReceiptTarget = delivered;
      }
    }
  }
  if (mergedReceiptTarget) {
    // Coalesced same-phase progress inside the window: stored as merged into
    // the row that already carries the confirmed state; no new delivery.
    const state: InsertRow["state"] = "merged";
    let mergedRow: ReportOutboxRow;
    await tx.query("SAVEPOINT report_outbox_insert");
    try {
      mergedRow = await insertOutboxRow(tx, {
        id: newId,
        tenant,
        room: room.id,
        report: input.reportId,
        audience: targetAudience,
        kind,
        phase: input.phase,
        terminal_basis: null,
        artifact_version: input.artifactVersion,
        policy_version: owner.policyVersion,
        source_event_id: input.sourceEventId,
        occurred_at_ms: input.occurredAt,
        summary,
        text,
        channel: "web",
        digest,
        manual_approval: manual,
        device_id: device.id,
        state,
        merged_into: mergedReceiptTarget.id,
      });
      await tx.query("RELEASE SAVEPOINT report_outbox_insert");
    } catch (error) {
      await tx.query("ROLLBACK TO SAVEPOINT report_outbox_insert");
      const unique = uniqueViolation(error);
      if (!unique) throw error;
      return resolveUniqueConflict(tx, tenant, room.id, input, digest);
    }
    return {
      code: "ok",
      outcome: "accepted",
      receipt: await receiptFor(
        tx,
        tenant,
        mergedReceiptTarget,
        mergedRow.source_event_id,
        true,
        mergedRow,
      ),
    };
  }

  // Pre-merge the superseded unsent row so the new row can take over the one
  // allowed Feishu entry (the old row is demoted to web and never sent).
  if (mergeOld && mergeOld.id !== newId) {
    await mergeIntoRow(tx, tenant, room.id, newId, { id: mergeOld.id });
  }

  // 10. Channel and audience.
  let channel: "web" | "feishu";
  let state: InsertRow["state"];
  if (targetAudience === "room") {
    channel = "web";
    state = "delivered";
  } else if (isTerminal) {
    channel = "feishu";
    state = "pending";
  } else {
    const entry = await tx.query(
      `SELECT 1 FROM room_report_outbox
       WHERE tenant=$1 AND room=$2 AND report=$3 AND audience=$4
         AND kind='progress' AND channel='feishu' LIMIT 1`,
      [tenant, room.id, input.reportId, targetAudience],
    );
    if (entry.rowCount) {
      channel = "web";
      state = "delivered";
    } else {
      channel = "feishu";
      state = "pending";
    }
  }

  let row: ReportOutboxRow;
  await tx.query("SAVEPOINT report_outbox_insert");
  try {
    row = await insertOutboxRow(tx, {
      id: newId,
      tenant,
      room: room.id,
      report: input.reportId,
      audience: targetAudience,
      kind,
      phase: input.phase,
      terminal_basis: isTerminal ? (input.terminalBasis ?? null) : null,
      artifact_version: input.artifactVersion,
      policy_version: owner.policyVersion,
      source_event_id: input.sourceEventId,
      occurred_at_ms: input.occurredAt,
      summary,
      text,
      channel,
      digest,
      manual_approval: manual,
      device_id: device.id,
      state,
      merged_into: null,
    });
    await tx.query("RELEASE SAVEPOINT report_outbox_insert");
  } catch (error) {
    await tx.query("ROLLBACK TO SAVEPOINT report_outbox_insert");
    const unique = uniqueViolation(error);
    if (!unique) throw error;
    return resolveUniqueConflict(tx, tenant, room.id, input, digest);
  }

  if (state === "delivered") await writeSnapshotRow(tx, tenant, row);
  if (isTerminal) {
    // A terminal conclusion supersedes every unsent progress row of the same
    // report and audience (they never send and resolve to the terminal row).
    await mergeIntoRow(tx, tenant, room.id, row.id, {
      pendingProgress: { report: input.reportId, audience: targetAudience },
    });
  }

  return {
    code: "ok",
    outcome: state === "delivered" ? "delivered" : "accepted",
    receipt: await receiptFor(tx, tenant, row, row.source_event_id, false),
  };
}

// Unique index fallback: a conflicting insert (only possible if another
// writer slipped past the room lock) must become an idempotent receipt, never a
// 5xx.
async function resolveUniqueConflict(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  input: ReportDeliverySubmit,
  digest: string,
): Promise<ReportSubmitResult> {
  const keyRow = (
    await tx.query<ReportOutboxRow>(
      `SELECT ${reportColumns("")} FROM room_report_outbox
       WHERE tenant=$1 AND room=$2 AND report=$3 AND source_event_id=$4`,
      [tenant, roomId, input.reportId, input.sourceEventId],
    )
  ).rows[0];
  if (keyRow) {
    if (keyRow.digest !== digest) return { code: "conflict" };
    const finalRow = await resolveFinal(tx, tenant, roomId, keyRow);
    return {
      code: "replayed",
      outcome: "replayed",
      receipt: await receiptFor(
        tx,
        tenant,
        finalRow,
        keyRow.source_event_id,
        finalRow.id !== keyRow.id,
        keyRow,
      ),
    };
  }
  if (input.phase === "terminal") {
    for (const audience of ["room", "group"] as const) {
      const sealed = await terminalRow(
        tx,
        tenant,
        roomId,
        input.reportId,
        audience,
      );
      if (sealed)
        return {
          code: "replayed",
          outcome: "terminal_exists",
          receipt: await receiptFor(
            tx,
            tenant,
            sealed,
            sealed.source_event_id,
            false,
          ),
        };
    }
  }
  const manual = (
    await tx.query<ReportOutboxRow>(
      `SELECT ${reportColumns("")} FROM room_report_outbox
       WHERE tenant=$1 AND room=$2 AND report=$3 AND manual_approval
         AND artifact_version=$4 LIMIT 1`,
      [tenant, roomId, input.reportId, input.artifactVersion],
    )
  ).rows[0];
  if (manual) {
    const finalRow = await resolveFinal(tx, tenant, roomId, manual);
    return {
      code: "replayed",
      outcome: "replayed",
      receipt: await receiptFor(
        tx,
        tenant,
        finalRow,
        manual.source_event_id,
        finalRow.id !== manual.id,
        manual,
      ),
    };
  }
  throw new Error("report outbox insert conflict");
}

// ---------- Device receipt query (read only) ----------

export async function reportReceiptQuery(
  tx: PoolClient,
  tenant: string,
  room: ReportRoom,
  deviceUid: string,
  reportId: string,
  sourceEventId: string,
): Promise<ReportReceiptView | undefined> {
  // Same owner/author visibility as deviceReportGet; unrelated or missing
  // reports answer undefined (404) without revealing existence.
  const view = await deviceReportGet(tx, tenant, deviceUid, room, reportId);
  if (!view) return undefined;
  const owned = view.reports.find((item) => item.reportId === reportId);
  const authored = view.authored.find((item) => item.reportId === reportId);
  const effectiveAudience =
    owned?.publication.effectiveAudience ??
    authored?.publication.effectiveAudience;
  const rows = (
    await tx.query<ReportOutboxRow>(
      `SELECT ${reportColumns("")} FROM room_report_outbox
       WHERE tenant=$1 AND room=$2 AND report=$3 AND source_event_id=$4
       ORDER BY created_at DESC, id DESC`,
      [tenant, room.id, reportId, sourceEventId],
    )
  ).rows;
  const chosen =
    rows.find((item) => item.audience === effectiveAudience) ?? rows[0];
  if (!chosen) {
    const snapshot =
      effectiveAudience === "room" || effectiveAudience === "group"
        ? await confirmedSnapshot(
            tx,
            tenant,
            room.id,
            reportId,
            effectiveAudience,
          )
        : undefined;
    return {
      roomId: room.id,
      reportId,
      sourceEventId,
      state: "none",
      ...(snapshot ? { snapshot } : {}),
    };
  }
  const finalRow = await resolveFinal(tx, tenant, room.id, chosen);
  const snapshot = await confirmedSnapshot(
    tx,
    tenant,
    room.id,
    finalRow.report,
    finalRow.audience,
  );
  const merged = finalRow.id !== chosen.id;
  return {
    roomId: room.id,
    reportId,
    sourceEventId,
    state: finalRow.state,
    // Same split as receiptFor (#184): this sourceEventId's submission owns
    // the identity fields, the final target row owns the delivery facts.
    kind: chosen.kind,
    audience: finalRow.audience,
    phase: chosen.phase,
    ...(chosen.terminal_basis ? { terminalBasis: chosen.terminal_basis } : {}),
    artifactVersion: chosen.artifact_version,
    policyVersion: chosen.policy_version,
    attempts: finalRow.attempts,
    remoteId: finalRow.remote_id,
    needsCheck: finalRow.needs_check,
    uuid: finalRow.uuid,
    ...(merged ? { mergedInto: finalRow.id, merged: true } : {}),
    ...(snapshot ? { snapshot } : {}),
  };
}

// ---------- Worker queue (BridgeQueue delegation) ----------

// Next due Feishu delivery for a chat. The row keeps its persisted uuid so a
// retry, restart or reconciliation always reuses the same idempotency key.
export async function reportNextRow(
  pool: Pool,
  tenant: string,
  chat: string,
): Promise<ReportOutboxRow | undefined> {
  const {
    rows: [row],
  } = await pool.query<ReportOutboxRow & { due: boolean }>(
    `SELECT ${reportColumns("o.")}, coalesce(o.retry_at<=clock_timestamp(),true) AS due
     FROM room_report_outbox o JOIN room r ON r.tenant=o.tenant AND r.id=o.room
     WHERE r.tenant=$1 AND r.chat_id=$2 AND o.state='pending' AND o.channel='feishu'
     ORDER BY o.created_at, o.id LIMIT 1`,
    [tenant, chat],
  );
  return row?.due ? row : undefined;
}

export type ReportTransitionContext = {
  tenant: string;
  chat: string;
  ids: string[];
  ref: { id: string; room: string };
  action: "claim" | "check" | "finish";
  attempt?: number;
  outcome?: string | RoomFeishuError;
  synced: () => Promise<boolean>;
  stopChat: () => Promise<void>;
};

async function markUncertain(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  id: string,
): Promise<void> {
  await tx.query(
    `UPDATE room_report_outbox
     SET state='uncertain', needs_check=true, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND state='pending'`,
    [tenant, roomId, id],
  );
}

// One transaction, chat advisory lock already held by the caller. Every
// claim/check/finish is fenced by directory/roster sync, room state and the
// single policy re-check; a refused row is cancelled (never attempted) or
// quarantined as uncertain (attempt spent, receipt unknown).
export async function reportTransitionTx(
  tx: PoolClient,
  ctx: ReportTransitionContext,
): Promise<ReportOutboxRow | undefined> {
  const { tenant, ref, action } = ctx;
  const row = (
    await tx.query<ReportOutboxRow>(
      `SELECT ${reportColumns("")} FROM room_report_outbox
       WHERE tenant=$1 AND room=$2 AND id=$3
         AND state IN ('pending','cancelled','uncertain') FOR UPDATE`,
      [tenant, ref.room, ref.id],
    )
  ).rows[0];
  if (!row) return undefined;
  if (ctx.attempt !== undefined && ctx.attempt !== row.attempts)
    return undefined;
  if (row.channel !== "feishu") return undefined;

  // Confirmed receipt: the message was already sent. Record it even if the
  // row was cancelled/quarantined meanwhile, and only here write the snapshot.
  if (action === "finish" && typeof ctx.outcome === "string") {
    const {
      rows: [finalRow],
    } = await tx.query<ReportOutboxRow>(
      `UPDATE room_report_outbox
       SET state='delivered', remote_id=$4, retry_at=NULL, needs_check=false,
           delivered_at=clock_timestamp(), updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND id=$3
         AND state IN ('pending','cancelled','uncertain')
       RETURNING ${reportColumns("")}`,
      [tenant, ref.room, row.id, ctx.outcome],
    );
    if (!finalRow) return undefined;
    await writeSnapshotRow(tx, tenant, finalRow);
    if (finalRow.kind === "terminal")
      await mergeIntoRow(tx, tenant, finalRow.room, finalRow.id, {
        pendingProgress: {
          report: finalRow.report,
          audience: finalRow.audience,
        },
      });
    return finalRow;
  }

  if (row.state !== "pending") return undefined;
  // Same stop fence as the room / entry queues: drift stops the chat first.
  if (!(await ctx.synced())) {
    await ctx.stopChat();
    return undefined;
  }
  const room = await loadReportRoom(tx, tenant, ref.room);
  let allowed =
    !!room &&
    room.state === "active" &&
    !room.reopen_required &&
    room.live === true;
  if (allowed && room) {
    const meta = (
      await tx.query<{ owner_uid: string }>(
        "SELECT owner_uid FROM room_report WHERE tenant=$1 AND room=$2 AND id=$3",
        [tenant, room.id, row.report],
      )
    ).rows[0];
    if (!meta) allowed = false;
    else {
      const view = await deviceReportGet(
        tx,
        tenant,
        meta.owner_uid,
        room,
        row.report,
      );
      const owner = view?.reports.find((item) => item.reportId === row.report);
      if (!owner) allowed = false;
      else {
        const publication = owner.publication;
        const outboundOk =
          publication.outbound === "allowed" ||
          (row.manual_approval && publication.outbound === "review");
        const policyOk = owner.policyVersion === row.policy_version;
        const audienceOk =
          publication.effectiveAudience !== "self" &&
          audienceRank(publication.effectiveAudience) >=
            audienceRank(row.audience);
        allowed = outboundOk && policyOk && audienceOk;
        if (allowed) {
          const deviceOk = row.device_id
            ? (
                await tx.query(
                  `SELECT 1 FROM duet_device
                   WHERE tenant=$1 AND id=$2 AND uid=$3 AND NOT revoked
                     AND expires>clock_timestamp()`,
                  [tenant, row.device_id, meta.owner_uid],
                )
              ).rowCount
            : 0;
          if (!deviceOk) allowed = false;
        }
        if (allowed) {
          const snapshot = await publicRow(
            tx,
            tenant,
            room.id,
            row.report,
            row.audience,
          );
          if (
            snapshot &&
            Number(row.occurred_ms) < Number(snapshot.occurred_ms)
          )
            allowed = false;
          if (row.kind === "progress") {
            const sealed = await terminalRow(
              tx,
              tenant,
              room.id,
              row.report,
              row.audience,
            );
            if (sealed) allowed = false;
          }
        }
      }
    }
  }
  if (!allowed) {
    if (row.attempts > 0)
      await tx.query(
        `UPDATE room_report_outbox
         SET state='uncertain', needs_check=true, remote_id=NULL,
             updated_at=clock_timestamp()
         WHERE tenant=$1 AND room=$2 AND id=$3 AND state='pending'`,
        [tenant, ref.room, row.id],
      );
    else
      await tx.query(
        `UPDATE room_report_outbox
         SET state='cancelled', needs_check=false, updated_at=clock_timestamp()
         WHERE tenant=$1 AND room=$2 AND id=$3 AND state='pending'`,
        [tenant, ref.room, row.id],
      );
    return undefined;
  }
  if (action === "check") return row;
  if (action === "claim") {
    if (row.attempts >= REPORT_MAX_ATTEMPTS || row.expired) {
      await markUncertain(tx, tenant, ref.room, row.id);
      return undefined;
    }
    const {
      rows: [claimed],
    } = await tx.query<ReportOutboxRow>(
      `UPDATE room_report_outbox
       SET attempts=attempts+1, first_attempt=coalesce(first_attempt,clock_timestamp()),
           retry_at=clock_timestamp()+interval '30 seconds',
           updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND id=$3 AND state='pending'
         AND (retry_at IS NULL OR retry_at<=clock_timestamp())
       RETURNING ${reportColumns("")}`,
      [tenant, ref.room, row.id],
    );
    return claimed;
  }
  const outcome =
    ctx.outcome instanceof RoomFeishuError ? ctx.outcome : undefined;
  if (
    !outcome ||
    outcome.kind === "denied" ||
    row.attempts >= REPORT_MAX_ATTEMPTS ||
    row.expired ||
    outcome.retryMs >= RETRY_CEILING_MS
  ) {
    await markUncertain(tx, tenant, ref.room, row.id);
    return undefined;
  }
  const delay = Math.max(
    outcome.retryMs,
    [1000, 3000, 10000, 30000][Math.max(0, Math.min(row.attempts - 1, 3))],
  );
  await tx.query(
    `UPDATE room_report_outbox
     SET retry_at=clock_timestamp()+$4*interval '1 millisecond',
         updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND state='pending'`,
    [tenant, ref.room, row.id, delay],
  );
  return undefined;
}

// ---------- Cancellation on pause / stopChat ----------

// attempts=0 → cancelled (never attempted, safe to report unsent);
// attempts>0 → uncertain + needs_check (a send may be in flight; never report
// a spent attempt as unsent and never as delivered).
export async function cancelReportPendingForRoom(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<void> {
  await tx.query(
    `UPDATE room_report_outbox
     SET state='cancelled', needs_check=false, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND state='pending' AND attempts=0`,
    [tenant, roomId],
  );
  await tx.query(
    `UPDATE room_report_outbox
     SET state='uncertain', needs_check=true, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND state='pending' AND attempts>0`,
    [tenant, roomId],
  );
}

export async function cancelReportPendingForChat(
  tx: PoolClient,
  tenant: string,
  chat: string,
): Promise<void> {
  await tx.query(
    `UPDATE room_report_outbox o
     SET state='cancelled', needs_check=false, updated_at=clock_timestamp()
     FROM room r
     WHERE o.tenant=$1 AND r.tenant=o.tenant AND r.id=o.room AND r.chat_id=$2
       AND o.state='pending' AND o.attempts=0`,
    [tenant, chat],
  );
  await tx.query(
    `UPDATE room_report_outbox o
     SET state='uncertain', needs_check=true, updated_at=clock_timestamp()
     FROM room r
     WHERE o.tenant=$1 AND r.tenant=o.tenant AND r.id=o.room AND r.chat_id=$2
       AND o.state='pending' AND o.attempts>0`,
    [tenant, chat],
  );
}
