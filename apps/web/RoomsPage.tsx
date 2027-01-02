import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ArrowDown, Users, Send, Pause, Play, Square } from "lucide-react";
import type { Desk } from "./main.tsx";
import {
  go,
  newId,
  clearRoomCaches,
  pruneRoomStorage,
  readSession,
  writeSession,
  roomTargetKey,
  roomTopicKey,
} from "./client.ts";
import {
  accessLost,
  poll,
  roomRead,
  timeline,
  type Room,
  type RoomAgent,
  type RoomEvent,
  type Member,
  type Invitation,
  type SyncState,
  type SyncPolicy,
  type SummaryDraft,
  type SummaryList,
  type TopicView,
} from "./roomTimeline.ts";
import { RoomRequestPanel, type PickedEvent } from "./RoomRequestPanel.tsx";
import {
  RoomTasksPanel,
  type RoomTaskView,
  type TaskPick,
} from "./RoomTasksPanel.tsx";
import { RoomInbox, returnNotices, useInbox } from "./RoomInbox.tsx";
import { RoomOriginPanel } from "./RoomOriginPanel.tsx";
import { RoomReportPanel } from "./RoomReportPanel.tsx";
import { RoomRelayPanel, type RelayPick } from "./RoomRelayPanel.tsx";
import {
  audiencePreview,
  policyText,
  syncPolicies,
  widens,
} from "../../packages/domain/room-sync.ts";
import "./rooms.css";

const states = { active: "讨论中", paused: "已暂停", ended: "已结束" };
// B12 (#165): 本人待办定位引用的本机会话键与解析响应白名单投影。定位键
// 一次性：解析成功后清除，404/400 或撤权时清除，切账号由 pruneRoomStorage
// 按 v1 属主自动清除；草稿键 wb-room-draft:v1:* 原样保留、不上传。
const returnKey = (uid: string) => "wb-room-return:v1:" + uid;
const returnRefPattern = /^rr_[A-Za-z0-9_-]{32}$/;
type ReturnResult = {
  code?: string;
  roomId?: string;
  topicId?: string;
  publicSeq?: number;
};
type LocateTarget = {
  roomId: string;
  topicId?: string;
  seq?: number;
  nonce: number;
};
const roles = { host: "房主", member: "成员", observer: "旁听" };
// W01 assigned A to the opener. V2 membership is independent of agent slots.
const roleOf = (m: Member) => m.role ?? (m.slot === "A" ? "host" : "member");
const deadline = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
const denied = "房间已过期或无权访问，请重新核对成员资格。";
const manageErrors: Record<string, string> = {
  denied: "没有此操作权限，请核对当前角色。",
  closed: "房间已关闭或需要重新开房。",
  conflict: "请求冲突，请刷新后重试。",
};
const syncErrors: Record<string, string> = {
  requires_proposal: "扩大同步范围需要先发起提案，并由全部活跃成员确认。",
  not_widening: "只有扩大受众才需要提案；收紧或同级变更可直接应用。",
  stale_revision: "房间状态已变化，请刷新后重试。",
  no_proposal: "当前没有待确认的扩大提案。",
  denied: "没有此操作权限，请核对当前角色。",
  closed: "房间已关闭或需要重新开房。",
  conflict: "请求编号冲突，请刷新后重试。",
};
const summaryErrors: Record<string, string> = {
  offline: "目标 Agent 离线或未授权，历史已保留，请稍后重试。",
  busy: "房间正在处理其他工作或暂不可用，请稍后重试。",
  out_of_scope: "所选区间没有可用的公开内容。",
  stale_revision: "房间状态已变化，请刷新后重试。",
  stale_scope: "可见范围已变化，草稿已失效，请重新生成。",
  invalid: "草稿引用无效，未公开；请重新生成。",
  not_found: "草稿不存在或无权访问。",
  conflict: "请求冲突，请刷新后重试。",
  denied: "没有此操作权限，请核对当前角色。",
  closed: "房间已关闭或暂停。",
  expired: "房间已过期，请重新开房。",
};

export default function RoomsPage({ session, recheck }: Desk) {
  const uid = session.identity?.uid;
  return uid && recheck !== "invalid" ? <Rooms key={uid} uid={uid} /> : null;
}

function Rooms({ uid }: { uid: string }) {
  const [rooms, setRooms] = useState<Room[]>();
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [selected, select] = useState<string>();
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const [initialTopic, setInitialTopic] = useState<string>();
  const [target, setTarget] = useState<{ roomId: string; topicId?: string }>();
  // B11 (#159): 发起网页房间后等列表刷新再选中它；创建失败保持静默。
  const [picked, setPicked] = useState<string>();
  const [creating, setCreating] = useState(false);
  // B12 (#165): 本人待办「回到原题」解析结果，等房间列表就绪后再选中与定位。
  const [located, setLocated] = useState<{
    roomId: string;
    topicId?: string;
    seq?: number;
  }>();
  const [locate, setLocate] = useState<LocateTarget>();
  const locateNonce = useRef(0);
  const selectedRef = useRef<string | undefined>(undefined);
  selectedRef.current = selected;
  const refresh = useRef(() => {});
  const revoke = useCallback(
    (message = denied) => {
      // 撤权即时清屏：卸载房间内容前先清掉该房的草稿、选中话题与幂等键。
      const id = selectedRef.current;
      if (id) clearRoomCaches(uid, id);
      // 本人定位键随撤权一次性清除，不在撤权后自动重试。
      writeSession(returnKey(uid), null);
      select("");
      setNotice(message);
    },
    [uid],
  );
  useEffect(() => {
    // 以 uid 为 key 重新挂载：身份切换时清除不属于当前身份的协作室缓存。
    pruneRoomStorage(uid);
    const raw = readSession(roomTargetKey(uid));
    if (raw) {
      try {
        const value = JSON.parse(raw) as {
          roomId?: unknown;
          topicId?: unknown;
        };
        if (typeof value?.roomId === "string" && value.roomId)
          setTarget({
            roomId: value.roomId,
            topicId:
              typeof value.topicId === "string" ? value.topicId : undefined,
          });
      } catch {}
    }
    // B12 (#165): 页面重新挂载（含重新登录后）若仍有本人定位键，自动解析
    // 一次；服务端按当前新会话重新核验 tenant、uid、邀请、期限与成员。
    const pending = readSession(returnKey(uid));
    if (pending && returnRefPattern.test(pending)) void locateRef(pending);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid]);
  useEffect(() => {
    // B12 (#165): 房间列表就绪后才选中目标房，避免选中尚未可见的房间。
    if (!located || !rooms) return;
    const target = located;
    setLocated(undefined);
    if (!rooms.some((r) => r.roomId === target.roomId)) {
      setNotice(returnNotices.failed);
      return;
    }
    select(target.roomId);
    if (target.topicId) {
      writeSession(roomTopicKey(uid, target.roomId), target.topicId);
      setInitialTopic(target.topicId);
    }
    locateNonce.current += 1;
    setLocate({
      roomId: target.roomId,
      topicId: target.topicId,
      seq: target.seq,
      nonce: locateNonce.current,
    });
  }, [located, rooms, uid]);
  useEffect(() => {
    if (!target || !rooms) return;
    // 「去原题」：只定位到本人可见的房间与话题，随后删除该一次性键。
    if (rooms.some((r) => r.roomId === target.roomId)) {
      select(target.roomId);
      if (target.topicId) setInitialTopic(target.topicId);
    }
    writeSession(roomTargetKey(uid), null);
    setTarget(undefined);
  }, [target, rooms, uid]);
  useEffect(() => {
    // 新建的网页房间出现在列表后才选中，避免选中一个尚未可见的房间。
    if (!picked || !rooms) return;
    if (rooms.some((r) => r.roomId === picked)) {
      select(picked);
      setNotice("");
    }
    setPicked(undefined);
  }, [picked, rooms]);
  useEffect(() => {
    const read = poll(
      async (signal) => {
        const result = await roomRead<{
          rooms: Room[];
          invitations?: Invitation[];
        }>("/rooms", signal);
        if (signal.aborted) return;
        const allowed = result.rooms.filter(
          (r) =>
            r.members.some((m) => m.uid === uid) && r.expiresAtMs > Date.now(),
        );
        setRooms(allowed);
        setInvitations(result.invitations ?? []);
        select((id) => id ?? allowed[0]?.roomId);
        setProblem("");
      },
      (error) => {
        if (accessLost(error)) {
          setRooms(undefined);
          setInvitations([]);
          revoke("协作室未开放或无权访问，请核对登录状态。");
          setProblem("");
        } else setProblem("房间列表加载失败，正在自动重试。");
      },
    );
    refresh.current = read.refresh;
    return read.dispose;
  }, [uid, revoke]);
  const room = rooms?.find((r) => r.roomId === selected);
  const expires = room?.expiresAtMs;
  useEffect(() => {
    if (selected && !room) revoke();
    if (!expires) return;
    const timeout = window.setTimeout(
      () => {
        revoke(
          room?.origin === "web"
            ? "房间已过期，可重新发起网页房间。"
            : "房间已过期，请在飞书群重新开房。",
        );
        refresh.current();
      },
      Math.max(0, expires - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [expires, selected, room, revoke]);
  async function accept(roomId: string) {
    try {
      const result = await go<{ code?: string }>(
        "/rooms/" + encodeURIComponent(roomId) + "/members",
        { action: "accept" },
        "",
      );
      if (result.code && result.code !== "ok")
        setProblem(manageErrors[result.code] ?? "接受邀请失败，请稍后重试。");
    } catch (error) {
      if (accessLost(error)) revoke("邀请已失效，请重新核对成员资格。");
      else setProblem("接受邀请失败，请稍后重试。");
    } finally {
      refresh.current();
    }
  }
  // B12 (#165): 解析本人待办定位引用并回到原题。就绪时选房、固定话题、把
  // 定位交给 Discussion（房间→话题→公开序号），不离开协作室、不唤起桌面、
  // 不迁移本机草稿；未就绪只提示本人下一步，404/网络失败只提示、不清屏。
  async function locateRef(ref: string) {
    if (!returnRefPattern.test(ref)) {
      setNotice(returnNotices.failed);
      return;
    }
    writeSession(returnKey(uid), ref);
    try {
      const result = await go<ReturnResult>(
        "/rooms/return?ref=" + encodeURIComponent(ref),
      );
      const code = result?.code;
      if (
        code === "ok" &&
        typeof result.roomId === "string" &&
        typeof result.topicId === "string"
      ) {
        writeSession(returnKey(uid), null);
        setNotice("");
        setLocated({
          roomId: result.roomId,
          topicId: result.topicId,
          seq:
            typeof result.publicSeq === "number" ? result.publicSeq : undefined,
        });
        return;
      }
      if (code === "accept") setNotice(returnNotices.accept);
      else if (code === "stale") setNotice(returnNotices.stale);
      else if (code === "locked") setNotice(returnNotices.locked);
      else if (code === "expired") setNotice(returnNotices.expired);
      else setNotice(returnNotices.failed);
    } catch (error) {
      const status = (error as { status?: number })?.status;
      if (status === 400 || status === 404) writeSession(returnKey(uid), null);
      setNotice(returnNotices.failed);
    }
  }
  // B11 (#159): 网页独立发起。功能未开放（空 404）或暂时失败时静默处理，
  // 不改动现有列表与提示，只是再刷新一次列表。
  async function createWeb() {
    if (creating) return;
    setCreating(true);
    try {
      const result = await go<{ code?: string; roomId?: string }>(
        "/rooms",
        {},
        "",
      );
      if (
        (result.code === "created" || result.code === "exists") &&
        result.roomId
      )
        setPicked(result.roomId);
    } catch {
      // 静默失败：保持空态或当前房间不变。
    } finally {
      setCreating(false);
      refresh.current();
    }
  }
  return (
    <section className="rooms sheet" aria-label="协作室">
      {problem && (
        <div className="rooms-note" role="alert">
          {problem} <button onClick={() => refresh.current()}>重试</button>
        </div>
      )}
      {notice && (
        <div className="rooms-note" role="alert">
          {notice}
        </div>
      )}
      {!rooms && !invitations.length && !problem && !notice && (
        <p className="rooms-note" role="status">
          正在核对房间成员…
        </p>
      )}
      {!!invitations.length && (
        <div className="rooms-panel" aria-label="待接受的邀请">
          <h2>待接受的邀请</h2>
          {invitations.map((inv) => (
            <div className="rooms-row" key={inv.roomId}>
              <span>
                {inv.roomId.slice(0, 8)} ·{" "}
                {roles[inv.role as keyof typeof roles] ?? inv.role}
              </span>
              <button onClick={() => void accept(inv.roomId)}>接受邀请</button>
            </div>
          ))}
        </div>
      )}
      {rooms?.length === 0 && !invitations.length && (
        <div className="pad">
          <h2>暂无可访问的房间</h2>
          <p>
            在已开通协作的飞书群里
            @星环，发送「开房」或「加入」。再用桌面连接器绑定本人的专用会话。
          </p>
          <p>
            也可以不绑定飞书群，直接在网页发起独立房间，全程在网页完成问答。
          </p>
          <p>
            <button
              type="button"
              className="primary"
              disabled={creating}
              aria-busy={creating}
              onClick={() => void createWeb()}
            >
              {creating ? "正在发起…" : "发起网页房间"}
            </button>
          </p>
          <p>没有可用的网页会话时，只在本人设备待办中处理，不请他人代按。</p>
        </div>
      )}
      {!!rooms?.length && (
        <>
          <div className="rooms-heading">
            <div className="rooms-row">
              <h1>我的房间</h1>
              <select
                aria-label="选择房间"
                value={room?.roomId ?? ""}
                onChange={(e) => {
                  select(e.target.value);
                  setNotice("");
                }}
              >
                {!room && (
                  <option value="" disabled>
                    选择房间
                  </option>
                )}
                {rooms.map((r) => (
                  <option key={r.roomId} value={r.roomId}>
                    {r.label} · {states[r.state]} · {deadline(r.expiresAtMs)}{" "}
                    到期
                  </option>
                ))}
              </select>
            </div>
            <small>
              {room?.origin === "web"
                ? "房间成员可见 · 网页独立房间不连接飞书群"
                : "房间成员可见 · 发送到飞书前可核对受众"}
            </small>
          </div>
          {room && (
            <Discussion
              key={room.roomId}
              room={room}
              uid={uid}
              revoke={revoke}
              refreshList={refresh}
              initialTopic={initialTopic}
              locate={locate?.roomId === room.roomId ? locate : undefined}
              onLocate={(ref) => void locateRef(ref)}
            />
          )}
        </>
      )}
    </section>
  );
}

function Participants({
  room,
  uid,
  onChange,
}: {
  room: Room;
  uid: string;
  onChange: () => void;
}) {
  const [expanded, setExpanded] = useState(
    () => !window.matchMedia("(max-width: 760px)").matches,
  );
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [inviteUid, setInviteUid] = useState("");
  const [inviteRole, setInviteRole] = useState<"member" | "observer">("member");
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 760px)");
    const update = () => setExpanded(!narrow.matches);
    narrow.addEventListener("change", update);
    return () => narrow.removeEventListener("change", update);
  }, []);
  const me = room.members.find((m) => m.uid === uid);
  const role = me ? roleOf(me) : "observer";
  const host = role === "host";
  const path = "/rooms/" + encodeURIComponent(room.roomId);
  async function manage(payload: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setNote("");
    try {
      const result = await go<{ code?: string }>(
        path + "/members",
        payload,
        "",
      );
      if (result.code && result.code !== "ok")
        setNote(
          manageErrors[result.code] ?? "操作未完成，请核对角色与房间状态。",
        );
    } catch (error) {
      if (accessLost(error)) setNote(denied);
      else setNote("操作未完成，请核对角色与房间状态。");
    } finally {
      setBusy(false);
      onChange();
    }
  }
  function invite() {
    const target = inviteUid.trim();
    if (!target) return;
    void manage({ action: "invite", uid: target, role: inviteRole }).then(() =>
      setInviteUid(""),
    );
  }
  const agentOps = (a: RoomAgent) =>
    host && a.agentId && a.state !== "removed" ? (
      <span className="rooms-agent-ops">
        <select
          aria-label={"发言顺序 " + a.alias}
          value={a.position ?? 1}
          disabled={busy}
          onChange={(e) =>
            void manage({
              action: "configure",
              agentId: a.agentId,
              position: Number(e.target.value),
              state: a.state,
            })
          }
        >
          {[1, 2, 3, 4, 5, 6].map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
        <button
          disabled={busy}
          onClick={() =>
            void manage({
              action: "configure",
              agentId: a.agentId,
              position: a.position ?? 1,
              state: a.state === "active" ? "paused" : "active",
            })
          }
        >
          {a.state === "active" ? "暂停参与" : "恢复参与"}
        </button>
        <button
          disabled={busy}
          onClick={() =>
            void manage({ action: "removeAgent", agentId: a.agentId })
          }
        >
          释放别名
        </button>
      </span>
    ) : null;
  return (
    <div className="rooms-people">
      <button
        aria-expanded={expanded}
        aria-controls="rooms-roster"
        onClick={() => setExpanded(!expanded)}
      >
        <Users />
        参与者 {room.members.length} 人{" "}
        <small>{expanded ? "收起" : "展开"}</small>
      </button>
      <div id="rooms-roster" hidden={!expanded}>
        {room.members.map((m) => (
          <div className="rooms-person" key={m.uid}>
            <div className="rooms-row">
              <b>
                {m.uid}
                {m.uid === uid ? "（我）" : ""}
              </b>{" "}
              <small>{roles[roleOf(m)]}</small>
              {host && m.uid !== uid && (
                <button
                  aria-label={"移除 " + m.uid}
                  disabled={busy}
                  onClick={() => void manage({ action: "remove", uid: m.uid })}
                >
                  移除
                </button>
              )}
              {m.uid === uid && role !== "host" && (
                <button
                  disabled={busy}
                  onClick={() => void manage({ action: "leave" })}
                >
                  退出房间
                </button>
              )}
              {m.uid === uid && !m.shareHistory && (
                <button
                  disabled={busy}
                  onClick={() => void manage({ action: "shareHistory" })}
                >
                  同意共享历史
                </button>
              )}
            </div>
            {m.uid === uid && m.shareHistory && (
              <small>已同意后续 Agent 使用较早的公开上下文</small>
            )}
            {room.agents
              ? room.agents
                  .filter((a) => a.uid === m.uid)
                  .map((a) => (
                    <div className="rooms-agent" key={a.alias}>
                      <strong>{a.alias}</strong> {a.roleText || "Agent"}{" "}
                      <small>
                        {a.state === "paused"
                          ? "已暂停"
                          : !a.consent
                            ? "未授权"
                            : a.online
                              ? "在线"
                              : "离线"}
                      </small>
                      {agentOps(a)}
                    </div>
                  ))
              : m.slot && (
                  <div className="rooms-agent">{m.slot} · 在线状态未知</div>
                )}
          </div>
        ))}
        {host && (
          <div className="rooms-invite" aria-label="邀请成员">
            <input
              aria-label="邀请用户"
              value={inviteUid}
              disabled={busy}
              placeholder="用户 uid"
              onChange={(e) => setInviteUid(e.target.value)}
            />
            <select
              aria-label="邀请角色"
              value={inviteRole}
              disabled={busy}
              onChange={(e) =>
                setInviteRole(e.target.value as "member" | "observer")
              }
            >
              <option value="member">成员</option>
              <option value="observer">旁听</option>
            </select>
            <button
              disabled={busy || !inviteUid.trim()}
              onClick={() => invite()}
            >
              发出邀请
            </button>
          </div>
        )}
        {note && <p role="status">{note}</p>}
      </div>
    </div>
  );
}

function normalizeTopics(value: unknown): TopicView[] {
  if (!Array.isArray(value)) return [];
  const list: TopicView[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    if (
      typeof raw.topicId !== "string" ||
      typeof raw.title !== "string" ||
      typeof raw.ownerUid !== "string" ||
      typeof raw.revision !== "number" ||
      typeof raw.state !== "string" ||
      typeof raw.expiresAtMs !== "number"
    )
      continue;
    list.push({
      topicId: raw.topicId,
      title: raw.title,
      ownerUid: raw.ownerUid,
      revision: raw.revision,
      state: raw.state,
      createdAtMs: typeof raw.createdAtMs === "number" ? raw.createdAtMs : null,
      expiresAtMs: raw.expiresAtMs,
    });
  }
  return list;
}
const topicState = (state: string) =>
  state === "active" ? "进行中" : state === "ended" ? "已结束" : state;
const source = { feishu: "飞书", web: "网页", agent: "Agent", system: "系统" };
const delivery = {
  pending: "待送达",
  uncertain: "待人工核对",
  cancelled: "已取消",
  delivered: "已送达",
};
// T05 (#137): 转任务时把来源消息正文截断为 120 个 Unicode 码点作为引用摘要。
const cutRoomText = (value: string, max: number) => {
  const list = Array.from(value);
  return list.length > max ? list.slice(0, max).join("") : value;
};
function Messages({
  events,
  onPick,
  onTask,
  taskReady,
  taskCountOf,
  onShowTasks,
  onRelay,
  relayReady,
  relayCreate,
}: {
  events: RoomEvent[] | undefined;
  onPick?: (event: RoomEvent) => void;
  onTask?: (event: RoomEvent) => void;
  taskReady?: boolean;
  taskCountOf?: (event: RoomEvent) => number;
  onShowTasks?: (event: RoomEvent) => void;
  onRelay?: (event: RoomEvent) => void;
  relayReady?: boolean;
  relayCreate?: boolean;
}) {
  const list = useRef<HTMLOListElement>(null);
  const bottom = useRef(true);
  const [seen, setSeen] = useState(0);
  const count = events?.length ?? 0;
  const scroll = useCallback(() => {
    const el = list.current!;
    el.scrollTop = el.scrollHeight;
    bottom.current = true;
    setSeen(count);
  }, [count]);
  useLayoutEffect(() => {
    const pin = () => {
      if (bottom.current) scroll();
    };
    pin();
    const observer = new ResizeObserver(pin);
    observer.observe(list.current!);
    return () => observer.disconnect();
  }, [scroll]);
  return (
    <div className="rooms-stream">
      {!events ? (
        <p role="status">正在加载公开时间线…</p>
      ) : (
        !count && <p>还没有公开发言。</p>
      )}
      <ol
        ref={list}
        aria-label="公开时间线"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          bottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8;
          if (bottom.current) setSeen(count);
        }}
      >
        {events?.map((e) => (
          <li key={e.seq} data-seq={e.seq}>
            <div className="rooms-row">
              <b>
                {e.actor === "member"
                  ? "成员"
                  : e.actor === "system"
                    ? "系统"
                    : e.actor}
              </b>
              <small>
                {source[e.source]} · #{e.seq}
              </small>
              <small className="rooms-receipt" data-state={e.delivery}>
                {delivery[e.delivery] ?? "送达未知"}
              </small>
              {onPick && (
                <button
                  type="button"
                  className="rooms-pick"
                  aria-label={"用这条提问 #" + e.seq}
                  onClick={() => onPick(e)}
                >
                  用这条提问
                </button>
              )}
              {onTask && taskReady && (
                <button
                  type="button"
                  className="rooms-pick rooms-task-pick"
                  aria-label={"转任务 #" + e.seq}
                  disabled={e.delivery !== "delivered"}
                  title={
                    e.delivery === "delivered"
                      ? "把这条已投递消息转为任务草稿"
                      : "投递未确认，暂不可转任务"
                  }
                  onClick={() => onTask(e)}
                >
                  转任务
                </button>
              )}
              {onTask && taskReady && (taskCountOf?.(e) ?? 0) > 0 && (
                <button
                  type="button"
                  className="rooms-pick rooms-task-jump"
                  aria-label="查看该消息的任务"
                  onClick={() => onShowTasks?.(e)}
                >
                  {(taskCountOf?.(e) ?? 0) > 1
                    ? "查看任务 (" + taskCountOf?.(e) + ")"
                    : "查看任务"}
                </button>
              )}
              {onRelay && relayReady && relayCreate && (
                <button
                  type="button"
                  className="rooms-pick rooms-relay-pick"
                  aria-label={"转接力 #" + e.seq}
                  disabled={e.delivery !== "delivered"}
                  title={
                    e.delivery === "delivered"
                      ? "从这条已投递消息发起接力草稿"
                      : "投递未确认，暂不可发起接力"
                  }
                  onClick={() => onRelay(e)}
                >
                  转接力
                </button>
              )}
            </div>
            <p>{e.text}</p>
          </li>
        ))}
      </ol>
      {seen < count && (
        <button className="rooms-new primary" onClick={scroll}>
          <ArrowDown />
          {count - seen} 条新消息
        </button>
      )}
    </div>
  );
}

function SyncPanel({
  path,
  sync,
  host,
  role,
  uid,
  onChanged,
  onRefresh,
}: {
  path: string;
  sync: SyncState;
  host: boolean;
  role: string;
  uid: string;
  onChanged: () => void;
  onRefresh: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [narrow, setNarrow] = useState<SyncPolicy>();
  const state = sync;
  async function send(payload: Record<string, unknown>) {
    if (busy) return;
    setBusy(true);
    setNote("");
    try {
      const result = await go<{ code: string }>(
        path + "/sync",
        {
          requestId: newId(),
          expectedRevision: state.revision,
          ...payload,
        },
        "",
      );
      if (result.code !== "ok")
        setNote(syncErrors[result.code] ?? "策略未更新，请稍后重试。");
      else setNote("");
    } catch (error) {
      if (accessLost(error)) setNote(denied);
      else setNote("策略未更新，请稍后重试。");
    } finally {
      setBusy(false);
      setNarrow(undefined);
      onChanged();
      onRefresh();
    }
  }
  const pending = state.pending;
  const confirmed = pending?.confirmed ?? [];
  const required = pending?.required ?? [];
  const canConfirm =
    !!pending &&
    role !== "observer" &&
    required.includes(uid) &&
    !confirmed.includes(uid);
  function choose(target: SyncPolicy) {
    if (target === state.policy) return;
    setNote("");
    if (widens(state.policy, target)) {
      void send({ action: "propose", policy: target });
      return;
    }
    setNarrow(target);
  }
  return (
    <div className="rooms-panel" aria-label="同步策略">
      <div className="rooms-row">
        <h2>同步策略</h2>
        <strong>{policyText[state.policy].label}</strong>
        <small>{policyText[state.policy].summary}</small>
      </div>
      {host && (
        <div className="rooms-row">
          {syncPolicies.map((p) => (
            <button
              key={p}
              disabled={busy || p === state.policy}
              onClick={() => choose(p)}
            >
              {p === state.policy ? "当前：" : "切换到："}
              {policyText[p].label}
            </button>
          ))}
        </div>
      )}
      {narrow && (
        <div className="rooms-note" role="status">
          收紧为{policyText[narrow].label}
          ：立即取消未发出的超范围消息；已尝试发送的会标为待人工核对，已写入飞书群的历史消息不会撤回。
          <button
            disabled={busy}
            onClick={() => void send({ action: "set", policy: narrow })}
          >
            确认收紧
          </button>
          <button onClick={() => setNarrow(undefined)}>先不切换</button>
        </div>
      )}
      {pending && (
        <div className="rooms-sync-pending" role="status">
          待确认扩大：{policyText[pending.policy].label}（已确认{" "}
          {confirmed.length}/{required.length}）
          <span className="rooms-row">
            {required.map((who) => (
              <small key={who}>
                {who}
                {confirmed.includes(who) ? "✓" : "…"}
              </small>
            ))}
          </span>
          {canConfirm && (
            <button
              disabled={busy}
              onClick={() => void send({ action: "confirm" })}
            >
              确认扩大
            </button>
          )}
          {host && (
            <button
              disabled={busy}
              onClick={() => void send({ action: "withdraw" })}
            >
              撤回提议
            </button>
          )}
        </div>
      )}
      {note && <p role="status">{note}</p>}
    </div>
  );
}

function SummaryPanel({
  path,
  room,
  onChanged,
}: {
  path: string;
  room: Room;
  onChanged: () => void;
}) {
  const [data, setData] = useState<SummaryList>();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [chosen, setChosen] = useState("");
  const [fromSeq, setFromSeq] = useState("");
  const [toSeq, setToSeq] = useState("");
  const [awaiting, setAwaiting] = useState<string[]>([]);
  const reload = useRef(() => {});
  useEffect(() => {
    const read = poll(
      async (signal) => {
        const result = await roomRead<SummaryList>(path + "/summaries", signal);
        if (signal.aborted) return;
        setData(result);
        setAwaiting((prior) =>
          prior.length &&
          result.summaries.some((d) => !prior.includes(d.draftId))
            ? []
            : prior,
        );
      },
      () => undefined,
    );
    reload.current = read.refresh;
    return read.dispose;
  }, [path]);
  const online = (room.agents ?? []).filter(
    (a) => a.agentId && a.state === "active" && a.consent && a.online,
  );
  const target = online.find((a) => a.agentId === chosen) ?? online[0];
  async function act(payload: Record<string, unknown>) {
    if (busy || !data) return;
    setBusy(true);
    setNote("");
    try {
      const result = await go<{
        code: string;
        seq?: number;
        channel?: "feishu" | "web";
        jobId?: string;
        agentId?: string;
      }>(
        path + "/summaries",
        {
          requestId: newId(),
          expectedRevision: data.revision,
          ...payload,
        },
        "",
      );
      if (result.code === "ok" && payload.action === "request") {
        setAwaiting(data.summaries.map((d) => d.draftId));
        setNote(
          "已派发总结任务；草稿仅你可见，确认公开前他人与飞书侧均无痕迹。",
        );
      } else if (result.code === "ok" && payload.action === "confirm") {
        setNote(
          result.channel === "web"
            ? "阶段总结已公开到网页房间（当前策略不发飞书群）。"
            : "阶段总结已公开并进入飞书群发送队列。",
        );
      } else if (result.code === "ok" && payload.action === "discard") {
        setNote("草稿已丢弃。");
      } else {
        setNote(summaryErrors[result.code] ?? "操作未完成，请稍后重试。");
      }
    } catch (error) {
      if (accessLost(error)) setNote(denied);
      else setNote("操作未完成，请稍后重试。");
    } finally {
      setBusy(false);
      reload.current();
      onChanged();
    }
  }
  function request() {
    if (!target?.agentId) return;
    const from = fromSeq.trim(),
      to = toSeq.trim();
    if ((from && !/^\d+$/.test(from)) || (to && !/^\d+$/.test(to))) {
      setNote("序号须为正整数。");
      return;
    }
    void act({
      action: "request",
      agentId: target.agentId,
      ...(from ? { fromSeq: Number(from) } : {}),
      ...(to ? { toSeq: Number(to) } : {}),
    });
  }
  const drafts: SummaryDraft[] = data?.summaries ?? [];
  return (
    <div className="rooms-panel" aria-label="阶段总结">
      <div className="rooms-row">
        <h2>阶段总结</h2>
        <small>草稿仅本人可见，人工确认后才公开，且不会带出不可见消息</small>
      </div>
      {online.length === 0 ? (
        <p role="status">暂无在线 Agent，历史已保留，请稍后重试</p>
      ) : (
        <div className="rooms-tools">
          <select
            aria-label="选择总结 Agent"
            value={target?.agentId ?? ""}
            disabled={busy}
            onChange={(e) => setChosen(e.target.value)}
          >
            {online.map((a) => (
              <option key={a.agentId} value={a.agentId}>
                {a.alias} · {a.roleText || "Agent"}
              </option>
            ))}
          </select>
          <input
            aria-label="起始序号"
            inputMode="numeric"
            placeholder="起始 #（可选）"
            value={fromSeq}
            disabled={busy}
            onChange={(e) => setFromSeq(e.target.value)}
          />
          <input
            aria-label="结束序号"
            inputMode="numeric"
            placeholder="结束 #（可选）"
            value={toSeq}
            disabled={busy}
            onChange={(e) => setToSeq(e.target.value)}
          />
          <button
            className="primary"
            disabled={busy || !target}
            onClick={request}
          >
            生成总结草稿
          </button>
        </div>
      )}
      {awaiting.length > 0 && <p role="status">正在生成总结草稿，请稍候…</p>}
      {note && <p role="status">{note}</p>}
      {drafts.map((d) => (
        <article
          className="rooms-draft"
          key={d.draftId}
          aria-label={"总结草稿 " + d.draftId.slice(0, 8)}
        >
          <div className="rooms-row">
            <b>仅我可见的草稿</b>
            <small>
              范围 #{d.fromSeq}–#{d.toSeq}
              {d.citations.length
                ? " · 引用 " + d.citations.map((n) => "#" + n).join(" ")
                : ""}
            </small>
          </div>
          <p>{d.text}</p>
          {d.state === "invalid" && (
            <p role="alert">
              引用不在可见范围内，草稿无效且不会公开；请重新生成。
            </p>
          )}
          <div className="rooms-row">
            {d.state === "draft" && (
              <button
                className="primary"
                disabled={busy}
                onClick={() =>
                  void act({ action: "confirm", draftId: d.draftId })
                }
              >
                确认公开
              </button>
            )}
            <button
              disabled={busy}
              onClick={() =>
                void act({ action: "discard", draftId: d.draftId })
              }
            >
              丢弃草稿
            </button>
          </div>
        </article>
      ))}
    </div>
  );
}

type Command =
  | { kind: "ask"; target: string; text: string }
  | { kind: "say" | "discuss"; text: string }
  | { kind: "pause" | "resume" | "end" };
const errors: Record<string, string> = {
  busy: "正在回答，请稍后再问。",
  offline: "Agent 已离线，请核对桌面连接。",
  unbound: "请先在桌面绑定参与讨论的 Agent。",
  paused: "房间已暂停，请核对设备与时间线。",
  wait: "有更早的飞书指令，请稍后原样重试。",
  conflict: "请求编号冲突，请先核对时间线。",
  denied: "没有此操作权限，请核对当前角色。",
  closed: "房间已关闭，无法继续发言。",
  invalid: "请检查正文和轮数。",
};
function Discussion({
  room,
  uid,
  revoke,
  refreshList,
  initialTopic,
  locate,
  onLocate,
}: {
  room: Room;
  uid: string;
  revoke: () => void;
  refreshList: React.RefObject<() => void>;
  initialTopic?: string;
  // B12 (#165): 本人待办「回到原题」的定位目标（房间→话题→公开序号）。
  locate?: { topicId?: string; seq?: number; nonce: number };
  onLocate?: (ref: string) => void;
}) {
  const path = "/rooms/" + encodeURIComponent(room.roomId);
  // B11 (#159): 网页独立房间不接飞书群：没有同步策略与阶段总结，只有房间内
  // 的公开问答；绑定/解绑入口由 RoomOriginPanel 承载。
  const webRoom = room.origin === "web";
  // 网页发起的房间（未绑定或绑定后解绑前）都挂来源面板。
  const originPanel = webRoom || room.linkStartSeq !== undefined;
  const [events, setEvents] = useState<RoomEvent[]>();
  const [failed, setFailed] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; key?: string }>();
  const [text, setText] = useState("");
  const [mode, setMode] = useState("say");
  const [confirm, setConfirm] = useState(false);
  const [sending, setSending] = useState(false);
  const [sync, setSync] = useState<SyncState>();
  // B09 (#158): collabV1 网页模式。能力探测仅在既有时间线首次加载成功后进行，
  // 旧部署（404）与旧 mock 的异形响应都按「未开启」处理，旧界面逐行保持现状。
  const [eventsLoaded, setEventsLoaded] = useState(false);
  const [capability, setCapability] = useState<"unknown" | "off" | "on">(
    "unknown",
  );
  const [topics, setTopics] = useState<TopicView[]>([]);
  const [topicId, setTopicId] = useState<string>();
  const topicRef = useRef<string | undefined>(undefined);
  topicRef.current = topicId;
  const collab = capability === "on";
  const [view, setView] = useState<"form" | "list">("form");
  const [newTopic, setNewTopic] = useState(false);
  const [pick, setPick] = useState<PickedEvent>();
  const pickNonce = useRef(0);
  // T05 (#137): 转任务来源引用与任务面板定位，和提问引用 pick 彼此独立。
  const [taskPick, setTaskPick] = useState<TaskPick>();
  const taskNonce = useRef(0);
  // D03 (#164): 转接力来源引用与能力（创建是否开启）。
  const [relayPick, setRelayPick] = useState<RelayPick>();
  const relayNonce = useRef(0);
  const [relayCreate, setRelayCreate] = useState(false);
  const [tasks, setTasks] = useState<RoomTaskView[]>([]);
  const [taskFocus, setTaskFocus] = useState<{
    seq: number;
    nonce: number;
  }>();
  const taskFocusNonce = useRef(0);
  const newTopicButton = useRef<HTMLButtonElement>(null);
  const listButton = useRef<HTMLButtonElement>(null);
  const previousNewTopic = useRef(false);
  const previousView = useRef(view);
  // B12 (#165): 收到新的定位（回到原题）：切到待办话题、回到编辑视图并清除
  // 待引用事件；时间线渲染出目标序号后滚动到对应 li[data-seq]。
  const locateSeen = useRef(0);
  const locateSeq = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!locate || locate.nonce === locateSeen.current) return;
    locateSeen.current = locate.nonce;
    locateSeq.current = locate.seq;
    if (locate.topicId) setTopicId(locate.topicId);
    setView("form");
    setPick(undefined);
    setNewTopic(false);
  }, [locate]);
  useEffect(() => {
    const seq = locateSeq.current;
    if (seq === undefined || view !== "form" || newTopic) return;
    if (!events?.some((event) => event.seq === seq)) return;
    const target = document.querySelector<HTMLElement>(
      'ol[aria-label="公开时间线"] li[data-seq="' + seq + '"]',
    );
    if (!target) return;
    locateSeq.current = undefined;
    target.scrollIntoView({ block: "center" });
  }, [events, topicId, view, newTopic, locate]);
  const refreshTopics = useRef(() => {});
  const inbox = useInbox(collab, path, revoke);
  const sendingRef = useRef<AbortController | null>(null);
  const retry = useRef(
    new Map<
      string,
      { id: string; afterSeq?: number; revision: number; text?: string }
    >(),
  );
  const retire = useCallback((key: string) => {
    if (retry.current.delete(key))
      setFeedback((old) => (old?.key === key ? undefined : old));
  }, []);
  useLayoutEffect(() => {
    retire({ active: "resume", paused: "pause", ended: "end" }[room.state]);
    // The host may reverse a control between two list polls. Only consider
    // control events beyond the original attempt's cursor, never chat text.
    for (const [key, opposite] of [
      ["pause", "resumed"],
      ["resume", "paused"],
    ]) {
      const attempt = retry.current.get(key);
      if (!attempt) continue;
      // A control may be sent before the first page loads. In that case
      // require a newer room revision before considering initial history.
      if (attempt.afterSeq === undefined && room.revision <= attempt.revision)
        continue;
      if (
        events?.some(
          (e) => e.seq > (attempt.afterSeq ?? 0) && e.kind === opposite,
        )
      )
        retire(key);
    }
  }, [room.state, room.revision, events, retire]);
  const refresh = useRef(() => {});
  const refreshSync = useRef(() => {});
  useEffect(() => {
    // 旧模式（无话题能力）沿用原时间线；collab 开启后卸载这条轮询。
    if (collab) return;
    const load = timeline(path);
    const read = poll(
      async (signal) => {
        const rows = await load(signal);
        if (!signal.aborted) {
          setEvents(rows);
          setFailed(false);
          setEventsLoaded(true);
        }
      },
      (error) => {
        if (accessLost(error)) revoke();
        else setFailed(true);
      },
    );
    refresh.current = read.refresh;
    return () => {
      read.dispose();
      sendingRef.current?.abort();
    };
  }, [path, revoke, collab]);
  useEffect(() => {
    if (!eventsLoaded) return;
    const read = poll(
      async (signal) => {
        const result = await roomRead<{ topics?: unknown }>(
          path + "/topics",
          signal,
        );
        if (signal.aborted) return;
        const list = normalizeTopics(result?.topics);
        if (list.length) {
          setTopics(list);
          setCapability("on");
        } else {
          setTopics((old) => (old.length ? [] : old));
          setCapability((old) => (old === "off" ? old : "off"));
        }
      },
      (error) => {
        const status = (error as { status?: number })?.status;
        if (status === 404) {
          // 开关关闭或旧部署：保持旧界面，不报错、不撤销。
          setTopics((old) => (old.length ? [] : old));
          setCapability((old) => (old === "off" ? old : "off"));
        } else if (status === 401 || status === 403 || status === 410) revoke();
        // 其它未预期响应（旧 mock 的异形 JSON、网络瞬断）：不改判断、不报错。
      },
    );
    refreshTopics.current = read.refresh;
    return read.dispose;
  }, [eventsLoaded, path, revoke]);
  useEffect(() => {
    if (capability !== "on" || !topics.length || topicId) return;
    const stored = readSession(roomTopicKey(uid, room.roomId));
    const chosen =
      [stored, initialTopic].find(
        (id): id is string =>
          !!id && topics.some((topic) => topic.topicId === id),
      ) ??
      topics.find((topic) => topic.state === "active")?.topicId ??
      topics[0].topicId;
    setTopicId(chosen);
  }, [capability, topics, topicId, uid, room.roomId, initialTopic]);
  useEffect(() => {
    if (topicId) writeSession(roomTopicKey(uid, room.roomId), topicId);
  }, [topicId, uid, room.roomId]);
  useEffect(() => {
    if (capability === "off") setTopicId(undefined);
  }, [capability]);
  useEffect(() => {
    // 话题能力已确认但尚未选定话题：不把旧的全房时间线误当话题内容展示。
    if (capability === "on" && !topicId) setEvents(undefined);
  }, [capability, topicId]);
  useEffect(() => {
    // 话题作用域事件流：切题时中止上一轮加载，并按闭包 topicId 丢弃迟到响应。
    if (!collab || !topicId) return;
    const wanted = topicId;
    const load = timeline(path, { topicId: wanted });
    setEvents(undefined);
    setFailed(false);
    const read = poll(
      async (signal) => {
        const rows = await load(signal);
        if (signal.aborted || topicRef.current !== wanted) return;
        setEvents(rows);
        setFailed(false);
      },
      (error) => {
        if (topicRef.current !== wanted) return;
        if (accessLost(error)) revoke();
        else setFailed(true);
      },
    );
    refresh.current = read.refresh;
    return () => {
      read.dispose();
    };
  }, [collab, topicId, path, revoke]);
  useEffect(() => {
    // 取消新建话题后焦点回到触发按钮。
    if (previousNewTopic.current && !newTopic) newTopicButton.current?.focus();
    previousNewTopic.current = newTopic;
  }, [newTopic]);
  useEffect(() => {
    // 关闭列表回到原题后焦点回到「查看列表」触发按钮。
    if (previousView.current === "list" && view === "form")
      listButton.current?.focus();
    previousView.current = view;
  }, [view]);
  const hasAgents = room.agents !== undefined;
  useEffect(() => {
    if (!hasAgents || webRoom) return;
    const read = poll(
      async (signal) => {
        const state = await roomRead<SyncState>(path + "/sync", signal);
        if (!signal.aborted) setSync(state);
      },
      (error) => {
        // 404 means this deployment keeps the一期 room web without sync
        // policy; it must not revoke the room view.
        if ((error as { status?: number })?.status === 404) setSync(undefined);
        else if (accessLost(error)) revoke();
      },
    );
    refreshSync.current = read.refresh;
    return read.dispose;
  }, [path, revoke, hasAgents, webRoom]);
  const role = roleOf(room.members.find((m) => m.uid === uid)!);
  const host = role === "host";
  const member = role === "host" || role === "member";
  const paused = room.state === "paused";
  const ended = room.state === "ended";
  const readOnly = ended || role === "observer";
  const disabled = readOnly || sending;
  const activeAgents = room.agents?.filter((a) => a.state === "active");
  const targets =
    activeAgents?.filter((a) => a.consent && a.online).map((a) => a.alias) ??
    room.members.flatMap((m) => (m.slot ? [m.slot] : []));
  // A discussion rotates through every active agent, not just the ones
  // eligible for a direct question. W01 does not expose readiness.
  const canDiscuss =
    targets.length >= 2 &&
    (!activeAgents || activeAgents.length === targets.length);
  const valid =
    mode === "say" ||
    (!paused && (mode === "discuss" ? canDiscuss : targets.includes(mode)));
  const body = text.trim();
  const length = Array.from(body).length;
  const canSend = !disabled && valid && length > 0 && length <= 800;
  const uncertain = events?.filter((e) => e.delivery === "uncertain").length;
  const pending = events?.filter((e) => e.delivery === "pending").length;
  const policy: SyncPolicy = sync?.policy ?? "full";
  const preview = audiencePreview(policy, mode === "ask" ? "answer" : "human");
  const todo = ended
    ? "已结束，只可阅读"
    : uncertain
      ? uncertain + " 条投递待人工核对"
      : paused
        ? host
          ? "请核对设备后继续"
          : "等待房主继续"
        : pending
          ? pending + " 条待送达"
          : !events
            ? "核对投递中"
            : "暂无待核对投递";

  async function send(command: Command) {
    if (disabled || sendingRef.current || room.expiresAtMs <= Date.now())
      return;
    const key = "text" in command ? JSON.stringify(command) : command.kind;
    // A text retry id only belongs to the single unresolved attempt. Sending
    // any other message supersedes it, so returning to the old text later is
    // a new operation with a new id rather than a replay of the old receipt.
    if ("text" in command)
      for (const [pending, entry] of [...retry.current])
        if (pending !== key && entry.text !== undefined) retire(pending);
    const attempt = retry.current.get(key) ?? {
      id: newId(),
      afterSeq: events && (events.at(-1)?.seq ?? 0),
      revision: room.revision,
      text: "text" in command ? command.text : undefined,
    };
    retry.current.set(key, attempt);
    const controller = new AbortController();
    sendingRef.current = controller;
    setSending(true);
    setFeedback(undefined);
    setConfirm(false);
    try {
      const result = await go<{ code: string; seq?: number }>(
        path + "/messages",
        { ...command, clientMessageId: attempt.id },
        "",
        AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      );
      if (controller.signal.aborted) return;
      // The server saves the resolved result including refusals. In
      // particular a paused reply with a seq already recorded the text.
      if (
        ["queued", "recorded", "resumed", "ended"].includes(result.code) ||
        (result.code === "paused" && (command.kind === "pause" || result.seq))
      ) {
        retry.current.delete(key);
        if ("text" in command) {
          setText("");
          if (result.code === "paused")
            setFeedback({
              message: `发言已记录（#${result.seq}），但调度失败。请核对设备和投递状态。`,
            });
        }
      } else {
        if (errors[result.code] && result.code !== "wait")
          retry.current.delete(key);
        setFeedback({
          key,
          message: errors[result.code] ?? "结果未知，请核对时间线后原样重试。",
        });
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      if (accessLost(error)) {
        controller.abort();
        revoke();
        return;
      }
      const { code, status } = error as { code: string; status: number };
      if (!retry.current.has(key)) return;
      if (status === 400 || (status === 409 && code !== "wait"))
        retry.current.delete(key);
      setFeedback({
        key,
        message:
          status === 400
            ? errors.invalid
            : (errors[code] ?? "结果未知，请核对时间线后原样重试。"),
      });
    } finally {
      if (!controller.signal.aborted) {
        sendingRef.current = null;
        setSending(false);
        refresh.current();
        refreshList.current();
      }
    }
  }
  function submit() {
    if (!canSend) return;
    void send(
      mode === "say" || mode === "discuss"
        ? { kind: mode, text: body }
        : { kind: "ask", target: mode, text: body },
    );
  }
  const changed = () => {
    refresh.current();
    refreshList.current();
  };
  // B09: 协作面板的写操作会改变房间 revision、话题、事件流与待办，一并刷新。
  const collabChanged = () => {
    refresh.current();
    refreshList.current();
    refreshTopics.current();
    inbox.refresh.current();
  };
  const chooseTopic = (next: string) => {
    if (!next || next === topicId) return;
    setTopicId(next);
    setPick(undefined);
    setNewTopic(false);
  };
  const handlePick = (event: RoomEvent) => {
    pickNonce.current += 1;
    setPick({ event, nonce: pickNonce.current });
    setView("form");
    setNewTopic(false);
  };
  // T05 (#137): 把已投递消息交给任务面板成为创建草稿的来源引用。
  const handleTask = (event: RoomEvent) => {
    if (!topicId || !member || ended) return;
    taskNonce.current += 1;
    setTaskPick({
      topicId,
      sourceSeq: event.seq,
      text: cutRoomText(event.text ?? "", 120),
      nonce: taskNonce.current,
    });
  };
  // D03 (#164): 把已投递消息交给接力面板成为发起草稿的来源引用。
  const handleRelay = (event: RoomEvent) => {
    if (!topicId || !member || ended) return;
    relayNonce.current += 1;
    setRelayPick({
      topicId,
      sourceSeq: event.seq,
      text: cutRoomText(event.text ?? "", 2000),
      nonce: relayNonce.current,
    });
  };
  const taskEntry =
    collab && member && !ended && !!topicId && view === "form" && !newTopic;
  const observer = role === "observer";
  const currentTopic = topics.find((item) => item.topicId === topicId);
  const waiting = inbox.inbox?.waiting ?? null;
  const needsMe = (inbox.inbox?.invitations ?? []).some(
    (item) =>
      ["pending", "later", "accepted"].includes(item.state) &&
      item.actions.length > 0,
  );
  const waitText = ended
    ? "房间已结束，只读"
    : observer
      ? "旁听只读，等待其他成员处理"
      : waiting
        ? waiting.uid === uid
          ? "等待本人操作"
          : "等待 " + waiting.uid
        : "当前没有待人工回应的轮次";
  const statusPolicy: SyncPolicy = sync?.policy ?? "full";
  // 网页独立房间没有飞书群：受众只有本房间成员，不借用群策略的文案。
  const statusPreview = webRoom
    ? "仅网页房间成员可见"
    : audiencePreview(statusPolicy, "human");
  const answerPreview = webRoom
    ? "仅网页房间成员可见"
    : audiencePreview(statusPolicy, "answer");
  return (
    <>
      <div className="rooms-grid">
        <Participants room={room} uid={uid} onChange={changed} />
        <div className="rooms-discussion">
          {collab && (
            <nav className="rooms-topics" aria-label="话题">
              <label>
                <small>选择话题</small>
                <select
                  aria-label="选择话题"
                  value={topicId ?? ""}
                  onChange={(e) => chooseTopic(e.target.value)}
                >
                  {topics.map((item) => (
                    <option key={item.topicId} value={item.topicId}>
                      {item.title}（{topicState(item.state)}）
                    </option>
                  ))}
                </select>
              </label>
              <button
                ref={newTopicButton}
                type="button"
                disabled={readOnly}
                onClick={() => {
                  setNewTopic(true);
                  setView("form");
                }}
              >
                ＋新建话题
              </button>
              <button
                ref={listButton}
                type="button"
                onClick={() => {
                  setView(view === "list" ? "form" : "list");
                  setNewTopic(false);
                }}
              >
                {view === "list" ? "切回原题" : "查看列表"}
              </button>
            </nav>
          )}
          {collab && (
            <div role="status" className="rooms-collab-status">
              <span>{waitText}</span>
              <span>
                {needsMe && !readOnly ? "需要你处理" : "当前无需你操作"}
              </span>
              <span>问题：{statusPreview}</span>
              <span>答复：{answerPreview}</span>
            </div>
          )}
          {!collab && (
            <div className="rooms-tools">
              <div>
                <strong>{roles[role]} · 待办</strong> {todo}
              </div>
              {confirm ? (
                <div className="rooms-row">
                  <span>结束后无法继续</span>
                  <button
                    disabled={disabled || !host}
                    onClick={() => void send({ kind: "end" })}
                  >
                    确认结束
                  </button>
                  <button onClick={() => setConfirm(false)}>取消</button>
                </div>
              ) : (
                <div className="rooms-row">
                  <button
                    disabled={disabled || (paused && !host)}
                    onClick={() =>
                      void send({ kind: paused ? "resume" : "pause" })
                    }
                  >
                    {paused ? <Play /> : <Pause />}
                    {paused ? "继续" : "暂停"}
                  </button>
                  <button
                    disabled={disabled || !host}
                    onClick={() => setConfirm(true)}
                  >
                    <Square />
                    结束
                  </button>
                </div>
              )}
            </div>
          )}
          {failed && (
            <div role="alert" className="rooms-note">
              时间线更新失败，正在自动重试。
              <button onClick={() => refresh.current()}>重试</button>
            </div>
          )}
          {collab && view === "list" && (
            <section className="rooms-topic-list" aria-label="话题列表">
              <h2>话题列表</h2>
              <ul>
                {topics.map((item) => (
                  <li key={item.topicId}>
                    <button
                      type="button"
                      className={
                        item.topicId === topicId
                          ? "rooms-topic rooms-topic-current"
                          : "rooms-topic"
                      }
                      aria-current={
                        item.topicId === topicId ? "true" : undefined
                      }
                      onClick={() => {
                        chooseTopic(item.topicId);
                        setView("form");
                      }}
                    >
                      <b>{item.title}</b>
                      <small>
                        {item.ownerUid === uid ? "我的话题" : "话题"} ·{" "}
                        {topicState(item.state)} · 到期{" "}
                        {deadline(item.expiresAtMs)}
                      </small>
                    </button>
                  </li>
                ))}
              </ul>
              <p>
                <small>选择任一条回到原题继续编辑；未提交的草稿会保留。</small>
              </p>
            </section>
          )}
          <Messages
            events={events}
            onPick={
              collab && !readOnly && !newTopic && view === "form"
                ? handlePick
                : undefined
            }
            onTask={taskEntry ? handleTask : undefined}
            taskReady={taskEntry}
            taskCountOf={(event) =>
              tasks.filter(
                (task) =>
                  task.topicId === topicId && task.sourceSeq === event.seq,
              ).length
            }
            onShowTasks={
              taskEntry
                ? (event) => {
                    taskFocusNonce.current += 1;
                    setTaskFocus({
                      seq: event.seq,
                      nonce: taskFocusNonce.current,
                    });
                  }
                : undefined
            }
            onRelay={taskEntry ? handleRelay : undefined}
            relayReady={taskEntry}
            relayCreate={relayCreate}
          />
          {collab && (
            <RoomRequestPanel
              uid={uid}
              room={room}
              path={path}
              topicId={topicId}
              topic={currentTopic}
              host={host}
              member={member}
              observer={observer}
              ended={ended}
              view={view}
              newTopic={newTopic}
              pick={pick}
              onChanged={collabChanged}
              onRevoke={revoke}
              onCreatedTopic={(next) => {
                setTopicId(next);
                setNewTopic(false);
                setView("form");
                setPick(undefined);
                refreshTopics.current();
                inbox.refresh.current();
              }}
              onCancelledNewTopic={() => setNewTopic(false)}
              onSubmitted={() => {
                refreshTopics.current();
                inbox.refresh.current();
              }}
            />
          )}
          {collab && (
            <RoomInbox
              uid={uid}
              room={room}
              path={path}
              readOnly={readOnly}
              inbox={inbox.inbox}
              available={inbox.available}
              topics={topics}
              events={events}
              onChanged={collabChanged}
              onRevoke={revoke}
              onLocate={onLocate}
            />
          )}
          {!collab && !webRoom && (
            <div className="rooms-compose">
              {feedback && <div role="alert">{feedback.message}</div>}
              <textarea
                rows={2}
                aria-label="公开发言"
                value={text}
                disabled={disabled}
                placeholder={
                  readOnly
                    ? "仅可阅读公开讨论"
                    : mode === "discuss"
                      ? "输入主题，可用「2轮 主题」指定 1 至 3 轮"
                      : "写下公开内容…"
                }
                onChange={(e) => {
                  const draft = e.target.value;
                  setText(draft);
                  // Editing away from the unresolved attempt starts a new
                  // operation; an untouched resend stays idempotent.
                  for (const [pending, entry] of [...retry.current])
                    if (entry.text !== undefined && entry.text !== draft.trim())
                      retire(pending);
                }}
                onKeyDown={(e) => {
                  if (
                    e.key === "Enter" &&
                    (e.ctrlKey || e.metaKey) &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    submit();
                  }
                }}
              />
              <p className="rooms-audience" data-policy={policy}>
                受众预览：{preview}
              </p>
              <div className="rooms-tools">
                <select
                  aria-label="发言方式"
                  disabled={disabled}
                  value={mode}
                  onChange={(e) => setMode(e.target.value)}
                >
                  <option value="say">补充</option>
                  {targets.map((t) => (
                    <option key={t} value={t} disabled={paused}>
                      点名 {t}
                    </option>
                  ))}
                  <option value="discuss" disabled={paused || !canDiscuss}>
                    开始讨论
                  </option>
                  {!valid && !paused && mode !== "discuss" && (
                    <option disabled value={mode}>
                      点名 {mode}（不可用）
                    </option>
                  )}
                </select>
                <small>
                  {length}/800 <span> · Ctrl + Enter 发送</span>
                </small>
                <button
                  className="primary"
                  disabled={!canSend}
                  aria-busy={sending}
                  onClick={submit}
                >
                  <Send />
                  {sending ? "发送中" : "发送"}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
      <div className="rooms-panels">
        {collab && (
          <RoomTasksPanel
            uid={uid}
            room={room}
            path={path}
            topicId={topicId}
            topics={topics}
            topic={currentTopic}
            events={events}
            role={role}
            member={member}
            observer={observer}
            ended={ended}
            taskPick={taskPick}
            onPickConsumed={() => setTaskPick(undefined)}
            onSelectTopic={chooseTopic}
            onChanged={collabChanged}
            onRevoke={revoke}
            focus={taskFocus}
            onTasks={setTasks}
          />
        )}
        {collab && (
          <RoomRelayPanel
            uid={uid}
            room={room}
            path={path}
            topicId={topicId}
            topics={topics}
            events={events}
            role={role}
            member={member}
            observer={observer}
            ended={ended}
            pick={relayPick}
            onPickConsumed={() => setRelayPick(undefined)}
            onSelectTopic={chooseTopic}
            onChanged={collabChanged}
            onRevoke={revoke}
            onCapability={setRelayCreate}
          />
        )}
        {originPanel && (
          <RoomOriginPanel
            room={room}
            path={path}
            host={host}
            onChanged={changed}
            onRevoke={revoke}
          />
        )}
        {!webRoom && (
          <RoomReportPanel
            uid={uid}
            room={room}
            path={path}
            topicId={topicId}
            readOnly={readOnly}
            onRevoke={revoke}
          />
        )}
        {!webRoom && sync && (
          <SyncPanel
            path={path}
            sync={sync}
            host={host}
            role={role}
            uid={uid}
            onChanged={changed}
            onRefresh={() => refreshSync.current()}
          />
        )}
        {!webRoom && member && room.agents !== undefined && (
          <SummaryPanel path={path} room={room} onChanged={changed} />
        )}
      </div>
    </>
  );
}
