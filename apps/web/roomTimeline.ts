import { go } from "./client.ts";

export type SyncPolicy = "full" | "digest" | "notice";
export type SyncProposal = {
  id: string;
  policy: SyncPolicy;
  baseRevision: number;
  createdBy: string;
  createdAtMs: number;
  required: string[];
  confirmed: string[];
};
export type SyncState = {
  policy: SyncPolicy;
  revision: number;
  pending?: SyncProposal;
};
export type SummaryDraft = {
  draftId: string;
  agentId: string | null;
  floorSeq: number;
  fromSeq: number;
  toSeq: number;
  state: "draft" | "invalid";
  text: string;
  citations: number[];
  createdAtMs: number;
};
export type SummaryList = { revision: number; summaries: SummaryDraft[] };
export type Invitation = { roomId: string; role: string; invited: true };
export type Member = {
  uid: string;
  slot: string | null;
  role?: "host" | "member" | "observer";
  shareHistory?: boolean;
};
export type RoomAgent = {
  uid: string;
  alias: string;
  agentId?: string;
  roleText: string;
  position?: number;
  online: boolean;
  consent: boolean;
  state: "active" | "paused" | "removed";
};
export type Room = {
  roomId: string;
  label: string;
  revision: number;
  state: "active" | "paused" | "ended";
  expiresAtMs: number;
  members: Member[];
  agents?: RoomAgent[];
  // B11 (#159): 只有网页独立发起的房间才带 origin；绑定群后 origin 变回 feishu
  // 并带上 link_start_seq（仅该序号之后的消息同步到飞书群）。
  origin?: "feishu" | "web";
  linkStartSeq?: number;
};
export type RoomEvent = {
  seq: number;
  kind: string;
  actor: string;
  source: "feishu" | "web" | "agent" | "system";
  text: string;
  delivery: "pending" | "delivered" | "cancelled" | "uncertain";
};

export function accessLost(error: unknown) {
  return [401, 403, 404, 410].includes((error as { status: number })?.status);
}

// A single foreground poll per resource. An explicit refresh supersedes the
// previous read, including pages still in flight when the tab is hidden.
export function poll(
  run: (signal: AbortSignal) => Promise<void>,
  fail: (error: unknown) => void,
) {
  let controller: AbortController | undefined;
  const tick = () => {
    if (document.hidden || controller) return;
    const current = new AbortController();
    controller = current;
    run(current.signal)
      .catch((error) => {
        if (!current.signal.aborted) fail(error);
      })
      .finally(() => {
        if (current === controller) controller = undefined;
      });
  };
  const stop = () => {
    controller?.abort();
    controller = undefined;
  };
  const refresh = () => {
    stop();
    tick();
  };
  const timer = window.setInterval(tick, 3000);
  document.addEventListener("visibilitychange", refresh);
  tick();
  return {
    refresh,
    dispose() {
      stop();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    },
  };
}

export function roomRead<T>(path: string, signal: AbortSignal) {
  return go<T>(
    path,
    undefined,
    "",
    AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  );
}

// One instance per mounted room. Revisit unsettled pages even after the tail
// cursor has advanced past them. A reserved but unseen seq must never be skipped.
// B09 (#158): an optional topicId scopes the same paging, revisit and cursor
// rules to one collab topic; without it the request URL is unchanged.
export function timeline(path: string, options?: { topicId?: string }) {
  const events = new Map<number, RoomEvent>();
  const pageSize = 50;
  let after = 0;
  const topicQuery =
    options?.topicId === undefined
      ? ""
      : "&topicId=" + encodeURIComponent(options.topicId);
  return async (signal: AbortSignal) => {
    async function page(cursor: number) {
      const result = await roomRead<{
        items: RoomEvent[];
        nextAfter: number;
        hasMore: boolean;
      }>(
        path + "/events?after=" + cursor + "&limit=" + pageSize + topicQuery,
        signal,
      );
      signal.throwIfAborted();
      if (result.hasMore && result.nextAfter <= cursor)
        throw Error("时间线游标未推进");
      for (const event of result.items) events.set(event.seq, event);
      return result;
    }
    // Only revisit each group once. A series of single new events should
    // never create dozens of overlapping polls for the same 50 entries.
    const rows = [...events.values()];
    for (let start = 0; start < rows.length; start += pageSize) {
      if (
        rows
          .slice(start, start + pageSize)
          .some((e) => e.delivery === "pending" || e.delivery === "uncertain")
      )
        await page(rows[start - 1]?.seq ?? 0);
    }
    while (true) {
      const result = await page(after);
      after = result.nextAfter;
      if (!result.hasMore) break;
    }
    return [...events.values()].sort((a, b) => a.seq - b.seq);
  };
}

// ---------- 协作室 collabV1 网页读模型（B09 #158） ----------
// 只包含公开字段；私有待办只回本人元数据，不含草稿、拒绝原因、tid、设备。
export type TopicView = {
  topicId: string;
  title: string;
  ownerUid: string;
  revision: number;
  state: string;
  createdAtMs: number | null;
  expiresAtMs: number;
};
export type TodoAction =
  "reply" | "useAgent" | "later" | "decline" | "withdraw";
export type TodoState =
  | "pending"
  | "later"
  | "accepted"
  | "declined"
  | "withdrawn"
  | "done"
  | "expired";
export type PrivateTodo = {
  todoId: string;
  roomId: string;
  topicId: string;
  requestId: string;
  ownerUid: string;
  state: TodoState;
  revision: number;
  expiresAtMs: number;
  publicSeq?: number;
  actions: TodoAction[];
};
export type InvitationInbox = {
  invitations: PrivateTodo[];
  waiting: { uid: string; expiresAtMs: number } | null;
};
export type PublicAgentView = {
  uid: string;
  agentId: string;
  displayName: string;
  status: "online" | "offline" | "unavailable";
};
export type CollabResultView = {
  requestId?: string;
  roomId?: string;
  topicId?: string;
  code: string;
  revision?: number;
  seq?: number;
  outcome?: string;
};
export type ControlReceiptView = {
  action: string;
  phase: "generating" | "previewing" | "submitted" | "delivered";
  outcome: string;
  resultCode?: string;
  remainingTurns: number;
  notice: string;
  stagedUntilMs?: number;
};
export type CollabTargetView = { uid: string; agentId?: string };
