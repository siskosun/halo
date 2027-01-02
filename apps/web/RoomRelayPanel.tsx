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
import {
  RELAY_DEFAULT_LIMIT,
  RELAY_MAX_LIMIT,
  RELAY_MIN_LIMIT,
  relayBlockReasonLabels,
  relayDeliveryStates,
  relayPartyRoles,
  relayRoleLabels,
  relayRoundName,
  relayRoundOutcomes,
  relaySamples,
  relayTerminalPhases,
  type RelayParty,
  type RelayPartyRole,
  type RelayRound,
  type RelayScope,
  type RelayView,
} from "../../packages/domain/room-relay.ts";
import {
  parseRelayInstruction,
  type RelayDraftCandidate,
  type RelayDraftRole,
} from "../../packages/domain/room-intent.ts";

// D03 (#164): 接力面板。从原话题的已投递消息发起接力，在同一页面看授权
// （谁已同意、在等谁、有效期）、每轮证据（输入/交付版本、验证依据、结果、
// 责任人）和失败去向（转人工 / 调整范围后再申请）。只调用 /rooms/:id/relays*
// 网页接口；不调用设备 RPC、模型或外域。草稿只保存在当前页面，确认前不提交；
// 个人材料与成果细节不进入列表或群。

const deadlineText = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
const timeText = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
const cp = (value: string) => Array.from(value).length;
const cut = (value: string, max: number) => {
  const list = Array.from(value);
  return list.length > max ? list.slice(0, max).join("") : value;
};
const roleOf = (m: Member) => m.role ?? (m.slot === "A" ? "host" : "member");

export type RelayEventMark = { eventKey: string; atMs: number };
export type WebRelayView = RelayView & {
  events: RelayEventMark[];
  escalation?: { taskId: string; atMs: number };
};
export type RelayInputOption = {
  artifactId: string;
  version: number;
  taskId: string;
  title: string;
  atMs: number;
};
export type RelayListData = {
  relays: WebRelayView[];
  inputs: RelayInputOption[];
  create: boolean;
  serverNowMs: number;
};
export type RelayPick = {
  topicId: string;
  sourceSeq: number;
  text: string;
  nonce: number;
};

// ---------- 固定文案（测试与界面共用；不得把通知送达写成工作成功） ----------

export const relayUiText = {
  staticNote:
    "这里的操作只登记接力授权、状态与证据，不启动本机或他人的执行、工具或模型，也不会自动发群。",
  personalNote: "仅本房间成员可见；个人材料不进群，草稿不会外发。",
  empty:
    "暂无接力：可在已投递消息旁点「转接力」发起；草稿只保留在当前页面，确认前不提交。",
  pickFirst: "请先从一条已投递消息选择「转接力」",
  pendingNote:
    "等待对方同意期间保留原话题与已发记录：可以切题、返回或取消；取消只结束本次接力，历史仍保留。",
  draftNote: "确认前只保存草稿，不提交、不写授权；取消返回原失败记录。",
  draftSaved: "草稿已保存（仅本页面，不会提交或外发）。",
  draftCancelled: "已取消新申请，返回原失败记录；没有创建新接力。",
  deliverySeparate: "送达状态单独显示，不代表业务结果。",
  terminalNote:
    "接力终态是业务结论，不等于通知结果：通知送达成功不代表工作成功。",
  readOnlyObserver: "旁听只读：不能发起、同意或改变接力。",
  readOnlyEnded: "房间已结束，只读。",
  noPermission: "没有此操作权限，请核对当前角色。",
  sourceMissing: "原消息不在当前可见范围，已切到原话题核对或稍后重试。",
  limitPrefix: "复测未通过，已用完 ",
  limitSuffix: " 次修复机会，待负责人决定",
  stagesTitle: "两轮依据",
  roundsTitle: "每轮证据",
  awaitingTitle: "等待同意",
  scopeTitle: "授权范围",
  draftTitle: "新接力申请（草稿）",
  renewTitle: "调整范围后再申请（新 ID，新草稿）",
} as const;

export const relayLimitText = (limit: number) =>
  relayUiText.limitPrefix + limit + relayUiText.limitSuffix;

export const relayOutcomeLabels: Record<string, string> = {
  passed: "通过",
  not_reproduced: "未复现",
  defect_confirmed: "确认缺陷",
  failed: "未通过",
};

export const relayDeliveryLabels: Record<string, string> = {
  pending: "交付待核对",
  delivered: "交付已核对",
  version_mismatch: "交付版本不符",
};

export const relayActionLabels: Record<string, string> = {
  consent: "本人同意",
  reject: "拒绝",
  revoke: "取消本次接力",
  resume: "恢复接力",
  escalate: "转人工",
  adjust: "调整范围后再申请",
};

export type RelayStatusBucket =
  | "pending"
  | "running"
  | "awaiting_retest"
  | "paused"
  | "blocked"
  | "passed"
  | "not_reproduced"
  | "failed"
  | "stopped";

export function relayStatusOf(
  view: Pick<RelayView, "phase" | "attempt" | "limit" | "blockReason">,
): { bucket: RelayStatusBucket; label: string } {
  switch (view.phase) {
    case "pending_consent":
      return { bucket: "pending", label: "等待各方本人同意" };
    case "check":
      return { bucket: "running", label: "首测中（不计修复次数）" };
    case "fix":
      return {
        bucket: "running",
        label: "修订中（第 " + Math.max(1, view.attempt) + " 轮）",
      };
    case "retest":
      return {
        bucket: "awaiting_retest",
        label: "修复待复测（第 " + Math.max(1, view.attempt) + " 轮）",
      };
    case "paused":
      return { bucket: "paused", label: "已暂停" };
    case "blocked":
      return {
        bucket: "blocked",
        label:
          "已阻塞：" +
          relayBlockReasonLabels[
            (view.blockReason ??
              "disconnected") as keyof typeof relayBlockReasonLabels
          ],
      };
    case "passed":
      return { bucket: "passed", label: "复测通过" };
    case "not_reproduced":
      return { bucket: "not_reproduced", label: "未复现" };
    case "limit_reached":
      return { bucket: "failed", label: relayLimitText(view.limit) };
    case "stopped":
      return { bucket: "stopped", label: "已停止" };
    default:
      return { bucket: "stopped", label: "状态未知" };
  }
}

export const relayStatusBuckets: readonly RelayStatusBucket[] = [
  "pending",
  "running",
  "awaiting_retest",
  "paused",
  "blocked",
  "passed",
  "not_reproduced",
  "failed",
  "stopped",
];

export type RelayUiAction =
  "consent" | "reject" | "revoke" | "resume" | "escalate" | "adjust";
export type RelayActionContext = { observer?: boolean; ended?: boolean };

export function roleUid(
  participants: RelayView["participants"],
  role: RelayPartyRole,
) {
  if (role === "proposer") return participants.proposerUid;
  if (role === "tester") return participants.testerUid;
  if (role === "fixer") return participants.fixerUid;
  return participants.acceptorUid;
}

// 操作矩阵：只按本人角色给按钮；host 不代行；旁听/已结束只读。
export function relayActionsFor(
  view: Pick<WebRelayView, "phase" | "participants" | "parties">,
  uid: string,
  ctx: RelayActionContext = {},
): RelayUiAction[] {
  if (ctx.observer || ctx.ended) return [];
  const out: RelayUiAction[] = [];
  const proposer = view.participants.proposerUid === uid;
  const terminal = (relayTerminalPhases as readonly string[]).includes(
    view.phase,
  );
  if (view.phase === "pending_consent") {
    const own = view.parties.filter((party) => party.uid === uid);
    if (own.some((party) => party.state === "required")) out.push("consent");
    if (
      own.some(
        (party) => party.role !== "proposer" && party.state === "required",
      )
    )
      out.push("reject");
    if (proposer) out.push("revoke");
    return out;
  }
  if (terminal) {
    if (view.phase === "limit_reached" && proposer)
      out.push("escalate", "adjust");
    return out;
  }
  if (proposer) {
    if (view.phase === "paused") out.push("resume");
    out.push("revoke");
  }
  return out;
}

export function relayAwaiting(
  view: Pick<WebRelayView, "parties" | "participants">,
): { role: RelayPartyRole; uid: string }[] {
  return relayPartyRoles
    .map((role) => ({
      role,
      uid: roleUid(view.participants, role),
    }))
    .filter((item) => {
      const party = view.parties.find((row) => row.role === item.role);
      return !party || party.state !== "confirmed" || !party.consent;
    });
}

export function lastRetestOf(view: Pick<WebRelayView, "rounds">):
  | {
      roundNo: number;
      kind: string;
      artifactId: string;
      version: number;
      atMs: number;
    }
  | undefined {
  const delivered = view.rounds.filter(
    (round) =>
      round.deliveryState === "delivered" &&
      typeof round.deliveredArtifactId === "string" &&
      typeof round.deliveredArtifactVersion === "number",
  );
  const pick =
    [...delivered].reverse().find((round) => round.kind === "retest") ??
    delivered[delivered.length - 1];
  if (!pick || !pick.deliveredArtifactId || !pick.deliveredArtifactVersion)
    return undefined;
  return {
    roundNo: pick.roundNo,
    kind: pick.kind,
    artifactId: pick.deliveredArtifactId,
    version: pick.deliveredArtifactVersion,
    atMs: pick.deliveredAtMs ?? pick.closedAtMs ?? pick.createdAtMs,
  };
}

export type RelayAttemptGroup = {
  attemptNo: number;
  fix?: RelayRound;
  retest?: RelayRound;
};

// 「两轮依据」：按修复次数分组，首测单列。修复上限 1–2，绝不显示第三轮。
export function relayAttemptGroups(
  view: Pick<WebRelayView, "rounds" | "limit">,
): { check?: RelayRound; attempts: RelayAttemptGroup[] } {
  const check = view.rounds.find((round) => round.kind === "check");
  const attempts: RelayAttemptGroup[] = [];
  for (let attemptNo = 1; attemptNo <= view.limit; attemptNo++) {
    attempts.push({
      attemptNo,
      fix: view.rounds.find(
        (round) => round.kind === "fix" && round.attemptNo === attemptNo,
      ),
      retest: view.rounds.find(
        (round) => round.kind === "retest" && round.attemptNo === attemptNo,
      ),
    });
  }
  return { check, attempts };
}

// ---------- 新申请草稿 ----------

export type RelayDraftForm = {
  mode: "fresh" | "renew";
  requestId: string;
  fromRelayId?: string;
  instruction: string;
  goal: string;
  acceptance: string;
  testerUid: string;
  fixerUid: string;
  acceptorUid: string;
  hours: string;
  inputArtifactId: string;
  inputArtifactVersion: number;
  limit: number;
  note: string;
};

export type RelayDraftContext = {
  proposerUid: string;
  topicId: string;
  sourceSeq: number;
  nowMs: number;
  inputs: RelayInputOption[];
};

export type RelayDraftOutcome =
  | {
      ok: true;
      payload: {
        topicId: string;
        sourceSeq: number;
        goal: string;
        acceptance: string;
        scope: RelayScope;
        participants: {
          testerUid: string;
          fixerUid: string;
          acceptorUid: string;
        };
        inputArtifactId: string;
        inputArtifactVersion: number;
        limit: number;
      };
    }
  | { ok: false; problem: string };

export function relayDraftDefaults(
  rounds: readonly RelayRound[],
  inputs: RelayInputOption[],
  nowMs: number,
  mode: "fresh" | "renew",
): {
  inputArtifactId: string;
  inputArtifactVersion: number;
  inputSource: "last_retest" | "latest" | "none";
  inputLabel: string;
} {
  if (mode === "renew") {
    const last = lastRetestOf({ rounds: [...rounds] });
    if (last && inputs.some((item) => item.artifactId === last.artifactId))
      return {
        inputArtifactId: last.artifactId,
        inputArtifactVersion: last.version,
        inputSource: "last_retest",
        inputLabel:
          "最后复测版本 v" +
          last.version +
          "（" +
          last.artifactId.slice(0, 8) +
          " · 第 " +
          last.roundNo +
          " 轮 · " +
          timeText(last.atMs) +
          "）",
      };
  }
  const latest = [...inputs].sort((a, b) => b.atMs - a.atMs)[0];
  if (latest)
    return {
      inputArtifactId: latest.artifactId,
      inputArtifactVersion: latest.version,
      inputSource: "latest",
      inputLabel:
        "最新已验收版本 v" +
        latest.version +
        "（" +
        latest.artifactId.slice(0, 8) +
        " · " +
        timeText(latest.atMs) +
        "）",
    };
  return {
    inputArtifactId: "",
    inputArtifactVersion: 0,
    inputSource: "none",
    inputLabel: "暂无可用的已验收成果版本",
  };
}

export function relayDraftPayload(
  draft: RelayDraftForm,
  ctx: RelayDraftContext,
): RelayDraftOutcome {
  const goal = draft.goal.trim();
  const acceptance = draft.acceptance.trim();
  if (!goal) return { ok: false, problem: "请填写接力目标" };
  if (cp(goal) > 2000) return { ok: false, problem: "接力目标最多 2000 字" };
  if (!acceptance) return { ok: false, problem: "请填写验收条件" };
  if (cp(acceptance) > 2000)
    return { ok: false, problem: "验收条件最多 2000 字" };
  const testerUid = draft.testerUid.trim();
  const fixerUid = draft.fixerUid.trim();
  const acceptorUid = draft.acceptorUid.trim();
  if (!testerUid || !fixerUid || !acceptorUid)
    return {
      ok: false,
      problem: "请选择临时分工：首测执行人、修订执行人与验收人",
    };
  if (testerUid === acceptorUid)
    return { ok: false, problem: "首测执行人与验收人须为不同成员" };
  if (fixerUid === acceptorUid)
    return { ok: false, problem: "修订执行人与验收人须为不同成员" };
  const hours = Number(draft.hours);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 168)
    return { ok: false, problem: "有效期须为 0–168 小时之间的数字" };
  const input = ctx.inputs.find(
    (item) =>
      item.artifactId === draft.inputArtifactId &&
      item.version === draft.inputArtifactVersion,
  );
  if (!input)
    return { ok: false, problem: "请选择可用的已验收成果版本作为输入" };
  if (draft.inputArtifactId === "")
    return { ok: false, problem: "请选择输入成果版本" };
  const limit = Math.min(
    RELAY_MAX_LIMIT,
    Math.max(RELAY_MIN_LIMIT, Math.round(draft.limit || RELAY_DEFAULT_LIMIT)),
  );
  const sample = relaySamples.software_fix;
  const steps = sample.steps.map((step) => ({
    id: step.id,
    label: step.label,
    ownerRole: step.ownerRole,
  }));
  const scope: RelayScope = {
    people: [
      { role: "proposer" as const, uid: ctx.proposerUid },
      { role: "tester" as const, uid: testerUid },
      { role: "fixer" as const, uid: fixerUid },
      { role: "acceptor" as const, uid: acceptorUid },
    ],
    deadlineMs: Math.floor(ctx.nowMs + hours * 3600_000),
    steps,
  };
  return {
    ok: true,
    payload: {
      topicId: ctx.topicId,
      sourceSeq: ctx.sourceSeq,
      goal,
      acceptance,
      scope,
      participants: { testerUid, fixerUid, acceptorUid },
      inputArtifactId: input.artifactId,
      inputArtifactVersion: input.version,
      limit,
    },
  };
}

export const relayActionNotices: Record<string, string> = {
  ok: "已处理。",
  consent: "已记录本人同意。",
  reject: "已拒绝本次提议，接力已停止；原记录保留。",
  revoke: "已取消本次接力；历史证据保留，已运行任务不会虚报为终止。",
  resume: "已恢复接力。",
  escalate: "已转人工：创建手动任务，不新增第三轮。",
  replayed: "重复请求已按原结果返回，没有新增写入。",
  stale_revision: "接力版本已变化，已刷新，请重试。",
  denied: "没有此操作权限，请核对当前角色。",
  invalid_transition: "当前状态不允许此操作。",
  confirm_required: "授权范围有变更，相关成员需重新同意。",
  reconfirm_required: "授权范围已变化，需相关成员重新同意后才能继续。",
  paused: "接力已暂停。",
  limit_reached: "已达修复上限：只能转人工或重新确认新接力。",
  blocked_reason: "接力处于阻塞，需先解除阻塞。",
  expired: "接力或房间已过期。",
  closed: "房间已暂停或结束。",
  conflict: "请求编号冲突，请刷新后重试。",
  not_found: "接力不存在或已移除。",
  acceptance_pending: "等待验收完成后才能登记接力结果。",
  version_mismatch: "版本不一致，请核对交付版本。",
  invalid: "请求内容有误，请刷新后重试。",
  generic: "操作未完成，请核对接力状态后重试。",
};

export const relayRoleOrder: readonly RelayPartyRole[] = relayPartyRoles;

function asRelay(value: unknown): WebRelayView | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.relayId !== "string" ||
    typeof raw.phase !== "string" ||
    typeof raw.version !== "number" ||
    typeof raw.goal !== "string" ||
    typeof raw.acceptance !== "string" ||
    !raw.scope ||
    typeof raw.scope !== "object" ||
    !raw.participants ||
    typeof raw.participants !== "object" ||
    !Array.isArray(raw.parties) ||
    !Array.isArray(raw.rounds)
  )
    return undefined;
  return raw as unknown as WebRelayView;
}

function normalizeRelays(value: unknown): WebRelayView[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: WebRelayView[] = [];
  for (const item of value) {
    const view = asRelay(item);
    if (!view) return undefined;
    out.push({
      ...view,
      events: Array.isArray((item as WebRelayView).events)
        ? (item as WebRelayView).events
        : [],
    });
  }
  return out;
}

function normalizeInputs(value: unknown): RelayInputOption[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: RelayInputOption[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") return undefined;
    const raw = item as Record<string, unknown>;
    if (
      typeof raw.artifactId !== "string" ||
      typeof raw.version !== "number" ||
      typeof raw.taskId !== "string" ||
      typeof raw.title !== "string" ||
      typeof raw.atMs !== "number"
    )
      return undefined;
    out.push({
      artifactId: raw.artifactId,
      version: raw.version,
      taskId: raw.taskId,
      title: raw.title,
      atMs: raw.atMs,
    });
  }
  return out;
}

type Props = {
  uid: string;
  room: Room;
  path: string;
  topicId?: string;
  topics: TopicView[];
  events?: RoomEvent[];
  role: string;
  member: boolean;
  observer: boolean;
  ended: boolean;
  pick?: RelayPick;
  onPickConsumed?: () => void;
  onSelectTopic: (topicId: string) => void;
  onChanged: () => void;
  onRevoke: () => void;
  onCapability?: (create: boolean) => void;
};

export function RoomRelayPanel({
  uid,
  room,
  path,
  topicId,
  topics,
  events,
  member,
  observer,
  ended,
  pick,
  onPickConsumed,
  onSelectTopic,
  onChanged,
  onRevoke,
  onCapability,
}: Props) {
  const [data, setData] = useState<RelayListData>();
  const [loadNote, setLoadNote] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  const [draft, setDraft] = useState<RelayDraftForm>();
  const [draftError, setDraftError] = useState("");
  const [draftNote, setDraftNote] = useState("");
  const [flash, setFlash] = useState<string>();
  const [jump, setJump] = useState<{ topicId: string; seq: number }>();
  const [sourceNote, setSourceNote] = useState("");
  const [formNonce, setFormNonce] = useState(0);
  const refresh = useRef(() => {});
  const pickSeen = useRef(0);
  const pendingPick = useRef<RelayPick | undefined>(undefined);
  const onPickConsumedRef = useRef(onPickConsumed);
  onPickConsumedRef.current = onPickConsumed;
  const onCapabilityRef = useRef(onCapability);
  onCapabilityRef.current = onCapability;
  const busyRef = useRef(false);
  const draftSource = useRef<
    { topicId: string; sourceSeq: number } | undefined
  >(undefined);
  const retryRef = useRef(new Map<string, string>());
  const goalRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const read = poll(
      async (signal) => {
        const result = await roomRead<Partial<RelayListData>>(
          path + "/relays",
          signal,
        );
        if (signal.aborted) return;
        const relays = normalizeRelays(result?.relays);
        const inputs = normalizeInputs(result?.inputs);
        if (!relays || !inputs) {
          setLoadNote("接力列表暂不可用，正在自动重试。");
          return;
        }
        const create = result?.create === true;
        setData({
          relays,
          inputs,
          create,
          serverNowMs:
            typeof result?.serverNowMs === "number"
              ? result.serverNowMs
              : Date.now(),
        });
        setLoadNote("");
        onCapabilityRef.current?.(create);
      },
      (caught) => {
        const status = (caught as { status?: number })?.status;
        if (status === 404) {
          setData(undefined);
          setLoadNote("");
          onCapabilityRef.current?.(false);
          return;
        }
        if (status === 401 || status === 403 || status === 410) {
          onRevoke();
          return;
        }
        setLoadNote("接力列表更新失败，正在自动重试。");
      },
    );
    refresh.current = read.refresh;
    return () => read.dispose();
  }, [path, onRevoke]);

  const humans = useMemo(
    () => room.members.filter((item) => roleOf(item) !== "observer"),
    [room.members],
  );
  const candidates = useMemo<RelayDraftCandidate[]>(() => {
    const list: RelayDraftCandidate[] = [];
    const seen = new Set<string>();
    for (const agent of room.agents ?? []) {
      if (
        agent.state !== "active" ||
        !agent.agentId ||
        !agent.alias ||
        seen.has(agent.alias + "\u0000" + agent.uid)
      )
        continue;
      seen.add(agent.alias + "\u0000" + agent.uid);
      list.push({
        uid: agent.uid,
        name: agent.alias,
        ...(agent.roleText ? { aliases: [agent.roleText] } : {}),
      });
    }
    for (const human of humans)
      if (!seen.has(human.uid + "\u0000" + human.uid)) {
        seen.add(human.uid + "\u0000" + human.uid);
        list.push({ uid: human.uid, name: human.uid });
      }
    return list;
  }, [room.agents, humans]);
  const labelOf = useCallback(
    (memberUid: string) => {
      const agent = (room.agents ?? []).find(
        (item) =>
          item.uid === memberUid && item.state === "active" && item.alias,
      );
      return agent ? agent.alias + "（" + memberUid + "）" : memberUid;
    },
    [room.agents],
  );
  const topicTitle = useCallback(
    (id: string) => {
      const found = topics.find((item) => item.topicId === id);
      return found ? found.title : id.slice(0, 8);
    },
    [topics],
  );

  const openFresh = useCallback(
    (source: RelayPick, inputs: RelayInputOption[]) => {
      const now = Date.now();
      const defaults = relayDraftDefaults([], inputs, now, "fresh");
      setDraft({
        mode: "fresh",
        requestId: newId(),
        instruction: "",
        goal: cut(source.text.trim(), 2000),
        acceptance: "",
        testerUid: "",
        fixerUid: "",
        acceptorUid: "",
        hours: "24",
        inputArtifactId: defaults.inputArtifactId,
        inputArtifactVersion: defaults.inputArtifactVersion,
        limit: RELAY_DEFAULT_LIMIT,
        note: "",
      });
      setDraftError("");
      setDraftNote("");
      setNotice("");
      setError("");
      setFormNonce((value) => value + 1);
    },
    [],
  );

  const openRenew = useCallback(
    (view: WebRelayView, inputs: RelayInputOption[]) => {
      const now = Date.now();
      const defaults = relayDraftDefaults(view.rounds, inputs, now, "renew");
      const remainingHours = Math.max(
        1,
        Math.min(168, Math.ceil((view.scope.deadlineMs - now) / 3600_000)),
      );
      setDraft({
        mode: "renew",
        requestId: newId(),
        fromRelayId: view.relayId,
        instruction: "",
        goal: view.goal,
        acceptance: view.acceptance,
        testerUid: view.participants.testerUid,
        fixerUid: view.participants.fixerUid,
        acceptorUid: view.participants.acceptorUid,
        hours: String(remainingHours > 0 ? Math.max(24, remainingHours) : 24),
        inputArtifactId: defaults.inputArtifactId,
        inputArtifactVersion: defaults.inputArtifactVersion,
        limit: view.limit,
        note: "",
      });
      setDraftError("");
      setDraftNote(
        defaults.inputSource === "last_retest"
          ? "默认使用最后复测版本：" + defaults.inputLabel
          : "未找到可用的最后复测版本，请手动选择输入成果。",
      );
      setNotice("");
      setError("");
      setFormNonce((value) => value + 1);
    },
    [],
  );

  // 收到「转接力」：记录来源并打开草稿；能力未确认时等列表就绪。
  useEffect(() => {
    if (!pick || pick.nonce === pickSeen.current) return;
    pendingPick.current = pick;
  }, [pick]);
  useEffect(() => {
    if (!data?.create || !pendingPick.current) return;
    const source = pendingPick.current;
    pendingPick.current = undefined;
    pickSeen.current = source.nonce;
    draftSource.current = {
      topicId: source.topicId,
      sourceSeq: source.sourceSeq,
    };
    openFresh(source, data.inputs);
    onPickConsumedRef.current?.();
  }, [data, openFresh]);
  useEffect(() => {
    if (!formNonce) return;
    goalRef.current?.focus();
  }, [formNonce]);

  // 回到原话题并定位原消息；只滚动与高亮，不离开页面。
  useEffect(() => {
    if (!jump) return;
    if (topicId !== jump.topicId || events === undefined) return;
    const target = document.querySelector<HTMLElement>(
      'ol[aria-label="公开时间线"] li[data-seq="' + jump.seq + '"]',
    );
    if (!target) {
      setSourceNote(relayUiText.sourceMissing);
      setJump(undefined);
      return;
    }
    setSourceNote("");
    target.scrollIntoView({ block: "center" });
    target.classList.add("rooms-relay-source-hit");
    window.setTimeout(
      () => target.classList.remove("rooms-relay-source-hit"),
      2000,
    );
    setJump(undefined);
  }, [jump, topicId, events]);

  if (!data) return null;
  const { relays, inputs, create, serverNowMs } = data;
  if (!create && relays.length === 0) return null;
  const canAct = member && !observer && !ended && create;
  const readOnlyNote = ended
    ? relayUiText.readOnlyEnded
    : observer
      ? relayUiText.readOnlyObserver
      : "";

  function patchDraft(patch: Partial<RelayDraftForm>) {
    setDraft((old) => (old ? { ...old, ...patch, note: "" } : old));
    setDraftNote("");
    setDraftError("");
  }
  function applyInstruction(text: string) {
    setDraft((old) => {
      if (!old) return old;
      const parsed = parseRelayInstruction(text, candidates);
      if (parsed.kind !== "parsed") return { ...old, instruction: text };
      const valid = (role: RelayDraftRole, value: string | undefined) =>
        value && humans.some((human) => human.uid === value) ? value : "";
      return {
        ...old,
        instruction: text,
        testerUid: valid("tester", parsed.assignments.tester) || old.testerUid,
        fixerUid: valid("fixer", parsed.assignments.fixer) || old.fixerUid,
        acceptorUid:
          valid("acceptor", parsed.assignments.acceptor) || old.acceptorUid,
        note: "",
      };
    });
    setDraftNote("");
    setDraftError("");
  }
  const parsedInstruction = draft
    ? parseRelayInstruction(draft.instruction, candidates)
    : undefined;

  function requestIdFor(key: string) {
    const existing = retryRef.current.get(key);
    if (existing) return existing;
    const created = newId();
    retryRef.current.set(key, created);
    return created;
  }
  function flashRelay(relayId: string) {
    setFlash(relayId);
    window.setTimeout(() => {
      const el = document.querySelector<HTMLElement>(
        '.rooms-relay-item[data-relay-id="' + relayId + '"]',
      );
      el?.scrollIntoView({ block: "nearest" });
    }, 30);
  }

  async function submitDraft() {
    if (!draft || busyRef.current || !canAct) return;
    const check = relayDraftPayload(draft, {
      proposerUid: uid,
      topicId: pickupTopic(draft),
      sourceSeq: pickupSeq(draft),
      nowMs: Date.now(),
      inputs,
    });
    if (!check.ok) {
      setDraftError(check.problem);
      return;
    }
    busyRef.current = true;
    setBusy("draft");
    setError("");
    setNotice("");
    setDraftError("");
    try {
      const result = await go<{
        code: string;
        relayId?: string;
        taskId?: string;
        relay?: WebRelayView;
      }>(
        path + "/relays",
        { requestId: draft.requestId, ...check.payload },
        "",
        AbortSignal.timeout(15000),
      );
      if (result.code === "ok" || result.code === "replayed") {
        const relay = result.relay;
        const newIdValue = result.relayId ?? relay?.relayId ?? "";
        setNotice(
          "已发起新接力 " +
            newIdValue.slice(0, 8) +
            "（版本 v" +
            (relay?.version ?? 1) +
            "，创建时间 " +
            timeText(relay?.createdAtMs ?? Date.now()) +
            "）；新 ID 与旧接力相互独立，需四方本人重新同意，不复用旧授权。",
        );
        setDraft(undefined);
        setDraftNote("");
        if (newIdValue) flashRelay(newIdValue);
        refresh.current();
        onChanged();
      } else {
        setDraftError(
          relayActionNotices[result.code] ?? relayActionNotices.generic,
        );
      }
    } catch (caught) {
      const status = (caught as { status?: number })?.status;
      if (status === 401 || status === 410) {
        onRevoke();
        return;
      }
      const body = (caught as { body?: { code?: string } })?.body;
      const why = body?.code ?? "";
      if (status === 400) setDraftError(relayActionNotices.invalid);
      else if (status === 403) setDraftError(relayActionNotices.denied);
      else if (status === 404) setDraftError(relayActionNotices.not_found);
      else if (status === 409) {
        setDraftError(relayActionNotices[why] ?? relayActionNotices.generic);
        if (why === "stale_revision") refresh.current();
      } else setDraftError(relayActionNotices.generic);
    } finally {
      busyRef.current = false;
      setBusy(undefined);
    }
  }

  // 草稿来源引用（fresh 来自 pick；renew 沿用旧接力的原话题/seq）。
  function pickupTopic(_draft: RelayDraftForm): string {
    if (_draft.mode === "renew" && _draft.fromRelayId) {
      const old = relays.find((item) => item.relayId === _draft.fromRelayId);
      if (old) return old.topicId;
    }
    return draftSource.current?.topicId ?? "";
  }
  function pickupSeq(_draft: RelayDraftForm): number {
    if (_draft.mode === "renew" && _draft.fromRelayId) {
      const old = relays.find((item) => item.relayId === _draft.fromRelayId);
      if (old) return old.sourceSeq;
    }
    return draftSource.current?.sourceSeq ?? 0;
  }
  function openRenewFor(view: WebRelayView) {
    draftSource.current = { topicId: view.topicId, sourceSeq: view.sourceSeq };
    openRenew(view, inputs);
  }

  function cancelDraft() {
    const from = draft?.mode === "renew" ? draft.fromRelayId : undefined;
    setDraft(undefined);
    setDraftError("");
    setDraftNote("");
    if (from) {
      setNotice(relayUiText.draftCancelled);
      flashRelay(from);
    }
  }

  async function act(
    view: WebRelayView,
    action: RelayUiAction,
    extra: Record<string, unknown> = {},
  ) {
    if (action === "adjust") {
      openRenewFor(view);
      return;
    }
    if (!canAct || busyRef.current) return;
    const key =
      view.relayId +
      "|" +
      view.version +
      "|" +
      action +
      "|" +
      JSON.stringify(extra);
    busyRef.current = true;
    setBusy(view.relayId + "|" + action);
    setNotice("");
    setError("");
    try {
      const result = await go<{
        code: string;
        relayId?: string;
        taskId?: string;
        relay?: WebRelayView;
      }>(
        path + "/relays/" + encodeURIComponent(view.relayId) + "/actions",
        {
          requestId: requestIdFor(key),
          expectedVersion: view.version,
          action,
          ...extra,
        },
        "",
        AbortSignal.timeout(15000),
      );
      if (result.code === "ok" || result.code === "replayed") {
        retryRef.current.delete(key);
        const base = relayActionNotices[action] ?? relayActionNotices.ok;
        setNotice(
          action === "escalate"
            ? base +
                (result.taskId
                  ? " 任务 " + result.taskId.slice(0, 8) + "。"
                  : "")
            : base,
        );
        flashRelay(view.relayId);
        refresh.current();
        onChanged();
      } else {
        setError(relayActionNotices[result.code] ?? relayActionNotices.generic);
      }
    } catch (caught) {
      const status = (caught as { status?: number })?.status;
      if (status === 401 || status === 410) {
        onRevoke();
        return;
      }
      const body = (caught as { body?: { code?: string } })?.body;
      const why = body?.code ?? "";
      if (status === 400) setError(relayActionNotices.invalid);
      else if (status === 403) setError(relayActionNotices.denied);
      else if (status === 404) setError(relayActionNotices.not_found);
      else if (status === 409) {
        setError(relayActionNotices[why] ?? relayActionNotices.generic);
        if (why === "stale_revision") {
          refresh.current();
          onChanged();
        }
      } else setError(relayActionNotices.generic);
    } finally {
      busyRef.current = false;
      setBusy(undefined);
    }
  }

  const sorted = [...relays].sort((a, b) => a.createdAtMs - b.createdAtMs);

  function renderRounds(view: WebRelayView) {
    if (!view.rounds.length)
      return (
        <p>
          <small>暂无轮次：四方本人全部同意后才会创建首测任务。</small>
        </p>
      );
    return (
      <ol className="rooms-relay-rounds" aria-label="每轮证据">
        {view.rounds.map((round) => (
          <li
            key={round.roundNo}
            className="rooms-relay-round"
            data-round-no={round.roundNo}
            data-kind={round.kind}
            data-outcome={round.outcome ?? "open"}
            data-delivery={round.deliveryState}
          >
            <div className="rooms-row">
              <b>
                {round.roundNo}. {relayRoundName(round.kind, round.attemptNo)}
              </b>
              <small className="rooms-relay-chip" data-kind="input">
                输入 v{round.inputArtifactVersion}
              </small>
              <small
                className="rooms-relay-chip rooms-relay-delivery"
                data-state={round.deliveryState}
              >
                送达状态：
                {relayDeliveryLabels[round.deliveryState] ??
                  round.deliveryState}
              </small>
              <small className="rooms-relay-chip" data-kind="outcome">
                结果：
                {round.outcome
                  ? (relayOutcomeLabels[round.outcome] ?? round.outcome)
                  : "未登记"}
              </small>
              {round.deliveredArtifactVersion !== undefined && (
                <small>
                  交付 v{round.deliveredArtifactVersion}
                  {round.deliveredAtMs !== undefined
                    ? " · " + timeText(round.deliveredAtMs)
                    : ""}
                </small>
              )}
              {round.responsibleUid && (
                <small>责任人：{labelOf(round.responsibleUid)}</small>
              )}
              {round.closedAtMs !== undefined && (
                <small>关闭 {timeText(round.closedAtMs)}</small>
              )}
            </div>
            {round.verificationBasis && (
              <p className="rooms-relay-basis">
                <small>验证依据：{cut(round.verificationBasis, 200)}</small>
              </p>
            )}
            {round.deliveredArtifactId && (
              <p>
                <small>
                  交付版本引用：{round.deliveredArtifactId.slice(0, 8)}
                  （仅版本号与 ID，不展示成果详细材料）
                </small>
              </p>
            )}
          </li>
        ))}
      </ol>
    );
  }

  function renderLimitBasis(view: WebRelayView) {
    const groups = relayAttemptGroups(view);
    return (
      <div
        className="rooms-relay-attempts"
        aria-label={relayUiText.stagesTitle}
      >
        <h4>{relayUiText.stagesTitle}</h4>
        {groups.attempts.map((group) => (
          <div
            key={group.attemptNo}
            className="rooms-relay-attempt"
            data-attempt={group.attemptNo}
          >
            <b>第 {group.attemptNo} 轮修复</b>
            {[group.fix, group.retest].filter(Boolean).map((round) => {
              const item = round as RelayRound;
              return (
                <small key={item.roundNo} className="rooms-relay-attempt-row">
                  {relayRoundName(item.kind, item.attemptNo)} · 输入 v
                  {item.inputArtifactVersion}
                  {item.deliveredArtifactVersion !== undefined
                    ? " · 交付 v" + item.deliveredArtifactVersion
                    : ""}
                  {" · 结果："}
                  {item.outcome
                    ? (relayOutcomeLabels[item.outcome] ?? item.outcome)
                    : "未登记"}
                  {" · 送达："}
                  {relayDeliveryLabels[item.deliveryState] ??
                    item.deliveryState}
                  {item.responsibleUid
                    ? " · 责任人：" + labelOf(item.responsibleUid)
                    : ""}
                </small>
              );
            })}
            {!group.fix && !group.retest && <small>未创建本轮任务</small>}
          </div>
        ))}
      </div>
    );
  }

  function renderCard(view: WebRelayView) {
    const status = relayStatusOf(view);
    const actions = relayActionsFor(view, uid, { observer, ended });
    const awaiting = relayAwaiting(view);
    const terminal = (relayTerminalPhases as readonly string[]).includes(
      view.phase,
    );
    const sourceText =
      topicId === view.topicId
        ? events?.find((item) => item.seq === view.sourceSeq)?.text
        : undefined;
    const order = relayRoleOrder;
    return (
      <article
        key={view.relayId}
        className={
          flash === view.relayId
            ? "rooms-relay-item rooms-relay-hit"
            : "rooms-relay-item"
        }
        data-relay-id={view.relayId}
        data-phase={view.phase}
        data-status={status.bucket}
        aria-label={"接力 " + view.relayId.slice(0, 8)}
      >
        <div className="rooms-row rooms-relay-head">
          <b>接力 {view.relayId.slice(0, 8)}</b>
          <small
            className="rooms-relay-status"
            data-status={status.bucket}
            aria-label="接力状态"
          >
            {status.label}
          </small>
          <small>版本 v{view.version}</small>
          <small>发起人：{labelOf(view.participants.proposerUid)}</small>
          <small>创建 {timeText(view.createdAtMs)}</small>
          <small>
            修复上限：已用 {view.attempt}/{view.limit} 次
          </small>
        </div>
        <div className="rooms-row rooms-relay-source">
          <small>
            原话题：{topicTitle(view.topicId)} · 原消息 #{view.sourceSeq}
          </small>
          <button
            type="button"
            className="rooms-pick"
            aria-label={"回到原话题 #" + view.sourceSeq}
            onClick={() => {
              setSourceNote("");
              onSelectTopic(view.topicId);
              setJump({ topicId: view.topicId, seq: view.sourceSeq });
            }}
          >
            回到原话题 #{view.sourceSeq}
          </button>
          {sourceText && (
            <small className="rooms-relay-source-text">
              原文：{cut(sourceText, 80)}
            </small>
          )}
        </div>
        <div className="rooms-relay-goal">
          <p>
            <b>目标：</b>
            {view.goal}
          </p>
          <p>
            <b>验收：</b>
            {view.acceptance}
          </p>
        </div>
        <div className="rooms-relay-scope" aria-label={relayUiText.scopeTitle}>
          <div className="rooms-row">
            <b>{relayUiText.scopeTitle}</b>
            {order.map((role) => (
              <small key={role} className="rooms-relay-party" data-role={role}>
                {relayRoleLabels[role]}（{role}）：
                {labelOf(roleUid(view.participants, role))}
              </small>
            ))}
            <small>
              输入版本：v{view.inputArtifactVersion} ·{" "}
              {view.inputArtifactId.slice(0, 8)}
            </small>
            <small>有效期至：{deadlineText(view.scope.deadlineMs)}</small>
            <small>
              交付验证：每轮交接按同上输入版本核对，送达状态单独显示
            </small>
            <small>
              临时分工步骤：
              {view.scope.steps.map((step) => step.label).join(" → ")}
            </small>
            <small>可见范围：仅本房间成员；个人材料不进群</small>
          </div>
        </div>
        {view.phase === "pending_consent" && (
          <div
            className="rooms-relay-pending"
            aria-label={relayUiText.awaitingTitle}
          >
            <p>
              <b>{relayUiText.awaitingTitle}：</b>
              {awaiting.length
                ? awaiting
                    .map(
                      (item) =>
                        relayRoleLabels[item.role] +
                        "（" +
                        labelOf(item.uid) +
                        "）",
                    )
                    .join("、")
                : "无人待确认"}
            </p>
            <div className="rooms-row">
              {order.map((role) => {
                const party = view.parties.find((row) => row.role === role);
                return (
                  <small
                    key={role}
                    className="rooms-relay-consent"
                    data-role={role}
                    data-state={party?.state ?? "required"}
                  >
                    {relayRoleLabels[role]}：
                    {party?.state === "confirmed" ? "已同意" : "待本人确认"}
                  </small>
                );
              })}
            </div>
            <p>
              <small>等待至：{deadlineText(view.scope.deadlineMs)}</small>
            </p>
            <p>
              <small>{relayUiText.pendingNote}</small>
            </p>
          </div>
        )}
        {view.phase === "blocked" && (
          <p role="status" className="rooms-relay-blocked">
            阻塞原因：
            {
              relayBlockReasonLabels[
                (view.blockReason ??
                  "disconnected") as keyof typeof relayBlockReasonLabels
              ]
            }
            ；只阻塞不扣修复次数，解除后回到原阶段。
          </p>
        )}
        {view.phase === "limit_reached" && (
          <div className="rooms-relay-limit" role="status">
            <p>
              <b>{relayLimitText(view.limit)}</b>
            </p>
            {renderLimitBasis(view)}
            <p>
              <small>
                转人工只创建手动任务，不新增第三轮；调整范围后再申请会生成新 ID
                与新草稿，不复用旧授权。
              </small>
            </p>
          </div>
        )}
        {view.escalation && (
          <p role="status" className="rooms-relay-escalation">
            已转人工：手动任务 {view.escalation.taskId.slice(0, 8)}（
            {timeText(view.escalation.atMs)}，不新增第三轮）。
          </p>
        )}
        <div className="rooms-relay-rounds-wrap">
          <h4>{relayUiText.roundsTitle}</h4>
          {renderRounds(view)}
          <p>
            <small>{relayUiText.deliverySeparate}</small>
          </p>
        </div>
        {terminal && (
          <p className="rooms-relay-terminal-note">
            <small>{relayUiText.terminalNote}</small>
          </p>
        )}
        {actions.length > 0 && (
          <div className="rooms-row rooms-relay-actions" aria-label="接力操作">
            {actions.map((action) => (
              <button
                key={action}
                type="button"
                className={action === "consent" ? "primary" : undefined}
                data-action={action}
                disabled={busy !== undefined}
                aria-busy={busy === view.relayId + "|" + action}
                onClick={() => void act(view, action)}
              >
                {relayActionLabels[action]}
              </button>
            ))}
          </div>
        )}
        {!create && (
          <p>
            <small>
              只读证据：新接力创建已关闭，仍可查看历史与人工任务面板。
            </small>
          </p>
        )}
      </article>
    );
  }

  const draftParsed = draft ? parsedInstruction : undefined;
  const roleSelect = (
    field: "testerUid" | "fixerUid" | "acceptorUid",
    label: string,
  ) => (
    <label>
      <small>{label}</small>
      <select
        aria-label={label}
        value={draft?.[field] ?? ""}
        disabled={!canAct || busy !== undefined}
        onChange={(event) => patchDraft({ [field]: event.target.value })}
      >
        <option value="">请选择</option>
        {humans.map((human) => (
          <option key={human.uid} value={human.uid}>
            {labelOf(human.uid)}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <section className="rooms-panel rooms-relay" aria-label="接力">
      <h2>接力</h2>
      <p className="rooms-relay-note">
        <small>{relayUiText.staticNote}</small>
      </p>
      {loadNote && <p role="status">{loadNote}</p>}
      {notice && (
        <p role="status" className="rooms-relay-notice">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="rooms-relay-error">
          {error}
        </p>
      )}
      {sourceNote && (
        <p role="status" className="rooms-relay-source-note">
          {sourceNote}
        </p>
      )}
      {readOnlyNote && (
        <p>
          <small>{readOnlyNote}</small>
        </p>
      )}
      {canAct && !draft && (
        <p className="rooms-relay-entry-hint">
          <small>
            在已投递消息旁点「转接力」发起；也可以从下方失败记录再申请。
          </small>
        </p>
      )}
      {draft && (
        <div
          className="rooms-relay-draft"
          role="group"
          aria-label={
            draft.mode === "renew"
              ? relayUiText.renewTitle
              : relayUiText.draftTitle
          }
        >
          <h3>
            {draft.mode === "renew"
              ? relayUiText.renewTitle
              : relayUiText.draftTitle}
          </h3>
          <p>
            <small>{relayUiText.draftNote}</small>
          </p>
          {draftNote && (
            <p role="status" className="rooms-relay-draft-note">
              {draftNote}
            </p>
          )}
          {draft.mode === "renew" && draft.fromRelayId && (
            <p>
              <small>
                原失败记录：接力 {draft.fromRelayId.slice(0, 8)}
                （不改动；新申请确认后会生成新 ID）
              </small>
            </p>
          )}
          <label>
            <small>
              自然语言指定分工（例：A 首测，B 修订，C 验收，或成员标识）
            </small>
            <input
              type="text"
              aria-label="自然语言指定分工"
              value={draft.instruction}
              disabled={!canAct || busy !== undefined}
              placeholder="例：A 首测，B 修订，C 验收"
              onChange={(event) => applyInstruction(event.target.value)}
            />
          </label>
          <p className="rooms-relay-parse" role="status">
            <small>
              {draftParsed?.kind === "parsed"
                ? "已识别分工：" +
                  (draftParsed.assignments.tester
                    ? "首测 " + labelOf(draftParsed.assignments.tester) + "；"
                    : "") +
                  (draftParsed.assignments.fixer
                    ? "修订 " + labelOf(draftParsed.assignments.fixer) + "；"
                    : "") +
                  (draftParsed.assignments.acceptor
                    ? "验收 " + labelOf(draftParsed.assignments.acceptor)
                    : "") +
                  (draftParsed.roles.tester.ambiguous ||
                  draftParsed.roles.fixer.ambiguous ||
                  draftParsed.roles.acceptor.ambiguous
                    ? "（有歧义的角色未采用，请用下拉框确认）"
                    : "")
                : draft.instruction.trim()
                  ? "未识别到分工：可写「Agent 别名或成员标识 + 首测/修订/验收」，或直接下拉选择"
                  : "也可直接在下方下拉选择临时分工"}
            </small>
          </p>
          <div className="rooms-relay-fields">
            {roleSelect("testerUid", "首测执行人")}
            {roleSelect("fixerUid", "修订执行人")}
            {roleSelect("acceptorUid", "验收人")}
            <label>
              <small>有效期（小时，1–168）</small>
              <input
                type="number"
                aria-label="有效期（小时）"
                min={1}
                max={168}
                value={draft.hours}
                disabled={!canAct || busy !== undefined}
                onChange={(event) => patchDraft({ hours: event.target.value })}
              />
            </label>
          </div>
          <label>
            <small>结构化目标</small>
            <textarea
              ref={goalRef}
              rows={2}
              aria-label="接力目标"
              value={draft.goal}
              disabled={!canAct || busy !== undefined}
              onChange={(event) => patchDraft({ goal: event.target.value })}
            />
          </label>
          <label>
            <small>验收条件与交付验证</small>
            <textarea
              rows={2}
              aria-label="验收条件"
              value={draft.acceptance}
              disabled={!canAct || busy !== undefined}
              onChange={(event) =>
                patchDraft({ acceptance: event.target.value })
              }
            />
          </label>
          <label>
            <small>
              输入成果版本（默认最新已验收；再申请默认最后复测版本）
            </small>
            <select
              aria-label="输入成果版本"
              value={
                draft.inputArtifactId
                  ? draft.inputArtifactId + "@" + draft.inputArtifactVersion
                  : ""
              }
              disabled={!canAct || busy !== undefined}
              onChange={(event) => {
                const value = event.target.value;
                const option = inputs.find(
                  (item) => item.artifactId + "@" + item.version === value,
                );
                if (option)
                  patchDraft({
                    inputArtifactId: option.artifactId,
                    inputArtifactVersion: option.version,
                  });
              }}
            >
              <option value="">请选择已验收成果版本</option>
              {inputs.map((item) => (
                <option
                  key={item.artifactId + "@" + item.version}
                  value={item.artifactId + "@" + item.version}
                >
                  v{item.version} · {cut(item.title, 24)} ·{" "}
                  {timeText(item.atMs)} · {item.artifactId.slice(0, 8)}
                </option>
              ))}
            </select>
          </label>
          <p className="rooms-relay-scope-preview">
            <small>
              临时分工：首测{" "}
              {draft.testerUid ? labelOf(draft.testerUid) : "待选"} · 修订{" "}
              {draft.fixerUid ? labelOf(draft.fixerUid) : "待选"} · 验收{" "}
              {draft.acceptorUid ? labelOf(draft.acceptorUid) : "待选"} ·
              修复上限 {Math.min(RELAY_MAX_LIMIT, draft.limit)} 次 ·
              可见范围仅本房间成员
            </small>
          </p>
          {draftError && (
            <p role="alert" className="rooms-relay-error">
              {draftError}
            </p>
          )}
          <p>
            <small>{relayUiText.personalNote}</small>
          </p>
          <div className="rooms-row rooms-relay-draft-actions">
            <button
              type="button"
              className="primary"
              disabled={!canAct || busy !== undefined}
              aria-busy={busy === "draft"}
              onClick={() => void submitDraft()}
            >
              确认发起
            </button>
            <button
              type="button"
              disabled={busy !== undefined}
              onClick={() => {
                setDraft((old) => (old ? { ...old, note: "saved" } : old));
                setDraftNote(relayUiText.draftSaved);
                setDraftError("");
              }}
            >
              保存草稿
            </button>
            <button
              type="button"
              disabled={busy !== undefined}
              onClick={cancelDraft}
            >
              取消
            </button>
          </div>
        </div>
      )}
      {sorted.length === 0 && !draft && (
        <p className="rooms-relay-empty">{relayUiText.empty}</p>
      )}
      {sorted.map(renderCard)}
      {!create && relays.length > 0 && (
        <p>
          <small>新接力创建已关闭（只读证据）；人工任务面板仍可使用。</small>
        </p>
      )}
      {draft?.mode === "fresh" && draftSource.current && (
        <p>
          <small>
            草稿来源：原话题 {topicTitle(draftSource.current.topicId)} · 原消息
            #{draftSource.current.sourceSeq}
          </small>
        </p>
      )}
    </section>
  );
}
