import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { ArrowDown, Users, Send, Pause, Play, Square } from "lucide-react";
import type { Desk } from "./main.tsx";
import { go, newId } from "./client.ts";
import {
  accessLost,
  poll,
  roomRead,
  timeline,
  type Room,
  type RoomEvent,
  type Member,
} from "./roomTimeline.ts";
import "./rooms.css";

const states = { active: "讨论中", paused: "已暂停", ended: "已结束" };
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

export default function RoomsPage({ session, recheck }: Desk) {
  const uid = session.identity?.uid;
  return uid && recheck !== "invalid" ? <Rooms key={uid} uid={uid} /> : null;
}

function Rooms({ uid }: { uid: string }) {
  const [rooms, setRooms] = useState<Room[]>();
  const [selected, select] = useState<string>();
  const [problem, setProblem] = useState("");
  const [notice, setNotice] = useState("");
  const refresh = useRef(() => {});
  const revoke = useCallback((message = denied) => {
    select("");
    setNotice(message);
  }, []);
  useEffect(() => {
    const read = poll(
      async (signal) => {
        const result = await roomRead<{ rooms: Room[] }>("/rooms", signal);
        if (signal.aborted) return;
        const allowed = result.rooms.filter(
          (r) =>
            r.members.some((m) => m.uid === uid) && r.expiresAtMs > Date.now(),
        );
        setRooms(allowed);
        select((id) => id ?? allowed[0]?.roomId);
        setProblem("");
      },
      (error) => {
        if (accessLost(error)) {
          setRooms(undefined);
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
        revoke("房间已过期，请在飞书群重新开房。");
        refresh.current();
      },
      Math.max(0, expires - Date.now()),
    );
    return () => window.clearTimeout(timeout);
  }, [expires, selected, room, revoke]);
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
      {!rooms && !problem && !notice && (
        <p className="rooms-note" role="status">
          正在核对房间成员…
        </p>
      )}
      {rooms?.length === 0 && (
        <div className="pad">
          <h2>暂无可访问的房间</h2>
          <p>
            在已开通协作的飞书群里
            @星环，发送「开房」或「加入」。再用桌面连接器绑定本人的专用会话。
          </p>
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
            <small>房间成员可见 · 发送到飞书后全群可见</small>
          </div>
          {room && (
            <Discussion
              key={room.roomId}
              room={room}
              uid={uid}
              revoke={revoke}
              refreshList={refresh}
            />
          )}
        </>
      )}
    </section>
  );
}

function Participants({ room, uid }: { room: Room; uid: string }) {
  const [expanded, setExpanded] = useState(
    () => !window.matchMedia("(max-width: 760px)").matches,
  );
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 760px)");
    const update = () => setExpanded(!narrow.matches);
    narrow.addEventListener("change", update);
    return () => narrow.removeEventListener("change", update);
  }, []);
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
            <b>
              {m.uid}
              {m.uid === uid ? "（我）" : ""}
            </b>{" "}
            <small>{roles[roleOf(m)]}</small>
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
                    </div>
                  ))
              : m.slot && (
                  <div className="rooms-agent">{m.slot} · 在线状态未知</div>
                )}
          </div>
        ))}
      </div>
    </div>
  );
}

const source = { feishu: "飞书", web: "网页", agent: "Agent", system: "系统" };
const delivery = {
  pending: "待送达",
  uncertain: "待人工核对",
  cancelled: "已取消",
  delivered: "已送达",
};
function Messages({ events }: { events: RoomEvent[] | undefined }) {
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
          <li key={e.seq}>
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
}: {
  room: Room;
  uid: string;
  revoke: () => void;
  refreshList: React.RefObject<() => void>;
}) {
  const path = "/rooms/" + encodeURIComponent(room.roomId);
  const [events, setEvents] = useState<RoomEvent[]>();
  const [failed, setFailed] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; key?: string }>();
  const [text, setText] = useState("");
  const [mode, setMode] = useState("say");
  const [confirm, setConfirm] = useState(false);
  const [sending, setSending] = useState(false);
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
  useEffect(() => {
    const load = timeline(path);
    const read = poll(
      async (signal) => {
        const rows = await load(signal);
        if (!signal.aborted) {
          setEvents(rows);
          setFailed(false);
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
  }, [path, revoke]);
  const role = roleOf(room.members.find((m) => m.uid === uid)!);
  const host = role === "host";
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
  return (
    <div className="rooms-grid">
      <Participants room={room} uid={uid} />
      <div className="rooms-discussion">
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
                onClick={() => void send({ kind: paused ? "resume" : "pause" })}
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
        {failed && (
          <div role="alert" className="rooms-note">
            时间线更新失败，正在自动重试。
            <button onClick={() => refresh.current()}>重试</button>
          </div>
        )}
        <Messages events={events} />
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
      </div>
    </div>
  );
}
