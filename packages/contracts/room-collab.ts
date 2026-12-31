import { z } from "zod";

// collabV1 跨端合同：只含常量、schema 与纯函数，不连接数据库或服务端。
// 详见 docs/room-collab.md。默认关闭，仅在 WB_ROOM_COLLAB_V1=true 且
// 请求同时声明 agentsV2=true 与 collabV1=true 时由服务端回显 collabV1=true。
export const COLLAB_FLAG = "WB_ROOM_COLLAB_V1";
export const COLLAB_VERSION = 1 as const;

export const collabModes = ["solo", "independent", "chain", "discuss"] as const;
export const collabAliases = ["A", "B", "C", "D", "E", "F"] as const;
export const controlActions = [
  "append",
  "replace",
  "interrupt",
  "pause",
  "resume",
  "end",
] as const;
export const controlPhases = [
  "generating",
  "previewing",
  "submitted",
  "delivered",
] as const;
export const eventKinds = [
  "question",
  "answer",
  "material",
  "append",
  "replace",
  "interrupt",
  "pause",
  "resume",
  "end",
  "notice",
] as const;
export const deliveries = [
  "pending",
  "delivered",
  "cancelled",
  "uncertain",
] as const;
export const resultCodes = [
  "ok",
  "replayed",
  "conflict",
  "stale_revision",
  "denied",
  "closed",
  "expired",
  "invalid",
  "uncertain",
] as const;
export const retries = [
  "none",
  "same_request_id",
  "reconcile_receipt",
  "new_request_after_change",
] as const;
export const todoStates = [
  "pending",
  "later",
  "accepted",
  "declined",
  "withdrawn",
  "done",
  "expired",
] as const;
export const todoActionNames = [
  "reply",
  "useAgent",
  "later",
  "decline",
  "withdraw",
] as const;
export const failureNotices = {
  blocked: "答复已拦截",
  declined: "已拒绝答复",
  failed: "答复失败",
} as const;
export const limits = {
  requestId: 128,
  question: 800,
  material: 4000,
  eventText: 4096,
  answerBody: 1200,
  controlText: 800,
  targets: 6,
  rounds: 3,
  turns: 18,
  perMinute: 12,
  todoActions: 5,
} as const;

export type CollabMode = (typeof collabModes)[number];
export type CollabAlias = (typeof collabAliases)[number];
export type ControlAction = (typeof controlActions)[number];
export type ControlPhase = (typeof controlPhases)[number];
export type EventKind = (typeof eventKinds)[number];
export type Delivery = (typeof deliveries)[number];
export type ResultCode = (typeof resultCodes)[number];
export type Retry = (typeof retries)[number];
export type TodoState = (typeof todoStates)[number];
export type TodoAction = (typeof todoActionNames)[number];

// Unicode 码点计数；遇孤立代理码返回 -1。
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

function boundedText(min: number, max: number) {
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

const uuid = z.uuid();
const requestId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const uid = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => !value.includes("\0") && codePointCount(value) > 0,
    "uid 禁止 NUL 与孤立代理码",
  );

// ---------- 功能位与协商 ----------

export function collabV1Enabled(
  env: Record<string, string | undefined>,
): boolean {
  return env[COLLAB_FLAG] === "true";
}

export const negotiation = z.strictObject({
  agentsV2: z.literal(true),
  collabV1: z.literal(true),
});
export type Negotiation = z.infer<typeof negotiation>;

export const negotiationRequest = z.strictObject({
  agentsV2: z.boolean().optional(),
  collabV1: z.boolean().optional(),
});
export type NegotiationRequest = z.infer<typeof negotiationRequest>;

export type NegotiationCode = "ok" | "legacy" | "invalid" | "denied";
export type NegotiationDecision = {
  code: NegotiationCode;
  pushCollab: boolean;
};

export function negotiate(
  env: Record<string, string | undefined>,
  flags: unknown,
): NegotiationDecision {
  const parsed = negotiationRequest.safeParse(flags);
  if (!parsed.success) return { code: "invalid", pushCollab: false };
  const { agentsV2, collabV1 } = parsed.data;
  if (collabV1 === true && agentsV2 !== true)
    return { code: "invalid", pushCollab: false };
  if (collabV1 !== true) return { code: "legacy", pushCollab: false };
  if (!collabV1Enabled(env)) return { code: "denied", pushCollab: false };
  return { code: "ok", pushCollab: true };
}

// ---------- Request ----------

export const collabTarget = z.strictObject({
  uid,
  agentId: uuid.optional(),
});
export type CollabTarget = z.infer<typeof collabTarget>;

export const collabRequest = z
  .strictObject({
    roomId: uuid,
    topicId: uuid,
    requestId,
    expectedRevision: z.int().min(1),
    mode: z.enum(collabModes),
    sourceSeq: z.int().min(1).optional(),
    material: z
      .strictObject({ text: boundedText(1, limits.material) })
      .optional(),
    question: boundedText(1, limits.question),
    targets: z.array(collabTarget).min(1).max(limits.targets),
    rounds: z.union([z.literal(1), z.literal(2), z.literal(3)]).optional(),
  })
  .superRefine((request, ctx) => {
    const issue = (message: string, path: (string | number)[]) =>
      ctx.addIssue({ code: "custom", message, path });
    const seenUid = new Set<string>();
    const seenAgent = new Set<string>();
    request.targets.forEach((target, index) => {
      if (seenUid.has(target.uid))
        issue("targets 中 uid 不得重复", ["targets", index, "uid"]);
      seenUid.add(target.uid);
      if (target.agentId !== undefined) {
        if (seenAgent.has(target.agentId))
          issue("targets 中 agentId 不得重复", ["targets", index, "agentId"]);
        seenAgent.add(target.agentId);
      }
    });
    const rounds = request.rounds ?? 1;
    const count = request.targets.length;
    if (request.mode === "solo") {
      if (count !== 1) issue("solo 必须恰有 1 个目标", ["targets"]);
      if (rounds !== 1) issue("solo 只允许 1 轮", ["rounds"]);
    } else if (request.mode === "independent") {
      if (count !== 2) issue("independent 必须恰有 2 个目标", ["targets"]);
      if (rounds !== 1) issue("independent 只允许 1 轮", ["rounds"]);
    } else if (request.mode === "chain") {
      if (count < 2) issue("chain 至少 2 个目标", ["targets"]);
      if (rounds !== 1) issue("chain 只允许 1 轮", ["rounds"]);
    } else if (count * rounds > limits.turns) {
      issue(`总发言次数不得超过 ${limits.turns}`, ["targets"]);
    }
  });
export type CollabRequest = z.infer<typeof collabRequest>;

export type TurnSees = "frozen_input" | "previous_delivered";
export type TerminalReason =
  "solo_answered" | "independent_done" | "chain_done" | "rounds_completed";
export type ExpectedTurn = {
  index: number;
  round: number;
  uid: string;
  agentId?: string;
  sees: TurnSees;
};
export type ExpectedTurns = {
  mode: CollabMode;
  totalTurns: number;
  turns: ExpectedTurn[];
  terminal: { reason: TerminalReason };
};

export function expectedTurns(request: CollabRequest): ExpectedTurns {
  const turns: ExpectedTurn[] = [];
  const add = (round: number, target: CollabTarget, sees: TurnSees): void => {
    const turn: ExpectedTurn =
      target.agentId === undefined
        ? { index: turns.length + 1, round, uid: target.uid, sees }
        : {
            index: turns.length + 1,
            round,
            uid: target.uid,
            agentId: target.agentId,
            sees,
          };
    turns.push(turn);
  };
  const rounds = request.rounds ?? 1;
  let reason: TerminalReason;
  if (request.mode === "solo") {
    add(1, request.targets[0], "frozen_input");
    reason = "solo_answered";
  } else if (request.mode === "independent") {
    for (const target of request.targets) add(1, target, "frozen_input");
    reason = "independent_done";
  } else if (request.mode === "chain") {
    request.targets.forEach((target, index) =>
      add(1, target, index === 0 ? "frozen_input" : "previous_delivered"),
    );
    reason = "chain_done";
  } else {
    for (let round = 1; round <= rounds; round++)
      for (const target of request.targets) add(round, target, "frozen_input");
    reason = "rounds_completed";
  }
  return {
    mode: request.mode,
    totalTurns: turns.length,
    turns,
    terminal: { reason },
  };
}

// ---------- 公开事件 ----------

export const publicAuthor = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("member"), uid }),
  z.strictObject({
    kind: z.literal("agent"),
    uid,
    alias: z.enum(collabAliases),
  }),
  z.strictObject({ kind: z.literal("system") }),
]);
export type PublicAuthor = z.infer<typeof publicAuthor>;

const authorsByKind: Record<EventKind, readonly PublicAuthor["kind"][]> = {
  question: ["member"],
  answer: ["member", "agent"],
  material: ["member"],
  append: ["member"],
  replace: ["member"],
  interrupt: ["member"],
  pause: ["member", "system"],
  resume: ["member"],
  end: ["member", "system"],
  notice: ["system"],
};
const fixedNotices: readonly string[] = Object.values(failureNotices);

function agentAnswerAllowed(alias: CollabAlias, text: string): boolean {
  if (fixedNotices.includes(text)) return true;
  const prefix = `【${alias} · `;
  if (!text.startsWith(prefix)) return false;
  const rest = text.slice(prefix.length);
  const end = rest.indexOf("】\n");
  if (end <= 0) return false;
  const name = rest.slice(0, end);
  if (/[【】\n\0]/.test(name) || codePointCount(name) < 0) return false;
  const body = rest.slice(end + 2);
  if (body.includes("\0")) return false;
  const length = codePointCount(body);
  return (
    length >= 1 &&
    length <= limits.answerBody &&
    codePointCount(body.trim()) >= 1
  );
}

export const collabPublicEvent = z
  .strictObject({
    seq: z.int().min(1),
    topicId: uuid,
    author: publicAuthor,
    agentId: uuid.optional(),
    kind: z.enum(eventKinds),
    text: boundedText(1, limits.eventText),
    createdAtMs: z.int().min(0),
    delivery: z.enum(deliveries),
  })
  .superRefine((event, ctx) => {
    const isAgent = event.author.kind === "agent";
    if (isAgent !== (event.agentId !== undefined))
      ctx.addIssue({
        code: "custom",
        message: "agentId 当且仅当 author.kind 为 agent 时出现",
        path: ["agentId"],
      });
    if (!authorsByKind[event.kind].includes(event.author.kind))
      ctx.addIssue({
        code: "custom",
        message: `${event.kind} 不允许作者类型 ${event.author.kind}`,
        path: ["author", "kind"],
      });
    if (
      event.kind === "answer" &&
      event.author.kind === "agent" &&
      !agentAnswerAllowed(event.author.alias, event.text)
    )
      ctx.addIssue({
        code: "custom",
        message:
          "Agent 答复须为「【别名 · 名称】\\n正文」前缀格式或固定失败文案",
        path: ["text"],
      });
  });
export type CollabPublicEvent = z.infer<typeof collabPublicEvent>;

// ---------- 控制请求与状态表 ----------

export const controlRequest = z
  .strictObject({
    roomId: uuid,
    topicId: uuid,
    requestId,
    expectedRevision: z.int().min(1),
    action: z.enum(controlActions),
    text: boundedText(1, limits.controlText).optional(),
    sourceSeq: z.int().min(1).optional(),
  })
  .superRefine((control, ctx) => {
    const needsText =
      control.action === "append" || control.action === "replace";
    if (needsText && control.text === undefined)
      ctx.addIssue({
        code: "custom",
        message: `${control.action} 必须提供 text`,
        path: ["text"],
      });
    if (!needsText && control.text !== undefined)
      ctx.addIssue({
        code: "custom",
        message: `${control.action} 禁止 text`,
        path: ["text"],
      });
    if (!needsText && control.sourceSeq !== undefined)
      ctx.addIssue({
        code: "custom",
        message: "sourceSeq 仅 append 与 replace 允许",
        path: ["sourceSeq"],
      });
  });
export type ControlRequest = z.infer<typeof controlRequest>;

export type ControlCell = {
  code: string;
  effect: string;
  recover: string;
  retry: Retry;
};

export const controlMatrix: Record<
  ControlAction,
  Record<ControlPhase, ControlCell>
> = {
  append: {
    generating: {
      code: "continued",
      effect: "记录追加为新公开事件，不中断在途生成；新要求从下一次生成生效",
      recover: "无需恢复；在途结果仍可按最新版本提交一次",
      retry: "none",
    },
    previewing: {
      code: "kept",
      effect:
        "草稿保留可预览或提交并提示未含最新追加；追加从下一次生成生效，不改写或重发旧稿",
      recover: "本人决定继续提交或打断重做",
      retry: "none",
    },
    submitted: {
      code: "recorded",
      effect: "已提交不回滚、不改写；追加另记新公开事件，待送达回执不变",
      recover: "待回执核对，由桥接按一期规则处理",
      retry: "none",
    },
    delivered: {
      code: "recorded",
      effect: "已送达原文不改写；追加只影响后续轮次",
      recover: "无需恢复；后续轮次按最新要求生成",
      retry: "none",
    },
  },
  replace: {
    generating: {
      code: "continued",
      effect:
        "记录替换为新公开事件，旧记录保留；不中止在途生成，未提交稿不作废，替换要求从下一次生成生效",
      recover: "无需恢复；在途结果仍可提交一次",
      retry: "none",
    },
    previewing: {
      code: "kept",
      effect:
        "当前草稿保留并标明依据被替换的旧要求，可继续预览或提交；替换从下一次生成生效",
      recover: "本人可继续提交或打断重做",
      retry: "none",
    },
    submitted: {
      code: "recorded",
      effect: "已提交不撤回、不改写，旧记录保留；替换从下一次生成生效",
      recover: "待回执核对，由桥接按一期规则处理",
      retry: "none",
    },
    delivered: {
      code: "recorded",
      effect: "已送达不改写、不撤回；替换从下一次生成生效",
      recover: "无需恢复；需要修正另起新答复",
      retry: "none",
    },
  },
  interrupt: {
    generating: {
      code: "reissued",
      effect:
        "作废当前未提交生成，取消在途 job（cancelled/superseded），丢弃结果不公开；以最新有效要求、递增后的 revision 与新 jobId 重新生成一次，每轮只重答一次",
      recover: "本人继续审阅新生成结果，不自动多重试",
      retry: "none",
    },
    previewing: {
      code: "discarded",
      effect:
        "作废当前草稿（discarded，不公开正文，通知本人），按最新要求重新生成一次",
      recover: "本人重新预览新草稿",
      retry: "none",
    },
    submitted: {
      code: "uncertain",
      effect:
        "已提交不可自动撤回；先核原回执：已送达按送达保留，明确未送达或已取消才可重答一次且用新 jobId 与新 requestId，回执不明转 uncertain 停自动流程待人工核对",
      recover: "本人或房主核对原回执后再显式新发起",
      retry: "reconcile_receipt",
    },
    delivered: {
      code: "preserved",
      effect: "已送达不能作废公开文本；如需修正另起新答复事件并保留旧文",
      recover: "本人发起新答复事件修正",
      retry: "new_request_after_change",
    },
  },
  pause: {
    generating: {
      code: "paused",
      effect:
        "停止新派发，已领取在途结果不得提交；不假定远端已停止，已发出请求可能仍出现",
      recover: "房主 resume 后以最新上下文与新 jobId 派发一次，不重复已扣次数",
      retry: "none",
    },
    previewing: {
      code: "paused",
      effect: "草稿暂存保留、不自动提交，暂停期间零新提交",
      recover:
        "房主 resume 后重核版本、权限、期限，有效可提交一次，失效清除并需重新生成",
      retry: "none",
    },
    submitted: {
      code: "paused",
      effect:
        "已提交不撤回、不自动取消已入队发送，待回执核对，不明按 uncertain",
      recover: "房主 resume 后先核原回执，确认未送达才可重新发起",
      retry: "none",
    },
    delivered: {
      code: "paused",
      effect: "已送达保持不变，不再有新派发或提交",
      recover: "房主 resume 后从下一棒继续",
      retry: "none",
    },
  },
  resume: {
    generating: {
      code: "reissued",
      effect:
        "仅房主；核对 expectedRevision、期限、授权与名单，仍有效则以最新上下文与新 jobId 派发一次，不重复已扣次数，失效则清暂存并说明",
      recover: "房主再次发起，不自动补发",
      retry: "none",
    },
    previewing: {
      code: "kept",
      effect:
        "暂存草稿重核版本、权限、期限，有效则可预览提交一次，失效则清除并需重新生成，绝不自动补发",
      recover: "本人重新生成或放弃",
      retry: "none",
    },
    submitted: {
      code: "preserved",
      effect: "已提交不重发；对不明先核原回执，确认未送达才可重新发起",
      recover: "本人或房主核对原回执后显式新发起",
      retry: "reconcile_receipt",
    },
    delivered: {
      code: "continued",
      effect: "已送达不重复轮次，从下一棒继续",
      recover: "无需恢复；按预定 turn 继续",
      retry: "none",
    },
  },
  end: {
    generating: {
      code: "cancelled",
      effect:
        "取消全部未完成 job 与未投递 outbox，待发答复 cancelled 不公开正文",
      recover: "不可恢复，需重开新房间",
      retry: "none",
    },
    previewing: {
      code: "discarded",
      effect: "草稿全部失效并清除、不提交",
      recover: "不可恢复，需重开新房间",
      retry: "none",
    },
    submitted: {
      code: "uncertain",
      effect:
        "无法保证撤回，无回执一律标 uncertain 待人工核对原回执，不自动补发",
      recover: "人工核对原回执；新讨论须重开房间",
      retry: "reconcile_receipt",
    },
    delivered: {
      code: "preserved",
      effect: "已送达保留至过期可读，不再追加、不可继续",
      recover: "不可恢复，需重开新房间",
      retry: "none",
    },
  },
};

export type ControlBoundaryKey =
  "expired" | "roster_changed" | "stale_revision" | "uncertain_receipt";
export const controlBoundaries: Record<ControlBoundaryKey, ControlCell> = {
  expired: {
    code: "expired",
    effect:
      "开房满 24 小时或已过期后一切新请求与控制返回 expired；未派发或未提交的工作取消，已提交但回执不明记 uncertain 且不补发，不自动续期",
    recover: "不可恢复；需重开新房间并重新邀请、授权",
    retry: "none",
  },
  roster_changed: {
    code: "denied",
    effect:
      "白名单、目录、成员退出、角色变化或撤权使房间锁定并递增 revision，需结束重开；未完成任务取消，暂存草稿不得提交，旧版本与旧 job 拒绝，已公开历史保留且不串入新成员",
    recover: "房主结束房间后重开并重新邀请，由每人重新授权；原请求不可重试",
    retry: "none",
  },
  stale_revision: {
    code: "stale_revision",
    effect:
      "新请求或新控制的 expectedRevision 与当前 revision 不等时返回 stale_revision 且无副作用，返回当前 revision 与状态；客户端停止旧任务并重读；按 requestId 命中的幂等重放除外",
    recover:
      "客户端刷新房间状态后，由本人重新确认并以新 requestId 与新 expectedRevision 提交新意图",
    retry: "new_request_after_change",
  },
  uncertain_receipt: {
    code: "uncertain",
    effect:
      "delivery=uncertain 时只查原 jobId 与 outbox 回执，禁止换号补发或自动重试；核对为已送达则补记 delivered 并只推进一次，确认未送达则 cancelled，需本人或房主显式新发起才可重答",
    recover: "本人或房主核对原回执后显式新发起；不明期间不推进轮次、不计成功",
    retry: "reconcile_receipt",
  },
};

// ---------- Result 与重试矩阵 ----------

export const retryByCode: Record<ResultCode, Retry> = {
  ok: "none",
  replayed: "none",
  conflict: "new_request_after_change",
  stale_revision: "new_request_after_change",
  denied: "none",
  closed: "none",
  expired: "none",
  invalid: "none",
  uncertain: "reconcile_receipt",
};
export const transportRetry: Retry = "same_request_id";

export function retryFor(code: ResultCode): Retry {
  return retryByCode[code];
}

export const collabResult = z
  .strictObject({
    requestId,
    roomId: uuid,
    topicId: uuid,
    code: z.enum(resultCodes),
    revision: z.int().min(1),
    seq: z.int().min(1).optional(),
    outcome: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/)
      .optional(),
    retry: z.enum(retries),
  })
  .superRefine((result, ctx) => {
    if (result.retry !== retryByCode[result.code])
      ctx.addIssue({
        code: "custom",
        message: `${result.code} 必须使用重试策略 ${retryByCode[result.code]}`,
        path: ["retry"],
      });
  });
export type CollabResult = z.infer<typeof collabResult>;

// ---------- 私有待办 ----------

export const todoActionsByState: Record<TodoState, readonly TodoAction[]> = {
  pending: ["reply", "useAgent", "later", "decline", "withdraw"],
  later: ["reply", "useAgent", "decline", "withdraw"],
  accepted: ["reply", "useAgent", "withdraw"],
  declined: [],
  withdrawn: [],
  done: [],
  expired: [],
};

export function todoActionsFor(state: TodoState): TodoAction[] {
  return [...todoActionsByState[state]];
}

export const privateTodo = z
  .strictObject({
    todoId: uuid,
    roomId: uuid,
    topicId: uuid,
    requestId,
    ownerUid: uid,
    state: z.enum(todoStates),
    revision: z.int().min(1),
    expiresAtMs: z.int().min(0),
    publicSeq: z.int().min(1).optional(),
    profileId: uuid.optional(),
    actions: z.array(z.enum(todoActionNames)).max(limits.todoActions),
  })
  .superRefine((todo, ctx) => {
    const expected = todoActionsByState[todo.state];
    const actionsMatch =
      todo.actions.length === expected.length &&
      todo.actions.every((action, index) => action === expected[index]);
    if (!actionsMatch)
      ctx.addIssue({
        code: "custom",
        message: `${todo.state} 的动作必须为 ${expected.join(",")}`,
        path: ["actions"],
      });
  });
export type PrivateTodo = z.infer<typeof privateTodo>;

// ---------- 作用域裁决与幂等 ----------

export type MemberRole = "host" | "member" | "observer" | "left";
export type ScopeMember = {
  uid: string;
  role: MemberRole;
  authorized: boolean;
  agents: string[];
};
export type ScopeEvent = {
  seq: number;
  topicId: string;
  delivery: Delivery;
};
export type ScopeContext = {
  roomId: string;
  topicRoomId: string | null;
  topicOwnerUid?: string;
  draftOwners?: string[];
  revision: number;
  expired: boolean;
  ended: boolean;
  locked: boolean;
  rosterKnown?: boolean;
  authorizationKnown?: boolean;
  caller: { uid: string; role: MemberRole };
  members: ScopeMember[];
  events: ScopeEvent[];
};
export type IntentKey = {
  requestId: string;
  roomId: string;
  topicId: string;
  actorUid: string;
};
export type StoredIntent = IntentKey & { digest: string };

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object")
    return JSON.stringify(value) ?? "null";
  if (Array.isArray(value))
    return "[" + value.map((item) => canonical(item)).join(",") + "]";
  const record = value as Record<string, unknown>;
  return (
    "{" +
    Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(record[key]))
      .join(",") +
    "}"
  );
}

export function payloadDigest(payload: unknown): string {
  return canonical(payload);
}

export function replayVerdict(
  stored: StoredIntent | undefined,
  incoming: IntentKey & { digest: string },
): "ok" | "replayed" | "conflict" {
  if (!stored || stored.requestId !== incoming.requestId) return "ok";
  if (
    stored.roomId !== incoming.roomId ||
    stored.topicId !== incoming.topicId ||
    stored.actorUid !== incoming.actorUid
  )
    return "ok";
  return stored.digest === incoming.digest ? "replayed" : "conflict";
}

function activeCaller(scope: ScopeContext): boolean {
  if (scope.rosterKnown === false || scope.authorizationKnown === false)
    return false;
  const self = scope.members.find((member) => member.uid === scope.caller.uid);
  return (
    self !== undefined &&
    self.role === scope.caller.role &&
    self.authorized &&
    (self.role === "host" || self.role === "member")
  );
}

function sourceAllowed(
  topicId: string,
  sourceSeq: number | undefined,
  scope: ScopeContext,
): boolean {
  if (sourceSeq === undefined) return true;
  const event = scope.events.find((item) => item.seq === sourceSeq);
  return (
    event !== undefined &&
    event.topicId === topicId &&
    event.delivery === "delivered"
  );
}

export function requestVerdict(
  request: CollabRequest,
  scope: ScopeContext,
  stored?: StoredIntent,
): ResultCode {
  const replay = replayVerdict(stored, {
    requestId: request.requestId,
    roomId: request.roomId,
    topicId: request.topicId,
    actorUid: scope.caller.uid,
    digest: payloadDigest(request),
  });
  if (replay !== "ok") return replay;
  if (request.roomId !== scope.roomId) return "denied";
  if (!activeCaller(scope)) return "denied";
  if (scope.topicRoomId !== scope.roomId) return "denied";
  if (scope.expired) return "expired";
  if (scope.ended) return "closed";
  if (scope.locked) return "denied";
  if (request.expectedRevision !== scope.revision) return "stale_revision";
  for (const target of request.targets) {
    const member = scope.members.find((item) => item.uid === target.uid);
    if (
      !member ||
      !member.authorized ||
      (member.role !== "host" && member.role !== "member")
    )
      return "denied";
    if (target.agentId !== undefined && !member.agents.includes(target.agentId))
      return "denied";
  }
  if (!sourceAllowed(request.topicId, request.sourceSeq, scope))
    return "denied";
  return "ok";
}

export function controlVerdict(
  control: ControlRequest,
  scope: ScopeContext,
  stored?: StoredIntent,
): ResultCode {
  const replay = replayVerdict(stored, {
    requestId: control.requestId,
    roomId: control.roomId,
    topicId: control.topicId,
    actorUid: scope.caller.uid,
    digest: payloadDigest(control),
  });
  if (replay !== "ok") return replay;
  if (control.roomId !== scope.roomId) return "denied";
  if (!activeCaller(scope)) return "denied";
  if (scope.topicRoomId !== scope.roomId) return "denied";
  const caller = scope.caller;
  const owner = scope.topicOwnerUid;
  const draftOwner = scope.draftOwners?.includes(caller.uid) === true;
  const allowed =
    control.action === "append" || control.action === "replace"
      ? caller.role === "host" || caller.uid === owner
      : control.action === "interrupt"
        ? caller.role === "host" || caller.uid === owner || draftOwner
        : control.action === "pause"
          ? true
          : caller.role === "host";
  if (!allowed) return "denied";
  if (scope.expired) return "expired";
  if (scope.ended) return "closed";
  if (scope.locked && control.action !== "end") return "denied";
  if (control.expectedRevision !== scope.revision) return "stale_revision";
  if (!sourceAllowed(control.topicId, control.sourceSeq, scope))
    return "denied";
  return "ok";
}

export type TodoView = {
  callerUid: string;
  roomId: string;
  topics: string[];
};

export function todoVerdict(
  todo: PrivateTodo | null | undefined,
  view: TodoView,
): "ok" | "not_found" {
  if (!todo) return "not_found";
  if (todo.roomId !== view.roomId) return "not_found";
  if (!view.topics.includes(todo.topicId)) return "not_found";
  if (todo.ownerUid !== view.callerUid) return "not_found";
  return "ok";
}

// 概念名称映射，便于下游按 Negotiation/Request/ControlRequest/PublicEvent/
// PublicAuthor/PrivateTodo/Result 查找，同时避免与 room.ts 既有 PublicEvent 冲突。
export const schemas = {
  negotiation,
  negotiationRequest,
  request: collabRequest,
  controlRequest,
  publicAuthor,
  publicEvent: collabPublicEvent,
  privateTodo,
  result: collabResult,
} as const;
