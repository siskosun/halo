import { useEffect, useMemo, useRef, useState } from "react";
import { go, forgetIntent, intentId } from "./client.ts";
import {
  accessLost,
  poll,
  roomRead,
  type InvitationInbox,
  type PrivateTodo,
  type PublicAgentView,
  type Room,
  type RoomEvent,
  type TodoAction,
  type TodoState,
  type TopicView,
} from "./roomTimeline.ts";

// B09 (#158): 本人待办（B06 私有邀请）的网页入口：自己回复 / 用我的 AI /
// 稍后处理 / 本次不参与 / 撤回。只调用既有 /invitations 路由，只显示本人
// 元数据；网页永不请求、不显示、不缓存私稿或拒绝原因。

const deadline = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
const cp = (value: string) => Array.from(value).length;

export const todoStateLabels: Record<TodoState, string> = {
  pending: "待处理",
  later: "稍后处理",
  accepted: "已交给 AI（仍可本人回复或撤回）",
  declined: "已不参与",
  withdrawn: "已撤回",
  done: "已完成",
  expired: "已失效",
};
const terminalStates: TodoState[] = [
  "declined",
  "withdrawn",
  "done",
  "expired",
];
export const isTerminalTodo = (state: TodoState) =>
  terminalStates.includes(state);
const actionNames: TodoAction[] = [
  "reply",
  "useAgent",
  "later",
  "decline",
  "withdraw",
];
const todoStates: TodoState[] = [
  "pending",
  "later",
  "accepted",
  "declined",
  "withdrawn",
  "done",
  "expired",
];
const inviteErrors: Record<string, string> = {
  stale_revision: "房间状态已变化，已刷新，请重试",
  closed: "房间或请求当前不可处理（已暂停、已结束或房间未就绪）",
  expired: "房间或请求已过期，无法再处理",
  denied: "当前不可执行该动作，请刷新后核对",
  conflict: "请求编号冲突，请刷新后重试",
  uncertain: "回执不明，请先核对原回执",
};
const agentReasons =
  "没有可用 AI：设备离线、已重连待核对、名片归属不符、未授权或未关联本题";
const privateDraftNote =
  "公开回复会立即公开；私稿只在本人获准设备 / 桌面待办保存与预览，网页不显示。";

function asTodo(value: unknown): PrivateTodo | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.todoId !== "string" ||
    typeof raw.topicId !== "string" ||
    typeof raw.requestId !== "string" ||
    typeof raw.ownerUid !== "string" ||
    typeof raw.state !== "string" ||
    !todoStates.includes(raw.state as TodoState) ||
    typeof raw.revision !== "number" ||
    typeof raw.expiresAtMs !== "number" ||
    !Array.isArray(raw.actions)
  )
    return undefined;
  const actions = raw.actions.filter(
    (item): item is TodoAction =>
      typeof item === "string" && actionNames.includes(item as TodoAction),
  );
  return {
    todoId: raw.todoId,
    roomId: typeof raw.roomId === "string" ? raw.roomId : "",
    topicId: raw.topicId,
    requestId: raw.requestId,
    ownerUid: raw.ownerUid,
    state: raw.state as TodoState,
    revision: raw.revision,
    expiresAtMs: raw.expiresAtMs,
    ...(typeof raw.publicSeq === "number" ? { publicSeq: raw.publicSeq } : {}),
    actions,
  };
}
export function normalizeInbox(value: unknown): InvitationInbox | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as { invitations?: unknown; waiting?: unknown };
  if (!Array.isArray(raw.invitations)) return undefined;
  const invitations: PrivateTodo[] = [];
  for (const item of raw.invitations) {
    const todo = asTodo(item);
    if (todo) invitations.push(todo);
  }
  let waiting: InvitationInbox["waiting"] = null;
  const rawWaiting = raw.waiting as {
    uid?: unknown;
    expiresAtMs?: unknown;
  } | null;
  if (
    rawWaiting &&
    typeof rawWaiting.uid === "string" &&
    typeof rawWaiting.expiresAtMs === "number"
  )
    waiting = { uid: rawWaiting.uid, expiresAtMs: rawWaiting.expiresAtMs };
  return { invitations, waiting };
}
function normalizeAgents(value: unknown): PublicAgentView[] {
  if (!Array.isArray(value)) return [];
  const list: PublicAgentView[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (
      typeof raw.uid !== "string" ||
      typeof raw.agentId !== "string" ||
      typeof raw.displayName !== "string" ||
      !["online", "offline", "unavailable"].includes(raw.status as string)
    )
      continue;
    list.push({
      uid: raw.uid,
      agentId: raw.agentId,
      displayName: raw.displayName,
      status: raw.status as PublicAgentView["status"],
    });
  }
  return list;
}

// 轮询本人待办。404 先判功能未开启 → 隐藏面板且不撤销房间视图；其余
// 401/403/410 交由调用方撤销。
export function useInbox(active: boolean, path: string, onRevoke: () => void) {
  const [inbox, setInbox] = useState<InvitationInbox>();
  const [available, setAvailable] = useState(false);
  const refresh = useRef(() => {});
  useEffect(() => {
    if (!active) {
      setInbox(undefined);
      setAvailable(false);
      return;
    }
    const read = poll(
      async (signal) => {
        const result = await roomRead<{
          invitations?: unknown;
          waiting?: unknown;
        }>(path + "/invitations", signal);
        if (signal.aborted) return;
        const view = normalizeInbox(result);
        if (view) {
          setInbox(view);
          setAvailable(true);
        } else {
          setInbox(undefined);
          setAvailable(false);
        }
      },
      (error) => {
        const status = (error as { status?: number })?.status;
        if (status === 404) {
          setInbox(undefined);
          setAvailable(false);
          return;
        }
        if (accessLost(error)) onRevoke();
        // 其它错误保留最近一次成功结果，不打断编辑。
      },
    );
    refresh.current = read.refresh;
    return () => read.dispose();
  }, [active, path, onRevoke]);
  return { inbox, available, refresh };
}

type Props = {
  uid: string;
  room: Room;
  path: string;
  readOnly: boolean;
  inbox: InvitationInbox | undefined;
  available: boolean;
  topics: TopicView[];
  events: RoomEvent[] | undefined;
  onChanged: () => void;
  onRevoke: () => void;
};

export function RoomInbox({
  uid,
  room,
  path,
  readOnly,
  inbox,
  available,
  topics,
  events,
  onChanged,
  onRevoke,
}: Props) {
  const [replies, setReplies] = useState<Record<string, string>>({});
  const [agentChoice, setAgentChoice] = useState<Record<string, string>>({});
  const [agents, setAgents] = useState<
    Record<
      string,
      { status: "loading" | "ready" | "error"; list: PublicAgentView[] }
    >
  >({});
  const [busyId, setBusyId] = useState<string>();
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);

  const needTopics = useMemo(
    () =>
      Array.from(
        new Set(
          (inbox?.invitations ?? [])
            .filter((todo) => todo.actions.includes("useAgent"))
            .map((todo) => todo.topicId),
        ),
      ).sort(),
    [inbox],
  );
  const needKey = needTopics.join(",");
  useEffect(() => {
    const ids = needKey ? needKey.split(",").filter(Boolean) : [];
    if (!ids.length) return;
    const controller = new AbortController();
    let alive = true;
    void (async () => {
      for (const topicId of ids) {
        if (!alive) return;
        setAgents((prev) => ({
          ...prev,
          [topicId]: { status: "loading", list: prev[topicId]?.list ?? [] },
        }));
        try {
          const result = await roomRead<{ agents?: unknown }>(
            path + "/agents?topicId=" + encodeURIComponent(topicId),
            controller.signal,
          );
          if (!alive || controller.signal.aborted) return;
          setAgents((prev) => ({
            ...prev,
            [topicId]: {
              status: "ready",
              list: normalizeAgents(result?.agents),
            },
          }));
        } catch (caught) {
          if (!alive || controller.signal.aborted) return;
          const status = (caught as { status?: number })?.status;
          if (status === 404) {
            setAgents((prev) => ({
              ...prev,
              [topicId]: { status: "ready", list: [] },
            }));
            continue;
          }
          if (status === 401 || status === 403 || status === 410) {
            onRevoke();
            return;
          }
          setAgents((prev) => ({
            ...prev,
            [topicId]: { status: "error", list: [] },
          }));
        }
      }
    })();
    return () => {
      alive = false;
      controller.abort();
    };
  }, [needKey, path, tick, onRevoke]);

  // 待办转终态后清理幂等键；身份切换与撤权由上层清理。
  useEffect(() => {
    if (!inbox) return;
    for (const todo of inbox.invitations)
      if (isTerminalTodo(todo.state))
        forgetIntent(uid, room.roomId, todo.todoId);
  }, [inbox, uid, room.roomId]);

  if (!available || !inbox) return null;

  async function decide(
    todo: PrivateTodo,
    action: TodoAction,
    extra: { text?: string; agentId?: string } = {},
  ) {
    if (busyId) return;
    setNote("");
    setError("");
    if (action === "reply") {
      const text = extra.text ?? "";
      if (!text.trim() || cp(text) > 4096) {
        setError("回复需为 1–4096 个字符");
        return;
      }
    }
    setBusyId(todo.todoId);
    try {
      const requestId = await intentId(
        uid,
        room.roomId,
        todo.todoId,
        action,
        extra.text ?? extra.agentId ?? "",
      );
      const result = await go<{
        result?: { code?: string; seq?: number };
        invitation?: PrivateTodo;
      }>(
        path + "/invitations/" + encodeURIComponent(todo.todoId) + "/actions",
        {
          requestId,
          expectedRevision: todo.revision,
          action,
          ...(action === "reply" ? { text: extra.text } : {}),
          ...(extra.agentId ? { agentId: extra.agentId } : {}),
        },
        "",
      );
      const code = result.result?.code;
      if (code === "ok" || code === "replayed") {
        if (result.invitation && isTerminalTodo(result.invitation.state))
          forgetIntent(uid, room.roomId, todo.todoId);
        const seq = result.result?.seq;
        if (action === "reply") {
          setNote(
            code === "replayed"
              ? "已发布过（#" + seq + "）"
              : "已发布（#" + seq + "）",
          );
          setReplies((prev) => ({ ...prev, [todo.todoId]: "" }));
        } else
          setNote(
            action === "useAgent"
              ? "已交给你的 AI 回应（仍可本人回复或撤回）"
              : action === "later"
                ? "已标为稍后处理"
                : action === "decline"
                  ? "已表示本次不参与；他人已公开的答复保留"
                  : "已撤回；他人已公开的答复保留",
          );
        onChanged();
      } else setError(inviteErrors[code ?? ""] ?? "操作未完成，请稍后重试");
    } catch (caught) {
      if (accessLost(caught)) {
        onRevoke();
        return;
      }
      const { status, code, body } = caught as {
        status?: number;
        code?: string;
        body?: {
          result?: { code?: string };
          invitation?: PrivateTodo;
        };
      };
      if (status === 400)
        setError("内容不符合要求（回复 1–4096 字）或状态已变化，请刷新");
      else {
        const why = body?.result?.code ?? code ?? "";
        if (body?.invitation && isTerminalTodo(body.invitation.state))
          forgetIntent(uid, room.roomId, todo.todoId);
        setError(inviteErrors[why] ?? "操作未完成，请稍后重试");
        if (["stale_revision", "closed", "expired", "conflict"].includes(why))
          onChanged();
      }
    } finally {
      setBusyId(undefined);
    }
  }

  const talker = (event: RoomEvent) =>
    event.actor === "member"
      ? "成员"
      : event.actor === "system"
        ? "系统"
        : event.actor;

  return (
    <section className="rooms-inbox" aria-label="我的待办">
      <h2>我的待办</h2>
      {inbox.waiting && inbox.waiting.uid !== uid && (
        <p role="status">等待 {inbox.waiting.uid}</p>
      )}
      {!inbox.invitations.length && (
        <p>当前没有需要你处理的邀请；新邀请会出现在这里</p>
      )}
      {note && <p role="status">{note}</p>}
      {error && <p role="alert">{error}</p>}
      {inbox.invitations.map((todo) => {
        const source = todo.publicSeq
          ? events?.find((event) => event.seq === todo.publicSeq)
          : undefined;
        const topicTitle =
          topics.find((topic) => topic.topicId === todo.topicId)?.title ??
          "其他话题";
        const busy = busyId === todo.todoId;
        const reply = replies[todo.todoId] ?? "";
        const canReply = todo.actions.includes("reply") && !readOnly;
        const canAgent = todo.actions.includes("useAgent") && !readOnly;
        const agentState = agents[todo.topicId];
        const online = (agentState?.list ?? []).filter(
          (agent) => agent.uid === uid && agent.status === "online",
        );
        const choice =
          agentChoice[todo.todoId] &&
          online.some((agent) => agent.agentId === agentChoice[todo.todoId])
            ? agentChoice[todo.todoId]
            : online[0]?.agentId;
        return (
          <article
            className="rooms-todo"
            key={todo.todoId}
            aria-label={"待办 " + todo.todoId.slice(0, 8)}
          >
            <div className="rooms-row">
              <b>待办 · #{todo.publicSeq ?? "待定"}</b>
              <small>话题：{topicTitle}</small>
              <small className="rooms-todo-state" data-state={todo.state}>
                {todoStateLabels[todo.state] ?? todo.state}
              </small>
              <small>到期 {deadline(todo.expiresAtMs)}</small>
            </div>
            <p>
              {source
                ? "来源：" +
                  talker(source) +
                  " · #" +
                  source.seq +
                  " · " +
                  source.text
                : "原文请在公开时间线查看 #" + (todo.publicSeq ?? "（待公开）")}
            </p>
            {canReply && (
              <div className="rooms-todo-reply">
                <textarea
                  rows={2}
                  aria-label="公开回复"
                  value={reply}
                  disabled={busy}
                  placeholder="写下本人公开回复（1–4096 字）…"
                  onChange={(e) =>
                    setReplies((prev) => ({
                      ...prev,
                      [todo.todoId]: e.target.value,
                    }))
                  }
                />
                <div className="rooms-row">
                  <button
                    type="button"
                    className="primary"
                    disabled={busy || !reply.trim()}
                    aria-busy={busy}
                    onClick={() => void decide(todo, "reply", { text: reply })}
                  >
                    公开发布回复
                  </button>
                  <small>{cp(reply)}/4096</small>
                </div>
                <p>
                  <small>{privateDraftNote}</small>
                </p>
              </div>
            )}
            {canAgent && (
              <div className="rooms-todo-agent">
                {(!agentState || agentState.status === "loading") && (
                  <p role="status">
                    <button type="button" disabled>
                      用我的 AI
                    </button>{" "}
                    <small>正在核对你绑定的 AI…</small>
                  </p>
                )}
                {agentState?.status === "error" && (
                  <p role="status">
                    <button type="button" disabled>
                      用我的 AI
                    </button>{" "}
                    <small>AI 就绪核对失败，可重新核对</small>{" "}
                    <button
                      type="button"
                      onClick={() => setTick((value) => value + 1)}
                    >
                      重新核对 AI 就绪
                    </button>
                  </p>
                )}
                {agentState?.status === "ready" && online.length === 0 && (
                  <>
                    <p role="status">
                      <button type="button" disabled>
                        用我的 AI
                      </button>{" "}
                      <small>{agentReasons}</small>
                    </p>
                    <p className="rooms-row">
                      <a href="#agents">查看我的绑定</a>
                      <small>私稿请到桌面待办处理</small>
                      <button
                        type="button"
                        onClick={() => setTick((value) => value + 1)}
                      >
                        重新核对 AI 就绪
                      </button>
                    </p>
                  </>
                )}
                {agentState?.status === "ready" && online.length === 1 && (
                  <p role="status">
                    <button
                      type="button"
                      disabled={busy}
                      aria-busy={busy}
                      onClick={() => void decide(todo, "useAgent")}
                    >
                      用我的 AI
                    </button>{" "}
                    <small>已就绪：{online[0].displayName}</small>
                  </p>
                )}
                {agentState?.status === "ready" && online.length > 1 && (
                  <p className="rooms-row">
                    <select
                      aria-label="选择我的 AI"
                      value={choice ?? ""}
                      disabled={busy}
                      onChange={(e) =>
                        setAgentChoice((prev) => ({
                          ...prev,
                          [todo.todoId]: e.target.value,
                        }))
                      }
                    >
                      {online.map((agent) => (
                        <option key={agent.agentId} value={agent.agentId}>
                          {agent.displayName}
                        </option>
                      ))}
                    </select>
                    <button
                      type="button"
                      disabled={busy || !choice}
                      aria-busy={busy}
                      onClick={() =>
                        void decide(todo, "useAgent", { agentId: choice })
                      }
                    >
                      用我的 AI
                    </button>
                  </p>
                )}
              </div>
            )}
            {!readOnly &&
              (todo.actions.includes("later") ||
                todo.actions.includes("decline") ||
                todo.actions.includes("withdraw")) && (
                <div className="rooms-row">
                  {todo.actions.includes("later") && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void decide(todo, "later")}
                    >
                      稍后处理
                    </button>
                  )}
                  {todo.actions.includes("decline") && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void decide(todo, "decline")}
                    >
                      本次不参与
                    </button>
                  )}
                  {todo.actions.includes("withdraw") && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void decide(todo, "withdraw")}
                    >
                      撤回
                    </button>
                  )}
                </div>
              )}
          </article>
        );
      })}
    </section>
  );
}
