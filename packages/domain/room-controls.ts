import {
  controlMatrix,
  failureNotices,
  type ControlAction,
  type ControlPhase,
  type ResultCode,
} from "../contracts/room-collab.ts";

// CTRL (#149): pure control-interface helpers shared by the control service
// (packages/db/room-controls.ts) and the tests. No database, no environment,
// no side effects; only the frozen collab contract.
//
// Everything here is deterministic and public-safe: receipts and notices only
// carry fixed Chinese wording, participant slot letters (or "成员" when a
// participant has no slot) and numbers. Draft bodies, rejected/blocked answer
// text, thread ids, devices and profiles never enter a receipt or a notice.
//
// Fixed wording:
// - normal cancellation (paused / interrupted / ended / auth_lost) is always
//   described as a normal cancellation, never as a failure;
// - a genuine intercept (blocked / declined / failed) is reported with the
//   frozen failureNotices text and marked as a real intercept.

export type ControlTurnFacts = { state: string } | null | undefined;
export type ControlJobFacts =
  { state: string; deadline?: unknown } | null | undefined;
export type ControlOutboxFacts = { state?: unknown } | null | undefined;

// Four timepoints of the in-flight answer. The server never stores drafts, so
// "previewing" is simply an awaiting_human turn whose draft only exists on the
// member's own device. A submitted answer is either an explicit 'submitted'
// turn or the frozen main-branch shape: a claimed job without deadline plus
// its pending outbox row.
export function controlPhaseOf(
  turn: ControlTurnFacts,
  job: ControlJobFacts,
  outbox: ControlOutboxFacts,
): ControlPhase {
  if (turn && turn.state === "delivered") return "delivered";
  if (turn && turn.state === "submitted") return "submitted";
  if (
    turn &&
    turn.state === "scheduled" &&
    job &&
    job.state === "claimed" &&
    job.deadline === null &&
    outbox !== null &&
    outbox !== undefined
  )
    return "submitted";
  if (turn && turn.state === "awaiting_human") return "previewing";
  return "generating";
}

export function controlOutcomeOf(
  action: ControlAction,
  phase: ControlPhase,
): string {
  return controlMatrix[action][phase].code;
}

export function controlRetryOf(
  action: ControlAction,
  phase: ControlPhase,
): string {
  return controlMatrix[action][phase].retry;
}

// Remaining scheduled turns from the current cursor, never more than the
// planned total: controls never add a turn.
export function remainingTurnsOf(
  totalTurns: number,
  currentTurnNumber: number,
): number {
  if (
    !Number.isInteger(totalTurns) ||
    !Number.isInteger(currentTurnNumber) ||
    totalTurns < 1
  )
    return 0;
  return Math.max(totalTurns - currentTurnNumber + 1, 0);
}

// replace only ever targets the caller's own requirement: the host or topic
// owner may not rewrite somebody else's requirement.
export function canReplaceRequirement(
  targetAuthorUid: string | undefined | null,
  callerUid: string,
): boolean {
  return (
    typeof targetAuthorUid === "string" &&
    targetAuthorUid.length > 0 &&
    targetAuthorUid === callerUid
  );
}

export type RequirementEvent = {
  seq: number;
  kind: string;
  delivery: string;
  sourceSeq?: number | null;
};

// Delivered append/replace events of one topic, oldest first, excluding every
// requirement that a delivered replace superseded. Old rows stay in the
// timeline; only the effective set is handed to the next generation.
export function effectiveRequirements<T extends RequirementEvent>(
  events: T[],
  floorSeq: number,
): T[] {
  const delivered = events.filter(
    (event) =>
      (event.kind === "append" || event.kind === "replace") &&
      event.delivery === "delivered" &&
      event.seq >= floorSeq,
  );
  const superseded = new Set<number>();
  for (const event of events) {
    if (
      event.kind === "replace" &&
      event.delivery === "delivered" &&
      typeof event.sourceSeq === "number"
    )
      superseded.add(event.sourceSeq);
  }
  return delivered
    .filter((event) => !superseded.has(event.seq))
    .sort((a, b) => a.seq - b.seq);
}

// ---------- Staging window ----------

export type ControlStageFacts = {
  roomExpiresMs?: number | null;
  jobDeadlineMs?: number | null;
  deviceExpiresMs?: number | null;
  sessionExpiresMs?: number | null;
};

// A staged draft lives only until the earliest of: the room expiry, the
// current job deadline, the target's device authorization expiry and the
// caller's own session expiry. Missing bounds are ignored; no bound means the
// caller has to supply one.
export function stagedUntilOf(facts: ControlStageFacts): number | undefined {
  const values = [
    facts.roomExpiresMs,
    facts.jobDeadlineMs,
    facts.deviceExpiresMs,
    facts.sessionExpiresMs,
  ].filter(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value),
  );
  if (!values.length) return undefined;
  return Math.min(...values);
}

// ---------- Deterministic notices ----------

export type ControlReceiptState = "pending" | "uncertain" | "delivered";
export type ControlCancelReason =
  "paused" | "interrupted" | "ended" | "auth_lost";
export type ControlNoticeVariant =
  | "normal"
  | "already_reissued"
  | "no_request"
  | "already_active"
  | "already_paused"
  | "paused_hold"
  | "resume_invalid"
  | "resume_expired";

export const controlCancelLabels: Record<ControlCancelReason, string> = {
  paused: "暂停取消",
  interrupted: "打断作废",
  ended: "结束取消",
  auth_lost: "授权失效取消",
};

export const controlReceiptLabels: Record<ControlReceiptState, string> = {
  pending: "待送达",
  uncertain: "回执不明",
  delivered: "已送达",
};

// Fixed text for a genuine list/target gap on resume. Never includes a uid,
// device id, profile id or private text.
export function controlGapLabel(reason: string): string {
  switch (reason) {
    case "not_member":
      return "目标不是成员";
    case "invited":
      return "目标尚未接受邀请";
    case "withdrawn":
      return "目标已退出";
    case "observer":
      return "目标仅旁听";
    case "inactive":
      return "目标已停用";
    case "unauthorized":
      return "目标未授权";
    case "agent_not_bound":
      return "Agent 未绑定";
    case "agent_not_owned":
      return "Agent 归属不符";
    case "agent_legacy":
      return "Agent 为旧版绑定";
    case "agent_inactive":
      return "Agent 已暂停";
    case "agent_no_consent":
      return "Agent 未同意";
    case "device_invalid":
      return "设备授权失效";
    case "device_revoked":
      return "设备已撤销";
    case "device_epoch":
      return "设备代际不符";
    case "agent_rechecking":
      return "Agent 待核对";
    case "agent_not_in_topic":
      return "Agent 不在此话题";
    case "profile_mismatch":
      return "名片归属不符";
    case "offline":
      return "目标离线";
    case "agent_failed":
      return "上一答复失败或已拒绝";
    case "declined":
      return "上一答复已拒绝";
    case "cancelled":
      return "上一答复已取消";
    case "rate_limited":
      return "调度过快";
    default:
      return "复核未通过";
  }
}

// Participant label: a slot letter when the participant owns one, otherwise
// the fixed word "成员". Uids, devices and profiles never appear in notices.
export function controlTargetLabel(slot: string | null | undefined): string {
  return typeof slot === "string" && /^[A-F]$/.test(slot) ? slot : "成员";
}

function actorName(label: string | null | undefined): string {
  return typeof label === "string" && /^[A-F]$/.test(label) ? label : "成员";
}

// A genuine intercept keeps the frozen failureNotices wording; anything else
// is null.
export function interceptOf(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  return (Object.values(failureNotices) as string[]).includes(text)
    ? text
    : null;
}

export type ControlNoticeInput = {
  action: ControlAction;
  phase: ControlPhase;
  variant?: ControlNoticeVariant;
  invalidatedLabel?: string | null;
  nextLabel?: string | null;
  remainingTurns: number;
  stagedUntilMs?: number;
  receiptState?: ControlReceiptState | null;
  intercept?: string | null;
  cancelReason?: ControlCancelReason | null;
};

export function controlNotice(input: ControlNoticeInput): string {
  const variant = input.variant ?? "normal";
  const phase = input.phase;
  const who = actorName(input.invalidatedLabel);
  const receiptState = controlReceiptLabels[input.receiptState ?? "pending"];
  const parts: string[] = [];
  if (input.intercept) {
    parts.push(`真正拦截：${input.intercept}（不是正常取消）。`);
  } else if (input.cancelReason) {
    parts.push(
      `正常取消（${controlCancelLabels[input.cancelReason]}），非拦截。`,
    );
  }
  let body: string;
  switch (input.action) {
    case "append":
      body =
        variant === "no_request"
          ? "无在途草稿：补充已记录，从下一次生成生效。"
          : phase === "generating"
            ? "已记录补充，不中断在途生成；新要求从下一次生成生效。"
            : phase === "previewing"
              ? "已记录补充；当前草稿保留但不含最新补充，补充从下一次生成生效。"
              : phase === "submitted"
                ? "已记录补充；已提交内容不回滚、不改写，待送达回执不变。"
                : "已记录补充；已送达原文不改写，补充只影响后续轮次。";
      break;
    case "replace":
      body =
        variant === "no_request"
          ? "无在途草稿：替换已记录，旧记录保留，从下一次生成生效。"
          : phase === "generating"
            ? "已记录替换，旧记录保留，不中断在途生成；替换要求从下一次生成生效。"
            : phase === "previewing"
              ? "已记录替换；当前草稿保留并标明依据被替换的旧要求，替换从下一次生成生效。"
              : phase === "submitted"
                ? "已记录替换；已提交内容不撤回、不改写，旧记录保留，替换从下一次生成生效。"
                : "已记录替换；已送达不改写、不撤回，替换从下一次生成生效。";
      break;
    case "interrupt":
      body =
        variant === "no_request"
          ? "无在途草稿：没有可作废的未提交内容，不新建轮次。"
          : variant === "already_reissued"
            ? "本轮已重答一次，不自动追加轮次。"
            : variant === "paused_hold"
              ? "已暂停中：未重发也不消耗重答次数，请房主继续后按最新要求重新派发。"
              : phase === "generating"
                ? `已打断：${who} 的未提交生成已作废，按最新要求重新生成一次；本轮只重答一次。`
                : phase === "previewing"
                  ? `已打断：${who} 的草稿已作废；草稿只在本机，请丢弃后按最新要求重答一次。`
                  : phase === "submitted"
                    ? `已提交内容不可撤回，请先核对原回执（当前回执：${receiptState}）；回执不明前不自动重发。`
                    : "已送达内容保持不变，不新建轮次；如需修正请另起新答复。";
      break;
    case "pause":
      body =
        variant === "already_paused"
          ? "房间已暂停，无需重复暂停。"
          : phase === "generating"
            ? `已暂停：${who} 的未提交生成已停止派发，已领取结果不得提交；已发出请求可能仍出现。`
            : phase === "previewing"
              ? `已暂停：${who} 的草稿暂存保留，不自动提交，暂停期间零新提交。`
              : phase === "submitted"
                ? `已暂停：已提交内容不撤回、不自动取消已入队发送，待核对原回执（当前回执：${receiptState}）。`
                : "已暂停：已送达内容保持不变，不再有新派发或提交。";
      break;
    case "resume":
      body =
        variant === "already_active"
          ? "房间未暂停，无需继续；不重复派发。"
          : variant === "resume_invalid"
            ? "继续前复核未通过：暂存已失效，请重新生成；不自动补发。"
            : variant === "resume_expired"
              ? "暂存已过期，请重新生成；不自动补发。"
              : variant === "no_request"
                ? "无需继续：当前没有在途请求，不新建轮次。"
                : phase === "generating"
                  ? "已继续：按最新要求重新派发同一轮一次，不重复已扣次数。"
                  : phase === "previewing"
                    ? "已继续：暂存草稿复核有效，可提交一次；不自动补发。"
                    : phase === "submitted"
                      ? `已继续：已提交内容不重发，请核对原回执（当前回执：${receiptState}）。`
                      : "已继续：已送达不重复轮次，按预定下一轮继续。";
      break;
    case "end":
      body =
        phase === "generating"
          ? "已结束：未完成的生成与未投递答复已取消，不公开正文。"
          : phase === "previewing"
            ? "已结束：本机草稿全部失效，不可提交。"
            : phase === "submitted"
              ? `已结束：已提交内容无法保证撤回，已标记待人工核对（当前回执：${receiptState}）；不自动补发。`
              : "已结束：已送达内容保留至过期可读，不再追加、不可继续。";
      break;
  }
  parts.push(body);
  if (input.action === "end") {
    parts.push("不可恢复，需重开新房间。");
  } else if (
    input.action === "resume" &&
    (variant === "resume_invalid" || variant === "resume_expired")
  ) {
    // stays paused: nothing else to announce
  } else if (input.nextLabel !== null && input.nextLabel !== undefined) {
    parts.push(
      `下一位：${actorName(input.nextLabel)}；剩余次数：${input.remainingTurns}。`,
    );
  } else {
    parts.push(`剩余次数：${input.remainingTurns}；无后续轮次，不自动加轮。`);
  }
  if (
    input.stagedUntilMs !== undefined &&
    (input.action === "pause" ||
      (input.action === "resume" &&
        phase === "previewing" &&
        variant === "normal"))
  )
    parts.push(`暂存至 ${new Date(input.stagedUntilMs).toISOString()}。`);
  return parts.join("");
}

// ---------- Receipt ----------

export type ControlActorRef = {
  uid: string;
  agentId?: string;
  slot?: string | null;
};

export type ControlReceipt = {
  action: ControlAction;
  phase: ControlPhase;
  outcome: string;
  resultCode: ResultCode;
  invalidated: { uid: string; agentId?: string } | null;
  reissued: boolean;
  next: { uid: string; agentId?: string } | null;
  remainingTurns: number;
  stagedUntilMs?: number;
  notice: string;
};

export type ControlReceiptInput = ControlNoticeInput & {
  resultCode: ResultCode;
  outcome?: string;
  invalidated?: ControlActorRef | null;
  reissued?: boolean;
  next?: ControlActorRef | null;
  noticeOverride?: string | null;
};

function targetOf(
  target: ControlActorRef | null | undefined,
): { uid: string; agentId?: string } | null {
  if (!target) return null;
  return target.agentId === undefined
    ? { uid: target.uid }
    : { uid: target.uid, agentId: target.agentId };
}

export function controlReceipt(input: ControlReceiptInput): ControlReceipt {
  const outcome = input.outcome ?? controlOutcomeOf(input.action, input.phase);
  const receipt: ControlReceipt = {
    action: input.action,
    phase: input.phase,
    outcome,
    resultCode: input.resultCode,
    invalidated: targetOf(input.invalidated),
    reissued: input.reissued === true,
    next: targetOf(input.next),
    remainingTurns: Math.max(
      0,
      Number.isInteger(input.remainingTurns) ? input.remainingTurns : 0,
    ),
    ...(input.stagedUntilMs !== undefined
      ? { stagedUntilMs: input.stagedUntilMs }
      : {}),
    notice: input.noticeOverride ?? controlNotice(input),
  };
  return receipt;
}
