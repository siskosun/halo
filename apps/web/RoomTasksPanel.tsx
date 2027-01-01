import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { go, newId } from "./client.ts";
import {
  poll,
  roomRead,
  type Member,
  type Room,
  type RoomEvent,
  type TopicView,
} from "./roomTimeline.ts";

// T05 (#137): 网页任务面板。只读 T01/T03 已合入的 6 条 /rooms/:id/tasks* 路由，
// 不新增后端、RPC、迁移或开关；所有按钮只改变任务状态与交付记录，不启动本机
// 或他人的执行、工具或模型调用。设备调度（T04）字段不读取、不展示、不伪造；
// 测试用隔离库里的合成成员/任务/成果驱动真实服务端与真实浏览器。

const cp = (value: string) => Array.from(value).length;
const cut = (value: string, max: number) => {
  const list = Array.from(value);
  return list.length > max ? list.slice(0, max).join("") : value;
};
const deadline = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
const roles: Record<string, string> = {
  host: "房主",
  member: "成员",
  observer: "旁听",
};
const roleOf = (m: Member) => m.role ?? (m.slot === "A" ? "host" : "member");
const commitPattern = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;

export type RoomTaskEventView = {
  version: number;
  action: string;
  actorUid: string;
  fromState: string | null;
  toState: string;
  attemptId?: string;
  attemptNo?: number;
  note?: string;
  reason?: string;
  artifactId?: string;
  artifactVersion?: number;
  atMs: number;
};
export type RoomTaskDependencyView = {
  taskId: string;
  artifactId: string;
  version: number;
  state: string;
  reason?: string;
};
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
  state: string;
  attemptId?: string;
  attemptNo: number;
  blockedReason?: string;
  submittedArtifactId?: string;
  approvedArtifactId?: string;
  dependencies?: RoomTaskDependencyView[];
  createdAtMs: number;
  updatedAtMs: number;
  events: RoomTaskEventView[];
};
export type ArtifactHandoff = {
  ref: string;
  commitSha?: string;
  summary: string;
  verify: string;
  limits: string;
};
export type RoomArtifactView = {
  artifactId: string;
  version: number;
  kind: string;
  attemptId: string;
  authorUid: string;
  createdAtMs: number;
  current: boolean;
  approved: boolean;
  verification: string;
  handoff?: ArtifactHandoff;
};
export type TaskPick = {
  topicId: string;
  sourceSeq: number;
  text: string;
  nonce: number;
};

// ---------- 导出契约（纯函数与固定文案；供界面、测试与文档共用） ----------

export const taskUiText = {
  empty: "暂无任务：可在消息旁点『转任务』创建",
  staticNote:
    "这里的按钮只更新任务状态与交付记录，不会启动本机或他人的执行、工具或模型调用。",
  pickFirst: "请先从一条已投递消息选择『转任务』",
  versionUnclear: "无法确认当前提交版本，已重新读取，请稍后重试",
  sourceMissing: "原消息不在当前可见范围（可能在更早的公开记录中或无权查看）",
  artifactGone: "任务或成果不存在、已移除或无权查看",
  needArtifact: "请先保存交付版本",
  noAttempt: "当前没有进行中的执行记录",
  verification: "作者自述（服务未抓取或校验外部链接）",
  externalNote: "外部链接：作者自述，服务不抓取、不校验、不代理",
  ownerReviewerConflict: "受派人与验收人须为不同成员",
  readOnlyObserver: "旁听只读：不能改变任务状态。",
  readOnlyEnded: "房间已结束，只读。",
  createdNotice: (ownerUid: string) =>
    `已创建任务，尚待 ${ownerUid} 本人确认接单`,
  proposedBanner: (ownerUid: string) =>
    `已创建，尚待 ${ownerUid} 本人确认接单（房主不能代接；不会自动启动本机或他人执行、工具或模型）`,
} as const;

export const taskGroupOrder = [
  "waiting",
  "running",
  "reviewing",
  "blocked",
  "done",
] as const;
export type TaskGroup = (typeof taskGroupOrder)[number];
export const taskGroupLabels: Record<TaskGroup, string> = {
  waiting: "等待",
  running: "执行中",
  reviewing: "待验收",
  blocked: "阻塞",
  done: "已完成",
};
const stateGroups: Record<string, TaskGroup> = {
  proposed: "waiting",
  accepted: "waiting",
  running: "running",
  submitted: "reviewing",
  blocked: "blocked",
  accepted_done: "done",
  declined: "done",
  cancelled: "done",
};
// 8 个状态映射到 5 组；未知（未来新增）状态归入只读的「已完成」组且不提供动作。
export function taskGroupOf(state: string): TaskGroup {
  return stateGroups[state] ?? "done";
}

export const taskStateLabels: Record<string, string> = {
  proposed: "等待受派人本人接单",
  accepted: "已接单，待开工",
  running: "执行中",
  submitted: "待验收",
  blocked: "已阻塞",
  accepted_done: "已验收",
  declined: "已拒绝",
  cancelled: "已取消",
};

export const taskBlockedReasonLabels: Record<string, string> = {
  dependency: "依赖任务被拒绝或取消",
  revoked: "受派人或验收人已失效",
  artifact_changed: "上游成果已被替换，需重新确认",
  permission_changed: "成果作者权限已变化",
};

export const taskDependencyStateLabels: Record<string, string> = {
  pinned: "已固定",
  blocked: "已失效",
  confirmed: "已重确认",
};

export const taskActionLabels: Record<string, string> = {
  create: "创建",
  accept: "接单",
  decline: "拒绝",
  start: "开始执行",
  submit: "提交交付",
  approve: "验收",
  return: "退回",
  cancel: "取消",
  block: "系统阻塞",
  revise: "重新打开",
  resume: "重新确认",
};

export const artifactKindLabels: Record<string, string> = {
  text: "纯文本",
  link: "链接",
  repo: "代码提交",
};

export type TaskUiAction =
  | "accept"
  | "decline"
  | "start"
  | "cancel"
  | "new_artifact"
  | "submit"
  | "approve"
  | "return";
export type TaskActionContext = { observer?: boolean; ended?: boolean };

// 操作矩阵：只按任务角色（发起人/受派人/验收人本人）给按钮；host 不因身份多出
// 任何代行按钮；旁听与已结束房间只读。服务端仍是唯一权威。
export function taskActionsFor(
  task: Pick<
    RoomTaskView,
    "state" | "ownerUid" | "reviewerUid" | "proposerUid"
  >,
  uid: string,
  ctx: TaskActionContext = {},
): TaskUiAction[] {
  if (ctx.observer || ctx.ended) return [];
  const out: TaskUiAction[] = [];
  const owner = task.ownerUid === uid;
  const reviewer = task.reviewerUid === uid;
  const proposer = task.proposerUid === uid;
  switch (task.state) {
    case "proposed":
      if (owner) out.push("accept", "decline");
      if (proposer) out.push("cancel");
      break;
    case "accepted":
      if (owner) out.push("start");
      if (proposer) out.push("cancel");
      break;
    case "running":
      if (owner) out.push("new_artifact", "submit");
      if (proposer) out.push("cancel");
      break;
    case "submitted":
      if (reviewer) out.push("approve", "return");
      if (proposer) out.push("cancel");
      break;
    case "blocked":
      if (proposer) out.push("cancel");
      break;
    default:
      break;
  }
  return out;
}

export const taskErrorMessages: Record<string, string> = {
  ok: "已处理。",
  replayed: "已处理（重放原结果）。",
  invalid: "内容不符合要求，请核对字数与格式。",
  conflict: "请求编号冲突或同编号载荷不一致，请核对后重试。",
  stale_revision: "任务已被更新，已重新读取；请核对后重新提交，输入已保留",
  invalid_transition: "任务当前状态不允许该操作，已重新读取，请核对后重试。",
  denied: "没有此操作权限，只有对应本人可以执行（房主不能代行）",
  dependency_unmet: "依赖任务尚未验收完成，暂不能开始",
  blocked_reason: "阻塞原因尚未解除，请先核对依赖与成员状态",
  task_not_found: "任务不存在、已移除或无权查看",
  expired: "房间已过期，无法继续操作",
  closed: "房间已暂停、已结束或需要重新开房",
  source_invalid: "来源消息无效：请选择本话题已投递的公开消息",
  reference_invalid: "成员、Agent、话题或依赖引用无效，请核对后重试",
  dependency_cycle: "依赖关系形成循环，无法创建任务",
  artifact_invalid: "交付引用不符合要求",
  artifact_not_found: "成果不存在、已移除或不是本任务的最新交付版本",
  attempt_mismatch: "当前执行记录已变化，已重新读取，请核对后重试",
  artifact_version_mismatch:
    "该版本不是当前提交版本，已重新读取，请核对后验收/退回",
  dependency_blocked: "依赖的上游成果不可用或作者已失效，需发起人重新确认",
  reconfirm_required: "依赖已失效，需发起人重新确认后才能继续",
};
export const taskGenericError = "操作未完成，请核对任务状态后重试。";

export function artifactRefErrorText(field: string, reason: string): string {
  if (reason === "commit_invalid")
    return "代码提交须为 40 或 64 位十六进制提交标识（不接受短 SHA、分支或标签）";
  if (reason === "text_invalid")
    return field === "commitSha"
      ? "提交标识无效，请核对后重试"
      : "引用内容无效：需为 1–4000 个非空字符，不含控制字符";
  if (reason === "local_path")
    return "不接受本地路径或本机文件地址，请填写可分享的引用";
  if (reason === "scheme_not_allowed")
    return "只接受 https 链接，其他协议已被拒绝";
  if (reason === "credentials")
    return "链接疑似包含账号、口令或令牌等凭据，已拒绝";
  if (reason === "domain_not_allowed")
    return "该链接的域名不在允许列表中，已拒绝";
  return "交付引用不符合要求，请核对后重试。";
}

export type TaskErrorDetail = {
  reason?: string;
  field?: string;
  version?: number;
};

// 统一中文错误文案；未知（包括未来 T04 设备侧新增）结果码一律走通用分支。
export function taskErrorText(code: string, detail?: TaskErrorDetail): string {
  if (code === "stale_revision") {
    return typeof detail?.version === "number"
      ? `任务已被更新（现为第 ${detail.version} 版），已重新读取；请核对后重新提交，输入已保留`
      : "任务已被更新，已重新读取；请核对后重新提交，输入已保留";
  }
  if (code === "source_invalid") {
    if (detail?.reason === "source_topic_mismatch")
      return "来源消息不属于当前话题，请回到该消息所在话题重新转任务";
    if (detail?.reason === "source_not_delivered")
      return "来源消息尚未投递确认，暂不可转任务";
    return taskErrorMessages.source_invalid;
  }
  if (code === "reference_invalid") {
    const field = detail?.field ?? "";
    if (field === "ownerUid") return "受派人已不是本房有效成员，请重新选择";
    if (field === "reviewerUid") return "验收人已不是本房有效成员，请重新选择";
    if (field === "agentId")
      return "所选 Agent 不是受派人本人在本房的有效绑定，请重新选择";
    if (field === "dependsOn") return "依赖任务不存在或不在本房，请重新选择";
    if (field === "topicId") return "话题已失效，请重新选择话题";
    return taskErrorMessages.reference_invalid;
  }
  if (code === "artifact_invalid" && detail?.reason)
    return artifactRefErrorText(detail.field ?? "ref", detail.reason);
  return taskErrorMessages[code] ?? taskGenericError;
}

// 外链渲染判定：只有服务端已返回 handoff、kind 为 link/repo 且 ref 为 https 时
// 才渲染可点击外链；其余一律纯文本，不自动识别 URL。
export function handoffLinkHref(
  kind: string,
  handoff?: { ref?: string } | undefined,
): string | undefined {
  if (!handoff || typeof handoff.ref !== "string") return undefined;
  if (kind !== "link" && kind !== "repo") return undefined;
  if (!/^https:\/\//.test(handoff.ref)) return undefined;
  return handoff.ref;
}

// 当前提交版本只能由「最后一条 submit 事件的 artifactVersion」与
// 「submittedArtifactId 在成果缓存中的 current 项」交叉核对得出；任何一环缺失
// 都不猜、不默认第 1 版。
export function resolveSubmittedVersion(
  task: Pick<RoomTaskView, "state" | "submittedArtifactId" | "events">,
  artifacts?: readonly RoomArtifactView[],
): number | undefined {
  if (task.state !== "submitted") return undefined;
  let submit: RoomTaskEventView | undefined;
  for (let index = task.events.length - 1; index >= 0; index--) {
    if (task.events[index].action === "submit") {
      submit = task.events[index];
      break;
    }
  }
  if (
    !submit ||
    typeof submit.artifactVersion !== "number" ||
    submit.artifactVersion < 1 ||
    typeof submit.artifactId !== "string"
  )
    return undefined;
  if (
    !task.submittedArtifactId ||
    submit.artifactId !== task.submittedArtifactId
  )
    return undefined;
  if (!artifacts) return undefined;
  const hit = artifacts.find(
    (item) => item.artifactId === task.submittedArtifactId,
  );
  if (!hit || !hit.current || hit.version !== submit.artifactVersion)
    return undefined;
  return hit.version;
}

// 待提交成果只来自服务端返回或列表：优先当前 attempt 下 current=true 的最高版本；
// 否则同 attempt 列表里的最高版本；最后才用本次会话刚保存成功的返回值。
export function taskSubmitArtifactId(
  task: Pick<RoomTaskView, "state" | "attemptId">,
  artifacts: readonly RoomArtifactView[] | undefined,
  latest?: { artifactId: string; version: number; attemptId?: string },
): { artifactId: string; version: number } | undefined {
  if (task.state !== "running" || !task.attemptId) return undefined;
  const own = (artifacts ?? [])
    .filter((item) => item.attemptId === task.attemptId)
    .sort((a, b) => b.version - a.version);
  const chosen = own.find((item) => item.current) ?? own[0];
  if (chosen) return { artifactId: chosen.artifactId, version: chosen.version };
  if (
    latest &&
    latest.artifactId &&
    (latest.attemptId === undefined || latest.attemptId === task.attemptId)
  )
    return { artifactId: latest.artifactId, version: latest.version };
  return undefined;
}

export type TaskDraft = {
  topicId?: string;
  sourceSeq?: number;
  title: string;
  objective: string;
  acceptance: string;
  ownerUid: string;
  reviewerUid: string;
  agentId: string;
  dependsOn: readonly string[];
};
export type TaskCreatePayload = {
  requestId: string;
  expectedVersion: 0;
  topicId: string;
  sourceSeq: number;
  title: string;
  objective: string;
  acceptance: string;
  ownerUid: string;
  reviewerUid: string;
  agentId?: string;
  dependsOn?: string[];
};
export type TaskDraftOutcome =
  { ok: true; payload: TaskCreatePayload } | { ok: false; problem: string };

export const taskTitleMax = 120;
export function suggestTaskTitle(objective: string): string {
  const line =
    objective
      .split(/\r?\n/)
      .find((row) => row.trim())
      ?.trim() ?? "";
  return cut(line, taskTitleMax);
}

// 把转任务表单草稿转成严格 taskCreate 载荷（expectedVersion 固定 0；未知键不产出）。
export function taskDraftPayload(
  draft: TaskDraft,
  requestId: string,
): TaskDraftOutcome {
  const topicId = (draft.topicId ?? "").trim();
  const sourceSeq = draft.sourceSeq;
  if (
    !topicId ||
    typeof sourceSeq !== "number" ||
    !Number.isInteger(sourceSeq) ||
    sourceSeq < 1
  )
    return { ok: false, problem: taskUiText.pickFirst };
  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      topicId,
    )
  )
    return { ok: false, problem: "话题引用无效，请重新选择话题" };
  const objective = draft.objective.trim();
  const acceptance = draft.acceptance.trim();
  if (!objective) return { ok: false, problem: "请填写目标" };
  if (cp(objective) > 2000)
    return { ok: false, problem: "目标须为 1–2000 个字符" };
  if (!acceptance) return { ok: false, problem: "请填写验收条件" };
  if (cp(acceptance) > 2000)
    return { ok: false, problem: "验收条件须为 1–2000 个字符" };
  const title =
    draft.title.trim() ||
    suggestTaskTitle(objective) ||
    cut(objective, taskTitleMax);
  if (!title) return { ok: false, problem: "请填写标题" };
  if (cp(title) > 120) return { ok: false, problem: "标题须为 1–120 个字符" };
  const ownerUid = draft.ownerUid.trim();
  const reviewerUid = draft.reviewerUid.trim();
  if (!ownerUid) return { ok: false, problem: "请选择受派人" };
  if (!reviewerUid) return { ok: false, problem: "请选择验收人" };
  if (ownerUid === reviewerUid)
    return { ok: false, problem: taskUiText.ownerReviewerConflict };
  const dependsOn = [
    ...new Set(
      draft.dependsOn
        .filter((item): item is string => typeof item === "string")
        .map((item) => item.trim())
        .filter((item) => item.length > 0),
    ),
  ].slice(0, 8);
  const agentId = draft.agentId.trim();
  return {
    ok: true,
    payload: {
      requestId,
      expectedVersion: 0,
      topicId,
      sourceSeq,
      title,
      objective,
      acceptance,
      ownerUid,
      reviewerUid,
      ...(agentId ? { agentId } : {}),
      ...(dependsOn.length ? { dependsOn } : {}),
    },
  };
}

// ---------- 响应规范化（只接受形状正确的字段，不补造） ----------

function asTaskEvent(value: unknown): RoomTaskEventView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.version !== "number" ||
    typeof raw.action !== "string" ||
    typeof raw.actorUid !== "string" ||
    typeof raw.toState !== "string"
  )
    return undefined;
  return {
    version: raw.version,
    action: raw.action,
    actorUid: raw.actorUid,
    fromState: typeof raw.fromState === "string" ? raw.fromState : null,
    toState: raw.toState,
    ...(typeof raw.attemptId === "string" ? { attemptId: raw.attemptId } : {}),
    ...(typeof raw.attemptNo === "number" ? { attemptNo: raw.attemptNo } : {}),
    ...(typeof raw.note === "string" ? { note: raw.note } : {}),
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
    ...(typeof raw.artifactId === "string"
      ? { artifactId: raw.artifactId }
      : {}),
    ...(typeof raw.artifactVersion === "number"
      ? { artifactVersion: raw.artifactVersion }
      : {}),
    atMs: typeof raw.atMs === "number" ? raw.atMs : 0,
  };
}

function asDependency(value: unknown): RoomTaskDependencyView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.taskId !== "string" ||
    typeof raw.artifactId !== "string" ||
    typeof raw.version !== "number" ||
    typeof raw.state !== "string"
  )
    return undefined;
  return {
    taskId: raw.taskId,
    artifactId: raw.artifactId,
    version: raw.version,
    state: raw.state,
    ...(typeof raw.reason === "string" ? { reason: raw.reason } : {}),
  };
}

function asTask(value: unknown): RoomTaskView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.taskId !== "string" ||
    typeof raw.topicId !== "string" ||
    typeof raw.sourceSeq !== "number" ||
    typeof raw.title !== "string" ||
    typeof raw.objective !== "string" ||
    typeof raw.acceptance !== "string" ||
    typeof raw.proposerUid !== "string" ||
    typeof raw.ownerUid !== "string" ||
    typeof raw.reviewerUid !== "string" ||
    typeof raw.version !== "number" ||
    typeof raw.state !== "string" ||
    typeof raw.updatedAtMs !== "number" ||
    !Array.isArray(raw.events)
  )
    return undefined;
  return {
    taskId: raw.taskId,
    roomId: typeof raw.roomId === "string" ? raw.roomId : "",
    topicId: raw.topicId,
    sourceSeq: raw.sourceSeq,
    title: raw.title,
    objective: raw.objective,
    acceptance: raw.acceptance,
    proposerUid: raw.proposerUid,
    ownerUid: raw.ownerUid,
    reviewerUid: raw.reviewerUid,
    ...(typeof raw.agentId === "string" ? { agentId: raw.agentId } : {}),
    ...(typeof raw.publicationRef === "string"
      ? { publicationRef: raw.publicationRef }
      : {}),
    dependsOn: Array.isArray(raw.dependsOn)
      ? raw.dependsOn.filter((item): item is string => typeof item === "string")
      : [],
    version: raw.version,
    state: raw.state,
    ...(typeof raw.attemptId === "string" ? { attemptId: raw.attemptId } : {}),
    attemptNo: typeof raw.attemptNo === "number" ? raw.attemptNo : 0,
    ...(typeof raw.blockedReason === "string"
      ? { blockedReason: raw.blockedReason }
      : {}),
    ...(typeof raw.submittedArtifactId === "string"
      ? { submittedArtifactId: raw.submittedArtifactId }
      : {}),
    ...(typeof raw.approvedArtifactId === "string"
      ? { approvedArtifactId: raw.approvedArtifactId }
      : {}),
    ...(Array.isArray(raw.dependencies)
      ? {
          dependencies: raw.dependencies
            .map(asDependency)
            .filter((item): item is RoomTaskDependencyView => !!item),
        }
      : {}),
    createdAtMs: typeof raw.createdAtMs === "number" ? raw.createdAtMs : 0,
    updatedAtMs: raw.updatedAtMs,
    events: raw.events
      .map(asTaskEvent)
      .filter((item): item is RoomTaskEventView => !!item),
  };
}

function asTaskList(value: unknown): RoomTaskView[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map(asTask).filter((item): item is RoomTaskView => !!item);
}

function asHandoff(value: unknown): ArtifactHandoff | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.ref !== "string" ||
    typeof raw.summary !== "string" ||
    typeof raw.verify !== "string" ||
    typeof raw.limits !== "string"
  )
    return undefined;
  return {
    ref: raw.ref,
    ...(typeof raw.commitSha === "string" ? { commitSha: raw.commitSha } : {}),
    summary: raw.summary,
    verify: raw.verify,
    limits: raw.limits,
  };
}

function asArtifact(value: unknown): RoomArtifactView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.artifactId !== "string" ||
    typeof raw.version !== "number" ||
    typeof raw.kind !== "string" ||
    typeof raw.attemptId !== "string" ||
    typeof raw.authorUid !== "string" ||
    typeof raw.createdAtMs !== "number" ||
    typeof raw.current !== "boolean" ||
    typeof raw.approved !== "boolean"
  )
    return undefined;
  return {
    artifactId: raw.artifactId,
    version: raw.version,
    kind: raw.kind,
    attemptId: raw.attemptId,
    authorUid: raw.authorUid,
    createdAtMs: raw.createdAtMs,
    current: raw.current,
    approved: raw.approved,
    verification: "author_attested",
    ...(raw.handoff ? { handoff: asHandoff(raw.handoff) } : {}),
  };
}

function asArtifactList(value: unknown): RoomArtifactView[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .map(asArtifact)
    .filter((item): item is RoomArtifactView => !!item)
    .sort((a, b) => a.version - b.version);
}

const artifactKey = (task: RoomTaskView) =>
  [
    task.taskId,
    task.version,
    task.submittedArtifactId ?? "",
    task.approvedArtifactId ?? "",
    task.attemptId ?? "",
    task.state,
  ].join("|");

type ArtifactEntry = {
  key: string;
  state: "loading" | "ready" | "error";
  list?: RoomArtifactView[];
};

type CreateDraft = {
  title: string;
  objective: string;
  acceptance: string;
  ownerUid: string;
  reviewerUid: string;
  agentId: string;
  dependsOn: string[];
};
const emptyCreateDraft = (): CreateDraft => ({
  title: "",
  objective: "",
  acceptance: "",
  ownerUid: "",
  reviewerUid: "",
  agentId: "",
  dependsOn: [],
});
type ArtifactForm = {
  kind: "text" | "link" | "repo";
  ref: string;
  commitSha: string;
  summary: string;
  verify: string;
  limits: string;
};
const emptyArtifactForm = (): ArtifactForm => ({
  kind: "text",
  ref: "",
  commitSha: "",
  summary: "",
  verify: "",
  limits: "",
});
type ReturnForm = { open: boolean; note: string };
type SourceRef = { topicId: string; seq: number; text: string };
type SourceJump = {
  seq: number;
  topicId: string;
  switchTopic: boolean;
  nonce: number;
};

type Props = {
  uid: string;
  room: Room;
  path: string;
  topicId: string | undefined;
  topics: TopicView[];
  topic: TopicView | undefined;
  events: RoomEvent[] | undefined;
  role: string;
  member: boolean;
  observer: boolean;
  ended: boolean;
  taskPick?: TaskPick;
  onPickConsumed?: () => void;
  onSelectTopic: (topicId: string) => void;
  onChanged: () => void;
  onRevoke: () => void;
  focus?: { seq: number; nonce: number };
  onTasks?: (tasks: RoomTaskView[]) => void;
};

export function RoomTasksPanel({
  uid,
  room,
  path,
  topicId,
  topics,
  events,
  member,
  observer,
  ended,
  taskPick,
  onPickConsumed,
  onSelectTopic,
  onChanged,
  onRevoke,
  focus,
  onTasks,
}: Props) {
  const [tasks, setTasks] = useState<RoomTaskView[] | undefined>(undefined);
  const [loadNote, setLoadNote] = useState("");
  const [artifactsState, setArtifactsState] = useState<
    Record<string, ArtifactEntry>
  >({});
  const artifactsRef = useRef<Record<string, ArtifactEntry>>({});
  artifactsRef.current = artifactsState;
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [artifactOpen, setArtifactOpen] = useState<Record<string, boolean>>({});
  const [artifactForms, setArtifactForms] = useState<
    Record<string, ArtifactForm>
  >({});
  const [latestArtifact, setLatestArtifact] = useState<
    Record<string, { artifactId: string; version: number; attemptId?: string }>
  >({});
  const [returnForms, setReturnForms] = useState<Record<string, ReturnForm>>(
    {},
  );
  const [taskErrors, setTaskErrors] = useState<Record<string, string>>({});
  const [taskNotices, setTaskNotices] = useState<Record<string, string>>({});
  const [createDraft, setCreateDraft] = useState<CreateDraft>(emptyCreateDraft);
  const [source, setSource] = useState<SourceRef | undefined>(undefined);
  const [createError, setCreateError] = useState("");
  const [createNotice, setCreateNotice] = useState("");
  const [createHint, setCreateHint] = useState("");
  const [busy, setBusy] = useState<string | undefined>(undefined);
  const [focusTick, setFocusTick] = useState(0);
  const [sourceJump, setSourceJump] = useState<SourceJump | undefined>(
    undefined,
  );
  const [sourceNote, setSourceNote] = useState("");
  const busyRef = useRef(false);
  const retryIds = useRef(new Map<string, string>());
  const autoTried = useRef(new Set<string>());
  const objectiveRef = useRef<HTMLTextAreaElement>(null);
  const refresh = useRef(() => {});
  const pickSeen = useRef(0);
  const focusSeen = useRef(0);
  const jumpSeen = useRef(0);
  const jumpSeq = useRef(0);
  const jumpLoading = useRef(false);
  const onPickConsumedRef = useRef(onPickConsumed);
  onPickConsumedRef.current = onPickConsumed;
  const onTasksRef = useRef(onTasks);
  onTasksRef.current = onTasks;

  // 任务列表：全房任务单一数据源，严格无 query；404 视为未开启/旧部署，静默不
  // 渲染；401/403/410 走既有撤销；其它错误保留上次数据并显示非阻断状态行。
  useEffect(() => {
    const read = poll(
      async (signal) => {
        const result = await roomRead<{ tasks?: unknown }>(
          path + "/tasks",
          signal,
        );
        if (signal.aborted) return;
        const list = asTaskList(result?.tasks);
        if (!list) {
          setLoadNote("任务列表暂不可用，正在自动重试。");
          return;
        }
        setTasks(list);
        setLoadNote("");
      },
      (error) => {
        const status = (error as { status?: number })?.status;
        if (status === 404) {
          setTasks(undefined);
          setLoadNote("");
          return;
        }
        if (status === 401 || status === 403 || status === 410) {
          onRevoke();
          return;
        }
        setLoadNote("任务列表更新失败，正在自动重试。");
      },
    );
    refresh.current = read.refresh;
    return () => read.dispose();
  }, [path, onRevoke]);

  useEffect(() => {
    if (tasks) onTasksRef.current?.(tasks);
  }, [tasks]);

  // 收到新的「转任务」：记录来源引用并聚焦目标输入框；草稿字段保留到创建成功。
  useEffect(() => {
    if (!taskPick || taskPick.nonce === pickSeen.current) return;
    pickSeen.current = taskPick.nonce;
    setSource({
      topicId: taskPick.topicId,
      seq: taskPick.sourceSeq,
      text: taskPick.text,
    });
    setCreateHint("");
    setCreateError("");
    setCreateNotice("");
    setSourceNote("");
    onPickConsumedRef.current?.();
    setFocusTick((value) => value + 1);
  }, [taskPick]);

  useEffect(() => {
    if (!focusTick) return;
    objectiveRef.current?.focus();
  }, [focusTick]);

  // 消息 → 任务：把对应卡片滚动到可见并临时高亮；列表未就绪时等下一次。
  useEffect(() => {
    if (!focus || focus.nonce === focusSeen.current) return;
    if (tasks === undefined) return;
    focusSeen.current = focus.nonce;
    const cards = document.querySelectorAll<HTMLElement>(
      '.rooms-tasks-task[data-source-seq="' + focus.seq + '"]',
    );
    if (!cards.length) return;
    cards[0].scrollIntoView({ block: "nearest" });
    cards.forEach((card) => card.classList.add("rooms-tasks-task-hit"));
    window.setTimeout(
      () =>
        cards.forEach((card) => card.classList.remove("rooms-tasks-task-hit")),
      2000,
    );
  }, [focus, tasks]);

  // 成果按需读取：展开卡片、running 的受派人、submitted 的验收人需要时读取；
  // 不轮询成果。缓存键含任务版本/状态，版本推进后旧缓存自动失效。
  const loadArtifacts = useCallback(
    async (task: RoomTaskView) => {
      const key = artifactKey(task);
      const existing = artifactsRef.current[task.taskId];
      if (
        existing &&
        existing.key === key &&
        (existing.state === "loading" || existing.state === "ready")
      )
        return;
      setArtifactsState((old) => ({
        ...old,
        [task.taskId]: {
          key,
          state: "loading",
          list:
            old[task.taskId]?.key === key ? old[task.taskId].list : undefined,
        },
      }));
      try {
        const result = await go<{ taskId?: string; artifacts?: unknown }>(
          path + "/tasks/" + encodeURIComponent(task.taskId) + "/artifacts",
          undefined,
          "",
          AbortSignal.timeout(15000),
        );
        const list =
          result?.taskId === task.taskId
            ? asArtifactList(result?.artifacts)
            : undefined;
        setArtifactsState((old) => {
          if (old[task.taskId]?.key !== key) return old;
          return {
            ...old,
            [task.taskId]: list
              ? { key, state: "ready", list }
              : { key, state: "error", list: old[task.taskId]?.list },
          };
        });
      } catch (error) {
        const status = (error as { status?: number })?.status;
        if (status === 401 || status === 403 || status === 410) {
          onRevoke();
          return;
        }
        setArtifactsState((old) =>
          old[task.taskId]?.key === key
            ? {
                ...old,
                [task.taskId]: {
                  key,
                  state: "error",
                  list: old[task.taskId]?.list,
                },
              }
            : old,
        );
        if (status === 404)
          setTaskErrors((old) => ({
            ...old,
            [task.taskId]: taskUiText.artifactGone,
          }));
      }
    },
    [path, onRevoke],
  );

  useEffect(() => {
    if (!tasks) return;
    for (const task of tasks) {
      const key = artifactKey(task);
      const entry = artifactsRef.current[task.taskId];
      const fresh = !!entry && entry.key === key;
      if (expanded[task.taskId]) {
        if (!fresh || (!entry.list && entry.state !== "loading"))
          void loadArtifacts(task);
        continue;
      }
      const needed =
        (task.state === "submitted" && task.reviewerUid === uid) ||
        (task.state === "running" && task.ownerUid === uid);
      if (!needed) continue;
      if (fresh || autoTried.current.has(key)) continue;
      autoTried.current.add(key);
      void loadArtifacts(task);
    }
  }, [tasks, uid, expanded, loadArtifacts]);

  // 任务 → 消息：等目标话题的时间线真正加载过（切题时先见到 undefined 再见到
  // 数据）后在公开时间线中查找 li[data-seq]；找不到只提示，不猜测位置。
  useEffect(() => {
    if (!sourceJump || sourceJump.nonce === jumpSeen.current) return;
    if (topicId !== sourceJump.topicId) return;
    if (events === undefined) {
      jumpLoading.current = true;
      return;
    }
    if (sourceJump.switchTopic && !jumpLoading.current) return;
    jumpSeen.current = sourceJump.nonce;
    jumpLoading.current = false;
    const target = document.querySelector<HTMLElement>(
      'ol[aria-label="公开时间线"] li[data-seq="' + sourceJump.seq + '"]',
    );
    if (!target) {
      setSourceNote(taskUiText.sourceMissing);
      return;
    }
    setSourceNote("");
    target.scrollIntoView({ block: "center" });
    target.classList.add("rooms-tasks-source-hit");
    window.setTimeout(
      () => target.classList.remove("rooms-tasks-source-hit"),
      2000,
    );
  }, [sourceJump, events, topicId]);

  const humans = useMemo(
    () => room.members.filter((item) => roleOf(item) !== "observer"),
    [room.members],
  );
  const agentOptions = useMemo(
    () =>
      (room.agents ?? []).filter(
        (item) =>
          item.uid === createDraft.ownerUid &&
          !!item.agentId &&
          item.state === "active",
      ),
    [room.agents, createDraft.ownerUid],
  );
  const grouped = useMemo(() => {
    const map: Record<TaskGroup, RoomTaskView[]> = {
      waiting: [],
      running: [],
      reviewing: [],
      blocked: [],
      done: [],
    };
    for (const task of tasks ?? []) map[taskGroupOf(task.state)].push(task);
    for (const group of taskGroupOrder)
      map[group].sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    return map;
  }, [tasks]);

  if (tasks === undefined) return null;

  const canCreate = member && !observer && !ended;
  const topicTitle = (id: string) => {
    const found = topics.find((item) => item.topicId === id);
    return found ? found.title : id.slice(0, 8);
  };
  const agentLabel = (agentId: string) => {
    const found = (room.agents ?? []).find((item) => item.agentId === agentId);
    return found
      ? found.alias + " · " + (found.roleText || "Agent")
      : agentId.slice(0, 8);
  };
  const readOnlyNote = ended
    ? taskUiText.readOnlyEnded
    : observer
      ? taskUiText.readOnlyObserver
      : "";

  const draftAgentValid = agentOptions.some(
    (item) => item.agentId === createDraft.agentId,
  );
  const draftCheck = source
    ? taskDraftPayload(
        {
          ...createDraft,
          agentId: draftAgentValid ? createDraft.agentId : "",
          topicId: source.topicId,
          sourceSeq: source.seq,
        },
        "pending",
      )
    : ({ ok: false, problem: taskUiText.pickFirst } as const);
  let createReason = draftCheck.ok ? "" : draftCheck.problem;
  if (draftCheck.ok && !createReason) {
    if (!humans.some((item) => item.uid === draftCheck.payload.ownerUid))
      createReason = "受派人已不是本房有效成员，请重新选择";
    else if (
      !humans.some((item) => item.uid === draftCheck.payload.reviewerUid)
    )
      createReason = "验收人已不是本房有效成员，请重新选择";
  }

  function upsertTask(next: RoomTaskView) {
    setTasks((old) => {
      const base = old ?? [];
      return base.some((item) => item.taskId === next.taskId)
        ? base.map((item) => (item.taskId === next.taskId ? next : item))
        : [next, ...base];
    });
  }
  function invalidateArtifacts(taskId: string) {
    setArtifactsState((old) => {
      if (!(taskId in old)) return old;
      const next = { ...old };
      delete next[taskId];
      return next;
    });
    for (const key of [...autoTried.current])
      if (key.startsWith(taskId + "|")) autoTried.current.delete(key);
  }
  function forgetLatest(taskId: string) {
    setLatestArtifact((old) => {
      if (!(taskId in old)) return old;
      const next = { ...old };
      delete next[taskId];
      return next;
    });
  }
  function requestIdFor(fingerprint: string): string {
    const existing = retryIds.current.get(fingerprint);
    if (existing) return existing;
    const created = newId();
    retryIds.current.set(fingerprint, created);
    return created;
  }
  function cancelSource() {
    setSource(undefined);
    setCreateError("");
    setCreateNotice("");
    setCreateHint(taskUiText.pickFirst);
  }
  function toggleDep(taskId: string) {
    setCreateDraft((old) => {
      const has = old.dependsOn.includes(taskId);
      const next = has
        ? old.dependsOn.filter((item) => item !== taskId)
        : old.dependsOn.length >= 8
          ? old.dependsOn
          : [...old.dependsOn, taskId];
      return { ...old, dependsOn: next };
    });
  }
  function formOf(taskId: string): ArtifactForm {
    return artifactForms[taskId] ?? emptyArtifactForm();
  }
  function patchForm(taskId: string, patch: Partial<ArtifactForm>) {
    setArtifactForms((old) => ({
      ...old,
      [taskId]: { ...(old[taskId] ?? emptyArtifactForm()), ...patch },
    }));
  }
  function setErrorFor(
    taskId: string,
    where: "create" | "action" | "artifact",
    text: string,
  ) {
    if (where === "create") setCreateError(text);
    else setTaskErrors((old) => ({ ...old, [taskId]: text }));
  }
  function catchFailure(
    taskId: string,
    where: "create" | "action" | "artifact",
    fingerprint: string,
    error: unknown,
  ) {
    const caught = error as {
      status?: number;
      code?: string;
      ambiguous?: boolean;
      body?: Record<string, unknown>;
    };
    const status = caught?.status;
    if (status === 401 || status === 403 || status === 410) {
      onRevoke();
      return;
    }
    const ambiguous = caught?.ambiguous === true || status === undefined;
    if (ambiguous) {
      // 结果不明：保留同一 requestId 供原样重试，不自动重发。
      setErrorFor(
        taskId,
        where,
        "结果不明，请核对任务列表后原样重试（不会自动重发）",
      );
      refresh.current();
      return;
    }
    retryIds.current.delete(fingerprint);
    if (status === 404) {
      setErrorFor(taskId, where, taskUiText.artifactGone);
      if (where !== "create") invalidateArtifacts(taskId);
      refresh.current();
      return;
    }
    if (status === 400) {
      setErrorFor(taskId, where, "内容不符合要求，请核对字数与格式");
      return;
    }
    if (status === 409) {
      const body = caught?.body ?? {};
      const code =
        typeof body.code === "string"
          ? body.code
          : typeof caught?.code === "string"
            ? caught.code
            : "";
      const snapshot = asTask(body.task);
      if (snapshot) upsertTask(snapshot);
      if (where !== "create") invalidateArtifacts(taskId);
      refresh.current();
      setErrorFor(
        taskId,
        where,
        taskErrorText(code, {
          reason: typeof body.reason === "string" ? body.reason : undefined,
          field: typeof body.field === "string" ? body.field : undefined,
          version: snapshot?.version,
        }),
      );
      return;
    }
    setErrorFor(
      taskId,
      where,
      taskErrorText(typeof caught?.code === "string" ? caught.code : ""),
    );
  }

  function successNoticeFor(
    action: TaskUiAction,
    next: RoomTaskView | undefined,
    extra: Record<string, unknown>,
  ): string {
    const version =
      typeof extra.artifactVersion === "number"
        ? extra.artifactVersion
        : undefined;
    if (action === "accept") return "已接单；接单不等于启动执行";
    if (action === "decline") return "已拒绝该任务";
    if (action === "start")
      return "已开始执行：只记录任务状态，不会启动本机或他人的执行、工具或模型调用";
    if (action === "cancel") return "已取消任务";
    if (action === "submit") {
      let latest: RoomTaskEventView | undefined;
      if (next) {
        for (let index = next.events.length - 1; index >= 0; index--) {
          if (next.events[index].action === "submit") {
            latest = next.events[index];
            break;
          }
        }
      }
      return latest?.artifactVersion
        ? "已提交第 " + latest.artifactVersion + " 版"
        : "已提交交付版本";
    }
    if (action === "approve")
      return version ? "已验收第 " + version + " 版" : "已验收当前提交";
    if (action === "return")
      return version ? "已退回第 " + version + " 版" : "已退回当前提交";
    return "已处理。";
  }

  async function act(
    task: RoomTaskView,
    action: TaskUiAction,
    extra: Record<string, unknown> = {},
    onDone?: () => void,
  ) {
    if (busyRef.current) return;
    const body = { action, expectedVersion: task.version, ...extra };
    const fingerprint =
      "act|" + task.taskId + "|" + action + "|" + JSON.stringify(body);
    const requestId = requestIdFor(fingerprint);
    busyRef.current = true;
    setBusy(task.taskId + ":" + action);
    setTaskErrors((old) => ({ ...old, [task.taskId]: "" }));
    setTaskNotices((old) => ({ ...old, [task.taskId]: "" }));
    try {
      const result = await go<{
        code?: string;
        replayed?: boolean;
        taskId?: string;
        task?: unknown;
      }>(
        path + "/tasks/" + encodeURIComponent(task.taskId) + "/actions",
        { requestId, ...body },
        "",
      );
      retryIds.current.delete(fingerprint);
      const code = result?.code ?? "";
      if (code === "ok" || code === "replayed") {
        const next = asTask(result.task);
        if (next) upsertTask(next);
        else refresh.current();
        setTaskNotices((old) => ({
          ...old,
          [task.taskId]: successNoticeFor(action, next, extra),
        }));
        forgetLatest(task.taskId);
        invalidateArtifacts(task.taskId);
        refresh.current();
        onChanged();
        onDone?.();
      } else {
        setTaskErrors((old) => ({
          ...old,
          [task.taskId]: taskErrorText(code),
        }));
        refresh.current();
      }
    } catch (error) {
      catchFailure(task.taskId, "action", fingerprint, error);
    } finally {
      busyRef.current = false;
      setBusy(undefined);
    }
  }

  async function submitCreate() {
    if (busyRef.current || !canCreate || !source) return;
    const check = taskDraftPayload(
      {
        ...createDraft,
        agentId: draftAgentValid ? createDraft.agentId : "",
        topicId: source.topicId,
        sourceSeq: source.seq,
      },
      "pending",
    );
    if (!check.ok) {
      setCreateError(check.problem);
      return;
    }
    if (createReason) {
      setCreateError(createReason);
      return;
    }
    const { requestId: _placeholder, ...shape } = check.payload;
    const fingerprint = "create|" + JSON.stringify(shape);
    const requestId = requestIdFor(fingerprint);
    busyRef.current = true;
    setBusy("create");
    setCreateError("");
    setCreateNotice("");
    try {
      const result = await go<{
        code?: string;
        taskId?: string;
        task?: unknown;
        reason?: string;
        field?: string;
      }>(path + "/tasks", { requestId, ...shape }, "");
      retryIds.current.delete(fingerprint);
      const code = result?.code ?? "";
      const next = asTask(result.task);
      if ((code === "ok" || code === "replayed") && next) {
        upsertTask(next);
        setSource(undefined);
        setCreateDraft(emptyCreateDraft());
        setCreateHint("");
        setCreateNotice(taskUiText.createdNotice(next.ownerUid));
        refresh.current();
        onChanged();
      } else {
        setCreateError(
          taskErrorText(code, {
            reason: result?.reason,
            field: result?.field,
          }),
        );
        refresh.current();
      }
    } catch (error) {
      catchFailure("", "create", fingerprint, error);
    } finally {
      busyRef.current = false;
      setBusy(undefined);
    }
  }

  function artifactProblem(task: RoomTaskView, form: ArtifactForm): string {
    if (!task.attemptId) return taskUiText.noAttempt;
    const ref = form.ref.trim();
    if (!ref) return "请填写交付引用";
    if (form.kind === "text") {
      if (cp(ref) > 4000) return "交付引用须为 1–4000 个字符";
    } else {
      if (cp(ref) > 2000) return "链接须为 1–2000 个字符";
      if (/\s/.test(ref)) return "链接中不能包含空白字符";
    }
    if (form.kind === "repo") {
      const sha = form.commitSha.trim();
      if (!commitPattern.test(sha))
        return "代码提交须为 40 或 64 位十六进制提交标识";
    }
    for (const [label, value] of [
      ["交接说明", form.summary],
      ["验证方法", form.verify],
      ["已知限制", form.limits],
    ] as const) {
      const text = value.trim();
      if (!text) return "请填写" + label;
      if (cp(text) > 2000) return label + "须为 1–2000 个字符";
    }
    return "";
  }

  async function saveArtifact(task: RoomTaskView) {
    if (busyRef.current) return;
    const form = formOf(task.taskId);
    const problem = artifactProblem(task, form);
    if (problem) {
      setTaskErrors((old) => ({ ...old, [task.taskId]: problem }));
      return;
    }
    const ref = form.ref.trim();
    const body = {
      expectedVersion: task.version,
      attemptId: task.attemptId!,
      kind: form.kind,
      ref,
      ...(form.kind === "repo"
        ? { commitSha: form.commitSha.trim().toLowerCase() }
        : {}),
      summary: form.summary.trim(),
      verify: form.verify.trim(),
      limits: form.limits.trim(),
    };
    const fingerprint = "artifact|" + task.taskId + "|" + JSON.stringify(body);
    const requestId = requestIdFor(fingerprint);
    busyRef.current = true;
    setBusy(task.taskId + ":artifact");
    setTaskErrors((old) => ({ ...old, [task.taskId]: "" }));
    setTaskNotices((old) => ({ ...old, [task.taskId]: "" }));
    try {
      const result = await go<{
        code?: string;
        artifactId?: string;
        artifact?: unknown;
        field?: string;
        reason?: string;
      }>(
        path + "/tasks/" + encodeURIComponent(task.taskId) + "/artifacts",
        { requestId, ...body },
        "",
      );
      retryIds.current.delete(fingerprint);
      const code = result?.code ?? "";
      const artifact = asArtifact(result?.artifact);
      if ((code === "ok" || code === "replayed") && artifact) {
        setArtifactsState((old) => {
          const entry = old[task.taskId];
          const key = artifactKey(task);
          const base =
            entry && entry.key === key && entry.list ? entry.list : [];
          const list = [
            ...base
              .filter((item) => item.artifactId !== artifact.artifactId)
              .map((item) =>
                artifact.current ? { ...item, current: false } : item,
              ),
            artifact,
          ].sort((a, b) => a.version - b.version);
          return { ...old, [task.taskId]: { key, state: "ready", list } };
        });
        setLatestArtifact((old) => ({
          ...old,
          [task.taskId]: {
            artifactId: artifact.artifactId,
            version: artifact.version,
            attemptId: artifact.attemptId,
          },
        }));
        setArtifactForms((old) => {
          const next = { ...old };
          delete next[task.taskId];
          return next;
        });
        setArtifactOpen((old) => ({ ...old, [task.taskId]: false }));
        setExpanded((old) => ({ ...old, [task.taskId]: true }));
        setTaskNotices((old) => ({
          ...old,
          [task.taskId]: "已保存第 " + artifact.version + " 版",
        }));
      } else {
        setTaskErrors((old) => ({
          ...old,
          [task.taskId]: taskErrorText(code, {
            field: result?.field,
            reason: result?.reason,
          }),
        }));
        refresh.current();
      }
    } catch (error) {
      catchFailure(task.taskId, "artifact", fingerprint, error);
    } finally {
      busyRef.current = false;
      setBusy(undefined);
    }
  }

  function toggleArtifacts(task: RoomTaskView) {
    const next = !expanded[task.taskId];
    setExpanded((old) => ({ ...old, [task.taskId]: next }));
    if (next) void loadArtifacts(task);
  }

  function jumpToSource(task: RoomTaskView) {
    setSourceNote("");
    const switching = task.topicId !== topicId;
    jumpLoading.current = false;
    if (switching) onSelectTopic(task.topicId);
    jumpSeq.current += 1;
    setSourceJump({
      seq: task.sourceSeq,
      topicId: task.topicId,
      switchTopic: switching,
      nonce: jumpSeq.current,
    });
  }

  function lastReturnOf(task: RoomTaskView): RoomTaskEventView | undefined {
    for (let index = task.events.length - 1; index >= 0; index--) {
      if (task.events[index].action === "return") return task.events[index];
    }
    return undefined;
  }

  return (
    <section className="rooms-panel rooms-tasks" aria-label="工作任务">
      <div className="rooms-row rooms-tasks-head">
        <h2>工作任务</h2>
        <small>负责人、依赖、进度与交付版本；按身份与状态提供操作</small>
      </div>
      <p className="rooms-tasks-static">{taskUiText.staticNote}</p>
      {loadNote && <p role="status">{loadNote}</p>}
      {readOnlyNote && <p role="status">{readOnlyNote}</p>}
      {sourceNote && (
        <p role="status" className="rooms-tasks-source-note">
          {sourceNote}
        </p>
      )}
      {canCreate && source && (
        <div className="rooms-tasks-create" aria-label="转任务">
          <div
            className="rooms-tasks-source"
            role="group"
            aria-label="来源引用"
          >
            <b>引用事件 #{source.seq}</b>
            <small>话题 {topicTitle(source.topicId)}</small>
            <small className="rooms-tasks-quote">「{source.text}」</small>
            <button
              type="button"
              disabled={busy !== undefined}
              onClick={cancelSource}
            >
              取消引用
            </button>
          </div>
          <label className="rooms-tasks-field">
            <small>目标（1–2000 字）</small>
            <textarea
              ref={objectiveRef}
              rows={2}
              aria-label="任务目标"
              value={createDraft.objective}
              disabled={busy !== undefined}
              placeholder="写清要完成的目标"
              onChange={(event) =>
                setCreateDraft((old) => ({
                  ...old,
                  objective: event.target.value,
                }))
              }
            />
            <small>{cp(createDraft.objective)}/2000</small>
          </label>
          <label className="rooms-tasks-field">
            <small>验收条件（1–2000 字）</small>
            <textarea
              rows={2}
              aria-label="验收条件"
              value={createDraft.acceptance}
              disabled={busy !== undefined}
              placeholder="写清如何验收"
              onChange={(event) =>
                setCreateDraft((old) => ({
                  ...old,
                  acceptance: event.target.value,
                }))
              }
            />
            <small>{cp(createDraft.acceptance)}/2000</small>
          </label>
          <label className="rooms-tasks-field">
            <small>标题（可选，默认取目标首行，1–120 字）</small>
            <input
              type="text"
              aria-label="任务标题"
              value={createDraft.title}
              disabled={busy !== undefined}
              placeholder={
                suggestTaskTitle(createDraft.objective) || "默认取目标首行"
              }
              onChange={(event) =>
                setCreateDraft((old) => ({
                  ...old,
                  title: event.target.value,
                }))
              }
            />
          </label>
          <div className="rooms-tasks-grid">
            <label className="rooms-tasks-field">
              <small>受派人</small>
              <select
                aria-label="受派人"
                value={createDraft.ownerUid}
                disabled={busy !== undefined}
                onChange={(event) =>
                  setCreateDraft((old) => ({
                    ...old,
                    ownerUid: event.target.value,
                    agentId: "",
                  }))
                }
              >
                <option value="">选择受派人</option>
                {humans.map((item) => (
                  <option key={item.uid} value={item.uid}>
                    {item.uid}
                    {item.uid === uid ? "（我）" : ""} ·{" "}
                    {roles[roleOf(item)] ?? roleOf(item)}
                  </option>
                ))}
              </select>
            </label>
            <label className="rooms-tasks-field">
              <small>指派 Agent（可选，只记录，不触发执行）</small>
              <select
                aria-label="指派 Agent"
                value={draftAgentValid ? createDraft.agentId : ""}
                disabled={
                  busy !== undefined ||
                  !createDraft.ownerUid ||
                  agentOptions.length === 0
                }
                onChange={(event) =>
                  setCreateDraft((old) => ({
                    ...old,
                    agentId: event.target.value,
                  }))
                }
              >
                <option value="">不指定 Agent</option>
                {agentOptions.map((item) => (
                  <option key={item.agentId} value={item.agentId}>
                    {item.alias} · {item.roleText || "Agent"}
                  </option>
                ))}
              </select>
            </label>
            <label className="rooms-tasks-field">
              <small>验收人</small>
              <select
                aria-label="验收人"
                value={createDraft.reviewerUid}
                disabled={busy !== undefined}
                onChange={(event) =>
                  setCreateDraft((old) => ({
                    ...old,
                    reviewerUid: event.target.value,
                  }))
                }
              >
                <option value="">选择验收人</option>
                {humans.map((item) => (
                  <option key={item.uid} value={item.uid}>
                    {item.uid}
                    {item.uid === uid ? "（我）" : ""} ·{" "}
                    {roles[roleOf(item)] ?? roleOf(item)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <fieldset className="rooms-tasks-deps-pick">
            <legend>
              <small>依赖任务（可选，最多 8 个；须已验收才可开工）</small>
            </legend>
            {tasks.length === 0 ? (
              <small>暂无可依赖的任务</small>
            ) : (
              tasks.map((item) => (
                <label key={item.taskId}>
                  <input
                    type="checkbox"
                    aria-label={"依赖任务 " + item.taskId.slice(0, 8)}
                    checked={createDraft.dependsOn.includes(item.taskId)}
                    disabled={
                      busy !== undefined ||
                      (!createDraft.dependsOn.includes(item.taskId) &&
                        createDraft.dependsOn.length >= 8)
                    }
                    onChange={() => toggleDep(item.taskId)}
                  />
                  {item.title} · {taskStateLabels[item.state] ?? item.state}（
                  {item.taskId.slice(0, 8)}）
                </label>
              ))
            )}
          </fieldset>
          <div className="rooms-tasks-actions">
            <button
              type="button"
              className="primary"
              disabled={busy !== undefined || !!createReason}
              aria-busy={busy === "create"}
              onClick={() => void submitCreate()}
            >
              创建任务
            </button>
            {createReason && (
              <small className="rooms-tasks-reason">{createReason}</small>
            )}
          </div>
        </div>
      )}
      {canCreate && createHint && <p role="status">{createHint}</p>}
      {createNotice && (
        <p role="status" className="rooms-tasks-create-notice">
          {createNotice}
        </p>
      )}
      {createError && <p role="alert">{createError}</p>}
      {tasks.length === 0 && (
        <p className="rooms-tasks-empty">{taskUiText.empty}</p>
      )}
      {taskGroupOrder.map((group) => {
        const items = grouped[group];
        if (!items.length) return null;
        return (
          <section
            className="rooms-tasks-group"
            data-group={group}
            key={group}
            aria-label={"任务分组 " + taskGroupLabels[group]}
          >
            <h3 className="rooms-tasks-group-title">
              {taskGroupLabels[group]}（{items.length}）
            </h3>
            {items.map((task) => {
              const entry = artifactsState[task.taskId];
              const key = artifactKey(task);
              const fresh = !!entry && entry.key === key;
              const list =
                fresh && entry.state === "ready" ? entry.list : undefined;
              const actions = taskActionsFor(task, uid, { observer, ended });
              const open = !!expanded[task.taskId];
              const lastReturn = lastReturnOf(task);
              const submitCandidate = actions.includes("submit")
                ? taskSubmitArtifactId(task, list, latestArtifact[task.taskId])
                : undefined;
              const resolvedVersion =
                actions.includes("approve") || actions.includes("return")
                  ? resolveSubmittedVersion(task, list)
                  : undefined;
              const returnForm = returnForms[task.taskId] ?? {
                open: false,
                note: "",
              };
              const artifactForm = formOf(task.taskId);
              const artifactFormVisible = !!artifactOpen[task.taskId];
              const artifactProblemText = artifactFormVisible
                ? artifactProblem(task, artifactForm)
                : "";
              const nextVersion =
                list && list.length
                  ? Math.max(...list.map((item) => item.version)) + 1
                  : 1;
              const versionPending =
                !!task.attemptId &&
                actions.includes("approve") &&
                resolvedVersion === undefined &&
                fresh &&
                entry.state !== "loading";
              return (
                <article
                  className="rooms-tasks-task"
                  key={task.taskId}
                  data-task-id={task.taskId}
                  data-source-seq={task.sourceSeq}
                  data-state={task.state}
                  aria-label={"任务 " + task.title}
                >
                  <div className="rooms-tasks-task-head">
                    <b className="rooms-tasks-title">{task.title}</b>
                    <small
                      className="rooms-tasks-state"
                      data-state={task.state}
                    >
                      {taskStateLabels[task.state] ?? task.state}
                    </small>
                    <small>版本 v{task.version}</small>
                    <small>话题 {topicTitle(task.topicId)}</small>
                  </div>
                  {task.state === "proposed" && (
                    <p className="rooms-tasks-banner">
                      {taskUiText.proposedBanner(task.ownerUid)}
                    </p>
                  )}
                  {task.state === "running" && task.attemptNo >= 1 && (
                    <p className="rooms-tasks-attempt">
                      第 {task.attemptNo} 次执行记录
                    </p>
                  )}
                  {task.state === "blocked" && (
                    <p className="rooms-tasks-blocked" role="status">
                      阻塞原因：
                      {taskBlockedReasonLabels[task.blockedReason ?? ""] ??
                        "原因暂未分类"}
                    </p>
                  )}
                  <dl className="rooms-tasks-meta">
                    <div>
                      <dt>受派人</dt>
                      <dd>{task.ownerUid}</dd>
                    </div>
                    <div>
                      <dt>验收人</dt>
                      <dd>{task.reviewerUid}</dd>
                    </div>
                    <div>
                      <dt>发起人</dt>
                      <dd>{task.proposerUid}</dd>
                    </div>
                    {task.agentId && (
                      <div>
                        <dt>指派 Agent</dt>
                        <dd>{agentLabel(task.agentId)}</dd>
                      </div>
                    )}
                    {task.publicationRef && (
                      <div>
                        <dt>发布引用</dt>
                        <dd>{task.publicationRef}</dd>
                      </div>
                    )}
                  </dl>
                  <p className="rooms-tasks-text">
                    <span>目标：</span>
                    {task.objective}
                  </p>
                  <p className="rooms-tasks-text">
                    <span>验收条件：</span>
                    {task.acceptance}
                  </p>
                  <div className="rooms-row rooms-tasks-links">
                    <button
                      type="button"
                      aria-label={"跳转到来源消息 #" + task.sourceSeq}
                      onClick={() => jumpToSource(task)}
                    >
                      来源 #{task.sourceSeq}
                    </button>
                  </div>
                  {(task.dependsOn.length > 0 ||
                    (task.dependencies?.length ?? 0) > 0) && (
                    <ul className="rooms-tasks-deps" aria-label="依赖">
                      {task.dependsOn.map((depId) => {
                        const bound = task.dependencies?.find(
                          (item) => item.taskId === depId,
                        );
                        const upstream = tasks.find(
                          (item) => item.taskId === depId,
                        );
                        const name = upstream
                          ? upstream.title +
                            "（" +
                            (taskStateLabels[upstream.state] ??
                              upstream.state) +
                            "）"
                          : depId.slice(0, 8);
                        if (bound && bound.state === "blocked") {
                          const reason =
                            bound.reason === "upstream_replaced"
                              ? "上游已替换"
                              : bound.reason === "permission_changed"
                                ? "作者权限变化"
                                : "原因暂未分类";
                          return (
                            <li
                              key={depId}
                              data-dep-state="blocked"
                              className="rooms-tasks-dep-blocked"
                            >
                              依赖 {depId.slice(0, 8)} 第 {bound.version}{" "}
                              版已失效（{reason}）· {name} · 需重新确认
                            </li>
                          );
                        }
                        if (bound)
                          return (
                            <li
                              key={depId}
                              data-dep-state={bound.state}
                              data-dep-reason={bound.reason}
                            >
                              {taskDependencyStateLabels[bound.state] ??
                                bound.state}
                              ：{name} 第 {bound.version} 版
                            </li>
                          );
                        return (
                          <li key={depId} data-dep-state="unpinned">
                            待开工时固定：{name}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {lastReturn && (
                    <p className="rooms-tasks-last-return">
                      上次退回：{lastReturn.note}（第{" "}
                      {lastReturn.artifactVersion} 版）
                    </p>
                  )}
                  <details className="rooms-tasks-history">
                    <summary>操作记录（{task.events.length}）</summary>
                    <ol>
                      {task.events.map((event) => (
                        <li key={event.version}>
                          v{event.version} ·{" "}
                          {taskActionLabels[event.action] ?? event.action} ·{" "}
                          {event.actorUid} · {deadline(event.atMs)}
                          {typeof event.artifactVersion === "number"
                            ? " · 第 " + event.artifactVersion + " 版"
                            : ""}
                          {event.note ? " · 原因：" + event.note : ""}
                          {event.reason
                            ? " · 阻塞：" +
                              (taskBlockedReasonLabels[event.reason] ??
                                event.reason)
                            : ""}
                        </li>
                      ))}
                    </ol>
                  </details>
                  <div className="rooms-row rooms-tasks-artifacts-toggle">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => toggleArtifacts(task)}
                    >
                      查看交付版本
                    </button>
                    <small>作者自述成果，服务不抓取、不校验外部链接</small>
                  </div>
                  {open && (
                    <div
                      className="rooms-tasks-artifacts"
                      aria-label="交付版本"
                    >
                      {!fresh || (entry.state === "loading" && !entry.list) ? (
                        <p role="status">正在读取交付版本…</p>
                      ) : entry.state === "error" && !entry.list ? (
                        <p role="status">交付版本暂不可读取，正在重试。</p>
                      ) : list && list.length === 0 ? (
                        <p role="status">还没有保存交付版本。</p>
                      ) : (
                        (list ?? []).map((artifact) => {
                          const handoff = artifact.handoff;
                          const href = handoffLinkHref(artifact.kind, handoff);
                          const retired =
                            !artifact.current && !artifact.approved;
                          return (
                            <article
                              className="rooms-tasks-artifact"
                              key={artifact.artifactId}
                              data-artifact-id={artifact.artifactId}
                              data-version={artifact.version}
                              data-current={artifact.current ? "true" : "false"}
                              data-approved={
                                artifact.approved ? "true" : "false"
                              }
                            >
                              <div className="rooms-row">
                                <b>第 {artifact.version} 版</b>
                                <small>
                                  {artifactKindLabels[artifact.kind] ??
                                    artifact.kind}
                                </small>
                                <small>作者 {artifact.authorUid}</small>
                                <small>{deadline(artifact.createdAtMs)}</small>
                                {!artifact.current && (
                                  <small className="rooms-tasks-tag">
                                    非当前提交（历史）
                                  </small>
                                )}
                                <small
                                  className="rooms-tasks-tag"
                                  data-approved={
                                    artifact.approved ? "true" : "false"
                                  }
                                >
                                  {artifact.approved
                                    ? "已验收"
                                    : "未验收/已退回"}
                                </small>
                                {retired && (
                                  <small className="rooms-tasks-tag">
                                    不可再提交或验收
                                  </small>
                                )}
                                <small className="rooms-tasks-verification">
                                  {taskUiText.verification}
                                </small>
                              </div>
                              {handoff && (
                                <div className="rooms-tasks-handoff">
                                  {artifact.kind === "text" ? (
                                    <pre className="rooms-tasks-handoff-text">
                                      {handoff.ref}
                                    </pre>
                                  ) : href ? (
                                    <p className="rooms-tasks-handoff-link">
                                      <a
                                        href={href}
                                        target="_blank"
                                        rel="noopener noreferrer nofollow"
                                      >
                                        在外部打开
                                        {handoff.commitSha
                                          ? "提交 " + handoff.commitSha
                                          : "链接"}
                                      </a>
                                      <small>{taskUiText.externalNote}</small>
                                    </p>
                                  ) : (
                                    <pre className="rooms-tasks-handoff-text">
                                      {handoff.ref}
                                      {handoff.commitSha
                                        ? "\n" + handoff.commitSha
                                        : ""}
                                    </pre>
                                  )}
                                  <p>
                                    <span>交接说明：</span>
                                    {handoff.summary}
                                  </p>
                                  <p>
                                    <span>验证方法：</span>
                                    {handoff.verify}
                                  </p>
                                  <p>
                                    <span>已知限制：</span>
                                    {handoff.limits}
                                  </p>
                                </div>
                              )}
                            </article>
                          );
                        })
                      )}
                    </div>
                  )}
                  {actions.includes("new_artifact") && task.attemptId && (
                    <div className="rooms-tasks-artifact-editor">
                      <div className="rooms-row">
                        <button
                          type="button"
                          aria-expanded={artifactFormVisible}
                          disabled={busy !== undefined}
                          onClick={() =>
                            setArtifactOpen((old) => ({
                              ...old,
                              [task.taskId]: !old[task.taskId],
                            }))
                          }
                        >
                          新建交付版本
                        </button>
                        {!artifactFormVisible && (
                          <small>
                            只写入不可变成果版本，不更新任务状态、不写时间线
                          </small>
                        )}
                      </div>
                      {artifactFormVisible && (
                        <div
                          className="rooms-tasks-artifact-form"
                          aria-label="交付版本表单"
                        >
                          <div className="rooms-tasks-grid">
                            <label className="rooms-tasks-field">
                              <small>交付类型</small>
                              <select
                                aria-label="交付类型"
                                value={artifactForm.kind}
                                disabled={busy !== undefined}
                                onChange={(event) =>
                                  patchForm(task.taskId, {
                                    kind: event.target.value as
                                      "text" | "link" | "repo",
                                  })
                                }
                              >
                                <option value="text">纯文本</option>
                                <option value="link">链接</option>
                                <option value="repo">代码提交</option>
                              </select>
                            </label>
                            {artifactForm.kind === "repo" && (
                              <label className="rooms-tasks-field">
                                <small>提交 SHA（40 或 64 位十六进制）</small>
                                <input
                                  type="text"
                                  aria-label="提交 SHA"
                                  value={artifactForm.commitSha}
                                  disabled={busy !== undefined}
                                  onChange={(event) =>
                                    patchForm(task.taskId, {
                                      commitSha: event.target.value,
                                    })
                                  }
                                />
                              </label>
                            )}
                          </div>
                          <label className="rooms-tasks-field">
                            <small>
                              {artifactForm.kind === "text"
                                ? "交付引用（纯文本，1–4000 字）"
                                : "交付引用（https 链接）"}
                            </small>
                            <textarea
                              rows={2}
                              aria-label="交付引用"
                              value={artifactForm.ref}
                              disabled={busy !== undefined}
                              placeholder={
                                artifactForm.kind === "text"
                                  ? "写清交付内容与结论"
                                  : "https://…（仅允许白名单 https 链接）"
                              }
                              onChange={(event) =>
                                patchForm(task.taskId, {
                                  ref: event.target.value,
                                })
                              }
                            />
                          </label>
                          <label className="rooms-tasks-field">
                            <small>交接说明（1–2000 字）</small>
                            <textarea
                              rows={2}
                              aria-label="交接说明"
                              value={artifactForm.summary}
                              disabled={busy !== undefined}
                              onChange={(event) =>
                                patchForm(task.taskId, {
                                  summary: event.target.value,
                                })
                              }
                            />
                          </label>
                          <label className="rooms-tasks-field">
                            <small>验证方法（1–2000 字）</small>
                            <textarea
                              rows={2}
                              aria-label="验证方法"
                              value={artifactForm.verify}
                              disabled={busy !== undefined}
                              onChange={(event) =>
                                patchForm(task.taskId, {
                                  verify: event.target.value,
                                })
                              }
                            />
                          </label>
                          <label className="rooms-tasks-field">
                            <small>已知限制（1–2000 字）</small>
                            <textarea
                              rows={2}
                              aria-label="已知限制"
                              value={artifactForm.limits}
                              disabled={busy !== undefined}
                              onChange={(event) =>
                                patchForm(task.taskId, {
                                  limits: event.target.value,
                                })
                              }
                            />
                          </label>
                          <div className="rooms-tasks-actions">
                            <button
                              type="button"
                              className="primary"
                              disabled={
                                busy !== undefined || !!artifactProblemText
                              }
                              aria-busy={busy === task.taskId + ":artifact"}
                              onClick={() => void saveArtifact(task)}
                            >
                              {"保存为第 " + nextVersion + " 版"}
                            </button>
                            {artifactProblemText && (
                              <small className="rooms-tasks-reason">
                                {artifactProblemText}
                              </small>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                  {actions.length > 0 && (
                    <div
                      className="rooms-row rooms-tasks-actions"
                      aria-label={"任务操作 " + task.title}
                    >
                      {actions.includes("accept") && (
                        <button
                          type="button"
                          className="primary"
                          disabled={busy !== undefined}
                          onClick={() => void act(task, "accept")}
                        >
                          接单
                        </button>
                      )}
                      {actions.includes("decline") && (
                        <button
                          type="button"
                          disabled={busy !== undefined}
                          onClick={() => void act(task, "decline")}
                        >
                          拒绝
                        </button>
                      )}
                      {actions.includes("start") && (
                        <button
                          type="button"
                          className="primary"
                          disabled={busy !== undefined}
                          onClick={() => void act(task, "start")}
                        >
                          开始执行
                        </button>
                      )}
                      {actions.includes("submit") && (
                        <button
                          type="button"
                          className="primary"
                          disabled={busy !== undefined || !submitCandidate}
                          onClick={() =>
                            submitCandidate &&
                            void act(task, "submit", {
                              artifactId: submitCandidate.artifactId,
                            })
                          }
                        >
                          {submitCandidate
                            ? "提交第 " + submitCandidate.version + " 版"
                            : "提交当前交付版本"}
                        </button>
                      )}
                      {actions.includes("submit") && !submitCandidate && (
                        <small className="rooms-tasks-reason">
                          {taskUiText.needArtifact}
                        </small>
                      )}
                      {actions.includes("approve") && (
                        <button
                          type="button"
                          className="primary"
                          disabled={
                            busy !== undefined || resolvedVersion === undefined
                          }
                          onClick={() =>
                            resolvedVersion !== undefined &&
                            void act(task, "approve", {
                              artifactVersion: resolvedVersion,
                            })
                          }
                        >
                          {resolvedVersion !== undefined
                            ? "验收第 " + resolvedVersion + " 版"
                            : "验收当前提交"}
                        </button>
                      )}
                      {actions.includes("return") && (
                        <button
                          type="button"
                          disabled={
                            busy !== undefined || resolvedVersion === undefined
                          }
                          onClick={() =>
                            setReturnForms((old) => ({
                              ...old,
                              [task.taskId]: {
                                open: !(old[task.taskId]?.open ?? false),
                                note: old[task.taskId]?.note ?? "",
                              },
                            }))
                          }
                        >
                          退回
                        </button>
                      )}
                      {actions.includes("cancel") && (
                        <button
                          type="button"
                          disabled={busy !== undefined}
                          onClick={() => void act(task, "cancel")}
                        >
                          取消
                        </button>
                      )}
                    </div>
                  )}
                  {(actions.includes("approve") ||
                    actions.includes("return")) &&
                    versionPending && (
                      <p role="status" className="rooms-tasks-version-pending">
                        {taskUiText.versionUnclear}
                      </p>
                    )}
                  {actions.includes("return") && returnForm.open && (
                    <div className="rooms-tasks-return">
                      <textarea
                        rows={2}
                        aria-label="退回原因"
                        value={returnForm.note}
                        disabled={busy !== undefined}
                        placeholder="写给受派人：需要补充或修正什么（1–200 字）"
                        onChange={(event) => {
                          const note = event.target.value;
                          setReturnForms((old) => ({
                            ...old,
                            [task.taskId]: { open: true, note },
                          }));
                        }}
                      />
                      <div className="rooms-row">
                        <small>{cp(returnForm.note.trim())}/200</small>
                        <button
                          type="button"
                          className="primary"
                          disabled={
                            busy !== undefined ||
                            resolvedVersion === undefined ||
                            cp(returnForm.note.trim()) < 1 ||
                            cp(returnForm.note.trim()) > 200
                          }
                          onClick={() =>
                            resolvedVersion !== undefined &&
                            void act(
                              task,
                              "return",
                              {
                                artifactVersion: resolvedVersion,
                                note: returnForm.note.trim(),
                              },
                              () =>
                                setReturnForms((old) => ({
                                  ...old,
                                  [task.taskId]: { open: false, note: "" },
                                })),
                            )
                          }
                        >
                          确认退回
                          {resolvedVersion !== undefined
                            ? "第 " + resolvedVersion + " 版"
                            : ""}
                        </button>
                        <button
                          type="button"
                          disabled={busy !== undefined}
                          onClick={() =>
                            setReturnForms((old) => ({
                              ...old,
                              [task.taskId]: {
                                open: false,
                                note: old[task.taskId]?.note ?? "",
                              },
                            }))
                          }
                        >
                          取消
                        </button>
                      </div>
                    </div>
                  )}
                  {taskNotices[task.taskId] && (
                    <p role="status" className="rooms-tasks-notice">
                      {taskNotices[task.taskId]}
                    </p>
                  )}
                  {taskErrors[task.taskId] && (
                    <p role="alert" className="rooms-tasks-error">
                      {taskErrors[task.taskId]}
                    </p>
                  )}
                </article>
              );
            })}
          </section>
        );
      })}
    </section>
  );
}
