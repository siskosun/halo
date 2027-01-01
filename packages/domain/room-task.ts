import { z } from "zod";

// T01 (#134): task work model, assignment rules and the single state machine.
// Pure functions and schemas only; no database, no network, no clock and no
// automatic execution. Storage and transactions live in packages/db/room-task.ts.

export const roomTaskStates = [
  "proposed",
  "accepted",
  "running",
  "submitted",
  "accepted_done",
  "declined",
  "blocked",
  "cancelled",
] as const;
export type RoomTaskState = (typeof roomTaskStates)[number];

export const roomTaskActions = [
  "create",
  "accept",
  "decline",
  "start",
  "submit",
  "approve",
  "return",
  "cancel",
  "block",
  "revise",
  "resume",
] as const;
export type RoomTaskAction = (typeof roomTaskActions)[number];

// Actions a client may request; `create` is its own route and `block` is
// system-only (revoked member / declined or cancelled dependency).
export const roomTaskClientActions = [
  "accept",
  "decline",
  "start",
  "submit",
  "approve",
  "return",
  "cancel",
  "revise",
  "resume",
] as const;
export type RoomTaskClientAction = (typeof roomTaskClientActions)[number];

export const roomTaskBlockedReasons = [
  "dependency",
  "revoked",
  "artifact_changed",
  "permission_changed",
  "lease_expired",
  "device_disconnected",
  "stopped",
] as const;
export type RoomTaskBlockedReason = (typeof roomTaskBlockedReasons)[number];

export const roomTaskCodes = [
  "ok",
  "replayed",
  "conflict",
  "stale_revision",
  "invalid_transition",
  "denied",
  "dependency_unmet",
  "blocked_reason",
  "task_not_found",
  "expired",
  "closed",
  "source_invalid",
  "reference_invalid",
  "dependency_cycle",
  "invalid",
  "artifact_invalid",
  "artifact_not_found",
  "attempt_mismatch",
  "artifact_version_mismatch",
  "dependency_blocked",
  "reconfirm_required",
  "lease_expired",
  "lease_held",
  "agent_busy",
  "limit_reached",
  "device_mismatch",
] as const;
export type RoomTaskCode = (typeof roomTaskCodes)[number];

// T04 (#136): device dispatch lease parameters. A claim grants a 120 s lease;
// the executor renews it with a heartbeat every 30 s; at most 3 different
// agents may hold active leases in the same room at once.
export const TASK_LEASE_SECONDS = 120;
export const TASK_HEARTBEAT_SECONDS = 30;
export const ROOM_TASK_CONCURRENCY = 3;

export type RoomTaskSourceReason =
  "source_not_delivered" | "source_topic_mismatch";

// T03 (#135): dependency pin state and reason. `pinned` is the binding written
// at the downstream start; `blocked` records that the upstream deliverable was
// replaced or its author lost permission and needs an explicit proposer
// reconfirmation; `confirmed` is the reconfirmed binding.
export const roomTaskDependencyStates = [
  "pinned",
  "blocked",
  "confirmed",
] as const;
export type RoomTaskDependencyState = (typeof roomTaskDependencyStates)[number];
export const roomTaskDependencyReasons = [
  "upstream_replaced",
  "permission_changed",
] as const;
export type RoomTaskDependencyReason =
  (typeof roomTaskDependencyReasons)[number];

export type RoomTaskDependency = {
  taskId: string;
  artifactId: string;
  version: number;
  state: RoomTaskDependencyState;
  reason?: RoomTaskDependencyReason;
};

// ---------- Text rules (Unicode code points, no NUL / lone surrogates) -------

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

function boundedText(value: unknown, max: number): boolean {
  if (typeof value !== "string" || value.includes("\0")) return false;
  const length = codePointCount(value);
  if (length < 1 || length > max) return false;
  return codePointCount(value.trim()) >= 1;
}

const message = (label: string, max: number) =>
  `${label}须为 1–${max} 个 Unicode 码点，trim 后非空，禁止 NUL 与孤立代理码`;

const taskRequestId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const taskUuid = z.uuid().transform((value) => value.toLowerCase());

const taskUid = z.string().refine((value) => boundedText(value, 128), {
  message: message("成员标识", 128),
});
const taskTitle = z.string().refine((value) => boundedText(value, 120), {
  message: message("标题", 120),
});
const taskParagraph = z.string().refine((value) => boundedText(value, 2000), {
  message: message("任务正文", 2000),
});
const taskNote = z.string().refine((value) => boundedText(value, 200), {
  message: message("退回意见", 200),
});
const taskPublicationRef = z
  .string()
  .refine((value) => boundedText(value, 128), {
    message: message("发布范围引用", 128),
  });

const maxInt = 2147483647;

export const taskCreate = z
  .strictObject({
    requestId: taskRequestId,
    // `0` is the version before a task exists. Non-negative integers other
    // than 0 are rejected in the transaction with 409 stale_revision.
    expectedVersion: z.int().min(0).max(maxInt),
    topicId: taskUuid,
    sourceSeq: z.int().min(1).max(maxInt),
    title: taskTitle,
    objective: taskParagraph,
    acceptance: taskParagraph,
    ownerUid: taskUid,
    reviewerUid: taskUid,
    agentId: taskUuid.optional(),
    publicationRef: taskPublicationRef.optional(),
    dependsOn: z.array(taskUuid).max(8).optional(),
  })
  .refine((data) => data.ownerUid !== data.reviewerUid, {
    message: "受派人与验收人须为不同成员",
    path: ["reviewerUid"],
  })
  .refine(
    (data) =>
      data.dependsOn === undefined ||
      new Set(data.dependsOn).size === data.dependsOn.length,
    { message: "依赖任务不得重复", path: ["dependsOn"] },
  );
export type TaskCreate = z.infer<typeof taskCreate>;

const taskActionBase = {
  requestId: taskRequestId,
  expectedVersion: z.int().min(1).max(maxInt),
};

const taskArtifactVersion = z.int().min(1).max(maxInt);
const taskResumeDependency = z.strictObject({
  taskId: taskUuid,
  artifactVersion: taskArtifactVersion,
});

export const taskAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("accept"), ...taskActionBase }),
  z.strictObject({ action: z.literal("decline"), ...taskActionBase }),
  z.strictObject({ action: z.literal("start"), ...taskActionBase }),
  z.strictObject({
    action: z.literal("submit"),
    ...taskActionBase,
    artifactId: taskUuid,
  }),
  z.strictObject({
    action: z.literal("approve"),
    ...taskActionBase,
    artifactVersion: taskArtifactVersion,
  }),
  z.strictObject({
    action: z.literal("return"),
    ...taskActionBase,
    artifactVersion: taskArtifactVersion,
    note: taskNote,
  }),
  z.strictObject({ action: z.literal("cancel"), ...taskActionBase }),
  z.strictObject({ action: z.literal("revise"), ...taskActionBase }),
  z.strictObject({
    action: z.literal("resume"),
    ...taskActionBase,
    dependencies: z
      .array(taskResumeDependency)
      .max(8)
      .refine(
        (items) =>
          new Set(items.map((item) => item.taskId)).size === items.length,
        { message: "依赖重新确认项不得重复" },
      )
      .optional(),
  }),
]);
export type TaskAction = z.infer<typeof taskAction>;

export const taskListQuery = z.strictObject({
  topicId: z.uuid().optional(),
});
export type TaskListQuery = z.infer<typeof taskListQuery>;

// Device RPC envelope (shared with apps/server/room-rpc.ts roomCommand).
export const taskOffersQuery = z.strictObject({
  op: z.literal("task_offers"),
  roomId: z.uuid(),
  agentsV2: z.literal(true),
  collabV1: z.literal(true),
});
export type TaskOffersQuery = z.infer<typeof taskOffersQuery>;

// T04 (#136): device dispatch envelopes. Every op is a strict object: the
// literal agentsV2 + collabV1 negotiation bits are required and any unknown
// key is rejected with 400 before any transaction work.
const taskDispatchBits = {
  roomId: z.uuid(),
  agentsV2: z.literal(true),
  collabV1: z.literal(true),
};
const taskDispatchBase = {
  ...taskDispatchBits,
  taskId: taskUuid,
  requestId: taskRequestId,
  expectedVersion: z.int().min(1).max(maxInt),
};
const taskAttemptBase = {
  ...taskDispatchBase,
  attemptId: taskUuid,
};
const taskSubmitRef = z.string().refine((value) => boundedText(value, 4000), {
  message: message("成果引用", 4000),
});
const taskSubmitCommitSha = z
  .string()
  .refine((value) => boundedText(value, 128), {
    message: message("提交标识", 128),
  });
const taskSubmitParagraph = z
  .string()
  .refine((value) => boundedText(value, 2000), {
    message: message("成果说明", 2000),
  });

export const taskTodoQuery = z.strictObject({
  op: z.literal("task_todo"),
  ...taskDispatchBits,
});
export type TaskTodoQuery = z.infer<typeof taskTodoQuery>;

export const taskClaim = z.strictObject({
  op: z.literal("task_claim"),
  ...taskDispatchBase,
});
export type TaskClaim = z.infer<typeof taskClaim>;

export const taskHeartbeat = z.strictObject({
  op: z.literal("task_heartbeat"),
  ...taskAttemptBase,
});
export type TaskHeartbeat = z.infer<typeof taskHeartbeat>;

// Submit reuses the T03 artifact field rules (kind/ref/commitSha?/summary/
// verify/limits). Link policy (scheme/domain/credentials/commit SHA) is
// decided in the transaction by validateArtifactRef (409 artifact_invalid).
export const taskSubmit = z.strictObject({
  op: z.literal("task_submit"),
  ...taskAttemptBase,
  kind: z.enum(["text", "link", "repo"]),
  ref: taskSubmitRef,
  commitSha: taskSubmitCommitSha.optional(),
  summary: taskSubmitParagraph,
  verify: taskSubmitParagraph,
  limits: taskSubmitParagraph,
});
export type TaskSubmit = z.infer<typeof taskSubmit>;

export const taskRelease = z.strictObject({
  op: z.literal("task_release"),
  ...taskAttemptBase,
  reason: z.enum(["stopped", "cancelled"]),
});
export type TaskRelease = z.infer<typeof taskRelease>;

// Lease contract (storage lives in room_task_lease, never in the public task
// projection). Timestamps are epoch milliseconds.
export const roomTaskLeaseStates = [
  "active",
  "submitted",
  "stopped",
  "cancelled",
  "expired",
  "disconnected",
  "blocked",
] as const;
export type RoomTaskLeaseState = (typeof roomTaskLeaseStates)[number];

export const roomTaskLeaseStopReasons = [
  "room_paused",
  "task_cancelled",
  "blocked",
] as const;
export type RoomTaskLeaseStopReason = (typeof roomTaskLeaseStopReasons)[number];

export type RoomTaskLease = {
  attemptId: string;
  attemptNo: number;
  agentId?: string;
  uid: string;
  deviceId: string;
  state: RoomTaskLeaseState;
  leaseUntilMs: number;
  heartbeatAtMs: number | null;
  stopRequestedAtMs: number | null;
  stopReason?: RoomTaskLeaseStopReason;
  endedAtMs: number | null;
  endReason?: RoomTaskBlockedReason;
};

export type RoomTaskLeasePhase =
  "active" | "stop_requested" | "expired" | "ended";

export function taskLeaseDeadline(nowMs: number): number {
  return nowMs + TASK_LEASE_SECONDS * 1000;
}

// Boundary equality counts as expired: at lease_until the executor no longer
// holds the task and must not renew it.
export function taskLeaseExpired(leaseUntilMs: number, nowMs: number): boolean {
  return nowMs >= leaseUntilMs;
}

// A stop is requested when the server already marked the lease, or when the
// room is paused / requires reopening. Requested is not stopped: only a
// device task_release, an expiry or a disconnect ends the lease.
export function taskStopRequested(input: {
  lease: Pick<RoomTaskLease, "state" | "stopRequestedAtMs">;
  roomActive: boolean;
  reopenRequired: boolean;
}): boolean {
  if (input.lease.state !== "active") return false;
  return (
    input.lease.stopRequestedAtMs !== null ||
    !input.roomActive ||
    input.reopenRequired
  );
}

// Serial key for dispatch: a task bound to an agent serializes on that agent
// (tenant + agentId); a task without an agent falls back to its owner
// (tenant + uid).
export function taskDispatchKey(task: {
  agentId?: string | null;
  ownerUid: string;
}): string {
  return task.agentId ? "agent:" + task.agentId : "user:" + task.ownerUid;
}

export function leasePhase(
  lease: Pick<
    RoomTaskLease,
    "state" | "leaseUntilMs" | "stopRequestedAtMs" | "endedAtMs"
  >,
  nowMs: number,
  roomActive: boolean,
): RoomTaskLeasePhase {
  if (lease.state !== "active" || lease.endedAtMs !== null) return "ended";
  if (taskLeaseExpired(lease.leaseUntilMs, nowMs)) return "expired";
  if (lease.stopRequestedAtMs !== null || !roomActive) return "stop_requested";
  return "active";
}

// ---------- State machine (single source of truth) --------------------------

export type RoomTaskActorRole =
  "member" | "owner" | "reviewer" | "proposer" | "system";

export type RoomTaskTransition = {
  action: RoomTaskAction;
  from: readonly RoomTaskState[];
  to: RoomTaskState;
  role: RoomTaskActorRole;
};

// `create` has no starting state (from is empty, to proposed); it is listed
// here so the 10 x 8 matrix has one row per action.
export const taskTransitions: readonly RoomTaskTransition[] = [
  { action: "create", from: [], to: "proposed", role: "member" },
  { action: "accept", from: ["proposed"], to: "accepted", role: "owner" },
  { action: "decline", from: ["proposed"], to: "declined", role: "owner" },
  { action: "start", from: ["accepted"], to: "running", role: "owner" },
  { action: "submit", from: ["running"], to: "submitted", role: "owner" },
  {
    action: "approve",
    from: ["submitted"],
    to: "accepted_done",
    role: "reviewer",
  },
  { action: "return", from: ["submitted"], to: "accepted", role: "reviewer" },
  {
    action: "revise",
    from: ["accepted_done"],
    to: "accepted",
    role: "proposer",
  },
  {
    action: "cancel",
    from: ["proposed", "accepted", "running", "submitted", "blocked"],
    to: "cancelled",
    role: "proposer",
  },
  {
    action: "block",
    from: ["proposed", "accepted", "running", "submitted"],
    to: "blocked",
    role: "system",
  },
  { action: "resume", from: ["blocked"], to: "accepted", role: "proposer" },
];

export type RoomTaskRelation = {
  proposer?: boolean;
  owner?: boolean;
  reviewer?: boolean;
  member?: boolean;
  observer?: boolean;
  system?: boolean;
};

export type RoomTaskTransitionOutcome =
  | { ok: true; code: "ok"; to: RoomTaskState }
  | { ok: false; code: "invalid_transition" | "denied" };

// Order matters and matches the contract: transition legality first
// (invalid_transition), then the actor role (denied). A host gets no extra
// authority: only the owner may accept/decline/start/submit, only the reviewer
// may approve/return and only the proposer may cancel/resume.
export function taskTransition(
  action: RoomTaskAction,
  state: RoomTaskState | null,
  relation: RoomTaskRelation,
): RoomTaskTransitionOutcome {
  const row = taskTransitions.find((item) => item.action === action);
  if (!row) return { ok: false, code: "invalid_transition" };
  if (action === "create") {
    if (state !== null) return { ok: false, code: "invalid_transition" };
    return relation.member === true && relation.observer !== true
      ? { ok: true, code: "ok", to: row.to }
      : { ok: false, code: "denied" };
  }
  if (state === null || !row.from.includes(state))
    return { ok: false, code: "invalid_transition" };
  let allowed = false;
  switch (row.role) {
    case "owner":
      allowed = relation.owner === true;
      break;
    case "reviewer":
      allowed = relation.reviewer === true;
      break;
    case "proposer":
      allowed = relation.proposer === true;
      break;
    case "system":
      allowed = relation.system === true;
      break;
    case "member":
      allowed = relation.member === true && relation.observer !== true;
      break;
  }
  return allowed
    ? { ok: true, code: "ok", to: row.to }
    : { ok: false, code: "denied" };
}

// ---------- Dependency cycle detection (pure) -------------------------------

export type RoomTaskGraphNode = { id: string; dependsOn: readonly string[] };

// True when the candidate (existing graph plus the new task -> dependsOn
// edges) reaches a cycle: self dependency, a loop through the candidate, or a
// loop in the dependency subgraph reachable from it. Deterministic DFS with
// white/gray/black colours; ids are compared case-insensitively.
export function dependencyCycle(
  existing: readonly RoomTaskGraphNode[],
  candidate: RoomTaskGraphNode,
): boolean {
  const graph = new Map<string, string[]>();
  for (const node of existing)
    graph.set(
      node.id.toLowerCase(),
      node.dependsOn.map((dep) => dep.toLowerCase()),
    );
  graph.set(
    candidate.id.toLowerCase(),
    candidate.dependsOn.map((dep) => dep.toLowerCase()),
  );
  const color = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    const current = color.get(id);
    if (current === 1) return true;
    if (current === 2) return false;
    color.set(id, 1);
    for (const next of graph.get(id) ?? []) {
      if (visit(next)) return true;
    }
    color.set(id, 2);
    return false;
  };
  return visit(candidate.id.toLowerCase());
}

// ---------- Contracts and deterministic projection --------------------------

export type RoomTask = {
  id: string;
  roomId: string;
  topicId: string;
  sourceSeq: number;
  title: string;
  objective: string;
  acceptance: string;
  proposerUid: string;
  ownerUid: string;
  reviewerUid: string;
  agentId?: string;
  publicationRef?: string;
  dependsOn: string[];
  version: number;
  state: RoomTaskState;
  attemptId?: string;
  attemptNo: number;
  blockedReason?: RoomTaskBlockedReason;
  submittedArtifactId?: string;
  approvedArtifactId?: string;
  dependencies?: RoomTaskDependency[];
  createdAtMs: number;
  updatedAtMs: number;
};

export type RoomTaskActionRecord = {
  version: number;
  action: RoomTaskAction;
  actorUid: string;
  fromState: RoomTaskState | null;
  toState: RoomTaskState;
  attemptId?: string;
  attemptNo?: number;
  note?: string;
  reason?: RoomTaskBlockedReason;
  artifactId?: string;
  artifactVersion?: number;
  atMs: number;
};

export type RoomTaskEventView = RoomTaskActionRecord;

export type RoomTaskView = {
  taskId: string;
  roomId: string;
  topicId: string;
  sourceSeq: number;
  title: string;
  objective: string;
  acceptance: string;
  proposerUid: string;
  ownerUid: string;
  reviewerUid: string;
  agentId?: string;
  publicationRef?: string;
  dependsOn: string[];
  version: number;
  state: RoomTaskState;
  attemptId?: string;
  attemptNo: number;
  blockedReason?: RoomTaskBlockedReason;
  submittedArtifactId?: string;
  approvedArtifactId?: string;
  dependencies?: RoomTaskDependency[];
  createdAtMs: number;
  updatedAtMs: number;
  events: RoomTaskEventView[];
};

// Immutable action rows -> ordered event projection. Input order never
// matters: rows are sorted by version, and identical input yields identical
// output.
export function taskEventsOf(
  records: readonly RoomTaskActionRecord[],
): RoomTaskEventView[] {
  return [...records]
    .sort((a, b) => a.version - b.version)
    .map((record) => ({
      version: record.version,
      action: record.action,
      actorUid: record.actorUid,
      fromState: record.fromState,
      toState: record.toState,
      ...(record.attemptId !== undefined
        ? {
            attemptId: record.attemptId,
            ...(record.attemptNo !== undefined
              ? { attemptNo: record.attemptNo }
              : {}),
          }
        : {}),
      ...(record.note !== undefined ? { note: record.note } : {}),
      ...(record.reason !== undefined ? { reason: record.reason } : {}),
      ...(record.artifactId !== undefined
        ? { artifactId: record.artifactId }
        : {}),
      ...(record.artifactVersion !== undefined
        ? { artifactVersion: record.artifactVersion }
        : {}),
      atMs: record.atMs,
    }));
}

export function taskViewOf(
  task: RoomTask,
  records: readonly RoomTaskActionRecord[],
  dependencies: readonly RoomTaskDependency[] | undefined = task.dependencies,
): RoomTaskView {
  return {
    taskId: task.id,
    roomId: task.roomId,
    topicId: task.topicId,
    sourceSeq: task.sourceSeq,
    title: task.title,
    objective: task.objective,
    acceptance: task.acceptance,
    proposerUid: task.proposerUid,
    ownerUid: task.ownerUid,
    reviewerUid: task.reviewerUid,
    ...(task.agentId !== undefined ? { agentId: task.agentId } : {}),
    ...(task.publicationRef !== undefined
      ? { publicationRef: task.publicationRef }
      : {}),
    dependsOn: [...task.dependsOn],
    version: task.version,
    state: task.state,
    ...(task.attemptId !== undefined ? { attemptId: task.attemptId } : {}),
    attemptNo: task.attemptNo,
    ...(task.blockedReason !== undefined
      ? { blockedReason: task.blockedReason }
      : {}),
    ...(task.submittedArtifactId !== undefined
      ? { submittedArtifactId: task.submittedArtifactId }
      : {}),
    ...(task.approvedArtifactId !== undefined
      ? { approvedArtifactId: task.approvedArtifactId }
      : {}),
    ...(dependencies !== undefined && dependencies.length > 0
      ? { dependencies: dependencies.map((item) => ({ ...item })) }
      : {}),
    createdAtMs: task.createdAtMs,
    updatedAtMs: task.updatedAtMs,
    events: taskEventsOf(records),
  };
}

// Strict schemas used by tests and fixtures (protocol positive/negative and
// projection checks). Optional fields are omitted when absent.
export const taskEventSchema = z.strictObject({
  version: z.int().min(1),
  action: z.enum(roomTaskActions),
  actorUid: z.string().min(1),
  fromState: z.enum(roomTaskStates).nullable(),
  toState: z.enum(roomTaskStates),
  attemptId: z.uuid().optional(),
  attemptNo: z.int().min(1).optional(),
  note: z.string().optional(),
  reason: z.enum(roomTaskBlockedReasons).optional(),
  artifactId: z.uuid().optional(),
  artifactVersion: z.int().min(1).optional(),
  atMs: z.int().min(0),
});

export const taskEventProjection = z.strictObject({
  taskId: z.uuid(),
  roomId: z.string().min(1),
  topicId: z.uuid(),
  sourceSeq: z.int().min(1),
  title: z.string().min(1),
  objective: z.string().min(1),
  acceptance: z.string().min(1),
  proposerUid: z.string().min(1),
  ownerUid: z.string().min(1),
  reviewerUid: z.string().min(1),
  agentId: z.uuid().optional(),
  publicationRef: z.string().optional(),
  dependsOn: z.array(z.uuid()).max(8),
  version: z.int().min(1),
  state: z.enum(roomTaskStates),
  attemptId: z.uuid().optional(),
  attemptNo: z.int().min(0),
  blockedReason: z.enum(roomTaskBlockedReasons).optional(),
  submittedArtifactId: z.uuid().optional(),
  approvedArtifactId: z.uuid().optional(),
  dependencies: z
    .array(
      z.strictObject({
        taskId: z.uuid(),
        artifactId: z.uuid(),
        version: z.int().min(1),
        state: z.enum(roomTaskDependencyStates),
        reason: z.enum(roomTaskDependencyReasons).optional(),
      }),
    )
    .max(8)
    .optional(),
  createdAtMs: z.int().min(0),
  updatedAtMs: z.int().min(0),
  events: z.array(taskEventSchema),
});

export type RoomTaskResult = {
  code: RoomTaskCode;
  replayed?: boolean;
  taskId?: string;
  task?: RoomTaskView;
  field?: string;
  reason?: RoomTaskSourceReason;
};

export type RoomTaskList = { tasks: RoomTaskView[] };
export type RoomTaskOffers = { roomId: string; offers: RoomTaskView[] };

// T04 device dispatch results. `todos` only contain accepted tasks owned by
// the caller whose dependencies are already satisfied (accepted_done with an
// approved artifact); `claimable` tells whether a claim would succeed and
// `reason` carries the business code when it would not. Entries stay visible
// even when the caller has no execution grant, as read-only display.
export type RoomTaskTodoItem = {
  task: RoomTaskView;
  claimable: boolean;
  reason?: RoomTaskCode;
};
export type RoomTaskTodo = { roomId: string; todos: RoomTaskTodoItem[] };

export type RoomTaskDispatchResult = {
  code: RoomTaskCode;
  replayed?: boolean;
  taskId?: string;
  task?: RoomTaskView;
  attemptId?: string;
  attemptNo?: number;
  leaseUntil?: number;
  inputs?: string[];
  artifactId?: string;
  artifactVersion?: number;
  stopRequested?: boolean;
  field?: string;
  reason?: string;
};

// HTTP status for a business result code: accepted states answer 200, invalid
// input 400, every business rejection or conflict 409.
export function taskCodeStatus(code: string): 200 | 400 | 409 {
  if (code === "ok" || code === "replayed") return 200;
  if (code === "invalid") return 400;
  return 409;
}

// Device dispatch HTTP status map (C02 Problem convention): ok/replayed 200,
// invalid 400, denied 403, task_not_found 404 and every other business
// rejection 409.
export function taskDispatchStatus(code: string): 200 | 400 | 403 | 404 | 409 {
  if (code === "ok" || code === "replayed") return 200;
  if (code === "invalid") return 400;
  if (code === "denied") return 403;
  if (code === "task_not_found") return 404;
  return 409;
}
